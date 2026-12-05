import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { RUNS_DIR } from "./store";

export type AuthUser = { id: string; phone: string };
type StoredUser = AuthUser & { salt: string; passwordHash: string };
type Session = { userId: string; expiresAt: number };
type AuthData = { users: StoredUser[]; sessions: Record<string, Session>; attempts: Record<string, number[]> };
const scrypt = promisify(scryptCallback);
const directory = path.join(RUNS_DIR, ".auth");
const database = path.join(directory, "auth.json");
export const credentialsPath = path.join(directory, "test-user-credentials.json");
const lockPath = path.join(directory, ".lock");
const cookieName = "aqd_session";
const sessionSeconds = 7 * 24 * 60 * 60;
const windowMs = 15 * 60 * 1000;
const maxAccountAttempts = 5;
const maxGlobalAttempts = 100;
const emptyData = (): AuthData => ({ users: [], sessions: {}, attempts: {} });

export function canonicalizePhone(input: string): string | null {
  const phone = input.trim().replace(/ /g, "");
  return /^\+[1-9]\d{1,14}$/.test(phone) ? phone : null;
}

async function ensureDirectory() {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}

async function readData(): Promise<AuthData> {
  try {
    const data = JSON.parse(await readFile(database, "utf8")) as AuthData;
    if (!Array.isArray(data.users) || !data.sessions || !data.attempts) throw new Error("Invalid auth data");
    return data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyData();
    throw error;
  }
}

