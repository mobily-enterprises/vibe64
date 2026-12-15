import assert from "node:assert/strict";
import test from "node:test";
import * as contracts from "../../packages/vibe64-sessions/src/server/assistantContracts.js";

const long = (length) => "x".repeat(length);
const strings = (keys, length = 5000) => Object.fromEntries(keys.map((key) => [key, long(length)]));

// A result with every projected field oversized: each tool must cut it to the
// limits its own output schema declares.
const oversized = {
  ok: false,
  ...strings(["sessionId", "sessionName", "status", "error", "code", "currentMode", "accessLabel", "repository", "targetBranch",
    "targetHead", "head", "mode", "branch", "saveCommit", "messageId", "reason", "historySnapshotCommit", "nextCursor", "commit", "parent"]),
  ahead: 1, behind: 2, totalCount: 3, offset: 0, hasMore: true, delivered: true,
  assistantSelection: strings(["engineId", "modelId", "modelProviderId", "agentId"]),
  purposes: { senior: { available: true, approvalRequired: false, ...strings(["role", "message"]), effectiveSelection: strings(["modelId"]) } },
  operation: strings(["operationId", "kind", "status", "error"]),
  cacheMaintenance: { status: long(5000), message: long(5000), retryable: false },
  pullRequest: { number: 1, ...strings(["title", "url", "baseBranch"], 9000) },
  turn: { id: long(5000), state: long(5000), active: true },
  renewal: { ...strings(["renewalId", "status"]), error: { code: long(5000), message: long(5000) } },
  versions: [{ ...strings(["commit", "author", "message"]), isMerge: false }],
  files: [{ path: long(5000), status: "M", added: 1, deleted: 2 }],
  pinsToRecord: [strings(["fullName", "from", "commit"])]
};
oversized.sessions = [oversized];

const tools = {
  session: contracts.sessionTool("inspect"),
  assistantAccess: contracts.assistantAccessTool(),
  sessionWork: contracts.sessionWorkTool("inspect"),
  sessionPullRequest: contracts.sessionPullRequestTool(),
  conversationOperation: contracts.conversationOperationTool("send"),
  renewal: contracts.renewalTool("inspect"),
  repositoryHistory: contracts.repositoryHistoryTool(),
  repositoryVersionFiles: contracts.repositoryVersionFilesTool()
};

for (const [name, tool] of Object.entries(tools)) {
  test(`${name} projects an oversized result within its own output schema`, async () => {
    const output = tool.transformResult(oversized, { input: {} });
    const { errors } = await tool.output.schema.create(output);
    assert.deepEqual(errors, {});
    assert.equal(output.ok, false);
  });
}

