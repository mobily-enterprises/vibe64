// A customer has about 10 GB for everything, so one session's AI conversation must not run away (the owner, 17 Dec
// 2026): fixed sizes, the same for everyone. Past 1 GB the chat warns once; at 2 GB the session's next message waits,
// the chat saying why, until the person presses Zap context, and is then sent. The host measures the conversation
// (here faked); without a host measure nothing waits.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { measureNothing } from "../../packages/vibe64-sessions/src/server/conversationSize.js";
import { createSessionMessages } from "../../packages/vibe64-sessions/src/server/sessionMessages.js";
import { zapHandover } from "../../packages/vibe64-terminals/src/shared/conversationZap.js";

const GB = 1024 ** 3;
const CHECK_MS = 10;
const SESSION_ID = "main";
const WARNING = "This session's AI conversation is 1.4 GB. At 2 GB you'll need to press **Zap context** to go on. " +
  "Zap context starts a fresh AI conversation (your chat and files stay) and saves the old one, compressed, in " +
  "Project files → Project Backups for 14 days. Vibe64 renews a pass's conversation by itself between its steps from 1.5 GB, " +
  "before the 2 GB limit stops a turn.";
const BLOCK = "This session's AI conversation has reached 2 GB, so your message waits. Press **Zap context** to start " +
  "a fresh AI conversation; your message is sent right after. The old conversation is saved, compressed, in Project " +
  "files → Project Backups, where you can download it for 14 days.";
// Each engine's saved binding of the session's current conversation.
const ENGINES = {
  claude: { claude_conversation_id: "0f6c2a8e-1111-4222-8333-444455556666" },
  codex: { codex_conversation_id: "0f6c2a8e-aaaa-4bbb-8ccc-ddddeeeeffff", codex_conversation_workdir: "/source/main" },
  opencode: { opencode_conversation_id: "ses_conversation1", opencode_conversation_workdir: "/source/main" }
};

async function world(t, engineId, { bytes = 0, measure = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vibe64-conversation-size-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "state/projects/example") });
  const conversationId = Object.values(ENGINES[engineId])[0];
  await store.createSession({ runtimeKind: "genesis", sessionId: SESSION_ID, metadata: {
    source_path: "/source/main",
    ...ENGINES[engineId],
    agent_identity_provider: engineId,
    agent_identity_conversation_id: conversationId
  } });
  const state = { bytes };
  const measured = [];
  const delivered = [];
  const published = [];
  const messages = createSessionMessages({
    conversationSize: measure ? async (binding) => {
      measured.push(binding);
      return state.bytes;
    } : measureNothing,
    // A waiting message checks again every 10 ms here, not the product's 2 s, so a test never waits out its clock.
    conversationSizeCheckMs: CHECK_MS,
    logger: silentLogger,
    mainBrowserAuthority: () => ({}),
    project: { createRuntimeWithoutSource: async () => ({ store, getSessionChange: async () => null }) },
    publishProjectChanged: async () => null,
    publishSessionChanged: async (_sessionId, event) => { published.push(event); },
    setupRunner: { wait: () => null },
    sourceEditor: {},
    terminals: {
      openProjectRuntime: async () => ({ ok: true }),
      sendAgentMessage: async (_sessionId, input) => {
        delivered.push(input.messageId);
        return { ok: true, delivered: true, messageId: input.messageId };
      }
    }
  });
  t.after(() => messages.closeHeldMessages());
  const notices = async () => (await store.readConversationLog(SESSION_ID)).map((turn) => turn.system?.text || turn.text || "")
    .filter(Boolean);
  // Zap context's saved outcome: a replacement ready for the next message, which starts a fresh conversation.
  const zap = () => store.writeMetadataValue(SESSION_ID, "assistant_changeover",
    JSON.stringify({ replacement: { status: "ready", engineId, operationId: "zap-1", handover: zapHandover() } }));
  return { store, state, measured, delivered, published, messages, notices, zap, conversationId };
}

const send = (w, messageId) => w.messages.sendAgentMessage(SESSION_ID, { message: "Carry on", messageId });

for (const engineId of Object.keys(ENGINES)) {
  test(`${engineId}: past 1 GB the message is sent and the chat warns once, in the approved words`, async (t) => {
    const w = await world(t, engineId, { bytes: 1.4 * GB });
    assert.equal((await send(w, "first")).ok, true);
    assert.equal((await send(w, "second")).ok, true);
    assert.deepEqual(w.delivered, ["first", "second"]);
    assert.deepEqual(w.measured.map(({ engineId: engine, conversationId }) => [engine, conversationId]),
      [[engineId, w.conversationId], [engineId, w.conversationId]]);
    const notices = await w.notices();
    assert.deepEqual(notices.filter((text) => text.startsWith("This session's AI conversation")), [WARNING]);
    assert.equal(w.published.filter((event) => event.reason === "conversation-size").length, 1);
  });

  test(`${engineId}: at 2 GB the message waits, saying why, until Zap context, and is then sent`, async (t) => {
    const w = await world(t, engineId, { bytes: 2 * GB });
    let settled = false;
    const sending = send(w, "waits").finally(() => { settled = true; });
    for (let attempt = 0; attempt < 200 && !(await w.notices()).includes(BLOCK); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok((await w.notices()).includes(BLOCK), "the chat says why the message waits");
    // A third measure means the gate's first re-check found the conversation still full and kept the message waiting.
    // Two checks of CHECK_MS each come far inside these two seconds; the product's own 2 s clock would take four.
    for (let attempt = 0; attempt < 200 && w.measured.length < 3; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(w.measured.length >= 3, "the gate checks the conversation again while the message waits");
    assert.equal(settled, false, "the message waits while the conversation is at its limit");
    assert.deepEqual(w.delivered, []);
    await w.zap();
    assert.equal((await sending).ok, true);
    assert.deepEqual(w.delivered, ["waits"], "sent right after Zap context");
    // The fresh conversation is not the full one: the next message neither waits nor is warned about.
    assert.equal((await send(w, "after")).ok, true);
    assert.deepEqual(w.delivered, ["waits", "after"]);
    assert.equal((await w.notices()).filter((text) => text === BLOCK).length, 1);
  });
}

test("a held message names the wait, and the server's shutdown refuses it unsent", async (t) => {
  const w = await world(t, "claude", { bytes: 3 * GB });
  const answer = await w.messages.sendMainChatMessage({ sessionId: SESSION_ID, message: "Carry on", messageId: "held" }, {});
  assert.equal(answer.status, "queued");
  assert.equal(answer.waitingFor, "conversation-full");
  assert.deepEqual(await w.messages.inspectHeldMessage(SESSION_ID, "held"),
    { status: "pending", messageId: "held", waitingFor: "conversation-full" });
  await w.messages.closeHeldMessages();
  const receipt = await w.messages.inspectHeldMessage(SESSION_ID, "held");
  assert.equal(receipt.status, "not-sent");
  assert.deepEqual(w.delivered, []);
});

test("without a host measure, or below 1 GB, nothing is written and nothing waits", async (t) => {
  for (const options of [{ measure: false, bytes: 5 * GB }, { bytes: GB - 1 }]) {
    const w = await world(t, "codex", options);
    assert.equal((await send(w, "plain")).ok, true);
    assert.deepEqual(w.delivered, ["plain"]);
    assert.deepEqual(await w.notices(), []);
  }
});
