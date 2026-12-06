#!/bin/sh
# Deploy a commit (default: origin/main) of aqd-teach-agent to its VM, from anywhere in a checkout:
#   deploy/vm/deploy.sh [ref]
# It ships `git archive` of that commit: tracked files only, so nothing ignored (the .env files above all) can travel.
# install.sh then builds the release beside the running one, migrates the database, swaps it in, and rolls back by
# itself when /api/health does not answer; the app is down only for the swap and its restart (docs/platform/DEPLOY.md).
# SSH reaches the VM only from the operator's IP, through gcloud or, with AQD_VM_SSH_HOST set, plain ssh (vm-ssh.sh).
# Override the target with AQD_VM, AQD_VM_ZONE and AQD_VM_PROJECT, and the public address checked at the end with
# AQD_DEPLOY_PUBLIC_URL.
set -eu
REF=${1:-origin/main}
PUBLIC_URL=${AQD_DEPLOY_PUBLIC_URL:-https://app.suomoto.law}
HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=vm-ssh.sh source-path=SCRIPTDIR
. "$HERE/vm-ssh.sh"

cd "$(git rev-parse --show-toplevel)"
git fetch -q origin
COMMIT=$(git rev-parse --verify --quiet "$REF^{commit}") || { echo "no commit for $REF" >&2; exit 1; }
SHORT=$(git rev-parse --short "$COMMIT")
SUBJECT=$(git log -1 --format=%s "$COMMIT")
if [ -z "$(git branch -r --contains "$COMMIT" 2>/dev/null)" ]; then
  echo "NOTE: $SHORT is on no branch of origin; push it so the deployed commit can be found again." >&2
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM
RELEASE=aqd-teach-agent-$COMMIT.tgz
git archive --format=tar.gz -o "$tmp/$RELEASE" "$COMMIT"
# A tracked env file would be a secret in git already; refuse to carry one further.
if tar -tzf "$tmp/$RELEASE" | grep -E '(^|/)\.env($|\.)' | grep -v '\.env\.example$'; then
  echo "the archive of $SHORT contains an env file; refusing to deploy it" >&2
  exit 1
fi
git show "$COMMIT:deploy/vm/install.sh" >"$tmp/aqd-teach-install.sh"

echo "deploying $SHORT ($SUBJECT) to $VM${SSH_HOST:+ (direct SSH to $SSH_HOST)}"
vm_copy_to_tmp "$tmp/$RELEASE" "$tmp/aqd-teach-install.sh"
if ! vm_run "sudo sh /tmp/aqd-teach-install.sh $COMMIT"; then
  echo "" >&2
  echo "the install of $SHORT failed or the connection dropped. It keeps running on the VM if it was cut off:" >&2
  echo "  deploy/vm/ops.sh install-log    deploy/vm/ops.sh status" >&2
  exit 1
fi

echo ""
echo "deployed $SHORT ($SUBJECT)"
# The public entry, through the named tunnel and Cloudflare's edge, as the Email Worker reaches the app.
if health=$(curl -fsS --max-time 15 "$PUBLIC_URL/api/health" 2>&1); then
  echo "public health $PUBLIC_URL/api/health: $health"
else
  echo "public health $PUBLIC_URL/api/health did not answer: $health" >&2
  echo "the app is up on the VM; check the tunnel: deploy/vm/ops.sh logs tunnel" >&2
fi