async function saveData(data: AuthData) {
  const temporary = path.join(directory, `.auth-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    await rename(temporary, database);
  } finally {
    await rm(temporary, { force: true });
  }
}

// Serialize updates across local server processes. A lock left by a crashed process
// can be recovered after two minutes; no expensive password hashing holds it.
async function withLock<T>(operation: () => Promise<T>): Promise<T> {
  await ensureDirectory();
  const deadline = Date.now() + 10_000;
  while (true) {
    try {
      await mkdir(lockPath, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (Date.now() - (await stat(lockPath)).mtimeMs > 120_000) await rm(lockPath, { recursive: true, force: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      if (Date.now() >= deadline) throw new Error("Auth storage is busy");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  try { return await operation(); } finally { await rm(lockPath, { recursive: true, force: true }); }
}

async function hashPassword(password: string, salt: string) {
  return (await scrypt(password, Buffer.from(salt, "hex"), 64)) as Buffer;
}
function digest(value: string) { return createHash("sha256").update(value).digest("hex"); }
function tokenFromRequest(req: Request): string | null {
  const matches = (req.headers.get("cookie") ?? "").split(";").map((part) => part.trim()).filter((part) => part.startsWith(`${cookieName}=`));
  if (matches.length !== 1) return null;
  const token = matches[0].slice(cookieName.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}

export function isSameOriginMutation(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin || req.headers.get("sec-fetch-site") === "cross-site") return false;
  const url = new URL(req.url);
  const host = req.headers.get("host") ?? url.host;
  // Next's loopback server can normalize req.url to localhost even when Host is 127.0.0.1.
  return origin === `${url.protocol}//${host}`;
}

export function sessionCookie(token: string, req: Request, clear = false): string {
  const secure = new URL(req.url).protocol === "https:" || process.env.NODE_ENV === "production";
  return `${cookieName}=${clear ? "" : token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${clear ? 0 : sessionSeconds}${secure ? "; Secure" : ""}`;
}

export async function getCurrentUser(req: Request): Promise<AuthUser | null> {
  const token = tokenFromRequest(req);
  if (!token) return null;
  const data = await readData();
  const session = data.sessions[digest(token)];
  if (!session || session.expiresAt <= Date.now()) return null;
  const user = data.users.find((entry) => entry.id === session.userId);
  return user ? { id: user.id, phone: user.phone } : null;
}

export async function findUserByPhone(input: string): Promise<AuthUser | null> {
  const phone = canonicalizePhone(input);
  if (!phone) return null;
  const user = (await readData()).users.find((entry) => entry.phone === phone);
  return user ? { id: user.id, phone: user.phone } : null;
}

/** The account with this id (a personal agent's `owner_id`), or null. For work that has the agent and needs the person's phone. */
export async function findUserById(id: string): Promise<AuthUser | null> {
  const user = (await readData()).users.find((entry) => entry.id === id);
  return user ? { id: user.id, phone: user.phone } : null;
}

export async function listWhatsAppPhones(): Promise<string[]> {
  return (await readData()).users.map(({ phone }) => phone);
}

export async function login(phoneInput: string, password: string): Promise<
  | { status: "ok"; user: AuthUser; token: string }
  | { status: "invalid" }
  | { status: "unconfigured" }
  | { status: "limited" }
> {
  const phone = canonicalizePhone(phoneInput);
  const rateKey = `phone:${digest(phone ?? "invalid")}`;
  const result = await withLock(async () => {
    const data = await readData();
    if (!data.users.length) return { status: "unconfigured" as const };
    const now = Date.now();
    for (const key of Object.keys(data.attempts)) {
      data.attempts[key] = data.attempts[key].filter((time) => time > now - windowMs);
      if (!data.attempts[key].length) delete data.attempts[key];
    }
    const account = data.attempts[rateKey] ?? [];
    const global = data.attempts.global ?? [];
    if (account.length >= maxAccountAttempts || global.length >= maxGlobalAttempts) return { status: "limited" as const };
    data.attempts[rateKey] = [...account, now];
    data.attempts.global = [...global, now];
    await saveData(data);
    return { status: "check" as const, user: data.users.find((entry) => entry.phone === phone) };
  });
  if (result.status !== "check") return result;
  // Unknown accounts perform the same expensive operation as known accounts.
  const actual = await hashPassword(password, result.user?.salt ?? "00000000000000000000000000000000");
  const expected = Buffer.from(result.user?.passwordHash ?? "00".repeat(64), "hex");
  if (!result.user || expected.length !== actual.length || !timingSafeEqual(expected, actual)) return { status: "invalid" };
  const verifiedUser = result.user;
  return withLock(async () => {
    const data = await readData();
    const user = data.users.find((entry) => entry.id === verifiedUser.id && entry.passwordHash === verifiedUser.passwordHash && entry.salt === verifiedUser.salt);
    if (!user) return { status: "invalid" as const };
    const now = Date.now();
    for (const [key, session] of Object.entries(data.sessions)) if (session.expiresAt <= now) delete data.sessions[key];
    delete data.attempts[rateKey];
    const token = randomBytes(32).toString("base64url");
    data.sessions[digest(token)] = { userId: user.id, expiresAt: now + sessionSeconds * 1000 };
    await saveData(data);
    return { status: "ok" as const, user: { id: user.id, phone: user.phone }, token };
  });
}

export async function revokeSession(req: Request): Promise<void> {
  const token = tokenFromRequest(req);
  if (!token) return;
  await withLock(async () => {
    const data = await readData();
    delete data.sessions[digest(token)];
    await saveData(data);
  });
}

export async function provisionTestUsers(numbers: string[]): Promise<void> {
  const [first, ...remaining] = numbers.map(canonicalizePhone);
  if (!first || remaining.some((phone) => !phone)) throw new Error("Supply phone numbers in international format.");
  const phones = [...new Set([first, ...remaining.filter((phone) => phone !== null)])];
  const credentials = phones.map((phone) => ({ phone, password: randomBytes(32).toString("base64url") }));
  const users = await Promise.all(credentials.map(async ({ phone, password }) => {
    const salt = randomBytes(16).toString("hex");
    return { id: randomUUID(), phone, salt, passwordHash: (await hashPassword(password, salt)).toString("hex") };
  }));
  await withLock(async () => {
    const existing = await readData();
    if (existing.users.length) throw new Error("Users already exist; provisioning will not replace them.");
    // Exclusive creation avoids silently replacing credentials from a previous run.
    const file = await open(credentialsPath, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(credentials, null, 2) + "\n");
      await file.close();
      await saveData({ users, sessions: {}, attempts: {} });
    } catch (error) {
      await file.close().catch(() => {});
      await rm(credentialsPath, { force: true });
      throw error;
    }
  });
}
