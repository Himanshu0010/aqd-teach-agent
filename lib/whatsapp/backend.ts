import type { ChatDecision, NoticeAck, RunControl, SkillSelection, WhatsAppBackend, WhatsAppNotice, WhatsAppRun, WhatsAppSkill, WhatsAppSkillSummary } from "./contracts";
import { WhatsAppBackendError } from "./contracts";
import { currentTraceId, TRACE_HEADER } from "../log";

const endpoint = "http://127.0.0.1:4310/api/internal/whatsapp";

export function createWhatsAppBackend(): WhatsAppBackend {
  const token = process.env.AQD_WHATSAPP_RPC_TOKEN;
  if (!token || token.length < 32) throw new Error("The WhatsApp worker needs AQD_WHATSAPP_RPC_TOKEN.");

  // `phone` is the sender the call is about. The notice calls are for the whole bot, not one sender, and send none. A call made
  // while a message is handled carries that message's trace id (docs/platform/ARCHITECTURE.md, "Logs and traces").
  async function rpc<T>(op: string, phone: string | undefined, args: object = {}): Promise<T> {
    const traceId = currentTraceId();
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(traceId === null ? {} : { [TRACE_HEADER]: traceId }) },
      body: JSON.stringify({ op, ...(phone === undefined ? {} : { phone }), ...args }),
      redirect: "error",
      signal: AbortSignal.timeout(op === "startRun" || op === "controlRun" ? 120_000 : 50_000),
    }).catch(() => undefined);
    if (!response) throw new WhatsAppBackendError(503, "The Teach Agent service is temporarily unavailable.");
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new WhatsAppBackendError(response.status, data.error ?? "The Teach Agent service could not complete the request.");
    return data.result ?? undefined;
  }

  return {
    authorize: (phone) => rpc<boolean>("authorize", phone),
    listSkills: (phone) => rpc<WhatsAppSkillSummary[]>("listSkills", phone),
    getSkill: (phone, skillId) => rpc<WhatsAppSkill | undefined>("getSkill", phone, { skillId }),
    selectSkill: (phone, message, skillId) => rpc<SkillSelection>("selectSkill", phone, { message, skillId }),
    respond: (phone, context) => rpc<ChatDecision>("respond", phone, { context }),
    startRun: (phone, skillId, inputs, requestId, intent) => rpc<WhatsAppRun>("startRun", phone, { skillId, inputs, requestId, intent }),
    getRun: (phone, runId) => rpc<WhatsAppRun | undefined>("getRun", phone, { runId }),
    controlRun: (phone, runId, control: RunControl) => rpc<boolean>("controlRun", phone, { runId, control }),
    claimNotices: async (limit) => (await rpc<WhatsAppNotice[] | undefined>("claimNotices", undefined, { limit })) ?? [],
    ackNotice: async (id, { sent, providerId }: NoticeAck) => (await rpc<boolean | undefined>("ackNotice", undefined, { id, sent, ...(providerId === undefined ? {} : { providerId }) })) === true,
  };
}
