import assert from "node:assert/strict";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { WAMessage } from "@whiskeysockets/baileys";
import { incomingWhatsAppText, openWhatsAppAuth } from "../lib/whatsapp/transport";

const now = () => ({
  key: { id: "INBOUND-1", remoteJid: "12025550100:2@s.whatsapp.net", fromMe: false },
  message: { extendedTextMessage: { text: " Check the dashboard ", contextInfo: { stanzaId: "QUESTION-1" } } },
  messageTimestamp: 1796400000,
}) satisfies WAMessage;
const unmapped = async () => undefined;

test("only real-time incoming personal texts reach the bot and replies preserve the anchor", async () => {
  const message = now();
  assert.deepEqual(await incomingWhatsAppText("notify", message, unmapped), {
    phone: "+12025550100",
    target: { jid: "12025550100@s.whatsapp.net", id: "INBOUND-1" },
    text: "Check the dashboard",
    quotedId: "QUESTION-1",
    timestamp: 1796400000,
  });
  assert.equal((await incomingWhatsAppText("notify", { ...message, messageTimestamp: 0 }, unmapped))?.timestamp, undefined);
  assert.equal(await incomingWhatsAppText("append", message, unmapped), undefined);
  assert.equal(await incomingWhatsAppText("notify", { ...message, key: { ...message.key, fromMe: true } }, unmapped), undefined);
  assert.equal(await incomingWhatsAppText("notify", { ...message, key: { ...message.key, fromMe: undefined } }, unmapped), undefined);
  for (const remoteJid of ["12025550100@g.us", "12025550100@newsletter", "status@broadcast", "12025550100@c.us"]) {
    assert.equal(await incomingWhatsAppText("notify", { ...message, key: { ...message.key, remoteJid } }, unmapped), undefined);
  }
  assert.equal(await incomingWhatsAppText("notify", { ...message, message: { imageMessage: { caption: "A description" } } }, unmapped), undefined);
  assert.equal(await incomingWhatsAppText("notify", { ...message, message: { conversation: "x".repeat(4097) } }, unmapped), undefined);

  const misplacedQuote = { ...message, message: { extendedTextMessage: { text: "Approve", contextInfo: { stanzaId: "WRONG", remoteJid: "12025550101@s.whatsapp.net" } } } };
  assert.equal((await incomingWhatsAppText("notify", misplacedQuote, unmapped))?.quotedId, undefined);
});

test("LID digits never become a phone number and contradictory verified pairs are ignored", async () => {
  const message = now();
  const lid = { ...message, key: { ...message.key, remoteJid: "87654321:4@lid" } };
  const withAlternate = { ...lid, key: { ...lid.key, remoteJidAlt: "12025550100:2@s.whatsapp.net" } };
  assert.equal(await incomingWhatsAppText("notify", lid, unmapped), undefined);
  assert.equal((await incomingWhatsAppText("notify", withAlternate, unmapped))?.phone, "+12025550100");
  assert.equal((await incomingWhatsAppText("notify", lid, async () => "12025550100@s.whatsapp.net"))?.target.jid, "87654321@lid");
  assert.equal(await incomingWhatsAppText("notify", withAlternate, async () => "12025550101@s.whatsapp.net"), undefined);
  assert.equal(await incomingWhatsAppText("notify", lid, async () => "12025550100@g.us"), undefined);
  const aliasQuote = {
    ...withAlternate,
    message: { extendedTextMessage: { text: "Approve", contextInfo: { stanzaId: "CHECKPOINT", remoteJid: "12025550100@s.whatsapp.net" } } },
  };
  assert.equal((await incomingWhatsAppText("notify", aliasQuote, unmapped))?.quotedId, "CHECKPOINT");
});

test("WhatsApp credentials and modern Signal keys survive a store restart", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aqd-whatsapp-auth-"));
  try {
    const initial = await openWhatsAppAuth(directory);
    const privateKey = Buffer.from(initial.state.creds.noiseKey.private);
    initial.saveCreds({ registered: true });
    await initial.state.keys.set({
      "lid-mapping": { "87654321_reverse": "12025550100" },
      "device-list": { "12025550100": ["1", "2"] },
      session: { peer: Buffer.from([13, 2, 9]) },
      tctoken: { peer: { token: Buffer.from([7]), timestamp: "123" } },
    });
    initial.close();

    const second = await openWhatsAppAuth(directory);
    try {
      assert.equal(second.state.creds.registered, true);
      assert.deepEqual(Buffer.from(second.state.creds.noiseKey.private), privateKey);
      assert.equal((await second.state.keys.get("lid-mapping", ["87654321_reverse"]))["87654321_reverse"], "12025550100");
      assert.deepEqual((await second.state.keys.get("device-list", ["12025550100"]))["12025550100"], ["1", "2"]);
      assert.deepEqual(Buffer.from((await second.state.keys.get("session", ["peer"])).peer), Buffer.from([13, 2, 9]));
      assert.deepEqual(Buffer.from((await second.state.keys.get("tctoken", ["peer"])).peer.token!), Buffer.from([7]));
      await second.state.keys.set({ session: { peer: null } });
      assert.equal((await second.state.keys.get("session", ["peer"])).peer, undefined);
    } finally {
      second.close();
    }
    assert.equal((await lstat(directory)).mode & 0o777, 0o700);
    assert.equal((await lstat(path.join(directory, "auth.sqlite"))).mode & 0o777, 0o600);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
