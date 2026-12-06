#!/bin/sh
# Installs a release of aqd-teach-agent on its VM, as root (docs/platform/DEPLOY.md). deploy.sh copies the release, a
# git archive of one commit, to /tmp/aqd-teach-agent-<commit>.tgz with this script beside it, and runs:
#   sudo sh /tmp/aqd-teach-install.sh <commit>          install that release and restart the platform on it
# A successful install keeps a root-owned copy of this script, which ops.sh uses:
#   sudo sh /usr/local/sbin/aqd-teach-install --rollback  swap the previous release back in (and again to undo that)
#
# Idempotent, and safe to run again after a failure: everything before the swap happens in /opt/aqd-teach-agent.next
# while the running release keeps serving, the swap is a few renames that a rerun completes or undoes, and a release
# whose app does not answer /api/health within 90 s is swapped back at once (exit 1).
#
# Data: it never deletes, moves or chowns anything under /var/lib/aqd-teach-agent (accounts in runs/.auth, the WhatsApp
# pairing in runs/.whatsapp/auth.sqlite, teachings, run files, Flue journals); it only creates directories that are
# missing. Secrets: it never prints a value from an env file, only names.
set -eu
umask 022

APP_USER=aqd-teach
APP_DIR=/opt/aqd-teach-agent
NEXT_DIR=$APP_DIR.next
PREV_DIR=$APP_DIR.prev
SWAP_DIR=$APP_DIR.swap
REPLACED_DIR=$APP_DIR.replaced
DATA_DIR=/var/lib/aqd-teach-agent
RUNS_DIR=$DATA_DIR/runs
NODE_BIN=/opt/aqd-node/bin
CLOUDFLARED=/usr/local/bin/cloudflared
ENV_FILE=/etc/aqd-teach-agent.env
TUNNEL_ENV=/etc/aqd-teach-tunnel.env
LEGACY_APP_ENV=$APP_DIR/.env
LEGACY_WHATSAPP_ENV=/etc/aqd-teach-whatsapp.env
LEGACY_WHATSAPP_DB_ENV=/etc/aqd-teach-whatsapp-db.env
# The hand deploy's env files, which the carry-over merges into $ENV_FILE (the last one through the drop-in naming it).
LEGACY_ENV_FILES="$LEGACY_APP_ENV $LEGACY_WHATSAPP_ENV $LEGACY_WHATSAPP_DB_ENV"
STATE_DIR=/var/lib/aqd-teach-deploy
ENV_MIGRATED=$STATE_DIR/env-migrated
# The hand deploy's drop-ins that point a unit at those files, set aside while a release whose units read $ENV_FILE
# runs, as <unit>.<drop-in name> (retire_legacy_dropins); a rollback to the hand-deployed release puts them back. Once
# that release is gone for good, prune_units moves them to $LEGACY_DROPINS.retired-<time>, kept for reference only.
LEGACY_DROPINS=$STATE_DIR/legacy-dropins
UNIT_DIR=/etc/systemd/system
LOG=/var/log/aqd-teach-install.log
LOCK=/run/lock/aqd-teach-install.lock
SELF=/usr/local/sbin/aqd-teach-install
# Where deploy.sh leaves the release: $RELEASE_DIR/aqd-teach-agent-<commit>.tgz.
RELEASE_DIR=/tmp
PUBLIC_URL=https://app.suomoto.law/
DATABASE=aqd_platform
DATABASE_URL="postgresql://$APP_USER@/$DATABASE?host=/var/run/postgresql"
HEALTH_URL=http://127.0.0.1:4310/api/health
HEALTH_SECONDS=90
# next build on the e2-medium's 4 GB, beside the running platform and PostgreSQL (and the swapfile below).
BUILD_HEAP_MB=2048
SWAPFILE=/swapfile
MIN_FREE_KB=$((2 * 1024 * 1024))
# Start order. Stopping goes worker and WhatsApp first (the app keeps serving while the worker drains), then the app;
# the tunnel keeps running through the swap (the edge answers 502 for those seconds, and the Email Worker asks the
# sender to retry) and is restarted last, which also moves it onto a changed unit.
UNITS="aqd-teach-agent aqd-platform-worker aqd-teach-whatsapp aqd-teach-tunnel"
# The units that read $ENV_FILE.
ENV_UNITS="aqd-teach-agent aqd-platform-worker aqd-teach-whatsapp"
# Names only. Without these the app, the bot or the worker cannot do its job.
REQUIRED_KEYS="AQD_RUNS_DIR AQD_PUBLIC_URL AQD_WHATSAPP_RPC_TOKEN ANTHROPIC_API_KEY STEEL_API_KEY AQD_PLATFORM_DATABASE_URL AQD_AGENT_EMAIL_ADDRESS AQD_EMAIL_INGRESS_SECRET AQD_EMAIL_INGRESS_KEY_ID"
WORKER_KEYS="AQD_PLATFORM_DATABASE_URL AQD_AGENT_EMAIL_ADDRESS"
SEND_KEYS="AQD_EMAIL_SEND_URL AQD_EMAIL_SEND_SECRET AQD_EMAIL_SEND_KEY_ID"
# The units set these themselves; in the env file they would override the units' values (EnvironmentFile= wins).
RESERVED_KEYS="PATH HOME USER LOGNAME SHELL NODE_ENV NODE_OPTIONS NEXT_TELEMETRY_DISABLED"

say() { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*"; }
fail() { printf 'FAILED: %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------------------------------------------------
# deploy.sh runs this over SSH. The install itself runs in its own session with its output in $LOG, so a dropped
# connection cannot stop it half way through the swap; this shell takes the lock (the install inherits it), shows the
# log as it grows, and returns the install's exit status. A dropped deploy is read back with: ops.sh install-log.
if [ "${AQD_INSTALL_DETACHED:-}" != 1 ]; then
  [ "$(id -u)" = 0 ] || fail "run as root: sudo sh $0 $*"
  exec 9>"$LOCK"
  flock -n 9 || fail "another install or rollback is running (see $LOG)"
  if [ -f "$LOG" ]; then mv -f "$LOG" "$LOG.1"; fi
  (umask 077 && : >"$LOG")
  AQD_INSTALL_DETACHED=1 setsid -w sh "$0" "$@" >>"$LOG" 2>&1 </dev/null &
  child=$!
  tail -n +1 -f --pid="$child" "$LOG" 2>/dev/null || true
  status=0
  wait "$child" || status=$?
  exit "$status"
fi

# Temp files that hold env values (and rewritten drop-ins): each is renamed into place when complete, and removed if
# the install stops first.
ENV_TEMPS=""
remove_env_temps() {
  for env_temp in $ENV_TEMPS; do rm -f "$env_temp"; done
}
trap remove_env_temps EXIT

# A new temp file beside the env file, root's and 0600 (mktemp), named in $env_temp.
new_env_temp() {
  env_temp=$(mktemp "$ENV_FILE.XXXXXX")
  ENV_TEMPS="$ENV_TEMPS $env_temp"
}

# ---------------------------------------------------------------------------------------------------------------------
# Helpers

has_key() { grep -q "^$1=" "$2" 2>/dev/null; }
has_value() { grep -q "^$1=..*" "$2" 2>/dev/null; }

is_reserved() {
  for reserved in $RESERVED_KEYS; do [ "$1" = "$reserved" ] && return 0; done
  return 1
}

# The release a tree holds: the commit its .deployed-source names, or "legacy" for the hand-deployed tree, which has no
# such file. The tree is the app user's, so the file is untrusted: never read through a symlink or from anything but a
# regular file (either is "unknown"), and cut down to a safe directory name ("unknown" when nothing usable is left).
release_id() {
  id_file=$1/.deployed-source
  if [ -L "$id_file" ]; then
    id=unknown
  elif [ ! -e "$id_file" ]; then
    id=legacy
  elif [ ! -f "$id_file" ]; then
    id=unknown
  else
    id=$(head -n 1 "$id_file" 2>/dev/null | tr -cd 'A-Za-z0-9._-' | cut -c 1-64 || true)
    case $id in *[!.]*) ;; *) id=unknown ;; esac
  fi
  printf '%s\n' "$id"
}

# Runs a command as the app user in a directory, with a clean environment (never the env file unless the command
# loads it itself) and npm's cache in the data dir.
as_app() {
  dir=$1
  shift
  (cd "$dir" && runuser -u "$APP_USER" -- env -i HOME="$DATA_DIR" USER="$APP_USER" LOGNAME="$APP_USER" \
    PATH="$NODE_BIN:/usr/bin:/bin" LANG=C.UTF-8 NEXT_TELEMETRY_DISABLED=1 \
    npm_config_cache="$DATA_DIR/.npm" npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false \
    "$@")
}

# npm with the env file loaded by Node (--env-file), as the services see it: `npm run platform:migrate` and the like.
app_npm() {
  dir=$1
  shift
  as_app "$dir" "$NODE_BIN/node" --env-file="$ENV_FILE" "$NODE_BIN/npm" "$@"
}

as_postgres() { (cd / && runuser -u postgres -- "$@"); }

# ---------------------------------------------------------------------------------------------------------------------
# Steps

preflight() {
  step "preflight"
  for tool in cmp curl flock runuser setsid systemctl tar psql; do
    command -v "$tool" >/dev/null 2>&1 || fail "$tool is not installed"
  done
  [ -x "$NODE_BIN/node" ] || fail "Node 22 is expected at $NODE_BIN/node (a symlink to the unpacked Node 22 release)"
  "$NODE_BIN/node" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 19) ? 0 : 1)' ||
    fail "Node at $NODE_BIN is $("$NODE_BIN/node" --version); package.json needs 22.19 or newer"
  say "node $("$NODE_BIN/node" --version)"
  [ -x "$CLOUDFLARED" ] || fail "cloudflared is expected at $CLOUDFLARED"
  if ! id "$APP_USER" >/dev/null 2>&1; then
    useradd --system --home-dir "$DATA_DIR" --no-create-home --shell /usr/sbin/nologin "$APP_USER"
    say "created system user $APP_USER"
  fi
  [ -f "$TARBALL" ] || fail "$TARBALL is missing: run deploy/vm/deploy.sh from the operator's machine"
  # The release is tracked code only; an env file in it would be a secret on its way into a world-readable tree.
  if tar -tzf "$TARBALL" | grep -E '(^|/)\.env($|\.)' | grep -v '\.env\.example$' >/dev/null; then
    fail "the release contains an env file; refusing to install it"
  fi
  if command -v git >/dev/null 2>&1; then
    archived=$(gzip -dc "$TARBALL" | git get-tar-commit-id 2>/dev/null || true)
    case $archived in "$VERSION"*) ;; '') ;; *) fail "$TARBALL holds commit $archived, not $VERSION" ;; esac
  fi
  # The named tunnel replaces the quick tunnel; without its token the platform would have no public entry at all.
  has_value TUNNEL_TOKEN "$TUNNEL_ENV" ||
    fail "$TUNNEL_ENV has no TUNNEL_TOKEN: create it first (from the operator's machine: deploy/vm/ops.sh set-env TUNNEL_TOKEN)"
  chown root:root "$TUNNEL_ENV"
  chmod 0600 "$TUNNEL_ENV"
  free_kb=$(df -Pk "${APP_DIR%/*}" | awk 'NR == 2 { print $4 }')
  [ "$free_kb" -ge "$MIN_FREE_KB" ] ||
    fail "only $((free_kb / 1024)) MB free on /opt; a release needs about 1 GB (ops.sh cleanup removes old /opt/aqd-teach-agent.pre-* trees)"
  say "free on /opt: $((free_kb / 1024)) MB"
}

# A rerun after a failure inside the swap finds a release out of place; put a runnable one back in $APP_DIR first.
recover_interrupted_swap() {
  if [ ! -d "$APP_DIR" ]; then
    if [ -d "$REPLACED_DIR" ]; then
      mv "$REPLACED_DIR" "$APP_DIR"
      say "recovered an interrupted swap: $REPLACED_DIR is back in $APP_DIR"
    elif [ -d "$PREV_DIR" ]; then
      mv "$PREV_DIR" "$APP_DIR"
      say "recovered an interrupted swap: $PREV_DIR is back in $APP_DIR"
    elif [ -d "$SWAP_DIR" ]; then
      mv "$SWAP_DIR" "$APP_DIR"
      say "recovered an interrupted swap: $SWAP_DIR is back in $APP_DIR"
    fi
  fi
  if [ -d "$SWAP_DIR" ] && [ ! -e "$PREV_DIR" ]; then
    mv "$SWAP_DIR" "$PREV_DIR"
    say "recovered an interrupted swap: $SWAP_DIR is $PREV_DIR again"
  fi
  [ ! -e "$SWAP_DIR" ] || fail "$SWAP_DIR is left over from an interrupted swap and both $APP_DIR and $PREV_DIR exist; look at all three and remove the stale one by hand"
}

