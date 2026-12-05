// One connection. GET refreshes it: it asks Gmail through the allowlisted Composio client who is connected
// (GMAIL_GET_PROFILE) and, for a pending connection whose account is connected, activates it with the mailbox Composio
// reports, never one from the request, and only for a person the operator approved and only when no other person has
// connected that mailbox before. DELETE revokes it and stops the research runs that were reading through it.
import * as v from "valibot";
import { ApiError, composioClient, json, requireGmailOwner, withOwner } from "@/lib/platform/api";
import { EmailAddress } from "@/lib/platform/contracts";
import { activateConnection, ConnectionNotFoundError, getConnection, revokeConnection } from "@/lib/platform/connections";
import { withTransaction } from "@/lib/platform/db";
import { settleRevokedRuns } from "@/lib/platform/research";
import { assertGmailBindable, assertMailboxUnclaimed, ComposioGmailSource, GmailAccessError } from "@/lib/platform/sources/gmail";
import { connectionView, type ConnectionRefreshResponse, type ConnectionRevokeResponse } from "@/lib/platform/views";

export const runtime = "nodejs";

const MAX_LABEL = 120;

export async function GET(req: Request, ctx: RouteContext<"/api/agent/connections/[id]">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent, actor, user }) => {
    const connection = await getConnection(db, agent.id, id);
    if (connection === null) throw new ConnectionNotFoundError();
    // Nothing to ask Composio about a revoked connection or an import.
    if (connection.vendor !== "composio_connect" || connection.status === "revoked") {
      return json({ connection: connectionView(connection), connected: false } satisfies ConnectionRefreshResponse);
    }
    // Finishing the link binds the deployment's one Gmail account to this person, so only an approved person may.
    if (connection.status === "pending") requireGmailOwner(user);

    let reported: string;
    try {
      reported = (await new ComposioGmailSource(composioClient()).profile()).emailAddress;
    } catch (error) {
      // Composio has no connected Gmail account (yet): the owner has not finished the link, or the grant is gone.
      if (error instanceof GmailAccessError) return json({ connection: connectionView(connection), connected: false } satisfies ConnectionRefreshResponse);
      throw error;
    }
    const mailbox = v.safeParse(EmailAddress, reported);
    if (!mailbox.success) throw new ApiError(502, "composio_unavailable", "Gmail reported an account address that cannot be used. Try again.");

    if (connection.status === "active") {
      // The mailbox the owner approved is the only one that may be read; a different account behind the key is not it.
      if (connection.mailbox !== mailbox.output) {
        throw new ApiError(409, "mailbox_changed", "The Gmail account behind this connection changed. Revoke the connection and connect it again.");
      }
      return json({ connection: connectionView(connection), connected: true } satisfies ConnectionRefreshResponse);
    }

    // The one-active-Gmail rule is checked and the activation written under one lock, so two owners cannot both pass it.
    const activated = await withTransaction(db, async (tx) => {
      await tx.query("select pg_advisory_xact_lock(hashtextextended('aqd.platform.gmail.activate', 0))");
      await assertGmailBindable(tx, connection.id);
      await assertMailboxUnclaimed(tx, agent.id, mailbox.output);
      return activateConnection(tx, agent.id, connection.id, { accountLabel: mailbox.output.slice(0, MAX_LABEL), mailbox: mailbox.output }, actor);
    });
    return json({ connection: connectionView(activated), connected: true } satisfies ConnectionRefreshResponse);
  });
}

export async function DELETE(req: Request, ctx: RouteContext<"/api/agent/connections/[id]">) {
  const { id } = await ctx.params;
  return withOwner(req, async ({ db, agent, actor }) => {
    const { connection, cancelledRunIds } = await revokeConnection(db, agent.id, id, actor);
    const settledRuns = await settleRevokedRuns(db, agent.id, cancelledRunIds, actor);
    return json({ connection: connectionView(connection), settledRuns } satisfies ConnectionRevokeResponse);
  });
}
