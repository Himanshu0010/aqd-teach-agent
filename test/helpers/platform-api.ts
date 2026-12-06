// Harness for the owner API tests (test/platform-api-*.test.ts): real sessions from lib/auth in a throwaway runs folder,
// the platform database pointed at a throwaway schema through the environment (the way the app finds it), Request
// builders, and a stand-in for the platform worker that runs the research jobs with fake stages.
//
// A test file must import this module BEFORE any module that loads lib/store: it starts with ./runs-dir, which has to be
// evaluated first (see that file).
import { TEST_RUNS_DIR } from "./runs-dir";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type pg from "pg";
import { credentialsPath, login, provisionTestUsers, type AuthUser } from "../../lib/auth";
import { assignOwner } from "../../lib/ownership";
import { ensurePersonalAgent, type PersonalAgent } from "../../lib/platform/agents";
import { closePlatformPool } from "../../lib/platform/db";
import { createResearchHandlers } from "../../lib/platform/research";
import { sha256Hex } from "../../lib/platform/digest";
import { drainJobs } from "../fixtures/research-data";
import { FakeStages, type StageHooks } from "../fixtures/research-stages";
import { testDatabaseUrl, withTestSchema } from "./platform-db";

export { testDatabaseUrl };

export const ORIGIN = "http://localhost:4310";
export const SHARED_ADDRESS = "agent@agents.example.com";
export const PHONES = { alice: "+12025550100", bob: "+12025550101", carol: "+12025550102" } as const;

export type Session = { user: AuthUser; cookie: string };
type Who = keyof typeof PHONES;

let sessions: Promise<Record<Who, Session>> | undefined;

/** Three signed-in people (alice, bob, carol) in this process's runs folder, created once. */
export function signedInUsers(): Promise<Record<Who, Session>> {
  sessions ??= (async () => {
    await provisionTestUsers(Object.values(PHONES));
    const credentials = JSON.parse(await readFile(credentialsPath, "utf8")) as { phone: string; password: string }[];
    const entries = await Promise.all(
      (Object.keys(PHONES) as Who[]).map(async (who) => {
        const credential = credentials.find((entry) => entry.phone === PHONES[who]);
        assert.ok(credential, `no credentials for ${who}`);
        const result = await login(credential.phone, credential.password);
        assert.equal(result.status, "ok");
        if (result.status !== "ok") throw new Error("unreachable");
        return [who, { user: result.user, cookie: `aqd_session=${result.token}` }] as const;
      }),
    );
    return Object.fromEntries(entries) as Record<Who, Session>;
  })();
  return sessions;
}

export type RequestOptions = {
  body?: unknown;
  form?: FormData;
  /** The Origin header on a mutation. Default the app's own; `null` sends none. */
  origin?: string | null;
  headers?: Record<string, string>;
};

/** A request as the browser would make it: the session cookie, the app's origin on a mutation, a JSON or multipart body. */
export function apiRequest(session: Session | null, method: string, requestPath: string, options: RequestOptions = {}): Request {
  const headers = new Headers(options.headers);
  if (session) headers.set("cookie", session.cookie);
  if (method !== "GET" && method !== "HEAD") {
    const origin = options.origin === undefined ? ORIGIN : options.origin;
    if (origin !== null) headers.set("origin", origin);
  }
  let body: BodyInit | undefined;
  if (options.form) {
    body = options.form;
  } else if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
  }
  return new Request(`${ORIGIN}${requestPath}`, { method, headers, body });
}

export type Reply = { status: number; headers: Headers; body: any; text: string };
// A route handler: `(req, { params })`. Routes without an id take no second argument.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Handler = (req: Request, ctx: any) => Promise<Response>;

/** Calls a route handler with a request and reads its answer (JSON when it is JSON). `id` fills the `[id]` segment. */
export async function send(handler: Handler, session: Session | null, method: string, requestPath: string, options: RequestOptions & { id?: string } = {}): Promise<Reply> {
  const response = await handler(apiRequest(session, method, requestPath, options), { params: Promise.resolve({ id: options.id }) });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON (the CSV template): the text is the body.
  }
  return { status: response.status, headers: response.headers, body, text };
}

