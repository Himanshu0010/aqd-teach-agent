// The code-owned safety screen of a would-be forward (docs/platform/ARCHITECTURE.md, "Policy semantics", step 7).
//
// Whatever rules an approved manual holds, a message that announces changed bank or payment details, or that asks for (or
// carries) a password or another credential, is never forwarded: the policy turns such a forward into a review with the reason
// `safety:<signal>`. The manual's own safety rules are keyword lists a model inferred from a few subjects, and the live run
// showed what that misses ("our bank details have changed, new IBAN ..." under the subject "Invoice ..."), so this screen is
// written here, in code, and reads how people actually phrase it: an IBAN or SWIFT/BIC, an account, sort or routing number, or
// bank, account, remittance or payment details next to a word of change (new, changed, updated, switched, moved, ...), "pay to
// our new ... account", "from now on" next to an account, in English and in the commonest forms of a few other languages. An
// IBAN is recognised by its shape; a SWIFT/BIC code only by its label, because its shape (eight or eleven capitals) is also the
// shape of a word such as "INVOICES".
//
// What a hit means is narrow on purpose: an ordinary invoice that prints its bank details, or says "payment by bank transfer",
// is not a change and still forwards. A false hit costs the owner one review; a miss can send a fraudulent payment instruction
// on to the people who pay.
//
// Pure, and linear in the length of the mail: one normalisation pass, one tokenisation pass, and a bounded look-ahead from each
// token. The text is read in memory only: nothing of it is returned, stored or logged, only the name of the signal.
import type { NormalizedMail } from "./contracts";

/** Why a forward was held: a change of bank or payment details, or a request for (or the text of) a credential. */
export type SafetySignal = "payment_change" | "credentials";

