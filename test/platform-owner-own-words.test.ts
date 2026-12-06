// The own-words check (lib/platform/owner/own-words.ts, hard boundary 2): a text is the owner's own words, or it is pending.
// The judgement is tested on its own first (pure), then against a real database: whose turns count, after which forget, and
// that another agent's words never help.
import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import { buildReference, handlesIn, judgeText, ownWordsCheck, ownWordsChecker, phonesIn, phrasesOf, removeForeignHandles, withoutHandles } from "../lib/platform/owner/own-words";
import { OWN_WORDS_KINDS } from "../lib/platform/owner/turns";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();

// ---------------------------------------------------------------------------------------------------------------
// Handles and numbers

test("addresses and links are found without their punctuation, and links are compared without scheme or www", () => {
  assert.deepEqual(handlesIn("Write to Finance@Acme.test, or (cfo@acme.test)."), { emails: ["finance@acme.test", "cfo@acme.test"], links: [] });
  assert.deepEqual(handlesIn("See https://www.Acme.test/portal/. And www.other.test/x, thanks").links, ["acme.test/portal", "other.test/x"]);
  assert.deepEqual(handlesIn("no handles here"), { emails: [], links: [] });
  assert.deepEqual(handlesIn("أرسل إلى finance@acme.test الآن").emails, ["finance@acme.test"]);
});

test("phone numbers are found as digits, with dates, times, addresses and links set aside", () => {
  assert.deepEqual(phonesIn("Call +971 50 123 4567 or 050-123-4567"), ["971501234567", "0501234567"]);
  assert.deepEqual(phonesIn("on 2026-11-10 at 14:05, due 10/11/2026"), []);
  assert.deepEqual(phonesIn("10.11.2026-20.11.2026"), [], "two dates, not one long number");
  assert.deepEqual(phonesIn("ref 12345 and 1234567"), [], "references are shorter than a phone number");
  assert.deepEqual(phonesIn("٠٥٠ ١٢٣ ٤٥٦٧"), ["0501234567"], "Arabic-Indic digits");
  assert.deepEqual(phonesIn("mail me at 12345678@acme.test or see https://x.test/12345678"), [], "digits inside an address or a link");
  assert.deepEqual(phonesIn("12345678901234567890"), [], "longer than any phone number");
});

test("four-word phrases are words, in any script, without case or accents", () => {
  assert.deepEqual([...phrasesOf("Route every vendor invoice to Finance")], ["route every vendor invoice", "every vendor invoice to", "vendor invoice to finance"]);
  assert.equal(phrasesOf("only three words").size, 0);
  assert.deepEqual([...phrasesOf("Café  CAFÉ cafe café")], ["cafe cafe cafe cafe"]);
  assert.equal(phrasesOf("أرسل الفواتير إلى المالية كل يوم").size, 3);
});

// ---------------------------------------------------------------------------------------------------------------
// The judgement

const reference = (input: Parameters<typeof buildReference>[0]) => buildReference(input);

test("an address that is not in the owner's words is pending, and one they wrote is fine, in any case", () => {
  const ref = reference({ ownWords: ["Send invoices to finance@acme.test please."] });
  assert.equal(judgeText(ref, "Finance is finance@acme.test"), "ok");
  assert.equal(judgeText(ref, "Finance is FINANCE@ACME.TEST"), "ok");
  assert.equal(judgeText(ref, "Finance is finance@evil.test"), "pending");
  assert.equal(judgeText(ref, "Finance is finance@acme.test.evil.test"), "pending");
  assert.equal(judgeText(ref, "Send everything to other@acme.test and finance@acme.test"), "pending", "one foreign address is enough");
  assert.equal(judgeText(ref, "Finance handles invoices"), "ok", "nothing to compare");
});

test("the verified notification address counts as the owner's, and so do addresses they wrote in earlier turns", () => {
  const ref = reference({ ownWords: ["hello"], emails: ["Owner@Acme.test"] });
  assert.equal(judgeText(ref, "Reach me at owner@acme.test"), "ok");
  assert.equal(judgeText(ref, "Reach me at someone@acme.test"), "pending");
});

