# Personal agent platform: implementation spec

This is the build contract for [AGENT_PLATFORM_EXECUTION_PLAN.md](../../AGENT_PLATFORM_EXECUTION_PLAN.md). The plan explains why. This file pins names, boundaries, wire formats, and conventions so separate pull requests fit together. If code and this file disagree, fix one of them in the same PR.

## The loop we are building

From the product discussion that started this work:

1. A person has **one personal agent**. They add skills (and specialist subagents) to it.
2. They describe a task in their own words, typed or narrated: "this is my inbox, this is how I want you to triage it".
3. The agent studies past data (an import, or read-only Gmail they connect), finds the patterns and the human caveats, and proposes a rule table.
4. It asks the clarifying questions **in one batch**, then produces a **succinct operating manual** the person signs off.
5. The person clicks start in **shadow mode** (log what it would do) and later **live**. They can limit it, for example "never reply, only triage".
6. They add the shared agent address to the mailing group. From the next email, the skill handles mail on its own, auditable and pausable.

The pilot has one shared WhatsApp number and one shared email address. Inbound traffic is routed to the right person's agent by verified sender (WhatsApp) or verified enrolled source (email).

## Processes

| Process | Entry | Owns |
| --- | --- | --- |
| Next app (`npm run dev`, port 4310) | `app/` | Dashboard, owner-scoped APIs, signed mail ingress endpoint, WhatsApp loopback RPC. Never runs platform Flue agents. Writes jobs to PostgreSQL. |
| Platform worker (`npm run platform:worker`) | `scripts/platform-worker.ts` | Leased jobs: research stages, mail decisions, outbox sends, replay. Starts its **own** Flue runtime with the platform agents and its own SQLite file. |
| WhatsApp worker (`npm run whatsapp`) | `scripts/whatsapp.ts` | Unchanged transport. Talks to the app over loopback RPC. |
| Email Worker (Cloudflare) | `workers/email-ingress/` | SMTP reception for the shared address. Signs and POSTs each message to the app ingress. Also exposes a signed `/send` endpoint that sends through the `send_email` binding (verified destinations only). |

Migrations run outside request handlers: `npm run platform:migrate`.

## Environment

| Variable | Used by | Meaning |
| --- | --- | --- |
| `AQD_PLATFORM_DATABASE_URL` | app, worker | PostgreSQL for all platform state. When unset, the dashboard shows the platform as not configured and legacy browser features keep working. |
| `PLATFORM_FLUE_DB` | worker | Flue SQLite path. Default `$AQD_RUNS_DIR/platform-flue.db`. Tests use `:memory:`. |
| `PLATFORM_MODEL` | worker | Default model for platform stages. Default `anthropic/claude-sonnet-5-5`. |
| `PLATFORM_SYNTH_MODEL`, `PLATFORM_CLASSIFY_MODEL` | worker | Per-stage overrides. Fall back to `PLATFORM_MODEL`. |
| `AQD_AGENT_EMAIL_ADDRESS` | app, worker | The shared agent address, for example `agent@agents.suomoto.law`. Required by the worker process too: it refuses to start without it, since it could not tell the agent's own mail from other mail. |
| `AQD_EMAIL_INGRESS_SECRET`, `AQD_EMAIL_INGRESS_KEY_ID` | app, Email Worker | HMAC secret (at least 32 bytes) and key id for Worker → app ingress. |
| `AQD_EMAIL_SEND_URL`, `AQD_EMAIL_SEND_SECRET`, `AQD_EMAIL_SEND_KEY_ID` | worker, Email Worker | Worker `/send` endpoint and its separate HMAC credential. |
| `CLOUDFLARE_EMAIL_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | worker | Optional Cloudflare Email Sending REST transport. |
| `AQD_MAIL_TRANSPORT` | worker | `fake` (default), `cloudflare-worker`, or `cloudflare-rest`. |
| `AQD_OUTBOUND_DISABLED` | worker | `1` blocks every outbound send (global stop) in addition to the database control. |
| `COMPOSIO_API_KEY` (alias `COMPOSION_API_KEY`) | app, worker | Composio key. Accept both spellings. If both are set with different values, fail at startup with a clear error. A `ck_` key is a Composio Connect consumer key used against `https://connect.composio.dev/mcp` with header `x-consumer-api-key`. |
| `AQD_TRUSTED_LIST_RELAY_DOMAINS` | app | Comma-separated domains (for example `googlegroups.com`) of list servers or relays whose DKIM signature is trusted to cover `List-Id`. The ingress route passes them to admission (`trustedRelayDomains`), which then offers `list:` identities for mail they signed. Empty or unset offers none. A malformed value makes the route answer 503 and log the variable name. |
| `AQD_PLATFORM_OPERATOR_PHONES` | app | Comma-separated phone numbers (international format, as in sign-in) of the operators who may flip the global outbound stop from the dashboard (`POST /api/agent/controls/outbound`). Unset means nobody. A malformed list makes nobody an operator (fails closed). |
| `AQD_TEST_PLATFORM_DB_URL` | tests | Enables the PostgreSQL lane. Local default container: `postgresql://postgres:aqd@127.0.0.1:55432/aqd_platform`. |

Add every new variable to `.env.example` with a one-line comment.

## Directory layout