ensure_dirs() {
  # Created when missing, never chowned or emptied when present.
  for dir in "$DATA_DIR" "$RUNS_DIR" "$DATA_DIR/.npm" "$DATA_DIR/.cache"; do
    [ -d "$dir" ] || { install -d -o "$APP_USER" -g "$APP_USER" -m 0700 "$dir" && say "created $dir"; }
  done
  [ -d "$STATE_DIR/units" ] || install -d -o root -g root -m 0700 "$STATE_DIR" "$STATE_DIR/units"
  if [ ! -f "$RUNS_DIR/.whatsapp/auth.sqlite" ]; then
    say "NOTE: no WhatsApp pairing in $RUNS_DIR/.whatsapp (the bot will show a QR code to pair: $RUNS_DIR/.whatsapp/qr.png)"
  fi
}

# next build can run out of memory on 4 GB beside the running platform; 2 GB of swap, once, when there is none.
ensure_swap() {
  [ -z "$(swapon --noheadings --show 2>/dev/null)" ] || return 0
  if [ ! -f "$SWAPFILE" ]; then
    free_kb=$(df -Pk / | awk 'NR == 2 { print $4 }')
    if [ "$free_kb" -lt $((6 * 1024 * 1024)) ]; then
      say "NOTE: no swap, and under 6 GB free on /: not adding a swapfile"
      return 0
    fi
    rm -f "$SWAPFILE.new"
    fallocate -l 2G "$SWAPFILE.new" 2>/dev/null || dd if=/dev/zero of="$SWAPFILE.new" bs=1M count=2048 status=none
    chmod 0600 "$SWAPFILE.new"
    mkswap "$SWAPFILE.new" >/dev/null
    mv "$SWAPFILE.new" "$SWAPFILE"
  fi
  if swapon "$SWAPFILE"; then
    grep -q "^$SWAPFILE " /etc/fstab || printf '%s none swap sw 0 0\n' "$SWAPFILE" >>/etc/fstab
    say "swap: $SWAPFILE (2 GB) is on, and in /etc/fstab"
  else
    warn "could not turn on $SWAPFILE; next build may run out of memory"
  fi
}

# The carry-over, once, into one env file. Sources in order of precedence, each adding only the names the file does not
# have yet (a name in an earlier source keeps its value, and a later source with another value gets a NOTE):
#   1. the names already in $ENV_FILE (ops.sh set-env before the first deploy)
#   2. the hand deploy's .env, then $LEGACY_WHATSAPP_ENV
#   3. per old unit (the app's, then the bot's): the files it names with EnvironmentFile=, the last named first, then its
#      Environment= lines (systemd's own order: EnvironmentFile= wins over Environment=, a later file over an earlier)
# Within one source the last value of a name counts, as dotenv, node --env-file and systemd read it.

# The assignments of an env file, as the readers above see them: "+KEY=VALUE" per name with its last value, "~KEY" for a
# name set more than once; without comments, blank lines, a leading "export " or a CR. Values as written.
env_file_items() {
  awk '
    { sub(/\r$/, ""); sub(/^[ \t]+/, "") }
    /^export[ \t]/ { sub(/^export[ \t]+/, "") }
    /^$/ || /^#/ { next }
    {
      eq = index($0, "=")
      key = substr($0, 1, eq - 1)
      if (eq < 2 || key !~ /^[A-Za-z_][A-Za-z0-9_]*$/) next
      if (key in last) repeated[key] = 1
      last[key] = NR
      text[NR] = $0
      name[NR] = key
    }
    END {
      for (i = 1; i <= NR; i++) if ((i in text) && last[name[i]] == i) print "+" text[i]
      for (key in repeated) print "~" key
    }
  ' "$1"
}

# The assignments of Environment= values on stdin (a unit file's lines, then its drop-ins'), split into words and
# unquoted as systemd does (Environment="A=one two" B='x y' C=z): "+KEY=VALUE" per name with its last value. An empty
# Environment= clears what came before. A line with a backslash or a % (escapes and specifiers, which this does not
# expand) or an open quote, and a value an env file cannot hold as written (a quote, a #, blanks at either end), is not
# carried over: its names come out as "!KEY" (a lone "!" when none can be told), for the operator to set by hand.
environment_items() {
  awk '
    BEGIN { sq = sprintf("%c", 39); dq = "\""; seq = 0 }
    function note(key, item) { item_of[key] = item; at[++seq] = key; order[key] = seq }
    function refuse(s,    n, i, words, eq, key, named) {
      gsub(dq, " ", s)
      gsub(sq, " ", s)
      gsub(/\\/, " ", s)
      n = split(s, words, /[ \t]+/)
      named = 0
      for (i = 1; i <= n; i++) {
        eq = index(words[i], "=")
        key = substr(words[i], 1, eq - 1)
        if (eq > 1 && key ~ /^[A-Za-z_][A-Za-z0-9_]*$/) { note(key, "!" key); named = 1 }
      }
      if (!named) unnamed = 1
    }
    function take(w,    eq, key, value) {
      eq = index(w, "=")
      key = substr(w, 1, eq - 1)
      value = substr(w, eq + 1)
      if (eq < 2 || key !~ /^[A-Za-z_][A-Za-z0-9_]*$/) return
      if (index(value, dq) || index(value, sq) || index(value, "#") || value ~ /^[ \t]/ || value ~ /[ \t]$/) note(key, "!" key)
      else note(key, "+" w)
    }
    {
      s = $0
      if (s ~ /^[ \t]*$/) { split("", item_of); split("", order); split("", at); seq = 0; unnamed = 0; next }
      if (index(s, "\\") || index(s, "%")) { refuse(s); next }
      n = 0; word = ""; inword = 0; quote = ""
      for (i = 1; i <= length(s); i++) {
        c = substr(s, i, 1)
        if (quote != "") {
          if (c == quote) quote = ""
          else word = word c
        } else if (c == dq || c == sq) {
          quote = c; inword = 1
        } else if (c == " " || c == "\t") {
          if (inword) { words[++n] = word; word = ""; inword = 0 }
        } else {
          word = word c; inword = 1
        }
      }
      if (quote != "") { refuse(s); next }
      if (inword) words[++n] = word
      for (j = 1; j <= n; j++) take(words[j])
    }
    END {
      for (i = 1; i <= seq; i++) if (order[at[i]] == i) print item_of[at[i]]
      if (unnamed) print "!"
    }
  '
}

