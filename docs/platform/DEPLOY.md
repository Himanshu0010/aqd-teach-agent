# Deploying the platform to its VM

How the whole platform (the Next app, the platform worker, the WhatsApp bot and the public tunnel) is deployed to its Compute Engine VM, how to operate it from the operator's machine, and what to do when something goes wrong. The scripts are in [`deploy/vm/`](../../deploy/vm/). How the pilot is wired on Cloudflare (the agent address, the Email Worker, the routing rule) is in [PILOT_RUNBOOK.md](PILOT_RUNBOOK.md); the design is in [ARCHITECTURE.md](ARCHITECTURE.md).

Everything here runs from a checkout on the operator's machine with `gcloud` signed in, or with the SSH key gcloud generated when gcloud wants an interactive sign-in again (see "Reaching the VM"). Nothing is pushed to the VM by CI: a deploy is `deploy/vm/deploy.sh`, and everything else is `deploy/vm/ops.sh`.

## What runs where

```text
  sender's mail server                                      operator's machine (gcloud signed in, or gcloud's SSH key)
         │ SMTP to the shared agent address                   deploy/vm/deploy.sh   deploy/vm/ops.sh
         ▼                                                        │ gcloud compute ssh / scp, or ssh / scp
  Cloudflare Email Routing ──► Email Worker aqd-agent-email       │ (the firewall admits the operator's IP only)
                                 │ signed POST                    │
                                 ▼                                │
  https://app.suomoto.law/api/platform/ingress/email              │
  Cloudflare edge: /api/internal/* answered 404                   │
                                 │ named tunnel                   │
  ┌──────────────────────────────┼─────────── VM aqd-teach-agent ─┼─────────────────────────────────────┐
  │ project suomotu, zone asia-south1-a, Debian 12, e2-medium (2 vCPU, 4 GB), no service account        │
  │                              ▼                                ▼                                     │
  │  aqd-teach-tunnel ──► aqd-teach-agent: next start on 127.0.0.1:4310                                  │
  │  (cloudflared,        dashboard, owner APIs, mail ingress, WhatsApp RPC; queues jobs                 │
  │   dynamic user)                ▲ loopback RPC /api/internal/whatsapp                                 │
  │                    aqd-teach-whatsapp: the paired WhatsApp account (Baileys)                         │
  │                    aqd-platform-worker: leased jobs, its own Flue runtime, the models;               │
  │                       outbound mail as a signed POST to the Email Worker's /send                     │
  │  PostgreSQL 15 (unix socket, peer authentication as aqd-teach):                                      │
  │       aqd_platform (all platform state)   aqd_teach_whatsapp (WhatsApp conversations)                │
  │  /var/lib/aqd-teach-agent/runs: accounts (.auth), WhatsApp pairing (.whatsapp/auth.sqlite),          │
  │       teachings, run files, Flue journals                                                           │
  └─────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

| What | Where on the VM |
| --- | --- |
| The running release | `/opt/aqd-teach-agent` (owned by `aqd-teach`; `.deployed-source` holds its commit, written by root before the tree is handed to `aqd-teach` and never read through a symlink) |
| The previous release (the rollback target) | `/opt/aqd-teach-agent.prev` |
| A release being built | `/opt/aqd-teach-agent.next` (fresh on every deploy) |
| Hand-deployed releases from before this tooling | `/opt/aqd-teach-agent.pre-*` (left alone; `ops.sh cleanup` keeps the newest two) |
| Node 22 | `/opt/aqd-node` (a symlink to the unpacked Node release) |
| The environment of the app, worker and bot | `/etc/aqd-teach-agent.env` (0640 `root:aqd-teach`) |
| The tunnel token | `/etc/aqd-teach-tunnel.env` (0600 `root`, `TUNNEL_TOKEN=...`) |
| Data that every deploy and rollback keeps | `/var/lib/aqd-teach-agent` (`AQD_RUNS_DIR=/var/lib/aqd-teach-agent/runs`) |
| Units | `/etc/systemd/system/aqd-teach-agent.service`, `aqd-platform-worker.service`, `aqd-teach-whatsapp.service`, `aqd-teach-tunnel.service` |
| Deploy state (each release's recorded units, the deploy history, the hand deploy's drop-ins set aside in `legacy-dropins/`, or in `legacy-dropins.retired-<time>/` for reference once the hand-deployed version is gone) | `/var/lib/aqd-teach-deploy` (root only) |
| The last install's log | `/var/log/aqd-teach-install.log` (the one before it: `.1`) |
| The installer a rollback uses | `/usr/local/sbin/aqd-teach-install` (a copy of the last successful deploy's `install.sh`) |
| Logs | journald only (the VM has no service account, so no Cloud Logging); read over SSH with `ops.sh logs` |

### The files in `deploy/vm/`

| File | Runs on | What it does |
| --- | --- | --- |
| `deploy.sh [ref]` | operator's machine | `git archive` of one commit (default `origin/main`), copies it and `install.sh` to the VM's `/tmp`, runs the install, checks the public `/api/health` |
| `install.sh <commit>` / `--rollback` | VM, as root | builds the release beside the running one, migrates, swaps it in, rolls back by itself when it is not healthy |
| `ops.sh <command>` | operator's machine | status, logs, traces, `platform:ops`, the report, psql, restarts, env names and values, rollback, cleanup |
| `remote-ops.sh` | VM, as root | the VM side of `ops.sh`; sent over SSH's stdin on every call, never installed |
| `vm-ssh.sh` | operator's machine | how `deploy.sh` and `ops.sh` reach the VM (both source it): `gcloud compute ssh` / `scp`, or `ssh` / `scp` when `AQD_VM_SSH_HOST` is set |
| `*.service` | VM | the four units; `install.sh` installs the ones of the release it deploys |
| `env.example` | | every environment name the code reads, grouped, with a line each; no values |

## Reaching the VM

`deploy.sh` and `ops.sh` reach the VM over SSH in one of two ways (`deploy/vm/vm-ssh.sh`), with the same result on the VM either way: the same command line for its login shell (`sudo sh -s` with `remote-ops.sh` on stdin, `sudo sh /tmp/aqd-teach-install.sh <commit>`, psql with `-t` for a terminal), the same stdin, stdout and stderr, and a `set-env` value only ever on stdin, never on a command line.

- **gcloud, the default.** `gcloud compute ssh` and `gcloud compute scp` to `aqd-teach-agent` in zone `asia-south1-a` of project `suomotu` (override with `AQD_VM`, `AQD_VM_ZONE` and `AQD_VM_PROJECT`), as the signed-in gcloud user.
- **Direct SSH.** gcloud's user session asks for an interactive reauthentication every few hours, and a script then fails with "Reauthentication failed. cannot prompt during non-interactive execution". Plain SSH with the key gcloud generated still works, because that key is in the VM's metadata already. With `AQD_VM_SSH_HOST` set, both scripts use `ssh` and `scp` and never call gcloud:

  ```sh
  export AQD_VM_SSH_HOST=<user>@<external IP>        # see below for both; they stay out of the repository
  export AQD_VM_SSH_KEY=~/.ssh/google_compute_engine  # the default: set it only for another key
  deploy/vm/ops.sh status
  ```

  Every call is `ssh` (or `scp`) with `-i "$AQD_VM_SSH_KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=~/.ssh/google_compute_known_hosts`: nothing ever prompts (a refused key fails at once instead of asking for a password), a host key seen for the first time is added to gcloud's known-hosts file under the VM's address (gcloud keeps its own entry under the instance id), and a changed one is refused. The user is the one `gcloud compute ssh` signs in as (its prompt shows `<user>@aqd-teach-agent`; usually the local user name). The external IP is on the VM's page in the Cloud console, or, while gcloud is signed in, `gcloud compute instances describe aqd-teach-agent --zone asia-south1-a --project suomotu --format='get(networkInterfaces[0].accessConfigs[0].natIP)'`; unless it is reserved, it changes when the VM is stopped and started. A missing key or a value that is not `user@host` stops the script before it connects. `ops.sh ssh` opens a shell either way; arguments after it go to `gcloud compute ssh` (such as `--command=uptime`) or, with direct SSH, to the VM as a command to run (`ops.sh ssh uptime`).