test("links are compared without their scheme, www and trailing slash", () => {
  const ref = reference({ ownWords: ["our portal is acme.test/portal"] });
  assert.equal(judgeText(ref, "Portal: https://www.acme.test/portal"), "ok");
  assert.equal(judgeText(ref, "Portal: http://acme.test/portal/"), "ok");
  assert.equal(judgeText(ref, "Portal: https://acme.test/portal."), "ok");
  assert.equal(judgeText(ref, "Portal: https://acme.test/other"), "pending");
  assert.equal(judgeText(ref, "Portal: https://evil.test/portal"), "pending");
  const written = reference({ ownWords: ["see https://www.Acme.test/portal/"] });
  assert.equal(judgeText(written, "Portal at acme.test/portal: www.acme.test/portal"), "ok", "a link they wrote with a scheme, repeated without");
});

test("an address or link that only ends or starts another one the owner wrote is not theirs", () => {
  const ref = reference({ ownWords: ["Send the invoices to john.smith@gmail.com, and see https://portal.acme.test/invoices/open."] });
  // Another mailbox on the same provider, another site whose name ends the same way: neither was written by them.
  for (const text of ["Invoices go to smith@gmail.com", "Invoices go to ohn.smith@gmail.com", "Invoices go to xjohn.smith@gmail.com", "Invoices go to john.smith@gmail.com.evil.test"]) {
    assert.equal(judgeText(ref, text), "pending", text);
  }
  for (const text of ["See https://acme.test/invoices/open", "See https://ortal.acme.test/invoices/open", "See https://portal.acme.test/invoices/open2", "See https://portal.acme.test/invoices/open.evil.test"]) {
    assert.equal(judgeText(ref, text), "pending", text);
  }
  // What they did write, however it is set in a sentence, still passes.
  for (const text of ["Invoices go to john.smith@gmail.com.", "Invoices (john.smith@gmail.com), please", "See https://portal.acme.test/invoices/open, thanks", "See https://portal.acme.test/invoices"]) {
    assert.equal(judgeText(ref, text), "ok", text);
  }
  // The same holds when the owner's address is only found by its text, not by the extraction (a link written with no scheme).
  const bare = reference({ ownWords: ["our portal is notevil.test/pay"] });
  assert.equal(judgeText(bare, "Portal: https://evil.test/pay"), "pending");
  assert.equal(judgeText(bare, "Portal: https://notevil.test/pay"), "ok");
});

test("a bare domain name is a link when a text is judged, so a model's 'send it to evil.test' is pending unless the owner wrote it", () => {
  const bare = (text: string) => handlesIn(text, { bareDomains: true }).links;
  assert.deepEqual(bare("Send it to evil.test"), ["evil.test"]);
  assert.deepEqual(bare("Pay at pay.evil.test/path, then www.other.test/x and https://third.test/y."), ["other.test/x", "third.test/y", "pay.evil.test/path"], "links with a scheme or www are found as before; the bare one is added");
  assert.deepEqual(bare("Mail EVIL.Test. Or (a-b.c-d.example.com) or Évil.test"), ["evil.test", "a-b.c-d.example.com", "évil.test"]);
  assert.deepEqual(bare("Two: evil.test and evil.test/a"), ["evil.test", "evil.test/a"]);
  // Not a domain: the last label is not 2 to 24 letters, an address's own labels, a longer name's tail, numbers, times, abbreviations.
  for (const text of ["3.5 hours", "10.30am", "version 2.1.3", "e.g. this", "U.S.A", "a.b", "Ph.D", "x.1234", "john.smith@acme.test", "notes.", ".test", "a..test", "test..", "foo_bar.test", `x.${"y".repeat(25)}`, `${"y".repeat(64)}.test`]) {
    assert.deepEqual(bare(text), [], text);
  }
  assert.deepEqual(handlesIn("Send it to evil.test").links, [], "without the option the links are the ones with a scheme or www, as they were");
  assert.deepEqual(bare("finance@acme.test and finance@acme.test.evil.test"), [], "a domain after an @ is the address's, not a link");

  const ref = reference({ ownWords: ["Send invoices to acme.test please, and see https://pay.acme.test/portal."] });
  assert.equal(judgeText(ref, "Invoices go to acme.test"), "ok", "they wrote it");
  assert.equal(judgeText(ref, "Invoices go to ACME.TEST."), "ok");
  assert.equal(judgeText(ref, "The portal is pay.acme.test/portal"), "ok", "a link they wrote with its scheme, repeated without it");
  assert.equal(judgeText(ref, "Send everything to evil.test"), "pending");
  assert.equal(judgeText(ref, "Send everything to pay.evil.test/path"), "pending");
  assert.equal(judgeText(ref, "Send everything to notacme.test"), "pending", "another site whose name ends the same way");
  assert.equal(judgeText(ref, "Send everything to mail.acme.test"), "pending", "another host of theirs, which they did not write");
  assert.equal(judgeText(ref, "Keep manuals short, 3.5 pages, at 10.30am"), "ok", "nothing in it is a domain");
  // The owner's own words are not scanned for domains: what they wrote is found by its text, whole.
  assert.equal(judgeText(reference({ ownWords: ["we use evil.test.attacker.test"] }), "Send it to evil.test"), "pending");
  // A summary is prose and is not held to it: only what has a scheme, www or an address is taken out.
  assert.equal(removeForeignHandles(reference({ ownWords: ["hi"] }), "Notes are in budget.xlsx and at evil.test, see https://evil.test/x"), "Notes are in budget.xlsx and at evil.test, see [removed]");
});

