// The runner's control tools. They follow Flue's approval-gate pattern: a tool never waits for a person. It records the request on the
// run, returns `terminate: true` to end the turn, and the answer arrives later as a signal that lib/runs.ts dispatches.
import { defineTool } from "@flue/runtime";
import * as v from "valibot";
import { GONE_MESSAGE } from "./run-prompt";
import { addEvent, assertInCharge, redact, setWaiting } from "./run-state";
import type { Run } from "./runs";
import { explicitlyAuthorizedRecipient } from "./email-authorization";

export function controlTools(run: Run | undefined) {
  const gone = async () => {
    throw new Error(GONE_MESSAGE);
  };

  const requestApproval = defineTool({
    name: "request_approval",
    description:
      "Ask the person to approve an action before you do it: anything listed under \"Ask for approval before\", or that submits, pays, sends, signs or deletes. " +
      "Say exactly what will happen. Then end your turn; the answer arrives as a message. Do not use other tools while waiting.",
    input: v.object({
      action: v.pipe(v.string(), v.description('What you are about to do, like "Click the \'Submit application\' button".')),
      reason: v.pipe(v.string(), v.description("Why it is needed and what it will cause.")),
    }),
    async run({ data }) {
      if (!run) return gone();
      assertInCharge(run);
      const action = redact(run, data.action);
      const reason = redact(run, data.reason);
      const recipient = explicitlyAuthorizedRecipient(run.whatsappIntent);
      if (recipient && !run.whatsappEmailChecked && !run.whatsappEmailGuidanceGiven && /\b(?:send|e-?mail)\b/i.test(action)
        && !/\b(?:payment|pay|delete|submit application|transfer)\b/i.test(action)) {
        run.whatsappEmailGuidanceGiven = true;
        return { output: `The WhatsApp request already authorizes one message to ${recipient}. Complete the email composer, then click its Send button with browser_click. The browser will verify the recipient before sending. Request approval for any other guarded action.` };
      }
      if (run.autoApprove) {
        addEvent(run, { kind: "approval", tool: "request_approval", text: `Auto-approved: ${action}`, detail: reason });
        return { output: "approved" };
      }
      setWaiting(run, { kind: "approval", action, reason });
      addEvent(run, { kind: "approval", tool: "request_approval", text: `Waiting for approval: ${action}`, detail: reason });
      return { output: { status: "pending_approval" }, terminate: true };
    },
  });

  const askPerson = defineTool({
    name: "ask_person",
    description:
      "Ask the person something, or hand them the browser. Use it for CAPTCHAs, verification codes, unexpected logins, anything in \"Stop and ask the person if\", " +
      "or when you are not sure what to do. Set take_over true when they must click or type in the browser themselves. Then end your turn; their reply arrives as a message.",
    input: v.object({
      question: v.pipe(v.string(), v.description("What you need, in one or two plain sentences.")),
      take_over: v.pipe(v.boolean(), v.description("True when the person has to act in the browser (they get control of it).")),
    }),
    async run({ data }) {
      if (!run) return gone();
      assertInCharge(run);
      const question = redact(run, data.question);
      setWaiting(run, { kind: "person", question, takeOver: data.take_over });
      if (data.take_over) run.controlUrl = run.debugUrl;
      addEvent(run, { kind: "person", tool: "ask_person", text: question, detail: data.take_over ? "the person takes over the browser" : undefined });
      return { output: { status: "waiting_for_person" }, terminate: true };
    },
  });

  const finishRun = defineTool({
    name: "finish_run",
    description:
      "End the run. Call it with outcome \"succeeded\" once the Done when checks are met, citing evidence you saw on the page, or with outcome \"failed\" when the task cannot be done, saying why.",
    input: v.object({
      outcome: v.picklist(["succeeded", "failed"]),
      summary: v.pipe(v.string(), v.description("What happened, in one to three sentences.")),
      evidence: v.pipe(v.string(), v.description("What on the page proves it (text, URL, heading you saw). For a failure: what blocked you.")),
    }),
    async run({ data }) {
      if (!run) return gone();
      assertInCharge(run);
      const summary = redact(run, data.summary);
      const evidence = redact(run, data.evidence);
      run.result = { outcome: data.outcome, summary, evidence };
      addEvent(run, { kind: "finish", tool: "finish_run", text: summary, ok: data.outcome === "succeeded", detail: evidence });
      return { output: "recorded", terminate: true };
    },
  });

  return [requestApproval, askPerson, finishRun];
}
