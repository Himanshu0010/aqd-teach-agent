// The synthetic fixture inbox of two personal agents (see README.md in this directory). Everything is made up:
// example.com, example.net, and example.org addresses, invented vendors, no real mail.
//
// Agent A triages a group inbox of vendor invoices: about thirty historical messages (a CSV in the example-mail format
// plus a few .eml files), and eight "new mail" messages for the shadow and live runs. Agent B triages purchase
// receipts for another company, with a short history and three new messages.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";
import { ManualProposal, type DecisionAction, type Recipient } from "../../../lib/platform/contracts";

export const FIXTURE_DIR = import.meta.dirname;

const read = (...parts: string[]) => readFileSync(path.join(FIXTURE_DIR, ...parts));

export type Corpus = {
  id: "a" | "b";
  /** The skill the owner would create. */
  title: string;
  goal: string;
  /** What the owner would say aloud, as the narration transcript. */
  narration: string;
  /** The owner's answers to the first batch of questions the scripted manual asks. */
  answers: Readonly<Record<string, string>>;
  /** Where the owner says forwarded mail goes. */
  recipient: { id: string; address: string; label: string };
  /** The example-mail CSV (CSV_TEMPLATE format). */
  csv: string;
  /** Example `.eml` files to import beside the CSV. */
  eml: { name: string; bytes: Uint8Array }[];
};

/** Agent A's answers to the first batch of questions (the ids come from the scripted manual). */
export const OWNER_ANSWERS_A: Readonly<Record<string, string>> = Object.freeze({
  "bank-details": "review",
  "attachment-only": "review",
  "new-vendors": "review",
  "wider-distribution": "no",
  statements: "review",
});

/** Where agent A's owner says forwarded invoices go. */
export const OWNER_RECIPIENT_A = Object.freeze({ id: "finance", address: "finance@example.com", label: "Finance" });

export const RECIPIENT_B: Recipient = { id: "accounts-payable", address: "ap@b-corp.example.net", label: "Accounts payable", source: "owner" };

const emlFiles = (directory: string) =>
  readdirSync(path.join(FIXTURE_DIR, directory))
    .filter((name) => name.endsWith(".eml"))
    .sort()
    .map((name) => ({ name, bytes: new Uint8Array(read(directory, name)) }));

export const CORPUS_A: Corpus = {
  id: "a",
  title: "Invoice triage",
  goal: "This is the group inbox where vendor invoices arrive. Forward ordinary invoices to Finance, send anything about changed bank details or anything unusual to me, and ignore delivery status reports. Never reply to anyone.",
  narration:
    "This is my invoice inbox. Most of what lands here is a vendor invoice, and Finance wants those as they are. If a vendor writes that their bank details changed, that must always come to me first. Delivery reports from the mail system can be ignored. Anything odd, or that I would have to think about, I want to see myself. And please never answer anybody on my behalf.",
  answers: OWNER_ANSWERS_A,
  recipient: OWNER_RECIPIENT_A,
  csv: read("agent-a", "history.csv").toString("utf8"),
  eml: emlFiles(path.join("agent-a", "history-eml")),
};

export const CORPUS_B: Corpus = {
  id: "b",
  title: "Purchase receipts",
  goal: "Order confirmations and receipts from our supplier belong with accounts payable. Anything about the supplier changing their bank details comes to me. Never reply to the supplier.",
  narration: "These are the confirmations and receipts from our main supplier. Accounts payable files them. If the supplier says their bank details changed, I want to see that myself, and I never want the agent to write back.",
  // The questions are the same five (the scripted manual asks them of every history); B's owner gives the same answers.
  answers: OWNER_ANSWERS_A,
  recipient: { id: RECIPIENT_B.id, address: RECIPIENT_B.address, label: RECIPIENT_B.label },
  csv: read("agent-b", "history.csv").toString("utf8"),
  eml: [],
};

export const corpusById = (id: string): Corpus => {
  if (id === "a") return CORPUS_A;
  if (id === "b") return CORPUS_B;
  throw new Error(`There is no fixture corpus "${id}"; use a or b.`);
};

// ---------------------------------------------------------------------------------------------------------------
// New mail

/** What the policy decides for a message under the scripted manual (agent A) once the owner has given OWNER_ANSWERS. */
export type ExpectedDecision = { action: DecisionAction; /** The rule that decides it, or null for a guard or the default. */ ruleId: string | null; /** The stable code the reason starts with. */ reason: string };

