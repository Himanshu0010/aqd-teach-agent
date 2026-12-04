"use client";

import { useState, type FormEvent } from "react";
import "./auth.css";

type User = { id: string; phone: string };
export default function LoginPanel({ onLogin }: { onLogin: (user: User) => void }) {
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError("");
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ phone, password }),
      });
      const data = await response.json();
      if (!response.ok) { setError(data.error || "Could not sign in."); return; }
      setPassword("");
      onLogin(data.user);
    } catch { setError("Could not reach the server. Please try again."); }
    finally { setPending(false); }
  }

  return <main className="auth-panel" aria-labelledby="auth-title">
    <div className="auth-brand"><span className="brand-mark" aria-hidden="true">T</span> Teach Agent</div>
    <h1 id="auth-title">Sign in</h1>
    <p>Enter your phone number and password to continue.</p>
    <form onSubmit={submit}>
      <label htmlFor="auth-phone">Phone number</label>
      <input id="auth-phone" type="tel" autoComplete="username" placeholder="+1 202 555 0100" value={phone} onChange={(event) => setPhone(event.target.value)} required />
      <label htmlFor="auth-password">Password</label>
      <input id="auth-password" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required />
      {error && <p className="auth-error" role="alert">{error}</p>}
      <button className="btn" type="submit" disabled={pending}>{pending ? "Signing in…" : "Sign in"}</button>
    </form>
  </main>;
}
