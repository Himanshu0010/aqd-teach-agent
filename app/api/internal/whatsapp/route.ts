import { timingSafeEqual } from "node:crypto";
import * as v from "valibot";
import { withRequestLog, type RequestNote } from "@/lib/http-log";
import { errorFields, log, maskPhoneNumber } from "@/lib/log";
import { readCapped } from "@/lib/read-body";
import { isSafeId } from "@/lib/store";
import { WhatsAppBackendError } from "@/lib/whatsapp/contracts";
import { NoticeClaimFailedError, whatsappServer } from "@/lib/whatsapp/server";

export const runtime = "nodejs";
const headers = { "cache-control": "no-store" };
const phone = v.pipe(v.string(), v.regex(/^\+[1-9][0-9]{1,14}$/));
const id = v.pipe(v.string(), v.check(isSafeId));
const message = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(6000));
const checkpoint = v.pipe(v.string(), v.regex(/^\d{1,10}$/));
const inputs = v.record(v.pipe(v.string(), v.regex(/^[a-z][a-z0-9_]{0,39}$/)), message);
const requestText = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(8000));
const intent = v.object({ request: requestText, emailRecipient: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(200))) });
const wait = v.variant("kind", [
  v.object({ kind: v.literal("approval"), action: message, reason: v.string(), draft: v.optional(v.object({ to: v.string(), subject: v.string(), body: v.string() })) }),
  v.object({ kind: v.literal("person"), question: message, takeOver: v.boolean() }),
]);
const context = v.object({
  message,
  history: v.pipe(v.array(v.object({ role: v.picklist(["user", "assistant"]), text: message })), v.maxLength(12)),
  historySince: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  pending: v.optional(v.object({ skillId: v.optional(id), request: requestText, inputs })),
  run: v.optional(v.object({
    title: v.string(),
    status: v.picklist(["starting", "running", "waiting_approval", "waiting_person", "succeeded", "failed", "stopped", "error"]),
    waiting: v.optional(wait),
    promptDelivered: v.optional(v.boolean()),
    approvalPrompt: v.optional(v.pipe(v.string(), v.maxLength(3500))),
    quotesPrompt: v.optional(v.boolean()),
    dashboardUrl: v.optional(v.string()),
  })),
});
const body = v.variant("op", [
  v.object({ op: v.literal("authorize"), phone }),
  v.object({ op: v.literal("listSkills"), phone }),
  v.object({ op: v.literal("getSkill"), phone, skillId: id }),
  v.object({ op: v.literal("selectSkill"), phone, message, skillId: v.optional(id) }),
  v.object({ op: v.literal("respond"), phone, context }),
  v.object({ op: v.literal("startRun"), phone, skillId: id, inputs, requestId: v.pipe(v.string(), v.minLength(1), v.maxLength(150)), intent: v.optional(intent) }),
  v.object({ op: v.literal("getRun"), phone, runId: id }),
  v.object({ op: v.literal("controlRun"), phone, runId: id, control: v.union([
    v.object({ action: v.picklist(["approve", "decline"]), checkpoint }),
    v.object({ action: v.literal("answer"), checkpoint, text: message }),
    v.object({ action: v.literal("revise"), checkpoint, text: message }),
    v.object({ action: v.literal("stop") }),
  ]) }),
  // The agent's own messages to its owners (docs/platform/PERSONAL_LAYER.md, PR D). They are for the whole bot, so they name no phone.
  v.object({ op: v.literal("claimNotices"), limit: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(20)) }),
  v.object({ op: v.literal("ackNotice"), id: v.pipe(v.string(), v.uuid()), sent: v.boolean(), providerId: v.optional(v.pipe(v.string(), v.maxLength(200))) }),
]);

function validWorker(req: Request) {
  const token = process.env.AQD_WHATSAPP_RPC_TOKEN;
  if (!token || token.length < 32) return false;
  if (req.headers.get("host") !== "127.0.0.1:4310" || req.headers.has("cf-ray") || req.headers.has("origin")) return false;
  const expected = Buffer.from(`Bearer ${token}`);
  const received = Buffer.from(req.headers.get("authorization") ?? "");
  return expected.length === received.length && timingSafeEqual(expected, received);
}

