---
name: aqd-platform-ops
description: Run, deploy, operate and live-test the aqd-teach-agent personal-agent platform (Next app, platform worker, WhatsApp bot, Cloudflare tunnel and Email Worker). Use it when deploying to the VM, restarting or rolling back, reading logs or traces locally or on the VM, checking the database, debugging the live platform, running it locally with the Docker PostgreSQL, or checking a change end to end with real email (Gmail connector) and real WhatsApp (Beeper).
---

# Operating the aqd-teach-agent platform

The platform is a Next app on 127.0.0.1:4310, a platform worker running leased PostgreSQL jobs, a WhatsApp bot that talks to the app over a loopback RPC, a named Cloudflare tunnel for the public hostname, and an Email Worker on Cloudflare for the shared agent address. The full picture is in `docs/platform/DEPLOY.md` (the VM, deploys, logs, secrets, troubleshooting), `docs/platform/PILOT_RUNBOOK.md` (Cloudflare wiring, incidents) and `docs/platform/ARCHITECTURE.md` (design).

## Ground rules

- The private values are not in this repository and must never be written into it, into a commit or into a pull request: the agent's email address, the agent's WhatsApp number, the owner's own WhatsApp account and Beeper chat, the Gmail mailbox used for tests and its verified destinations, API keys and tokens. They are in the operator's local Claude memory for this project and in the operator's local `.env`. Look them up there when a step needs one.
- Never print an env value. On the VM use `deploy/vm/ops.sh env-keys` (names only) and `deploy/vm/ops.sh set-env NAME` (value on stdin); locally read `.env` only to pipe a value into `set-env`.
- Live tests message only the agent: from Beeper, only the chat with the agent's WhatsApp number; from Gmail, only the agent address. Never message or mail anyone else.
- Deploys, restarts and rollbacks interrupt live users for seconds: say what will happen before running one. Deploy only with `deploy/vm/deploy.sh`. Do not run `wrangler`, `cloudflared`, DNS or Cloudflare changes unless the user asks for that change.
- The local test database (`aqd_platform` on port 55432) belongs to the tests: never run `platform:migrate` or `platform:worker` against it and never touch its `public` schema. Use a separate database for a local app.

## Run it locally

```sh
docker start aqd-platform-pg       # PostgreSQL on 127.0.0.1:55432 (user postgres, password aqd)
# first time only: docker run -d --name aqd-platform-pg -e POSTGRES_PASSWORD=aqd -e POSTGRES_DB=aqd_platform -p 55432:5432 postgres:17
docker exec aqd-platform-pg createdb -U postgres aqd_platform_dev     # once: the local app's own database
```

In `.env` (from `.env.example`): `AQD_PLATFORM_DATABASE_URL=postgresql://postgres:aqd@127.0.0.1:55432/aqd_platform_dev`, `AQD_AGENT_EMAIL_ADDRESS`, the model keys, and leave `AQD_MAIL_TRANSPORT` unset (the fake transport: no mail leaves the machine). Then:

```sh
npm run platform:migrate
npm run dev                         # the app on http://127.0.0.1:4310
npm run platform:worker             # in a second terminal; one JSON line per event, the worker.health event once a minute
npm run platform:mail-sim -- --list                     # fixture mails
npm run platform:mail-sim -- --fixture invoice-vendor   # sign and POST one to the local ingress, as the Email Worker would
npm run platform:e2e                # the whole loop in process, in a scratch schema, in about a second
```

Checks before pushing:

```sh
npm run typecheck
AQD_TEST_PLATFORM_DB_URL=postgresql://postgres:aqd@127.0.0.1:55432/aqd_platform npm test   # throwaway schemas
shellcheck -s sh deploy/vm/*.sh     # when deploy/vm changed (or sh -n on each)
```

`npm run build` refuses to run in a git worktree whose `node_modules` is a symlink (Turbopack); the VM builds on deploy.

## Deploy

```sh
deploy/vm/deploy.sh                 # origin/main; or a branch or commit: deploy/vm/deploy.sh origin/my-branch
deploy/vm/ops.sh status             # units, deployed commit, /api/health, missing env names
```

