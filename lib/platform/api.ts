// Shared plumbing for the owner APIs under app/api/agent (docs/platform/ARCHITECTURE.md, "Owner APIs").
//
// Every route runs through withOwner (or withOperator): it authenticates with requireUser (session, and the same-origin
// rule for anything that changes state), refuses with 503 when the platform database is not configured, resolves the
// caller's personal agent from the session (provisioning it on first use), runs the handler, and turns whatever it
// throws into a JSON error. An id that arrives from the client is only ever looked up inside that agent, so a missing id
// and another owner's id are both 404 with the same words.
//
// Each request runs under a new trace, with the caller's agent in the log context once it is known (docs/platform/ARCHITECTURE.md,
// "Logs and traces"): the turns, audit events and jobs it writes carry the trace. A trace id sent by the browser is not taken.
//
// Errors are `{ error, code }`. Status by repository error:
//   404  SkillNotFoundError, ResearchRunNotFoundError, AttachmentNotFoundError, BindingNotFoundError,
//        ConnectionNotFoundError, OutboxEffectNotFoundError, AgentNotFoundError, EnrollmentProofError (a message that
//        is missing, foreign, or unmarked all look the same), GmailConnectionError `not_found`, MemoryNotFoundError
//   409  AuthoringTransitionError, StaleApprovalError, InvalidProposalError, ResearchStateError, SubagentConflictError,
//        FeedAlreadyEnrolledError, ConnectionStateError, OutboxStateError, other GmailConnectionError, MemoryLimitError
//        (the owner's memory is full: shorten or delete an entry first)
//   400  invalid input (ValiError), ResearchScopeError, ResearchAnswerError, ActivationError, SubagentValidationError,
//        ImportError, CsvFormatError, ProfileError (a profile value or a setting that is refused), MemoryError (a memory entry
//        that is refused: a secret, a hidden character, too long), ScheduleError and ReminderError (except `not_found`, a 404),
//        EmailVerificationError (a code that is wrong, expired or used up)
//   413  an upload or body over its limit        415  an upload that is not multipart
//   429  EmailVerificationError `rate_limited` (a fourth verification code in an hour)
//   502  Composio failed                         503  platform or Gmail not configured, or the database is unreachable
//   500  anything else; only the error's class and database code are logged, never its message, which can quote mail.
import type pg from "pg";
import * as v from "valibot";
import { requireUser } from "../api-auth";
import type { AuthUser } from "../auth";
import { newTraceId, withLogContext } from "../log";
import { isOwner } from "../ownership";
import { listProcedures } from "../procedures";
import { readCapped } from "../read-body";
import { ActivationError, BindingNotFoundError, EnrollmentProofError, FeedAlreadyEnrolledError } from "./activations";
import { AgentNotFoundError, ensurePersonalAgent, syncLegacySkills, type PersonalAgent } from "./agents";
import { composioApiKey, gmailOwnerPhones, platformOperatorPhones } from "./config";
import { ConnectionNotFoundError, ConnectionStateError } from "./connections";
import { getPlatformPool, isPlatformConfigured } from "./db";
import { OutboxEffectNotFoundError, OutboxStateError } from "./outbox";
import { EmailVerificationError } from "./owner/email-verification";
import { MemoryError, MemoryLimitError, MemoryNotFoundError } from "./owner/memory";
import { ProfileError } from "./owner/profile";
import { ReminderError } from "./owner/reminders";
import { ScheduleError } from "./owner/schedules";
import { ResearchAnswerError, ResearchScopeError, ResearchStateError } from "./research";
import {
  AuthoringTransitionError,
  getSkill,
  InvalidProposalError,
  ResearchRunNotFoundError,
  SkillNotFoundError,
  StaleApprovalError,
  type Skill,
} from "./skills";
import { ComposioConnectClient, ComposioError } from "./sources/composio-connect";
import { CsvFormatError } from "./sources/csv";
import { GmailConnectionError } from "./sources/gmail";
import { ImportError } from "./sources/import";
import { AttachmentNotFoundError, SubagentConflictError, SubagentValidationError } from "./subagents";
import { platformStatus, type PlatformUnavailable } from "./views";

// ---------------------------------------------------------------------------------------------------------------
// Responses

const NO_STORE = { "cache-control": "no-store" };

/** A JSON response that is never cached (everything here is about one signed-in person). */
export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

function failure(status: number, code: string, error: string): Response {
  return json({ error, code }, status);
}

