import assert from "node:assert/strict";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createColleagueRecords } from "../../packages/vibe64-colleague/src/server/colleagueRecords.js";
import { createTerminalActions } from "../../packages/vibe64-terminals/src/server/terminalActions.js";

// Colleague cannot upload a file and is never shown an attachment's id, so its temporary-chat tool neither offers
// `attachmentIds` nor runs a call that sends them. The person's own temporary chat still sends attachments through
// the same action (its input keeps the field).

const TURN = "vibe64.terminals.temporary-conversation.turn.start";
const CONTEXT = Object.freeze({ surface: "app", channel: "automation", colleague: { thread: "develop", userKey: "owner" } });

function colleagueCatalog() {
  const definitions = createTerminalActions({ terminals: {} }).filter((action) => action.id === TURN);
  const executed = [];
  const records = createColleagueRecords({
    actions: { listDefinitions: () => definitions, execute: async (request) => { executed.push(request); return { ok: true }; } },
    terminals: {},
    events: null,
    serviceState: { conversationOwners: new Map() },
    logger: silentLogger
  });
  return { definitions, executed, catalog: records.catalog };
}

test("Colleague's temporary-chat tool offers no attachmentIds and refuses a call that sends them", async () => {
  const { definitions, executed, catalog } = colleagueCatalog();
  assert.ok(Object.hasOwn(definitions[0].input.schema.getFieldDefinitions(), "attachmentIds"), "the person's chat keeps the field");

  const toolSet = catalog.resolveToolSet(CONTEXT);
  const [toolName, tool] = [...toolSet.byName.entries()].find(([, descriptor]) => descriptor.actionId === TURN) || [];
  assert.ok(tool, "Colleague has the temporary-chat tool");
  assert.equal(Object.hasOwn(tool.parameters.properties || {}, "attachmentIds"), false, "the tool does not offer attachmentIds");
  assert.ok(Object.hasOwn(tool.parameters.properties || {}, "message"));

  const turn = { sessionId: "s1", conversationId: "c1", messageId: "m1", message: "Look at this" };
  const refused = await catalog.executeToolCall({
    toolName,
    argumentsText: JSON.stringify({ ...turn, attachmentIds: ["someone-elses-upload"] }),
    context: CONTEXT,
    toolSet
  });
  assert.equal(refused.ok, false);
  assert.deepEqual(executed, [], "a call with attachmentIds never runs");

  const sent = await catalog.executeToolCall({ toolName, argumentsText: JSON.stringify(turn), context: CONTEXT, toolSet });
  assert.equal(sent.ok, true);
  assert.equal(executed.length, 1);
  assert.equal(executed[0].actionId, TURN);
  assert.equal(Object.hasOwn(executed[0].input, "attachmentIds"), false);
});