async function dispatch(request: v.InferOutput<typeof body>): Promise<unknown> {
  switch (request.op) {
    case "authorize": return whatsappServer.authorize(request.phone);
    case "listSkills": return whatsappServer.listSkills(request.phone);
    case "getSkill": return whatsappServer.getSkill(request.phone, request.skillId);
    case "selectSkill": return whatsappServer.selectSkill(request.phone, request.message, request.skillId);
    case "respond": return whatsappServer.respond(request.phone, request.context);
    case "startRun": return whatsappServer.startRun(request.phone, request.skillId, request.inputs, request.requestId, request.intent);
    case "getRun": return whatsappServer.getRun(request.phone, request.runId);
    case "controlRun": return whatsappServer.controlRun(request.phone, request.runId, request.control);
    case "claimNotices": return whatsappServer.claimNotices(request.limit);
    case "ackNotice": return whatsappServer.ackNotice(request.id, { sent: request.sent, ...(request.providerId === undefined ? {} : { providerId: request.providerId }) });
  }
}

/** Calls the bot makes on a timer while a run is active or to look for notices: logged at debug when they succeed, so polling is not a line every few seconds. */
const POLLING_OPS: ReadonlySet<string> = new Set(["authorize", "getRun"]);

/**
 * Each call runs under the trace of the WhatsApp message the bot is handling (its `x-aqd-trace-id`), or a new one, so the turn it
 * records and the jobs it queues carry it (docs/platform/ARCHITECTURE.md, "Logs and traces"). The header is believed only once the
 * bearer token has proved the caller is the bot (`note.adoptTrace`): a refused call stays under its own new trace. It is logged as
 * `http.request` with the operation and the masked phone; a notice poll that found nothing, and the bot's run polling, only at debug.
 */
export function POST(req: Request) {
  return withRequestLog(req, (note) => {
    if (!validWorker(req)) return Response.json({ error: "Not found." }, { status: 404, headers });
    return note.adoptTrace(() => handle(req, note));
  });
}

async function handle(req: Request, note: RequestNote) {
  const raw = await readCapped(req, 64 * 1024);
  if (raw === undefined) return Response.json({ error: "Request too large." }, { status: 413, headers });
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return Response.json({ error: "Invalid request." }, { status: 400, headers });
  }
  const validated = v.safeParse(body, parsed);
  if (!validated.success) return Response.json({ error: "Invalid request." }, { status: 400, headers });
  const request = validated.output;
  note({ op: request.op, ...("phone" in request ? { phone: maskPhoneNumber(request.phone) } : {}) });
  if (POLLING_OPS.has(request.op)) note.quiet();
  try {
    const result = await dispatch(request);
    if (request.op === "claimNotices") {
      const claimed = Array.isArray(result) ? result.length : 0;
      note({ notices: claimed });
      if (claimed === 0) note.quiet();
    }
    return Response.json({ result: result ?? null }, { headers });
  } catch (error) {
    if (error instanceof WhatsAppBackendError) {
      note({ reason: "backend_error" });
      return Response.json({ error: error.message }, { status: error.status, headers });
    }
    if (error instanceof NoticeClaimFailedError) {
      // whatsappServer logged the failure when it began (`whatsapp.notice_claim_failed`); this request's line is the one other line,
      // and while the claims keep failing (a poll every 30 s through an outage) it drops to debug.
      note({ reason: "notice_claim_failed" });
      if (error.repeated) note.recurring();
      return Response.json({ error: "I couldn't complete the request. Try again shortly." }, { status: 503, headers });
    }
    log.error("whatsapp.rpc_failed", { op: request.op, ...errorFields(error) });
    return Response.json({ error: "I couldn't complete the request. Try again shortly." }, { status: 503, headers });
  }
}
