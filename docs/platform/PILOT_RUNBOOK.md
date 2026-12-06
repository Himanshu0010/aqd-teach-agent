# Personal agent pilot runbook

How the pilot is wired, how to run it, what was verified live on 5 December 2026, and how to undo the provider changes. The design is in [ARCHITECTURE.md](ARCHITECTURE.md). The plan and its acceptance gates are in [AGENT_PLATFORM_EXECUTION_PLAN.md](../../AGENT_PLATFORM_EXECUTION_PLAN.md). Deploying the whole platform to its VM, operating it there, its logs and its secrets are in [DEPLOY.md](DEPLOY.md).

## Shape

| Piece | Pilot value |
| --- | --- |
| Shared agent address | `agent@agents.suomoto.law` |
| Zone | `suomoto.law`. This zone had no mail records before the pilot. `suomotu.ai`, where the clerk receives mail through SendGrid, was left untouched. |
| Email Worker | `aqd-agent-email`, custom domain `send.agents.suomoto.law` (`GET /health`, signed `POST /send`) |
| Routing rule | literal `agent@agents.suomoto.law` → Worker `aqd-agent-email` |
| Verified destinations (Worker sends only to these) | `himanshu@aqd.law`, `himanshu+finance@aqd.law` |
| App ingress | `POST /api/platform/ingress/email` on the Next app, signed with `AQD_EMAIL_INGRESS_*` |
| Outbound | platform worker → signed `POST https://send.agents.suomoto.law/send` → `send_email` binding (`AQD_MAIL_TRANSPORT=cloudflare-worker`) |
| Database | PostgreSQL 17 (`AQD_PLATFORM_DATABASE_URL`). Locally: Docker container `aqd-platform-pg` on port 55432. |
| Models | `PLATFORM_MODEL` (default `anthropic/claude-sonnet-5-5`) for every platform stage |

## Run it

```sh
docker start aqd-platform-pg                     # or any PostgreSQL 17
npm run platform:migrate
npm run build && npm start                       # app on 127.0.0.1:4310
AQD_MAIL_TRANSPORT=cloudflare-worker npm run platform:worker
cloudflared tunnel --url http://127.0.0.1:4310   # pilot only; prints a trycloudflare.com URL
```

The Worker needs the app's public ingress URL. With a quick tunnel the URL changes on every restart, so redeploy with it:

```sh
cd workers/email-ingress
CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… npx wrangler deploy --domain send.agents.suomoto.law \
  --var INGRESS_URL:https://<tunnel>/api/platform/ingress/email \
  --var INGRESS_KEY_ID:ingress-2026-12 --var SEND_KEY_ID:send-2026-12 \
  --var AGENT_ADDRESS:agent@agents.suomoto.law
```

For anything longer than a demo, use a named tunnel or the app's hosted HTTPS address so `INGRESS_URL` stays fixed. The VM deploy does that: its named tunnel serves `https://app.suomoto.law`, so `INGRESS_URL` is `https://app.suomoto.law/api/platform/ingress/email` for good ([DEPLOY.md](DEPLOY.md), "The Email Worker"). The two Worker secrets (`INGRESS_SECRET`, `SEND_SECRET`) are set with `wrangler secret put` and equal the app's `AQD_EMAIL_INGRESS_SECRET` and `AQD_EMAIL_SEND_SECRET`. While the tunnel is down, Cloudflare temp-fails inbound mail, so senders retry and nothing is lost.

## Onboard a person and a feed

1. The person signs in. Their personal agent is created on first use, and their existing browser skills appear under it.
2. **Create an email skill.** Name it and describe the task in their own words, typed or recorded. The agent interprets the goal and shows what it understood.
3. **Examples.** Import `.eml` files or the CSV template, or connect Gmail through Composio. Confirm the scope.
4. **Research and questions.** The agent reads the sample, then asks three to seven questions in one batch. The person answers and names the approved destinations.
5. **Manual.** Review the short manual, rule table, gaps, reviewer notes, and held-out results, then approve. Approval is bound to the exact digest shown.
6. **Connect the feed.** Add the shared address to the group, then send one message through the group containing the skill's enrollment code. Pick the captured message to enroll it.
7. **Run.** Start in Shadow. Go Live only with allowed recipients and a daily cap. Pause is one click.

A feed can be enrolled by only one skill across all people. A message from an already enrolled feed is routed to its owner and cannot be captured by anyone else.

### What a feed matches

A feed is one authenticated identity at the shared address, and the dashboard says so next to every feed before and after it is connected.

