"use client";

import { useState, type FormEvent } from "react";
import { useAgentRequest } from "./api-context";
import { formatDateTime } from "./format";
import { useAction } from "./hooks";
import { codeProblem, emailProblem } from "./updates-format";
import type { EmailChallengeView, ChannelStatusView } from "@/lib/platform/owner/updates-view";
import type { ProfileView } from "@/lib/platform/views";
import styles from "./agent.module.css";

/**
 * Proving an email address is yours before the agent writes to it: you give the address, the agent sends it a six-digit code, and you type the
 * code here. Only then can email be chosen as the channel (in the You tab). The code is the one message the agent sends to an address that is
 * not proved yet. It works for 15 minutes, and at most three are sent an hour.
 */
export default function EmailVerification({ status, onChanged }: { status: ChannelStatusView; onChanged: () => void }) {
  const api = useAgentRequest();
  const ask = useAction();
  const verify = useAction();
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [asked, setAsked] = useState<EmailChallengeView>();
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  // A code that is waiting (asked for earlier, or on another device) is one to type, whichever page asked for it.
  const waiting = asked ?? (status.pendingEmail === null ? undefined : { address: status.pendingEmail.address, expiresAt: status.pendingEmail.expiresAt, sendsLeft: 0 });

  async function requestCode(event: FormEvent) {
    event.preventDefault();
    const found = emailProblem(address);
    setProblem(found);
    if (found !== null) return;
    setDone(false);
    const started = await ask.run(() => api<EmailChallengeView>("/api/agent/profile/email", { method: "POST", json: { address: address.trim() } }));
    if (started) {
      setAsked(started);
      setCode("");
      onChanged();
    }
  }

  async function confirm(event: FormEvent) {
    event.preventDefault();
    const found = codeProblem(code);
    setProblem(found);
    if (found !== null) return;
    const view = await verify.run(() => api<ProfileView>("/api/agent/profile/email/verify", { method: "POST", json: { code: code.trim() } }));
    if (view) {
      setAsked(undefined);
      setAddress("");
      setCode("");
      setDone(true);
      onChanged();
    }
  }

  return (
    <div className={styles.form}>
      <p className={styles.muted}>
        {status.verifiedEmail === null
          ? "You have not verified an email address."
          : `Verified: ${status.verifiedEmail}. Choose email as your channel in the You tab. To use another address, verify it here.`}
      </p>
      {done && <p className="notice ok" role="status">Verified. You can now choose email in the You tab.</p>}
      <form className={styles.form} onSubmit={(event) => void requestCode(event)} noValidate aria-label="Verify an email address">
        <div className={styles.fieldGroup}>
          <label htmlFor="verify-address">Email address to verify</label>
          <input id="verify-address" className="input" type="email" value={address} placeholder="you@yourcompany.com" onChange={(event) => setAddress(event.target.value)} />
          <p className={styles.hint}>The agent sends a six-digit code to this address and to no other.</p>
        </div>
        <div className={styles.actions}>
          <button className="btn secondary" type="submit" disabled={ask.busy}>{ask.busy ? "Sending…" : waiting ? "Send a new code" : "Send a code"}</button>
        </div>
        {ask.error && <p className="notice bad" role="alert">{ask.error}</p>}
      </form>
      {waiting && (
        <form className={styles.form} onSubmit={(event) => void confirm(event)} noValidate aria-label="Enter the code">
          <div className={styles.fieldGroup}>
            <label htmlFor="verify-code">The code sent to {waiting.address}</label>
            <input id="verify-code" className="input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} placeholder="123456" onChange={(event) => setCode(event.target.value)} />
            <p className={styles.hint}>It works until {formatDateTime(waiting.expiresAt)}. Five wrong tries use it up.</p>
          </div>
          <div className={styles.actions}>
            <button className="btn" type="submit" disabled={verify.busy}>{verify.busy ? "Checking…" : "Verify"}</button>
          </div>
          {verify.error && <p className="notice bad" role="alert">{verify.error}</p>}
        </form>
      )}
      {problem && <p className="notice warn" role="alert">{problem}</p>}
    </div>
  );
}
