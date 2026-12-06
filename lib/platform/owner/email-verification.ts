// Proving that an email address is the owner's before the agent writes to it (docs/platform/PERSONAL_LAYER.md, "Email
// verification"). The owner types an address on the dashboard; the agent sends it a six-digit code; the owner types the code
// back. Only then does the address become `owner_settings.notify_email`, and only then can `notifyChannel: 'email'` be chosen.
//
// The code is the one message the agent may send to an address that is not yet proved, so it is the most guarded:
// - it goes only to the address the owner typed for the one open challenge, and a notice for a challenge that has since been
//   replaced or has lapsed is not sent (notices.ts checks again when it leaves);
// - it is fifteen minutes valid, at most three are sent an hour, and five wrong tries use a challenge up;
// - only a hash of it is stored in the challenge (sha256, bound to the agent and the address, so a code for one address never
//   proves another), and the ledger keeps the code in the body of the message only until that message has gone out;
// - it is not held back by quiet hours or the daily cap, since the owner is waiting for it.
//
// The shared agent address is never offered: mail to it would loop into the agent's own inbox.
//
// Logs `email_verification.sent` (the notice that carries the code, the sends left), `email_verification.refused` (a reason code),
// `email_verification.verified`, `email_verification.failed` (wrong, expired, no challenge, tries left) and
// `email_verification.locked` (the last try was used). Never the code, never the address unmasked.
import { randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import * as v from "valibot";
import { log } from "../../log";
import { agentEmailAddress } from "../config";
import { EmailAddress } from "../contracts";
import { withTransaction } from "../db";
import { sha256Hex } from "../digest";
import type pg from "pg";
import { EMAIL_CODE_TTL_MS, enqueueNoticeSend, insertNotice } from "./notices";

export const MAX_CODE_SENDS_PER_HOUR = 3;
export const MAX_CODE_ATTEMPTS = 5;
const HOUR_MS = 60 * 60_000;

export type EmailVerificationErrorCode = "invalid_address" | "shared_address" | "rate_limited" | "invalid_code" | "no_challenge" | "expired" | "wrong_code" | "too_many_attempts";

/** A verification that cannot go on. The message is written for the owner and never repeats a code. */
export class EmailVerificationError extends Error {
  override name = "EmailVerificationError";
  constructor(
    readonly code: EmailVerificationErrorCode,
    message: string,
  ) {
    super(message);
  }
  /** 429 for too many codes asked for; 400 for everything else the owner can fix. */
  get status(): number {
    return this.code === "rate_limited" ? 429 : 400;
  }
}

/** The hash a code is stored as: bound to the agent and the address it was sent to. */
export const codeHash = (agentId: string, address: string, code: string): string => sha256Hex(`aqd.email-code\n${agentId}\n${address}\n${code}`);

export type StartedVerification = {
  /** The address the code was sent to (lower case). */
  address: string;
  expiresAt: Date;
  /** How many codes may still be asked for in the hour that began with the first of them. */
  sendsLeft: number;
};

/**
 * Sends a verification code to an address the owner typed, replacing any open challenge (and so any earlier code). At most three
 * codes an hour per agent, counted from the notices that were made, so removing and re-adding an address does not reset the
 * count. Throws EmailVerificationError for an address that is not an address, is the shared agent address, or a fourth code in
 * an hour. The code is queued as an `email_code` notice and leaves through the worker like any email.
 */
export async function startEmailVerification(db: pg.Pool, agentId: string, addressInput: string, options: { now?: Date } = {}): Promise<StartedVerification> {
  const now = options.now ?? new Date();
  const parsed = v.safeParse(EmailAddress, addressInput);
  const refuse = (code: EmailVerificationErrorCode, message: string) => {
    log.warn("email_verification.refused", { reason: code });
    return new EmailVerificationError(code, message);
  };
  if (!parsed.success) throw refuse("invalid_address", "That does not look like an email address.");
  const address = parsed.output;
  if (safeSharedAddress() === address) throw refuse("shared_address", "That is the agent's own address. Use an address of yours.");

  return withTransaction(db, async (tx) => {
    // One at a time per agent: two requests at once must not both fit under the hourly limit.
    await tx.query("select 1 from personal_agents where id = $1 for no key update", [agentId]);
    const recent = await tx.query<{ created_at: Date }>(
      "select created_at from owner_notices where agent_id = $1 and kind = 'email_code' and created_at > $2 order by created_at",
      [agentId, new Date(now.getTime() - HOUR_MS)],
    );
    if (recent.rows.length >= MAX_CODE_SENDS_PER_HOUR) {
      const minutes = Math.max(1, Math.ceil((recent.rows[0]!.created_at.getTime() + HOUR_MS - now.getTime()) / 60_000));
      throw refuse("rate_limited", `You have asked for ${MAX_CODE_SENDS_PER_HOUR} codes in the last hour. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`);
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const expiresAt = new Date(now.getTime() + EMAIL_CODE_TTL_MS);
    await tx.query(
      `insert into email_challenges (agent_id, address, code_hash, attempts, sends, expires_at, created_at) values ($1, $2, $3, 0, $4, $5, $6)
       on conflict (agent_id) do update set address = excluded.address, code_hash = excluded.code_hash, attempts = 0, sends = excluded.sends,
         expires_at = excluded.expires_at, created_at = excluded.created_at`,
      [agentId, address, codeHash(agentId, address, code), recent.rows.length + 1, expiresAt, now],
    );
    const notice = await insertNotice(tx, {
      agentId,
      kind: "email_code",
      dedupeKey: `email_code:${randomUUID()}`,
      subject: "Your verification code",
      body: [
        `Your code is ${code}.`,
        "",
        "Type it into the Updates tab of your dashboard to confirm this address. It works for 15 minutes.",
        "If you did not ask for it, ignore this message: nothing changes until the code is entered.",
      ].join("\n"),
      channel: "email",
      destination: address,
      status: "queued",
      lastError: null,
      now,
    });
    await enqueueNoticeSend(tx, notice!);
    const sendsLeft = MAX_CODE_SENDS_PER_HOUR - (recent.rows.length + 1);
    // The address is masked by the sink (`o…@acme.test`); the code is in no field.
    log.info("email_verification.sent", { noticeId: notice!.id, address, sendsLeft, expiresInMs: EMAIL_CODE_TTL_MS });
    return { address, expiresAt, sendsLeft };
  });
}

type ChallengeRow = { address: string; code_hash: string; attempts: number; expires_at: Date };

/**
 * Checks the code the owner typed. A right code sets `notify_email` and `notify_email_verified_at` and closes the challenge. A
 * wrong one uses one of five tries (the try is counted even though the request is refused), and the fifth wrong one uses the
 * challenge up: a new code has to be asked for. Throws EmailVerificationError, and returns the verified address on success.
 */
export async function verifyEmailCode(db: pg.Pool, agentId: string, codeInput: string, options: { now?: Date } = {}): Promise<string> {
  const now = options.now ?? new Date();
  const code = codeInput.trim();
  if (!/^\d{6}$/.test(code)) {
    log.warn("email_verification.failed", { reason: "invalid_code" });
    throw new EmailVerificationError("invalid_code", "The code is six digits.");
  }

  // The failure is decided inside the transaction and thrown after it commits, so the counted try is kept.
  const outcome = await withTransaction(db, async (tx): Promise<{ ok: true; address: string } | { ok: false; error: EmailVerificationError }> => {
    await tx.query("select 1 from personal_agents where id = $1 for no key update", [agentId]);
    const { rows } = await tx.query<ChallengeRow>("select address, code_hash, attempts, expires_at from email_challenges where agent_id = $1 for update", [agentId]);
    const challenge = rows[0];
    if (!challenge) return { ok: false, error: new EmailVerificationError("no_challenge", "There is no code waiting. Ask for a new one.") };
    if (challenge.expires_at.getTime() <= now.getTime()) return { ok: false, error: new EmailVerificationError("expired", "That code has expired. Ask for a new one.") };
    if (challenge.attempts >= MAX_CODE_ATTEMPTS) return { ok: false, error: new EmailVerificationError("too_many_attempts", "Too many wrong codes. Ask for a new one.") };
    await tx.query("update email_challenges set attempts = attempts + 1 where agent_id = $1", [agentId]);
    const given = Buffer.from(codeHash(agentId, challenge.address, code), "hex");
    const stored = Buffer.from(challenge.code_hash, "hex");
    if (given.length !== stored.length || !timingSafeEqual(given, stored)) {
      const left = MAX_CODE_ATTEMPTS - (challenge.attempts + 1);
      return {
        ok: false,
        error: new EmailVerificationError(
          left > 0 ? "wrong_code" : "too_many_attempts",
          left > 0 ? `That is not the code. ${left} ${left === 1 ? "try" : "tries"} left.` : "That is not the code, and that was the last try. Ask for a new one.",
        ),
      };
    }
    await tx.query(
      `insert into owner_settings (agent_id, notify_email, notify_email_verified_at) values ($1, $2, $3)
       on conflict (agent_id) do update set notify_email = excluded.notify_email, notify_email_verified_at = excluded.notify_email_verified_at, updated_at = excluded.notify_email_verified_at`,
      [agentId, challenge.address, now],
    );
    await tx.query("delete from email_challenges where agent_id = $1", [agentId]);
    return { ok: true, address: challenge.address };
  });
  if (!outcome.ok) {
    const { code: reason } = outcome.error;
    if (reason === "too_many_attempts") log.warn("email_verification.locked", { reason });
    else log.warn("email_verification.failed", { reason });
    throw outcome.error;
  }
  log.info("email_verification.verified", { address: outcome.address });
  return outcome.address;
}

function safeSharedAddress(): string | undefined {
  try {
    return agentEmailAddress();
  } catch {
    return undefined;
  }
}