`deploy.sh` ships `git archive` of the commit, builds it beside the running release, migrates, swaps it in and rolls back by itself when `/api/health` does not answer within 90 s (exit 1). Push the commit first so it can be found again. If the SSH connection drops, the install continues on the VM: `deploy/vm/ops.sh install-log`. To go back: `deploy/vm/ops.sh rollback` (run again to undo). The first deploy on the VM has extra steps (the tunnel token, the env migration): `docs/platform/DEPLOY.md`, "First deploy".

Other operations: `ops.sh restart [app|worker|whatsapp|tunnel|all]`, `ops.sh set-env NAME` then `ops.sh restart all`, `ops.sh report --days 7`, `ops.sh cleanup` (then `--yes`), `ops.sh ssh`.

Reaching the VM: both scripts use `gcloud compute ssh` / `scp` by default. gcloud's session wants an interactive reauthentication every few hours; a call then fails with "Reauthentication failed. cannot prompt during non-interactive execution" and the scripts print a hint naming `AQD_VM_SSH_HOST`. Do not retry gcloud and do not run `gcloud auth login` (it needs the user at a terminal): set `AQD_VM_SSH_HOST=<user>@<the VM's external IP>` (both from the operator's local memory for this project, never written into the repository) for the same `deploy.sh` or `ops.sh` command, which then goes by plain `ssh` / `scp` with gcloud's key `~/.ssh/google_compute_engine` (`AQD_VM_SSH_KEY` for another) and does exactly the same on the VM. A timeout then usually means the VM's external IP changed; ask the user for the new one. `docs/platform/DEPLOY.md`, "Reaching the VM".

The hand deploy's drop-ins that pointed units at its old env files are set aside in `/var/lib/aqd-teach-deploy/legacy-dropins` by the install. A rollback to the hand-deployed release puts them back only while that release is the previous one (`ops.sh status` says "a rollback to it puts them back"); the second deploy removes it for good and moves them to `legacy-dropins.retired-<time>`, kept for reference only, so do not offer that rollback once `ops.sh status` says "kept for reference only" or no longer mentions them. A `WARNING: … names an env file of the hand deploy` in the install output means one was left in place and still overrides `/etc/aqd-teach-agent.env`: tell the user, and see "The hand deploy's drop-ins" in DEPLOY.md.

## Read logs and traces

On the VM (journald only; there is no Cloud Logging):

```sh
deploy/vm/ops.sh logs                              # all four units, last 30 minutes
deploy/vm/ops.sh logs worker --since 2h --short    # one unit, with time and unit on each line
deploy/vm/ops.sh logs app -f                       # follow
deploy/vm/ops.sh logs --trace <id> --since 1d      # every unit's lines that carry the id
deploy/vm/ops.sh logs --level warn --since 2h      # structured lines at warn or above only (see below); --json for one JSON object per line
deploy/vm/ops.sh ops trace <id>                    # npm run platform:ops -- trace <id> on the VM
deploy/vm/ops.sh ops jobs                          # (and status, agents, agent <id>) when the release has platform:ops
deploy/vm/ops.sh psql -c "select kind, status, count(*) from jobs group by 1, 2 order by 1, 2"
```

`ops.sh psql -c` is read-only unless `--write` comes first. `--level` and `--json` go to the VM-side reader (`platform:ops logs`), so not with `--short` or `--raw`. They read the processes' structured lines only: `--level` drops every other line, so the tunnel's lines, Node's own warnings (a DeprecationWarning) and crash stack traces never show with it, and an empty answer does not mean nothing went wrong; read those with plain `ops.sh logs <unit>` or `--raw` (`ops.sh` refuses `--level` for the tunnel and notes on stderr what it leaves out). `--json` alone keeps every line, a plain one as `{"raw": …}`. Locally the same lines are in the terminals of `npm run dev` and `npm run platform:worker`; search them for the id.

### Follow one message

One trace id (32 hex characters; logs and tables show the first 8) follows a mail or a WhatsApp message through every log line (`traceId`) and every row (`trace_id`). When gcloud wants a reauthentication, prefix each command with `AQD_VM_SSH_HOST=<user>@<the VM's external IP>` (from the operator's local memory, never written here).