/** An error with the status and machine code the route wants to answer with. */
export class ApiError extends Error {
  override name = "ApiError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const NOT_FOUND = "not_found";
const CONFLICT = "conflict";
const INVALID = "invalid_request";

type Mapping = readonly [type: abstract new (...args: never[]) => Error, status: number, code: string];

const MAPPINGS: readonly Mapping[] = [
  [SkillNotFoundError, 404, NOT_FOUND],
  [ResearchRunNotFoundError, 404, NOT_FOUND],
  [AttachmentNotFoundError, 404, NOT_FOUND],
  [BindingNotFoundError, 404, NOT_FOUND],
  [ConnectionNotFoundError, 404, NOT_FOUND],
  [OutboxEffectNotFoundError, 404, NOT_FOUND],
  [AgentNotFoundError, 404, NOT_FOUND],
  [EnrollmentProofError, 404, NOT_FOUND],
  [MemoryNotFoundError, 404, NOT_FOUND],
  [AuthoringTransitionError, 409, CONFLICT],
  [StaleApprovalError, 409, "stale_approval"],
  [InvalidProposalError, 409, "invalid_proposal"],
  [ResearchStateError, 409, "invalid_state"],
  [SubagentConflictError, 409, CONFLICT],
  [FeedAlreadyEnrolledError, 409, "feed_already_enrolled"],
  [ConnectionStateError, 409, CONFLICT],
  [OutboxStateError, 409, CONFLICT],
  // Before MemoryError, which it extends: a full memory is a state the owner can fix, not a bad request.
  [MemoryLimitError, 409, "memory_full"],
  [ResearchScopeError, 400, INVALID],
  [ResearchAnswerError, 400, INVALID],
  [ActivationError, 400, INVALID],
  [SubagentValidationError, 400, INVALID],
  [CsvFormatError, 400, INVALID],
  [ProfileError, 400, INVALID],
  [MemoryError, 400, INVALID],
];

const MAX_ISSUE_CHARS = 200;
const MAX_ISSUES = 3;

/** What is wrong with a request body, in a sentence the owner can act on: the field and the rule, for the first few problems. */
function describeIssues(issues: readonly v.BaseIssue<unknown>[]): string {
  const shown = issues.slice(0, MAX_ISSUES).map((issue) => {
    const path = v.getDotPath(issue);
    const message = issue.message.length > MAX_ISSUE_CHARS ? `${issue.message.slice(0, MAX_ISSUE_CHARS)}...` : issue.message;
    return path === null ? message : `${path}: ${message}`;
  });
  return `The request is not valid. ${shown.join(" ")}`;
}

/** Turns anything a route threw into the JSON error the API promises. */
export function errorResponse(error: unknown): Response {
  if (error instanceof ApiError) return failure(error.status, error.code, error.message);
  if (error instanceof v.ValiError) return failure(400, INVALID, describeIssues(error.issues));
  if (error instanceof ImportError) return failure(error.code === "too_large" ? 413 : 400, error.code === "too_large" ? "too_large" : INVALID, error.message);
  if (error instanceof GmailConnectionError) {
    return failure(error.code === "not_found" ? 404 : 409, error.code === "not_found" ? NOT_FOUND : "connection_unavailable", error.message);
  }
  if (error instanceof ComposioError) {
    if (error.code === "config") return failure(503, "composio_not_configured", GMAIL_UNAVAILABLE);
    console.error(`Owner API: Composio failed (${error.code}).`);
    return failure(502, "composio_unavailable", "Composio Connect is not answering right now. Try again in a moment, or import example messages instead.");
  }
  // The schedules, reminders and email verification of the personal layer (docs/platform/PERSONAL_LAYER.md, PR D): their codes pick the status.
  if (error instanceof ScheduleError || error instanceof ReminderError) return failure(error.code === "not_found" ? 404 : 400, error.code === "not_found" ? NOT_FOUND : INVALID, error.message);
  if (error instanceof EmailVerificationError) return failure(error.status, error.status === 429 ? "rate_limited" : INVALID, error.message);
  for (const [type, status, code] of MAPPINGS) {
    if (error instanceof type) return failure(status, code, error.message);
  }
  console.error(`Owner API failed: ${describeFailure(error)}.`);
  if (isDatabaseUnreachable(error)) return failure(503, "platform_unavailable", "The platform database is not reachable right now. Try again in a moment.");
  // A value the database cannot take (SQLSTATE class 22: a NUL in text, a date that does not exist, a malformed uuid) is the request's fault.
  // Every route checks what it can first, so this is the net for what slipped past; it is logged above all the same.
  if (isDataException(error)) return failure(400, INVALID, "One of the values in the request cannot be used.");
  return failure(500, "internal", "Something went wrong on our side. Try again.");
}

// Connection-level failures (refused, reset, timed out, server shutting down, too many connections), not a bad query.
const UNREACHABLE_CODES: ReadonlySet<string> = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "57P01", "57P02", "57P03", "08000", "08001", "08003", "08006", "53300"]);
const UNREACHABLE_MESSAGE = /^(?:timeout exceeded when trying to connect|Connection terminated)/;

function isDataException(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^22[0-9A-Z]{3}$/.test(code);
}

