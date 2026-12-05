// Data connections. Gmail is off unless the operator approved the person (AQD_GMAIL_OWNER_PHONES). GET lists them; POST starts a Composio Connect link for the owner's Gmail account and answers with
// the link to open (the connection stays `pending` until GET /connections/[id] sees the account connected). Without a
// Composio key the answer is 503 with a message to import example messages instead.
import { json, withOwner, composioClient, composioConfigured, requireGmailOwner } from "@/lib/platform/api";
import { createConnection, listConnections } from "@/lib/platform/connections";
import { assertGmailBindable } from "@/lib/platform/sources/gmail";
import { connectionView, type ConnectionsResponse, type ConnectionStartResponse } from "@/lib/platform/views";

export const runtime = "nodejs";

const PENDING_LABEL = "Gmail (connecting)";

export async function GET(req: Request) {
  return withOwner(req, async ({ db, agent, isGmailOwner }) =>
    json({ connections: (await listConnections(db, agent.id)).map(connectionView), gmailAvailable: composioConfigured() && isGmailOwner } satisfies ConnectionsResponse),
  );
}

export async function POST(req: Request) {
  return withOwner(req, async ({ db, agent, actor, user }) => {
    // The one Composio key serves one Gmail account that nothing here proves this person owns: the operator names who may.
    requireGmailOwner(user);
    const client = composioClient();
    // One Gmail account at a time on a deployment: refuse before sending the owner to a link that could not be used.
    await assertGmailBindable(db);
    const { redirectUrl } = await client.startGmailConnection();
    // Asking again before finishing reuses the pending connection instead of piling up new ones.
    const pending = (await listConnections(db, agent.id)).find((connection) => connection.vendor === "composio_connect" && connection.status === "pending");
    const connection = pending ?? (await createConnection(db, agent.id, { vendor: "composio_connect", accountLabel: PENDING_LABEL }, actor));
    return json({ connection: connectionView(connection), redirectUrl } satisfies ConnectionStartResponse, 201);
  });
}