- **A sender feed** (`sender:owner@example.com`) matches only mail whose authenticated sender is that address. This is what the deployment offers by default. If the owner adds the agent to a mailing group and sends the test message through it, the feed is the owner's address and nothing else: mail from vendors and colleagues in the group has a different authenticated sender, and mail a group re-sends with a footer has a broken DKIM signature. Both end up `unassigned` with no text kept. The dashboard warns of this before the owner connects the feed.
- **A group feed** (`list:finance-team.example.org`) matches every message the group delivers. It is offered only when the operator has set `AQD_TRUSTED_LIST_RELAY_DOMAINS` to the relay whose DKIM signature covers `List-Id` (for Google Groups, `googlegroups.com`) and the relay's own signature passed. A Google Workspace domain's own signature does not prove that. Until the operator decides how the group is attributed (a trusted relay, an admin copy rule that sends the group's mail to the agent address, or a From rewrite), treat a group as one sender.
- The enrollment code goes in the **body** of the test message. A Subject carrying it is ignored: anyone holding one genuine signed message from a sender could place a Subject above the signed one and take that sender's feed.
- Mail that reached the address and matched no feed is counted for the owner under Connected feeds (last 7 days, no senders named), so a skill that handles less mail than expected is visible. Records of such mail are deleted after 30 days.

## Live verification, 5 December 2026

All mail below was real mail sent through Gmail (`himanshu@aqd.law`) to `agent@agents.suomoto.law`. It arrived through Cloudflare Email Routing and the Worker, was decided by the platform worker with a real model, and was sent back out through the Worker.

| Step | Result |
| --- | --- |
| Inbound authentication | Cloudflare wrote `Authentication-Results: mx.cloudflare.net; dkim=pass header.d=aqd.law …; dmarc=none header.from=aqd.law …; spf=none …`. The issuer default `mx.cloudflare.net` was confirmed. `dmarc=none` led to the strict-alignment rule in ARCHITECTURE.md. |
| Personal agents | Two signed-in test users each got exactly one agent. User A attached the Evidence reviewer. |
| Goal → brief | The "Invoice triage" narration became a brief with forbidden actions `reply` and "forward bank or payment change requests". |
| Research | 32 imported examples (1 duplicate excluded), 2 evidence batches, then synthesis with the reviewer. 7 questions in one batch. |
| Answers → manual | The second revision applied the answers: the owner's destination, the owner-confirmed vendor, and attachments to review. Approved as version 1. A wrong digest was refused (`stale_approval`). |
| Enrollment | The code message was captured as `sender:himanshu@aqd.law` and enrolled. User B could not enroll it (404). |
| Shadow | Ordinary invoice → **would forward**. Bank-details change → **would review**. Invoice with PDF → **would review**. Zero outbox rows. |
| Live (v1) | The forward was blocked with `live_check:recipient_is_source`: the destination equals the sender, so it is a loop guard. |
| New research run → v2 | Destination `himanshu+finance@aqd.law` approved as version 2. Live generation 3. |
| Live forward | One email, `Fwd: Invoice INV-2044 …`, delivered to `himanshu+finance@aqd.law` from `agent@agents.suomoto.law` with original-author attribution. Exactly one effect and one accepted attempt. |
| Pause | After pause (generation 4), an invoice and a bank change arrived. Both were admitted as `paused`, with no decision and no send. |
| Second agent, same address | User B's "Purchase order routing" feed (`sender:orders@supplies.example.net`, sent through the signed simulator into the same ingress) produced forward, review, and skip decisions in shadow. A and B each saw only their own activity. |
| Regression after review fixes | After the final review's fixes (migration `003_question_log`, redeployed Worker, restarted app and worker), live on v2 generation 5: `Invoice INV-2047` → one forward delivered to `himanshu+finance@aqd.law`, `Change of remittance account` → review. Both skills were paused afterwards. |

Not verified live:

- **Delivery through a real Google Group or Workspace group.** The live run sent mail from Gmail straight to the agent address, never through a group, so which authenticated identity a group's mail carries is unknown. Before promising "add the agent to the group and it picks up the next email", capture one real group delivery (inspect `inbound_events` metadata: `source_identity`, and the `Authentication-Results` Cloudflare wrote) and record the result here. See "What a feed matches".
- **Flue journal rotation, the new retention rules and the usage figures.** They are covered by automated tests (a canary through the real Flue runtime) and take effect when the worker is restarted; they were not exercised against the live worker.
- **Gmail through Composio for a second person.** Gmail is now off until the operator names who may connect it (`AQD_GMAIL_OWNER_PHONES`), and a mailbox stays with the first agent that connected it.
- **WhatsApp:** no bot is paired on this machine. Routing to personal agents and status-only email skills are covered by the automated WhatsApp tests.
- **Gmail research through Composio:** the Composio key in `.env` is a Composio Connect consumer key, and its Gmail consent requests full `mail.google.com` scope. The pilot used imports, per the plan's fallback, until a read-only scope is approved.
- **Held-out "forward precision" after the destination changes:** the 0% shown in the v2 manual is an artifact. Historical forwards went to the old finance address, while the owner's new destination is graded against them.

## Undo the provider changes

All changes are on the `suomoto.law` zone and the Cloudflare account that owns it.

- **DNS records added by Email Routing:** three MX records and one SPF TXT record on `agents.suomoto.law`, an SPF TXT record on `suomoto.law`, and the DKIM TXT record `cf2024-1._domainkey.suomoto.law`. Disabling Email Routing for the zone (Dashboard → Email → Email Routing → Settings → Disable, or `POST /zones/{zone}/email/routing/disable`) removes them.
- **Routing rule:** "aqd agent shared address". `DELETE /zones/{zone}/email/routing/rules/{rule_id}`.
- **Worker:** `npx wrangler delete aqd-agent-email` removes the script and its custom domain `send.agents.suomoto.law`.
- **Destination addresses:** `himanshu@aqd.law` and `himanshu+finance@aqd.law`. `DELETE /accounts/{account}/email/routing/addresses/{id}`.

## Incidents

- **Abnormal sends:** set `AQD_OUTBOUND_DISABLED=1` and restart the worker, or use the operator stop. Pause the skill. Then read `outbox_effects` and `effect_attempts` for the affected versions.
- **Unknown effects** (timeout or lost reply): the worker never resends. Check the destination inbox, then mark the effect sent or not sent in Activity.
- **Malformed or misrouted mail:** stays `unassigned` or `contested`, outside every agent's activity. Inspect `inbound_events` metadata (no text is kept for it; after 30 days not even the row). A message with a second copy of a header that may appear once (Subject, Date, To, ...) is malformed and is attributed only by its envelope sender.

## Updates from the agent: digests, reminders and email verification

The agent writes to its owner on its own: a daily update, a weekly review, a reminder when mail is held for review, a nudge when a shadow skill looks ready for live, and the reminders the owner asked for. Every one is a row of `owner_notices` (the Updates tab lists them with what became of each), and each goes only to the owner's own handles: the phone of the account that owns the agent (through the WhatsApp bot), or an email address the owner proved with a code. A skill starting in shadow or live gives its agent the schedules; the worker also gives them to an agent that was already running when this version is deployed, within ten minutes.

- **The WhatsApp bot must be running** (`npm run whatsapp`) for WhatsApp notices to arrive: it polls the app every 30 seconds and sends what it claims. A notice is held for two minutes while the bot sends it; one nobody answered for becomes `unknown` and is not sent again. A notice that waits a day for a bot that is not running is dropped (`failed`, `expired`) rather than arrive late.
- **The worker needs `AQD_PUBLIC_URL` and the app's `AQD_RUNS_DIR`, not only the app.** The worker builds every link in a notice (the dashboard, a skill to look at, "switch it to live in your dashboard") from `AQD_PUBLIC_URL`, which must be an `https` URL: set only on the app and the bot, notices go out without their link and with no error. It finds the phone a WhatsApp notice goes to in the sign-in file under `AQD_RUNS_DIR`: a worker started from another directory, or with another value, reads no accounts and records every WhatsApp notice as suppressed (`no_phone`). Give the app, the bot and the worker the same two values.
- **The platform worker must be running** for schedules to fire and for email notices to leave. While the outbound stop is on (`AQD_OUTBOUND_DISABLED=1` or the operator stop), email notices wait `queued` and go when it is lifted; WhatsApp notices are not an outbound mail send and are not held by it.
- **Email needs two verifications in the pilot.** The owner proves the address on the Updates tab (a six-digit code, valid 15 minutes, at most 3 an hour, 5 tries), and, because the Email Worker sends only to Cloudflare-verified destinations, the same address must also be a verified destination of the Email Worker (the "Verified destinations" row above). A code or a notice to an address that is not a Cloudflare-verified destination is rejected by the Worker and shows as `failed` in the Updates tab. The owner proves nothing to Cloudflare: the operator adds the destination there first.
- **Quiet hours and the daily limit** are the owner's own (the You tab): by default nothing is sent from 21:00 to 09:00 their time, and at most 6 messages a day. An exact reminder is said at the minute it was asked for even in quiet hours; the verification code ignores both.
- **Reading what happened:** `select kind, channel, status, last_error, created_at from owner_notices where agent_id = '…' order by created_at desc` (no mail text is in it: the notices are digests built from counts, subjects and sender domains, and reminders). A notice that became `unknown` in the last 24 hours is alerted by the worker's `worker.health` event (`unknownNotices`, and in `alerts`: `… notice(s) to an owner with an unknown outcome in the last 24 hours need a person`): look at the bot and the channel. Older ones are not: no operator action settles a notice (only a late answer from the bot can), so an alert about it would repeat on every health event for the 90 days the ledger keeps it. The owner sees every notice and its state in the Updates tab. Nothing is resent, so a notice that was `unknown` is not duplicated, and a notice that did not arrive is a missed message rather than a repeated one.

## What is kept, and for how long

The worker clears content on a schedule (hourly sweep for the database, daily rotation for the Flue journal). Nothing below depends on the owner remembering to delete anything.

| What | How long |
| --- | --- |
| Evidence the research read (`evidence_refs`, held-out `replay_items`) | 7 days from storing; answering questions extends it. Evidence of a run that is waiting for its owner (questions or review) is kept up to 30 days from the run's last activity, so a slow answer still works. After that, answering says to start a new run. |
| Text of received mail (`inbound_events.mail`) | 7 days, then only metadata (sender, subject, headers, verdicts, sizes) |
| Original text inside a finished forward (`outbox_effects.payload.text`) | 7 days after the send ended; `payload_hash`, recipient, subject and status stay as the audit proof |
| What the classifier wrote about a message (decision and stage attempt: observations, reason) | 7 days; categories and the decision stay |
| Record of mail nobody owned (`unassigned`, `contested`, `rejected`) | 30 days |
| Memory suggestions the owner never confirmed (`agent_memories` in state `pending`) | 14 days. Memory the owner or their own words put in force is kept until they delete it or send `FORGET ALL`, which also clears the profile, summaries, skill recalls and the conversation log, and what the memory review and summary stages kept of their words. |
| What each owner told their agent (`owner_turns`: goals, answers, WhatsApp messages and commands, and what the agent replied) | `AQD_OWNER_TURN_RETENTION_DAYS` (default 180), by the hourly sweep. The rolling summary keeps the gist. `FORGET ALL` and the dashboard's "Forget everything" delete the whole log at once. |
| The agent's own messages to its owner (`owner_notices`: digests, reminders, nudges, verification codes). A body holds mail subjects and sender domains, and the text of a reminder the owner asked for | 90 days. A verification code is taken out of its notice as soon as the notice is sent, failed or expired. `FORGET ALL` stops every notice that has not gone and replaces the text of every reminder notice with a marker. |
| Rolling summaries (`owner_summaries`), skill recalls (`skill_recalls`: the owner's answers), memory entries and profile fields | Until the owner changes or deletes them or sends `FORGET ALL`. Only the newest 5 summaries are kept; a recall is rebuilt when a version is approved or an activation changes. |
| What the memory review and the summary model wrote (`stage_attempts.result` of those two stages: a reworded copy of the owner's words) | Cleared 7 days after the job is over, and at once by `FORGET ALL`, or by the job itself when it finds the owner forgot while its model was running. |
| Email verification codes (`email_challenges`) | Deleted once expired (15 minutes). |
| The Flue SQLite journal (`runs/platform-flue.db` and its `-wal`, `-shm`) | Deleted and recreated at most 24 hours after it was created, at worker start and by the worker when idle (at once when 48 hours old). The new file is readable by its owner only. A stage that was open at that moment fails once and its job starts a fresh attempt. |
| The app's own Flue journal (`runs/flue.db`, from before this version: it held every WhatsApp chat turn with the owner's context in it) | Not written any more: the app's Flue runtime keeps its conversations in memory unless `FLUE_DB` names a file. An old `runs/flue.db`, with its `-wal`, `-shm` and marker, is deleted when the app starts. If you set `FLUE_DB` to a path, that file holds the owner's words, nothing rotates it, and a forget cannot reach it: delete it yourself. |
| The WhatsApp bot's own copy of a chat (`runs/.whatsapp/chats`, or `teach_whatsapp_chats` and `teach_whatsapp_turns` in `AQD_WHATSAPP_DATABASE_URL`) | The short history (8 turns) is dropped once the chat has been quiet for a day; stored turns are deleted after `AQD_OWNER_TURN_RETENTION_DAYS` (default 180). `FORGET ALL` and the dashboard's forget are told to the bot with its next reply and erase what it wrote up to then. Set the variable for the bot too if you change it. |
| Research findings and the manual, approved versions, audit events | Kept: they are the product and the audit trail, and hold derived analysis, not mail text beyond short quotes the model chose |

Imported example sets and skills have no owner-facing delete yet; they age out as above. `PLATFORM_FLUE_DB=:memory:` keeps nothing on disk at all, at the price that a crash fails the open attempts.

## Measuring the pilot

`npm run platform:report -- --days 7` (add `--json`) prints, from counts, times and cost only: decision latency (p50, p95, max) from the moment mail arrived, review rate per mode, send attempts, model failure rate and cost per stage, research cost per run, and the alerts that follow (p95 over 60 s, a due job waiting over 60 s, unknown sends, held decisions, failed jobs). The worker's minute-by-minute `worker.health` event lists them in `alerts` (and is a warning) when the queue wait, unknown sends, unknown notices to an owner from the last 24 hours (`unknownNotices`) or failed jobs are over target, and when a schedule is overdue or a job's lease ran out long ago (`overdueSchedules`, `stalledJobs`, `deadJobs`: a worker that is gone or stuck). Model usage is recorded per stage attempt from the first run after the worker restarts.

## Operating it

`npm run platform:ops -- <command>` (`scripts/platform-ops.ts`) is the fast way to see and steer the running system, on a laptop against the Docker PostgreSQL or on the VM against the pilot database. It reads `AQD_PLATFORM_DATABASE_URL` from the environment or `.env`. Everything it prints is metadata: ids, kinds, statuses, counts, durations, rule ids and reason codes, masked addresses and phones (`f…@example.com`, `+97…4567`), owner ids cut to 8 characters. It never selects a column that holds content (mail, subjects, the owner's words, the agent's replies, memory, summaries, notice text, reminder notes, classifier output, stage inputs and results, audit details), shows a free-text value that should be a code as `(text)`, and runs the log redaction over the whole result before printing (`lib/platform/ops.ts`, `redactOpsOutput`). Times are UTC. Every read command takes `--json`; exit codes are 0 (done), 1 (refused or nothing found) and 2 (usage). A failure says what failed, by its code and never a database error's message: `database: the user or password was refused (28P01)`, `database: could not connect (ECONNREFUSED)`, `database: the schema is behind this code (42703 ...). Run npm run platform:migrate`, and with `--url`, `Could not reach <origin>: ENOTFOUND` or that the answer was not the ops routes (an Access or WAF page in front of them).

On the pilot VM the logs are journald only (the VM has no service account, so no Cloud Logging), under the units `aqd-teach-agent` (the app), `aqd-platform-worker` and `aqd-teach-whatsapp`. From the operator's machine, `deploy/vm/ops.sh logs [app|worker|whatsapp|all] [--since 30m] [--trace <id>] [--level warn] [--json]` reads them through this reader (`--level` and `--json` passed on to it; with `--level` it keeps only the structured lines, so the tunnel's lines, Node's own warnings and crash stack traces need plain `ops.sh logs` or `--raw`), and `deploy/vm/ops.sh ops <command>` runs any command below on the VM.

**`status`**: the whole platform at a glance. Health is the worker's own reading (the same numbers as `worker.health`; "in flight" counts live leases across every worker), and the alerts include the signs of a worker that is not running: a schedule more than 5 minutes overdue (the worker sweeps every tick), a job whose lease ran out over a minute ago with attempts left (stalled) or on its last attempt (dead). Then the jobs by kind and status (queued and leased now; done, failed and cancelled over the last 24 hours), what is running with its lease owner (a live lease), what is stalled (a lease that ran out: the worker holding it is gone or stuck; listed only when there is one), what failed or is dead (leased, with its lease run out on its last attempt) in the last 24 hours with its error code, sends and notices by status, schedules (due, and overdue), agents, skills by state and mode, the last inbound mail, and migrations applied and pending. A pending migration (the worker migrates when it starts, so one that failed before that leaves it pending while the new app code runs) adds a line saying to run `npm run platform:migrate` or read the worker's `worker.start_failed` line; status still reads a schema without migration 007, showing each job under its own id.

```text
$ npm run platform:ops -- status
Platform status, 2026-12-06 10:10:07 UTC
Health      queued 1 · oldest due 3.0s · in flight 1 · unknown sends 0 · unknown notices (24h) 0 · failed jobs (24h) 1
Alerts      1 job(s) failed for good in the last 24 hours

Jobs: queued and leased now; done, failed and cancelled in the last 24 h
KIND           QUEUED  LEASED  DONE  FAILED  CANCELLED
mail.decide         1       0     1       1          0
notice.send         0       1     1       0          0
outbox.send         0       0     1       0          0

Running (1)
JOB                                   KIND         ATTEMPT  LEASE OWNER                  AGE   LEASE LEFT
06c88a1e-8429-4485-9431-3e89149168f4  notice.send  1/5      platform-worker:4242:aec323  2.1s  58s

Failed or dead in the last 24 h (1)
JOB                                   KIND         STATE   ATTEMPTS  ERROR                AT (UTC)
6a44df30-d5d8-4aa0-b6b1-c330165964ef  mail.decide  failed  5/5       DatabaseError 40001  12-06 10:09:41

Sends       sent 1
Notices     sent 1
Schedules   active 1 · paused 1 · due 0 · overdue 0
Agents      1
Skills      email_triage 1; email by state: approved 1; by mode: live 1
Inbound     last 12-06 10:05:07 UTC (5m00s ago); last 24 h: admitted 1
Migrations  7 applied (last 007_trace_ids); pending none
```

**`trace <id>`**: what one id led to, as one timeline. The id may be a trace id (from a log line's `traceId`, or the `x-aqd-trace-id` header the app answers every request with) or its first 8 or more characters (what the pretty log lines and the tables show; a prefix two traces share lists them and exits 1), the id of an inbound event, job, stage attempt, decision, forward (outbox effect), send attempt, turn, memory entry, schedule, notice or audit event, a message's Message-ID (with or without `<>`), or a job reference (`<scheduleId>:<occurrence>`). It gathers every row that carries the trace id (the 11 tables of migration 007) and what the foreign keys reach from them, so rows from before trace ids still join: an event's decision, forward, send attempts and jobs; a job's stage attempts; a turn's memory review, memories, reminder, its occurrence and the notice that said it; and the audit events about any of them. A job queued before trace ids ran under its own id (the worker's fallback), so that id is followed as a trace too, and the heading names it for `logs --trace` (even when the job wrote nothing under it), as its TRACE column does. Rows one transaction wrote share an instant and are listed in causal order (a decision and its forward before the `outbox.send` job they queued). A job shows as `dead` or `stalled` as `jobs` names it. A repeating schedule is not followed to every notice it ever sent. At most 400 rows; the heading says when there were more. An agent id lists that agent's recent traces instead, one line each (`!` marks a failure, an unknown outcome, or a dead or stalled job).

```text
$ npm run platform:ops -- trace a7fd8560-73c5-4c4f-8329-c18a8ba6b5d2
Trace for a7fd8560-73c5-4c4f-8329-c18a8ba6b5d2: 8 row(s), trace 00ebf61808f8a59cd7336b5c6653ab2e
AT (UTC)            SOURCE           ID                                    TRACE     WHAT          STATUS    DETAIL
12-06 10:05:07.146  inbound_events   a7fd8560-73c5-4c4f-8329-c18a8ba6b5d2  00ebf618  inbound       admitted  mode live · skill a087291c · from sender:v…@vendor.example.com
12-06 10:05:08.146  jobs             284e21d4-e4f5-4136-814f-ad0560223378  00ebf618  mail.decide   done      attempt 1/5 · 2 s
12-06 10:05:08.646  stage_attempts   33487cf3-0708-433f-8b9e-560b5ac95f0c  00ebf618  classify      settled   job 284e21d4 · 0.4 s · 1234 tokens
12-06 10:05:09.146  decisions        5fd4fb07-bfb3-428a-90aa-5973e4c10827  00ebf618  decision      forward   mode live · rule invoice-to-finance · reason matched:invoice-to-finance · to f…@example.com
12-06 10:05:09.646  outbox_effects   cd44ebfc-e635-40f3-9df9-c5538993243c  00ebf618  forward       sent      to f…@example.com · decision 5fd4fb07
12-06 10:05:09.746  jobs             6df44da2-a4eb-4fac-b9f9-e86081022d2b  00ebf618  outbox.send   done      attempt 1/5 · 1.4 s
12-06 10:05:10.146  effect_attempts  7cb8c1a6-b614-4b46-9232-ec2b427e8084  00ebf618  send attempt  accepted  attempt 1 · 1 s · provider id recorded · effect cd44ebfc
12-06 10:05:11.646  audit_events     eb951bac-5c22-45a5-a73f-d65b904a4fe7  00ebf618  outbox.sent   -         by worker · target cd44ebfc

$ npm run platform:ops -- trace ec7b873e-a12e-4268-a7cc-c53e7a11031a
Trace for ec7b873e-a12e-4268-a7cc-c53e7a11031a: 7 row(s), trace 078ec982a870212f9a158d413baeaefa
AT (UTC)            SOURCE           ID                                    TRACE     WHAT               STATUS   DETAIL
12-06 10:06:47.154  owner_turns      ec7b873e-a12e-4268-a7cc-c53e7a11031a  078ec982  whatsapp message   -        24 chars · replied
12-06 10:06:48.154  jobs             d7889b08-c15b-4409-ac7e-f2064c350eae  078ec982  memory.review      done     attempt 1/3 · 1 s
12-06 10:06:49.154  agent_memories   5aa19e1b-6737-405f-8c1c-d5c78e21a85e  078ec982  memory notes       pending  source review · turn ec7b873e
12-06 10:06:49.654  agent_schedules  71df43fc-06cf-423c-ac17-7b42b976d1e2  078ec982  schedule reminder  done     by owner · once · exact · runs 1
12-06 10:06:50.154  jobs             e3112ac5-6a86-44a0-9e3e-498ed887082c  078ec982  schedule.run       done     attempt 1/5 · 1 s
12-06 10:06:51.154  owner_notices    62ea811c-8b8a-432f-be8c-6427c2750a01  078ec982  notice reminder    sent     whatsapp · to +97…4567 · attempts 1
12-06 10:06:51.654  jobs             5a9353a3-216a-47d7-a83a-a9a4387971db  078ec982  notice.send        done     attempt 1/5 · 0.5 s
```

**`agents`**: every agent, most recently active first.

```text
$ npm run platform:ops -- agents
AGENT                                 OWNER      SKILLS  EMAIL SKILLS BY MODE  LAST ACTIVITY (UTC)  CREATED
966ebc7c-33a0-4d17-ab52-35fdcf91c78d  1b2e4f60…       1  live 1                12-06 10:10:07       12-01 08:00:00
```

**`agent <id>`**: one agent, by its id or its owner's id (the sign-in user id): skills with state, mode, approved version, generation, daily cap, allowed recipients and enrolled feeds (no titles); the agent's schedules and the owner's waiting reminders (no notes); memory entries by state (no text); notices; turns; connections (no mailbox); open jobs; recent traces.

```text
$ npm run platform:ops -- agent 966ebc7c-33a0-4d17-ab52-35fdcf91c78d
Agent 966ebc7c-33a0-4d17-ab52-35fdcf91c78d · owner 1b2e4f60… · revision 0 · created 12-01 08:00:00 · last activity 12-06 10:10:07

Skills (1)
SKILL                                 KIND          STATE     MODE  VERSION  GEN  CAP  RECIPIENTS  FEEDS
a087291c-53f0-4701-a082-6fea16c18598  email_triage  approved  live        1    1   10           1      1

Schedules (2)
SCHEDULE                              KIND           STATUS  BY      REPEAT    NEXT RUN (UTC)  LAST RUN  RUNS
f8761889-e3f3-4b8e-882e-bd80411cf244  daily_digest   active  system  weekdays  12-07 05:00:00  -            0
69aabacc-0e22-4aee-88fe-bc00b8a82dbe  weekly_review  paused  system  weekly    12-09 05:30:00  -            0

Memory      pending 1 · profile fields 0
Notices     pending 0 · sent 1
Turns       1 in all, 1 in the last 24 h
Connections none
Open jobs   leased 1 · queued 1

Recent traces (! marks a failure or an unknown outcome)
LAST (UTC)      TRACE                             ROWS  !  STEPS
12-06 10:09:41  eac103ba1d7443dea110e887d7b8285c     1  !  mail.decide failed
12-06 10:06:51  078ec982a870212f9a158d413baeaefa     7     whatsapp message → memory.review done → memory notes pending → schedule reminder done → schedule.run done → notice reminder sent → … (+1)
12-06 10:05:11  00ebf61808f8a59cd7336b5c6653ab2e     8     inbound admitted → mail.decide done → classify settled → decision forward → forward sent → outbox.send done → … (+2)
```

**`jobs [--status s] [--kind k] [--agent id] [--limit n]`**: jobs, most recently changed first (default 50, at most 500). `--status` is `queued`, `leased`, `done`, `failed`, `cancelled` or `dead`.

```text
$ npm run platform:ops -- jobs --status failed
JOB                                   KIND         STATUS  ATTEMPTS  AGENT     UPDATED (UTC)   ERROR                TRACE
6a44df30-d5d8-4aa0-b6b1-c330165964ef  mail.decide  failed  5/5       966ebc7c  12-06 10:09:41  DatabaseError 40001  eac103ba
```

**`retry <jobId>`**: puts a job that failed for good, or a dead one, back in the queue, due now, with one more attempt (attempts keep counting up, since a lease is identified by its attempt number). It refuses a job that is queued, running, done or cancelled, one leased with attempts left (the worker leases it again by itself), and two kinds whatever their state: `outbox.send` (a forward is never re-run from here; settle an unknown send from its effect in Activity) and `memory.review` (memory is written only from what the owner says, and a review that could not finish is dropped by design). The retried job runs through its handler's own checks, as on any retry: a decision that exists is not made again, a paused or changed activation is respected. Audited as `ops.job_retry` (actor `operator`) under the job's trace, so it shows in `trace`.

```text
$ npm run platform:ops -- retry 6a44df30-d5d8-4aa0-b6b1-c330165964ef
Re-queued mail.decide job 6a44df30-d5d8-4aa0-b6b1-c330165964ef (it was failed): due now, attempt 6 of at most 6. Audited as ops.job_retry under trace eac103ba1d7443dea110e887d7b8285c.
$ npm run platform:ops -- retry 6df44da2-a4eb-4fac-b9f9-e86081022d2b
Refused: A outbox.send job is not retried: a forward is never re-run from the ops tool; settle an unknown send from its effect (the owner's Activity tab, or resolveUnknownEffect).
```

**`schedule-now <scheduleId>`**: makes an active system schedule (daily digest, weekly review, held-mail reminder, shadow check) due now; the worker's next sweep queues the occurrence and the schedule moves on to its usual next time. What it says, and whether it goes now, after the owner's quiet hours or not at all (nothing to say, the daily limit), is the handler's, unchanged. It refuses a paused, finished or cancelled schedule and a reminder the owner asked for (said at the time they chose). Audited as `ops.schedule_now`.

```text
$ npm run platform:ops -- schedule-now f8761889-e3f3-4b8e-882e-bd80411cf244
Schedule f8761889-e3f3-4b8e-882e-bd80411cf244 (daily_digest) is due now (it was due 12-07 05:00:00 UTC); the worker's next sweep queues it. Audited as ops.schedule_now.
```

Those two are the only writes. No command writes memory, sends or forwards mail, approves a version, changes a mode, or reads content.

**`logs [--trace id] [--service app|worker|whatsapp] [--level debug|info|warn|error] [--since 30m] [--file path]`** reads the processes' JSON log lines from a file or stdin, keeps those that pass the filters, and prints them in the pretty form (`AQD_LOG_FORMAT=pretty`), after running the log redaction over each again (which changes nothing in a line the app, the worker or the bot wrote: an error keeps the message the sink kept). A line with a journald or docker prefix is read from its first `{`. `--trace` takes a whole trace id or a prefix of at least 8 characters (what the pretty form shows, and what `trace <id>` accepts too). `--since` is an age (`90s`, `30m`, `2h`, `7d`) or an ISO time; a date and time without `Z` or an offset is read as UTC, like every time the tool prints, so a time copied from a pretty line means what it says. A line that is not a log record (Next's own start-up lines, a stack trace) passes through unchanged when no filter is set, and is dropped when one is (it has no trace, level or time to match). With `--json` every output line is one JSON object, a line that is not a log record as `{"raw": "..."}` (masked and cut like any logged string), so the output can go straight into `jq`. A reader that stops early (`| head`) ends the command quietly. **`tail`** takes the same filters and follows stdin.

```text
$ journalctl -u aqd-platform-worker --since today -o cat | npm run platform:ops -- logs --trace 00ebf618 --level info
10:05:08.150 INFO    worker job.started [00ebf618] jobId=284e21d4-e4f5-4136-814f-ad0560223378 kind=mail.decide agentId=966ebc7c-33a0-4d17-ab52-35fdcf91c78d attempt=1 waitMs=4
10:05:10.020 INFO    worker job.settled [00ebf618] jobId=284e21d4-e4f5-4136-814f-ad0560223378 kind=mail.decide agentId=966ebc7c-33a0-4d17-ab52-35fdcf91c78d attempt=1 outcome=done durationMs=1870
$ journalctl -f -u aqd-platform-worker -u aqd-teach-agent -u aqd-teach-whatsapp -o cat | npm run platform:ops -- tail --level warn
$ deploy/vm/ops.sh logs all --since 30m --trace 00ebf618
```

### Ops over HTTP (the deployed instance)

For an operator, or Claude acting as one, who has no shell on the VM, the app serves three read-only routes with the same views: `GET /api/ops/status`, `GET /api/ops/trace/<id>` and `GET /api/ops/agents/<id>` (Node runtime, never cached).

- They are off unless `AQD_OPS_TOKEN` is set on the app to at least 32 characters (`openssl rand -hex 32`); while off, every one answers a bare 404: no body, no content type, no `x-aqd-trace-id`, and no log line (what a Next route that calls `notFound()` answers). That names neither the routes nor the platform, though it is not byte for byte the HTML page Next renders for a path with no route at all.
- Each request needs `Authorization: Bearer <token>`. The token is compared in constant time (both sides hashed first); a missing or wrong one is 401. Nothing found is 404 `{"error":"nothing_found"}`.
- Each call is logged as `http.request` (route pattern, status, `durationMs`), like every other app route, never with the token or the id that was looked up; the answer names its trace in `x-aqd-trace-id`. A wrong token is a warning.
- The tunnel or WAF rule that exposes only the ingress path (step 4 of "Deploying this version") must also allow `/api/ops/` for these to be reachable; leave it out to keep them on the VM only.

```sh
curl -s -H "Authorization: Bearer $AQD_OPS_TOKEN" https://<app>/api/ops/status | jq .health
curl -s -H "Authorization: Bearer $AQD_OPS_TOKEN" https://<app>/api/ops/trace/00ebf61808f8a59cd7336b5c6653ab2e | jq '.entries[] | [.at, .source, .label, .status, .detail]'
```

The tool reads them for you with `--url` (the token from `AQD_OPS_TOKEN` in your environment, never printed): `npm run platform:ops -- status --url https://<app>`, and the same for `trace <id>` and `agent <id>`. The other commands need the database.

## Deploying this version

On the VM, `deploy/vm/deploy.sh` does steps 1 and 2 (migrations before the swap, then the restarts) and checks the result; see [DEPLOY.md](DEPLOY.md).

1. Run `npm run platform:migrate` (migration `003_question_log` adds `research_runs.question_log` and `stage_attempts.usage`; the worker also applies it when it starts). Do it before restarting the app: saving answers writes the new column.
   The personal layer adds migration `004_personal_layer` (the owner conversation log, profile, settings and the tables the memory, summary and notice work uses). Run it before restarting the app too: the owner routes and WhatsApp write an owner turn after each action, and without the table they log a failure and carry on, so the history stays empty until it is applied. Its job kinds (`memory.review`, `summary.roll`, `schedule.run` and `notice.send`) run in the worker from this version on, and the new environment variables are optional (see the Environment table in ARCHITECTURE.md). Restart the WhatsApp bot after the app and the worker, so it starts polling for notices, and read "Updates from the agent" above.
   Long-term memory adds migration `005_memory_listing` (one column of `owner_settings`, the numbering `MEMORY` shows on WhatsApp). Run it before restarting the app and the worker: `MEMORY` and `FORGET <n>` write it, and the worker now handles the `memory.review` jobs that the owner's goals, answers and WhatsApp messages queue (one model call each, on `PLATFORM_MEMORY_MODEL`; set `AQD_MEMORY_REVIEW=0` on the app and the worker to turn the review off). Memory is context for what the agent proposes and says; it is never an input of a mail decision.
   The integration of the personal layer adds migration `006_command_turns` (the check on `owner_turns.kind` accepts `command`). Run it before restarting the app: a WhatsApp command (`MEMORY`, `PROFILE`, `FORGET <n>`, `REMINDERS`, ...) is logged as a `command` turn, and without the migration its turn is refused (it logs a failure and the command is still answered).
2. Restart the worker, then the app.
3. Gmail stays off until `AQD_GMAIL_OWNER_PHONES` names the person who owns the mailbox the Composio key is connected to.
4. Expose only `POST /api/platform/ingress/email` through the tunnel. A quick tunnel publishes the whole app; for anything beyond a demo use a named tunnel with an ingress rule (or a WAF rule) that allows only that path, so the dashboard and the owner APIs are not on the public internet.
