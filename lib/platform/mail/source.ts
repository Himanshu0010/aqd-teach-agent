// Who a delivery is from, and whether it has been seen before (docs/platform/ARCHITECTURE.md, "Source identity" and
// "Email ingress protocol"). Pure functions over a NormalizedMail and the envelope; nothing here reads the database.
import { createHash } from "node:crypto";
import * as v from "valibot";
import { SourceIdentity, type NormalizedMail } from "../contracts";
import { canonicalJson, digestOf, sha256Hex } from "../digest";

/** The authserv-id Cloudflare Email Routing writes into the Authentication-Results it prepends. */
export const DEFAULT_TRUSTED_ISSUERS: readonly string[] = ["mx.cloudflare.net"];

export type SourceOptions = {
  /**
   * Domains of a list server or mail relay whose DKIM signature is known to cover the `List-Id` header, such as
   * `googlegroups.com`. Only a DKIM pass from one of them (or a subdomain) attributes a `List-Id`. Empty by default,
   * which offers no list identity: a pass says some headers were signed, not that `List-Id` was one of them, and a
   * signed message can be replayed with a `List-Id` of the replayer's choosing.
   */
  trustedRelayDomains?: readonly string[];
  /** Authentication-Results issuers whose verdicts are believed. Defaults to Cloudflare's. */
  trustedIssuers?: readonly string[];
};

export type Envelope = {
  /** The SMTP MAIL FROM address, empty for a bounce. */
  from: string;
  /** The address the delivery arrived at, which is the shared agent address. */
  to: string;
};

/**
 * The identities a delivery may be enrolled under, best first. Only authentication results from a trusted issuer count,
 * so a message cannot vouch for itself, and an identity is offered only when a check passed:
 *
 * - `list:<list-id>` when there is exactly one `List-Id` and a DKIM pass for a trusted relay domain (see SourceOptions).
 *   A DKIM pass for the list's own domain is not enough: nothing in the verified results says the signature covers
 *   `List-Id`.
 * - `sender:<From address>` when a DKIM pass is aligned with the From domain (the signing domain is the From domain or
 *   a parent of it) and DMARC passed for that same From domain, or, when the From domain publishes no DMARC policy
 *   (`dmarc=none`), when a DKIM pass is strictly aligned (the signing domain IS the From domain). RFC 6376 requires
 *   every signature to cover From, and the parser refuses a message with more than one From header or mailbox (it has
 *   an empty `from.address`), so a strictly aligned pass covers the From that was read. A failing or errored DMARC
 *   verdict always wins over a DKIM pass.
 * - `sender:<envelope sender>` when SPF passed for the envelope sender's domain.
 *
 * A malformed message gets only the last kind: its headers (including a duplicated Subject, Date or To that a replayer
 * placed above the signed copy) are not covered by any signature, so neither its From nor its List-Id is believed.
 *
 * The shared address is never offered as a source. Every identity returned satisfies the `SourceIdentity` schema.
 */
export function sourceCandidates(mail: NormalizedMail, envelope: Envelope, options: SourceOptions = {}): string[] {
  const auth = mail.authResults;
  const issuers = options.trustedIssuers ?? DEFAULT_TRUSTED_ISSUERS;
  if (auth === null || auth.issuer === null || !issuers.includes(auth.issuer)) return [];

  const relays = (options.trustedRelayDomains ?? []).map((domain) => domain.trim().toLowerCase());
  const dkimDomains = auth.dkim.flatMap((result) => (result.result === "pass" && result.domain !== null ? [result.domain] : []));
  const candidates: string[] = [];
  const offer = (identity: string) => {
    if (v.is(SourceIdentity, identity) && !candidates.includes(identity)) candidates.push(identity);
  };

  // A malformed message (more than one From, or a second copy of a header that may appear once) has headers that no
  // signature vouches for, so nothing is attributed by them. Only the envelope sender, checked by SPF, can still be.
  const listId = mail.malformed ? null : parseListId(mail.headers["list-id"]);
  if (listId !== null && dkimDomains.some((domain) => relays.some((relay) => isSameOrParentDomain(relay, domain)))) {
    offer(`list:${listId}`);
  }

  const shared = envelope.to.trim().toLowerCase();
  const fromAddress = mail.from.address.trim().toLowerCase();
  const fromDomain = domainOf(fromAddress);
  if (
    !mail.malformed &&
    fromDomain !== null &&
    fromAddress !== shared &&
    fromIsAuthenticated(auth, dkimDomains, fromDomain)
  ) {
    offer(`sender:${fromAddress}`);
  }

  const envelopeAddress = envelope.from.trim().toLowerCase();
  const envelopeDomain = domainOf(envelopeAddress);
  if (envelopeDomain !== null && envelopeAddress !== shared && auth.spf?.result === "pass" && auth.spf.domain === envelopeDomain) {
    offer(`sender:${envelopeAddress}`);
  }
  return candidates;
}