// Colleague changes a chat's mode from what this description says: it names no After a plan passes, which no chat has,
// and says the plan's Review and Deslop is the one step that starts by itself.
test("Colleague's selection tool takes no after-plan passes and says a plan's Review and Deslop is the only step that starts by itself", () => {
  const description = contracts.ASSISTANT_TOOL_DESCRIPTIONS.updateAssistantSelection;
  assert.doesNotMatch(description, /afterPlan|After a plan/u);
  assert.match(description, /that is the only step that ever starts by itself, never on Save and never at any other turn's end/u);
  assert.match(description, /Other passes run only when the person starts them/u);
});

// 15 Dec 2026: a plan is on until the person pauses it. Colleague reads a paused plan as paused (planPaused), waiting for
// nobody even with why it waited kept for its Resume; on, the same plan waits for the person, with its line.
test("the session tools tell Colleague a paused plan, which waits for nobody, and a waiting one, which needs the person", async () => {
  const planWaiting = { kind: "question", why: "the AI asked you something" };
  const paused = { ok: true, sessionId: "s1", status: "active", planChecking: false, planWaiting, planPaused: true };
  const on = { ...paused, planPaused: undefined };
  const shown = tools.session.transformResult({ ...paused, sessions: [paused, on] }, { input: {} });
  assert.deepEqual([shown.planPaused, shown.needsUserInput, shown.waitsFor], [true, undefined, undefined]);
  assert.deepEqual(shown.sessions.map((session) => [session.planPaused, session.needsUserInput, session.waitsFor]),
    [[true, undefined, undefined], [undefined, true, "Waiting for you: the AI asked you something"]]);
  assert.deepEqual((await tools.session.output.schema.create(shown)).errors, {});
});

test("projections copy only declared values of the declared type", () => {
  const output = tools.repositoryHistory.transformResult({ ok: true, code: 7, hasMore: "yes", nextCursor: "c" });
  assert.deepEqual(output, { ok: true, nextCursor: "c" });
  assert.equal(tools.sessionWork.transformResult({ ok: true, error: long(600) }).error.length, 512);
});

test("the work tool counts a pin Save would move as a change and names it, from which commit to which", () => {
  const pin = { fullName: "example/shop", from: "a".repeat(40), commit: "b".repeat(40) };
  // After Update moved a composition copy: work to save with no changed file, the pin is why and is the change.
  const pinOnly = tools.sessionWork.transformResult({ ok: true, changedPaths: [], connected: [{ name: "shop", changedPathCount: 0 }],
    pinsToRecord: [pin], unsaved: true });
  assert.deepEqual(pinOnly.pinsToRecord, [pin]);
  assert.deepEqual([pinOnly.changedPathCount, pinOnly.changeCount, pinOnly.changes],
    [0, 1, "1 change: the pin of example/shop from aaaaaaaaaaaa to bbbbbbbbbbbb in vibe64.connections.lock.json"]);
  // The count takes every changed file Save commits, the connected copies' too.
  const withFiles = tools.sessionWork.transformResult({ ok: true, changedPaths: ["a.js"], connected: [{ name: "shop", changedPathCount: 2 }],
    pinsToRecord: [pin], unsaved: true });
  assert.deepEqual([withFiles.changeCount, withFiles.changes], [4,
    "4 changes: 3 changed files and the pin of example/shop from aaaaaaaaaaaa to bbbbbbbbbbbb in vibe64.connections.lock.json"]);
  const saved = tools.sessionWork.transformResult({ ok: true, changedPaths: [], pinsToRecord: [], unsaved: false });
  assert.equal(Object.hasOwn(saved, "pinsToRecord"), false);
  assert.deepEqual([saved.changeCount, saved.changes], [0, "0 changed files"]);
  // A result that is no work answer (a Save, an update check) says no count.
  assert.equal(Object.hasOwn(tools.sessionWork.transformResult({ ok: true, saveCommit: "c".repeat(40) }), "changeCount"), false);
});

test("the work tools give Colleague the plain message for a session behind main, from its work or Save's refusal, and name Update, never a merge", () => {
  const savedAt = new Date(Date.now() - 12.5 * 60_000).toISOString();
  const newerSaved = { behind: 1, incomingFileCount: 2, incomingVersions: [{ commit: "d".repeat(40), committedAt: savedAt,
    savedBy: { savedAt, sessionId: "2026-1125-0811-passes", sessionName: "Passes" } }] };
  const message = "Main has 1 newer saved version (12 minutes ago, from the Passes session, 2 files). " +
    "Update this session to take it in (your unsaved work stays), then Save.";
  assert.equal(tools.sessionWork.transformResult({ ok: true, newerSaved, unsaved: true, updateAvailable: true }).newerSavedMessage, message);
  assert.equal(tools.sessionWork.transformResult({ ok: false, code: "vibe64_session_save_update_required", error: message,
    details: { newerSaved } }).newerSavedMessage, message);
  // A session with nothing unsaved is told to Update only.
  assert.match(tools.sessionWork.transformResult({ ok: true, newerSaved, unsaved: false, updateAvailable: true }).newerSavedMessage,
    /\. Update this session to take it in\.$/u);
  assert.equal(Object.hasOwn(tools.sessionWork.transformResult({ ok: true, unsaved: true, updateAvailable: false }), "newerSavedMessage"), false);
  assert.match(contracts.ASSISTANT_TOOL_DESCRIPTIONS.inspectSessionWork, /newerSavedMessage/u);
  assert.match(contracts.ASSISTANT_TOOL_DESCRIPTIONS.inspectSessionWork, /never offer a merge/u);
  // Save is the person's: an assistant asks for it with a confirmation (secure-requests), never saves itself.
  assert.equal(Object.hasOwn(contracts.ASSISTANT_TOOL_DESCRIPTIONS, "saveSessionWork"), false);
});
