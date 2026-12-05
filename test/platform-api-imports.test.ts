// Uploads and narration through the owner APIs: .eml batches, one CSV, the template, size and count limits, and the
// transcription of a recording. Every limit is checked on the bytes actually received.
import { formOf, send, testDatabaseUrl, withApi, withEnv } from "./helpers/platform-api";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as skillsRoute from "../app/api/agent/skills/route";
import * as importsRoute from "../app/api/agent/skills/[id]/imports/route";
import * as templateRoute from "../app/api/agent/skills/[id]/imports/template/route";
import * as narrationRoute from "../app/api/agent/skills/[id]/narration/route";
import * as skillRoute from "../app/api/agent/skills/[id]/route";
import { CSV_TEMPLATE } from "../lib/platform/sources/csv";
import type { EmailSkillDetail, ImportResultView } from "../lib/platform/views";
import { invoiceCsv } from "./fixtures/research-data";
import { buildMessage } from "./fixtures/mail";

const skip = !testDatabaseUrl();
const MiB = 1024 * 1024;

const eml = (id: string, subject = "Invoice INV-1") =>
  buildMessage({
    headers: [["From", "billing@vendor.example.com"], ["To", "finance-team@example.org"], ["Subject", subject], ["Date", "Mon, 02 Mar 2026 09:15:00 +0000"], ["Message-ID", `<${id}@vendor.example.com>`]],
    body: "Please find the invoice attached.",
  });

async function newSkill(api: Parameters<Parameters<typeof withApi>[0]>[0]): Promise<string> {
  const created = await send(skillsRoute.POST, api.alice, "POST", "/api/agent/skills", { body: { title: "Invoice triage", goal: "Forward invoices to Finance." } });
  assert.equal(created.status, 201, created.text);
  return (created.body as EmailSkillDetail).skill.id;
}

test("a batch of .eml files is imported, and each file that cannot be used is reported with its reason", { skip }, async () => {
  await withApi(async (api) => {
    const id = await newSkill(api);
    const url = `/api/agent/skills/${id}/imports`;
    const reply = await send(importsRoute.POST, api.alice, "POST", url, {
      id,
      form: formOf([
        { name: "one.eml", content: eml("one") },
        { name: "two.EML", content: eml("two", "Invoice INV-2") },
        { name: "again.eml", content: eml("one") },
        { name: "blank.eml", content: "   \r\n" },
        { name: "no-date.eml", content: buildMessage({ headers: [["From", "a@vendor.example.com"], ["To", "b@example.org"], ["Subject", "No date"], ["Message-ID", "<nodate@x>"]], body: "Hello." }) },
        { name: ".DS_Store", content: "junk" },
      ]),
    });
    assert.equal(reply.status, 200, reply.text);
    const result = reply.body as ImportResultView;
    assert.equal(result.kind, "eml");
    assert.equal(result.accepted, 2);
    assert.deepEqual(
      result.excluded.map((entry) => [entry.name, entry.reason]).sort(),
      [[".DS_Store", "unsupported"], ["again.eml", "duplicate"], ["blank.eml", "empty"], ["no-date.eml", "malformed"]],
    );
    assert.ok(result.excluded.find((entry) => entry.reason === "malformed")?.detail);
    const detail = (await send(skillRoute.GET, api.alice, "GET", `/api/agent/skills/${id}`, { id })).body as EmailSkillDetail;
    assert.deepEqual([detail.imports.open?.examples, detail.imports.open?.accepted, detail.imports.open?.excluded], [2, 2, 3], "the source keeps its own counts (the unsupported file never reached it)");
    assert.equal(detail.imports.open?.sourceId, result.sourceId);

    // A second upload adds to the same open source.
    const more = (await send(importsRoute.POST, api.alice, "POST", url, { id, form: formOf([{ name: "three.eml", content: eml("three", "Invoice INV-3") }]) })).body as ImportResultView;
    assert.equal(more.sourceId, result.sourceId);
    assert.equal(((await send(skillRoute.GET, api.alice, "GET", `/api/agent/skills/${id}`, { id })).body as EmailSkillDetail).imports.open?.examples, 3);
  });
});