/**
 * Whether the From address of a message is one the receiving mail server authenticated (a DKIM pass aligned with the From
 * domain plus DMARC, or strictly aligned DKIM where the domain publishes no DMARC policy). Mail that came through a mailing
 * list or an envelope-sender match can carry any From the poster chose, so a rule that trusts the From of such mail, and the
 * `Original from:` line of its forward, should say the sender is not verified. A malformed message is never verified.
 */
export function senderIsVerified(mail: NormalizedMail, options: SourceOptions = {}): boolean {
  const auth = mail.authResults;
  const issuers = options.trustedIssuers ?? DEFAULT_TRUSTED_ISSUERS;
  if (mail.malformed || auth === null || auth.issuer === null || !issuers.includes(auth.issuer)) return false;
  const fromDomain = domainOf(mail.from.address.trim().toLowerCase());
  if (fromDomain === null) return false;
  const dkimDomains = auth.dkim.flatMap((result) => (result.result === "pass" && result.domain !== null ? [result.domain] : []));
  return fromIsAuthenticated(auth, dkimDomains, fromDomain);
}

/**
 * Whether a trusted issuer reported a transient failure (`temperror`, a DNS timeout during a check) for DKIM, SPF or
 * DMARC. Such a verdict is not final: the same message redelivered a little later may authenticate, so a delivery that
 * could not be attributed because of it should be asked to retry rather than acknowledged and dropped.
 */
export function authenticationIsInconclusive(mail: NormalizedMail, options: SourceOptions = {}): boolean {
  const auth = mail.authResults;
  const issuers = options.trustedIssuers ?? DEFAULT_TRUSTED_ISSUERS;
  if (auth === null || auth.issuer === null || !issuers.includes(auth.issuer)) return false;
  return [...auth.dkim, auth.spf, auth.dmarc].some((result) => result?.result === "temperror");
}

/**
 * The From domain is authenticated: DMARC passed for it, or the domain has no DMARC policy and a DKIM signature by that
 * exact domain passed. Cloudflare reports `dmarc=none` for a domain without a DMARC record (many Google Workspace domains),
 * which would otherwise leave such senders unenrollable.
 */
function fromIsAuthenticated(auth: NonNullable<NormalizedMail["authResults"]>, dkimDomains: string[], fromDomain: string): boolean {
  const dmarc = auth.dmarc;
  if (dmarc === null || dmarc.domain !== fromDomain) return false;
  if (dmarc.result === "pass") return dkimDomains.some((domain) => isSameOrParentDomain(domain, fromDomain));
  if (dmarc.result === "none") return dkimDomains.includes(fromDomain);
  return false;
}

/** `domain` is `ancestor` or one of its subdomains. `vendor.com` covers `a.vendor.com` but not `evilvendor.com`. */
export function isSameOrParentDomain(ancestor: string, domain: string): boolean {
  return domain === ancestor || domain.endsWith(`.${ancestor}`);
}

