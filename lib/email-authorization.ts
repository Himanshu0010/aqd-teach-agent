import type { WhatsAppIntent } from "./whatsapp/contracts";

const mail = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const prohibited = /\b(?:do not|don't|dont|never|without sending|hold off|only draft|draft only|send later|resend|another email|multiple emails|send twice|bcc|cc)\b/i;
const explicitSend = /\b(?:send\s+(?:(?:a|an|one|the|this|quick|short|new|outbound)\s+){0,4}e-?mail|e-?mail\s+(?:to\s+)?[\p{L}\p{N}]+|ask\s+[^\n.!?]{1,100}\s+by\s+e-?mail)\b/iu;
const conditional = /\b(?:if|when|after|once|unless|before)\b.{0,65}\b(?:then\s+)?(?:send|email)\b/i;
const words = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const withoutArticle = (value: string) => words(value).replace(/^(?:the|a|an) /, "");
const hasWords = (text: string, term: string) => !!term && ` ${words(text)} `.includes(` ${term} `);

export function explicitlyAuthorizedRecipient(intent?: WhatsAppIntent): string | undefined {
  const recipient = intent?.authorizeEmail?.recipient.trim();
  if (!recipient || !intent) return undefined;
  const request = intent.request.normalize("NFKC");
  if (prohibited.test(request) || /\b(?:how (?:do|can|should|to)|can i|should i|(?:draft|prepare)\s+(?:(?:a|an|one|the|this)\s+)?e-?mail|did (?:you|i|we) (?:send|email)|what (?:did|was|is) (?:my|the|that) email)\b/i.test(request)) return undefined;

  const mention = withoutArticle(recipient);
  const clause = request.split(/[\n!?]+/).find((part) => explicitSend.test(part) && hasWords(part, mention));
  if (!clause || conditional.test(clause) || /\b(?:tomorrow|later|next week|schedule|both|all recipients)\b/i.test(clause)) return undefined;
  return recipient;
}

export function isEmailSendButton(label: string) {
  return label.split("|").some((part) => /^\s*(?:send(?: (?:email|e-mail|message))?)(?:\s*\([^)]{1,25}\))?\s*$/i.test(part));
}

export function matchesEmailRecipient(address: string, display: string, supplied: string, learned: string): boolean {
  const exact = supplied.match(mail);
  if (exact?.length) return exact.length === 1 && exact[0].toLowerCase() === address.toLowerCase();

  const recipient = withoutArticle(supplied);
  const name = display.replace(mail, "");
  if (hasWords(name, recipient) || hasWords(address.split("@")[0], recipient)) return true;
  return learned.split(/\r?\n/).some((line) =>
    hasWords(line, recipient) && (line.match(mail) ?? []).some((item) => item.toLowerCase() === address.toLowerCase()),
  );
}