- **The hint.** Without `AQD_VM_SSH_HOST`, a gcloud call that fails with the reauthentication error ends with one hint that names `AQD_VM_SSH_HOST`. Any other failure shows gcloud's own output and keeps its exit status. `ops.sh psql` and `ops.sh ssh` on a terminal leave gcloud the terminal as it is, so it can ask for the reauthentication there itself. `gcloud auth login`, run by hand on a terminal, also ends it until the next reauthentication.

Either way the firewall admits SSH from the operator's IP only.

## First deploy

The VM already runs a hand-deployed version: the app in `/opt/aqd-teach-agent` with its own `.env`, the bot with `/etc/aqd-teach-whatsapp.env`, and a quick tunnel. The first deploy moves it to the layout above without losing the WhatsApp pairing or the accounts.

1. **Reach the VM.** `deploy/vm/ops.sh ssh` must open a shell (through gcloud or direct SSH: "Reaching the VM"). SSH is admitted from the operator's IP only; when that IP changes, update the source range of the VM's SSH firewall rule.
2. **Create the tunnel token file.** In Cloudflare (Zero Trust, Networks, Tunnels, the `aqd-teach-agent` tunnel, "Install connector"), copy the token: the long string after `--token`. Then:

   ```sh
   deploy/vm/ops.sh set-env TUNNEL_TOKEN        # paste the token; it is not shown, and goes in no command line
   ```

   That writes `/etc/aqd-teach-tunnel.env` as root with mode 0600. The tunnel's public hostname (`app.suomoto.law` to `http://127.0.0.1:4310`, and the rule that answers `/api/internal/*` with 404) is configured remotely in Cloudflare, not on the VM. `install.sh` refuses to start without this file, before it changes anything, so the platform never ends up without a public entry.
