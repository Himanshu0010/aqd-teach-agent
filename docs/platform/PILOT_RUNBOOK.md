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
- **Reading what happened:** `select kind, channel, status, last_error, created_at from owner_notices where agent_id = '…' order by created_at desc` (no mail text is in it: the notices are digests built from counts, subjects and sender domains, and reminders). A notice that became `unknown` in the last 24 hours is alerted by the worker's health line (`unknown_notices=`, and `ALERT: … notice(s) to an owner with an unknown outcome in the last 24 hours need a person`): look at the bot and the channel. Older ones are not: no operator action settles a notice (only a late answer from the bot can), so an alert about it would repeat on every health line for the 90 days the ledger keeps it. The owner sees every notice and its state in the Updates tab. Nothing is resent, so a notice that was `unknown` is not duplicated, and a notice that did not arrive is a missed message rather than a repeated one.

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

`npm run platform:report -- --days 7` (add `--json`) prints, from counts, times and cost only: decision latency (p50, p95, max) from the moment mail arrived, review rate per mode, send attempts, model failure rate and cost per stage, research cost per run, and the alerts that follow (p95 over 60 s, a due job waiting over 60 s, unknown sends, held decisions, failed jobs). The worker's minute-by-minute health line prints `ALERT:` when the queue wait, unknown sends, unknown notices to an owner from the last 24 hours (`unknown_notices=` in the line) or failed jobs are over target. Model usage is recorded per stage attempt from the first run after the worker restarts.

## Deploying this version

On the VM, `deploy/vm/deploy.sh` does steps 1 and 2 (migrations before the swap, then the restarts) and checks the result; see [DEPLOY.md](DEPLOY.md).

1. Run `npm run platform:migrate` (migration `003_question_log` adds `research_runs.question_log` and `stage_attempts.usage`; the worker also applies it when it starts). Do it before restarting the app: saving answers writes the new column.
   The personal layer adds migration `004_personal_layer` (the owner conversation log, profile, settings and the tables the memory, summary and notice work uses). Run it before restarting the app too: the owner routes and WhatsApp write an owner turn after each action, and without the table they log a failure and carry on, so the history stays empty until it is applied. Its job kinds (`memory.review`, `summary.roll`, `schedule.run` and `notice.send`) run in the worker from this version on, and the new environment variables are optional (see the Environment table in ARCHITECTURE.md). Restart the WhatsApp bot after the app and the worker, so it starts polling for notices, and read "Updates from the agent" above.
   Long-term memory adds migration `005_memory_listing` (one column of `owner_settings`, the numbering `MEMORY` shows on WhatsApp). Run it before restarting the app and the worker: `MEMORY` and `FORGET <n>` write it, and the worker now handles the `memory.review` jobs that the owner's goals, answers and WhatsApp messages queue (one model call each, on `PLATFORM_MEMORY_MODEL`; set `AQD_MEMORY_REVIEW=0` on the app and the worker to turn the review off). Memory is context for what the agent proposes and says; it is never an input of a mail decision.
   The integration of the personal layer adds migration `006_command_turns` (the check on `owner_turns.kind` accepts `command`). Run it before restarting the app: a WhatsApp command (`MEMORY`, `PROFILE`, `FORGET <n>`, `REMINDERS`, ...) is logged as a `command` turn, and without the migration its turn is refused (it logs a failure and the command is still answered).
2. Restart the worker, then the app.
3. Gmail stays off until `AQD_GMAIL_OWNER_PHONES` names the person who owns the mailbox the Composio key is connected to.
4. Expose only `POST /api/platform/ingress/email` through the tunnel. A quick tunnel publishes the whole app; for anything beyond a demo use a named tunnel with an ingress rule (or a WAF rule) that allows only that path, so the dashboard and the owner APIs are not on the public internet.