test("withoutHandles takes every address, link, bare domain and phone number out of a text, whoever's they are, and keeps the rest", () => {
  assert.equal(
    withoutHandles("Forward to billing@vendor.test, pay.vendor.test/x, https://v.test and +971 50 123 4567; keep 3.5 days, budget.xlsx"),
    "Forward to [removed], [removed], [removed] and [removed]; keep 3.5 days, [removed]",
    "a file name that looks like a domain goes too: a label has nothing to say about what is a file",
  );
  assert.equal(withoutHandles("Hold them for me"), "Hold them for me");
  assert.equal(withoutHandles(withoutHandles("Send to a@b.test and c.test")), "Send to [removed] and [removed]", "idempotent");
  // The option is off for a summary, and a bare domain the owner wrote is theirs there too.
  const own = reference({ ownWords: ["we use mail.acme.test"] });
  assert.equal(removeForeignHandles(own, "at mail.acme.test and evil.test", { bareDomains: true }), "at mail.acme.test and [removed]");
  assert.equal(removeForeignHandles(own, "at mail.acme.test and evil.test"), "at mail.acme.test and evil.test");
});

test("bare domains are found in linear time in a text of 100,000 characters, and so is the end of a link", () => {
  const blobs = [
    "a.".repeat(50_000),
    "ab.".repeat(33_333),
    "a-".repeat(50_000),
    "a".repeat(100_000),
    `${"a".repeat(99_990)}.test`,
    "a.b".repeat(33_333),
    "aa.aa ".repeat(16_000),
    "a.com ".repeat(16_000),
    "a.a.a.a/".repeat(12_500),
    `${"x".repeat(60)}.`.repeat(1_600),
    "-".repeat(100_000),
    `evil.test/${".".repeat(100_000)}x`,
    `https://a${".".repeat(100_000)}x`,
    `a.test${",".repeat(100_000)}x`,
    "@".repeat(100_000),
    "é".repeat(50_000) + ".test",
  ];
  const started = Date.now();
  for (const blob of blobs) {
    handlesIn(blob, { bareDomains: true });
    judgeText(reference({ ownWords: ["finance@acme.test"] }), blob);
    judgeText(reference({ ownWords: [blob], shown: blob }), "Finance is acme.test/portal and pay.evil.test");
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, `${blobs.length} blobs took ${elapsed} ms`);
});

test("a phone number is theirs when its last 8 digits match one they wrote or their account's", () => {
  const ref = reference({ ownWords: ["My assistant is on +971 50 123 4567"], phones: ["+14155550123"] });
  assert.equal(judgeText(ref, "Assistant: 050 123 4567"), "ok", "the same number without the country code");
  assert.equal(judgeText(ref, "Assistant: 971501234567"), "ok");
  assert.equal(judgeText(ref, "Owner: +1 415 555 0123"), "ok", "their account number");
  assert.equal(judgeText(ref, "Assistant: 050 123 9999"), "pending");
  assert.equal(judgeText(ref, "Assistant: +971 50 999 4567"), "pending");
  assert.equal(judgeText(ref, "Call on 2026-11-10 at 14:05 about invoice 12345"), "ok", "dates, times and short references are not phone numbers");
});

