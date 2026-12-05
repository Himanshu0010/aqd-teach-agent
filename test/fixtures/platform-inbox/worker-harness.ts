// Helpers for the worker tests and the end-to-end flow: a worker wired to fakes, a recording logger, and loops that run a
// worker until it has nothing left to do. Everything here is synthetic.
import type pg from "pg";
import type { Connection } from "../../../lib/platform/connections";
import type { GmailEvidenceSource } from "../../../lib/platform/sources/gmail";
import type { PlatformStages } from "../../../lib/platform/stage-io";
import { FakeTransport } from "../../../lib/platform/transport/fake";
import type { MailTransport } from "../../../lib/platform/transport/types";
import { createPlatformWorker, type LogFields, type PlatformWorker, type PlatformWorkerOptions, type WorkerLogger } from "../../../lib/platform/worker";
import { FakeStages } from "../research-stages";

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A promise opened from outside. */
export function deferred<T = void>(): { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Polls until `check` returns a truthy value; throws after `timeoutMs`. */
export async function waitFor<T>(check: () => Promise<T | false | null | undefined> | T | false | null | undefined, timeoutMs = 10_000, what = "a condition"): Promise<T> {
  const limit = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > limit) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(10);
  }
}

export type LoggedEvent = { level: "info" | "warn" | "error"; event: string; fields: LogFields };

/** A logger that keeps every event, so a test can assert on what was (and was not) written. */
export function recordingLogger(): { logger: WorkerLogger; events: LoggedEvent[]; text(): string; named(event: string): LoggedEvent[] } {
  const events: LoggedEvent[] = [];
  const write = (level: LoggedEvent["level"]) => (event: string, fields: LogFields = {}) => void events.push({ level, event, fields });
  return {
    logger: { info: write("info"), warn: write("warn"), error: write("error") },
    events,
    text: () => JSON.stringify(events),
    named: (event) => events.filter((entry) => entry.event === event),
  };
}

export const noGmail = (_connection: Connection): GmailEvidenceSource => {
  throw new Error("this test does not read Gmail");
};

export type TestWorker = PlatformWorker & { stages: FakeStages; transport: FakeTransport };

/** A worker over fakes: scripted stages, a recording transport, no waiting between attempts, and a fast poll. */
export function testWorker(pool: pg.Pool, overrides: Partial<PlatformWorkerOptions> = {}): TestWorker {
  const stages = (overrides.stages as FakeStages | undefined) ?? new FakeStages();
  const transport = (overrides.transport as FakeTransport | undefined) ?? new FakeTransport();
  const worker = createPlatformWorker({
    pool,
    stages: stages as PlatformStages,
    transport: transport as MailTransport,
    gmailFor: noGmail,
    logger: { info() {}, warn() {}, error() {} },
    backoffMs: () => 0,
    pollMs: 20,
    ...overrides,
  });
  return Object.assign(worker, { stages, transport }) as TestWorker;
}

/** Runs ticks until one leases nothing: every job that is due, and every job those queue, has been run. Returns the jobs run. */
export async function settle(worker: Pick<PlatformWorker, "tickOnce">, maxTicks = 300): Promise<number> {
  let total = 0;
  for (let tick = 0; tick < maxTicks; tick++) {
    const { leased } = await worker.tickOnce();
    if (leased === 0) return total;
    total += leased;
  }
  throw new Error(`The worker was still finding jobs after ${maxTicks} ticks.`);
}