# Appends to $2 the "+KEY=VALUE" items on stdin whose name $2 does not have yet; $1 names the source in what it says.
# Never prints a value, and never puts one in a command's arguments.
merge_items() {
  src=$1
  dst=$2
  added="" skipped="" differs="" repeated="" quoted="" refused=""
  while IFS= read -r item; do
    case $item in
      '~'*) repeated="$repeated ${item#?}"; continue ;;
      '!'*)
        key=${item#?}
        if [ -z "$key" ]; then refused="$refused (a line without a name this could read)"; continue; fi
        is_reserved "$key" || has_key "$key" "$dst" || refused="$refused $key"
        continue
        ;;
      '+'*) line=${item#?} ;;
      *) continue ;;
    esac
    key=${line%%=*}
    if is_reserved "$key"; then
      skipped="$skipped $key"
      continue
    fi
    if has_key "$key" "$dst"; then
      kept=$(grep "^$key=" "$dst" | tail -n 1)
      [ "$kept" = "$line" ] || differs="$differs $key"
      continue
    fi
    printf '%s\n' "$line" >>"$dst"
    added="$added $key"
    case ${line#*=} in *[\$\"\'\\]*) quoted="$quoted $key" ;; esac
  done
  [ -z "$added" ] || say "  from $src:$added"
  [ -z "$skipped" ] || say "  skipped from $src (the units set them):$skipped"
  [ -z "$repeated" ] || say "  NOTE: $src sets$repeated more than once; the last value is the one carried over, as the old units read it"
  [ -z "$differs" ] || say "  NOTE: $src has other values for$differs; the values carried over before it are kept"
  [ -z "$quoted" ] || warn "these values from $src hold quotes, \$ or backslashes, which dotenv and systemd read differently; check them:$quoted"
  [ -z "$refused" ] || warn "not carried over from $src, whose quoting, escapes or specifiers an env file cannot hold as written:$refused (set each with deploy/vm/ops.sh set-env NAME)"
  return 0
}

merge_env_file() {
  [ -f "$1" ] || return 0
  [ "$1" != "$ENV_FILE" ] || return 0
  env_file_items "$1" | merge_items "$1" "$2"
}

