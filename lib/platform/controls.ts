// Platform-wide operator controls. The outbound stop is the global kill switch for every send.
import { audit } from "./audit";
import { outboundDisabledByEnv } from "./config";
import { inTransaction, type Queryable } from "./db";

const OUTBOUND_DISABLED = "outbound_disabled";

/**
 * True when sends are stopped globally: AQD_OUTBOUND_DISABLED is set, or the database control is on.
 * Fails closed: an invalid environment value or a missing or non-boolean control throws instead of allowing sends.
 */
export async function isOutboundDisabled(db: Queryable): Promise<boolean> {
  if (outboundDisabledByEnv()) return true;
  const { rows } = await db.query<{ value: unknown }>("select value from platform_controls where key = $1", [OUTBOUND_DISABLED]);
  return controlValue(rows[0]?.value);
}

/** Turns the database outbound stop on or off and audits who did it. The environment stop is unaffected. */
export async function setOutboundDisabled(db: Queryable, value: boolean, actor: string): Promise<void> {
  await inTransaction(db, async (tx) => {
    const { rows } = await tx.query<{ value: unknown }>("select value from platform_controls where key = $1 for update", [OUTBOUND_DISABLED]);
    // A corrupt value must stay repairable, so it is audited as null rather than rejected.
    const previous = typeof rows[0]?.value === "boolean" ? rows[0].value : null;
    await tx.query(
      "insert into platform_controls (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value",
      [OUTBOUND_DISABLED, JSON.stringify(value)],
    );
    await audit(tx, { agentId: null, actor, operation: "controls.outbound_disabled", target: OUTBOUND_DISABLED, detail: { from: previous, to: value } });
  });
}

function controlValue(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error(`platform_controls.${OUTBOUND_DISABLED} is missing or not a boolean; refusing to assume sends are allowed.`);
  return value;
}