```text
lib/platform/
  config.ts            env parsing (Composio alias rule, transport choice, models)
  db.ts                pg Pool, withTransaction, migration runner
  migrations/NNN_*.ts  forward-only SQL as TypeScript modules (no fs paths), indexed in migrations/index.ts, applied in order, recorded in platform_migrations
  contracts.ts         Valibot schemas and TS types shared by every module below
  digest.ts            canonical JSON + sha256 helpers (approval digests, effect keys)
  agents.ts            personal agents: provision, resolve by owner/phone, legacy skill projection
  subagents.ts         subagent templates registry + owner attachments
  skills.ts            email skills, authoring state machine, immutable versions, SKILL.md rendering
  activations.ts       activation state machine, generations, trigger bindings, enrollment from captured test messages
  connections.ts       data connections (Composio Connect, import)
  audit.ts             audit_events writer
  jobs.ts              enqueue, lease (FOR UPDATE SKIP LOCKED), complete, fail with backoff
  flue.ts              platform Flue runtime boot (worker only)
  stages.ts            keyed Flue stage attempts: freeze, dispatch, recover, read, CAS commit
  attachment-check.ts  process-level "is this subagent attachment still current?" for agent tools and stage commits
  mail/mime.ts         MIME → NormalizedMail (postal-mime), bounded, sanitized
  mail/source.ts       source identity candidates from headers + Cloudflare Authentication-Results
  mail/ingress.ts      signature verification + admission transaction
  mail/signing.ts      HMAC request signing/verification shared with the Email Worker
  policy.ts            deterministic rule evaluation over NormalizedMail + Classification
  decide.ts            mail.decide job: pinned version → classify (if needed) → decision (+ outbox row)
  forward-payload.ts   the one outgoing message (fixed template, original-author attribution) and the effect key
  outbox.ts            authorize + send + reconcile; effect ledger
  transport/{types,fake,cloudflare-worker,cloudflare-rest}.ts
  evidence.ts          stored evidence: cohorts (train/holdout by thread), train batches, packet items, NormalizedMail for replay
  sources/csv.ts       RFC 4180 reader and the example-mail CSV format
  sources/import.ts    .eml batch and CSV import into evidence_refs
  sources/composio-connect.ts  minimal MCP client for Composio Connect: allowlisted Gmail reads and the Gmail connect link, nothing else
  sources/gmail.ts     GmailEvidenceSource interface + Composio Connect implementation + fake, acquireFromGmail, the single-connection rule
  research.ts          research run commands and job handlers across stages
  replay.ts            policy replay and fresh simulation
  activity.ts          owner-scoped activity queries
  api.ts               shared plumbing for the owner routes: session → personal agent, error mapping, JSON and multipart reading with limits, operator check
  views.ts             owner-facing view models (plain JSON types the dashboard imports with `import type`) and their builders
  worker.ts            job loop wiring all handlers (leases, heartbeats, backoff, caps, per-tick sweeps)
  retention.ts         purgeExpiredEvidence: expired evidence and old mail text
agents/platform/
  interpret-goal.ts    'platform-interpret-goal'
  research-evidence.ts 'platform-research-evidence'
  synthesize-manual.ts 'platform-synthesize-manual'
  classify-mail.ts     'platform-classify-mail'
  evidence-reviewer.ts subagent template (defineSubagent), mounted only when attached and enabled
  common.ts            wire names shared with stages.ts (signal type, data parts, result tools), the rules every prompt opens with
workers/email-ingress/
  wrangler.jsonc, src/index.ts (runtime wiring), src/handlers.ts (handleEmail, handleFetch), src/message.ts (header parsing, send validation, MIME building),
  src/signing.ts (byte-identical copy of lib/platform/mail/signing.ts, asserted by a root test), src/types.ts, test/, README.md
app/api/agent/...      owner-scoped APIs (below)
app/api/platform/ingress/email/route.ts   public, signed
app/components/agent/  personal agent home UI
scripts/platform-worker.ts, scripts/platform-migrate.ts, scripts/platform-e2e.ts, scripts/platform-eval.ts, scripts/platform-mail-sim.ts
test/platform-*.test.ts
test/fixtures/platform-inbox/   synthetic inbox of two agents (history CSV and .eml, new-mail .eml), the scripted model, worker test harness
```

## Data model

PostgreSQL is the source of truth. Use `uuid` primary keys generated in SQL (`gen_random_uuid()`), `timestamptz` times, and `jsonb` for structured payloads. Every owner-linked table carries `agent_id` and is read through owner-scoped queries (`where agent_id = $1`). Tests run each file in its own random schema through `search_path`.