# The hand-deployed units may set variables with Environment= or name other env files; carry both over.
merge_legacy_units() {
  dst=$1
  for unit in aqd-teach-agent aqd-teach-whatsapp; do
    # The unit file, then its drop-ins in systemd's (lexical) order. Our own units point at $ENV_FILE only: nothing
    # to carry over from them.
    unit_files=""
    for file in "$UNIT_DIR/$unit.service" "$UNIT_DIR/$unit.service.d"/*.conf; do
      [ -f "$file" ] || continue
      grep -q "^EnvironmentFile=-\{0,1\}$ENV_FILE\$" "$file" && continue
      unit_files="$unit_files$file
"
    done
    [ -n "$unit_files" ] || continue
    # The files it names, the last named first (an empty EnvironmentFile= clears the list); the two known files were
    # merged already.
    printf '%s' "$unit_files" | while IFS= read -r file; do sed -n 's/^[[:space:]]*EnvironmentFile=//p' "$file"; done |
      awk '{ sub(/^[ \t]+/, ""); sub(/[ \t]+$/, "") } /^$/ { n = 0; next } { sub(/^-/, ""); list[++n] = $0 } END { for (i = n; i >= 1; i--) print list[i] }' |
      while IFS= read -r envfile; do
        [ "$envfile" = "$LEGACY_WHATSAPP_ENV" ] || [ "$envfile" = "$LEGACY_APP_ENV" ] || merge_env_file "$envfile" "$dst"
      done
    printf '%s' "$unit_files" | while IFS= read -r file; do sed -n 's/^[[:space:]]*Environment=//p' "$file"; done |
      environment_items | merge_items "Environment= of $unit.service" "$dst"
  done
}

# Sets KEY to a default when the file has no non-empty value for it (an empty KEY= line is replaced).
ensure_key() {
  key=$1
  value=$2
  has_value "$key" "$ENV_FILE" && return 0
  new_env_temp
  # grep -v answers 1 when it keeps no line; anything else is a failed write, which must not replace the env file.
  grep -v "^$key=" "$ENV_FILE" >"$env_temp" || [ $? -eq 1 ]
  printf '%s=%s\n' "$key" "$value" >>"$env_temp"
  chown root:"$APP_USER" "$env_temp"
  chmod 0640 "$env_temp"
  mv -f "$env_temp" "$ENV_FILE"
  say "  set $key to its default"
}

prepare_env() {
  step "environment: $ENV_FILE"
  if [ ! -f "$ENV_MIGRATED" ]; then
    # Once: one env file for every unit, from the hand deploy's .env, the WhatsApp env file and the units' own
    # Environment= lines. Additive: a name already in $ENV_FILE (set with ops.sh set-env before the first deploy) keeps
    # its value. Built aside and renamed into place, and marked done only afterwards, so a failure here leaves no
    # half-made file and the next run simply merges again. Every file on the way is a mktemp file (0600): until the
    # chmod below, only root can read the secrets in it.
    new_env_temp
    tmp=$env_temp
    if [ -f "$ENV_FILE" ]; then
      cat "$ENV_FILE" >"$tmp"
    else
      {
        say "# aqd-teach-agent: the one environment every unit reads (EnvironmentFile=). Names: deploy/vm/env.example."
        say "# Change a value from the operator's machine with deploy/vm/ops.sh set-env NAME (it reads the value from stdin)."
      } >"$tmp"
    fi
    say "carrying over the hand-deployed configuration (names only; names already set keep their values):"
    merge_env_file "$LEGACY_APP_ENV" "$tmp"
    merge_env_file "$LEGACY_WHATSAPP_ENV" "$tmp"
    merge_legacy_units "$tmp"
    # The quick tunnel's address dies with the quick tunnel; the named tunnel's hostname replaces it.
    if sed -n 's/^AQD_PUBLIC_URL=//p' "$tmp" | grep -q 'trycloudflare\.com'; then
      new_env_temp
      grep -v '^AQD_PUBLIC_URL=' "$tmp" >"$env_temp" || [ $? -eq 1 ]
      printf 'AQD_PUBLIC_URL=%s\n' "$PUBLIC_URL" >>"$env_temp"
      mv -f "$env_temp" "$tmp"
      say "  AQD_PUBLIC_URL: the quick tunnel's address is replaced by $PUBLIC_URL"
    fi
    chown root:"$APP_USER" "$tmp"
    chmod 0640 "$tmp"
    mv -f "$tmp" "$ENV_FILE"
    : >"$ENV_MIGRATED"
    say "wrote $ENV_FILE (0640 root:$APP_USER); the new units read only it, not $LEGACY_WHATSAPP_ENV or the old tree's .env"
  fi
  ensure_key AQD_RUNS_DIR "$RUNS_DIR"
  ensure_key AQD_PLATFORM_DATABASE_URL "$DATABASE_URL"
  ensure_key AQD_PUBLIC_URL "$PUBLIC_URL"
  chown root:"$APP_USER" "$ENV_FILE"
  chmod 0640 "$ENV_FILE"
  sed -n 's/^AQD_PUBLIC_URL=//p' "$ENV_FILE" | grep -qx "${PUBLIC_URL%/}/\{0,1\}" ||
    say "NOTE: AQD_PUBLIC_URL is not $PUBLIC_URL"
  missing=""
  for key in $REQUIRED_KEYS; do has_value "$key" "$ENV_FILE" || missing="$missing $key"; done
  [ -z "$missing" ] || warn "no value in $ENV_FILE for:$missing (set each with: deploy/vm/ops.sh set-env NAME)"
  if grep -qx 'AQD_MAIL_TRANSPORT=cloudflare-worker' "$ENV_FILE"; then
    missing=""
    for key in $SEND_KEYS; do has_value "$key" "$ENV_FILE" || missing="$missing $key"; done
    [ -z "$missing" ] || warn "AQD_MAIL_TRANSPORT is cloudflare-worker but these have no value:$missing"
  elif ! has_value AQD_MAIL_TRANSPORT "$ENV_FILE"; then
    say "NOTE: AQD_MAIL_TRANSPORT is unset, so the worker uses the fake transport and no mail leaves the VM"
  fi
  reserved=""
  for key in $RESERVED_KEYS; do has_key "$key" "$ENV_FILE" && reserved="$reserved $key"; done
  [ -z "$reserved" ] || warn "$ENV_FILE sets$reserved, which overrides what the units set; remove them (ops.sh unset-env NAME)"
}

unpack() {
  step "unpack $VERSION into $NEXT_DIR"
  rm -rf "$NEXT_DIR"
  mkdir -m 0755 "$NEXT_DIR"
  tar -xzf "$TARBALL" -C "$NEXT_DIR" --no-same-owner
  for file in package.json package-lock.json scripts/platform-worker.ts scripts/whatsapp.ts; do
    [ -f "$NEXT_DIR/$file" ] || fail "the release has no $file"
  done
  # The release's units, copied while the tree is still root's: root installs these, so the app user (who owns the
  # tree from here on, and runs npm's install scripts in it) must not be able to change them first.
  rm -rf "$STATE_DIR/units/$VERSION.new"
  install -d -m 0700 "$STATE_DIR/units/$VERSION.new"
  for unit in $UNITS; do
    [ -f "$NEXT_DIR/deploy/vm/$unit.service" ] || fail "the release has no deploy/vm/$unit.service"
    install -m 0644 "$NEXT_DIR/deploy/vm/$unit.service" "$STATE_DIR/units/$VERSION.new/$unit.service"
  done
  rm -rf "$STATE_DIR/units/$VERSION"
  mv "$STATE_DIR/units/$VERSION.new" "$STATE_DIR/units/$VERSION"
  # The release id, written now for the same reason: once the app user owns the tree, root writes nothing in it (npm's
  # install scripts, next build and the running app could leave a symlink where root would write). A mktemp file
  # renamed into place, so not even a .deployed-source in the archive can redirect the write.
  [ ! -d "$NEXT_DIR/.deployed-source" ] || fail "the release has a directory named .deployed-source"
  id_temp=$(mktemp "$NEXT_DIR/.deployed-source.XXXXXX")
  printf '%s\n' "$VERSION" >"$id_temp"
  chmod 0644 "$id_temp"
  mv -f "$id_temp" "$NEXT_DIR/.deployed-source"
  chown -R "$APP_USER:$APP_USER" "$NEXT_DIR"
}

build() {
  step "npm ci"
  as_app "$NEXT_DIR" env NODE_OPTIONS="--max-old-space-size=$BUILD_HEAP_MB" npm ci --no-audit --no-fund --loglevel=error
  step "npm run build"
  # No env file here: nothing secret belongs in a build, and route handlers read their configuration at run time.
  as_app "$NEXT_DIR" env NODE_OPTIONS="--max-old-space-size=$BUILD_HEAP_MB" npm run build
  # Read only, and through release_id (no symlink is followed): what the build left must still name this release.
  [ "$(release_id "$NEXT_DIR")" = "$VERSION" ] ||
    fail "$NEXT_DIR/.deployed-source no longer names $VERSION after npm ci and next build; refusing to install this release"
}

ensure_database() {
  step "database $DATABASE"
  role=$(as_postgres psql -X -q -tA -v ON_ERROR_STOP=1 -c "select 1 from pg_roles where rolname = '$APP_USER'")
  if [ "$role" != 1 ]; then
    as_postgres psql -X -q -v ON_ERROR_STOP=1 -c "create role \"$APP_USER\" login"
    say "created role $APP_USER"
  fi
  owner=$(as_postgres psql -X -q -tA -v ON_ERROR_STOP=1 -c "select pg_catalog.pg_get_userbyid(datdba) from pg_database where datname = '$DATABASE'")
  if [ -z "$owner" ]; then
    as_postgres createdb -O "$APP_USER" "$DATABASE"
    say "created database $DATABASE owned by $APP_USER"
  elif [ "$owner" != "$APP_USER" ]; then
    warn "database $DATABASE is owned by $owner, not $APP_USER"
  fi
  # Peer authentication over the unix socket, as the services connect.
  (cd / && runuser -u "$APP_USER" -- psql -X -q -tA -h /var/run/postgresql -d "$DATABASE" -c 'select 1') >/dev/null ||
    fail "$APP_USER cannot connect to $DATABASE over /var/run/postgresql (pg_hba.conf needs peer authentication for local connections)"
  step "npm run platform:migrate"
  app_npm "$NEXT_DIR" run platform:migrate
}

# Copies the units systemd has now, as the units of the release in $APP_DIR, when nothing recorded them yet: the
# hand-deployed tree's units, the first time. A rollback to that tree puts them back exactly.
record_installed_units() {
  id=$1
  [ ! -d "$STATE_DIR/units/$id" ] || return 0
  rm -rf "$STATE_DIR/units/$id.new"
  install -d -m 0700 "$STATE_DIR/units/$id.new"
  for unit in $UNITS; do
    [ ! -f "$UNIT_DIR/$unit.service" ] || cp -p "$UNIT_DIR/$unit.service" "$STATE_DIR/units/$id.new/"
  done
  mv "$STATE_DIR/units/$id.new" "$STATE_DIR/units/$id"
  say "recorded the units of release $id for a rollback"
}

# The worker and the bot first, together (the worker may take up to its 60 s drain), while the app still serves; then
# the app. Only units that exist: the hand-deployed release has no worker.
stop_units() {
  first=""
  for unit in aqd-platform-worker aqd-teach-whatsapp; do
    [ ! -f "$UNIT_DIR/$unit.service" ] || first="$first $unit.service"
  done
  # shellcheck disable=SC2086 # a list of unit names, split on purpose
  [ -z "$first" ] || systemctl stop $first || true
  [ ! -f "$UNIT_DIR/aqd-teach-agent.service" ] || systemctl stop aqd-teach-agent.service || true
}

# The hand deploy's drop-ins. A drop-in's EnvironmentFile= comes after the unit's own, so systemd lets its values win
# over $ENV_FILE: one that still names an old env file brings back the old values (a dead quick-tunnel AQD_PUBLIC_URL)
# over everything set with ops.sh set-env. What to do with one drop-in ($1) of a unit that reads $ENV_FILE, by its
# EnvironmentFile= lines in [Service] that name a file of $LEGACY_ENV_FILES ("legacy lines"); prints one word:
#   keep     it has none (an operator's own drop-in, or one rewritten already)
#   move     the legacy lines are all it sets: the whole file goes aside
#   rewrite  it sets other things too (After=postgresql.service, Requires=, Environment=, ...): when $2 is given, the
#            file without its legacy lines is written there, each replaced by a comment with $3
#   unsafe   it has legacy lines, but also a line continuation (a trailing backslash) or an empty EnvironmentFile= (which
#            resets the list, $ENV_FILE included): taking lines out one by one could change what the rest means
# It reads the lines as systemd does: \n, \r\n and a lone \r each end a line, and a UTF-8 byte order mark at the start
# of the file is skipped (a drop-in saved by a Windows editor still applies, so it must not pass for "keep"). A rewrite
# ends its lines with \n only.
legacy_dropin_plan() {
  LC_ALL=C awk -v legacy="$LEGACY_ENV_FILES" -v out="${2:-}" -v note="${3:-}" '
    BEGIN { n = split(legacy, files, " "); for (i = 1; i <= n; i++) known[files[i]] = 1 }
    function systemd_line(raw,    text, value) {
      text = raw
      sub(/^[ \t]+/, "", text)
      sub(/[ \t]+$/, "", text)
      if (text ~ /\\$/) unsafe = 1
      if (text ~ /^\[.*\]$/) { section = text; kept[++k] = raw; return }
      if (section == "[Service]" && text ~ /^EnvironmentFile[ \t]*=/) {
        value = text
        sub(/^EnvironmentFile[ \t]*=[ \t]*/, "", value)
        sub(/^-/, "", value)
        if (value == "") unsafe = 1
        else if (value in known) { legacy_lines++; kept[++k] = "# " text " " note; return }
      }
      if (text != "" && text !~ /^[#;]/) other = 1
      kept[++k] = raw
    }
    {
      record = $0
      if (NR == 1 && substr(record, 1, 3) == "\357\273\277") record = substr(record, 4)
      sub(/\r$/, "", record)
      pieces = split(record, piece, "\r")
      if (pieces == 0) systemd_line("")
      for (i = 1; i <= pieces; i++) systemd_line(piece[i])
    }
    END {
      if (!legacy_lines) print "keep"
      else if (unsafe) print "unsafe"
      else if (!other) print "move"
      else {
        if (out != "") { for (i = 1; i <= k; i++) print kept[i] > out; close(out) }
        print "rewrite"
      }
    }
  ' "$1"
}