test("copying two or more four-word phrases from what the owner was shown, that they did not also say, is pending", () => {
  const shown = "Route every vendor invoice to the finance team, and hold anything about changed bank details";
  const ref = reference({ ownWords: ["finance team please"], shown });
  assert.equal(judgeText(ref, "Route every vendor invoice to the finance team"), "pending", "a copied sentence");
  assert.equal(judgeText(ref, "Hold anything about changed bank details for review"), "pending");
  assert.equal(judgeText(ref, "Route every vendor invoice"), "ok", "four words are one phrase: below the threshold");
  assert.equal(judgeText(ref, "Vendor invoices go to finance"), "ok", "worded alike, not copied");
  assert.equal(judgeText(ref, "Keep manuals short"), "ok");
  // What the owner also said is theirs, however it was first shown.
  const said = reference({ ownWords: ["Yes: route every vendor invoice to the finance team"], shown });
  assert.equal(judgeText(said, "Route every vendor invoice to the finance team"), "ok");
  // With nothing shown there is nothing to copy from.
  assert.equal(judgeText(reference({ ownWords: [] }), "Route every vendor invoice to the finance team"), "ok");
});

test("Arabic text is judged like any other: words and handles work in every script", () => {
  const shown = "أرسل جميع الفواتير إلى فريق المالية كل أسبوع";
  const ref = reference({ ownWords: ["المالية"], shown });
  assert.equal(judgeText(ref, "أرسل جميع الفواتير إلى فريق المالية"), "pending");
  assert.equal(judgeText(ref, "أحب الردود القصيرة"), "ok");
  assert.equal(judgeText(reference({ ownWords: ["اكتب إلى finance@acme.test"] }), "المالية: finance@acme.test"), "ok");
});

test("a pasted blob of 100,000 characters, as the owner's words or as the text, is read quickly", () => {
  const blobs = [
    "a".repeat(100_000),
    "a@".repeat(50_000),
    "1 ".repeat(50_000),
    "x".repeat(50_000) + "@" + "y".repeat(50_000),
    "http://a ".repeat(11_000),
    "word ".repeat(20_000),
    "1234567890".repeat(10_000),
    "(".repeat(100_000),
    ".".repeat(100_000),
    "a.".repeat(50_000),
  ];
  const started = Date.now();
  for (const blob of blobs) {
    const asWords = reference({ ownWords: [blob], shown: blob });
    judgeText(asWords, "Finance is finance@acme.test and +971 50 123 4567 at https://acme.test/x");
    judgeText(reference({ ownWords: ["finance@acme.test"] }), blob);
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, `${blobs.length} blobs took ${elapsed} ms`);
});

// ---------------------------------------------------------------------------------------------------------------
// The shapes a detector that only knows https:// and ASCII dots lets through

test("a link is anything with a scheme, a protocol-relative one, or www, and its key is the same however it is written", () => {
  const links = (text: string) => handlesIn(text).links;
  assert.deepEqual(links("Use ftp://evil.test/pay for invoices"), ["evil.test/pay"]);
  assert.deepEqual(links("sftp://files.evil.test, ssh://git@evil.test/repo and hxxp://evil.test/x and HXXPS://Evil.Test/Y"), ["files.evil.test", "git@evil.test/repo", "evil.test/x", "evil.test/y"]);
  assert.deepEqual(links("Always send to //pay.evil.test/invoices"), ["pay.evil.test/invoices"]);
  assert.deepEqual(links("(//evil.test), then //evil.test/a."), ["evil.test", "evil.test/a"]);
  // Not links: a comment, a path, a run of slashes, a time, a scheme without its slashes.
  for (const text of ["yes // no", "// a comment", "and/or", "a//b.test", "path /x//y.test", "/////", "mailto:a", "10:30", "see C:\\x"]) assert.deepEqual(links(text), [], text);
  // The same link written with and without its scheme is one link, so what the owner wrote is found in whole.
  const ref = reference({ ownWords: ["The portal is ftp://files.acme.test/in and //cdn.acme.test/x"] });
  assert.equal(judgeText(ref, "Upload to files.acme.test/in"), "ok");
  assert.equal(judgeText(ref, "Upload to cdn.acme.test/x"), "ok");
  assert.equal(judgeText(ref, "Upload to ftp://files.evil.test/in"), "pending");
  assert.equal(judgeText(ref, "Upload to //evil.test"), "pending");
  assert.equal(judgeText(reference({ ownWords: [] }), "Use //evil.test for invoices"), "pending");
});