test("a CSV is imported with its bad rows reported by line, and the template is the format the importer reads", { skip }, async () => {
  await withApi(async (api) => {
    const id = await newSkill(api);
    const url = `/api/agent/skills/${id}/imports`;
    const csv = `${invoiceCsv(4)}<bad@x>,t-bad,2026-03-01T09:00:00Z,billing@vendor.example.com,x@example.org,Odd,body,archive,\r\n`;
    const reply = await send(importsRoute.POST, api.alice, "POST", url, { id, form: formOf([{ name: "examples.csv", content: csv, type: "text/csv" }]) });
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.body.kind, "csv");
    assert.equal(reply.body.accepted, 4);
    assert.deepEqual(reply.body.excluded.map((entry: { name: string; reason: string }) => [entry.name, entry.reason]), [["row 6", "malformed"]]);

    const template = await send(templateRoute.GET, api.alice, "GET", `${url}/template`, { id });
    assert.equal(template.status, 200);
    assert.equal(template.text, CSV_TEMPLATE);
    assert.match(template.headers.get("content-type") ?? "", /^text\/csv/);
    assert.match(template.headers.get("content-disposition") ?? "", /attachment; filename="example-mail-template\.csv"/);
    // What the template shows is accepted as is.
    const roundTrip = await send(importsRoute.POST, api.alice, "POST", url, { id, form: formOf([{ name: "template.csv", content: template.text }]) });
    assert.deepEqual([roundTrip.status, roundTrip.body.accepted], [200, 1]);
  });
});

test("uploads outside the rules are refused, and refused whole", { skip }, async () => {
  await withApi(async (api) => {
    const id = await newSkill(api);
    const url = `/api/agent/skills/${id}/imports`;
    const upload = (files: Parameters<typeof formOf>[0]) => send(importsRoute.POST, api.alice, "POST", url, { id, form: formOf(files) });
    const refused = async (reply: Promise<{ status: number; body: { code?: string } }>, status: number, code: string) => {
      const answer = await reply;
      assert.deepEqual([answer.status, answer.body.code], [status, code]);
    };

    await refused(send(importsRoute.POST, api.alice, "POST", url, { id, body: { files: [] } }), 415, "unsupported_media_type");
    await refused(send(importsRoute.POST, api.alice, "POST", url, { id, form: new FormData() }), 400, "invalid_request");
    await refused(upload([{ name: "a.csv", content: invoiceCsv(2) }, { name: "b.csv", content: invoiceCsv(2) }]), 400, "invalid_request");
    await refused(upload([{ name: "a.csv", content: invoiceCsv(2) }, { name: "a.eml", content: eml("a") }]), 400, "invalid_request");
    await refused(upload([{ name: "notes.txt", content: "nothing here" }]), 400, "invalid_request");
    await refused(upload([{ name: "bad.csv", content: "not,the,right,header\r\n1,2,3,4\r\n" }]), 400, "invalid_request");
    await refused(upload([{ name: "empty.csv", content: "message_id,thread_id,date,from,to,subject,body,outcome_action,outcome_destination\r\n" }]), 400, "invalid_request");
    await refused(upload(Array.from({ length: 201 }, (_, index) => ({ name: `m${index}.eml`, content: "x" }))), 400, "invalid_request");

    // Nothing was stored by any of them.
    assert.equal(((await send(skillRoute.GET, api.alice, "GET", `/api/agent/skills/${id}`, { id })).body as EmailSkillDetail).imports.open, null);

    // Size: files that add up to more than 10 MiB, and a body that is over the limit with its framing.
    await refused(upload([{ name: "big.eml", content: new Uint8Array(10 * MiB + 1).fill(65) }]), 413, "too_large");
    await refused(upload([{ name: "huge.eml", content: new Uint8Array(12 * MiB).fill(65) }]), 413, "too_large");
  });
});

