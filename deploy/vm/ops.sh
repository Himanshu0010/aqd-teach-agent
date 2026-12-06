#!/bin/sh
# Operate aqd-teach-agent on its VM from the operator's machine (docs/platform/DEPLOY.md, "Operating it"):
#
#   deploy/vm/ops.sh status                       units, deployed commit, /api/health, env names missing, platform:ops status
#   deploy/vm/ops.sh logs [app|worker|whatsapp|tunnel|all] [--since 30m] [--trace <id>] [--level warn] [--json] [-f] [--short|--raw]
#   deploy/vm/ops.sh ops <args...>                npm run platform:ops -- <args> on the VM (status, trace <id>, agents, ...)
#   deploy/vm/ops.sh psql                         interactive psql on aqd_platform as aqd-teach
#   deploy/vm/ops.sh psql [--write] -c <sql>      one statement, read-only unless --write
#   deploy/vm/ops.sh report [--days 7] [--json]   npm run platform:report: latency, review rate, sends, model cost, alerts
#   deploy/vm/ops.sh restart [app|worker|whatsapp|tunnel|all]
#   deploy/vm/ops.sh env-keys                     names in /etc/aqd-teach-agent.env and the tunnel env, never values
#   deploy/vm/ops.sh set-env NAME                 reads the value from stdin (not echoed) and writes it on the VM
#   deploy/vm/ops.sh unset-env NAME
#   deploy/vm/ops.sh rollback                     swap the previous release back in (run again to undo)
#   deploy/vm/ops.sh cleanup [--yes]              keep the two newest /opt/aqd-teach-agent.pre-* trees
#   deploy/vm/ops.sh install-log [lines]          the last deploy's or rollback's log
#   deploy/vm/ops.sh ssh                          a shell on the VM
#
# The VM side is remote-ops.sh, sent over SSH's stdin to `sudo sh -s` with the arguments quoted for that shell, so no
# argument is interpreted twice and no value (set-env) appears on a command line on either machine. SSH reaches the VM
# only from the operator's IP, through gcloud or, with AQD_VM_SSH_HOST set, plain ssh (vm-ssh.sh). Override the target
# with AQD_VM, AQD_VM_ZONE and AQD_VM_PROJECT.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
REMOTE=$HERE/remote-ops.sh
# shellcheck source=vm-ssh.sh source-path=SCRIPTDIR
. "$HERE/vm-ssh.sh"
# Ends the here-document that carries a set-env value. '#' is never in a value, so no value can end it early.
VALUE_END='AQD#END#OF#VALUE'

usage() {
  sed -n 's/^#   deploy\/vm\/ops.sh /  ops.sh /p' "$0" >&2
  exit 2
}

# One argument, quoted for the remote sh.
quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

# Runs `main <args>` of remote-ops.sh on the VM as root.
remote() {
  {
    cat "$REMOTE"
    printf '\nmain'
    for arg in "$@"; do printf ' %s' "$(quote "$arg")"; done
    printf '\n'
  } | vm_run 'sudo sh -s'
}

unit_arg() {
  case $1 in
    app | worker | whatsapp | tunnel | all | aqd-teach-agent | aqd-platform-worker | aqd-teach-whatsapp | aqd-teach-tunnel) return 0 ;;
    *) return 1 ;;
  esac
}

valid_name() {
  case $1 in '' | [!A-Z_]* | *[!A-Z0-9_]*)
    echo "an env name is capital letters, digits and underscores" >&2
    exit 2
    ;;
  esac
}