function isDatabaseUnreachable(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && UNREACHABLE_CODES.has(code)) return true;
  return error instanceof Error && UNREACHABLE_MESSAGE.test(error.message);
}

/**
 * What to log about an unexpected failure: its class and database code only. A database error's message can quote the
 * values being written, which come from mail.
 */
function describeFailure(error: unknown): string {
  const name = error instanceof Error ? error.name : "Error";
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? `${name} ${code}` : name;
}

/** Gmail needs a Composio key; without one the owner imports examples instead. */
export const GMAIL_UNAVAILABLE = "Gmail is not connected to this deployment (no Composio key is configured). Import example messages instead.";

// ---------------------------------------------------------------------------------------------------------------
// Requests

/** The largest JSON body any owner route reads. */
export const JSON_BODY_LIMIT = 256 * 1024;

/**
 * The request's JSON body, validated against `schema`. A body that is too large is 413, one that is not JSON or does not
 * fit the schema is 400 (the schemas are strict, so unknown fields are refused rather than ignored).
 */
export async function readJsonBody<TSchema extends v.GenericSchema>(req: Request, schema: TSchema): Promise<v.InferOutput<TSchema>> {
  const raw = await readCapped(req, JSON_BODY_LIMIT);
  if (raw === undefined) throw new ApiError(413, "too_large", `The request body may be at most ${JSON_BODY_LIMIT / 1024} KiB.`);
  let parsed: unknown;
  try {
    parsed = raw.trim() === "" ? undefined : JSON.parse(raw);
  } catch {
    throw new ApiError(400, INVALID, "The request body is not valid JSON.");
  }
  return v.parse(schema, parsed);
}

/** Reads a request body into memory, or returns undefined once it passes `max` bytes (whatever Content-Length said). */
async function readBytesCapped(req: Request, max: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (Number(req.headers.get("content-length")) > max) return undefined;
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * A multipart upload, read with a hard limit on the bytes received (so a client that lies about its size, or streams
 * without one, is cut off) and then parsed. 415 when the request is not multipart, 413 over `maxBytes`, 400 when it
 * cannot be parsed.
 */
export async function readUpload(req: Request, maxBytes: number): Promise<FormData> {
  const type = req.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data\s*;/i.test(type)) throw new ApiError(415, "unsupported_media_type", "Send the upload as multipart/form-data.");
  const tooLarge = new ApiError(413, "too_large", `The upload may be at most ${Math.floor(maxBytes / (1024 * 1024))} MiB.`);
  const bytes = await readBytesCapped(req, maxBytes);
  if (bytes === undefined) throw tooLarge;
  try {
    return await new Response(new Blob([bytes]), { headers: { "content-type": type } }).formData();
  } catch {
    throw new ApiError(400, INVALID, "The upload could not be read. Send it as multipart/form-data.");
  }
}

/** The uploaded files of a form, in order, whatever field they came in. Text fields are ignored. */
export function uploadedFiles(form: FormData): File[] {
  const files: File[] = [];
  for (const [, value] of form) if (typeof value !== "string") files.push(value);
  return files;
}

// ---------------------------------------------------------------------------------------------------------------
// The session, the agent, and the gate

/** Whether the person may flip the global outbound stop. Fails closed: a malformed AQD_PLATFORM_OPERATOR_PHONES means nobody may. */
export function isPlatformOperator(phone: string): boolean {
  try {
    return platformOperatorPhones().includes(phone);
  } catch {
    console.error("AQD_PLATFORM_OPERATOR_PHONES is not valid; nobody is an operator until it is fixed.");
    return false;
  }
}

export type OwnerContext = {
  req: Request;
  db: pg.Pool;
  user: AuthUser;
  /** `owner:<user id>`: who audit events record. */
  actor: string;
  agent: PersonalAgent;
  isOperator: boolean;
  /** The operator approved this person to connect Gmail (AQD_GMAIL_OWNER_PHONES). */
  isGmailOwner: boolean;
  /**
   * The taught browser procedures the owner holds, with when each was taught, when the route asked for the sync
   * (`syncBrowserSkills`); empty otherwise.
   */
  browserProcedures: ReadonlyMap<string, { createdAt: number }>;
};

export type OwnerOptions = {
  /** Mirror the owner's taught browser procedures into the catalog first (the profile and the skill list need it). */
  syncBrowserSkills?: boolean;
};

async function unavailable(isOperator: boolean, gmailOwner = false): Promise<Response> {
  const body: PlatformUnavailable = {
    error: "The personal agent platform is not configured on this deployment (AQD_PLATFORM_DATABASE_URL is not set). Browser skills keep working.",
    code: "platform_not_configured",
    platform: await platformStatus(null, { isOperator, isGmailOwner: gmailOwner }),
  };
  return json(body, 503);
}

