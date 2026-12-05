// Data connections (Composio Connect for Gmail, or an import). A connection supplies evidence for research; revoking
// one stops new reads at once.
import * as v from "valibot";
import { audit } from "./audit";
import { ConnectionStatus, ConnectionVendor, EmailAddress, isUuid } from "./contracts";
import { inTransaction, type Queryable } from "./db";
import { cancelJobs } from "./jobs";

export class ConnectionNotFoundError extends Error {
  override name = "ConnectionNotFoundError";
  constructor() {
    super("Connection not found.");
  }
}

/** The connection is in a state that does not allow the change, for example activating a revoked connection. */
export class ConnectionStateError extends Error {
  override name = "ConnectionStateError";
}

export type Connection = {
  id: string;
  agentId: string;
  vendor: ConnectionVendor;
  accountLabel: string;
  mailbox: string | null;
  status: ConnectionStatus;
  scope: Record<string, unknown>;
  /** Names the environment variable or encrypted entry that holds the credential. Never the credential itself. */
  secretRef: string | null;
  createdAt: Date;
  updatedAt: Date;
  revokedAt: Date | null;
};

type ConnectionRow = {
  id: string;
  agent_id: string;
  vendor: ConnectionVendor;
  account_label: string;
  mailbox: string | null;
  status: ConnectionStatus;
  scope: Record<string, unknown>;
  secret_ref: string | null;
  created_at: Date;
  updated_at: Date;
  revoked_at: Date | null;
};

function toConnection(row: ConnectionRow): Connection {
  return {
    id: row.id,
    agentId: row.agent_id,
    vendor: row.vendor,
    accountLabel: row.account_label,
    mailbox: row.mailbox,
    status: row.status,
    scope: row.scope,
    secretRef: row.secret_ref,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revokedAt: row.revoked_at,
  };
}

const AccountLabel = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120));
// A reference is a name or an opaque handle: no whitespace, quotes, or anything else a pasted credential would carry.
const SecretRef = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_.:/-]{1,200}$/, "A secret reference must be a name of up to 200 letters, digits, and _ . : / - characters."));

const NewConnection = v.strictObject({
  vendor: ConnectionVendor,
  accountLabel: AccountLabel,
  mailbox: v.optional(EmailAddress),
  scope: v.optional(v.record(v.string(), v.unknown()), {}),
  secretRef: v.optional(SecretRef),
});
export type NewConnection = v.InferInput<typeof NewConnection>;

const Activation = v.strictObject({ accountLabel: AccountLabel, mailbox: v.nullable(EmailAddress) });

/** Starts a connection as `pending`; it becomes usable when the vendor link completes and it is activated. */
export async function createConnection(db: Queryable, agentId: string, input: NewConnection, actor: string): Promise<Connection> {
  const { vendor, accountLabel, mailbox, scope, secretRef } = v.parse(NewConnection, input);
  return inTransaction(db, async (tx) => {
    const { rows } = await tx.query<ConnectionRow>(
      `insert into connections (agent_id, vendor, account_label, mailbox, scope, secret_ref)
       values ($1, $2, $3, $4, $5::jsonb, $6) returning *`,
      [agentId, vendor, accountLabel, mailbox ?? null, JSON.stringify(scope), secretRef ?? null],
    );
    const connection = toConnection(rows[0]!);
    await audit(tx, { agentId, actor, operation: "connection.create", target: connection.id, detail: { vendor } });
    return connection;
  });
}

export async function getConnection(db: Queryable, agentId: string, connectionId: string): Promise<Connection | null> {
  if (!isUuid(connectionId)) return null;
  const { rows } = await db.query<ConnectionRow>("select * from connections where id = $1 and agent_id = $2", [connectionId, agentId]);
  return rows[0] ? toConnection(rows[0]) : null;
}

/** Every connection of the agent, newest first, revoked ones included. */
export async function listConnections(db: Queryable, agentId: string): Promise<Connection[]> {
  const { rows } = await db.query<ConnectionRow>("select * from connections where agent_id = $1 order by created_at desc, id", [agentId]);
  return rows.map(toConnection);
}

/**
 * Marks a connection `active` and records the account it resolved to. Also refreshes the label and mailbox of an
 * active connection. A revoked connection stays revoked; connect again instead.
 */
export async function activateConnection(
  db: Queryable,
  agentId: string,
  connectionId: string,
  account: { accountLabel: string; mailbox: string | null },
  actor: string,
): Promise<Connection> {
  const { accountLabel, mailbox } = v.parse(Activation, account);
  if (!isUuid(connectionId)) throw new ConnectionNotFoundError();
  return inTransaction(db, async (tx) => {
    const { rows } = await tx.query<ConnectionRow>(
      `update connections set status = 'active', account_label = $3, mailbox = $4, updated_at = now()
       where id = $1 and agent_id = $2 and status in ('pending', 'active') returning *`,
      [connectionId, agentId, accountLabel, mailbox],
    );
    if (!rows[0]) {
      const existing = await getConnection(tx, agentId, connectionId);
      if (!existing) throw new ConnectionNotFoundError();
      throw new ConnectionStateError("A revoked connection cannot be activated again; connect the account again.");
    }
    const connection = toConnection(rows[0]);
    await audit(tx, { agentId, actor, operation: "connection.activate", target: connectionId, detail: { vendor: connection.vendor, mailbox } });
    return connection;
  });
}

/**
 * Revokes a connection and, in the same transaction, cancels the queued and leased `research.acquire` jobs of research
 * runs that read through it, so no further read starts. Returns the connection and the ids of those runs, which the
 * caller must settle (their jobs will never finish). Revoking an already revoked connection changes nothing.
 */
export async function revokeConnection(
  db: Queryable,
  agentId: string,
  connectionId: string,
  actor: string,
): Promise<{ connection: Connection; cancelledRunIds: string[] }> {
  if (!isUuid(connectionId)) throw new ConnectionNotFoundError();
  return inTransaction(db, async (tx) => {
    const { rows } = await tx.query<ConnectionRow>(
      `update connections set status = 'revoked', revoked_at = now(), updated_at = now()
       where id = $1 and agent_id = $2 and status <> 'revoked' returning *`,
      [connectionId, agentId],
    );
    if (!rows[0]) {
      const existing = await getConnection(tx, agentId, connectionId);
      if (!existing) throw new ConnectionNotFoundError();
      return { connection: existing, cancelledRunIds: [] };
    }
    const reading = await tx.query<{ id: string }>(
      `select job.id from jobs job
       where job.agent_id = $1 and job.kind = 'research.acquire' and job.status in ('queued', 'leased')
         and exists (
           select 1 from research_runs run
           join evidence_sources source on source.skill_id = run.skill_id and source.agent_id = run.agent_id
           where run.agent_id = job.agent_id and run.id::text = job.payload ->> 'runId' and source.connection_id = $2
         )`,
      [agentId, connectionId],
    );
    const cancelled = reading.rows.length === 0 ? [] : await cancelJobs(tx, { jobIds: reading.rows.map((job) => job.id) });
    const cancelledRunIds = cancelled.map((job) => (job.payload as { runId: string }).runId);
    await audit(tx, {
      agentId,
      actor,
      operation: "connection.revoke",
      target: connectionId,
      detail: { vendor: rows[0].vendor, cancelledJobs: cancelled.length },
    });
    return { connection: toConnection(rows[0]), cancelledRunIds };
  });
}
