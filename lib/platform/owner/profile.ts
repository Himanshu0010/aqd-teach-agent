// What the agent knows about its owner and how to reach them (docs/platform/PERSONAL_LAYER.md, `profile.ts`).
//
// The profile is typed facts that code uses: how to address them, their organisation and role, their time zone and
// language, their working hours and how they like replies. One value per key, replaced and never appended; each carries where
// it came from (the dashboard, or a memory review of something the owner said) and the turn it came from. Free-text rules
// about how they like to work belong in memory preferences, not here.
//
// Every value passes `refusalFor`. A write from a review is held to the same gates as memory: a turn that began before the
// owner's last forget is refused, and so is a value the owner never wrote (profile refuses what memory would only keep
// pending, because a profile value is used directly, to address them and to read their clock).
//
// A change of the time zone (a value, a review's value, or clearing it) also moves the next run of the agent's repeating schedules
// to the same wall time in the new zone, in the same transaction (retime.ts).
//
// Owner settings are how and when the agent reaches the owner. Only the dashboard writes them: they decide where messages go.
import * as v from "valibot";
import { isUuid, NotifyChannel, ProfileKey, WEEKDAYS, type ProfileSource, type Weekday } from "../contracts";
import { inTransaction, type Queryable } from "../db";
import { ownWordsCheck } from "./own-words";
import { cleanText, refusalFor } from "./refusals";
import { retimeSchedules } from "./retime";
import { canonicalZone, zoneFor } from "./time";
import { ETC_OFFSET_MESSAGE, isEtcOffsetZone } from "./zone";
import { recordOwnerTurnSafely } from "./turns";

export const PROFILE_KEYS: readonly ProfileKey[] = ProfileKey.options;

/** The most characters of each key's value (the database allows 120 for all; these are the narrower, per-key bounds). */
export const PROFILE_LIMITS: Readonly<Record<ProfileKey, number>> = Object.freeze({
  address_as: 40,
  organisation: 120,
  role: 60,
  timezone: 40,
  language: 40,
  working_hours: 80,
  reply_style: 80,
});

/** What each key is called where the owner reads it. */
export const PROFILE_LABELS: Readonly<Record<ProfileKey, string>> = Object.freeze({
  address_as: "Call me",
  organisation: "Organisation",
  role: "Role",
  timezone: "Time zone",
  language: "Language",
  working_hours: "Working hours",
  reply_style: "Reply style",
});

export type ProfileErrorCode =
  | "unknown_key"
  | "empty"
  | "too_long"
  | "refused"
  | "invalid_timezone"
  | "invalid_language"
  | "invalid_setting"
  | "email_unverified"
  | "forgotten"
  | "not_own_words";

