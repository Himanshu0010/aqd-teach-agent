#!/bin/sh
# The VM side of deploy/vm/ops.sh. It is never installed: ops.sh sends this file over SSH's stdin to `sudo sh -s`,
# followed by one line `main <subcommand> <quoted arguments>`, so the operator's checkout always matches what runs, and
# nothing is quoted twice through `gcloud compute ssh --command`. It runs as root. It prints env names, never values.
set -eu

APP_USER=aqd-teach
APP_DIR=/opt/aqd-teach-agent
PREV_DIR=$APP_DIR.prev
DATA_DIR=/var/lib/aqd-teach-agent
NODE_BIN=/opt/aqd-node/bin
ENV_FILE=/etc/aqd-teach-agent.env
TUNNEL_ENV=/etc/aqd-teach-tunnel.env
STATE_DIR=/var/lib/aqd-teach-deploy
INSTALLER=/usr/local/sbin/aqd-teach-install
INSTALL_LOG=/var/log/aqd-teach-install.log
UNIT_DIR=/etc/systemd/system
HEALTH_URL=http://127.0.0.1:4310/api/health
DATABASE=aqd_platform
UNITS="aqd-teach-agent aqd-platform-worker aqd-teach-whatsapp aqd-teach-tunnel"
REQUIRED_KEYS="AQD_RUNS_DIR AQD_PUBLIC_URL AQD_WHATSAPP_RPC_TOKEN ANTHROPIC_API_KEY STEEL_API_KEY AQD_PLATFORM_DATABASE_URL AQD_AGENT_EMAIL_ADDRESS AQD_EMAIL_INGRESS_SECRET AQD_EMAIL_INGRESS_KEY_ID"

die() {
  printf '%s\n' "$*" >&2
  exit 2
}

# app, worker, whatsapp, tunnel or all (or a full unit name) to unit names.
units_for() {
  case $1 in
    all) printf '%s\n' "$UNITS" ;;
    app | agent | aqd-teach-agent) echo aqd-teach-agent ;;
    worker | platform-worker | aqd-platform-worker) echo aqd-platform-worker ;;
    whatsapp | teach-whatsapp | aqd-teach-whatsapp) echo aqd-teach-whatsapp ;;
    tunnel | teach-tunnel | aqd-teach-tunnel) echo aqd-teach-tunnel ;;
    *) die "unknown unit: $1 (app, worker, whatsapp, tunnel or all)" ;;
  esac
}

# The commit a tree's .deployed-source names. The tree is the app user's: never read through a symlink, and only the
# characters a commit id can have are shown.
release_of() {
  if [ -L "$1/.deployed-source" ]; then
    echo "unknown (.deployed-source is a symlink)"
  elif [ -f "$1/.deployed-source" ]; then
    head -n 1 "$1/.deployed-source" | tr -cd 'A-Za-z0-9._-' | cut -c 1-64
  elif [ -d "$1" ]; then
    echo "legacy (no .deployed-source)"
  else
    echo none
  fi
}

has_platform_ops() { grep -q '"platform:ops"' "$APP_DIR/package.json" 2>/dev/null; }

# npm in the deployed tree, as the app user, with the env file loaded the way the services see it.
app_npm() {
  (cd "$APP_DIR" && runuser -u "$APP_USER" -- env -i HOME="$DATA_DIR" USER="$APP_USER" LOGNAME="$APP_USER" \
    PATH="$NODE_BIN:/usr/bin:/bin" LANG=C.UTF-8 npm_config_cache="$DATA_DIR/.npm" npm_config_update_notifier=false \
    "$NODE_BIN/node" --env-file="$ENV_FILE" "$NODE_BIN/npm" "$@")
}

