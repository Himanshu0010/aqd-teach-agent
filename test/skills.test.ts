import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { init, setProvider } from "@flue/runtime";
import { parseSkillMarkdown } from "@flue/runtime/internal";
import { start, sqlite } from "@flue/runtime/node";

// Load the app after changing directory so its runs store is an isolated temporary directory.
test("saved Flue skills are private, writable and activated from a stable run snapshot", async () => {
  const original = process.cwd();
  const tmp = await mkdtemp(path.join(os.tmpdir(), "aqd-skill-test-"));
  process.chdir(tmp);
  process.env.RUNNER_MODEL = "faux/test";
  const { getProcedureSkill, loadProcedureRun, saveTask } = await import("../lib/procedures");
  const { MAX_SKILL_BYTES, skillFile, taskSkillName } = await import("../lib/skills");
  const { assignOwner } = await import("../lib/ownership");
  const { credentialsPath, login, provisionTestUsers, sessionCookie } = await import("../lib/auth");
  const { GET, PUT } = await import("../app/api/procedures/[id]/skill/route");
  const { store } = await import("../lib/store");
  const { Runner } = await import("../agents/runner");
  const a = "teaching-a-123";
  const b = "teaching-b-123";
  const task = { title: "Test\n---\nname: injected", goal: "Do A", start_url: "https://example.com/", inputs: [], instructions: "Distinct instruction A", approval_before: ["Send"], done_when: ["Done"], stop_and_ask_if: ["Stuck"], questions: [] };
  try {
    await mkdir(path.join(tmp, "runs", a), { recursive: true });
    await saveTask(a, task);
    const name = taskSkillName(a);
    const content = await readFile(skillFile(a), "utf8");
    const parsed = parseSkillMarkdown(content, { directoryName: name, path: "SKILL.md" });
    assert.equal(parsed.name, taskSkillName(a));
    assert.match(parsed.body, /Distinct instruction A/);
    assert.match(parsed.body, /name: injected/);
    await saveTask(a, { ...task, instructions: "Updated instruction A" });
    assert.match(await readFile(skillFile(a), "utf8"), /Updated instruction A/);
    assert.throws(() => taskSkillName("../../outside"));

    await mkdir(path.join(tmp, "runs", b), { recursive: true });
    await writeFile(path.join(tmp, "runs", b, "procedure.json"), JSON.stringify({ ...task, title: "Legacy", steps: [{ instruction: "Legacy instruction B" }] }));
    const legacy = await getProcedureSkill(b);
    assert.match(legacy.content, /Legacy instruction B/);
    assert.equal(legacy.customized, false);
    await assert.rejects(readFile(path.join(tmp, "runs", b, "task.json")));

    await provisionTestUsers(["+12025550100", "+12025550101"]);
    const credentials = JSON.parse(await readFile(credentialsPath, "utf8")) as { phone: string; password: string }[];
    const [owner, other] = await Promise.all(credentials.map((entry) => login(entry.phone, entry.password)));
    assert.ok(owner.status === "ok" && other.status === "ok");
    await assignOwner("teaching", a, owner.user.id);
    const origin = "http://localhost:4310";
    const url = `${origin}/api/procedures/${a}/skill`;
    const ctx = { params: Promise.resolve({ id: a }) };
    const request = (token?: string, body?: unknown) => {
      const headers = token ? { origin, cookie: sessionCookie(token, new Request(url)).split(";")[0] } : undefined;
      return new Request(url, { method: body === undefined ? "GET" : "PUT", headers, body: body === undefined ? undefined : JSON.stringify(body) });
    };
    assert.equal((await GET(request(), ctx)).status, 401);
    assert.equal((await GET(request(other.token), ctx)).status, 404);
    const initialResponse = await GET(request(owner.token), ctx);
    assert.equal(initialResponse.status, 200);
    assert.equal(initialResponse.headers.get("cache-control"), "no-store");
    const initial = await initialResponse.json();
    assert.equal(initial.customized, false);
    const manual = initial.content.replace(/^description: .*$/m, "description: Edited purpose.").replace("Updated instruction A", "Manually authored steps.");
    assert.equal((await PUT(request(other.token, { content: manual, revision: initial.revision }), ctx)).status, 404);
    assert.equal((await PUT(request(owner.token, { content: manual.replace(name, "new-name"), revision: initial.revision }), ctx)).status, 400);
    assert.equal((await PUT(request(owner.token, { content: "a".repeat(MAX_SKILL_BYTES + 1), revision: initial.revision }), ctx)).status, 413);
    const edits = await Promise.all([
      PUT(request(owner.token, { content: manual, revision: initial.revision }), ctx),
      PUT(request(owner.token, { content: manual, revision: initial.revision }), ctx),
    ]);
    assert.deepEqual(edits.map((res) => res.status).sort(), [200, 409]);
    const updated = await edits.find((res) => res.ok)!.json();
    assert.equal(updated.content, manual);
    assert.equal(updated.customized, true);
    assert.notEqual(updated.revision, initial.revision);
    assert.equal((await PUT(request(owner.token, { content: manual, revision: initial.revision }), ctx)).status, 409);
    await saveTask(a, { ...task, instructions: "Different generated instructions", done_when: ["New check"] });
    assert.equal((await getProcedureSkill(a)).content, manual);
    const snapshot = await loadProcedureRun(a);
    assert.equal(snapshot.skill.description, "Edited purpose.");
    assert.deepEqual(snapshot.task.done_when, ["New check"]);
    const later = manual.replace("Manually authored steps.", "Later edited steps.");
    assert.equal((await PUT(request(owner.token, { content: later, revision: updated.revision }), ctx)).status, 200);
    assert.match(await readFile(skillFile(a), "utf8"), /Later edited steps/);

    const faux = fauxProvider({ provider: "faux", models: [{ id: "test" }] });
    setProvider(faux.provider);
    const contexts: string[] = [];
    faux.setResponses([
      (context) => { contexts.push(JSON.stringify(context)); return fauxAssistantMessage([fauxToolCall("activate_skill", { name })], { stopReason: "toolUse" }); },
      (context) => { contexts.push(JSON.stringify(context)); return fauxAssistantMessage([fauxToolCall("activate_skill", { name: taskSkillName(b) })], { stopReason: "toolUse" }); },
      (context) => { contexts.push(JSON.stringify(context)); return fauxAssistantMessage("done"); },
    ]);
    const flue = await start({ agents: [Runner], db: sqlite(":memory:") });
    try {
      store.runs.set("run-test-a", { id: "run-test-a", procedureId: a, ...snapshot, inputs: {}, trail: "", tools: [] } as never);
      const agent = init(Runner, { id: "run-test-a" });
      await agent.read(await agent.dispatch("Start task."));
      assert.match(contexts[0], new RegExp(name));
      assert.match(contexts[0], /Edited purpose/);
      assert.doesNotMatch(contexts[0], new RegExp(taskSkillName(b)));
      assert.doesNotMatch(contexts[0], /Manually authored steps/);
      assert.match(contexts[1], /Manually authored steps/);
      assert.doesNotMatch(contexts[1], /Later edited steps|Different generated instructions/);
      assert.doesNotMatch(contexts[2], /Legacy instruction B/);
      assert.match(contexts[2], /Available skills/i);
    } finally {
      store.runs.delete("run-test-a");
      await flue.stop();
    }
  } finally {
    process.chdir(original);
    await rm(tmp, { recursive: true, force: true });
  }
});
