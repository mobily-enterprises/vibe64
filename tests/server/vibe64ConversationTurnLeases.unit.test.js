import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationRuntime, createConversationStorage } from "@jskit-ai/assistant-core/server/conversation";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createEventRuntime } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { nameColleague } from "../../packages/vibe64-colleague/src/server/colleagueName.js";
import { createColleagueService } from "../../packages/vibe64-colleague/src/server/service.js";
import { Vibe64ConversationsFeature } from "../../packages/vibe64-sessions/src/server/Vibe64ConversationsFeature.js";

const TURN_LEASE_METHODS = ["readTurnLease", "writeTurnLease"];

/** One side of the conversation host (Main's or Colleague's browser conversations), saying what its storages lack. */
function side(missingTurnLeaseMethods) {
  return { open() {}, missingTurnLeaseMethods, conversationDataSchema: null, conversationSelectionSchema: null };
}

/** What the assistant runtime reads from this app's `assistant.conversations` as it starts. */
async function hostMissingTurnLeaseMethods(main, colleague) {
  const { conversations } = await Vibe64ConversationsFeature.setup({ env: {}, sessions: { browserConversations: main },
    colleague: colleague && { browserConversations: colleague }, http: { router: { register() {} } } }, {});
  return conversations.missingTurnLeaseMethods;
}

test("the conversation host says, each once, what the storages of both sides' runtimes lack", async () => {
  assert.deepEqual(await hostMissingTurnLeaseMethods(side([]), side(TURN_LEASE_METHODS)), TURN_LEASE_METHODS);
  assert.deepEqual(await hostMissingTurnLeaseMethods(side(["writeTurnLease"]), side(TURN_LEASE_METHODS)),
    ["writeTurnLease", "readTurnLease"]);
  assert.deepEqual(await hostMissingTurnLeaseMethods(side([]), null), [], "Without Colleague, only Main's runtime counts");
  assert.equal(await hostMissingTurnLeaseMethods(side(undefined), side(TURN_LEASE_METHODS)), undefined,
    "A side that does not say leaves the host's answer unknown, never empty");
});

test("Colleague says what its records, the storage of both its runtimes, lack", async (t) => {
  const systemRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-turn-leases-"));
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  const colleague = createColleagueService({ actions, events: createEventRuntime(), systemRoot, logger: silentLogger,
    resolveName: nameColleague, accounts: {}, terminals: {} });
  t.after(async () => {
    await colleague.close();
    await rm(systemRoot, { recursive: true, force: true });
  });
  // Colleague's records are a storage of readRecord and writeRecord over its threads, as this one is.
  const records = createConversationRuntime({ authorize: async () => true, storage: createConversationStorage({
    async readRecord() { return { metadata: {}, turns: new Map() }; },
    async writeRecord() {}
  }) });
  t.after(() => records.close());
  assert.deepEqual(colleague.browserConversations.missingTurnLeaseMethods, records.missingTurnLeaseMethods);
});
