// The global outbound stop: POST { disabled: boolean } turns every send off (or back on) for the whole platform. Only an
// operator (a phone in AQD_PLATFORM_OPERATOR_PHONES) may; anyone else gets 403. The environment stop
// (AQD_OUTBOUND_DISABLED) is separate and stays on regardless; the answer says whether sends are stopped now, either way.
import * as v from "valibot";
import { json, readJsonBody, withOperator } from "@/lib/platform/api";
import { isOutboundDisabled, setOutboundDisabled } from "@/lib/platform/controls";

export const runtime = "nodejs";

const Body = v.strictObject({ disabled: v.boolean() });

export async function POST(req: Request) {
  return withOperator(req, async ({ db, actor }) => {
    const { disabled } = await readJsonBody(req, Body);
    await setOutboundDisabled(db, disabled, actor);
    return json({ outboundDisabled: await isOutboundDisabled(db) });
  });
}