/** A profile or settings write that was refused. The message is written for the owner and never repeats the value. */
export class ProfileError extends Error {
  override name = "ProfileError";
  constructor(
    readonly code: ProfileErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export type ProfileField = {
  key: ProfileKey;
  value: string;
  source: ProfileSource;
  /** The turn the value came from, until retention deletes the turn. */
  sourceTurnId: string | null;
  updatedAt: Date;
};

type FieldRow = { key: ProfileKey; value: string; source: ProfileSource; source_turn_id: string | null; updated_at: Date };

const toField = (row: FieldRow): ProfileField => ({ key: row.key, value: row.value, source: row.source, sourceTurnId: row.source_turn_id, updatedAt: row.updated_at });
const FIELD_COLUMNS = "key, value, source, source_turn_id, updated_at";
const KEY_ORDER = (a: { key: ProfileKey }, b: { key: ProfileKey }) => PROFILE_KEYS.indexOf(a.key) - PROFILE_KEYS.indexOf(b.key);

// ---------------------------------------------------------------------------------------------------------------
// What each key may hold

/** Words of a sentence about a language that are not part of a language's name ("English please", "speak Arabic"). */
const FILLER = /^(?:please|thanks|thank|always|only|just|prefer|speak|reply|write|use|my|me|is|am)$/i;

/**
 * Whether a text looks like a language's name: one to four words of letters (any script), with an optional qualifier in
 * brackets ("Arabic (Gulf)", "Portuguese", "العربية", "en-GB"), and no digits, links or sentence punctuation.
 */
export function looksLikeLanguage(text: string): boolean {
  const base = text.replace(/\s*\([\p{L}\p{M} -]{2,30}\)\s*$/u, "");
  const word = /^\p{L}[\p{L}\p{M}'’-]*$/u;
  const words = base.split(" ");
  return words.length <= 4 && words.every((w) => w.length >= 2 && word.test(w) && !FILLER.test(w));
}

const characters = (text: string): number => Array.from(text).length;

/**
 * The value as it is stored, or a ProfileError: one clean line within the key's bound, with no secret, hidden character or
 * order to the agent in it, and of the key's shape (a timezone is an IANA name with its capitals put right, a language is
 * a name). A UTC offset such as `GMT+4` is not a time zone here: it ignores daylight saving.
 */
export function normalizeProfileValue(key: string, raw: string): string {
  if (!(PROFILE_KEYS as readonly string[]).includes(key)) throw new ProfileError("unknown_key", `"${key.slice(0, 40)}" is not something the profile holds.`);
  const profileKey = key as ProfileKey;
  const value = cleanText(raw);
  if (value === "") throw new ProfileError("empty", `${PROFILE_LABELS[profileKey]} needs a value. To remove it, clear it.`);
  if (characters(value) > PROFILE_LIMITS[profileKey]) {
    throw new ProfileError("too_long", `${PROFILE_LABELS[profileKey]} can be at most ${PROFILE_LIMITS[profileKey]} characters (this is ${characters(value)}).`);
  }
  const refusal = refusalFor(value);
  if (refusal) throw new ProfileError("refused", `${PROFILE_LABELS[profileKey]}: ${refusal.message}`);
  if (profileKey === "timezone") {
    const zone = canonicalZone(value);
    if (zone === null) {
      throw new ProfileError(
        "invalid_timezone",
        isEtcOffsetZone(value) ? ETC_OFFSET_MESSAGE : "Time zone must be a city or region name such as Asia/Dubai or Europe/London. An offset like GMT+4 is not accepted: it ignores daylight saving.",
      );
    }
    return zone;
  }
  if (profileKey === "language" && !looksLikeLanguage(value)) {
    throw new ProfileError("invalid_language", "Language must be the name of a language, such as English or Arabic.");
  }
  return value;
}

// ---------------------------------------------------------------------------------------------------------------
// Reading and writing fields

/** The profile in key order. Empty when nothing is set. */
export async function getProfileFields(db: Queryable, agentId: string): Promise<ProfileField[]> {
  const { rows } = await db.query<FieldRow>(`select ${FIELD_COLUMNS} from owner_profile_fields where agent_id = $1`, [agentId]);
  return rows.map(toField).sort(KEY_ORDER);
}

/** The zone that applies to this owner: their profile's time zone, else the deployment's default. */
export async function ownerZone(db: Queryable, agentId: string): Promise<string> {
  const { rows } = await db.query<{ value: string }>("select value from owner_profile_fields where agent_id = $1 and key = 'timezone'", [agentId]);
  return zoneFor(rows[0]?.value);
}

export type SetProfileFieldInput = {
  agentId: string;
  key: string;
  value: string;
  source: ProfileSource;
  /**
   * The turn the value came from. Required for `source: 'review'`, which refuses a turn that began before the owner's last
   * forget and a value the owner never wrote in their own words: an address, link or number of someone else's, wording copied from
   * what they were shown, or a value that only what they were shown held (it does not keep it pending: a profile value is used directly).
   */
  turnId?: string;
  /** The owner's account phone, which counts as theirs without their saying so (for the own-words check of a review). */
  phone?: string;
};

/**
 * Sets one profile value: validated, then written in place (one value per key). The same value written again keeps who wrote
 * it and when, unless the owner writes it from the dashboard, which is their word and becomes its source.
 */
export async function setProfileField(db: Queryable, input: SetProfileFieldInput): Promise<ProfileField> {
  const value = normalizeProfileValue(input.key, input.value);
  const key = input.key as ProfileKey;
  if (input.source !== "review") {
    const turnId = input.turnId !== undefined && isUuid(input.turnId) ? input.turnId : null;
    return key === "timezone"
      ? inTransaction(db, async (tx) => {
          const before = await ownerZone(tx, input.agentId);
          const field = await upsertField(tx, input.agentId, key, value, input.source, turnId);
          await retimeIfZoneChanged(tx, input.agentId, before);
          return field;
        })
      : upsertField(db, input.agentId, key, value, input.source, turnId);
  }
  const turnId = input.turnId;
  if (turnId === undefined || !isUuid(turnId)) throw new ProfileError("not_own_words", "A profile value from a review needs the turn it came from.");
  // The checks and the write are one unit under a lock on the agent's row. A forget updates that row, so it waits for a write
  // that is under way (which then lands before it and is cleared with the rest), and a write that begins after it reads the new
  // `forgot_at` and is refused: without the lock a review whose turn was checked a moment before the forget could still write
  // what the owner had just asked the agent to forget.
  return inTransaction(db, async (tx) => {
    const locked = await tx.query("select 1 from personal_agents where id = $1 for no key update", [input.agentId]);
    if (locked.rowCount !== 1) throw new ProfileError("not_own_words", "A profile value from a review needs a turn of this owner.");
    const { rows } = await tx.query<{ stale: boolean }>(
      `select (a.forgot_at is not null and t.created_at <= a.forgot_at) as stale
       from owner_turns t join personal_agents a on a.id = t.agent_id where t.id = $1 and t.agent_id = $2`,
      [turnId, input.agentId],
    );
    if (!rows[0]) throw new ProfileError("not_own_words", "A profile value from a review needs a turn of this owner.");
    if (rows[0].stale) throw new ProfileError("forgotten", "That was said before the owner asked to be forgotten, so it is not kept.");
    // A zone is the owner's when they named its city ("Dubai" for Asia/Dubai), so that is what must not come only from the page.
    const named = key === "timezone" ? (value.split("/").pop() ?? value).replace(/_/g, " ") : value;
    if ((await ownWordsCheck(tx, input.agentId, value, { turnId, shownOnly: named, ...(input.phone === undefined ? {} : { phone: input.phone }) })) !== "ok") {
      throw new ProfileError("not_own_words", `${PROFILE_LABELS[key]} has an address, link or number, or wording, that the owner did not write themselves, so it is not kept.`);
    }
    const before = key === "timezone" ? await ownerZone(tx, input.agentId) : null;
    const field = await upsertField(tx, input.agentId, key, value, "review", turnId);
    if (before !== null) await retimeIfZoneChanged(tx, input.agentId, before);
    return field;
  });
}

/**
 * After a write that may have changed the owner's zone: when it did, the agent's repeating schedules move to the same wall time in
 * the new one. `before` is the zone read in the same transaction before the write, so a change that is not one (the same value, or
 * the same zone written in another case) moves nothing.
 */
export async function retimeIfZoneChanged(tx: Queryable, agentId: string, before: string): Promise<void> {
  const zone = await ownerZone(tx, agentId);
  if (zone !== before) await retimeSchedules(tx, { agentId, zone, weekend: (await getOwnerSettings(tx, agentId)).weekend });
}

async function upsertField(db: Queryable, agentId: string, key: ProfileKey, value: string, source: ProfileSource, turnId: string | null): Promise<ProfileField> {
  const { rows } = await db.query<FieldRow>(
    `insert into owner_profile_fields (agent_id, key, value, source, source_turn_id) values ($1, $2, $3, $4, $5)
     on conflict (agent_id, key) do update set value = excluded.value, source = excluded.source, source_turn_id = excluded.source_turn_id, updated_at = now()
     where owner_profile_fields.value is distinct from excluded.value or excluded.source = 'dashboard'
     returning ${FIELD_COLUMNS}`,
    [agentId, key, value, source, turnId],
  );
  if (rows[0]) return toField(rows[0]);
  // The same value from a review: nothing changed, so it keeps its source and its time.
  const existing = await db.query<FieldRow>(`select ${FIELD_COLUMNS} from owner_profile_fields where agent_id = $1 and key = $2`, [agentId, key]);
  return toField(existing.rows[0]!);
}

/** Removes one profile value. False when it was not set. */
export async function clearProfileField(db: Queryable, agentId: string, key: string): Promise<boolean> {
  if (!(PROFILE_KEYS as readonly string[]).includes(key)) throw new ProfileError("unknown_key", `"${key.slice(0, 40)}" is not something the profile holds.`);
  return inTransaction(db, async (tx) => {
    const before = key === "timezone" ? await ownerZone(tx, agentId) : null;
    const { rowCount } = await tx.query("delete from owner_profile_fields where agent_id = $1 and key = $2", [agentId, key]);
    // Without a zone of their own the owner is read in the deployment's default, which is a change too.
    if (before !== null) await retimeIfZoneChanged(tx, agentId, before);
    return rowCount === 1;
  });
}

/**
 * The owner's dashboard edit of their profile: each key is a new value, or null to clear it. Everything is validated before
 * anything is written, so one bad value changes nothing. The values are written in one transaction with a `profile` turn
 * whose words are the new values (best-effort: a failure to log the turn does not fail the edit), and each value is
 * linked to that turn.
 */
export async function updateProfileFromDashboard(db: Queryable, agentId: string, changes: Readonly<Partial<Record<ProfileKey, string | null>>>): Promise<ProfileField[]> {
  const sets: [ProfileKey, string][] = [];
  const clears: ProfileKey[] = [];
  for (const [key, raw] of Object.entries(changes)) {
    if (raw === undefined) continue;
    if (raw === null) {
      if (!(PROFILE_KEYS as readonly string[]).includes(key)) throw new ProfileError("unknown_key", `"${key.slice(0, 40)}" is not something the profile holds.`);
      clears.push(key as ProfileKey);
    } else {
      sets.push([key as ProfileKey, normalizeProfileValue(key, raw)]);
    }
  }
  sets.sort((a, b) => PROFILE_KEYS.indexOf(a[0]) - PROFILE_KEYS.indexOf(b[0]));
  return inTransaction(db, async (tx) => {
    // Only what actually changes is said to have changed: saving the form again with the same values is not a new thing the owner said.
    const current = new Map((await getProfileFields(tx, agentId)).map((field) => [field.key, field.value] as const));
    const changedSets = sets.filter(([key, value]) => current.get(key) !== value);
    const changedClears = clears.filter((key) => current.has(key));
    const zoneBefore = changedSets.some(([key]) => key === "timezone") || changedClears.includes("timezone") ? await ownerZone(tx, agentId) : null;
    if (changedSets.length > 0 || changedClears.length > 0) {
      const words = [
        ...changedSets.map(([key, value]) => `${PROFILE_LABELS[key]}: ${value}`),
        ...changedClears.map((key) => `${PROFILE_LABELS[key]}: cleared`),
      ].join("\n");
      const turn = await recordOwnerTurnSafely(tx, { agentId, channel: "dashboard", kind: "profile", ownerText: words });
      for (const [key, value] of changedSets) await upsertField(tx, agentId, key, value, "dashboard", turn?.id ?? null);
      for (const key of changedClears) await tx.query("delete from owner_profile_fields where agent_id = $1 and key = $2", [agentId, key]);
      if (zoneBefore !== null) await retimeIfZoneChanged(tx, agentId, zoneBefore);
    }
    return getProfileFields(tx, agentId);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Settings: how and when to reach the owner

export type OwnerSettings = {
  notifyChannel: NotifyChannel;
  notifyEmail: string | null;
  /** The address was proved with a code (that arrives with the notices update; until then it is always false). */
  notifyEmailVerified: boolean;
  /** Minutes since local midnight: no unrequested message goes out from `quietStart` to `quietEnd`. */
  quietStart: number;
  quietEnd: number;
  weekend: Weekday[];
  /** Most unrequested messages in one local day (0 turns them all off). */
  dailyCap: number;
};

export const DEFAULT_SETTINGS: Readonly<OwnerSettings> = Object.freeze({
  notifyChannel: "whatsapp",
  notifyEmail: null,
  notifyEmailVerified: false,
  quietStart: 1260,
  quietEnd: 540,
  weekend: ["sat", "sun"] as Weekday[],
  dailyCap: 6,
});

export const MAX_DAILY_CAP = 20;

type SettingsRow = {
  notify_channel: NotifyChannel;
  notify_email: string | null;
  verified: boolean;
  quiet_start: number;
  quiet_end: number;
  weekend: Weekday[];
  daily_cap: number;
};

const toSettings = (row: SettingsRow): OwnerSettings => ({
  notifyChannel: row.notify_channel,
  notifyEmail: row.notify_email,
  notifyEmailVerified: row.verified,
  quietStart: row.quiet_start,
  quietEnd: row.quiet_end,
  weekend: [...row.weekend].sort((a, b) => WEEKDAYS.indexOf(a) - WEEKDAYS.indexOf(b)),
  dailyCap: row.daily_cap,
});

const SETTINGS_COLUMNS = "notify_channel, notify_email, notify_email_verified_at is not null as verified, quiet_start, quiet_end, weekend, daily_cap";

/** The owner's settings, or the defaults when they have never changed them (nothing is stored until they do). */
export async function getOwnerSettings(db: Queryable, agentId: string): Promise<OwnerSettings> {
  const { rows } = await db.query<SettingsRow>(`select ${SETTINGS_COLUMNS} from owner_settings where agent_id = $1`, [agentId]);
  return rows[0] ? toSettings(rows[0]) : { ...DEFAULT_SETTINGS, weekend: [...DEFAULT_SETTINGS.weekend] };
}

export type SettingsPatch = Partial<Pick<OwnerSettings, "notifyChannel" | "quietStart" | "quietEnd" | "weekend" | "dailyCap">>;

const Minutes = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(1439));
const SettingsSchema = v.object({
  notifyChannel: v.optional(NotifyChannel),
  quietStart: v.optional(Minutes),
  quietEnd: v.optional(Minutes),
  weekend: v.optional(v.pipe(v.array(v.picklist(WEEKDAYS)), v.maxLength(7))),
  dailyCap: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(MAX_DAILY_CAP))),
});

/**
 * Changes the owner's settings, validated. Only the dashboard calls this. Choosing `email` needs an address the owner has
 * verified: until verification exists, that is refused with a clear message.
 */
export async function updateOwnerSettings(db: Queryable, agentId: string, patch: SettingsPatch): Promise<OwnerSettings> {
  const parsed = v.safeParse(SettingsSchema, patch);
  if (!parsed.success) throw new ProfileError("invalid_setting", "One of the notification settings is not valid.");
  const next = parsed.output;
  return inTransaction(db, async (tx) => {
    await tx.query("insert into owner_settings (agent_id) values ($1) on conflict (agent_id) do nothing", [agentId]);
    if (next.notifyChannel === "email") {
      const verified = await tx.query("select 1 from owner_settings where agent_id = $1 and notify_email is not null and notify_email_verified_at is not null for update", [agentId]);
      if (verified.rowCount !== 1) {
        throw new ProfileError("email_unverified", "Email notices need an email address you have verified. Verify one in the Updates tab first, or choose WhatsApp or none.");
      }
    }
    const weekend = next.weekend === undefined ? null : [...new Set(next.weekend)].sort((a, b) => WEEKDAYS.indexOf(a) - WEEKDAYS.indexOf(b));
    const before = weekend === null ? null : (await getOwnerSettings(tx, agentId)).weekend;
    const { rows } = await tx.query<SettingsRow>(
      `update owner_settings set
         notify_channel = coalesce($2, notify_channel), quiet_start = coalesce($3, quiet_start), quiet_end = coalesce($4, quiet_end),
         weekend = coalesce($5::text[], weekend), daily_cap = coalesce($6, daily_cap), updated_at = now()
       where agent_id = $1 returning ${SETTINGS_COLUMNS}`,
      [agentId, next.notifyChannel ?? null, next.quietStart ?? null, next.quietEnd ?? null, weekend, next.dailyCap ?? null],
    );
    const settings = toSettings(rows[0]!);
    // The weekdays schedules and the weekly review were worked out under the weekend the owner had. A stored next time stays on the old
    // weekend's working days until it has fired once (the sweep works the next one out from the weekend it finds then), so a digest would
    // still arrive on a day just marked as weekend. Move them now, in this transaction, as a change of zone does.
    if (before !== null && before.join() !== settings.weekend.join()) {
      await retimeSchedules(tx, { agentId, zone: await ownerZone(tx, agentId), weekend: settings.weekend });
    }
    return settings;
  });
}
