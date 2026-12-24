// Vibe64's notes to the main chat's AI (mainChatNote.js) come from several writers at once: Save, Update, a secret
// question, a planned restart, a service command. Each one waits for the next message after the notes before it, and
// a message that carried them clears only what it carried.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import {
  clearDeliveredMainChatNote,
  createMainChatNote,
  MAIN_CHAT_NOTE_METADATA_KEY
} from "../../packages/vibe64-terminals/src/server/mainChatNote.js";

const SESSION = "main";

async function sessionStore(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vibe64-main-chat-note-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createVibe64SessionStore({
    projectContextRoot: root,
    projectRuntimeRoot: path.join(root, "state", "projects", "shop")
  });
  await store.createSession({ runtimeKind: "genesis", sessionId: SESSION });
  return store;
}

function noteMainChatWith(store) {
  return createMainChatNote({
    assistantContext: { assistantSessionOptions: async () => ({ runtime: { store } }) },
    logger: { warn: (fields) => assert.fail(`the note failed: ${JSON.stringify(fields)}`) },
    sendAgentMessage: async () => assert.fail("no turn runs, so nothing is steered"),
    sessionAgent: { sessionState: async () => ({ turn: { active: false } }) }
  });
}

test("notes written at the same time all wait for the next message, none lost", async (t) => {
  const store = await sessionStore(t);
  // The real store's reads and writes yield to the event loop, as each writer's own does in the editor.
  const noteMainChat = noteMainChatWith(store);
  const messages = ["Save committed the session.", "The secret API_TOKEN is ready.", "Update rebased the session."];
  const results = await Promise.all(messages.map((message) => noteMainChat(SESSION, { message, nextTurn: true, steer: false })));
  for (const result of results) assert.deepEqual(result, { delivered: false, waiting: true });
  const waiting = String(await store.readMetadataValue(SESSION, MAIN_CHAT_NOTE_METADATA_KEY));
  assert.deepEqual(waiting.split("\n\n").sort(), messages.slice().sort());
});

test("a message clears only the notes it carried; one written meanwhile waits for the next", async (t) => {
  const store = await sessionStore(t);
  const noteMainChat = noteMainChatWith(store);
  await noteMainChat(SESSION, { message: "Save committed the session.", nextTurn: true, steer: false });
  const carried = String(await store.readMetadataValue(SESSION, MAIN_CHAT_NOTE_METADATA_KEY));

  // While the message that carries the first note is sent, another note arrives.
  await noteMainChat(SESSION, { message: "Update rebased the session.", nextTurn: true, steer: false });
  await clearDeliveredMainChatNote(store, SESSION, carried);
  assert.equal(await store.readMetadataValue(SESSION, MAIN_CHAT_NOTE_METADATA_KEY), "Update rebased the session.");

  await clearDeliveredMainChatNote(store, SESSION, "Update rebased the session.");
  assert.equal(String(await store.readMetadataValue(SESSION, MAIN_CHAT_NOTE_METADATA_KEY) || ""), "");
});
