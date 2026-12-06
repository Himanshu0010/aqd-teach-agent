#!/bin/sh
# How deploy.sh and ops.sh reach the VM; both source this file (docs/platform/DEPLOY.md, "Reaching the VM"). Two
# transports, with the same behaviour on the VM (the same command line for its login shell, the same stdin, stdout and
# stderr, -t for a terminal):
#   gcloud      the default: gcloud compute ssh / scp to $AQD_VM in $AQD_VM_ZONE of $AQD_VM_PROJECT
#   direct SSH  when AQD_VM_SSH_HOST (user@host) is set: plain ssh / scp with the key gcloud generated, which is in the
#               VM's metadata already (AQD_VM_SSH_KEY, default ~/.ssh/google_compute_engine). For when gcloud's session
#               needs an interactive reauthentication, which no script can give; gcloud is not called at all then.
# The firewall admits SSH from the operator's IP only, for either transport.
set -eu
VM=${AQD_VM:-aqd-teach-agent}
ZONE=${AQD_VM_ZONE:-asia-south1-a}
PROJECT=${AQD_VM_PROJECT:-suomotu}
SSH_HOST=${AQD_VM_SSH_HOST:-}
SSH_KEY=${AQD_VM_SSH_KEY:-$HOME/.ssh/google_compute_engine}
# gcloud's own known-hosts file (it keys its entries by instance id; direct SSH adds the host's under its address).
SSH_KNOWN_HOSTS=$HOME/.ssh/google_compute_known_hosts
SSH_CONNECT_TIMEOUT=15

if [ -n "$SSH_HOST" ]; then
  case $SSH_HOST in
    -* | *[!A-Za-z0-9@._:-]*)
      echo "AQD_VM_SSH_HOST is user@host (the VM's external address), not: $SSH_HOST" >&2
      exit 2
      ;;
  esac
  [ -r "$SSH_KEY" ] || {
    echo "AQD_VM_SSH_HOST is set, but there is no readable SSH key at $SSH_KEY (set AQD_VM_SSH_KEY to the key gcloud generated)" >&2
    exit 2
  }
fi

# ssh and scp with the gcloud key only, never asking anything (BatchMode: a missing key or a refused one fails at once
# instead of waiting for a password), a bounded connect, and a host key seen for the first time added to gcloud's
# known-hosts file while a changed one is refused.
direct_ssh() {
  ssh -i "$SSH_KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout="$SSH_CONNECT_TIMEOUT" \
    -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$SSH_KNOWN_HOSTS" "$@"
}
direct_scp() {
  scp -i "$SSH_KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout="$SSH_CONNECT_TIMEOUT" \
    -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$SSH_KNOWN_HOSTS" "$@"
}

# gcloud with its arguments. Its stdin and stdout are this shell's; its stderr reaches this shell's stderr line by line,
# and when it says gcloud's session needs a reauthentication, one hint follows naming the direct-SSH way round it. The
# exit status is gcloud's. With a terminal on stdin (ops.sh psql or ssh) gcloud keeps the terminal on stderr too: it can
# ask for the reauthentication itself then, and a prompt without a newline is not held back.
gcloud_vm() {
  if [ -t 0 ]; then
    gcloud "$@"
    return
  fi
  {
    gcloud_status=$(
      {
        { gcloud "$@" 2>&1 1>&4 4>&- 3>&- || echo "$?" >&3; } | gcloud_reauth_hint >&2 3>&- 4>&-
      } 3>&1
    )
  } 4>&1
  return "${gcloud_status:-0}"
}

# Copies stdin to stdout line by line, then adds the hint when a line was gcloud's reauthentication failure
# ("Reauthentication failed. cannot prompt during non-interactive execution").
gcloud_reauth_hint() {
  awk '
    { print; fflush() }
    tolower($0) ~ /reauthentication|cannot prompt during non-interactive/ { reauth = 1 }
    END {
      if (!reauth) exit
      print ""
      print "gcloud wants an interactive sign-in again (gcloud auth login), which a script cannot give. The VM also takes"
      print "plain SSH with the key gcloud made: set AQD_VM_SSH_HOST=<user>@<the VM\047s external IP> (and AQD_VM_SSH_KEY if"
      print "the key is not ~/.ssh/google_compute_engine) and run the same command again; it then goes by ssh and scp,"
      print "without gcloud. See \"Reaching the VM\" in docs/platform/DEPLOY.md."
    }'
}

# Runs one command line on the VM (its login shell reads it, as it reads gcloud's --command) with this shell's stdin,
# stdout and stderr; ssh options such as -t (a terminal) follow the command line.
vm_run() {
  vm_command=$1
  shift
  if [ -n "$SSH_HOST" ]; then
    direct_ssh "$@" -- "$SSH_HOST" "$vm_command"
  elif [ $# -gt 0 ]; then
    gcloud_vm compute ssh "$VM" --zone="$ZONE" --project="$PROJECT" --quiet --command="$vm_command" -- "$@"
  else
    gcloud_vm compute ssh "$VM" --zone="$ZONE" --project="$PROJECT" --quiet --command="$vm_command"
  fi
}

# A shell on the VM. Arguments go to gcloud compute ssh, or with direct SSH to the VM after the host (a command to run).
vm_shell() {
  if [ -n "$SSH_HOST" ]; then
    direct_ssh -- "$SSH_HOST" "$@"
  else
    gcloud_vm compute ssh "$VM" --zone="$ZONE" --project="$PROJECT" --quiet "$@"
  fi
}

# Copies local files into the VM's /tmp.
vm_copy_to_tmp() {
  if [ -n "$SSH_HOST" ]; then
    direct_scp -- "$@" "$SSH_HOST:/tmp/"
  else
    gcloud_vm compute scp "$@" "$VM:/tmp/" --zone="$ZONE" --project="$PROJECT" --quiet
  fi
}
