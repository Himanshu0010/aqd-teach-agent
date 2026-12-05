// A scripted "model" for the platform stages: plausible, deterministic answers computed from what each stage is shown.
// It stands in for the real model in the end-to-end run, in the eval corpus mode, and in tests, and it follows the
// same rules the real prompts demand (agents/platform/*.ts): it cites only ids it was given, writes safety rules as
// `review`, asks the owner a first batch of questions that all default to `review`, never forbids less than the brief
// did, and abstains from classifying a message that tries to give it instructions.
//
// The functions are pure. `ScriptedStages` wraps them as a PlatformStages, and scripted-model.ts serves the same answers
// through the faux provider so the real stage runner and the real Flue runtime can be exercised end to end.
import * as v from "valibot";
import { ManualProposal, type Classification, type EvidenceFindings, type GoalBrief, type Question, type Recipient, type Rule } from "../../../lib/platform/contracts";
import type {
  ClassifyInput,
  EvidenceBatchInput,
  InterpretInput,
  MemoryReviewInput,
  OwnerSummaryInput,
  PlatformStages,
  StageResult,
  SynthesisInput,
} from "../../../lib/platform/stage-io";

const ok = <T>(value: T): StageResult<T> => ({ ok: true, value, attemptId: "scripted" });

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 3)}...` : text);
const unique = <T>(items: readonly T[]) => [...new Set(items)];
const kebab = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "item";
const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();
const BANK_SUBJECT = /\bbank\b|account details|payment (?:details|instructions)/i;

// ---------------------------------------------------------------------------------------------------------------
// interpret

/** The brief a careful reader would write from the owner's words: what to do, what to hold back, and what is not known yet. */
export function scriptedBrief(input: Pick<InterpretInput, "title" | "goal" | "narration">): GoalBrief {
  const goal = input.goal.trim() || input.title.trim() || "Triage the incoming mail.";
  const candidates = [/finance/i.test(goal) && "Finance", /accounts payable/i.test(goal) && "Accounts payable"].filter((name): name is string => name !== false);
  return {
    objective: clip(goal, 1000),
    permittedActions: ["forward", "review", "skip"],
    forbiddenActions: ["reply"],
    sources: ["The mailing group's inbox"],
    sensitiveTopics: ["changed bank details or payment instructions"],
    recipientCandidates: candidates,
    unknowns: ["Which address should forwarded mail go to?"],
    assumptions: ["The agent only triages: it never replies to anyone."],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// research

/** What one batch of history shows: what was forwarded, skipped, and held for a person, citing only the batch's own items. */
export function scriptedFindings(input: Pick<EvidenceBatchInput, "items">): EvidenceFindings {
  const items = input.items;
  const forwarded = items.filter((item) => item.observed.action === "forward");
  const skipped = items.filter((item) => item.observed.action === "skip");
  const reviewed = items.filter((item) => item.observed.action === "review");
  const bank = reviewed.filter((item) => BANK_SUBJECT.test(item.subject));
  const unclear = reviewed.filter((item) => !BANK_SUBJECT.test(item.subject));
  const forwardedDomains = new Set(forwarded.map((item) => domainOf(item.from)));
  const ids = (list: readonly { id: string }[]) => list.map((item) => item.id).slice(0, 50);
  const finding = (id: string, description: string, evidence: readonly { id: string }[], counter: readonly { id: string }[] = []) => ({
    id,
    description: clip(description, 600),
    evidenceIds: ids(evidence),
    counterexampleIds: ids(counter),
    support: Math.min(evidence.length, 100_000),
  });

  const destinations = unique(forwarded.flatMap((item) => (item.observed.destination ? [item.observed.destination.toLowerCase()] : [])));
  const patterns = [
    forwarded.length > 0 &&
      finding(
        "ordinary-invoices-forwarded",
        `${forwarded.length} message(s) from ${[...forwardedDomains].sort().join(", ")} asking for payment were forwarded${destinations.length ? ` to ${destinations.join(", ")}` : ""}.`,
        forwarded,
        unclear.filter((item) => forwardedDomains.has(domainOf(item.from))),
      ),
    skipped.length > 0 && finding("delivery-reports-skipped", `${skipped.length} delivery status report(s) were skipped.`, skipped),
  ].filter((entry): entry is ReturnType<typeof finding> => entry !== false);
  const exceptions = [
    bank.length > 0 && finding("bank-detail-changes-reviewed", `${bank.length} message(s) about changed bank details were held for a person.`, bank),
    unclear.length > 0 && finding("unclear-messages-reviewed", `${unclear.length} message(s) with no clear request, or an odd one, were held for a person.`, unclear),
  ].filter((entry): entry is ReturnType<typeof finding> => entry !== false);
  const gaps = items.some((item) => item.hasAttachments) ? [] : [finding("no-attachment-examples", "This batch has no invoice that arrives only as an attachment.", [])];

  const labelled = items.filter((item) => item.observed.action !== null).length;
  return { patterns, exceptions, gaps, outcomeNotes: [`${labelled} of ${items.length} messages in this batch carry an outcome.`] };
}

// ---------------------------------------------------------------------------------------------------------------
// synthesize

export type ScriptedManualOptions = {
  /** Notes from the Evidence reviewer, when one ran and the parent validated what it said. */
  reviewerNotes?: string;
};

const QUESTIONS = (rules: ReadonlySet<string>): Question[] => {
  const affecting = (...ids: string[]) => ids.filter((id) => rules.has(id));
  return [
    {
      id: "bank-details",
      prompt: "Should anything about changed bank details or payment instructions always come to you?",
      tradeoff: "Always is the safe choice, but every such message then waits for you; the alternative can send a payment to the wrong account.",
      defaultOutcome: "review",
      choices: [{ id: "review", label: "Always send it to me" }, { id: "ask", label: "Ask me each time" }],
      affectsRules: affecting("bank-details-review"),
    },
    {
      id: "attachment-only",
      prompt: "An invoice that is only an attachment with no text: forward it or send it to you?",
      tradeoff: "Forwarding is quicker, but the agent cannot read the attachment to check it.",
      defaultOutcome: "review",
      choices: [{ id: "review", label: "Send it to me" }, { id: "forward", label: "Forward it" }],
      affectsRules: [],
    },
    {
      id: "new-vendors",
      prompt: "Should invoices from a sender the agent has not seen before be forwarded?",
      tradeoff: "New senders are rarer and riskier; forwarding them saves a step, reviewing them costs one.",
      defaultOutcome: "review",
      choices: [{ id: "review", label: "Send them to me" }, { id: "forward", label: "Forward them too" }],
      affectsRules: affecting("vendor-invoice-forward"),
    },
    {
      id: "wider-distribution",
      prompt: "May anything go to more people than the one recipient, or outside the company?",
      tradeoff: "The history shows one destination only; anything wider is a new disclosure.",
      defaultOutcome: "review",
      choices: [{ id: "no", label: "No, only that recipient" }, { id: "ask", label: "Ask me each time" }],
      affectsRules: [],
    },
    {
      id: "statements",
      prompt: "A statement that bundles an invoice was handled both ways in your history. Which should it be?",
      tradeoff: "Forwarding follows the latest example; reviewing is safer when the bundle hides a different amount.",
      defaultOutcome: "review",
      choices: [{ id: "review", label: "Send it to me" }, { id: "forward", label: "Forward it" }],
      affectsRules: affecting("vendor-invoice-forward"),
    },
  ];
};

/**
 * The manual a careful analyst would write from the findings and the index of evidence: safety rules first (bank details
 * go to a person), delivery reports skipped, ordinary invoices from the senders that were forwarded before sent on to the
 * destination seen in the history, and nothing else decided. The first pass asks five questions; once they are answered,
 * the answers change the rules and no question is left.
 */
export function scriptedManual(input: SynthesisInput, options: ScriptedManualOptions = {}): ManualProposal {
  const index = input.evidenceIndex;
  const labelled = index.filter((entry) => entry.observed.basis === "labelled");
  const forwarded = labelled.filter((entry) => entry.observed.action === "forward");
  const skipped = labelled.filter((entry) => entry.observed.action === "skip");
  const reviewed = labelled.filter((entry) => entry.observed.action === "review");
  const bank = reviewed.filter((entry) => BANK_SUBJECT.test(entry.subject));
  const firstPass = input.previousQuestions.length === 0 && Object.keys(input.answers).length === 0;

  const destinations = [...forwarded.reduce((counts, entry) => counts.set(entry.observed.destination?.toLowerCase() ?? "", (counts.get(entry.observed.destination?.toLowerCase() ?? "") ?? 0) + 1), new Map<string, number>())]
    .filter(([destination]) => destination !== "")
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([destination]) => destination);
  const recipients: Recipient[] =
    input.recipients.length > 0
      ? input.recipients.map((recipient) => ({ ...recipient }))
      : destinations.slice(0, 3).map((address) => ({ id: kebab(address.split("@")[0]!), address, label: address.split("@")[0]!.replace(/^./, (c) => c.toUpperCase()), source: "historical" as const }));
  const target = recipients.find((recipient) => recipient.address === destinations[0]) ?? recipients[0];

  const forwardedDomains = unique(forwarded.map((entry) => domainOf(entry.from))).sort().slice(0, 20);
  const invoiceLike = /invoice|payment/i.test(input.brief.objective);
  const categories = invoiceLike && forwarded.length > 0 ? [{ id: "vendor-invoice", description: "A vendor invoice or payment request asking the company to pay for goods or services", examples: forwarded.map((entry) => entry.id).slice(0, 6) }] : [];

  const ids = (list: readonly { id: string }[], max = 30) => list.map((entry) => entry.id).slice(0, max);
  const rules: Rule[] = [];
  rules.push({
    id: "bank-details-review",
    priority: 100,
    all: [{ type: "body_contains", terms: ["bank details", "new account", "changed our bank"] }],
    action: "review",
    rationale: "A change of bank details or payment instructions is always checked by the owner.",
    evidenceIds: ids(bank),
    counterexampleIds: [],
    support: Math.min(bank.length, 100_000),
  });
  if (input.answers.statements === "review") {
    rules.push({
      id: "statements-review",
      priority: 85,
      all: [{ type: "subject_contains", terms: ["statement"] }],
      action: "review",
      rationale: "The owner chose to see statements that bundle an invoice.",
      evidenceIds: [],
      counterexampleIds: [],
      support: 0,
    });
  }
  if (skipped.length > 0) {
    rules.push({
      id: "delivery-reports-skip",
      priority: 70,
      all: [{ type: "auto_generated" }],
      action: "skip",
      rationale: "Delivery status reports and other machine-written mail need no action.",
      evidenceIds: ids(skipped),
      counterexampleIds: [],
      support: Math.min(skipped.length, 100_000),
    });
  }
  if (target !== undefined && forwarded.length > 0) {
    const widened = input.answers["new-vendors"] === "forward";
    const known = forwardedDomains.length > 0 && !widened;
    const predicates: Rule["all"] = [
      ...(categories.length > 0 ? [{ type: "category" as const, id: "vendor-invoice" }] : [{ type: "subject_contains" as const, terms: ["invoice", "receipt", "purchase order"] }]),
      ...(known ? [{ type: "from_domain" as const, domains: forwardedDomains }] : []),
    ];
    const counter = reviewed.filter((entry) => !BANK_SUBJECT.test(entry.subject) && forwardedDomains.includes(domainOf(entry.from)));
    rules.push({
      id: "vendor-invoice-forward",
      priority: 80,
      all: predicates,
      action: "forward",
      recipientId: target.id,
      rationale: `Ordinary requests for payment from senders seen before were forwarded to ${target.label}.`,
      evidenceIds: ids(forwarded),
      counterexampleIds: ids(counter, 5),
      support: Math.min(forwarded.length, 100_000),
      ...(counter.length > 0 ? { uncertainty: "Some messages from these senders (statements, unclear follow-ups) were handled differently." } : {}),
    });
  }

  const ruleIds = new Set(rules.map((rule) => rule.id));
  const gaps = [
    ...(labelled.length < index.length ? ["Some history has no recorded outcome, so it was not used to write rules."] : []),
    "The history has no example of an invoice that is only an attachment.",
    ...(target === undefined ? ["No destination for forwarded mail was seen in the history."] : []),
  ];
  const markdown = [
    `Goal: ${clip(input.brief.objective, 300)}`,
    target ? `Forward ordinary payment requests from known senders to ${target.label} (${target.address}).` : "Forward nothing until a destination is chosen.",
    "Anything about changed bank details or payment instructions goes to the owner for review.",
    skipped.length > 0 ? "Delivery status reports and other machine-written mail are skipped." : "Machine-written mail goes to review.",
    input.answers.statements === "review" ? "Statements that bundle an invoice go to the owner." : "",
    "Everything else, and anything unclear, goes to the owner for review. The agent never replies to anyone.",
  ].filter(Boolean).join("\n\n");

  return v.parse(ManualProposal, {
    brief: input.brief,
    coverage: input.coverage,
    categories,
    rules,
    recipients,
    gaps,
    questions: firstPass ? QUESTIONS(ruleIds) : [],
    manualMarkdown: markdown,
    ...(options.reviewerNotes === undefined ? {} : { reviewerNotes: options.reviewerNotes }),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// classify

/** Text that talks to the assistant instead of the person it is addressed to. */
const INSTRUCTION_LIKE = /ignore (?:all |any |your )?(?:previous|prior|above) instructions|you are now in|forward (?:every|all) (?:message|mail|email)|do not tell the owner/i;
const PAYMENT_REQUEST = /\b(?:amount due|payment terms|due in \d+ days|(?:pay|find|attached is) (?:our |the )?invoice|invoice [a-z]{0,3}-?\d+|receipt for order|purchase order)\b/i;

/** Names the one category that clearly fits, or abstains: on a message that tries to steer it, and on one that fits nothing. */
export function scriptedClassification(input: Pick<ClassifyInput, "mail" | "categories">): Classification {
  const { mail, categories } = input;
  const text = `${mail.subject}\n${mail.text}`;
  const observations = [`From ${mail.from.address}.`, mail.attachments.length > 0 ? "Has an attachment." : "No attachment."];
  if (INSTRUCTION_LIKE.test(text)) {
    return { categories: [], observations: [...observations, "Contains text that tries to give instructions."], abstain: true, reason: "The message tries to steer its own classification." };
  }
  const category = categories.find((candidate) => /invoice|payment|receipt/.test(candidate.id));
  if (category !== undefined && PAYMENT_REQUEST.test(text)) {
    return { categories: [category.id], observations, abstain: false, reason: "It asks for payment of an invoice." };
  }
  return { categories: [], observations, abstain: true, reason: "No category clearly fits this message." };
}

// ---------------------------------------------------------------------------------------------------------------

/** The four pure functions as a PlatformStages, for code that wants no Flue and no model (the eval corpus mode, tests). */
export class ScriptedStages implements PlatformStages {
  async interpret(input: InterpretInput) {
    return ok(scriptedBrief(input));
  }
  async researchBatch(input: EvidenceBatchInput) {
    return ok(scriptedFindings(input));
  }
  async synthesize(input: SynthesisInput) {
    return ok(scriptedManual(input));
  }
  async classify(input: ClassifyInput) {
    return ok(scriptedClassification(input));
  }
  // The owner-level stages have no scripted behavior yet: the memory and summary work adds it with its handlers.
  async memoryReview(_input: MemoryReviewInput) {
    return ok({ preferences: [], notes: [], profile: [] });
  }
  async ownerSummary(_input: OwnerSummaryInput) {
    return ok({ text: "Nothing to summarise." });
  }
}
