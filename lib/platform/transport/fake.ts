// An in-memory transport for tests and for running the platform without a mail provider. It records every send and
// plays scripted outcomes, so tests can drive each path of the outbox: accept, reject, unknown, throw, and delay.
import { describeError, logTransportResponse, type MailMessage, type MailTransport, type SendOutcome } from "./types";

export type FakeBehavior =
  | { kind: "accept"; providerMessageId?: string | null }
  | { kind: "reject"; permanent: boolean; error?: string; acceptedByProvider?: boolean }
  | { kind: "unknown"; error?: string }
  /** The transport call itself throws. */
  | { kind: "throw"; error?: Error }
  /** Waits `ms` (or until the caller's signal aborts, which reports `unknown`), then plays `then` (accept by default). */
  | { kind: "delay"; ms: number; then?: Exclude<FakeBehavior, { kind: "delay" }> };

export type RecordedSend = {
  message: MailMessage;
  /** What the transport answered; undefined while the send is in flight or when it threw. */
  outcome?: SendOutcome;
  /** The error thrown, for a `throw` behavior. */
  thrown?: Error;
};

export class FakeTransport implements MailTransport {
  readonly kind = "fake" as const;
  /** Every send call, in order, including rejected and unknown ones. */
  readonly calls: RecordedSend[] = [];
  private readonly queue: FakeBehavior[] = [];
  private fallback: FakeBehavior = { kind: "accept" };
  private counter = 0;

  /** Plays these behaviors for the next sends, one each, in order. Afterwards the default applies. */
  script(...behaviors: FakeBehavior[]): this {
    this.queue.push(...behaviors);
    return this;
  }

  /** Changes what sends do once the script is used up. Accepts by default. */
  setDefault(behavior: FakeBehavior): this {
    this.fallback = behavior;
    return this;
  }

  /** The messages the transport accepted, in order. */
  get accepted(): MailMessage[] {
    return this.calls.filter((call) => call.outcome?.status === "accepted").map((call) => call.message);
  }

  async send(message: MailMessage, signal: AbortSignal): Promise<SendOutcome> {
    const record: RecordedSend = { message: { ...message } };
    this.calls.push(record);
    const behavior = this.queue.shift() ?? this.fallback;
    const started = performance.now();
    try {
      record.outcome = await this.play(behavior, signal);
      // The same line a real transport writes, so a test (or a deployment without a provider) sees the whole send in its trace.
      logTransportResponse(this.kind, { outcome: record.outcome.status, durationMs: Math.round(performance.now() - started) });
      return record.outcome;
    } catch (error) {
      record.thrown = error instanceof Error ? error : new Error(describeError(error));
      throw record.thrown;
    }
  }

  private async play(behavior: FakeBehavior, signal: AbortSignal): Promise<SendOutcome> {
    switch (behavior.kind) {
      case "accept":
        return { status: "accepted", providerMessageId: behavior.providerMessageId === undefined ? `fake-${++this.counter}` : behavior.providerMessageId };
      case "reject":
        return {
          status: "rejected",
          permanent: behavior.permanent,
          error: behavior.error ?? "rejected by the fake transport",
          ...(behavior.acceptedByProvider === undefined ? {} : { acceptedByProvider: behavior.acceptedByProvider }),
        };
      case "unknown":
        return { status: "unknown", error: behavior.error ?? "outcome unknown in the fake transport" };
      case "throw":
        throw behavior.error ?? new Error("the fake transport threw");
      case "delay":
        if (!(await wait(behavior.ms, signal))) return { status: "unknown", error: "the send was aborted while waiting" };
        return this.play(behavior.then ?? { kind: "accept" }, signal);
    }
  }
}

/** Resolves true after `ms`, or false as soon as the signal aborts. */
function wait(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const finish = (completed: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(completed);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(true), ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