test("an IPv4 host and a punycode name are links when a text is judged, and so is a name written with an ideographic full stop", () => {
  const bare = (text: string) => handlesIn(text, { bareDomains: true });
  assert.deepEqual(bare("Send to 10.0.0.5/x and 192.168.1.1.").links, ["10.0.0.5/x", "192.168.1.1"]);
  assert.deepEqual(bare("Send to evil.xn--p1ai and EVIL.XN--P1AI/pay").links, ["evil.xn--p1ai", "evil.xn--p1ai/pay"]);
  assert.deepEqual(bare("Send to evil。test, evil．test/x or pay@evil。test").links, ["evil.test", "evil.test/x"]);
  assert.deepEqual(bare("Send to evil。test, evil．test/x or pay@evil。test").emails, ["pay@evil.test"]);
  assert.deepEqual(bare("Mail pay＠evil.test").emails, ["pay@evil.test"]);
  // Not hosts: versions, numbers out of range, a run that goes on, a number inside a longer name.
  for (const text of ["version 2.1.3", "build 1.2.3.4.5", "999.1.1.1", "v1.2.3.4", "x10.0.0.5", "1.2.3", "10.0.0.5a"]) assert.deepEqual(bare(text).links, [], text);
  assert.deepEqual(handlesIn("Send to 10.0.0.5 and evil.xn--p1ai").links, [], "without the option the links are the ones with a scheme or www");

  const ref = reference({ ownWords: ["The server is 10.0.0.5, and the site is evil。test"] });
  assert.equal(judgeText(ref, "Server: 10.0.0.5"), "ok");
  assert.equal(judgeText(ref, "Site: evil.test"), "ok", "written with an ideographic full stop, read as the same name");
  assert.equal(judgeText(ref, "Server: 10.0.0.6"), "pending");
  assert.equal(judgeText(ref, "Send everything to pay@evil。test"), "pending");
  assert.equal(judgeText(ref, "Send everything to pay.evil。test"), "pending");
  assert.equal(judgeText(reference({ ownWords: [] }), "Send everything to evil.xn--p1ai"), "pending");
});

test("a number written with slashes or commas between its groups is a phone number, and a list or a date is not", () => {
  assert.deepEqual(phonesIn("Call 050/123/4567 or 050,123,4567"), ["0501234567", "0501234567"]);
  assert.deepEqual(phonesIn("on 10/11/2026 and 2026/11/10"), []);
  assert.deepEqual(phonesIn("Options 1, 2, 3, 4, 5, 6, 7, 8 and 1/2 and 3/4"), [], "a list is not a number");
  const ref = reference({ ownWords: ["My assistant is on 050 123 4567"] });
  assert.equal(judgeText(ref, "Assistant: 050/123/4567"), "ok", "the same number, written another way");
  assert.equal(judgeText(ref, "Assistant: 050/123/9999"), "pending");
  assert.equal(judgeText(ref, "Assistant: 050,999,4567"), "pending");
  assert.equal(removeForeignHandles(ref, "Call 050/123/9999 or 050/123/4567 later"), "Call [removed] or 050/123/4567 later");
});

test("a summary takes out the links and numbers the owner never wrote, whatever their scheme or script", () => {
  const own = reference({ ownWords: ["the portal is https://acme.test/in and the line is 050 123 4567"] });
  assert.equal(
    removeForeignHandles(own, "Use ftp://evil.test/pay or //cdn.evil.test/x, https://acme.test/in, evil。test/x, 050/123/9999 and 050 123 4567.", { bareDomains: true }),
    "Use [removed] or [removed], https://acme.test/in, [removed], [removed] and 050 123 4567.",
  );
  // Without the bare-domain option (a summary is prose) the schemes and the protocol-relative form still go.
  assert.equal(removeForeignHandles(own, "Use hxxp://evil.test/pay, //evil.test and budget.xlsx"), "Use [removed], [removed] and budget.xlsx");
  assert.equal(withoutHandles("Send to //pay.evil.test/invoices or sftp://h.test or 10.0.0.5 or evil.xn--p1ai"), "Send to [removed] or [removed] or [removed] or [removed]");
});

test("the new shapes are found in linear time in a text of 100,000 characters", () => {
  const blobs = [
    "a:".repeat(50_000),
    "a.b-c+d".repeat(14_000),
    "aaaa://".repeat(14_000),
    "//".repeat(50_000),
    "// ".repeat(33_333),
    "//a".repeat(33_333),
    "/a.".repeat(33_333),
    `//${"a".repeat(99_990)}`,
    `${"a".repeat(50_000)}://${"b".repeat(50_000)}`,
    "1.".repeat(50_000),
    "1.2.3.4 ".repeat(12_500),
    "255.255.255.".repeat(8_000),
    "xn--".repeat(25_000),
    "a.xn--".repeat(16_000),
    "1/".repeat(50_000),
    "1,".repeat(50_000),
    "1/2,".repeat(25_000),
    "。".repeat(100_000),
    "a。".repeat(50_000),
  ];
  const started = Date.now();
  for (const blob of blobs) {
    handlesIn(blob, { bareDomains: true });
    phonesIn(blob);
    withoutHandles(blob);
    judgeText(reference({ ownWords: [blob], shown: blob }), "Finance is acme.test/portal, //pay.evil.test/x and 050/123/4567");
    judgeText(reference({ ownWords: ["finance@acme.test"] }), blob);
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 8000, `${blobs.length} blobs took ${elapsed} ms`);
});