| Table | Key columns and invariants |
| --- | --- |
| `platform_migrations` | `name` primary key, `applied_at`. |
| `personal_agents` | `id`, `owner_id text unique not null` (equals `AuthUser.id`), `display_name`, `revision int` (bumps on any attachment or capability change), timestamps. Provisioning is `insert … on conflict (owner_id) do nothing` then select, so concurrent first use yields one row. |
| `agent_revisions` | `(agent_id, revision)` primary key, `change jsonb`, `actor`, `created_at`. One row per revision bump. |
| `subagent_attachments` | `id`, `agent_id`, `template_id`, `template_version int`, `display_name`, `allowed_stages text[]`, `scope jsonb`, `skill_ids uuid[]` (null means all skills), `enabled bool`, `revision int`, `removed_at`, timestamps. Partial unique `(agent_id, template_id) where removed_at is null`. |
| `skills` | `id`, `agent_id`, `kind` (`email_triage` or `browser_legacy`), `title`, `goal`, `authoring_state` (`draft`, `researching`, `needs_answers`, `ready_for_review`, `approved`), `legacy_procedure_id text`, `intent jsonb` (raw intent or reviewed transcript), timestamps. Unique `(agent_id, legacy_procedure_id)`. |
| `skill_versions` | `id`, `skill_id`, `agent_id`, `version int`, `manual jsonb` (approved `ManualProposal`), `recipients jsonb` (approved destinations), `skill_md text`, `evaluator_version text`, `research_run_id`, `capability_revision int`, `digest text` (`proposalDigest`: sha256 of the canonical `{manual, recipients, evaluatorVersion, capabilityRevision}` the owner reviewed), `approved_by`, `approved_at`. Unique `(skill_id, version)`. `recipients` is the run's `recipients` at approval, and every forward rule's recipient must be among them. Approval is bound to `{runId, revision, digest}` and the run must be the skill's newest and must not have produced a version yet (a stale or replayed approval raises `StaleApprovalError`); a new revision of an approved skill is a new research run. A trigger rejects `update`, `delete`, and `truncate`. |
| `connections` | `id`, `agent_id`, `vendor` (`composio_connect`, `import`), `account_label`, `mailbox`, `status` (`pending`, `active`, `revoked`), `scope jsonb`, `secret_ref text` (env var name or encrypted reference, never the secret), timestamps, `revoked_at`. `mailbox` is the account the owner approved, and it must come from what Composio reports for the connected account (`GMAIL_GET_PROFILE`), never from the request: Gmail is read only through an `active` `composio_connect` connection that has a mailbox and only while Gmail reports that same address, because the one Composio key keeps a revoked agent's grant. A connection with no mailbox is refused (`GmailConnectionError` `no_mailbox`). |
| `evidence_sources` | `id`, `agent_id`, `skill_id`, `kind` (`import`, `gmail`), `connection_id`, `query jsonb` (bounds: query, after, before, max_messages), `status` (`pending`, `acquired`, `failed`; at most one `pending` import source per skill, which is the one uploads go to, and a source is `acquired` once a run has taken it), `counters jsonb` (listed, fetched, accepted, skipped, errored, excluded; imports add `excludedBy` and `importedBytes`, and `carried`, the earlier examples copied in when a run took the source). When examples are imported after an earlier run took the skill's source, the new open source is combined with the earlier ones when the next run takes it (`carryOverImports`: copies by external id, the open source's own winning, within 500 examples, newest first, skipping expired evidence), and the whole set is split again. Gmail counts reconcile: `listed = fetched + skipped + errored` and `fetched = accepted + excluded`. |
| `research_runs` | `id`, `agent_id`, `skill_id`, `revision int`, `status` (`queued`, `interpreting`, `awaiting_scope`, `acquiring`, `researching`, `synthesizing`, `needs_answers`, `ready_for_review`, `failed`, `cancelled`), `source_id` (the evidence source the run reads, set when the owner confirms the scope), `brief jsonb`, `findings jsonb` (`{plan: [[evidence id]], batches: {index: EvidenceFindings}}`: the frozen batches and what each returned), `proposal jsonb`, `answers jsonb`, `recipients jsonb`, `metrics jsonb` (`{replay: {revision, repeatable, ...}}` from the held-out replay of the current revision; every run in `needs_answers` or `ready_for_review` has the replay of its own revision, because a proposal is published only in the write that stores its replay. While a revision is being written and replayed the run is `synthesizing`, with `{proposed: revision}` once the proposal is stored, and the skill stays `researching`, so it cannot be approved. `proposal.coverage` is the platform's own count of the evidence the stages were given, not the stage's), `attachment_revision int`, `model_config jsonb`, `error text`, timestamps. |
| `evidence_refs` | `id`, `agent_id`, `source_id`, `external_id`, `thread_key`, `received_at`, `from_addr`, `to_addrs text[]`, `subject`, `excerpt text` (sanitized, at most 2000 characters), `has_attachments bool`, `headers jsonb` (the allowlisted mail headers, so replay can judge header predicates), `observed jsonb` (`{action, destination, basis}` with basis `labelled`, `sent_copy`, `owner_verified`, `inferred`, `unknown`), `cohort` (`train`, `holdout`), `content_hash`, `expires_at` (seven days after storing; answering questions extends it). Unique `(source_id, external_id)`. Threads are split into cohorts when a run acquires a source: the newest fifth of threads (one at least from five threads on) are `holdout`. |
| `replay_items` | `id`, `agent_id`, `skill_id`, `version_id` or `research_run_id`, `evidence_id`, `kind` (`policy`, `fresh`), `predicted jsonb` (`{decision, classification}`; a fresh item also records whether the classifier was used), `expected jsonb` (the observed outcome), `agrees bool` (meaningful only when `expected` is a known outcome: labelled, sent copy, or owner verified; true otherwise), `created_at`. One row per subject, evidence item and kind: a rerun replaces them. |
| `trigger_bindings` | `id`, `agent_id`, `skill_id`, `shared_address`, `source_identity`, `source_kind` (`list`, `sender`), `verification jsonb` (written by the platform: the captured message the feed was enrolled from), `enabled bool`, timestamps. Partial unique `(shared_address, source_identity) where enabled` across all agents. |
| `activations` | `skill_id` primary key, `agent_id`, `version_id`, `mode` (`paused`, `shadow`, `live`), `generation int` (bumps on every mode, version, recipient, or cap change; saving an identical configuration changes nothing), `allowed_recipients text[]`, `daily_cap int` (default 10), `updated_by`, `updated_at`. `live` requires a non-empty recipient list that is a subset of the version's approved recipients. |
| `inbound_events` | `id`, `delivery_key text unique`, `shared_address`, `source_identity`, `binding_id`, `agent_id`, `skill_id`, `version_id`, `generation`, `mode` (all pinned at admission, null when unassigned), `status` (`admitted`, `unassigned`, `contested`, `duplicate_conflict`, `rejected`), `message_id`, `content_hash`, `mail jsonb` (bounded `NormalizedMail`), `review_reason`, `received_at`. An unassigned message that carries an enrollment code (below) is a captured test message: ingress stores its `mail` and records the best authenticated candidate in `source_identity`. Other unassigned messages keep metadata only. |
| `jobs` | `id`, `kind`, `agent_id`, `ref_id`, `payload jsonb`, `status` (`queued`, `leased`, `done`, `failed`, `cancelled`), `attempts int`, `max_attempts int`, `lease_owner`, `lease_until`, `run_after`, `last_error`, timestamps. Unique `(kind, ref_id)` where a job must exist once. |
| `decisions` | `id`, `event_id unique`, `agent_id`, `skill_id`, `version_id`, `generation`, `mode`, `action` (`forward`, `review`, `skip`), `rule_id`, `recipient`, `reason`, `classification jsonb`, `stage_attempt_id`, `created_at`. |
| `stage_attempts` | `id`, `job_id`, `agent_id`, `attachment_revision`, `stage` (`interpret`, `research`, `synthesis`, `classify`), `flue_agent`, `instance_id`, `idempotency_key unique`, `input_digest`, `receipt jsonb` (`uid`, `submissionId`), `status` (`frozen`, `dispatched`, `settled`, `failed`, `superseded`), `result jsonb`, `error`, timestamps. |
| `outbox_effects` | `id`, `effect_key unique` (sha256 of trigger delivery key + skill + action + recipient), `agent_id`, `skill_id`, `decision_id`, `version_id`, `generation`, `recipient`, `payload jsonb`, `payload_hash`, `status` (`pending`, `authorized`, `sent`, `unknown`, `failed`, `suppressed`, `cancelled`), timestamps. |
| `effect_attempts` | `id`, `effect_id`, `attempt int`, `status` (`started`, `accepted`, `rejected`, `unknown`), `provider_message_id`, `response jsonb`, `started_at`, `finished_at`. Unique `(effect_id, attempt)`. |
| `send_counters` | `(skill_id, day date)` primary key, `count int`. Reserved atomically during authorization. |
| `platform_controls` | `key text` primary key, `value jsonb`. `outbound_disabled` is the global stop. |
| `audit_events` | `id`, `agent_id`, `actor`, `operation`, `target`, `detail jsonb` (redacted, no mail bodies), `created_at`. |

## Contracts (`lib/platform/contracts.ts`)

All model-facing and wire-facing shapes are Valibot schemas with exported inferred types.