# Sets the hand deploy's drop-ins aside, for a release whose units read $ENV_FILE. The carry-over merged the values of
# every env file the old units and their drop-ins name, before the first such release was activated; the files stay
# where they are. On every activation, so it also catches drop-ins that a rollback to the hand-deployed release put
# back or that an install from before this step left in place, and does nothing once they are aside. Not in
# prepare_env: until the swap the hand-deployed release runs, and must still read its own files if it restarts.
# A drop-in it cannot set aside stays in place with a warning; it never stops the activation. activate_units reloads
# systemd afterwards.
retire_legacy_dropins() {
  for unit in $ENV_UNITS; do
    for file in "$UNIT_DIR/$unit.service.d"/*.conf; do
      [ -f "$file" ] || continue
      plan=$(legacy_dropin_plan "$file") || plan=""
      case $plan in move | rewrite | unsafe) ;; *) continue ;; esac
      saved=$LEGACY_DROPINS/$unit.${file##*/}
      if [ "$plan" = unsafe ]; then
        put_back=""
        if hand_deploy_reachable; then put_back=" (a rollback to the hand-deployed release puts it back from there)"; fi
        warn "$file names an env file of the hand deploy, whose values then override $ENV_FILE, but it has a line continuation or an empty EnvironmentFile=, which this does not rewrite: it is left in place. Move it to $saved by hand$put_back, or take those lines out; then systemctl daemon-reload and ops.sh restart all"
        continue
      fi
      # A copy kept from before: the same file (a run cut off after saving it) is fine, another one is not replaced.
      if [ -e "$saved" ] && ! cmp -s "$file" "$saved"; then
        warn "$file names an env file of the hand deploy, whose values then override $ENV_FILE; it is left in place because $saved, kept from before, differs from it. Compare the two and move one of them by hand"
        continue
      fi
      if [ ! -d "$LEGACY_DROPINS" ] && ! install -d -m 0700 "$LEGACY_DROPINS"; then
        warn "could not create $LEGACY_DROPINS; $file is left in place and overrides $ENV_FILE"
        continue
      fi
      if [ "$plan" = move ]; then
        if mv -f "$file" "$saved"; then
          say "moved $file to $saved: it only pointed $unit.service at env files of the hand deploy, whose values are in $ENV_FILE"
        else
          warn "could not move $file to $saved; it is left in place and overrides $ENV_FILE"
        fi
        continue
      fi
      # The original first (a copy renamed into place), then the file without its legacy lines in its place.
      if [ ! -e "$saved" ] && ! { cp -p "$file" "$saved.new" && mv -f "$saved.new" "$saved"; }; then
        warn "could not save $file to $saved; it is left in place and overrides $ENV_FILE"
        continue
      fi
      dropin_temp=$(mktemp "$file.XXXXXX") || { warn "could not rewrite $file; it is left in place and overrides $ENV_FILE"; continue; }
      ENV_TEMPS="$ENV_TEMPS $dropin_temp"
      if legacy_dropin_plan "$file" "$dropin_temp" "(set aside by install.sh: its values are in $ENV_FILE; the original drop-in is $saved)" >/dev/null &&
        chmod 0644 "$dropin_temp" && chown root:root "$dropin_temp" && mv -f "$dropin_temp" "$file"; then
        say "rewrote $file without its EnvironmentFile= lines naming env files of the hand deploy (their values are in $ENV_FILE); the original is $saved"
      else
        warn "could not rewrite $file; it is left in place and overrides $ENV_FILE (the original is saved as $saved)"
      fi
    done
  done
}