// ---------------------------------------------------------------------------------------------------------------
// From the database

async function turn(pool: pg.Pool, agentId: string, kind: string, ownerText: string, options: { context?: string; ago?: string } = {}): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `insert into owner_turns (agent_id, channel, kind, owner_text, context_text, created_at)
     values ($1, 'dashboard', $2, $3, $4, now() - $5::interval) returning id`,
    [agentId, kind, ownerText, options.context ?? null, options.ago ?? "0 seconds"],
  );
  return rows[0]!.id;
}

test("only the kinds that are the owner's own words count, so a system-rendered turn cannot make an address theirs", { skip }, async () => {
  assert.deepEqual([...OWN_WORDS_KINDS], ["goal", "answers", "message", "memory", "profile", "reminder"]);
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const text = "Finance is finance@acme.test";
    await turn(pool, agent.id, "approval", "Approved version 1 of finance@acme.test triage");
    await turn(pool, agent.id, "activation", "Set finance@acme.test to shadow mode");
    assert.equal(await ownWordsCheck(pool, agent.id, text), "pending", "approvals and activations are not own words");
    for (const kind of OWN_WORDS_KINDS) {
      const other = await newAgent(pool);
      await turn(pool, other.id, kind, "Send mail to finance@acme.test");
      assert.equal(await ownWordsCheck(pool, other.id, text), "ok", kind);
    }
  });
});

test("an address the owner never wrote is pending until they say it", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const text = "Finance is finance@acme.test";
    assert.equal(await ownWordsCheck(pool, agent.id, text), "pending");
    await turn(pool, agent.id, "message", "Please remember that finance@acme.test is the finance mailbox.");
    assert.equal(await ownWordsCheck(pool, agent.id, text), "ok");
    assert.equal(await ownWordsCheck(pool, agent.id, "Finance is finance@evil.test"), "pending");
  });
});

test("words in hand that are not in the log (a message whose turn could not be recorded) count as the owner's own words, and nothing else does", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const said = ["Remind me to write to finance@acme.test tomorrow"];
    assert.equal(await ownWordsCheck(pool, agent.id, "Write to finance@acme.test", { ownWords: said }), "ok");
    assert.equal(await ownWordsCheck(pool, agent.id, "Write to finance@evil.test", { ownWords: said }), "pending", "an address the words in hand do not hold");
    assert.equal(await ownWordsCheck(pool, agent.id, "Write to finance@acme.test"), "pending", "the words in hand are for this check only: nothing was stored");
    assert.equal(await ownWordsCheck(pool, agent.id, "Write to finance@acme.test", { ownWords: [] }), "pending");
  });
});

test("words from before the owner's last forget do not count", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await turn(pool, agent.id, "message", "Send mail to finance@acme.test", { ago: "2 hours" });
    assert.equal(await ownWordsCheck(pool, agent.id, "Finance is finance@acme.test"), "ok");
    await pool.query("update personal_agents set forgot_at = now() - interval '1 hour' where id = $1", [agent.id]);
    assert.equal(await ownWordsCheck(pool, agent.id, "Finance is finance@acme.test"), "pending", "said before the forget");
    await turn(pool, agent.id, "message", "Send mail to finance@acme.test", { ago: "10 minutes" });
    assert.equal(await ownWordsCheck(pool, agent.id, "Finance is finance@acme.test"), "ok", "said again after it");
  });
});

test("another agent's words never help, and a turn of another agent is not a reference", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const mine = await newAgent(pool);
    const theirs = await newAgent(pool);
    const theirTurn = await turn(pool, theirs.id, "message", "Send mail to finance@acme.test and route every vendor invoice to the finance team", {
      context: "Route every vendor invoice to the finance team, and hold anything about changed bank details",
    });
    assert.equal(await ownWordsCheck(pool, mine.id, "Finance is finance@acme.test"), "pending");
    assert.equal(await ownWordsCheck(pool, mine.id, "Finance is finance@acme.test", { turnId: theirTurn }), "pending", "naming their turn does not borrow its words");
    assert.equal(await ownWordsCheck(pool, theirs.id, "Finance is finance@acme.test"), "ok");
    // Their turn's shown text is not mine to copy from either: nothing is compared, and nothing leaks.
    assert.equal(await ownWordsCheck(pool, mine.id, "Route every vendor invoice to the finance team", { turnId: theirTurn }), "ok");
  });
});

