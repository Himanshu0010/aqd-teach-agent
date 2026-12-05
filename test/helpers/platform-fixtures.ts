// Fixtures for the owner-scoped repository tests and the mail ingress and decision tests. They build state through the
// real repository functions wherever one exists, so the tests exercise the same paths production does.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import * as v from "valibot";
import {
  enrollBinding,
  enrollmentCode,
  setActivation,
  type Activation,
  type TriggerBinding,
} from "../../lib/platform/activations";
import { ensurePersonalAgent, getAgent, type PersonalAgent } from "../../lib/platform/agents";
import { ManualProposal, type ActivationMode, type IngressBody, type NormalizedMail, type Recipient } from "../../lib/platform/contracts";
import type { Queryable } from "../../lib/platform/db";
import { sha256Hex } from "../../lib/platform/digest";
import type { Job } from "../../lib/platform/jobs";
import { admitInbound, INGRESS_PATH, type AdmissionStatus, type AdmitOptions, type IngressRequest } from "../../lib/platform/mail/ingress";
import { signRequest } from "../../lib/platform/mail/signing";
import { EVALUATOR_VERSION } from "../../lib/platform/policy";
import { approveVersion, createEmailSkill, getSkill, proposalDigest, transitionAuthoring, type Skill, type SkillVersion } from "../../lib/platform/skills";
import { buildMessage, cloudflareAuthResults, GROUP_ADDRESS, normalizedMail, SHARED_ADDRESS, type AuthResultsInput } from "../fixtures/mail";

// Approvals in these fixtures record the real evaluator version, as the dashboard will.
export { EVALUATOR_VERSION };

export const FINANCE: Recipient = { id: "finance", address: "finance@example.com", label: "Finance", source: "owner" };
export const AUDIT: Recipient = { id: "audit", address: "audit@example.com", label: "Audit", source: "historical" };

/** A valid, fully answered manual that forwards invoices to FINANCE. */
export function manualFixture(recipients: readonly Recipient[] = [FINANCE]): ManualProposal {
  return v.parse(ManualProposal, {
    brief: {
      objective: "Route vendor invoices to Finance",
      permittedActions: ["forward", "review", "skip"],
      forbiddenActions: ["reply"],
      sources: ["Invoice group inbox"],
      sensitiveTopics: ["bank details"],
      recipientCandidates: ["Finance"],
      unknowns: [],
      assumptions: [],
    },
    coverage: { acquired: 120, eligible: 100, labelled: 80, unmatched: 10, excluded: 20 },
    categories: [{ id: "invoice", description: "A vendor invoice", examples: ["ev-1"] }],
    rules: [
      {
        id: "bank-change", priority: 100, all: [{ type: "body_contains", terms: ["bank details", "new account"] }], action: "review",
        rationale: "Payment detail changes are verified by the owner.", evidenceIds: ["ev-1"], counterexampleIds: [], support: 4,
      },
      {
        id: "invoice-to-finance", priority: 80,
        all: [{ type: "category", id: "invoice" }, { type: "from_domain", domains: ["vendor.example.com"] }],
        action: "forward", recipientId: recipients[0]?.id ?? FINANCE.id,
        rationale: "Ordinary invoices go to Finance.", evidenceIds: ["ev-1", "ev-2"], counterexampleIds: [], support: 30,
      },
      {
        id: "auto-reports", priority: 60, all: [{ type: "auto_generated" }], action: "skip",
        rationale: "Delivery reports need no action.", evidenceIds: ["ev-3"], counterexampleIds: [], support: 12,
      },
    ],
    recipients,
    gaps: [],
    questions: [],
    manualMarkdown: "Forward ordinary vendor invoices to Finance. Anything about changed bank details goes to review.",
  });
}

export const newAgent = (pool: pg.Pool, label = "owner"): Promise<PersonalAgent> => ensurePersonalAgent(pool, `${label}-${randomUUID()}`);

export type ReviewedRun = { skill: Skill; runId: string; manual: ManualProposal; recipients: Recipient[]; revision: number };