3. **Deploy.** From a checkout whose `origin/main` holds this tooling:

   ```sh
   deploy/vm/deploy.sh
   ```

   On this first run `install.sh`:
   - writes `/etc/aqd-teach-agent.env` from the old tree's `.env`, `/etc/aqd-teach-whatsapp.env`, any other file the old units name with `EnvironmentFile=`, and the old units' `Environment=` lines. It prints the names it carried over and never a value. Within one file the last value of a repeated name counts, as dotenv, `node --env-file` and systemd read it. Between sources, a name already in the file (set with `ops.sh set-env` before this deploy) keeps its value, then the app's `.env` wins over the bot's env file, which wins over the old units (for each unit, systemd's own order: its `EnvironmentFile=` files, a later one first, over its `Environment=` lines); where two sources disagree it says which names. `Environment=` lines are split and unquoted as systemd does, so `Environment="NAME=one two"` carries over as `one two`; a line with escapes (`\`) or specifiers (`%`), and a value an env file cannot hold as written (a quote, a `#`, blanks at either end), is not carried over, and the warning names it to set with `ops.sh set-env`. It skips `PATH`, `HOME`, `NODE_ENV` and the like, which the units set themselves. This carry-over happens once (`/var/lib/aqd-teach-deploy/env-migrated` marks it done);
   - replaces a quick-tunnel `AQD_PUBLIC_URL` (`*.trycloudflare.com`) with `https://app.suomoto.law/`, and adds `AQD_RUNS_DIR` and `AQD_PLATFORM_DATABASE_URL=postgresql://aqd-teach@/aqd_platform?host=/var/run/postgresql` when they are missing;
   - adds a 2 GB swapfile once if the VM has no swap (`next build` on 4 GB beside the running platform can run out of memory);
   - unpacks the release into `/opt/aqd-teach-agent.next`, runs `npm ci` and `npm run build` there as `aqd-teach` (the running version keeps serving), creates the role `aqd-teach` and the database `aqd_platform` if they are missing, and runs `npm run platform:migrate`;
   - records the old units, so a rollback can put the hand-deployed version back exactly; stops the bot (and the worker, from the second deploy on), then the app; moves `/opt/aqd-teach-agent` to `/opt/aqd-teach-agent.prev` and the new tree into its place; installs the four new units (the tunnel unit replaces the quick tunnel); starts them; and waits up to 90 s for `http://127.0.0.1:4310/api/health`;
   - sets aside, with the new units, the hand deploy's drop-ins that point a unit at its old env files (see "The hand deploy's drop-ins" below), so that nothing the old files hold overrides `/etc/aqd-teach-agent.env`.

   It ends with a warning that names every required variable without a value. The worker is enabled but not started while `AQD_AGENT_EMAIL_ADDRESS` or `AQD_PLATFORM_DATABASE_URL` is missing.

   **The hand deploy's drop-ins.** The hand-deployed VM had drop-ins such as `aqd-teach-agent.service.d/whatsapp.conf` (`EnvironmentFile=/etc/aqd-teach-whatsapp.env`) and `aqd-teach-whatsapp.service.d/postgres.conf` (`After=` and `Requires=postgresql.service`, and `EnvironmentFile=/etc/aqd-teach-whatsapp-db.env`). A drop-in's `EnvironmentFile=` comes after the unit's own, so its values win over `/etc/aqd-teach-agent.env`: left in place, the old files bring back old values (a dead quick-tunnel `AQD_PUBLIC_URL`) over anything set with `ops.sh set-env`. The carry-over has merged their values by then, so whenever `install.sh` installs the units of a release other than the hand-deployed one, it looks at every drop-in of the app, worker and bot for `EnvironmentFile=` lines in `[Service]` that name one of the hand deploy's env files (`/etc/aqd-teach-whatsapp.env`, `/etc/aqd-teach-whatsapp-db.env`, the old tree's `.env`), and then reloads systemd before the units start:
   - a drop-in whose only settings are such lines is moved to `/var/lib/aqd-teach-deploy/legacy-dropins/<unit>.<name>` (for example `aqd-teach-agent.whatsapp.conf`);
   - a drop-in that sets other things too keeps them: its original is saved there under the same naming, and it is rewritten in place with each of those lines turned into a comment that says where the original is (`postgres.conf` keeps `After=` and `Requires=postgresql.service`);
   - a drop-in it cannot rewrite safely (a line continuation, or an empty `EnvironmentFile=`, which resets the list and with it `/etc/aqd-teach-agent.env`), or one whose saved copy already exists with other text, is left in place with a warning that says what to move by hand; it never stops the deploy;
   - a drop-in that names none of those files (an operator's own) is left in place with a `NOTE`.

   It reads a drop-in's lines as systemd does, so one saved with Windows line endings (`\r\n`, or a lone `\r`) or a byte order mark is set aside like any other rather than passing for an operator's own. This runs on every deploy and rollback, so a drop-in that a rollback to the hand-deployed version put back, or that an install from before this step left in place, goes aside on the next one, and once they are aside it does nothing. While the hand-deployed version is the previous release, a rollback to it puts them back exactly (a rewritten one is replaced by its original, mode and all), since its units read their env files through them. The second deploy removes that version for good (step 7), and once it is healthy it moves `legacy-dropins/` to `legacy-dropins.retired-<time>/`, kept for reference only: nothing puts those back, and `ops.sh status` stops mentioning them.
4. **Set what the hand deploy never had.** The platform's mail settings are the same values the Email Worker holds as secrets; take them from the operator's local `.env` (or password manager) without printing them:

   ```sh
   for name in AQD_AGENT_EMAIL_ADDRESS AQD_EMAIL_INGRESS_SECRET AQD_EMAIL_INGRESS_KEY_ID \
               AQD_EMAIL_SEND_URL AQD_EMAIL_SEND_SECRET AQD_EMAIL_SEND_KEY_ID; do
     grep "^$name=" .env | cut -d= -f2- | deploy/vm/ops.sh set-env "$name"
   done
   printf 'cloudflare-worker\n' | deploy/vm/ops.sh set-env AQD_MAIL_TRANSPORT
   openssl rand -hex 32 | deploy/vm/ops.sh set-env AQD_OPS_TOKEN      # once the operations branch is deployed
   deploy/vm/ops.sh env-keys                                           # names only; "missing:" should be empty
   deploy/vm/ops.sh restart all
   ```

   Optional ones (Gmail owners, operators who may flip the outbound stop, model overrides) are in [`deploy/vm/env.example`](../../deploy/vm/env.example).
5. **Point the Email Worker at the fixed address.** The Worker's `INGRESS_URL` becomes `https://app.suomoto.law/api/platform/ingress/email`. Redeploying the Worker with `wrangler` is a manual step, done once (the address no longer changes): see "Run it" in [PILOT_RUNBOOK.md](PILOT_RUNBOOK.md) for the command and its variables. This tooling never runs `wrangler`.
6. **Check it.** `deploy/vm/ops.sh status` shows the four units `active`, the commit, `/api/health` and anything missing. Then send a real message both ways (mail to the agent address, a WhatsApp message to the agent's number) and follow it in the logs (below), or run the live checks of the `aqd-platform-ops` skill.
7. **Later.** `deploy/vm/ops.sh cleanup` lists the `/opt/aqd-teach-agent.pre-*` trees it would remove (all but the newest two) and `cleanup --yes` removes them. The hand-deployed tree stays as `/opt/aqd-teach-agent.prev` until the second deploy replaces it, and from then on there is no rollback to the hand-deployed version (its drop-ins move to `legacy-dropins.retired-<time>/`); `/etc/aqd-teach-whatsapp.env` is no longer read by the new units but a rollback to the hand-deployed version uses it, so remove it by hand only once that rollback is no longer wanted.

## Routine deploy

```sh
deploy/vm/deploy.sh                 # origin/main
deploy/vm/deploy.sh origin/some-branch
deploy/vm/deploy.sh 1a2b3c4         # any commit
```

`deploy.sh` fetches, archives the commit (tracked files only), copies `aqd-teach-agent-<commit>.tgz` and the commit's own `install.sh` to the VM's `/tmp`, and runs `sudo sh /tmp/aqd-teach-install.sh <commit>`. The install runs in its own session on the VM, logging to `/var/log/aqd-teach-install.log`, and `deploy.sh` shows that log as it grows: if the SSH connection drops, the install carries on, and `ops.sh install-log` and `ops.sh status` show how it ended. At the end `deploy.sh` checks `https://app.suomoto.law/api/health` through Cloudflare's edge.

In order, with the platform serving throughout the first part:

1. Checks (Node 22.19 or newer, `cloudflared`, the tunnel token, at least 2 GB free on `/opt`, no env file in the release), the env file's defaults and missing names.
2. `npm ci` and `npm run build` in `/opt/aqd-teach-agent.next` as `aqd-teach`, with `HOME` and npm's cache in `/var/lib/aqd-teach-agent` and a 2 GB Node heap. The build gets no env file: nothing secret belongs in a build, and the route handlers read their configuration at run time.
3. `npm run platform:migrate` with the env file loaded. Migrations are forward-only and additive, so the running release keeps working on the migrated schema; a rollback does not undo them.
4. The swap: the worker (which finishes running jobs for up to 60 s) and the bot stop while the app still serves; then the app stops, three renames put the new tree in place, the release's units are installed, and the app, worker and bot start. The tunnel restarts last. The app is unreachable only for the renames and its start, typically 10 to 20 seconds; mail that arrives then is temp-failed by the Email Worker and retried by the sender, and WhatsApp messages wait on WhatsApp's side until the bot reconnects.
5. The health check: up to 90 s for `/api/health` (it answers, as booleans, which provider keys are configured). Then the state of each unit and how often it restarted.

Deploying the commit that is already running replaces its tree and keeps the real previous release as the rollback target. Running `install.sh` again after a failure is safe: a failure before the swap left the running release untouched, and a failure inside the swap is completed or undone on the next run.

## Rollback

- **Automatic.** When the new release's app does not answer `/api/health` within 90 s, `install.sh` prints the app's last log lines, swaps the previous release back (tree and units), restarts it, and exits 1. The failed release is kept in `/opt/aqd-teach-agent.prev` for a look. The last line says whether the release swapped back answers `/api/health`; if a rename or a unit install in that swap fails, it stops there and says what is where.
- **By hand.** `deploy/vm/ops.sh rollback` swaps `/opt/aqd-teach-agent` and `/opt/aqd-teach-agent.prev`, with the units each release was deployed with, and restarts. Run it again to swap back. It needs one finished deploy (it uses `/usr/local/sbin/aqd-teach-install`).
- **To the hand-deployed version.** Only while it is the previous release, between the first deploy and the second (`ops.sh status` says so: "a rollback to it puts them back"). Its own units come back exactly, with the drop-ins set aside in `/var/lib/aqd-teach-deploy/legacy-dropins`: the app reads its old `.env`, the bot `/etc/aqd-teach-whatsapp.env`, the tunnel is the quick tunnel again (so `app.suomoto.law` stops answering and the public address is a new `trycloudflare.com` one), and the worker unit is removed (`ops.sh restart all` then restarts the other three and notes the worker; `ops.sh restart worker` says it is not installed). Use it only to get going again, then deploy a fixed release.
- **Never rolled back:** the database schema (migrations are forward-only), `/etc/aqd-teach-agent.env`, and the data in `/var/lib/aqd-teach-agent`.

## Logs and traces

The units log to journald under their own identifiers (`aqd-teach-agent`, `aqd-platform-worker`, `aqd-teach-whatsapp`, `aqd-teach-tunnel`). Nothing leaves the VM; read them over SSH:

```sh
deploy/vm/ops.sh logs                          # all four units, last 30 minutes
deploy/vm/ops.sh logs worker --since 2h        # one unit: app, worker, whatsapp or tunnel
deploy/vm/ops.sh logs worker -f                # follow (Ctrl-C to stop)
deploy/vm/ops.sh logs --trace <id> --since 1d  # only lines with that id, from every unit
deploy/vm/ops.sh logs --level warn --since 2h  # structured lines at warn or above only (debug, info, warn or error); see below
deploy/vm/ops.sh logs worker --json | jq .     # one JSON object per line (a plain line as {"raw": …})
deploy/vm/ops.sh logs --short                  # with time and unit on each line
deploy/vm/ops.sh ops trace <id>                # npm run platform:ops -- trace <id> on the VM
deploy/vm/ops.sh install-log                   # the last deploy's or rollback's output
```

- The worker writes one JSON line per event (`{"ts":…,"severity":…,"event":…}` with ids such as `attemptId`, never mail content), and nothing else: once a minute that is the `worker.health` event (`queued`, `oldestQueuedAgeMs`, `unknownEffects`, `unknownNotices`, `failedJobs`, `inFlight`, `overdueSchedules`, `stalledJobs`, `deadJobs` and `alerts`), a warning while any alert stands. There is no plain health line.
- When the deployed release has `npm run platform:ops` (the operations branch: `AQD_LOG_FORMAT=json` structured logs, `AQD_OPS_TOKEN`, `GET /api/ops/*`), `ops.sh logs` pipes the plain lines through `platform:ops logs` to make them readable (`--raw` skips that), `ops.sh status` adds `platform:ops status`, and `ops.sh ops <args>` runs it (`status`, `trace <id>`, `agents`, `agent <id>`, `jobs`, `logs …`). A release without it gets a note and the closest answer from systemd and the logs (`ops trace <id>` becomes a seven-day search of every unit's log for the id). `--level` and `--json` are that reader's, so they need it, and they do not combine with `--short` or `--raw`; `--trace` keeps the lines that carry the id before the reader sees them.
- `--level` and `--json` read the processes' structured lines (lib/log.ts's JSON records). `--level` keeps only those, at that level or above: it drops every other line, so the tunnel's (cloudflared's `ERR` and `WRN` lines), Node's own warnings (`(node:812) [DEP0040] DeprecationWarning: …`) and the stack trace of a crash never show with it, and an empty answer does not mean nothing went wrong. Read those with plain `ops.sh logs <unit>`, or `--raw`. `ops.sh` refuses `--level` for the tunnel alone and, for any other unit, notes on stderr what it leaves out. `--json` alone keeps every line, one that is not a record as `{"raw": …}`.
- The app, the worker and the bot run with `NODE_OPTIONS=--disable-warning=ExperimentalWarning` (their units): Node 22 otherwise prints "SQLite is an experimental feature" at every start. Only that class of warning is silenced; a deprecation or any other warning still reaches the journal (plain `ops.sh logs` shows it; `--level` leaves it out). `NODE_OPTIONS` in the env file would replace it (`install.sh` warns about one there).
- The database, read-only unless asked: `deploy/vm/ops.sh psql -c "select kind, status, count(*) from jobs group by 1, 2 order by 1, 2"`; `ops.sh psql` alone opens a terminal; `--write` before `-c` allows a change.
- The measurements (decision latency, review rate, sends, model failures and cost, alerts): `deploy/vm/ops.sh report --days 7` runs `npm run platform:report` on the VM.

Locally the same lines are the output of `npm run dev` and `npm run platform:worker`.

### Follow one message

A mail or a WhatsApp message keeps one trace id (32 hex characters; the pretty lines and the tables show the first 8) from the moment it arrives: on every log line it causes (`traceId`) and on every row it leads to (`trace_id`). When gcloud wants a reauthentication, put `AQD_VM_SSH_HOST=<user>@<the VM's external IP>` in front of each command ("Reaching the VM").

1. **Get the trace id**, from whichever is at hand:
   - an answer from the app: every request's answer names its trace in the `x-aqd-trace-id` header (`curl -si`, or the browser's network panel for a dashboard call);
   - the `trace_id` columns, newest first: `deploy/vm/ops.sh psql -c "select id, status, trace_id, received_at from inbound_events order by received_at desc limit 5"` for mail, `deploy/vm/ops.sh psql -c "select id, channel, kind, trace_id, created_at from owner_turns order by created_at desc limit 5"` for a WhatsApp or dashboard turn (`jobs`, `decisions`, `outbox_effects`, `owner_notices` and the other tables of migration 007 have it too);
   - `deploy/vm/ops.sh ops agent <agent id or owner id>`: the agent's recent traces, one line each, `!` marking a failure.

   `ops.sh ops trace` also takes a row id, a Message-ID or a job reference, and names the trace in its heading.
2. **Its log lines**, from every unit: `deploy/vm/ops.sh logs all --since 10m --trace <first 8 characters>` (`--since` must reach back to the message). A mail shows the app's `mail.ingress.received`, `mail.ingress.verified`, `mail.ingress.routed`, `mail.ingress.stored` and `http.request`, then the worker's `job.*` and `mail.decide*` lines; a WhatsApp message `whatsapp.message_received`, `owner.turn_recorded`, `job.enqueued`, `job.started`, `stage.started` and `stage.finished`, `whatsapp.responded`, `whatsapp.reply_sent`, `memory.review_done` and `job.settled`. Add `--level warn` for only the trace's warnings and errors (every line of a trace is a structured record, so the level drops nothing else; a crash's stack trace carries no trace id, so read it with plain `ops.sh logs <unit>`), `--json` for `jq`.
3. **Its rows**, as one timeline: `deploy/vm/ops.sh ops trace <id>` (the whole id or its first 8 or more characters).

## Secrets

- **Where they live.** Only in `/etc/aqd-teach-agent.env` (0640 `root:aqd-teach`, read by the three app units) and `/etc/aqd-teach-tunnel.env` (0600 `root`, read by systemd for the tunnel before it drops to a dynamic user). Never in git: `deploy.sh` ships `git archive` of a commit, which holds tracked files only, and both `deploy.sh` and `install.sh` refuse a release that contains an env file. The build runs without the env file.
- **Setting and reading.** `ops.sh set-env NAME` reads the value from stdin (hidden when typed; Ctrl-C at the prompt ends it and sends nothing), checks it locally, and sends it inside the script on SSH's stdin as a here-document: it is on no command line on either machine and in no file but the env file. Values are plain (letters, digits and `. _ ~ + / = : @ % , ? & ! * -`); generate secrets with `openssl rand -hex 32`. `ops.sh unset-env NAME` removes one; `ops.sh env-keys` lists names (and which are empty or missing), never values. A change takes effect when the units restart (`ops.sh restart all`).
- **Nothing prints values.** `install.sh` and `ops.sh` print names only; the install log holds npm and build output and names. The app's own logs never carry secrets (see "Conventions" in ARCHITECTURE.md).
- **The mail secrets are shared with the Email Worker.** `AQD_EMAIL_INGRESS_SECRET` equals the Worker's `INGRESS_SECRET` and `AQD_EMAIL_SEND_SECRET` its `SEND_SECRET`. To rotate one, set the new value on both sides with a new key id (`*_KEY_ID`), the Worker side with `wrangler secret put` (manual, see PILOT_RUNBOOK.md).
- **Old copies.** The hand deploy's `.env` stays inside the hand-deployed tree until the second deploy removes that tree from `.prev`; `/opt/aqd-teach-agent.pre-*/.env` go with `ops.sh cleanup --yes`; `/etc/aqd-teach-whatsapp.env` stays for a rollback to the hand-deployed version (remove it by hand when that is no longer wanted, and at the latest after the second deploy, which ends that rollback).

## The Email Worker

The Worker (`workers/email-ingress`) receives the agent address's mail and POSTs it, signed, to `INGRESS_URL`. On this VM that is `https://app.suomoto.law/api/platform/ingress/email`, which stays fixed across deploys and restarts (the named tunnel's hostname, unlike a quick tunnel's). The Worker is deployed by hand with `wrangler` from the operator's machine (PILOT_RUNBOOK.md, "Run it"); `deploy.sh` never touches it. When the app is down (a deploy's swap, a crash), the Worker gets an error and asks the sender's server to retry, so no mail is lost.

The tunnel publishes the whole app at `app.suomoto.law` (the dashboard and owner APIs behind sign-in), with `/api/internal/*` answered 404 at the edge. Limiting it to the ingress path, as PILOT_RUNBOOK.md suggests for anything beyond a demo, is a Cloudflare-side change to the tunnel's ingress rules.

## Troubleshooting

| Symptom | Look at | Usually |
| --- | --- | --- |
| `deploy.sh` or `ops.sh` cannot connect | `gcloud compute ssh aqd-teach-agent --zone asia-south1-a --project suomotu` | The operator's IP changed: update the SSH firewall rule's source range. Pass `--project suomotu` (the default gcloud project is another one). |
| "Reauthentication failed. cannot prompt during non-interactive execution", then the hint naming `AQD_VM_SSH_HOST` | | gcloud's session wants an interactive sign-in. Set `AQD_VM_SSH_HOST` and run the same command again ("Reaching the VM"), or run `gcloud auth login` by hand. |
| With `AQD_VM_SSH_HOST`: "Connection timed out" or "Permission denied (publickey)" | `ssh -v` with the same options | A timeout: the VM's external IP changed (stopped and started) or the operator's IP did (the firewall rule). Refused: the wrong user, or a key that is not in the VM's metadata (one `gcloud compute ssh`, signed in, puts it there). "REMOTE HOST IDENTIFICATION HAS CHANGED": the address now belongs to another machine, or the VM was recreated; check before removing its line from `~/.ssh/google_compute_known_hosts`. |
| "another install or rollback is running" | `ops.sh install-log` | A deploy whose SSH connection dropped is still running; wait for it. |
| The deploy failed before the swap | `ops.sh install-log` | `npm ci` (network, lockfile) or `next build` (types, memory: the swapfile, `BUILD_HEAP_MB` in `install.sh`). The running release was never touched; fix and deploy again. |
| "only N MB free on /opt" | `ops.sh status`, `ops.sh cleanup` | Old `/opt/aqd-teach-agent.pre-*` trees; `cleanup --yes`. journald can be trimmed with `sudo journalctl --vacuum-size=500M`. |
| Rolled back automatically | the app's lines in the install log, `ops.sh logs app --since 15m` | A crash at start (a missing module, a bad env value such as an `AQD_DEFAULT_TIMEZONE` that is not a zone). The failed tree is in `.prev`. |
| `aqd-platform-worker` restarting, or "enabled but not started" | `ops.sh logs worker` | `AQD_AGENT_EMAIL_ADDRESS` or `AQD_PLATFORM_DATABASE_URL` missing, `AQD_MAIL_TRANSPORT` misspelt, a send secret under 32 bytes. Errors name the variable, never its value. |
| WhatsApp silent | `ops.sh logs whatsapp` | "authentication ended": pair again deliberately (the QR image is `$AQD_RUNS_DIR/.whatsapp/qr.png`). "temporarily unavailable": the app is down, or `AQD_WHATSAPP_RPC_TOKEN` is missing or shorter than 32 characters (the RPC answers 404 to a wrong token). |
| Public address answers 502 or 1033 | `ops.sh logs tunnel`, `ops.sh status` | 502: the app is down. 1033 or no connections: the tunnel is down or its token is wrong (`ops.sh set-env TUNNEL_TOKEN`, then `ops.sh restart tunnel`). A 404 on `/api/internal/*` is the edge rule, as intended. |
| Mail sent to the agent address never shows up | `ops.sh logs app --since 1h` | "Platform email ingress refused a request: …" means the signature or key id differs from the Worker's; "misconfigured" names a missing variable. Nothing at all: the Worker's `INGRESS_URL`. |
| No mail goes out | `ops.sh status`, `ops.sh logs worker` | `AQD_MAIL_TRANSPORT` unset (the fake transport), `AQD_OUTBOUND_DISABLED=1`, or the dashboard's outbound stop. Sends in `unknown` need an operator (PILOT_RUNBOOK.md, "Incidents"). |
| `psql` or migrations: "Peer authentication failed" | `/etc/postgresql/15/main/pg_hba.conf` | Local connections need `peer` for the role `aqd-teach`, which matches the system user. |
| `NOTE: …service.d/<name>.conf overrides parts of …` | `systemctl cat <unit>` on the VM | A drop-in from an operator, or what is left of one of the hand deploy's; it is left in place and wins over the shipped unit. Remove it if it is stale. |
| `WARNING: …conf names an env file of the hand deploy …` | the drop-in, `systemctl cat <unit>` on the VM | A drop-in `install.sh` would not rewrite (see "The hand deploy's drop-ins"); its old env file overrides `/etc/aqd-teach-agent.env`. Move it to the path the warning names (while the hand-deployed version can still be rolled back to, the warning says so, and that rollback puts it back from there) or take those lines out, then `sudo systemctl daemon-reload` and `ops.sh restart all`. |
| `NOTE: the hand-deployed release's drop-ins … are kept for reference only` | `ops.sh status` | The hand-deployed version can no longer be rolled back to (its tree was replaced, or a deploy failed after removing it); the next healthy deploy moves them to `legacy-dropins.retired-<time>/`. Nothing to do. |

## Running it locally

`docker start aqd-platform-pg` (PostgreSQL on port 55432), `npm run platform:migrate`, `npm run dev`, `npm run platform:worker`; tests with `AQD_TEST_PLATFORM_DB_URL=postgresql://postgres:aqd@127.0.0.1:55432/aqd_platform npm test`. The Claude project skill `.claude/skills/aqd-platform-ops/SKILL.md` walks through running, deploying, reading logs and traces, and the live end-to-end checks.