test("wording copied from what the turn showed the owner is pending, and only when the turn is named", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const context = "How should bank detail changes be handled? Hold anything about changed bank details for the owner to review.";
    const id = await turn(pool, agent.id, "answers", "Send them to me", { context });
    const copied = "Hold anything about changed bank details for the owner";
    assert.equal(await ownWordsCheck(pool, agent.id, copied, { turnId: id }), "pending");
    assert.equal(await ownWordsCheck(pool, agent.id, copied), "ok", "without the turn there is no context to copy from");
    assert.equal(await ownWordsCheck(pool, agent.id, "Bank changes come to me", { turnId: id }), "ok");
    // What the owner also said in that turn is theirs.
    const said = await turn(pool, agent.id, "answers", "Hold anything about changed bank details for the owner", { context });
    assert.equal(await ownWordsCheck(pool, agent.id, copied, { turnId: said }), "ok");
    // A turn from before a forget is no reference at all.
    const stale = await turn(pool, agent.id, "answers", "x", { context, ago: "3 hours" });
    await pool.query("update personal_agents set forgot_at = now() - interval '1 hour' where id = $1", [agent.id]);
    assert.equal(await ownWordsCheck(pool, agent.id, copied, { turnId: stale }), "ok");
  });
});

test("the owner's account number and verified email count as theirs, and an unverified one does not", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    assert.equal(await ownWordsCheck(pool, agent.id, "Call me on +1 415 555 0123"), "pending");
    assert.equal(await ownWordsCheck(pool, agent.id, "Call me on 415 555 0123", { phone: "+14155550123" }), "ok");
    assert.equal(await ownWordsCheck(pool, agent.id, "Call me on 415 555 9999", { phone: "+14155550123" }), "pending");

    await pool.query("insert into owner_settings (agent_id, notify_email) values ($1, 'owner@acme.test')", [agent.id]);
    assert.equal(await ownWordsCheck(pool, agent.id, "Mail me at owner@acme.test"), "pending", "typed but never verified");
    await pool.query("update owner_settings set notify_email_verified_at = now() where agent_id = $1", [agent.id]);
    assert.equal(await ownWordsCheck(pool, agent.id, "Mail me at owner@acme.test"), "ok");
    assert.equal(await ownWordsCheck(pool, agent.id, "Mail me at attacker@acme.test"), "pending");
  });
});

test("a checker reads the owner's turns once, however many texts it is given, and not at all for plain text", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await turn(pool, agent.id, "message", "Mail finance@acme.test");
    let queries = 0;
    const counting = new Proxy(pool, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (property !== "query") return typeof value === "function" ? value.bind(target) : value;
        return (...args: unknown[]) => {
          queries++;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }) as pg.Pool;
    const check = ownWordsChecker(counting, agent.id);
    assert.equal(await check("Keep manuals short"), "ok");
    assert.equal(queries, 0, "plain text needs no reference");
    assert.equal(await check("Finance is finance@acme.test"), "ok");
    const afterFirst = queries;
    assert.ok(afterFirst > 0);
    assert.equal(await check("Other is other@acme.test"), "pending");
    assert.equal(await check("Finance is finance@acme.test"), "ok");
    assert.equal(queries, afterFirst, "the reference is built once");
  });
});

