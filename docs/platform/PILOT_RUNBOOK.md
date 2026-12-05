# Personal agent pilot runbook

How the pilot is wired, how to run it, what was verified live on 5 December 2026, and how to undo the provider changes. The design is in [ARCHITECTURE.md](ARCHITECTURE.md). The plan and its acceptance gates are in [AGENT_PLATFORM_EXECUTION_PLAN.md](../../AGENT_PLATFORM_EXECUTION_PLAN.md).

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

For anything longer than a demo, use a named tunnel or the app's hosted HTTPS address so `INGRESS_URL` stays fixed. The two Worker secrets (`INGRESS_SECRET`, `SEND_SECRET`) are set with `wrangler secret put` and equal the app's `AQD_EMAIL_INGRESS_SECRET` and `AQD_EMAIL_SEND_SECRET`. While the tunnel is down, Cloudflare temp-fails inbound mail, so senders retry and nothing is lost.

## Onboard a person and a feed

1. The person signs in. Their personal agent is created on first use, and their existing browser skills appear under it.
2. **Create an email skill.** Name it and describe the task in their own words, typed or recorded. The agent interprets the goal and shows what it understood.
3. **Examples.** Import `.eml` files or the CSV template, or connect Gmail through Composio. Confirm the scope.
4. **Research and questions.** The agent reads the sample, then asks three to seven questions in one batch. The person answers and names the approved destinations.
5. **Manual.** Review the short manual, rule table, gaps, reviewer notes, and held-out results, then approve. Approval is bound to the exact digest shown.
6. **Connect the feed.** Add the shared address to the group, then send one message through the group containing the skill's enrollment code. Pick the captured message to enroll it.
7. **Run.** Start in Shadow. Go Live only with allowed recipients and a daily cap. Pause is one click.

A feed can be enrolled by only one skill across all people. A message from an already enrolled feed is routed to its owner and cannot be captured by anyone else.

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

Not verified live:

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
- **Malformed or misrouted mail:** it stays `unassigned` or `contested`, outside every agent's activity. Inspect `inbound_events` metadata. Mail text is cleared after 7 days.