/** Mirrors the owner's taught procedures into the agent's catalog and returns the ones the owner holds. */
async function syncBrowserSkills(db: pg.Pool, agent: PersonalAgent, user: AuthUser): Promise<Map<string, { createdAt: number }>> {
  const procedures = await listProcedures((id) => isOwner("teaching", id, user.id));
  await syncLegacySkills(db, agent.id, procedures.map(({ id, title, goal }) => ({ id, title, goal })));
  return new Map(procedures.map((procedure) => [procedure.id, { createdAt: procedure.createdAt }]));
}

/**
 * Runs an owner route: 401 or 403 from requireUser, 503 when the platform is not configured, then the handler with the
 * caller's own personal agent. Whatever the handler throws becomes a JSON error (see errorResponse).
 */
export function withOwner(req: Request, handler: (ctx: OwnerContext) => Promise<Response>, options: OwnerOptions = {}): Promise<Response> {
  return withLogContext({ traceId: newTraceId() }, async () => {
    try {
      const user = await requireUser(req);
      if (user instanceof Response) return user;
      const isOperator = isPlatformOperator(user.phone);
      const gmailOwner = isGmailOwner(user.phone);
      if (!isPlatformConfigured()) return await unavailable(isOperator, gmailOwner);
      const db = getPlatformPool();
      const agent = await ensurePersonalAgent(db, user.id);
      return await withLogContext({ agentId: agent.id }, async () => {
        const browserProcedures = options.syncBrowserSkills ? await syncBrowserSkills(db, agent, user) : new Map<string, { createdAt: number }>();
        return await handler({ req, db, user, actor: `owner:${user.id}`, agent, isOperator, isGmailOwner: gmailOwner, browserProcedures });
      });
    } catch (error) {
      return errorResponse(error);
    }
  });
}

export type OperatorContext = { req: Request; db: pg.Pool; user: AuthUser; /** `operator:<user id>`. */ actor: string };

/**
 * Runs a platform-wide route that only an operator (a phone in AQD_PLATFORM_OPERATOR_PHONES) may use: 401 or 403 from
 * requireUser, 403 for anyone else (checked before anything else is read, so a refusal says nothing about the platform),
 * then 503 when it is not configured. No personal agent is provisioned.
 */
export function withOperator(req: Request, handler: (ctx: OperatorContext) => Promise<Response>): Promise<Response> {
  return withLogContext({ traceId: newTraceId() }, async () => {
    try {
      const user = await requireUser(req);
      if (user instanceof Response) return user;
      if (!isPlatformOperator(user.phone)) return failure(403, "forbidden", "Only a platform operator can do this.");
      if (!isPlatformConfigured()) return await unavailable(true);
      return await handler({ req, db: getPlatformPool(), user, actor: `operator:${user.id}` });
    } catch (error) {
      return errorResponse(error);
    }
  });
}

/** The agent's email skill, or SkillNotFoundError: a browser skill, a missing id, and another owner's id are all the same. */
export async function requireEmailSkill(db: pg.Pool, agentId: string, skillId: string): Promise<Skill> {
  const skill = await getSkill(db, agentId, skillId);
  if (skill?.kind !== "email_triage") throw new SkillNotFoundError();
  return skill;
}

// ---------------------------------------------------------------------------------------------------------------
// Composio

/**
 * Whether the person may connect Gmail: the operator named their phone in AQD_GMAIL_OWNER_PHONES. Fails closed: a malformed
 * list means nobody may. The deployment has one Composio key, so one Gmail account that nothing proves the person owns.
 */
export function isGmailOwner(phone: string): boolean {
  try {
    return gmailOwnerPhones().includes(phone);
  } catch {
    console.error("AQD_GMAIL_OWNER_PHONES is not valid; nobody may connect Gmail until it is fixed.");
    return false;
  }
}

/** Refuses (403) a person the operator has not approved to connect Gmail. */
export function requireGmailOwner(user: AuthUser): void {
  if (!isGmailOwner(user.phone)) {
    throw new ApiError(403, "gmail_not_approved", "Gmail is not approved for your account on this deployment. Ask the operator, or import example messages instead.");
  }
}

/** Whether a Composio key is set (and its two spellings agree), so Gmail can be connected. */
export function composioConfigured(): boolean {
  try {
    return composioApiKey() !== undefined;
  } catch {
    return false;
  }
}

/**
 * A Composio Connect client with the configured key. Throws ComposioError `config` (answered 503, "import instead")
 * when there is no key or the two spellings disagree. Requests go through the global fetch.
 */
export function composioClient(): ComposioConnectClient {
  let apiKey: string | undefined;
  try {
    apiKey = composioApiKey();
  } catch {
    apiKey = undefined;
  }
  if (apiKey === undefined) throw new ComposioError("config", "COMPOSIO_API_KEY is not set.");
  return new ComposioConnectClient({ apiKey });
}