command=${1:-}
[ $# -eq 0 ] || shift
case $command in
  status | env-keys | rollback)
    remote "$command"
    ;;

  logs)
    which=all since=30m trace="" follow="" format=cat level="" json=""
    while [ $# -gt 0 ]; do
      case $1 in
        --since) [ $# -ge 2 ] || usage; since=$2; shift 2 ;;
        --since=*) since=${1#--since=}; shift ;;
        --trace) [ $# -ge 2 ] || usage; trace=$2; shift 2 ;;
        --trace=*) trace=${1#--trace=}; shift ;;
        --level) [ $# -ge 2 ] || usage; level=$2; shift 2 ;;
        --level=*) level=${1#--level=}; shift ;;
        --json) json=1; shift ;;
        -f | --follow) follow=1; shift ;;
        --short) format=short; shift ;;
        --raw) format=raw; shift ;;
        *) unit_arg "$1" || usage; which=$1; shift ;;
      esac
    done
    case $level in '' | debug | info | warn | warning | error) ;; *)
      echo "--level is debug, info, warn or error (the lowest level shown)" >&2
      exit 2
      ;;
    esac
    # Both are the VM-side reader's (platform:ops logs), which --short and --raw leave out.
    if [ -n "$level$json" ] && [ "$format" != cat ]; then
      echo "--level and --json read the structured lines through platform:ops logs; leave out --short and --raw" >&2
      exit 2
    fi
    # A level keeps only the processes' JSON records: the reader drops every other line, which it cannot match.
    if [ -n "$level" ]; then
      case $which in
        tunnel | aqd-teach-tunnel)
          echo "--level keeps only the structured log lines, and the tunnel (cloudflared) writes none; read its lines with: ops.sh logs tunnel" >&2
          exit 2
          ;;
        all) left_out="the tunnel's lines, Node's own warnings and crash stack traces" ;;
        *) left_out="Node's own warnings and crash stack traces" ;;
      esac
      echo "NOTE: --level shows only the structured log lines; $left_out are left out (ops.sh logs $which without --level, or with --raw, shows them)" >&2
    fi
    remote logs "$which" "$since" "$trace" "$follow" "$format" "$level" "$json"
    ;;

  ops)
    [ $# -gt 0 ] || set -- status
    remote ops "$@"
    ;;

  report)
    remote report "$@"
    ;;

  psql)
    if [ $# -eq 0 ]; then
      # A terminal: the command is fixed, so the only quoting is this line's.
      vm_run 'cd / && sudo -u aqd-teach psql -X -h /var/run/postgresql -d aqd_platform' -t
    else
      remote psql "$@"
    fi
    ;;

  restart)
    [ $# -le 1 ] || usage
    [ $# -eq 0 ] || unit_arg "$1" || usage
    remote restart "${1:-all}"
    ;;

  set-env)
    [ $# -eq 1 ] || usage
    valid_name "$1"
    if [ -t 0 ]; then
      # Echo goes off before the prompt shows, so nothing typed or pasted as soon as it appears is echoed.
      stty -echo
      # Ctrl-C (or a TERM) ends set-env: echo comes back and nothing is sent. Without the exit, bash (macOS's sh)
      # carries on reading after the trap, with echo on, so the next value typed or pasted shows and is sent.
      trap 'stty echo' EXIT
      trap 'stty echo; printf "\n" >&2; exit 130' INT
      trap 'stty echo; printf "\n" >&2; exit 143' TERM
      printf 'Value for %s (not shown): ' "$1" >&2
      IFS= read -r value || true
      stty echo
      trap - EXIT INT TERM
      printf '\n' >&2
    else
      IFS= read -r value || true
    fi
    value=${value%"$(printf '\r')"}
    [ -n "$value" ] || { echo "no value given" >&2; exit 2; }
    case $value in *[!A-Za-z0-9._~+/=:@%,?\&\!*-]*)
      echo "$1: the value holds a character this tool does not write (quotes, spaces, \$, # or backslash); generate secrets with: openssl rand -hex 32" >&2
      exit 2
      ;;
    esac
    # printf is a shell builtin: the value reaches SSH's stdin without appearing in any process's arguments.
    {
      cat "$REMOTE"
      printf '\nmain set-env %s <<'"'"'%s'"'"'\n%s\n%s\n' "$(quote "$1")" "$VALUE_END" "$value" "$VALUE_END"
    } | vm_run 'sudo sh -s'
    ;;

  unset-env)
    [ $# -eq 1 ] || usage
    valid_name "$1"
    remote unset-env "$1"
    ;;

  cleanup)
    [ $# -le 1 ] || usage
    [ $# -eq 0 ] || [ "$1" = --yes ] || usage
    remote cleanup "$@"
    ;;

  install-log)
    [ $# -le 1 ] || usage
    case ${1:-200} in *[!0-9]*) usage ;; esac
    remote install-log "${1:-200}"
    ;;

  ssh)
    vm_shell "$@"
    ;;

  *) usage ;;
esac