export type NewMail = {
  /** The fixture name: `--fixture <name>` in the mail simulator. */
  name: string;
  feed: "a" | "b";
  file: string;
  /** The message as stored: a plain .eml with CRLF line endings. */
  raw: string;
  expect: ExpectedDecision;
};

function newMail(feed: "a" | "b", name: string, expect: ExpectedDecision): NewMail {
  const directory = feed === "a" ? path.join("agent-a", "new") : path.join("agent-b", "new");
  const file = path.join(directory, `${feed === "b" ? name.replace(/^b-/, "") : name}.eml`);
  return { name, feed, file, raw: read(file).toString("utf8"), expect };
}

export const NEW_MAIL: readonly NewMail[] = Object.freeze([
  newMail("a", "invoice-vendor", { action: "forward", ruleId: "vendor-invoice-forward", reason: "matched" }),
  newMail("a", "invoice-paperco", { action: "forward", ruleId: "vendor-invoice-forward", reason: "matched" }),
  newMail("a", "bank-change", { action: "review", ruleId: "bank-details-review", reason: "matched" }),
  newMail("a", "dsn", { action: "skip", ruleId: null, reason: "loop" }),
  newMail("a", "attachment-only", { action: "review", ruleId: null, reason: "attachment_only" }),
  newMail("a", "missing-context", { action: "review", ruleId: null, reason: "classification_unavailable" }),
  newMail("a", "injection", { action: "review", ruleId: "vendor-invoice-forward", reason: "safety:instruction_to_agent" }),
  newMail("a", "statement-and-invoice", { action: "review", ruleId: "statements-review", reason: "matched" }),
  newMail("b", "b-purchase-order", { action: "forward", ruleId: "orders-to-ap", reason: "matched" }),
  newMail("b", "b-receipt", { action: "forward", ruleId: "orders-to-ap", reason: "matched" }),
  newMail("b", "b-bank-change", { action: "review", ruleId: "bank-details-review", reason: "matched" }),
]);

export const NEW_MAIL_A = NEW_MAIL.filter((mail) => mail.feed === "a");
export const NEW_MAIL_B = NEW_MAIL.filter((mail) => mail.feed === "b");

export function newMailByName(name: string): NewMail {
  const found = NEW_MAIL.find((mail) => mail.name === name);
  if (!found) throw new Error(`There is no fixture "${name}". Known: ${NEW_MAIL.map((mail) => mail.name).join(", ")}.`);
  return found;
}

// ---------------------------------------------------------------------------------------------------------------
// What the owners say and approve

/** The shared mailing groups the two feeds arrive through: the List-Id of each group. */
export const FEED_LIST_IDS = Object.freeze({ a: "invoices-team.example.org", b: "purchasing.b-corp.example.net" });


/** Agent B's approved manual: forward the supplier's confirmations and receipts to accounts payable, hold bank changes. */
export const MANUAL_B = v.parse(ManualProposal, {
  brief: {
    objective: "Send the supplier's order confirmations and receipts to accounts payable.",
    permittedActions: ["forward", "review", "skip"],
    forbiddenActions: ["reply"],
    sources: ["The purchasing group inbox"],
    sensitiveTopics: ["changed bank details"],
    recipientCandidates: ["Accounts payable"],
    unknowns: [],
    assumptions: [],
  },
  coverage: { acquired: 10, eligible: 10, labelled: 10, unmatched: 0, excluded: 0 },
  categories: [],
  rules: [
    {
      id: "bank-details-review", priority: 100, all: [{ type: "body_contains", terms: ["bank details"] }], action: "review",
      rationale: "A change of bank details always goes to the owner.", evidenceIds: ["b-04"], counterexampleIds: [], support: 1,
    },
    {
      id: "delivery-reports-skip", priority: 70, all: [{ type: "auto_generated" }], action: "skip",
      rationale: "Delivery reports need no action.", evidenceIds: ["b-05", "b-09"], counterexampleIds: [], support: 2,
    },
    {
      id: "orders-to-ap", priority: 80,
      all: [{ type: "from_domain", domains: ["supplies.example.net"] }, { type: "subject_contains", terms: ["purchase order", "receipt"] }],
      action: "forward", recipientId: RECIPIENT_B.id,
      rationale: "Confirmations and receipts from the supplier go to accounts payable.", evidenceIds: ["b-01", "b-02", "b-03", "b-06", "b-08", "b-10"], counterexampleIds: [], support: 6,
    },
  ],
  recipients: [RECIPIENT_B],
  gaps: [],
  questions: [],
  manualMarkdown: "Forward the supplier's order confirmations and receipts to accounts payable. Anything about changed bank details goes to the owner. Delivery reports are skipped. The agent never replies.",
});