1. Get the trace id: the `x-aqd-trace-id` header on any answer from the app; or the `trace_id` columns, newest first (`ops.sh psql -c "select id, status, trace_id, received_at from inbound_events order by received_at desc limit 5"` for mail, `ops.sh psql -c "select id, channel, kind, trace_id, created_at from owner_turns order by created_at desc limit 5"` for a WhatsApp turn); or `ops.sh ops agent <agent id or owner id>`, which lists the agent's recent traces. `ops.sh ops trace` also takes a row id or a Message-ID and names the trace in its heading.
2. `deploy/vm/ops.sh logs all --since 10m --trace <first 8 characters>`: a mail shows `mail.ingress.received`, `.verified`, `.routed`, `.stored` and `http.request`, then the worker's `job.*` and `mail.decide*`; a WhatsApp message `whatsapp.message_received` → `owner.turn_recorded` → `job.enqueued` → `job.started` → `stage.started` / `stage.finished` → `whatsapp.responded` → `whatsapp.reply_sent` → `memory.review_done` → `job.settled`. The last line shown is where it stopped (a command such as `HELP` is answered before any model, so it has no job or stage lines); `--level warn` keeps only the trace's warnings and errors (every line of a trace is a structured record; a crash's stack trace carries no trace id, so read it with plain `ops.sh logs <unit>`).
3. `deploy/vm/ops.sh ops trace <id>`: the rows it led to, as one timeline (event, decision, forward, send attempts, jobs; turn, memory, schedules, notices).

On a release without `platform:ops` (before the operations branch), use the database ids instead. For mail: `ops.sh psql -c "select id, status, mode, review_reason, received_at from inbound_events order by received_at desc limit 5"`, then `ops.sh psql -c "select action, rule_id, reason, created_at from decisions where event_id = '<id>'"` and `ops.sh psql -c "select kind, status, attempts, last_error from jobs where ref_id = '<id>'"`, and `ops.sh logs --trace <id> --since 1d` for the worker's lines about it.

## Live end-to-end checks

Run these after a deploy that touches mail or WhatsApp, and loop: when a check fails, read the logs and the trace, fix the code locally, run the tests, push, deploy, and run the check again.

### Email, through the Gmail connector

1. From the operator's memory: the agent address, the Gmail mailbox the connector is signed into, and which skill and destination the test is meant to exercise.
2. Load the tools: ToolSearch `select:mcp__claude_ai_Gmail__send_message,mcp__claude_ai_Gmail__search_threads,mcp__claude_ai_Gmail__get_thread`.
3. Send one message to the agent address with a unique marker in the subject, for example `[e2e 2026-12-06T10:15Z] Invoice INV-…`. For enrollment, the enrollment code goes in the body, never the subject.
4. Within a minute: `deploy/vm/ops.sh logs app --since 10m --short` shows the ingress (a refused request names the reason), and `ops.sh logs worker --since 10m` the `mail.decide` job and its stage. Take the id (trace id or inbound event id, above) and run `ops.sh ops trace <id>`.
5. Check the outcome where the owner would see it: the decision in the dashboard's Activity (shadow), or for a live skill the forwarded mail at the destination, found with `search_threads` on the marker.

### WhatsApp, from the owner's own WhatsApp through Beeper

1. From the operator's memory: the agent's WhatsApp number and the owner's WhatsApp account in Beeper (and the chat with the agent, if it is noted there).
2. Load the tools: ToolSearch `select:mcp__beeper__search_contacts,mcp__beeper__start_chat,mcp__beeper__send_message,mcp__beeper__list_messages,mcp__beeper__search_chats`.
3. Find the chat with the agent's number in the owner's WhatsApp account (`search_chats`, or `search_contacts` then `start_chat`). Use only that chat.
4. `send_message` to it. `HELP` is answered by code before any model, so it checks the transport and the RPC alone; `PROFILE` or `MEMORY` checks the personal layer; a request in plain words checks the model path and skill selection.
5. Poll `list_messages` on that chat every 10 to 20 seconds for up to two minutes to read the reply.
6. `deploy/vm/ops.sh logs whatsapp --since 10m` and `ops.sh logs app --since 10m` show the turn; take its id and run `ops.sh ops trace <id>`. No reply at all: `ops.sh status` (is `aqd-teach-whatsapp` active?), then the WhatsApp row of the troubleshooting table in `docs/platform/DEPLOY.md`.