/** Runs fn with these variables set (undefined unsets) and restores the previous environment afterwards. */
export async function withEnv<T>(values: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const previous = Object.keys(values).map((name) => [name, process.env[name]] as const);
  const apply = (entries: readonly (readonly [string, string | undefined])[]) => {
    for (const [name, value] of entries) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  apply(Object.entries(values));
  try {
    return await fn();
  } finally {
    apply(previous);
  }
}

export type Api = {
  pool: pg.Pool;
  alice: Session;
  bob: Session;
  carol: Session;
  /** The personal agent a session resolves to (provisioned if it has none yet), the way the routes do. */
  agentOf(session: Session): Promise<PersonalAgent>;
};

// What a developer's shell may carry that these tests must not see.
const BASE_ENV: Record<string, string | undefined> = {
  AQD_AGENT_EMAIL_ADDRESS: SHARED_ADDRESS,
  AQD_PLATFORM_OPERATOR_PHONES: undefined,
  AQD_OUTBOUND_DISABLED: undefined,
  COMPOSIO_API_KEY: undefined,
  COMPOSION_API_KEY: undefined,
  OPENAI_API_KEY: undefined,
};

/**
 * Runs fn against a migrated throwaway schema that the routes reach through AQD_PLATFORM_DATABASE_URL (their own pool,
 * pointed at the schema), with alice, bob, and carol signed in. The routes' pool is closed before the schema is dropped.
 */
export async function withApi(fn: (api: Api) => Promise<void>, options: { env?: Record<string, string | undefined> } = {}): Promise<void> {
  const users = await signedInUsers();
  await withTestSchema(async (pool) => {
    const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
    const url = new URL(testDatabaseUrl()!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    await withEnv({ ...BASE_ENV, AQD_PLATFORM_DATABASE_URL: url.toString(), ...options.env }, async () => {
      try {
        await fn({ pool, ...users, agentOf: (session) => ensurePersonalAgent(pool, session.user.id) });
      } finally {
        await closePlatformPool();
        // Taught procedures belong to one test; the sessions in .auth are kept for the next.
        for (const entry of await readdir(TEST_RUNS_DIR)) if (entry !== ".auth") await rm(path.join(TEST_RUNS_DIR, entry), { recursive: true, force: true });
      }
    });
  });
}

/**
 * For a test of what the owner routes do with no platform database configured: the three signed-in people and the base environment, with
 * `AQD_PLATFORM_DATABASE_URL` unset, and no PostgreSQL lane needed (so such a test is never red, and never skipped, for lack of one). `pool`
 * and `agentOf` throw: there is no database to reach.
 */
export async function withoutPlatform(fn: (api: Api) => Promise<void>): Promise<void> {
  const users = await signedInUsers();
  const none = (): never => {
    throw new Error("This test runs with no platform database.");
  };
  await withEnv({ ...BASE_ENV, AQD_PLATFORM_DATABASE_URL: undefined }, () => fn({ ...users, get pool(): pg.Pool { return none(); }, agentOf: none }));
}

/** The platform worker's research handlers over fake stages, run to quiescence on demand. */
export function worker(pool: pg.Pool, hooks: StageHooks = {}) {
  const stages = new FakeStages(hooks);
  const handlers = createResearchHandlers({
    stages,
    gmailFor: () => {
      throw new Error("these tests do not read Gmail");
    },
  });
  return { stages, drain: () => drainJobs(pool, handlers) };
}

/** A taught browser procedure on disk, owned by `userId`, the way the teach flow leaves one. */
export async function seedProcedure(userId: string, id: string, task: { title: string; goal: string } = { title: "Renew licence", goal: "Renew the trade licence." }): Promise<void> {
  const dir = path.join(TEST_RUNS_DIR, id);
  await mkdir(dir, { recursive: true });
  const file = { ...task, start_url: "https://example.com", inputs: [], instructions: "1. Go", approval_before: [], done_when: [], stop_and_ask_if: [], questions: [] };
  await writeFile(path.join(dir, "task.json"), JSON.stringify(file));
  await writeFile(path.join(dir, "session.json"), JSON.stringify({ startedAt: 1_700_000_000_000 }));
  await assignOwner("teaching", id, userId);
}

/** A multipart form with files, in the field name the upload routes read. */
export function formOf(files: readonly { name: string; content: string | Uint8Array; type?: string }[], field = "files"): FormData {
  const form = new FormData();
  for (const file of files) form.append(field, new File([file.content as BlobPart], file.name, { type: file.type ?? "" }));
  return form;
}

export type SeededDecision = { eventId: string; decisionId: string };

/** An admitted event and its decision for a skill that has a binding and an activation, as the decision path leaves them. */
export async function seedDecision(
  pool: pg.Pool,
  seed: { agentId: string; skillId: string; versionId: string; bindingId: string; generation: number },
  options: { mode?: "shadow" | "live"; action?: "forward" | "review" | "skip"; subject?: string; from?: string; text?: string; reason?: string } = {},
): Promise<SeededDecision> {
  const mode = options.mode ?? "shadow";
  const action = options.action ?? "review";
  const mail = { from: { address: options.from ?? "vendor@vendor.example.com", name: "Vendor" }, subject: options.subject ?? "Invoice 42", text: options.text ?? "Body text that must never be returned." };
  const event = await pool.query<{ id: string }>(
    `insert into inbound_events (delivery_key, shared_address, source_identity, binding_id, agent_id, skill_id, version_id, generation, mode, status, content_hash, mail)
     values ($1, $2, 'list:x', $3, $4, $5, $6, $7, $8, 'admitted', $9, $10::jsonb) returning id`,
    [randomUUID(), SHARED_ADDRESS, seed.bindingId, seed.agentId, seed.skillId, seed.versionId, seed.generation, mode, sha256Hex(randomUUID()), JSON.stringify(mail)],
  );
  const decision = await pool.query<{ id: string }>(
    `insert into decisions (event_id, agent_id, skill_id, version_id, generation, mode, action, rule_id, recipient, reason)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
    [
      event.rows[0]!.id, seed.agentId, seed.skillId, seed.versionId, seed.generation, mode, action,
      action === "forward" ? "invoice-to-finance" : null, action === "forward" ? "finance@example.com" : null, options.reason ?? "No rule matched.",
    ],
  );
  return { eventId: event.rows[0]!.id, decisionId: decision.rows[0]!.id };
}