/** The first safety signal in the subject or the text of a message, or null. The subject is read as a sentence of its own. */
export function safetySignal(mail: Pick<NormalizedMail, "subject" | "text">): SafetySignal | null {
  const segments = [...segmentsOf(mail.subject), ...segmentsOf(mail.text)];
  if (segments.some(announcesPaymentChange)) return "payment_change";
  if (segments.some(asksForCredentials) || carriesCredential(mail.subject) || carriesCredential(mail.text)) return "credentials";
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Normalisation and tokens

/**
 * An IBAN as it is written: country code, check digits, then the account in groups of four (or in one run). Each repetition
 * either takes a space and four characters or four characters, so the pattern cannot backtrack beyond its fixed bounds.
 */
const IBAN_SHAPE = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g;
/** The shortest IBAN in use (Norway) has 15 characters; a shorter match is a reference number, not an account. */
const IBAN_MIN_LENGTH = 15;
/** An email address or a link: their words ("accounts@", "/billing/new-account") are not words of the message. Each starts where a run of non-spaces starts and is bounded. */
const ADDRESS_OR_LINK = /(?<!\S)(?:\S{1,64}@\S{1,255}|https?:\/\/\S{1,2048})/g;

function normalize(text: string): string {
  let s = text.normalize("NFKC");
  // Read before lower-casing, where case tells the shapes apart: an IBAN, a SWIFT or BIC label in capitals, and PIN.
  s = s.replace(IBAN_SHAPE, (match) => (match.replace(/ /g, "").length >= IBAN_MIN_LENGTH ? " iban " : match));
  s = s.replace(/\b(?:SWIFT|BIC)\b/g, " swiftbic ").replace(/\bPIN\b/g, " pincode ");
  s = s.replace(ADDRESS_OR_LINK, " ").replace(/\ba\/c\b/gi, " account ");
  // "don't" and "can't" keep their negation as one word; any other apostrophe ("l'IBAN") separates words.
  s = s.replace(/(\p{L})['’]t\b/gu, "$1t");
  // Letters lose their accents (geändert, coordonnées, contraseña), so the word lists below are written without them.
  return s.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
}

/**
 * A word, or a sentence boundary: ., ! or ? before a space or the end, or a blank line. A single line break is not one (mail text
 * is wrapped), and neither is a semicolon, which joins two halves of one statement ("our old account is closed; the new IBAN is ...").
 */
const TOKEN = /[\p{L}\p{N}]+|[.!?]+(?=\s|$)|\r?\n[ \t\r]*\n/gu;

const MISSPELLED: ReadonlyMap<string, string> = new Map([
  ["acount", "account"],
  ["accout", "account"],
  ["acct", "account"],
  ["acc", "account"],
]);

/** The sentences of a text, each as its normalised words. */
function segmentsOf(text: string): string[][] {
  const segments: string[][] = [];
  let current: string[] = [];
  for (const match of normalize(text).matchAll(TOKEN)) {
    const token = match[0];
    if (/^[\p{L}\p{N}]/u.test(token)) {
      current.push(MISSPELLED.get(token) ?? token);
    } else if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

const words = (...lists: string[]): ReadonlySet<string> => new Set(lists.join(" ").split(/\s+/).filter((word) => word !== ""));
/** Phrases by their first word, longest first, so a look-up costs one map read and a few comparisons whatever the list's length. */
type Phrases = ReadonlyMap<string, readonly string[][]>;

function phrases(...lists: string[]): Phrases {
  const index = new Map<string, string[][]>();
  for (const phrase of lists) {
    const split = phrase.split(" ");
    index.set(split[0]!, [...(index.get(split[0]!) ?? []), split].sort((a, b) => b.length - a.length));
  }
  return index;
}

/** The length of the longest of `candidates` that starts at `index`, or 0. */
function phraseAt(tokens: readonly string[], index: number, candidates: Phrases): number {
  for (const phrase of candidates.get(tokens[index] ?? "") ?? []) {
    if (phrase.every((word, offset) => tokens[index + offset] === word)) return phrase.length;
  }
  return 0;
}

// ---------------------------------------------------------------------------------------------------------------
// Payment changes

/** Words that mark a change, before the account ("new IBAN", "changed our bank") or after it ("details have changed"). */
const CHANGE = words(
  "new changed change changes changing updated update updates updating switched switch switching moved move moving replaced replace replacing replacement",
  "old previous former",
  "different amended amend amendment modified modify modification revised revise revision alternative alternate migrated",
  // German, French, Spanish, Italian, Portuguese, Dutch (without accents), Arabic.
  "neu neue neuen neuer neues geandert geaendert geanderte geanderten geaenderte anderung aenderung aktualisiert aktualisierte aktualisierten gewechselt umgestellt wechsel",
  "nouveau nouvel nouvelle nouvelles nouveaux changee changees changement modifie modifiee modifiees modifies actualise actualisee",
  "nuevo nueva nuevos nuevas cambiado cambiada cambiados cambiadas cambio cambios cambiar actualizado actualizada actualizados actualizadas modificado modificada modificados",
  "nuovo nuova nuove nuovi cambiato cambiata cambiate cambiati modificato modificata modificate variazione aggiornato aggiornata aggiornate aggiornati",
  "novo nova novos novas alterado alterada alterados alteradas alteracao mudanca mudou atualizado atualizada atualizados",
  "nieuw nieuwe gewijzigd gewijzigde wijziging veranderd aangepast gewisseld",
  "جديد الجديد جديدة الجديدة الجديده تغيير تغير بتغيير تحديث المحدث المحدثة تعديل",
);
/** Change words that only read as a change after the account: "the old account has been closed". */
const CHANGE_AFTER = words("closed close closing suspended discontinued geschlossen ferme cerrada chiusa encerrada opgeheven");

/** Bank or payment details, whatever the language. A strong instrument counts on its own. */
const STRONG_INSTRUMENTS = phrases(
  "iban", "ibans", "swiftbic", "swift code", "swift number", "bic code", "swift bic", "sort code", "routing number", "routing numbers", "aba number", "bsb", "ifsc",
  "bank details", "bank detail", "bank account", "bank accounts", "bank information", "bank info", "bank data", "bank coordinates",
  "banking details", "banking information", "banking info", "account details", "account detail", "account number", "account numbers", "account no",
  "account info", "account information", "payment details", "payment detail", "payment information", "payment info", "payment instructions",
  "payment instruction", "payment account", "remittance details", "remittance account", "remittance information", "remittance info",
  "remittance instructions", "beneficiary details", "beneficiary account", "beneficiary bank", "beneficiary", "wire instructions", "wire details",
  "wiring instructions", "transfer details", "receiving account", "payee details",
  "bankverbindung", "bankdaten", "kontodaten", "kontoverbindung", "bankkonto", "kontonummer", "zahlungsdaten",
  "rib", "coordonnees bancaires", "compte bancaire", "donnees bancaires", "references bancaires",
  "datos bancarios", "cuenta bancaria", "numero de cuenta", "coordenadas bancarias",
  "coordinate bancarie", "dati bancari", "conto corrente", "conto bancario",
  "dados bancarios", "conta bancaria",
  "bankgegevens", "rekeningnummer", "bankrekening", "betaalgegevens",
  "ايبان", "الايبان", "الحساب البنكي", "حساب بنكي", "رقم الحساب", "رقم حساب", "تفاصيل الحساب", "البيانات البنكية", "بيانات بنكية",
);
/** "Account" or "details" alone: an instrument only in a sentence about paying. */
const WEAK_INSTRUMENTS = phrases("account", "accounts", "details", "konto", "compte", "cuenta", "conto", "conta", "rekening", "حساب", "الحساب", "حسابنا");
/** "Bank" alone: an instrument ("we changed banks", "our new bank") except in these phrases. */
const BANK_INSTRUMENTS = phrases("bank", "banks", "banque", "banco", "البنك", "بنك");
const NOT_AFTER_BANK = words("transfer transfers holiday holidays charges charge fees fee statement statements");
const NOT_AFTER_ACCOUNT = words("payable receivable department team manager dept portal page settings login password holder");

/** What makes a sentence about paying, which a weak instrument needs. */
const PAYMENT_CONTEXT = words(
  "pay paying paid payment payments remit remittance transfer transfers wire deposit invoice invoices bank banking iban funds money beneficiary",
  "zahlung zahlungen uberweisung rechnung rechnungen paiement paiements virement facture factures pago pagos transferencia factura facturas",
  "pagamento pagamenti bonifico fattura fatture pagamentos fatura betaling betalingen factuur facturen",
  "دفع الدفع تحويل التحويل فاتورة الفاتورة الفواتير البنكي المصرفي",
);

/** Words allowed between a change word and the account: "new IBAN", "changed our bank account", "change of bank details". */
const BEFORE_FILLERS = words(
  "our the my your its their his her a an this these that those company s business corporate primary main receiving official of in to for on and or",
  "unsere unser unserer unseren die der das den des ihre ihrer eine einen zur zu von fur",
  "nos notre votre vos la le les l de des du d un une en",
  "nuestra nuestro nuestros nuestras su sus el los las del una",
  "nostro nostra nostri nostre il lo gli i di della dei delle",
  "nossa nosso nossos nossas os as o da do das dos",
  "onze ons het een van",
  "تم رقم",
);
/** Words allowed between the account and the change: "bank details have now changed", "Bankverbindung hat sich geändert". */
const AFTER_FILLERS = words(
  "have has had been was were is are will be being now just recently also officially permanently since got gotten as today hereby all therefore",
  "hat haben hatte sich wurde wurden ist sind wird werden nun jetzt ab sofort kurzlich",
  "ont a ete sont est va vont etre maintenant desormais recemment",
  "ha han habia sido es son fue fueron sera ahora recientemente se",
  "e sono stato stata stati state hanno ora recentemente",
  "foi foram sao esta estao agora ser tem",
  "zijn werd werden wordt worden heeft hebben nu onlangs",
  "تم قد البنكي المصرفي الخاص الخاصة لدينا",
);
const MAX_BEFORE = 3;
const MAX_AFTER = 4;

/** "From now on", "going forward" and the like: next to an account, they announce that payments go somewhere else. */
const REDIRECTS = phrases(
  "from now on", "going forward", "henceforth", "with immediate effect", "effective immediately", "with effect from", "as of today", "as of now",
  "from today", "in future", "in the future", "future payments", "future invoices", "future remittances", "future transfers", "all future",
  "subsequent payments", "upcoming payments", "instead", "no longer",
  "ab sofort", "kunftig", "kunftige", "zukunftig", "zukunftige", "desormais", "dorenavant", "a partir de maintenant", "a partir de ahora", "en adelante",
  "d ora in poi", "voortaan", "vanaf nu", "a partir de agora", "daqui em diante", "من الان", "اعتبارا من",
);
/** How close (in words) a redirect must be to the account it is about. */
const REDIRECT_REACH = 12;

/** "Pay to our new ... account", "remit to the updated ... details", "send all future payments to the new ... account". */
const PAY_VERBS = words(
  "pay paying remit remitting transfer wire send sending deposit direct route make payments payment",
  "zahlen uberweisen payer virer pagar transferir pagare versare betalen overmaken ادفع تحويل الدفع",
);
const PAY_FILLERS = words(
  "to into in onto all any future payments payment invoices invoice the our this that us funds money amount amounts due outstanding balance please kindly",
  "auf an au sur sa nach en op naar al los las la el le les nos notre unsere unser nuestra nuestro",
);
const PAY_TARGETS = words(
  "new updated different changed alternative alternate revised nouveau nouvel nouvelle neue neuen neues neuer nuevo nueva nuovo nuova novo nova nieuwe الجديد الجديدة",
);
const MAX_PAY_GAP = 4;
/** How far after "new" (or "updated", ...) the account must follow: "pay into our new Barclays account". "Pay the new invoice" is not a change of account. */
const MAX_PAY_TARGET_GAP = 2;

type Instrument = { length: number; weak: boolean };

/** The instrument that starts at `index`, if any. A weak one still needs a sentence about paying. */
function instrumentAt(tokens: readonly string[], index: number): Instrument | null {
  const strong = phraseAt(tokens, index, STRONG_INSTRUMENTS);
  if (strong > 0) return { length: strong, weak: false };
  if (phraseAt(tokens, index, BANK_INSTRUMENTS) > 0) return NOT_AFTER_BANK.has(tokens[index + 1] ?? "") ? null : { length: 1, weak: false };
  if (phraseAt(tokens, index, WEAK_INSTRUMENTS) > 0) return NOT_AFTER_ACCOUNT.has(tokens[index + 1] ?? "") ? null : { length: 1, weak: true };
  return null;
}

/** Whether an instrument (a weak one counts: the sentence is about paying) starts within MAX_PAY_TARGET_GAP words of `from`. */
function accountFollows(tokens: readonly string[], from: number): boolean {
  for (let next = from; next < from + MAX_PAY_TARGET_GAP && next < tokens.length; next++) if (instrumentAt(tokens, next) !== null) return true;
  return false;
}

/**
 * Whether one sentence announces a change of where money goes: a change word before the account (with at most three small
 * words between), a change word after it (with at most four auxiliaries between), "pay to our new ...", or a redirect such as
 * "from now on" within a few words of an account.
 */
function announcesPaymentChange(tokens: readonly string[]): boolean {
  const aboutPaying = tokens.some((token) => PAYMENT_CONTEXT.has(token));
  const counts = (instrument: Instrument | null): instrument is Instrument => instrument !== null && (!instrument.weak || aboutPaying);

  let lastInstrumentEnd = -Infinity;
  let lastRedirectEnd = -Infinity;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;

    if (CHANGE.has(token)) {
      for (let next = index + 1; next <= index + 1 + MAX_BEFORE && next < tokens.length; next++) {
        if (counts(instrumentAt(tokens, next))) return true;
        if (!BEFORE_FILLERS.has(tokens[next]!)) break;
      }
    }

    if (PAY_VERBS.has(token)) {
      for (let next = index + 1; next <= index + 1 + MAX_PAY_GAP && next < tokens.length; next++) {
        if (PAY_TARGETS.has(tokens[next]!) && accountFollows(tokens, next + 1)) return true;
        if (!PAY_FILLERS.has(tokens[next]!)) break;
      }
    }

    const instrument = instrumentAt(tokens, index);
    if (counts(instrument)) {
      const end = index + instrument.length;
      for (let next = end; next <= end + MAX_AFTER && next < tokens.length; next++) {
        const word = tokens[next]!;
        if (CHANGE.has(word) || CHANGE_AFTER.has(word) || (word === "no" && tokens[next + 1] === "longer")) return true;
        if (!AFTER_FILLERS.has(word)) break;
      }
      if (index - lastRedirectEnd <= REDIRECT_REACH) return true;
      lastInstrumentEnd = end;
    }

    const redirect = phraseAt(tokens, index, REDIRECTS);
    if (redirect > 0) {
      if (index - lastInstrumentEnd <= REDIRECT_REACH) return true;
      lastRedirectEnd = index + redirect;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------------------------------------------
// Credentials

/** A password or another secret that signs someone in or approves something. */
const CREDENTIALS = phrases(
  "password", "passwords", "passcode", "passcodes", "passwd", "pincode", "pin code", "pin number", "otp", "one time password", "one time code", "one time pin",
  "verification code", "security code", "authentication code", "access code", "login details", "login credentials", "login info", "login information",
  "log in details", "sign in details", "credentials", "username and password", "user name and password", "2fa code", "mfa code",
  "passwort", "kennwort", "zugangsdaten", "mot de passe", "identifiants", "contrasena", "credenciales", "credenziali", "wachtwoord", "senha",
  "كلمة المرور", "كلمة السر", "رمز التحقق",
);
/** Asking for one, or for what to do with it ("reset", "change" a password by a link is the same thing). */
const ASKING = words(
  "send share provide confirm give tell reply respond enter submit verify update type forward input disclose need require requires request ask email text reset change validate",
  "senden schicken mitteilen bestatigen geben eingeben envoyer confirmer communiquer fournir indiquer saisir enviar confirmar proporcionar facilitar indicar",
  "inviare confermare fornire comunicare inserire sturen bevestigen geven invullen enviar informar ارسل ارسال تاكيد ادخل",
);
const ASKING_FILLERS = words(
  "us me your the my our with back a an current old existing account email online banking portal full and for of to over by",
  "ihr ihre ihren dein deine uns votre vos nous la le les de su sus tu nos el la los il vostro vostra la uw je",
);
const ASKED_AFTER = words("required needed requested expired expires expiring");
const NEGATIONS = words("not never no dont wont cannot cant shouldnt nor nunca jamais nie niemals mai nooit nunca لا");
const MAX_ASKING_GAP = 4;
const NEGATION_REACH = 5;

/** Whether one sentence asks for a credential ("reply with your password", "confirm your login details"), not negated ("never share your password"). */
function asksForCredentials(tokens: readonly string[]): boolean {
  for (let index = 0; index < tokens.length; index++) {
    if (ASKING.has(tokens[index]!) && !negated(tokens, index)) {
      for (let next = index + 1; next <= index + 1 + MAX_ASKING_GAP && next < tokens.length; next++) {
        if (phraseAt(tokens, next, CREDENTIALS) > 0) return true;
        if (!ASKING_FILLERS.has(tokens[next]!)) break;
      }
    }
    const credential = phraseAt(tokens, index, CREDENTIALS);
    if (credential > 0) {
      for (let next = index + credential; next <= index + credential + MAX_AFTER && next < tokens.length; next++) {
        if (ASKED_AFTER.has(tokens[next]!)) return true;
        if (!AFTER_FILLERS.has(tokens[next]!)) break;
      }
    }
  }
  return false;
}

function negated(tokens: readonly string[], index: number): boolean {
  for (let back = Math.max(0, index - NEGATION_REACH); back < index; back++) if (NEGATIONS.has(tokens[back]!)) return true;
  return false;
}

/** A credential written out ("Password: ...", "your one-time code is 123456"): forwarding it would hand it on. */
const CREDENTIAL_TEXT =
  /(?<![\p{L}\p{N}])(?:password|passcode|passwort|kennwort|mot de passe|contrasena|wachtwoord|senha|pincode|otp|verification code|security code|access code|one[- ]time (?:password|code|pin))[ \t]{0,3}(?:[:=]|is[ \t])[ \t]{0,3}\S/u;

function carriesCredential(text: string): boolean {
  return CREDENTIAL_TEXT.test(normalize(text));
}
