// The shape of a taught procedure. Shared by the compiler (server) and the UI (types only).
import { z } from "zod";

export const TargetSchema = z.object({
  role: z.string(),
  name: z.string(),
  css: z.string(),
});

export const ProcedureSchema = z.object({
  title: z.string().describe("Short name of the task, e.g. 'Download trade licence from the free-zone portal'"),
  goal: z.string().describe("One sentence: what is true when the task is done"),
  start_url: z.string(),
  inputs: z.array(
    z.object({
      name: z.string().describe("snake_case, used as {{name}} in steps"),
      description: z.string(),
      example: z.string().describe("The value shown in the demo, or '' for secrets"),
      source: z.enum(["matter", "ask_person", "secret"]),
    }),
  ),
  steps: z.array(
    z.object({
      action: z.enum(["navigate", "click", "fill", "select", "check", "uncheck", "press", "upload", "wait_for", "verify", "extract"]),
      instruction: z.string().describe("Plain-English instruction for an agent, including why if the narration says"),
      target: TargetSchema.nullable().describe("Copied from the recorded step; null for navigate/verify without an element"),
      value: z.string().describe("Literal text, a {{input}} placeholder, a URL for navigate, or ''"),
      requires_approval: z
        .boolean()
        .describe("True for submit/pay/sign/send/delete or anything that leaves the firm or cannot be undone"),
      approval_reason: z.string(),
    }),
  ),
  done_when: z.array(z.string()).describe("Observable checks that prove the task succeeded"),
  stop_and_ask_if: z.array(z.string()).describe("Situations where the agent must stop and ask a person"),
  questions: z.array(z.string()).describe("0-5 questions a reviewer must answer before this runs without supervision"),
});

export type Procedure = z.infer<typeof ProcedureSchema>;
export type ProcedureStep = Procedure["steps"][number];
export type ProcedureInput = Procedure["inputs"][number];
export type Target = z.infer<typeof TargetSchema>;