/** The lowercase domain of an address, or null when it has no usable `local@domain` shape. */
export function domainOf(address: string): string | null {
  const at = address.lastIndexOf("@");
  return at > 0 && at < address.length - 1 ? address.slice(at + 1).toLowerCase() : null;
}

/**
 * The list id of a `List-Id` header (RFC 2919: `Finance Team <finance.example.org>`), lowercased. Null when the header is
 * absent, names more than one list (it appears twice or holds two ids, so which one is true is unknowable), or is not a
 * dotted name made of the characters an enrolled identity can carry.
 */
function parseListId(value: string | undefined): string | null {
  if (value === undefined) return null;
  const withoutPhrases = value.replace(/"(?:[^"\\]|\\.)*"/g, " ").replace(/\([^()]*\)/g, " ");
  const bracketed = [...withoutPhrases.matchAll(/<([^<>]*)>/g)];
  let id: string;
  if (bracketed.length === 1 && !/[<>]/.test(withoutPhrases.replace(bracketed[0][0], ""))) id = bracketed[0][1];
  else if (bracketed.length === 0 && /^\S+$/.test(withoutPhrases.trim())) id = withoutPhrases.trim();
  else return null;
  id = id.trim().toLowerCase();
  const dotted = id.includes(".") && !id.startsWith(".") && !id.endsWith(".") && !id.includes("..");
  return dotted && /^[a-z0-9._+-]{3,250}$/.test(id) ? id : null;
}

/**
 * A Message-ID in the form used to compare deliveries: the first `<id>` of the header without its brackets, lowercased.
 * A value without brackets counts when it is a single token. Null when there is no usable id.
 */
export function normalizeMessageId(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const withoutComments = value.replace(/\([^()]*\)/g, " ");
  const id = /<([^<>\s]+)>/.exec(withoutComments)?.[1] ?? (/^\s*([^\s<>]+)\s*$/.exec(withoutComments)?.[1] ?? "");
  return id === "" ? null : id.toLowerCase();
}

/**
 * The key that makes redelivery of one message a no-op: `sha256(identity + "\n" + normalized Message-ID)`. Without a
 * usable Message-ID it is `sha256(identity + "\n\n" + content fingerprint)`; the empty line cannot occur in the first
 * form, so the two never collide. The fingerprint covers from, to, subject, date, and the first 4 KiB of text.
 */
export function deliveryKey(identity: string, mail: NormalizedMail): string {
  const id = normalizeMessageId(mail.messageId);
  return sha256Hex(id !== null ? `${identity}\n${id}` : `${identity}\n\n${contentFingerprint(mail)}`);
}

/**
 * A digest of what a message says, used to tell a true redelivery (same delivery key, same hash) from a reused
 * Message-ID carrying different content (same key, different hash). Trace headers and other transport details are left
 * out on purpose, since they differ between deliveries of one message.
 */
export function contentHash(mail: NormalizedMail): string {
  return digestOf({
    from: mail.from.address,
    to: [...mail.to].sort(),
    cc: [...mail.cc].sort(),
    subject: mail.subject,
    date: mail.date,
    text: mail.text,
    attachments: mail.attachments,
    ...opaqueIdentity(mail),
  });
}

function contentFingerprint(mail: NormalizedMail): string {
  const head = canonicalJson({
    from: mail.from.address,
    to: [...mail.to].sort(),
    subject: mail.subject,
    date: mail.date,
    ...opaqueIdentity(mail),
  });
  const text = new TextEncoder().encode(mail.text).subarray(0, 4096);
  return createHash("sha256").update(head).update("\n").update(text).digest("hex");
}

/**
 * A truncated or unreadable message has no parsed content to tell it from another one, so its digest of the original
 * bytes stands in. Without it every oversize message from a source would look like the same message.
 */
function opaqueIdentity(mail: NormalizedMail): { rawSha256?: string; rawSize?: number } {
  return mail.truncated || mail.malformed ? { rawSha256: mail.rawSha256, rawSize: mail.rawSize } : {};
}