/** An email skill in `ready_for_review` with a research run holding a reviewed proposal. */
export async function seedReviewedRun(
  pool: pg.Pool,
  agent: PersonalAgent,
  options: { skill?: Skill; recipients?: readonly Recipient[]; title?: string; revision?: number; manual?: ManualProposal } = {},
): Promise<ReviewedRun> {
  // A given manual brings its own recipients unless the caller names them.
  const recipients = [...(options.recipients ?? options.manual?.recipients ?? [FINANCE])];
  const manual = options.manual ?? manualFixture(recipients);
  const revision = options.revision ?? 1;
  // An existing skill is re-read: the object the caller holds may predate its latest transitions.
  let skill = options.skill
    ? (await getSkill(pool, agent.id, options.skill.id))!
    : await createEmailSkill(pool, agent.id, { title: options.title ?? "Invoice triage", goal: "Route invoices to Finance." }, `owner:${agent.ownerId}`);
  if (skill.authoringState === "draft" || skill.authoringState === "approved") skill = await transitionAuthoring(pool, agent.id, skill.id, "researching");
  skill = await transitionAuthoring(pool, agent.id, skill.id, "ready_for_review");
  const { rows } = await pool.query<{ id: string }>(
    `insert into research_runs (agent_id, skill_id, revision, status, proposal, recipients)
     values ($1, $2, $3, 'ready_for_review', $4::jsonb, $5::jsonb) returning id`,
    [agent.id, skill.id, revision, JSON.stringify(manual), JSON.stringify(recipients)],
  );
  return { skill, runId: rows[0]!.id, manual, recipients, revision };
}

/** The digest an owner would have been shown for this run at the agent's current revision. */
export async function digestFor(pool: pg.Pool, agent: PersonalAgent, run: ReviewedRun): Promise<string> {
  const current = await getAgent(pool, agent.id);
  return proposalDigest({ manual: run.manual, recipients: run.recipients, evaluatorVersion: EVALUATOR_VERSION, capabilityRevision: current!.revision });
}

export async function approveRun(pool: pg.Pool, agent: PersonalAgent, run: ReviewedRun): Promise<SkillVersion> {
  return approveVersion(pool, {
    agentId: agent.id,
    skillId: run.skill.id,
    runId: run.runId,
    revision: run.revision,
    expectedDigest: await digestFor(pool, agent, run),
    approvedBy: `owner:${agent.ownerId}`,
    evaluatorVersion: EVALUATOR_VERSION,
  });
}

/** An agent with one email skill and its first approved version. */
export async function seedApproved(
  pool: pg.Pool,
  options: { agent?: PersonalAgent; recipients?: readonly Recipient[]; title?: string; manual?: ManualProposal } = {},
) {
  const agent = options.agent ?? (await newAgent(pool));
  const run = await seedReviewedRun(pool, agent, options);
  const version = await approveRun(pool, agent, run);
  return { agent, skill: run.skill, run, version };
}

export type CapturedTestMessage = {
  /** What ingress authenticated the message as; null when no check passed. Default `list:invoices.example.com`. */
  sourceIdentity?: string | null;
  /** The address it was delivered to. Default `agent@agents.example.com`. */
  sharedAddress?: string;
  /** The enrollment code it carries. Default the code of `seed`'s skill; null for a message without one. */
  code?: string | null;
  /** Where the code sits. Default the text: the enrollment proof is read from the body only. */
  codeIn?: "subject" | "text";
  /** The event's status. Default `unassigned`. */
  status?: "unassigned" | "contested" | "rejected";
  /** The parsed message; the code is appended to its subject or text. Default a generic message. */
  message?: NormalizedMail;
  /** Store no mail, as for an unassigned message that carried no code. */
  mail?: null;
};

/**
 * An inbound event as ingress records a test message sent through a feed nobody has enrolled: unassigned, with the mail
 * (carrying the skill's enrollment code) and the identity the message authenticated as. Returns the event id.
 */
export async function captureTestMessage(
  pool: pg.Pool,
  seed: { agent: Pick<PersonalAgent, "id">; skill: Pick<Skill, "id"> },
  options: CapturedTestMessage = {},
): Promise<string> {
  const code = options.code === undefined ? enrollmentCode(seed.agent.id, seed.skill.id) : options.code;
  const marker = code === null ? "" : ` ${code}`;
  const message = options.message ?? normalizedMail();
  const mail =
    options.mail === null ? null : options.codeIn === "subject" ? { ...message, subject: `${message.subject}${marker}` } : { ...message, text: `${message.text}\n${marker}` };
  const { rows } = await pool.query<{ id: string }>(
    `insert into inbound_events (delivery_key, shared_address, source_identity, status, content_hash, mail)
     values ($1, $2, $3, $4, $5, $6::jsonb) returning id`,
    [
      randomUUID(),
      options.sharedAddress ?? "agent@agents.example.com",
      options.sourceIdentity === undefined ? "list:invoices.example.com" : options.sourceIdentity,
      options.status ?? "unassigned",
      "0".repeat(64),
      mail === null ? null : JSON.stringify(mail),
    ],
  );
  return rows[0]!.id;
}

