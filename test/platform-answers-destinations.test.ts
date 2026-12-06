// What the dashboard lets the owner send with their answers, against what the platform then stores (review D2). The Questions
// step and "Change my answers" send the destination list with the answers, and submitAnswers keeps the run's destinations when
// that list is empty (an empty list never replaces them). So whenever the page lets answers go out, the destinations stored
// must be the ones the page lists: a replacement for the destination the history suggested goes out (the live run), while a
// list emptied under a forward rule is held back, since the platform would keep the destination the owner just removed.
import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import {
  canSubmitAnswers,
  destinationsEmptied,
  initialRecipientRows,
  missingDestinations,
  recipientsChanged,
  toRecipientInput,
  validateRecipients,
  type RecipientRow,
} from "../app/components/agent/format";
import { submitAnswers } from "../lib/platform/research";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { FINANCE, newAgent, seedReviewedRun, type ReviewedRun } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();
const QUESTION = "q-scope";
const ANSWERS = { [QUESTION]: "Vendor invoices only" };
const INBOX: RecipientRow = { key: "new-1", id: "finance-inbox", label: "Finance inbox", address: "finance-inbox@example.com", locked: false };

type Form = "questions" | "revise";
/** What a form would do with these rows: whether its button is enabled, what it posts, and the destination ids it shows. */
type Page = { allows: boolean; sends: { answers: Record<string, string>; recipients: { id: string; address: string; label: string }[] }; lists: string[] };

/**
 * A run whose draft forwards invoices to FINANCE, with FINANCE already its destination (an amended run seeded from the approved
 * version, or a run whose answers were sent before), waiting for answers (`questions`) or at review (`revise`).
 */
async function seed(pool: pg.Pool, form: Form): Promise<ReviewedRun> {
  const run = await seedReviewedRun(pool, await newAgent(pool));
  assert.deepEqual(missingDestinations(run.manual.rules, []), [FINANCE.id], "the draft forwards to the destination on the run");
  const status = form === "questions" ? "needs_answers" : "ready_for_review";
  await pool.query("update research_runs set status = $2, answers = $3::jsonb where id = $1", [run.runId, status, JSON.stringify({ [QUESTION]: "All invoices" })]);
  return run;
}

/** The Questions step (QuestionsStep.tsx): its Submit button and the body it posts. */
function questionsStep(run: ReviewedRun, rows: RecipientRow[]): Page {
  const recipients = toRecipientInput(rows);
  const missing = missingDestinations(run.manual.rules, recipients);
  const allows = canSubmitAnswers({ status: "needs_answers", answered: Object.keys(ANSWERS).length, recipients: recipients.length, recipientsValid: validateRecipients(rows).ok, missing });
  return { allows, sends: { answers: ANSWERS, recipients }, lists: recipients.map((recipient) => recipient.id) };
}

/** "Change my answers" (ReviseAnswers.tsx): its Send button, with an answer changed, and the body it posts. */
function reviseAnswers(run: ReviewedRun, rows: RecipientRow[]): Page {
  const recipients = toRecipientInput(rows);
  const missing = missingDestinations(run.manual.rules, recipients);
  const destinationsChanged = recipientsChanged(run.recipients, recipients);
  const allows = validateRecipients(rows).ok && !destinationsEmptied(recipients.length, missing);
  return { allows, sends: { answers: ANSWERS, recipients: destinationsChanged ? recipients : [] }, lists: recipients.map((recipient) => recipient.id) };
}

const ROWS: Record<string, (run: ReviewedRun) => RecipientRow[]> = {
  // Review D2: the owner removed the only destination a rule uses and sent their answers.
  "removed the only destination a rule uses": (run) => initialRecipientRows({ recipients: run.recipients, proposal: null }).filter((row) => row.id !== FINANCE.id),
  // The live run: the suggested destination removed and the owner's own inbox added under a new id.
  "replaced it under a new id": (run) => [...initialRecipientRows({ recipients: run.recipients, proposal: null }).filter((row) => row.id !== FINANCE.id), INBOX],
  "kept it": (run) => initialRecipientRows({ recipients: run.recipients, proposal: null }),
};

for (const form of ["questions", "revise"] as const) {
  test(`${form === "questions" ? "the Questions step" : "Change my answers"} lets answers go out only when the destinations stored are the ones it lists`, { skip }, async () => {
    await withTestSchema(async (pool) => {
      const verdicts: Record<string, { allows: boolean; stored: string[] }> = {};
      for (const [name, rowsOf] of Object.entries(ROWS)) {
        const run = await seed(pool, form);
        const page = (form === "questions" ? questionsStep : reviseAnswers)(run, rowsOf(run));
        // What the platform does with the body the page would post, whether or not the page lets it go.
        const stored = await submitAnswers(pool, { agentId: run.skill.agentId, skillId: run.skill.id, runId: run.runId, ...page.sends, actor: "owner:test" });
        const storedIds = stored.recipients.map((recipient) => recipient.id).sort();
        verdicts[name] = { allows: page.allows, stored: storedIds };
        assert.equal(page.allows, JSON.stringify(storedIds) === JSON.stringify([...page.lists].sort()), `${name}: the page's verdict matches what is stored (lists ${JSON.stringify(page.lists)}, stored ${JSON.stringify(storedIds)})`);
      }
      // An emptied list is not "no destinations": the platform kept the one the owner removed, so the page holds the answers back.
      assert.deepEqual(verdicts["removed the only destination a rule uses"], { allows: false, stored: [FINANCE.id] });
      assert.deepEqual(verdicts["replaced it under a new id"], { allows: true, stored: [INBOX.id] });
      assert.deepEqual(verdicts["kept it"], { allows: true, stored: [FINANCE.id] });
    });
  });
}