# Puts the drop-ins retire_legacy_dropins set aside back exactly as they were (a rewritten one is replaced by its
# original), for the hand-deployed release, whose units read their env files through them.
restore_legacy_dropins() {
  for saved in "$LEGACY_DROPINS"/*.conf; do
    [ -f "$saved" ] || continue
    entry=${saved##*/}
    unit=""
    for candidate in $ENV_UNITS; do
      case $entry in "$candidate".?*) unit=$candidate ;; esac
    done
    if [ -z "$unit" ]; then
      warn "$saved is not named <unit>.<drop-in> for one of the units $ENV_UNITS; it is not put back"
      continue
    fi
    dropin=$UNIT_DIR/$unit.service.d/${entry#"$unit".}
    if { [ -d "${dropin%/*}" ] || install -d -m 0755 "${dropin%/*}"; } && mv -f "$saved" "$dropin"; then
      say "put back $dropin, a drop-in of the hand-deployed release"
    else
      warn "could not put $saved back as $dropin; the hand-deployed $unit.service reads its env files through it: move it back by hand, then systemctl daemon-reload and ops.sh restart all"
    fi
  done
}

# Whether a rollback can still bring the hand-deployed release back: its tree is the previous release and its units are
# recorded. The deploy after the first one removes that tree (and, once healthy, its units) for good.
hand_deploy_reachable() {
  [ "$(release_id "$PREV_DIR")" = legacy ] && [ -d "$STATE_DIR/units/legacy" ]
}

# The drop-ins in $LEGACY_DROPINS wait there for a rollback to the hand-deployed release. Once that release is gone,
# nothing will put them back, so they move to a dated directory beside it, kept for reference only (and ops.sh status
# stops pointing at a rollback that cannot happen). Never fails: it runs after a deploy is already healthy.
archive_legacy_dropins() {
  [ -d "$LEGACY_DROPINS" ] || return 0
  if rmdir "$LEGACY_DROPINS" 2>/dev/null; then return 0; fi
  retired=$LEGACY_DROPINS.retired-$(date -u +%Y%m%dT%H%M%SZ)
  if mv "$LEGACY_DROPINS" "$retired"; then
    say "the hand-deployed release can no longer be rolled back to, so its drop-ins set aside in $LEGACY_DROPINS are kept for reference only, in $retired"
  else
    warn "could not move $LEGACY_DROPINS to $retired; the hand-deployed release, whose drop-ins they are, can no longer be rolled back to, so nothing will put them back"
  fi
}

# Installs the recorded units of a release: each unit it has is installed, enabled and started; a unit it does not have
# (the worker, for the hand-deployed release) is stopped, disabled and removed. Every step that matters checks its own
# result: swap_releases calls this from an `if`, where set -e does nothing.
activate_units() {
  id=$1
  src=$STATE_DIR/units/$id
  [ -d "$src" ] || fail "no units recorded for release $id"
  present=""
  for unit in $UNITS; do
    if [ -f "$src/$unit.service" ]; then
      install -m 0644 -o root -g root "$src/$unit.service" "$UNIT_DIR/$unit.service" ||
        fail "could not install $UNIT_DIR/$unit.service of release $id, the release now in $APP_DIR; its units are only partly installed and stopped"
      present="$present $unit"
    elif [ -f "$UNIT_DIR/$unit.service" ]; then
      systemctl disable --now "$unit.service" 2>/dev/null || true
      rm -f "$UNIT_DIR/$unit.service" ||
        fail "could not remove $UNIT_DIR/$unit.service, which release $id (now in $APP_DIR) does not have; its units are only partly installed and stopped"
      say "removed $unit.service (release $id has none)"
    fi
  done
  # The hand deploy's drop-ins: back for its own release, aside for every other (they would override $ENV_FILE).
  if [ "$id" = legacy ]; then
    restore_legacy_dropins
  else
    retire_legacy_dropins
    for unit in $present; do
      for file in "$UNIT_DIR/$unit.service.d"/*.conf; do
        [ ! -f "$file" ] || say "NOTE: $file overrides parts of $unit.service and is left in place (systemctl cat $unit)"
      done
    done
  fi
  systemctl daemon-reload ||
    fail "systemctl daemon-reload failed after installing the units of release $id (now in $APP_DIR); its units are stopped"
  for unit in $present; do
    systemctl reset-failed "$unit.service" 2>/dev/null || true
    systemctl enable --quiet "$unit.service" || warn "could not enable $unit.service"
  done
  missing=""
  for key in $WORKER_KEYS; do has_value "$key" "$ENV_FILE" || missing="$missing $key"; done
  for unit in $present; do
    if [ "$unit" = aqd-platform-worker ] && [ -n "$missing" ]; then
      warn "aqd-platform-worker is enabled but not started: it needs$missing (ops.sh set-env NAME, then ops.sh restart worker)"
      continue
    fi
    systemctl restart "$unit.service" || warn "could not start $unit.service (ops.sh logs ${unit#aqd-})"
  done
}

healthy() {
  waited=0
  while [ "$waited" -lt "$HEALTH_SECONDS" ]; do
    curl -fs --max-time 3 -o /dev/null "$HEALTH_URL" && return 0
    sleep 3
    waited=$((waited + 3))
  done
  return 1
}

report() {
  # The health route answers which provider keys are configured, as booleans.
  say "health: $(curl -fsS --max-time 5 "$HEALTH_URL" 2>&1 || true)"
  sleep 10
  for unit in $UNITS; do
    [ -f "$UNIT_DIR/$unit.service" ] || continue
    state=$(systemctl is-active "$unit.service" 2>/dev/null || true)
    restarts=$(systemctl show -p NRestarts --value "$unit.service" 2>/dev/null || echo 0)
    line=$(printf '%-22s %s' "$unit" "$state")
    [ "${restarts:-0}" = 0 ] || line="$line (restarted $restarts times: ops.sh logs ${unit#aqd-})"
    say "$line"
  done
}

prune_units() {
  keep_current=$(release_id "$APP_DIR")
  keep_prev=$(release_id "$PREV_DIR")
  for unit_dir in "$STATE_DIR/units"/*; do
    [ -d "$unit_dir" ] || continue
    id=${unit_dir##*/}
    [ "$id" = "$keep_current" ] || [ "$id" = "$keep_prev" ] || rm -rf "$unit_dir"
  done
  hand_deploy_reachable || archive_legacy_dropins
}