// ---------------------------------------------------------------------------------------------------------------
// Mail ingress and decision fixtures
//
// Everything below goes through the real paths: a feed is enrolled by posting a signed test message that carries the
// skill's enrollment code and then calling enrollBinding with the event that ingress recorded, and mail arrives as a
// signed request that admitInbound verifies. Names and addresses are made up (example.com and friends).

/** Credentials the tests sign with. The secret is random per process and never leaves it. */
export const INGRESS_CREDENTIALS = { keyId: "test-ingress-key", secret: randomBytes(32).toString("hex") } as const;
/** The shared agent address tests deliver to. */
export const AGENT_ADDRESS = SHARED_ADDRESS;

const INGRESS_ENV = ["AQD_EMAIL_INGRESS_SECRET", "AQD_EMAIL_INGRESS_KEY_ID", "AQD_AGENT_EMAIL_ADDRESS"] as const;

/** Runs fn with the ingress credentials and the shared address in the environment, then restores whatever was there. */
export async function withIngressEnv<T>(fn: () => Promise<T>, overrides: Partial<Record<(typeof INGRESS_ENV)[number], string | undefined>> = {}): Promise<T> {
  const previous = INGRESS_ENV.map((name) => [name, process.env[name]] as const);
  const values = {
    AQD_EMAIL_INGRESS_SECRET: INGRESS_CREDENTIALS.secret,
    AQD_EMAIL_INGRESS_KEY_ID: INGRESS_CREDENTIALS.keyId,
    AQD_AGENT_EMAIL_ADDRESS: AGENT_ADDRESS,
    ...overrides,
  };
  for (const name of INGRESS_ENV) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

export type InboundMailInput = {
  /** The From address. Its domain is what DKIM and DMARC authenticate unless `auth` says otherwise. */
  from: string;
  fromName?: string;
  /** The SMTP envelope sender; default `from`. Empty for a bounce. */
  envelopeFrom?: string;
  /** The envelope recipient; default the shared agent address. */
  envelopeTo?: string;
  subject?: string;
  text?: string;
  /** The Message-ID header; default a fresh one. `null` leaves the header out. */
  messageId?: string | null;
  date?: string;
  headers?: readonly (readonly [name: string, value: string])[];
  /** Authentication-Results as Cloudflare reports it. Default: DKIM, DMARC, and SPF all pass for the sender's domain. `null` means there were none. */
  auth?: AuthResultsInput | null;
};

export type InboundMail = { raw: string; envelope: { from: string; to: string }; authResults: string | null };

const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();

/** A message as the Email Worker would hand it over, with the Authentication-Results Cloudflare would have written. */
export function inboundMail(input: InboundMailInput): InboundMail {
  const envelopeFrom = input.envelopeFrom ?? input.from;
  const auth: AuthResultsInput | null =
    input.auth === undefined
      ? {
          dkim: [{ domain: domainOf(input.from) }],
          spf: envelopeFrom === "" ? null : { domain: domainOf(envelopeFrom), mailfrom: envelopeFrom },
          dmarc: { domain: domainOf(input.from) },
        }
      : input.auth;
  const authResults = auth === null ? null : cloudflareAuthResults(auth);
  const headers: (readonly [string, string])[] = [
    ["Return-Path", envelopeFrom === "" ? "<>" : `<${envelopeFrom}>`],
    ["From", input.fromName === undefined ? input.from : `"${input.fromName}" <${input.from}>`],
    ["To", GROUP_ADDRESS],
    ["Subject", input.subject ?? "Invoice INV-2001 for March services"],
    ["Date", input.date ?? "Mon, 02 Mar 2026 09:15:00 +0000"],
    ...(input.messageId === null ? [] : [["Message-ID", input.messageId ?? `<${randomUUID()}@${domainOf(input.from)}>`] as const]),
    ["MIME-Version", "1.0"],
    ["Content-Type", "text/plain; charset=utf-8"],
    ...(input.headers ?? []),
  ];
  return {
    raw: buildMessage({ headers, body: input.text ?? "Please find invoice INV-2001 for March services. Amount due: EUR 640.00.", authResults }),
    envelope: { from: envelopeFrom, to: input.envelopeTo ?? AGENT_ADDRESS },
    authResults,
  };
}

/** The wire body the Email Worker would post for a message. Override fields to build a hostile or broken one. */
export function ingressBody(mail: InboundMail, overrides: Partial<IngressBody> = {}): IngressBody {
  const bytes = Buffer.from(mail.raw, "utf8");
  return {
    v: 1,
    envelope: mail.envelope,
    receivedAt: new Date().toISOString(),
    rawSize: bytes.byteLength,
    rawSha256: sha256Hex(bytes),
    raw: bytes.toString("base64"),
    truncated: false,
    cfAuthenticationResults: mail.authResults,
    ...overrides,
  };
}

/** The header section of a message as the Worker sends it with an oversize delivery: everything up to the first blank line, in base64. */
export function headerBlock(mail: Pick<InboundMail, "raw">): string {
  const end = mail.raw.indexOf("\r\n\r\n");
  assert.notEqual(end, -1, "the message has no blank line");
  return Buffer.from(mail.raw.slice(0, end + 4), "utf8").toString("base64");
}

export type SignOptions = { timestamp?: number; secret?: string; keyId?: string; pathname?: string; method?: string };

/** A signed request exactly as admitInbound takes it. A string body is signed and sent as is, so tests can send bytes that are not JSON. */
export async function signedIngress(body: IngressBody | string, options: SignOptions = {}): Promise<IngressRequest> {
  const rawBody = typeof body === "string" ? body : JSON.stringify(body);
  const method = options.method ?? "POST";
  const pathname = options.pathname ?? INGRESS_PATH;
  const headers = await signRequest({
    secret: options.secret ?? INGRESS_CREDENTIALS.secret,
    keyId: options.keyId ?? INGRESS_CREDENTIALS.keyId,
    method,
    pathname,
    body: rawBody,
    timestamp: options.timestamp,
  });
  return { rawBody, headers, method, pathname };
}

/** The same signed request as a fetch Request, for calling a route handler. */
export async function ingressRequest(body: IngressBody | string, options: SignOptions = {}): Promise<Request> {
  const signed = await signedIngress(body, options);
  return new Request(`http://localhost${signed.pathname}`, { method: signed.method, headers: signed.headers as Record<string, string>, body: signed.rawBody });
}

export type Admission = { status: AdmissionStatus; eventId: string };

/** Delivers a message through the real signed path and returns what ingress recorded. Fails the test if ingress refused it. */
export async function deliver(db: Queryable, mail: InboundMail, options: AdmitOptions & { body?: Partial<IngressBody> } = {}): Promise<Admission> {
  const { body, ...admit } = options;
  const outcome = await admitInbound(db, await signedIngress(ingressBody(mail, body)), admit);
  assert.ok(outcome.ok, `ingress refused the delivery: ${JSON.stringify(outcome)}`);
  return { status: outcome.status, eventId: outcome.eventId };
}

/** A manual whose rules need no classifier: a subject rule forwards invoices, bank changes and anything else go to review. */
export function deterministicManualFixture(recipients: readonly Recipient[] = [FINANCE]): ManualProposal {
  const base = manualFixture(recipients);
  return v.parse(ManualProposal, {
    ...base,
    categories: [],
    rules: [
      base.rules.find((rule) => rule.id === "bank-change"),
      {
        id: "invoice-subject-to-finance", priority: 80,
        all: [{ type: "subject_contains", terms: ["invoice"] }, { type: "from_domain", domains: ["vendor.example.com"] }],
        action: "forward", recipientId: recipients[0]?.id ?? FINANCE.id,
        rationale: "Mail with invoice in the subject goes to Finance.", evidenceIds: ["ev-1", "ev-2"], counterexampleIds: [], support: 30,
      },
      base.rules.find((rule) => rule.id === "auto-reports"),
    ],
  });
}

let feedCounter = 0;

export type FeedOptions = {
  /** A new agent when omitted. */
  agent?: PersonalAgent;
  /** The sender the feed is enrolled as. Default a fresh `billing@feedN.vendor.example.com`, which the fixture rules recognize. */
  sender?: string;
  /** The activation mode, or `null` for a skill nobody has activated. Default `shadow`. */
  mode?: ActivationMode | null;
  recipients?: readonly Recipient[];
  /** Where a live activation may forward. Default the addresses of the recipients. */
  allowedRecipients?: readonly string[];
  /** Default `manualFixture` (a category rule, a bank-change review rule, and an auto-reply skip rule). */
  manual?: ManualProposal;
  title?: string;
  /** How the enrollment test message is delivered (relay domains to trust, or a message that authenticates differently). */
  enroll?: AdmitOptions & { mail?: Partial<InboundMailInput> };
};

export type Feed = {
  agent: PersonalAgent;
  skill: Skill;
  version: SkillVersion;
  binding: TriggerBinding;
  activation: Activation | null;
  sender: string;
  /** A message from this feed's sender, authenticated as it. */
  mail: (overrides?: Partial<InboundMailInput>) => InboundMail;
};

/**
 * Enrolls the feed of `sender` for a skill the way the dashboard does: a test message with the skill's code, then
 * enrollBinding. `mail` changes the test message (for example its authentication, to enroll a feed that only passes SPF).
 */
export async function enrollFeed(
  db: Queryable,
  seed: { agent: PersonalAgent; skill: Skill },
  sender: string,
  options: AdmitOptions & { mail?: Partial<InboundMailInput> } = {},
): Promise<TriggerBinding> {
  const { mail, ...admit } = options;
  const code = enrollmentCode(seed.agent.id, seed.skill.id);
  const test = await deliver(db, inboundMail({ from: sender, subject: "Test message", text: `Test message through the feed. Enrollment code: ${code}`, ...mail }), admit);
  assert.equal(test.status, "unassigned", "the test message must arrive from a feed nobody enrolled");
  return enrollBinding(db, { agentId: seed.agent.id, skillId: seed.skill.id, eventId: test.eventId }, `owner:${seed.agent.ownerId}`);
}

/** An agent with an approved email skill, an enrolled feed, and an activation in the requested mode. Needs `withIngressEnv`. */
export async function seedFeed(pool: pg.Pool, options: FeedOptions = {}): Promise<Feed> {
  const sender = options.sender ?? `billing@feed${++feedCounter}.vendor.example.com`;
  const seed = await seedApproved(pool, { agent: options.agent, recipients: options.recipients, manual: options.manual, title: options.title });
  const binding = await enrollFeed(pool, seed, sender, options.enroll);
  const mode = options.mode === undefined ? "shadow" : options.mode;
  const recipients = options.recipients ?? seed.run.recipients;
  const activation =
    mode === null
      ? null
      : await setActivation(pool, {
          agentId: seed.agent.id,
          skillId: seed.skill.id,
          versionId: seed.version.id,
          mode,
          allowedRecipients: options.allowedRecipients ?? (mode === "live" ? recipients.map((recipient) => recipient.address) : undefined),
          actor: `owner:${seed.agent.ownerId}`,
        });
  return { agent: seed.agent, skill: seed.skill, version: seed.version, binding, activation, sender, mail: (overrides) => inboundMail({ from: sender, ...overrides }) };
}

/** The job as handleMailDecide takes it, read from the queue by the event it was enqueued for. */
export async function decideJobFor(pool: pg.Pool, eventId: string): Promise<Pick<Job, "id" | "agentId" | "payload">> {
  const { rows } = await pool.query<{ id: string; agent_id: string; payload: unknown }>("select id, agent_id, payload from jobs where kind = 'mail.decide' and ref_id = $1", [eventId]);
  assert.ok(rows[0], "no mail.decide job for the event");
  return { id: rows[0].id, agentId: rows[0].agent_id, payload: rows[0].payload };
}

/** A classify stage attempt row, as the stage runner leaves one, for a decision to point at. */
export async function seedClassifyAttempt(pool: pg.Pool, job: Pick<Job, "id" | "agentId">): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `insert into stage_attempts (id, job_id, agent_id, attachment_revision, stage, flue_agent, instance_id, idempotency_key, input_digest)
     values ($1, $2, $3, 0, 'classify', 'platform-classify-mail', $4, $5, $6)`,
    [id, job.id, job.agentId, `classify-${id}`, randomUUID(), sha256Hex(id)],
  );
  return id;
}

/**
 * Makes every insert of a job of this kind fail from now on, as a database fault would, and returns the function that
 * removes the fault. It hits partway through a transaction, after the rows written before the job, so a test can tell
 * whether those rows were committed with it or rolled back.
 */
export async function failJobInserts(pool: pg.Pool, kind: "mail.decide" | "outbox.send"): Promise<() => Promise<void>> {
  const name = `fail_${kind.replace(".", "_")}_jobs`;
  await pool.query(`create function ${name}() returns trigger language plpgsql as $$ begin raise exception 'injected fault: job insert refused'; end $$`);
  await pool.query(`create trigger ${name} before insert on jobs for each row when (new.kind = '${kind}') execute function ${name}()`);
  return async () => {
    await pool.query(`drop trigger ${name} on jobs`);
    await pool.query(`drop function ${name}()`);
  };
}

/** `select count(*) ...` as a number. */
export async function countRows(pool: pg.Pool, sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(`select count(*)::int as n from (${sql}) as counted`, params);
  return rows[0]!.n;
}