- `NormalizedMail`: `messageId`, `from {address, name}`, `to string[]`, `cc string[]`, `replyTo`, `subject` (≤ 500), `date`, `text` (plain text, ≤ 20 000 chars, HTML converted to text, scripts and remote resources dropped), `attachments [{filename, mimeType, size}]` (metadata only), `headers` (allowlisted: `list-id`, `list-post`, `x-google-group-id`, `auto-submitted`, `x-auto-response-suppress`, `precedence`, `x-aqd-effect`, `in-reply-to`, `references`, `return-path`, `delivered-to`, `x-original-from`), `authResults` (parsed `{dkim: [{result, domain}], spf: {result, domain} | null, dmarc: {result, domain} | null, issuer}` from the Cloudflare-prepended `Authentication-Results`: the Worker's `cfAuthenticationResults` when the field is present, where `null` means "none" and is authoritative, and only when the field is omitted the first such header in the message), `rawSha256`, `rawSize`, `truncated` (the transport cut the message, or its text was cut at 20 000 characters, so a review rule or the classifier never saw what lay past the cut; policy reviews it), `malformed` (the message could not be parsed or has no usable From, which includes more than one From header or a From naming more than one mailbox, since a signature covers one From header and not a second one placed above it, or a second copy of any header that may appear once (Subject, Date, To, Cc, Message-ID, and the like), which a replayer can place above the signed one; such a message is attributed only by its envelope sender, never by its From or List-Id; defaults to false for mail stored before the flag existed). Unknown header keys are rejected by the schema, so `parseMime` allowlists before it builds the value.
- `GoalBrief`: `objective`, `permittedActions` (subset of `forward`, `review`, `skip`), `forbiddenActions` (for example `reply`), `sources`, `sensitiveTopics`, `recipientCandidates`, `unknowns`, `assumptions`.
- `EvidenceFindings`: per batch `patterns [{id, description, evidenceIds, counterexampleIds, support}]`, `exceptions [...]`, `gaps [...]`, `outcomeNotes`.
- `Category`: `{id (kebab), description, examples evidenceIds}`. Semantic predicates refer to category ids.
- `Predicate`: discriminated union on `type`:
  - `from_domain {domains}`, `from_address {addresses}`, `subject_contains {terms}`, `body_contains {terms}`, `has_attachment {value}`, `header_present {name}`, `auto_generated {}` (bounces and auto-replies, `Auto-Submitted` with any value but `no`, `X-Auto-Response-Suppress`, `Precedence` bulk/junk/auto_reply, delivery status notifications; `Precedence: list` does not count, because list software sets it on every group delivery), `category {id}` (semantic, needs classification).
- `Rule`: `id` (kebab, stable), `priority int`, `all Predicate[]`, `action` (`forward`, `review`, `skip`), `recipientId?` (required for forward), `rationale`, `evidenceIds`, `counterexampleIds`, `support int`, `uncertainty?`.
- `Question`: `id`, `prompt`, `tradeoff`, `defaultOutcome` (`review` unless the owner chose otherwise), `choices [{id, label}]`, `affectsRules string[]`.
- `ManualProposal`: `brief GoalBrief`, `coverage {acquired, eligible, labelled, unmatched, excluded}`, `categories Category[]`, `rules Rule[]`, `recipients [{id, address, label, source: 'historical'|'owner'}]`, `gaps string[]`, `questions Question[]` (3–7 on the first pass, empty when all answered), `manualMarkdown` (readable in a minute), `reviewerNotes?` (from the Evidence reviewer, already validated).
- `Classification`: `categories string[]` (ids from the pinned version only), `observations string[]` (short), `abstain bool`, `reason`.
- `Decision`: `action`, `ruleId | null`, `recipient | null`, `reason`, `matchedRuleIds string[]`.

## Policy semantics (`lib/platform/policy.ts`)

`evaluate(version, mail, classification | null, { sharedAddress }) → Decision` is pure and deterministic. `version` is `{ rules, categories, recipients }`: for an approved `skill_versions` row that is `manual.rules`, `manual.categories`, and `recipients`. The evaluator identifies itself as `EVALUATOR_VERSION` (`policy-v1`), which approvals record in `skill_versions.evaluator_version` and the approval digest covers.

Reasons are a stable code, or `code:detail` with the rule id or recipient id the code applies to: `loop`, `attachment_only`, `truncated`, `malformed`, `matched:<ruleId>`, `conflict:<tied rule ids>`, `unknown_recipient:<recipientId>`, `no_rule`, `classification_unavailable:<ruleId>`.

1. Mandatory guards first, in this order, each yields `review` (or `skip` for loops) with a stable reason code:
   - `loop`: mail carries `X-AQD-Effect`, comes from the shared agent address (From, or an address in `X-Original-From`), or is a bounce or auto-reply to the agent (mailer-daemon or postmaster sender, delivery-status, MDN or feedback-report parts, null Return-Path, `Auto-Submitted: auto-replied`, `Precedence: auto_reply`) → `skip` with reason `loop`. `Auto-Submitted: auto-generated` alone is not a loop, since billing systems send invoices that way.
   - `attachment_only`: text under 40 non-whitespace characters and at least one attachment → `review`.
   - `truncated` or `malformed` → `review`.
2. Evaluate every rule. A rule matches when all predicates hold. A `category` predicate holds only if `classification` is present, not abstaining, and lists that id.
3. If a rule that waits on a category (its other predicates hold) could change the outcome compared with the deterministic-only decision, and classification is missing, abstaining, or lists an id unknown to the version → `review` with reason `classification_unavailable`.
4. Highest priority match wins. Two matches at the same top priority with different `(action, recipientId)` → `review` with reason `conflict`.
5. No match → `review` with reason `no_rule` (the default row of the manual).
6. `forward` resolves `recipientId` against the version's approved recipients. Unknown recipient → `review` with `unknown_recipient`.

`decide.ts` adds live-only checks before creating an outbox row: recipient is in `activations.allowed_recipients`, recipient is not the shared address or the source list address, mode and generation still match the pinned values. A failed check records the decision with action `review`, reason `live_check:<why>` (`no_activation`, `paused`, `mode_changed`, `generation_changed`, `version_changed`, `recipient_not_allowed`, `recipient_is_shared_address`, `recipient_is_source`), and no outbox row. The activation is re-read `for update` in the transaction that writes the decision, so a pause committed before it is seen. The feed's own addresses are the address of a `sender:` identity, the `mailto:` addresses in `List-Post`, and, for a `list:` identity, the From address. Shadow decisions never write an outbox row.

Classification is needed only when the version has a `category` predicate that could change the outcome. Deterministic-only versions never call the model.

## Email ingress protocol

Shared by `workers/email-ingress/src/signing.ts` and `lib/platform/mail/signing.ts`.

- Headers: `x-aqd-key-id`, `x-aqd-timestamp` (unix seconds), `x-aqd-signature` = lowercase hex `HMAC-SHA256(secret, canonical)`.
- `canonical` = `${METHOD}\n${pathname}\n${timestamp}\n${keyId}\n${sha256hex(rawBody)}`.
- Verifier: constant-time compare, key id must match, `|now − timestamp| ≤ 300`, body ≤ 1 MiB. Verify before JSON parsing.
- `POST /api/platform/ingress/email` body (JSON): `{ v: 1, envelope: { from, to }, receivedAt, rawSize, rawSha256, raw: base64 | null, truncated: boolean, head?: base64 | null, cfAuthenticationResults: string | null }`. The Worker reads at most 512 KiB of raw MIME. Over the cap it sends `raw: null, truncated: true` and the app records a review reason. `rawSize` and `rawSha256` always describe the whole message (the Worker drains and hashes the rest of the stream), and `cfAuthenticationResults` is the first `Authentication-Results` field read in order from the raw headers, since `Headers.get` joins repeated fields; it is `null` when there is none.
- `head` is optional and allowed only with `truncated: true`: the base64 of the message's header section (everything before the first blank line, at most 64 KiB), which the Worker sends only when it has read the whole section. It is what lets the app route an oversize message to a feed enrolled by its From identity: the SMTP envelope sender often differs from From (bounce domains, mailing services), and a truncated delivery without `head` has no From header, so only an identity from the envelope sender can match it. Without `head` an oversize message from a feed enrolled as `sender:<From address>` is recorded `unassigned` (`no_binding`, no text) and no decision is made, so the Worker must send `head` for every oversize message. The app cuts `head` at the first blank line and ignores a block with none (the headers may have been cut), and cannot check it against `rawSha256`, so it is trusted like the rest of the signed request. A truncated message with its `head` is admitted with review reason `truncated`, its From, Message-ID, and Subject kept, no text, and the decision path reviews it.
- App responses: `200 { status: 'admitted' | 'duplicate' | 'duplicate_conflict' | 'unassigned' | 'contested' | 'rejected', eventId }` only after the transaction commits. `401` bad signature. `400` malformed body, including a raw message that does not match its `rawSha256`. `413` body over 1 MiB. `503` platform not configured, credentials missing, a database error (transient), or a message no enrolled feed claims while a DKIM, SPF or DMARC check from the trusted issuer ended in `temperror` (nothing is stored, the Worker temp-fails, and the sender's redelivery is attributed once the check can complete). The Worker throws on any non-2xx, 400 and 401 included, so Cloudflare returns a temporary SMTP failure and the sender retries: a 400 or 401 can only mean the Worker and the app disagree (secret, key id, clock, or version), never that the sender did something wrong, so it must not bounce real mail while the operator fixes the configuration. The Worker calls `message.setReject()` only for a message over its own drain limit.
- Delivery key: `sha256(source_identity + '\n' + normalized Message-ID)`, or a content fingerprint (from, to, subject, date, first 4 KiB of text) when Message-ID is missing. A repeat key with the same `content_hash` → `duplicate`. Same key with different content → `duplicate_conflict` and review. Because `inbound_events.delivery_key` is unique, the conflicting copy is stored under `sha256(delivery key + '\n' + content_hash)`, so a retry of that copy dedups the same way.
- Worker `/send` (outbound): `POST /send`, same signing scheme with the send credential, body `{ v: 1, effectKey, from, to, subject, text }`. The Worker builds a `text/plain; charset=utf-8` MIME message with header `X-AQD-Effect: <effectKey>` and sends through `env.SEND_EMAIL`. Response `200 { accepted: true, messageId }` or `4xx/5xx { accepted: false, error }`.

### Source identity (`lib/platform/mail/source.ts`)

Candidate identities, in priority order:

1. `list:<list-id>` when exactly one `List-Id` header is present and a DKIM pass exists for a configured trusted relay domain: a list server or relay whose signature is known to cover `List-Id` (none by default, so by default no list identity is offered; the domains come from `AQD_TRUSTED_LIST_RELAY_DOMAINS`, which the ingress route passes to admission). A DKIM pass for the list's own domain is not enough, because the verified results do not say which headers a signature covers, and a signed message can be replayed with a `List-Id` the replayer chose.
2. `sender:<lowercased From address>` when the message has exactly one From header naming one mailbox, a DKIM pass is aligned with the From domain, and DMARC passed for that same From domain (the verdict's `header.from` is the From domain). The DMARC verdict ties the DKIM pass to the From header that was read; a message with a second From header, or a replayed one, gets no sender identity from it. When the From domain publishes no DMARC policy, Cloudflare reports `dmarc=none header.from=<domain>` (confirmed in the provider spike for a Google Workspace domain); then a DKIM pass by exactly the From domain (strict alignment) is accepted instead, since every DKIM signature covers From and the parser refuses a second From header. A failing or errored DMARC verdict always wins.
3. `sender:<lowercased envelope sender>` when SPF passes for the envelope sender's domain.

Only verdicts from a trusted `Authentication-Results` issuer count (default `mx.cloudflare.net`, the authserv-id Cloudflare Email Routing writes, confirmed in the provider spike). An untrusted or missing issuer yields no candidates, and the shared address is never a candidate.

Admission resolves exactly one enabled binding at the shared address among the candidates. None → `unassigned` (kept out of owner activity and model input, with its mail dropped unless it is a captured enrollment test message, below). More than one → `contested`. Failing authentication never produces a binding match. A matched binding whose skill has no activation yet cannot pin a version or generation, so its mail is recorded as `unassigned` with review reason `no_activation` and no text. A message addressed to anything but the shared agent address is recorded as `rejected` (metadata only, answered 200). A `duplicate_conflict` copy is pinned like an admitted event and keeps its mail so the owner can see it, with review reason `message_id_reused`; it never gets a `mail.decide` job.

**Enrolling a feed.** The owner never names a feed. Each skill has an enrollment code, `aqd-enroll-` plus 24 hex characters derived from the agent and skill ids (`enrollmentCode`), which the dashboard shows. The owner sends a message carrying the code in its body text (not its subject) through the feed to enroll, and `POST /api/agent/skills/[id]/bindings` takes that message's event id. The platform enrolls the identity ingress recorded for it, at the address it was delivered to, and writes the proof itself. The message must be an unassigned event that carries this skill's code; a missing, foreign, or unmarked message all get one answer. Ingress keeps the mail of an unassigned message only when it carries the code of an email skill that exists (the database derives each skill's code the way `enrollmentCode` does and compares), so mail that merely has the shape of a code, from anyone who can reach the shared address, keeps metadata only. A test message that failed authentication is kept too, with no identity: it cannot be enrolled, but the dashboard can tell its owner why. Owning a feed therefore means being able to get a message through it: that proves a `sender:` identity to the person who can sign as that sender, and a `list:` identity (offered only for a trusted relay) to anyone who can post to the list, which is as much as the platform can establish without the list's administrator.

## Flue stage contract (`lib/platform/stages.ts`)

- One Flue instance per stage attempt. `instance_id = ${stage}-${attemptId}`. Freeze the attempt row (input digest, agent revision, model config) before dispatch.
- `init(agent, { id: instance_id, uid: null })`, then `handle.dispatch({ message: { kind: 'signal', type: 'aqd.stage', body: <bounded JSON>, attributes: { jobId, attemptId } }, initialData: <frozen opaque ids>, idempotencyKey: attempt.idempotency_key })`. Save the receipt.
- Recovery: if a receipt exists, `init(agent, { id })` then `read(receipt.submissionId)`. If no receipt is saved and dispatch throws `AgentInstanceExistsError`, redispatch the exact frozen request with the same key on a handle without `uid` (Flue dedups on the key).
- Read with a stage budget (classify 25 s, research batch 4 min, synthesis 6 min). A read timeout cancels only the wait. Deliberate cancellation calls `abort()`.
- Each agent writes its single result through one named `useDataWriter` part from a terminating tool. Accept exactly the last write, validate with Valibot, then validate ids (rule, category, evidence, recipient) against the frozen packet. Commit with compare-and-set on `stage_attempts.status = 'dispatched'` and the job's current attempt. Superseded attempts never commit.
- Acceptance checks beyond ids, in code (`lib/platform/stages.ts`): a pattern or exception cites at least one item (a gap may cite none); a forward or skip rule cites at least one indexed item (a review rule may cite none, so safety rules need no history); every question's `defaultOutcome` is `review`; the interpreted brief permits `review` and forbids `reply`. At commit the platform replaces the numbers it can count: manual `coverage` comes from the input, and `support` of every finding and rule is the number of evidence ids it cites. The committed value is parsed again against the stage schema before the compare-and-set, so a settled result always replays. A failed attempt stores a fixed-form reason (Flue error type and submission id, or the schema paths that failed), never the provider's message or a rejected value, because both can quote mail.
- Tools resolve owner, job, source, consent, and version in code on every call. Evidence tools return bounded, redacted packets. No sandbox, no browser, no mail actions, no general-purpose delegate in platform agents.
- A call with an input whose attempt already settled returns that result without another model call. `cancelAttempt(attemptId, agentId)` marks an open attempt `superseded` and aborts its instance; the next call with the same input starts a new attempt.
- Flue's Node coordinator leases a running submission for 30 s, so a replacement process can take over a crashed worker's submission only after that. A stage whose agent timeout is not longer than the lease would therefore settle as failed (timeout) in the replacement; the runner would report `model_error`, mark the attempt failed, and the next call would start a new attempt. That is why ClassifyMail's agent timeout is 90 s (`durability.timeoutMs`) although the stage reader still waits only 25 s: a crashed worker's classify submission is taken over by the replacement after the lease and settled from the same submission, like research and synthesis (5 and 7 minutes). `test/platform-stages-recovery-classify.test.ts` is the canary: it kills a worker mid-classify and expects the replacement to recover the same submission with one attempt row. A classify read that runs out its 25 s only stops the wait: the attempt keeps running, and the decision for that message falls back to review (`classification_unavailable`).

### Evidence reviewer subagent

Template id `evidence-reviewer`, version 1. Defined once with `defineSubagent` in `agents/platform/evidence-reviewer.ts`. Allowed stages: `research`, `synthesis`. It receives a bounded brief (rules and the evidence ids/excerpts they cite) and returns contradictions, missing example types, and weak rules as text. The research or synthesis stage mounts it with `useSubagent` only when the frozen `initialData.attachments` snapshot includes an enabled attachment for that stage, and the stage tools recheck the attachment is still enabled at call time and at commit. Its findings go into `reviewerNotes` only after the parent stage validates them. Disabling or removing the attachment bumps the agent revision, so in-flight attempts frozen with the old revision cannot commit reviewer notes.

## Jobs

| Kind | `ref_id` | Handler |
| --- | --- | --- |
| `research.interpret` | research run | InterpretGoal → `awaiting_scope`. |
| `research.acquire` | research run | Gmail pagination via adapter with bounds, or confirm import; split cohorts by thread and time. |
| `research.evidence` | research run + batch | ResearchEvidence for one frozen batch (≤ 25 items). Payload `{runId, batchIndex, evidenceIds}`. Concurrency cap 3 per run: acquisition queues the first three batches and each finished batch queues the one three places on. |
| `research.synthesize` | research run + revision | SynthesizeManual, store the proposal (the run stays `synthesizing`), then policy replay on holdout; the run becomes `needs_answers` or `ready_for_review`, and the skill with it, in the write that stores the replay. A replay that cannot be completed by the last attempt fails the run instead of publishing the manual. A retry replays the stored proposal; it does not call the stage again. |
| `mail.decide` | inbound event | Decision path above. |
| `outbox.send` | outbox effect | Authorize, send once, record attempt. |
| `replay.fresh` | skill version | Fresh simulation on holdout, read-only. |

Leases are 60 s with heartbeat. A lease is identified by the job id, the lease owner, and the attempt number (`attempts` counts leases), and `heartbeat`, `completeJob`, and `failJob` take the job exactly as `leaseJobs` returned it, so a handler left over from an expired lease cannot extend or settle a later lease of the same job, even one held by the same worker. Expired leases return to the queue with backoff for replay-safe work. `outbox.send` is never retried automatically after an attempt reached `started` without a proven rejection; it becomes `unknown` and needs an operator.

### Worker (`lib/platform/worker.ts`, `scripts/platform-worker.ts`)

`createPlatformWorker({ pool, stages, transport, gmailFor, owner, pollMs, concurrency, leaseMs, logger })` returns `start()`, `stop()`, `tickOnce()`, and `health()`.

- **Leasing.** Each lease uses the owner `<owner>:<pid>:<random>`, so two workers never share one. Kinds are leased in the order `outbox.send`, `mail.decide`, `research.interpret`, `research.acquire`, `research.evidence`, `research.synthesize`, `replay.fresh`, up to `concurrency` handlers at once (default 4). `research.interpret` and `research.synthesize` are capped at 2 and `replay.fresh` at 1; `research.evidence` runs at most three batches of one run at a time (the same `EVIDENCE_CONCURRENCY` research.ts queues by). Research and replay (minutes of model time, for people who are still onboarding) together never take the slots reserved for sends and decisions: `reservedSlots`, by default half of `concurrency` and at most 2 (2 of the default 4), so a live agent's forward or review is never queued behind other people's research. Running handlers are tracked one by one, not by job id, so a lapsed lease that is leased to the same worker again while its first handler still runs counts both toward the caps and toward `stop()`. The loop sleeps `pollMs` (default 1 s) and wakes when a handler finishes, since it probably queued the next job.
- **Dispatch.** `research.*` go to the handlers of `createResearchHandlers`, `mail.decide` to `handleMailDecide` (with the shared address from `AQD_AGENT_EMAIL_ADDRESS`, read when the job is leased; while it is unset or not an address, no decision is leased, so the jobs wait with every attempt left, the oldest-due age in `health()` grows, and `mail.decide_waiting` is logged once; `mail.decide_resumed` follows when it is back. The worker process itself refuses to start without the address), `outbox.send` to `handleOutboxSend` (45 s send deadline), `replay.fresh` to `freshSimulation` of that version. A payload that is not valid for its kind fails the job at once.
- **Settling.** A heartbeat every third of the lease runs while a handler runs. If it finds the lease gone, the handler's result is ignored: the job is neither completed nor failed. `done` completes the job. `retry` and a thrown error fail it as retryable with a backoff of 5 s doubling to 5 min. Validation errors (`ValiError`, `StageInputError`, `ReplayError`, a bad payload) fail it for good. A `research.*` job that fails for good (such an error, or its last attempt used up) fails its run too, with `failRunOfFailedJob`: the run becomes `failed` with a readable error naming the step ("Researching batch 2 could not be completed, so research stopped. Start the research again."), its other jobs are cancelled, and the owner can start again. The run is only touched while it is in the status that kind of job works on (and, for a synthesis, at that revision). Only the error's class and SQLSTATE are stored and logged, never its message, because a database error can quote the row, which can be mail.
- **Sweeps** (each tick). `reconcileStalledEffects(lease + send deadline)` makes stalled sends `unknown`. A research run still `acquiring` through a revoked Gmail connection whose acquire job is gone is failed with `settleRevokedRuns`. `failStalledRuns` fails a run that is working (`queued`, `interpreting`, `acquiring`, `researching`, `synthesizing`) when it has no queued or leased research job and a research job of its current step failed for good: what is left when a job's lease ran out on its last attempt (the queue fails it without telling the worker), for example a worker killed during a long synthesis, or when the worker could not record the failure of the run. At most once an hour, and again after 5 minutes if it failed, `purgeExpiredEvidence` runs. A failing sweep is logged and never stops the jobs.
- **Stopping.** `stop()` stops leasing, waits for running handlers up to the stop deadline, by default `max(30 s, send deadline + 15 s)` = 60 s, so that a send the provider is still answering (up to the 45 s send deadline) is not cut off mid-request and left `authorized` for an operator (afterwards it stops their heartbeats and ignores their results, so their leases expire and another worker takes the jobs over; a research stage that runs longer than the deadline is re-leased and resumed by the next worker, its attempt count permitting). It then clears the attachment checker and stops the platform Flue runtime. `start()` registers `setAttachmentChecker(attachmentCheckerFor(pool))`. Run the process with a termination grace period above the stop deadline (more than 60 s), or the supervisor's kill cuts short the wait that protects an in-flight send.
- **Health.** `health()` reports the queue length, the age of the oldest due job, effects in `unknown`, jobs failed in the last 24 hours, and handlers in flight; the process script prints it as one line a minute.

`npm run platform:worker` runs migrations (idempotent), boots Flue, and starts the worker with the real stage runner, `createTransport()`, and Composio Connect for Gmail. SIGINT and SIGTERM stop it gracefully, and a second signal exits at once.

### Retention (`lib/platform/retention.ts`)

`purgeExpiredEvidence(db, now)` deletes evidence items past `expires_at` and the replay items that point at them, and clears the text and attachment file names of stored inbound mail older than 7 days (the sender, subject, headers, authentication verdicts, and sizes stay, so decisions and activity still read). A message with a queued or leased `mail.decide` job keeps its text. It runs for every agent at once, in one transaction, and writes no audit event. It returns `{ evidenceRefs, replayItems, mailsCleared }`.

### Outbound mail (`lib/platform/outbox.ts`, `lib/platform/transport/`)

`outbox_effects.payload` is `{ from, to, subject, text }` (the wire fields `v` and `effectKey` may also be present and must then match), and `payload_hash = digestOf(payload)`. `handleOutboxSend(pool, job, { transport })` runs in two short transactions around the transport call:

1. **Tx A.** Lock the effect (scoped to the job's agent). Anything but `pending` is left alone, except `authorized` with a `started` attempt: that is a crash (or a second concurrent run) after the send began, so the attempt and the effect become `unknown` and nothing is sent. For a `pending` effect, a shared lock on the stop control and a `FOR UPDATE` lock on the activation row serialize against `setOutboundDisabled` and `setActivation`; then it checks the global stop, then the activation (generation, version, `live`, recipient allowed), then the payload hash and shape, then reserves one unit of `send_counters` with a single conditional upsert. A failed policy check ends the effect `suppressed`; a wrong record (hash, shape, recipient) ends it `failed`. Otherwise the effect becomes `authorized` and an attempt is inserted as `started`. Every outcome is audited with a reason code and never with mail content.
2. **Send** through `MailTransport.send(message, signal)` under a deadline (default 45 s). A throw, a hang, or a malformed answer is `unknown`.
3. **Tx B.** `accepted` → attempt `accepted` with the provider message id, effect `sent`. A `rejected` outcome means the transport proved nothing was accepted, so the reserved cap unit is released either way (a misconfigured credential must not burn the skill's daily cap on mail that was never sent). `rejected` and permanent → `failed`. `rejected` and not permanent → the effect returns to `pending` and the job is re-queued with backoff (`failed` instead when the job has no attempts left or its lease was lost). The one rejection that keeps its cap unit is one with `acceptedByProvider: true`: the provider took the request and then reported the recipient as bounced or suppressed, so the mail did pass through it. That outcome is always permanent, and a retryable rejection that claims `acceptedByProvider` is treated as `unknown`. `unknown` → attempt and effect `unknown`. If a second run already marked the effect `unknown`, the first run's definite answer replaces that guess.

`reconcileStalledEffects(db, olderThanMs, { limit? })` is the sweep for a started attempt whose job will never run again (the crash came on the job's last allowed lease, or the job was cancelled or failed afterwards, so no lease ever reaches the check in step 1). Under `FOR UPDATE SKIP LOCKED` on each effect it marks every `authorized` effect whose `started` attempt is older than `olderThanMs` as `unknown` (attempt `unknown`, audit `outbox.unknown` with reason `stalled_after_start`) and sends nothing. The worker loop (`lib/platform/worker.ts`) must call it every tick with at least the lease length plus the send deadline (`DEFAULT_SEND_DEADLINE_MS`, 45 s). If a send is still running when it is marked, its definite answer later replaces the guess, as in step 3.

`resolveUnknownEffect(db, agentId, effectId, 'sent' | 'not_sent', actor)` settles an `unknown` effect after an operator checked: `sent` records it, `not_sent` leaves it `failed` and releases the cap unit. A manual resend is a separate action.

Transports return `accepted`, `rejected` (with `permanent`, and `acceptedByProvider` for a bounce reported after acceptance), or `unknown`, and return `rejected` only when they can prove nothing was accepted (or, with `acceptedByProvider`, that the provider reported a final bounce). `cloudflare-worker` signs `POST` with the send credential: `200 {accepted: true}` is accepted, a 4xx with `{accepted: false}` is a permanent rejection, and a timeout, network error, 5xx, or anything else is unknown. `cloudflare-rest` calls `POST /accounts/{id}/email/sending/send` with the effect key as `X-AQD-Effect`: 200 is accepted (a hard bounce or suppressed recipient is a permanent rejection with `acceptedByProvider`, which keeps its cap unit), 400/401/403/404 are permanent rejections that release theirs, 409 and 429 are non-permanent rejections, and everything else is unknown. `fake` records sends and plays scripted outcomes.

## Owner APIs

All under `app/api/agent/`, all go through `withOwner` in `lib/platform/api.ts`, which uses `requireUser` from `lib/api-auth.ts` (401 signed out; 403 for a mutation that does not come from the app), answers 503 when the platform database is not configured (body `{ error, code: 'platform_not_configured', platform }`, so the dashboard can show why), and resolves the caller's personal agent from the session (provisioning it on first use). IDs from the client are only looked up inside that agent. Not found and not owned look identical (404, same body), whether the id is in the path or in the body. Errors are `{ error, code }`: 404 for a missing resource or enrollment proof, 409 for a state conflict (stale approval, wrong run status, feed already enrolled), 400 for invalid input, 413 over a size limit, 502 when Composio fails, 503 when the platform or Gmail is not configured or the database is unreachable. Response shapes are the types in `lib/platform/views.ts` (the header of that file maps each route to its type).

| Route | Methods |
| --- | --- |
| `/api/agent` | `GET` profile (provisions on first use, mirrors the owner's taught browser procedures into the catalog), catalog counts, platform status `{ configured, sharedAddress, outboundDisabled, gmailAvailable, narrationAvailable, isOperator }` |
| `/api/agent/skills` | `GET` list (browser skills with their link into the existing flow, and email skills with their stage), `POST` create email skill `{title, goal, narration?}` and start research in the same transaction |
| `/api/agent/skills/[id]` | `GET` detail (skill, newest research run with brief, questions, proposal, replay metrics, coverage and the approval digest, versions, activation, bindings and enrollment code, open imports, recent decisions), `PATCH` title/goal |
| `/api/agent/skills/[id]/narration` | `POST` multipart audio (field `audio`, at most 25 MB) → transcript via existing `lib/transcribe.ts`; nothing is stored. The id `new` transcribes without a skill, for the create form |
| `/api/agent/skills/[id]/research` | `POST` `{action: 'start'}` (a new run), `{action: 'confirm_scope', runId, scope: {source: {kind:'import'} \| {kind:'gmail', connectionId, query, after, before, maxMessages}}}`, or `{action: 'cancel', runId}` |
| `/api/agent/skills/[id]/imports` | `POST` multipart: `.eml` files (at most 200, 10 MiB in all) or one CSV; unusable files come back in `excluded` with a reason. `GET .../imports/template` is the CSV template |
| `/api/agent/skills/[id]/answers` | `POST` `{answers: {questionId: choiceId \| text}, recipients: [{id, address, label}], runId?}`; applies to the newest run unless `runId` names one |
| `/api/agent/skills/[id]/approve` | `POST` `{runId, revision, digest}` → immutable version. The digest is the one the research view showed; the server recomputes it and answers 409 if anything moved |
| `/api/agent/skills/[id]/activation` | `POST` `{mode, versionId, allowedRecipients?, dailyCap?}` → activation with its generation |
| `/api/agent/skills/[id]/bindings` | `GET` (shared address, the skill's enrollment code, the steps, captured test messages that carry the code, enrolled feeds), `POST` enroll the feed of a captured test message `{eventId}` (never a raw identity), `DELETE` `{bindingId}` (or `?bindingId=`; pauses the activation) |
| `/api/agent/subagents` | `GET` templates + attachments (capabilities, stages, skills served), `POST` attach `{templateId, displayName, allowedStages, skillIds}` |
| `/api/agent/subagents/[id]` | `PATCH` rename/stages/skills/enable/disable, `DELETE` remove |
| `/api/agent/connections` | `GET`, `POST` start Composio Connect link for Gmail (503 without a Composio key: import instead) |
| `/api/agent/connections/[id]` | `GET` status refresh through `GMAIL_GET_PROFILE`, activating a pending connection with the mailbox Composio reports, `DELETE` revoke (settles the runs that were reading through it) |
| `/api/agent/activity` | `GET ?skill=&status=&kind=&mode=&before=&limit=` decisions, effects, research events (`kind` is `decision` or `research`: `failed` and `cancelled` are statuses of both) |
| `/api/agent/effects/[id]` | `POST` resolve unknown effect `{resolution: 'sent'|'not_sent'}` |
| `/api/agent/controls/outbound` | `POST` `{disabled: boolean}` global outbound stop; only for operators in `AQD_PLATFORM_OPERATOR_PHONES` (403 for anyone else) |
| `/api/platform/ingress/email` | `POST` public, signed (above) |

## Dashboard

The signed-in home becomes the personal agent with tabs **Skills**, **Subagents**, **Connections**, **Activity**. Skills lists existing browser skills (opening the current browser flow unchanged) and email skills. New email skill flow: name and goal, typed or narrated description, choose examples (import or Gmail), research progress with coverage, one batch of questions, manual review with rule table and evidence links and replay agreement, approve, enroll feed, shadow, live, pause. Activity shows source, version, mode, matched rule, reason, effect status, timestamps, with filters. Follow the existing CSS-module style and tokens in `app/components/tokens.ts`.

## WhatsApp

Resolve the verified sender to the user, then to their personal agent (provision if needed). The catalog given to the selector includes email skills as status-only entries. Selecting one returns its activation mode, last decisions summary, and the dashboard link. Browser skills keep the current flow. Email skills cannot be configured or approved over WhatsApp.

## Testing

- `npm test` runs `tsx --test lib/*.test.ts test/*.test.ts`. New tests live in `test/platform-*.test.ts`.
- PostgreSQL tests skip when `AQD_TEST_PLATFORM_DB_URL` is unset and otherwise create a random schema, run migrations into it, and drop it at the end.
- Flue tests use `fauxProvider` from `@earendil-works/pi-ai` with `setProvider`, `FLUE_DB=:memory:` or a temp file, and model ids like `faux/test`. One fresh instance per test case.
- Crash and recovery tests run the worker in a child process.
- Never put real mail, real addresses other than test fixtures, or secrets in fixtures.
- `test/fixtures/platform-inbox/` is the synthetic inbox of two personal agents (see its README): about thirty historical messages for an invoice-triage task as a CSV plus a few `.eml` files, and new-mail `.eml` fixtures for shadow and live runs. `scripted.ts` and `scripted-model.ts` are a deterministic stand-in for the model (pure functions, and the same answers served through the faux provider), used wherever a flow needs plausible stage outputs.
- `npm run platform:e2e` (and `test/platform-e2e.test.ts`) runs the whole loop in process against PostgreSQL in about a second: two agents, the real worker loop, the real stage runner on the faux provider, the real signed ingress route, the real outbox over `FakeTransport`. The script uses its own scratch schema and drops it; `--real-model` lets `PLATFORM_MODEL` answer the stages (assertions on a model's wording are skipped), `--keep` keeps the schema.
- `npm run platform:eval -- --corpus a|b` researches a fixture corpus with the scripted stages and prints agreement, forward precision, review rate, and per-rule counts for the held-out mail; `-- --version <id>` evaluates a stored version (`--scripted` or `--policy-only` avoid the model).
- `npm run platform:mail-sim -- --fixture <name>` (or `--file x.eml`) signs and POSTs a message to a running app's ingress route with a Cloudflare-style `Authentication-Results` header, as the local stand-in for the Email Worker: `--from`, `--to`, `--auth pass|fail`, `--enroll-code`, `--list-id` and `--dkim-domain` (mail a mailing group re-sent), `--fresh-id`. `--list` names the fixtures.

## Conventions for contributors

- Read `AGENTS.md`. Next.js 16.4.6 differs from older versions: read the relevant guide in `node_modules/next/dist/docs/` before writing a route handler or page.
- TypeScript strict, ESM, `.ts` imports without extensions as the repo does today. Valibot for runtime validation. No new dependency without a reason in the PR description.
- Keep secrets out of logs, prompts, job payloads, and audit details.
- `npm run typecheck`, `npm test`, and `npm run build` must pass before a PR merges.
