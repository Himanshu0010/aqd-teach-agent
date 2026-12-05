import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { enrollmentCode } from "../lib/platform/activations";
import { carriesEnrollmentCode, enrollmentCodesIn, MAX_CODE_CANDIDATES } from "../lib/platform/mail/enrollment-capture";
import { createEmailSkill } from "../lib/platform/skills";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { newAgent } from "./helpers/platform-fixtures";

const skip = !testDatabaseUrl();

/** A code of the right shape that no skill has. */
const NOBODYS = "aqd-enroll-0123456789abcdef01234567";

test("enrollmentCodesIn finds code-shaped substrings, lowercased, once each, in order", () => {
  const a = "aqd-enroll-aaaaaaaaaaaaaaaaaaaaaaaa";
  const b = "aqd-enroll-0123456789abcdef01234567";
  assert.deepEqual(enrollmentCodesIn(`Please enroll ${a.toUpperCase()}\n> ${b}\n> ${a}`), [a, b]);
  assert.deepEqual(enrollmentCodesIn(`(${a}).`), [a], "punctuation around a code does not hide it");
  assert.deepEqual(enrollmentCodesIn(""), []);
});

test("enrollmentCodesIn ignores anything that is not the shape of a code", () => {
  assert.deepEqual(enrollmentCodesIn("aqd-enroll-abc is a prefix, aqd-enroll-0123 is too short"), []);
  assert.deepEqual(enrollmentCodesIn("aqd-enroll-0123456789abcdef0123456 has 23 digits"), []);
  assert.deepEqual(enrollmentCodesIn("aqd-enroll-0123456789abcdef0123456g has a letter that is not hex"), []);
  assert.deepEqual(enrollmentCodesIn("aqd-enrol-0123456789abcdef01234567 misspells the prefix"), []);
  // The first 24 hex digits of a longer run are the code, which is how enrollBinding reads a message too.
  assert.deepEqual(enrollmentCodesIn(`${NOBODYS}89abcdef`), [NOBODYS]);
});

test("enrollmentCodesIn bounds how many codes one message can ask about", () => {
  const many = Array.from({ length: 500 }, (_, index) => `aqd-enroll-${index.toString(16).padStart(24, "0")}`).join(" ");
  const found = enrollmentCodesIn(many);
  assert.equal(found.length, MAX_CODE_CANDIDATES);
  assert.deepEqual(found, Array.from({ length: MAX_CODE_CANDIDATES }, (_, index) => `aqd-enroll-${index.toString(16).padStart(24, "0")}`));
});

test("carriesEnrollmentCode is true only for the code of an email skill that exists", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const agent = await newAgent(pool);
    const skill = await createEmailSkill(pool, agent.id, { title: "Invoice triage", goal: "Route invoices to Finance." }, "owner:test");
    const code = enrollmentCode(agent.id, skill.id);

    // The database derives the same code the application does, in any letter case, anywhere in the text.
    assert.equal(await carriesEnrollmentCode(pool, `Enroll me ${code}`), true);
    assert.equal(await carriesEnrollmentCode(pool, `Enroll me ${code.toUpperCase()}`), true);
    assert.equal(await carriesEnrollmentCode(pool, `> quoted ${NOBODYS}\n> ${code}`), true, "one real code among the others is enough");

    assert.equal(await carriesEnrollmentCode(pool, `Enroll me ${NOBODYS}`), false, "a well-formed code that belongs to no skill");
    assert.equal(await carriesEnrollmentCode(pool, "No code in this one."), false);
    assert.equal(await carriesEnrollmentCode(pool, ""), false);
    assert.equal(await carriesEnrollmentCode(pool, code.slice(0, -1)), false, "a code with its last digit cut off");
    assert.equal(await carriesEnrollmentCode(pool, `aqd-enroll-${code.slice("aqd-enroll-".length).split("").reverse().join("")}`), false, "a code reversed");
  });
});

test("carriesEnrollmentCode knows the codes of every agent's skills and never the code of a skill that is not an email skill", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const first = await newAgent(pool, "first");
    const second = await newAgent(pool, "second");
    const mine = await createEmailSkill(pool, first.id, { title: "One", goal: "Route one." }, "owner:test");
    const theirs = await createEmailSkill(pool, second.id, { title: "Two", goal: "Route two." }, "owner:test");
    assert.equal(await carriesEnrollmentCode(pool, enrollmentCode(first.id, mine.id)), true);
    assert.equal(await carriesEnrollmentCode(pool, enrollmentCode(second.id, theirs.id)), true);
    // An agent's id with another agent's skill id is not a skill.
    assert.equal(await carriesEnrollmentCode(pool, enrollmentCode(first.id, theirs.id)), false);

    // A browser skill has no feed to enroll, so its code (which the formula would give it) is not one.
    const legacyId = randomUUID();
    await pool.query("insert into skills (id, agent_id, kind, title, goal, legacy_procedure_id) values ($1, $2, 'browser_legacy', 'Browser skill', 'Click things.', 'proc-1')", [legacyId, first.id]);
    assert.equal(await carriesEnrollmentCode(pool, enrollmentCode(first.id, legacyId)), false);
  });
});