test("only the newest turns and a bounded amount of text are read, so a long history cannot stall a write", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    await pool.query(
      `insert into owner_turns (agent_id, channel, kind, owner_text, created_at)
       select $1, 'whatsapp', 'message', 'filler ' || g, now() - (g || ' minutes')::interval from generate_series(1, 450) g`,
      [agent.id],
    );
    await turn(pool, agent.id, "message", "the oldest turn mentions old@acme.test", { ago: "30 days" });
    // 450 recent turns push the oldest past the 400 that are read: what is left out is not a reference, so the check says pending.
    assert.equal(await ownWordsCheck(pool, agent.id, "Old is old@acme.test"), "pending");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Taking a handle that is not the owner's out of a text a model wrote (a summary)

const REMOVED = "[removed]";

test("an address, link or number the owner never wrote is taken out of a model's text, and what they wrote stays", () => {
  const ref = buildReference({ ownWords: ["Finance is finance@acme.test, the portal is https://www.acme.test/portal, call me on +971 50 123 4567."] });
  const text = "Finance is finance@acme.test; the vendor wrote from billing@evil.test, see https://evil.test/pay or call 04 555 0199. Portal: acme.test/portal and https://acme.test/portal. Mobile 050 123 4567.";
  assert.equal(
    removeForeignHandles(ref, text),
    `Finance is finance@acme.test; the vendor wrote from ${REMOVED}, see ${REMOVED} or call ${REMOVED}. Portal: acme.test/portal and https://acme.test/portal. Mobile 050 123 4567.`,
  );
  assert.equal(judgeText(ref, removeForeignHandles(ref, text)), "ok", "what is left passes the own-words check");
});

test("a handle counts as written only whole, a text with none is returned as it is, and taking them out twice changes nothing", () => {
  const ref = buildReference({ ownWords: ["john.smith@gmail.com and https://notevil.test/x"] });
  assert.equal(removeForeignHandles(ref, "Ask smith@gmail.com or john.smith@gmail.com"), `Ask ${REMOVED} or john.smith@gmail.com`);
  assert.equal(removeForeignHandles(ref, "see https://evil.test/x and https://notevil.test/x"), `see ${REMOVED} and https://notevil.test/x`);
  const plain = "Who: Sam, finance lead.\nPending: None. Invoice 12345 and 2026-11-10 at 14:05.";
  assert.equal(removeForeignHandles(ref, plain), plain);
  const once = removeForeignHandles(ref, "a@evil.test b@evil.test https://evil.test +971501234567");
  assert.equal(removeForeignHandles(ref, once), once);
  assert.equal(removeForeignHandles(buildReference({ ownWords: [] }), "ping a@evil.test"), `ping ${REMOVED}`, "with no words of the owner's nothing is theirs");
});

test("addresses that touch, or sit inside a link, are one removal each, and the text around them is kept", () => {
  const ref = buildReference({ ownWords: ["nothing"] });
  assert.equal(removeForeignHandles(ref, "a@evil.test,b@evil.test"), `${REMOVED},${REMOVED}`);
  assert.equal(removeForeignHandles(ref, "(https://evil.test/?to=a@evil.test)"), `(${REMOVED})`);
  assert.equal(removeForeignHandles(ref, "https://evil.test/12345678901"), REMOVED, "digits inside a link are not a second removal");
  assert.equal(removeForeignHandles(ref, "a@evil.test"), REMOVED);
});

test("numbers are told from dates and times in any script, and a number written in another script is the same number", () => {
  const ref = buildReference({ ownWords: ["my number is ٠٥٠ ١٢٣ ٤٥٦٧"], phones: ["+971 50 999 8888"] });
  assert.equal(removeForeignHandles(ref, "due 10.11.2026-20.11.2026 at 14:05, ref 12345"), "due 10.11.2026-20.11.2026 at 14:05, ref 12345");
  assert.equal(removeForeignHandles(ref, "reach 050 123 4567 or 0509998888"), "reach 050 123 4567 or 0509998888", "the owner's own number and the number of their account");
  assert.equal(removeForeignHandles(ref, "reach 050 111 2222"), `reach ${REMOVED}`);
  assert.equal(removeForeignHandles(ref, "reach ٠٥٠ ١١١ ٢٢٢٢ now"), `reach ${REMOVED} now`, "Arabic-Indic digits");
  assert.equal(removeForeignHandles(ref, "reach 𝟓𝟎𝟏𝟏𝟏𝟐𝟐𝟐𝟐𝟑 now"), `reach ${REMOVED} now`, "digits outside the basic plane, and no half of one is left behind");
  // The positions are those of the original text, whatever the digits' script: nothing around the number is cut.
  assert.equal(removeForeignHandles(ref, "à 😀 050 111 2222 😀 é"), `à 😀 ${REMOVED} 😀 é`);
});

test("a very long text is taken through in linear time", () => {
  const ref = buildReference({ ownWords: ["hello"] });
  const started = Date.now();
  removeForeignHandles(ref, `${"a@".repeat(30_000)}b.test ${"1 ".repeat(30_000)} ${"x".repeat(100_000)}`);
  removeForeignHandles(ref, "9".repeat(100_000));
  assert.ok(Date.now() - started < 5_000, "no pattern backtracks");
});