test("a recording is transcribed with the existing transcriber, and nothing is stored", { skip }, async () => {
  await withApi(async (api) => {
    const id = await newSkill(api);
    const url = `/api/agent/skills/${id}/narration`;
    const audio = (bytes: number, type = "audio/webm") => formOf([{ name: "narration.webm", content: new Uint8Array(bytes).fill(1), type }], "audio");

    // Without a key the owner is told to type instead, whatever is sent.
    const unavailable = await send(narrationRoute.POST, api.alice, "POST", url, { id, form: audio(10) });
    assert.deepEqual([unavailable.status, unavailable.body.code], [503, "narration_not_configured"]);
    assert.match(unavailable.body.error, /Type the description/);

    const original = globalThis.fetch;
    const calls: { url: string; auth: string | null; type: string; size: number; model: string }[] = [];
    let respond: () => Response = () => Response.json({ text: "  Invoices go to Finance.  " });
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      const file = form.get("file") as File;
      calls.push({ url: String(input), auth: new Headers(init?.headers).get("authorization"), type: file.type, size: file.size, model: String(form.get("model")) });
      return respond();
    }) as typeof fetch;
    try {
      await withEnv({ OPENAI_API_KEY: "sk-test-key-not-real" }, async () => {
        const ok = await send(narrationRoute.POST, api.alice, "POST", url, { id, form: audio(2048, "audio/webm;codecs=opus") });
        assert.equal(ok.status, 200, ok.text);
        assert.deepEqual(ok.body, { transcript: "Invoices go to Finance." });
        assert.deepEqual([calls.length, calls[0]!.url, calls[0]!.auth, calls[0]!.type, calls[0]!.size], [1, "https://api.openai.com/v1/audio/transcriptions", "Bearer sk-test-key-not-real", "audio/webm", 2048]);

        // `new` narrates before the skill exists, which is how the create form starts.
        const fresh = await send(narrationRoute.POST, api.alice, "POST", "/api/agent/skills/new/narration", { id: "new", form: audio(10) });
        assert.deepEqual([fresh.status, fresh.body.transcript], [200, "Invoices go to Finance."]);

        assert.equal((await send(narrationRoute.POST, api.alice, "POST", url, { id, form: formOf([]) })).status, 400, "no recording");
        assert.equal((await send(narrationRoute.POST, api.alice, "POST", url, { id, form: audio(0) })).status, 400, "an empty recording");
        assert.equal((await send(narrationRoute.POST, api.alice, "POST", url, { id, form: audio(10, "video/mp4") })).status, 400, "not audio");
        assert.equal((await send(narrationRoute.POST, api.alice, "POST", url, { id, body: { audio: "x" } })).status, 415);
        const tooLarge = await send(narrationRoute.POST, api.alice, "POST", url, { id, form: audio(25 * MiB + 1) });
        assert.deepEqual([tooLarge.status, tooLarge.body.code], [413, "too_large"]);
        assert.equal((await send(narrationRoute.POST, api.alice, "POST", url, { id, form: audio(27 * MiB) })).status, 413);
        const atTheLimit = await send(narrationRoute.POST, api.alice, "POST", url, { id, form: audio(25 * MiB) });
        assert.equal(atTheLimit.status, 200, "exactly 25 MB is allowed");

        // A provider failure is reported without its message.
        respond = () => Response.json({ error: { message: "secret provider detail" } }, { status: 500 });
        const failed = await send(narrationRoute.POST, api.alice, "POST", url, { id, form: audio(10) });
        assert.deepEqual([failed.status, failed.body.code], [502, "transcription_failed"]);
        assert.ok(!failed.text.includes("secret provider detail"));
        // Silence is an empty transcript, not an error.
        respond = () => Response.json({ text: "" });
        assert.deepEqual((await send(narrationRoute.POST, api.alice, "POST", url, { id, form: audio(10) })).body, { transcript: "" });
      });
    } finally {
      globalThis.fetch = original;
    }
    const kept = (await send(skillRoute.GET, api.alice, "GET", `/api/agent/skills/${id}`, { id })).body as EmailSkillDetail;
    assert.equal(kept.skill.intent.narration, undefined, "transcribing stores nothing on the skill");
  });
});
