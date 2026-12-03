// The "instructions" a demo is compiled into. Shared by the compiler (server) and the UI (types only).
import * as v from "valibot";

export const TaskInput = v.object({
  name: v.pipe(v.string(), v.regex(/^[a-z][a-z0-9_]{0,39}$/)),
  description: v.string(),
  /** Example value from the demo; "" for secrets. */
  example: v.string(),
  /** ask_person: typed into the run form. secret: typed into the run form, never shown to the model or saved. matter: will come from the AQD matter later (treated like ask_person for now). */
  source: v.picklist(["ask_person", "secret", "matter"]),
});

export const TaughtTask = v.object({
  title: v.string(),
  goal: v.string(),
  start_url: v.string(),
  inputs: v.array(TaskInput),
  /** Markdown instructions written for an AI agent driving a browser: numbered steps, exact visible labels in quotes, {{input_name}} for inputs. */
  instructions: v.string(),
  /** Actions that need a person's OK right before they happen, e.g. "Pressing 'Submit application'". */
  approval_before: v.array(v.string()),
  done_when: v.array(v.string()),
  stop_and_ask_if: v.array(v.string()),
  questions: v.array(v.string()),
});

export type TaskInput = v.InferOutput<typeof TaskInput>;
export type TaughtTask = v.InferOutput<typeof TaughtTask>;