record_history() { printf '%s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" >>"$STATE_DIR/history"; }

# Swaps $APP_DIR and $PREV_DIR, trees and units, and restarts on the release that comes back. Used by --rollback and
# by a deploy whose release failed its health check. Returns 0 when that release answers /api/health, 1 when it does
# not, and stops the install (fail) when the swap itself cannot be done. It is only ever called from an `if`, where
# set -e does nothing, so every step checks its own result.
swap_releases() {
  [ -d "$APP_DIR" ] || fail "there is no release in $APP_DIR to swap out"
  [ -d "$PREV_DIR" ] || fail "there is no previous release in $PREV_DIR to swap back to"
  target=$(release_id "$PREV_DIR")
  [ -d "$STATE_DIR/units/$target" ] || fail "no units are recorded for the previous release ($target)"
  step "swap back to release $target"
  stop_units
  mv "$APP_DIR" "$SWAP_DIR" ||
    fail "could not move $APP_DIR aside, so nothing was swapped; its units are stopped (ops.sh restart)"
  if ! mv "$PREV_DIR" "$APP_DIR"; then
    mv "$SWAP_DIR" "$APP_DIR" ||
      fail "could not move $PREV_DIR to $APP_DIR, nor $SWAP_DIR back; the install puts a release back in $APP_DIR when it runs again"
    fail "could not move $PREV_DIR to $APP_DIR; $APP_DIR is as it was, with its units stopped (ops.sh restart)"
  fi
  # The release to run is in place; a $SWAP_DIR left over becomes $PREV_DIR on the next install or rollback.
  mv "$SWAP_DIR" "$PREV_DIR" || warn "could not move $SWAP_DIR to $PREV_DIR; the next install or rollback does"
  activate_units "$target"
  if healthy; then
    say "release $target is back and healthy"
    report
    return 0
  fi
  say "release $target did not answer $HEALTH_URL within ${HEALTH_SECONDS}s either"
  journalctl -u aqd-teach-agent.service -n 30 --no-pager -o cat 2>/dev/null || true
  return 1
}

install_self() {
  [ "$0" = "$SELF" ] && return 0
  install -o root -g root -m 0755 "$0" "$SELF.new"
  mv -f "$SELF.new" "$SELF"
}

deploy() {
  preflight
  recover_interrupted_swap
  ensure_dirs
  ensure_swap
  prepare_env
  unpack
  build
  ensure_database

  step "swap in $VERSION"
  current=""
  replace=""
  rm -rf "$REPLACED_DIR"
  if [ -d "$APP_DIR" ]; then
    current=$(release_id "$APP_DIR")
    record_installed_units "$current"
  fi
  if [ -n "$current" ] && [ "$current" = "$VERSION" ] && [ -d "$PREV_DIR" ]; then
    # The same commit again (or a rerun after a failure past the swap): the tree it replaces is a copy of itself, so
    # the release before it stays the one a rollback goes back to.
    replace=1
  else
    # Removed before the units stop, so the downtime is only the renames and the restarts.
    rm -rf "$PREV_DIR"
  fi
  stop_units
  if [ -n "$replace" ]; then
    mv "$APP_DIR" "$REPLACED_DIR"
  elif [ -n "$current" ]; then
    mv "$APP_DIR" "$PREV_DIR"
  fi
  mv "$NEXT_DIR" "$APP_DIR"
  activate_units "$VERSION"

  step "health"
  if healthy; then
    say "deployed $VERSION (previous: ${current:-none})"
    report
    record_history deployed "$VERSION"
    prune_units
    install_self
    rm -rf "$REPLACED_DIR"
    rm -f "$TARBALL"
    return 0
  fi
  say "the app did not answer $HEALTH_URL within ${HEALTH_SECONDS}s; its last lines:"
  journalctl -u aqd-teach-agent.service -n 40 --no-pager -o cat 2>/dev/null || true
  record_history failed "$VERSION"
  if [ -n "$replace" ]; then
    # The tree it replaced was the same commit; the release to go back to is the one in $PREV_DIR.
    rm -rf "$REPLACED_DIR"
    current=$(release_id "$PREV_DIR")
  fi
  if [ -n "$current" ]; then
    if swap_releases; then
      record_history rolled-back-to "$current"
      fail "$VERSION was not healthy; release $current is running again and $VERSION is kept in $PREV_DIR"
    fi
    record_history rolled-back-unhealthy "$current"
    fail "$VERSION was not healthy, and release $current, swapped back in, does not answer $HEALTH_URL either (ops.sh logs app); $VERSION is kept in $PREV_DIR"
  fi
  fail "$VERSION was not healthy and there is no previous release to go back to"
}

rollback() {
  recover_interrupted_swap
  from=$(release_id "$APP_DIR")
  if swap_releases; then
    record_history rolled-back "$from->$(release_id "$APP_DIR")"
    say "rolled back from $from; run ops.sh rollback again to return to it"
  else
    record_history rollback-unhealthy "$from->$(release_id "$APP_DIR")"
    fail "rolled back, but the app is not healthy: ops.sh logs app"
  fi
}

case ${1:-} in
  --rollback) rollback ;;
  '' | -*) fail "usage: install.sh <commit> | --rollback" ;;
  *)
    VERSION=$1
    case $VERSION in *[!0-9a-f]*) fail "the version must be a commit id in hex: $VERSION" ;; esac
    [ "${#VERSION}" -ge 7 ] && [ "${#VERSION}" -le 40 ] || fail "the version must be a commit id of 7 to 40 characters"
    TARBALL=$RELEASE_DIR/aqd-teach-agent-$VERSION.tgz
    deploy
    ;;
esac