status() {
  printf '%-22s %s\n' release "$(release_of "$APP_DIR")"
  printf '%-22s %s\n' previous "$(release_of "$PREV_DIR")"
  for unit in $UNITS; do
    state=$(systemctl is-active "$unit.service" 2>/dev/null || true)
    restarts=$(systemctl show -p NRestarts --value "$unit.service" 2>/dev/null || true)
    if [ -n "$restarts" ] && [ "$restarts" != 0 ]; then state="$state (restarted $restarts times)"; fi
    printf '%-22s %s\n' "$unit" "$state"
  done
  printf '%-22s %s\n' health "$(curl -sS --max-time 5 "$HEALTH_URL" 2>&1 || true)"
  for unit in $UNITS; do
    for file in "$UNIT_DIR/$unit.service.d"/*.conf; do
      [ ! -f "$file" ] || echo "NOTE: $file overrides parts of $unit"
    done
  done
  for file in "$STATE_DIR/legacy-dropins"/*.conf; do
    [ -f "$file" ] || continue
    # A rollback reaches the hand-deployed release only while it is the previous release with its units recorded.
    if [ -d "$STATE_DIR/units/legacy" ] && [ -d "$PREV_DIR" ] && [ ! -e "$PREV_DIR/.deployed-source" ] && [ ! -L "$PREV_DIR/.deployed-source" ]; then
      echo "NOTE: the hand-deployed release's drop-ins are set aside in $STATE_DIR/legacy-dropins (a rollback to it puts them back)"
    else
      echo "NOTE: the hand-deployed release's drop-ins in $STATE_DIR/legacy-dropins are kept for reference only: that release can no longer be rolled back to, so nothing puts them back (the next deploy moves them to legacy-dropins.retired-<time>)"
    fi
    break
  done
  missing=""
  for key in $REQUIRED_KEYS; do grep -q "^$key=..*" "$ENV_FILE" 2>/dev/null || missing="$missing $key"; done
  [ -z "$missing" ] || echo "missing env:$missing"
  printf '%-22s %s\n' disk "$(df -h / | awk 'NR == 2 { print $4 " free of " $2 }')"
  printf '%-22s %s\n' memory "$(free -m | awk '/^Mem:/ { print $7 " MB available of " $2 } /^Swap:/ { printf " (swap %s MB used of %s)", $3, $2 }')"
  if [ -f "$STATE_DIR/history" ]; then
    echo "last deploys:"
    tail -n 3 "$STATE_DIR/history" | sed 's/^/  /'
  fi
  if has_platform_ops; then
    echo "platform:ops status:"
    app_npm run -s platform:ops -- status || echo "(platform:ops status failed)"
  fi
}

# journalctl for the units, plain lines (-o cat; --short adds time and unit), kept to lines with the trace id when one
# is given, and made readable by `platform:ops logs` (JSON lines on stdin) when the release has it. A level (the lowest
# shown) and json (one JSON object per line) go to that reader, so they need it: plain lines and a release with it.
logs() {
  which=$1 since=$2 trace=$3 follow=$4 format=$5 level=${6:-} json=${7:-}
  case $since in '' | *[!A-Za-z0-9:\ +-]*) die "--since takes a time such as 30m, 2h, 1d or '2026-12-06 10:00'" ;; esac
  case $level in '' | debug | info | warn | warning | error) ;; *) die "--level is debug, info, warn or error" ;; esac
  if [ -n "$level$json" ]; then
    [ "$format" = cat ] || die "--level and --json read the structured lines through platform:ops logs; leave out --short and --raw"
    has_platform_ops || die "--level and --json need platform:ops logs, which the deployed release ($(release_of "$APP_DIR")) does not have; leave them out"
  fi
  # The reader drops every line that is not a JSON record when a level is set, and cloudflared writes none.
  case $level:$which in
    ?*:tunnel | ?*:teach-tunnel | ?*:aqd-teach-tunnel) die "--level keeps only the structured log lines, and the tunnel (cloudflared) writes none; leave it out" ;;
  esac
  case $since in [0-9]*[smhdw] | [0-9]*min) since="-$since" ;; esac
  output="cat"
  [ "$format" != short ] || output=short-iso
  set -- --no-pager -o "$output" --since "$since"
  for unit in $(units_for "$which"); do set -- "$@" -u "$unit.service"; done
  [ -z "$follow" ] || set -- "$@" -f
  if [ -n "$trace" ]; then
    case $trace in *[!A-Za-z0-9._:-]*) die "a trace id is letters, digits, dot, colon, underscore or hyphen" ;; esac
    journalctl "$@" | grep --line-buffered -F -- "$trace" | pretty "$output"
  else
    journalctl "$@" | pretty "$output"
  fi
}

pretty() {
  if [ "$1" = cat ] && [ "$format" != raw ] && has_platform_ops; then
    set -- logs
    [ -z "$level" ] || set -- "$@" --level "$level"
    [ -z "$json" ] || set -- "$@" --json
    app_npm run -s platform:ops -- "$@"
  else
    cat
  fi
}

# npm run platform:ops -- <args> in the deployed release. A release without it gets what systemd and the logs know.
ops() {
  if has_platform_ops; then
    app_npm run -s platform:ops -- "$@"
    return
  fi
  echo "platform:ops is not in the deployed release ($(release_of "$APP_DIR")); answering from systemd and the logs." >&2
  case ${1:-status} in
    status) status ;;
    trace)
      [ -n "${2:-}" ] || die "usage: ops.sh ops trace <id>"
      logs all 7d "$2" "" short
      ;;
    logs) logs all 30m "" "" short ;;
    *) die "platform:ops $1 needs a release that has platform:ops: deploy one" ;;
  esac
}

# npm run platform:report -- <args>: the read-only measurements (latency, review rate, sends, model cost, alerts).
report() { app_npm run -s platform:report -- "$@"; }

psql_platform() {
  if [ "${1:-}" = --write ]; then
    shift
    readonly=""
  else
    # Read-only unless asked: a query typed by an operator (or by Claude) cannot change the platform by accident.
    readonly="-c default_transaction_read_only=on"
  fi
  [ "${1:-}" = -c ] && [ -n "${2:-}" ] || die "usage: ops.sh psql [--write] -c <sql>   (or ops.sh psql alone for a terminal)"
  (cd / && runuser -u "$APP_USER" -- env PGOPTIONS="$readonly" psql -X -v ON_ERROR_STOP=1 -h /var/run/postgresql -d "$DATABASE" -c "$2")
}

# A unit named on its own must be installed. `all` restarts the units that are: the hand-deployed release, rolled back
# to, has no worker unit, and the app, bot and tunnel must still restart then.
restart() {
  which=${1:-all}
  # An assignment, so an unknown name stops here (set -e) with units_for's message.
  named=$(units_for "$which")
  units=""
  for unit in $named; do
    if [ -f "$UNIT_DIR/$unit.service" ]; then
      units="$units $unit"
    elif [ "$which" = all ]; then
      echo "NOTE: $unit.service is not installed (the release in $APP_DIR has none); not restarting it"
    else
      die "$unit.service is not installed"
    fi
  done
  [ -n "$units" ] || die "none of the units is installed"
  for unit in $units; do
    systemctl reset-failed "$unit.service" 2>/dev/null || true
    systemctl restart "$unit.service"
  done
  sleep 3
  for unit in $units; do printf '%-22s %s\n' "$unit" "$(systemctl is-active "$unit.service" 2>/dev/null || true)"; done
}

env_keys() {
  for file in "$ENV_FILE" "$TUNNEL_ENV"; do
    echo "$file:"
    if [ ! -f "$file" ]; then
      echo "  (missing)"
      continue
    fi
    while IFS= read -r line || [ -n "$line" ]; do
      case $line in '' | '#'*) continue ;; esac
      key=${line%%=*}
      if [ "${#line}" -gt "$((${#key} + 1))" ]; then echo "  $key"; else echo "  $key (empty)"; fi
    done <"$file"
  done
  missing=""
  for key in $REQUIRED_KEYS; do grep -q "^$key=..*" "$ENV_FILE" 2>/dev/null || missing="$missing $key"; done
  [ -z "$missing" ] || echo "missing:$missing"
}

valid_name() {
  case $1 in '' | [!A-Z_]* | *[!A-Z0-9_]*) die "an env name is capital letters, digits and underscores: $1" ;; esac
}

# The env file a name lives in: the tunnel token in its own root-only file, everything else in the shared one.
target_of() {
  if [ "$1" = TUNNEL_TOKEN ]; then
    echo "$TUNNEL_ENV root:root 0600"
  else
    echo "$ENV_FILE root:$APP_USER 0640"
  fi
}

rewrite_env() {
  key=$1 file=$2 owner=$3 mode=$4
  tmp=$(mktemp "$file.XXXXXX")
  # grep -v answers 1 when it keeps no line; anything else is a failed write, which must not replace the env file.
  if [ -f "$file" ]; then grep -v "^$key=" "$file" >"$tmp" || [ $? -eq 1 ]; fi
  cat >>"$tmp"
  chown "$owner" "$tmp"
  chmod "$mode" "$tmp"
  mv -f "$tmp" "$file"
}

# Reads one line, the value, from stdin (ops.sh sends it in a here-document, so it is on no command line and in no
# file but the env file). Values are plain: letters, digits and . _ ~ + / = : @ % , ? & ! * -
set_env() {
  key=$1
  valid_name "$key"
  IFS= read -r value || true
  [ -n "$value" ] || die "no value given for $key"
  case $value in *[!A-Za-z0-9._~+/=:@%,?\&\!*-]*) die "$key: the value holds a character this tool does not write (quotes, spaces, \$, # or backslash)" ;; esac
  # shellcheck disable=SC2046 # three words on purpose
  set -- $(target_of "$key")
  printf '%s=%s\n' "$key" "$value" | rewrite_env "$key" "$1" "$2" "$3"
  echo "$key set in $1 (${#value} characters). It takes effect when the units restart: ops.sh restart all"
}

unset_env() {
  key=$1
  valid_name "$key"
  # shellcheck disable=SC2046 # three words on purpose
  set -- $(target_of "$key")
  grep -q "^$key=" "$1" 2>/dev/null || die "$key is not in $1"
  rewrite_env "$key" "$1" "$2" "$3" </dev/null
  echo "$key removed from $1. It takes effect when the units restart: ops.sh restart all"
}

rollback() {
  [ -f "$INSTALLER" ] || die "no deploy has finished on this VM yet ($INSTALLER is missing): there is nothing to roll back to"
  sh "$INSTALLER" --rollback
}

# Keeps the two newest /opt/aqd-teach-agent.pre-* trees, the ones the hand deploys left. Lists first; --yes removes.
cleanup() {
  kept=0
  found=""
  # shellcheck disable=SC2012 # names are the hand deploys' own, without spaces; newest first by time
  for pre_dir in $(ls -1dt /opt/aqd-teach-agent.pre-* 2>/dev/null || true); do
    case $pre_dir in /opt/aqd-teach-agent.pre-*) ;; *) continue ;; esac
    [ -d "$pre_dir" ] && [ ! -L "$pre_dir" ] || continue
    if [ "$kept" -lt 2 ]; then
      kept=$((kept + 1))
      echo "keep          $pre_dir"
      continue
    fi
    found=1
    size=$(du -sh "$pre_dir" 2>/dev/null | cut -f 1)
    if [ "${1:-}" = --yes ]; then
      rm -rf -- "$pre_dir"
      echo "removed       $pre_dir ($size)"
    else
      echo "would remove  $pre_dir ($size)"
    fi
  done
  if [ -n "$found" ] && [ "${1:-}" != --yes ]; then echo "run ops.sh cleanup --yes to remove them"; fi
  df -h /opt | awk 'NR == 2 { print "free on /opt: " $4 }'
}

install_log() {
  [ -f "$INSTALL_LOG" ] || die "no install has run yet ($INSTALL_LOG is missing)"
  tail -n "${1:-200}" "$INSTALL_LOG"
}

main() {
  command=${1:-}
  [ $# -eq 0 ] || shift
  case $command in
    status) status ;;
    logs) logs "$@" ;;
    ops) ops "$@" ;;
    psql) psql_platform "$@" ;;
    report) report "$@" ;;
    restart) restart "$@" ;;
    env-keys) env_keys ;;
    set-env) set_env "$@" ;;
    unset-env) unset_env "$@" ;;
    rollback) rollback ;;
    cleanup) cleanup "$@" ;;
    install-log) install_log "$@" ;;
    *) die "unknown command: $command" ;;
  esac
}
