import assert from "node:assert/strict";
import test from "node:test";
import {
  assistantRoutingAutomation,
  assistantRoutingFromMetadata,
  assistantRoutingPreferences
} from "@local/vibe64-runtime/shared/assistantRouting";
import {
  ASSISTANT_FINISHING_DEFAULTS,
  ASSISTANT_NO_FINISHING,
  FULL_TEST_SUITE_SETTING
} from "@local/vibe64-runtime/shared/assistantFinishing";
import { runsFullTestSuite } from "../../packages/vibe64-terminals/src/server/assistantRoutingRequests.js";
import * as contracts from "../../packages/vibe64-sessions/src/server/assistantContracts.js";
import { __testables, createSessionRenewalState } from "../../packages/vibe64-sessions/src/server/sessionRenewalState.js";
import {
  assistantSelectionUpdateActionInputValidator,
  assistantSelectionUpdateInputValidator
} from "../../packages/vibe64-sessions/src/server/inputSchemas.js";
import { createSessionsService } from "./vibe64SessionsTestHelpers.js";

const { normalizeSessionRenewalState } = __testables;

// Run full test suite after plan (Chat settings): on unless a chat turns it off. With it off a finished plan goes from
// Building straight to Done; the setting lives in the chat's assistant_routing metadata beside autoSave and
// workInParallel, and a chat saved before it existed reads it on.

test("Run full test suite after plan is on unless a chat turns it off; chats without the switch keep it on", () => {
  assert.equal(FULL_TEST_SUITE_SETTING, "Run full test suite after plan");
  assert.equal(ASSISTANT_FINISHING_DEFAULTS.fullTestSuite, true);
  assert.equal(ASSISTANT_NO_FINISHING.fullTestSuite, true, "temporary chats, which have no switch, keep it on");
  assert.equal(assistantRoutingAutomation({ mode: "senior" }).fullTestSuite, true);
  assert.equal(assistantRoutingPreferences({ mode: "senior" }).fullTestSuite, true);
  assert.equal(assistantRoutingPreferences({ mode: "auto", fullTestSuite: false }).fullTestSuite, false);
  assert.equal(assistantRoutingPreferences({ mode: "fix" }).fullTestSuite, true);
  assert.throws(() => assistantRoutingPreferences({ mode: "senior", fullTestSuite: "yes" }),
    { code: "vibe64_assistant_full_test_suite_invalid" });
  const metadata = (saved) => ({ assistant_routing: JSON.stringify({ mode: "senior", ...saved }) });
  const old = metadata({ autoSave: false, workInParallel: true });
  assert.equal(assistantRoutingFromMetadata(old).fullTestSuite, true, "an old saved value without it reads on");
  assert.equal(runsFullTestSuite(old), true);
  assert.equal(runsFullTestSuite(metadata({ fullTestSuite: false })), false);
  assert.equal(runsFullTestSuite({}), true, "a chat without saved preferences keeps the default");
  assert.equal(runsFullTestSuite({ assistant_routing: "{not json" }), true, "unreadable preferences keep the default");
});

test("Chat settings' route and action take fullTestSuite", async () => {
  const routes = [
    ["route", (input) => assistantSelectionUpdateInputValidator.schema.patch(input)],
    ["action", (input) => assistantSelectionUpdateActionInputValidator.schema.create({ sessionId: "session-1", ...input })]
  ];
  for (const [name, validate] of routes) {
    const kept = await validate({ assistantRouting: { mode: "auto", fullTestSuite: false } });
    assert.deepEqual(kept.errors, {}, name);
    assert.equal(kept.validatedObject.assistantRouting.fullTestSuite, false, name);
  }
});

function selectionHarness(saved) {
  const current = { agentId: "build", catalogRevision: `sha256:${"a".repeat(64)}`, engineId: "opencode",
    modelId: "big-pickle", modelProviderId: "opencode", schema: "vibe64.assistant-selection.v1", variantId: "" };
  const session = { sessionId: "session-1", projectSlug: "project-a", status: "active", metadata: {
    assistant_selection: JSON.stringify(current), assistant_routing: JSON.stringify(saved) } };
  const store = {
    async assertSessionNotPinned() {},
    async listSessionsForRenewal() { return []; },
    async listSessionConversations() { return []; },
    async runSessionExclusive(_sessionId, _name, operation) { return { acquired: true, value: await operation() }; },
    async writeMetadataValue(_id, name, value) { session.metadata[name] = value; }
  };
  const runtime = { async getSession() { return session; }, getSessionChange(id) { return this.getSession(id); },
    getSessionWithoutSource(id) { return this.getSession(id); }, store };
  const service = createSessionsService({ project: { async createRuntime() { return runtime; },
    createRuntimeWithoutSource(options) { return this.createRuntime(options); } }, terminals: {} });
  const update = (assistantRouting) => service.updateAssistantSelection(session.sessionId,
    { assistantRouting, vibe64User: { role: "owner", username: "owner" } });
  return { session, update };
}

test("a chat keeps false, and a write that leaves the setting out keeps the saved value", async () => {
  const { session, update } = selectionHarness({ mode: "junior", autoSave: true });
  const routing = () => JSON.parse(session.metadata.assistant_routing);
  await update({ mode: "senior" });
  assert.equal(routing().fullTestSuite, true);
  await update({ mode: "senior", fullTestSuite: false });
  assert.equal(routing().fullTestSuite, false);
  await update({ mode: "auto", autoSave: false });
  assert.deepEqual(routing(), { mode: "auto", autoSave: false, workInParallel: true, fullTestSuite: false });
  const refused = await update({ mode: "senior", fullTestSuite: "no" }).catch((error) => error);
  assert.equal(refused?.code ?? refused?.details?.code, "vibe64_assistant_full_test_suite_invalid");
  assert.equal(routing().fullTestSuite, false, "a refused write saves nothing");
});

test("inspect shows fullTestSuiteEnabled and Colleague's selection tool names fullTestSuite", async () => {
  const tool = contracts.sessionTool("inspect");
  const project = (saved) => tool.transformResult({ ok: true, sessionId: "session-1",
    metadata: { assistant_routing: JSON.stringify(saved) } }, { input: {} });
  const off = project({ mode: "senior", fullTestSuite: false });
  assert.equal(off.fullTestSuiteEnabled, false);
  const { errors } = await tool.output.schema.create(off);
  assert.deepEqual(errors, {});
  assert.equal(project({ mode: "senior" }).fullTestSuiteEnabled, true);
  assert.match(contracts.ASSISTANT_TOOL_DESCRIPTIONS.updateAssistantSelection, /fullTestSuite/u);
});

test("a renewal's successor carries the setting", () => {
  const state = (assistantRouting) => ({
    ...createSessionRenewalState({ at: "2026-12-08T00:00:00.000Z", operationKey: "renewal:routing",
      renewalId: "renewal-routing", sessionId: "session-1" }),
    successor: { assistantRouting }
  });
  const successor = (routing) => normalizeSessionRenewalState(state(routing), { expectedSessionId: "session-1" })
    .successor.assistantRouting;
  assert.equal(successor({ mode: "junior", fullTestSuite: false }).fullTestSuite, false);
  assert.equal(successor({ mode: "junior" }).fullTestSuite, true);
});
