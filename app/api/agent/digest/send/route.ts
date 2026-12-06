// "Send today's digest now", for testing: POST sends the owner their digest for the local day so far through their chosen channel. It
// ignores quiet hours (they asked) but not the daily limit: past it the answer is 409 `daily_cap`. With no usable channel (set to
// none, no verified address) the notice is recorded as suppressed and answered as such, so the dashboard shows why nothing arrived.
import { ApiError, json, withOwner } from "@/lib/platform/api";
import { getOwnerNotice } from "@/lib/platform/owner/notices";
import { sendDigestNow } from "@/lib/platform/owner/schedules";
import { noticeView, type DigestSendResponse } from "@/lib/platform/owner/updates-view";

export const runtime = "nodejs";

export async function POST(req: Request) {
  return withOwner(req, async ({ db, agent }) => {
    const result = await sendDigestNow(db, agent.id);
    if (result.status === "capped") {
      throw new ApiError(409, "daily_cap", `You have reached today's limit of ${result.cap} message${result.cap === 1 ? "" : "s"} from your agent, so nothing was sent. Raise the limit in the You tab, or try again tomorrow.`);
    }
    // A notice that was just made is in the agent's own ledger; read it back through the same scoped query the list uses.
    const notice = await getOwnerNotice(db, agent.id, result.notice.id);
    if (notice === null) throw new ApiError(500, "internal", "Something went wrong on our side. Try again.");
    return json({ notice: noticeView(notice), outcome: result.status === "suppressed" ? "suppressed" : "queued" } satisfies DigestSendResponse);
  });
}
