import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import nativeInstructionsUpgrade from "../../packages/vibe64-core/src/server/stateUpgrades/20261010-colleague-native-instructions.js";
import { instructions } from "../../packages/vibe64-colleague/src/server/protocol.js";
import { publishStateUpgradeFiles } from "../../packages/vibe64-core/src/server/stateUpgradeFiles.js";
import { markCodexAuthReconnecting } from "../../packages/vibe64-core/src/server/codexAuthState.js";
import codexCompletedPolicyUpgrade from "../../packages/vibe64-core/src/server/stateUpgrades/20261010-colleague-codex-completed-policy.js";
import { openCodeDetachedPrompt } from "@jskit-ai/assistant-core/server/opencode-turn";
import { createConversationRuntime, createMemoryConversationStorage, upgradeConversationRuntimeState } from "@jskit-ai/assistant-core/server/conversation";
import { upgradeColleagueConversations, upgradeColleagueConversationRuntime, upgradeColleagueConversationHistory, upgradeColleagueNativeContinuity, upgradeColleagueCodexCompletedPolicy, upgradeColleagueNativeInstructions, repairColleagueRetiredOperation, upgradeColleagueHistoricalInteractiveContinuity, retireColleagueFreeModel } from "../../packages/vibe64-colleague/src/server/conversationUpgrade.js";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "colleague-runtime-upgrade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const backupRoot = path.join(root, "backup");
  const reports = [];
  return { root, systemRoot, backupRoot, reports,
    async write(key, value) {
      const file = path.join(systemRoot, "colleague", key, "conversation.json");
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, typeof value === "string" ? value : JSON.stringify(value));
      return file;
    },
    // The runner names the upgrades still to run in its apply: here only this one, unless a test says otherwise.
    run: (apply, report, pendingUpgrades = ["20261003-conversation-native-journal"]) => upgradeColleagueConversationRuntime({ systemRoot, backupRoot, apply,
      pendingUpgrades, report: (level, message) => { reports.push({ level, message }); report?.(level, message); } })
  };
}

const original = {
  schemaVersion: 2, scopeId: "colleague_retained", assistantSelection: { engineId: "codex", modelId: "selected" },
  status: "interrupted", error: "Existing error", watches: [{ watchId: "watch" }], observations: [{ id: "observation" }],
  assignments: [{ assignmentId: "assignment" }], retiredConversation: { conversationId: "older-native" },
  conversationLog: [{ turnId: "000001", metadata: { runtime: { engine: "codex", segmentId: "saved-segment", status: "complete" } },
    messages: [{ role: "user", text: "Retained request", messageId: "accepted" }, { role: "assistant", text: "Retained answer" }] }],
  conversationMetadata: { application: "retained", runtime: {
    version: 2, segmentId: "saved-segment", engine: "codex", configuration: { systemPrompt: "Retained instructions" },
    predecessors: [], seen: { "000001/user/": "original-version" },
    binding: { threadId: "exact-native-thread", configRoot: "/private/codex", workdir: "/private/workspace", executionId: "exact-execution" },
    request: { messageId: "uncertain", text: "Authored pending input", origin: "user", attachments: [],
      at: "2026-10-02T00:00:00.000Z", seen: { "000001/user/": "original-version" } }
  } }
};

test("runtime preflight is read-only and accepts the earlier pending outer-schema upgrade", async t => {
  const f = await fixture(t);
  await f.run(false);
  await assert.rejects(stat(f.systemRoot), { code: "ENOENT" });
  const file = await f.write("owner", original);
  const before = await readFile(file, "utf8");
  await f.run(false);
  assert.equal(await readFile(file, "utf8"), before);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
  assert.ok(f.reports.some(({ level, message }) => level === "warning" && /not reconstructed/.test(message)));
  const { conversationMetadata, retiredConversation, ...legacy } = original;
  await f.write("legacy", { ...legacy, schemaVersion: 1 });
  await f.run(false, undefined, ["20261002-colleague-conversation", "20261003-conversation-native-journal"]);
  // Once the upgrade that converts it is recorded, the check refuses it as the apply does.
  await assert.rejects(f.run(false), /earlier Colleague conversation upgrade/);
  await assert.rejects(f.run(true), /earlier Colleague conversation upgrade/);
  assert.equal(await readFile(file, "utf8"), before);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
  await upgradeColleagueConversations({ systemRoot: f.systemRoot, backupRoot: path.join(f.root, "old-backup"),
    apply: true, report() {} });
  await f.run(true);
  const old = JSON.parse(await readFile(path.join(f.systemRoot, "colleague", "legacy", "conversation.json"), "utf8"));
  assert.equal(old.schemaVersion, 2);
  assert.equal(old.conversationMetadata, undefined, "Earlier transcript migration still invents no native binding");
});

// A later upgrade's check leaves a conversation an earlier one converts to that upgrade only while it is still to run in
// the same apply; once it is recorded, the check refuses the conversation as the apply does, before anything changes.
test("later Colleague checks refuse runtime metadata or a format an earlier upgrade converts once that upgrade is recorded", async t => {
  const f = await fixture(t);
  const file = await f.write("owner", original);
  const before = await readFile(file, "utf8");
  const history = pendingUpgrades => upgradeColleagueConversationHistory({ systemRoot: f.systemRoot,
    backupRoot: path.join(f.systemRoot, "upgrades/backups/history"), apply: false, report() {}, pendingUpgrades });
  await history(["20261003-conversation-native-journal", "20261006-colleague-conversation-history"]);
  await assert.rejects(history(["20261006-colleague-conversation-history"]), /earlier native delivery upgrade/);
  const env = { HOME: path.join(f.root, "home") };
  const continuity = pendingUpgrades => upgradeColleagueNativeContinuity({ systemRoot: f.systemRoot,
    backupRoot: path.join(f.systemRoot, "upgrades/backups/continuity"), env, apply: false, report() {}, pendingUpgrades });
  await continuity(["20261003-conversation-native-journal", "20261009-colleague-native-continuity"]);
  await assert.rejects(continuity(["20261009-colleague-native-continuity"]), /earlier native delivery upgrade/);
  await f.write("owner", { ...original, assistantSelection: { engineId: "opencode", modelProviderId: "opencode", modelId: "big-pickle" } });
  const freeModel = pendingUpgrades => retireColleagueFreeModel({ systemRoot: f.systemRoot,
    backupRoot: path.join(f.systemRoot, "upgrades/backups/free-model"), apply: false, report() {}, pendingUpgrades });
  await freeModel(["20261006-colleague-conversation-history", "20261022-free-model-retirement"]);
  await assert.rejects(freeModel(["20261022-free-model-retirement"]), /to the current format first/);
  await f.write("owner", JSON.parse(before));
  assert.equal(await readFile(file, "utf8"), before);
  await assert.rejects(stat(path.join(f.systemRoot, "upgrades")), { code: "ENOENT" }, "no check writes a backup");
});

test("runtime upgrade preserves product identity and native history with exact backups and safe retry", async t => {
  const f = await fixture(t);
  const file = await f.write("owner", original);
  const before = await readFile(file, "utf8");
  const nativeHistory = path.join(path.dirname(file), "native-history.db");
  await writeFile(nativeHistory, "native bytes including event history");
  await f.run(true);
  const next = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual({ ...next, conversationMetadata: original.conversationMetadata }, original);
  assert.equal(next.conversationMetadata.runtime.version, 3);
  assert.equal(next.conversationMetadata.runtime.lastEngine, "codex");
  assert.deepEqual(next.conversationMetadata.runtime.binding, original.conversationMetadata.runtime.binding);
  assert.deepEqual(next.conversationMetadata.runtime.request, { ...original.conversationMetadata.runtime.request,
    inspectionOnly: true, threadId: "exact-native-thread" });
  assert.equal(next.conversationMetadata.runtime.request.message, undefined);
  assert.equal(await readFile(nativeHistory, "utf8"), "native bytes including event history");
  const backup = path.join(f.backupRoot, "owner", "conversation.json");
  assert.equal(await readFile(backup, "utf8"), before);
  assert.equal((await stat(backup)).mode & 0o777, 0o600);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const written = await readFile(file, "utf8");
  await f.run(true);
  assert.equal(await readFile(file, "utf8"), written);
  assert.equal(await readFile(backup, "utf8"), before);
});

test("an unsupported native database blocks every metadata write and backup", async t => {
  const f = await fixture(t);
  const file = await f.write("first", original);
  const before = await readFile(file, "utf8");
  const other = structuredClone(original);
  other.conversationMetadata.runtime.engine = "opencode";
  other.conversationMetadata.runtime.binding = { sessionId: "saved-session", directory: "/old/private/native" };
  const unsupported = await f.write("second", other);
  const native = path.join(path.dirname(unsupported), "history.db");
  await writeFile(native, "private native event history");
  await assert.rejects(f.run(true), /complete offline native-history upgrade/);
  assert.equal(await readFile(file, "utf8"), before);
  assert.deepEqual(JSON.parse(await readFile(unsupported, "utf8")), other);
  assert.equal(await readFile(native, "utf8"), "private native event history");
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
});

test("conflicting backups and concurrent changes cannot overwrite the saved conversation", async t => {
  const f = await fixture(t);
  const file = await f.write("owner", original);
  const before = await readFile(file, "utf8");
  const backup = path.join(f.backupRoot, "owner", "conversation.json");
  await mkdir(path.dirname(backup), { recursive: true });
  await writeFile(backup, "conflicting original");
  await assert.rejects(f.run(true), /differs from its runtime upgrade backup/);
  assert.equal(await readFile(file, "utf8"), before);
  await writeFile(backup, before);
  const changed = JSON.stringify({ ...original, error: "A writer changed this history" });
  await assert.rejects(f.run(true, level => { if (level === "info") writeFileSync(file, changed); }), /changed during runtime upgrade/);
  assert.equal(await readFile(file, "utf8"), changed);
  assert.equal(await readFile(backup, "utf8"), before);
});

test("retry after one record was published retains its original backup and upgrades the remaining record", async t => {
  const f = await fixture(t);
  const converted = upgradeConversationRuntimeState({ metadata: original.conversationMetadata, conversationLog: original.conversationLog });
  const first = await f.write("first", { ...original, conversationMetadata: converted.metadata });
  const alreadyWritten = await readFile(first, "utf8");
  const backup = path.join(f.backupRoot, "first", "conversation.json");
  await mkdir(path.dirname(backup), { recursive: true });
  await writeFile(backup, JSON.stringify(original));
  const second = await f.write("second", original);
  await f.run(true);
  assert.equal(await readFile(first, "utf8"), alreadyWritten);
  assert.deepEqual(JSON.parse(await readFile(backup, "utf8")), original);
  assert.equal(JSON.parse(await readFile(second, "utf8")).conversationMetadata.runtime.version, 3);
});

test("invalid versions and symlinked histories fail before any upgrade", async t => {
  const f = await fixture(t);
  const invalid = structuredClone(original);
  invalid.conversationMetadata.runtime.version = 1;
  const file = await f.write("owner", invalid);
  await assert.rejects(f.run(true), /unsupported runtime version/);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), invalid);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
  const target = path.join(f.root, "outside.json");
  await writeFile(target, JSON.stringify(original));
  await rm(file);
  await symlink(target, file);
  await assert.rejects(f.run(true), /regular file/);
  assert.deepEqual(JSON.parse(await readFile(target, "utf8")), original);
});

test("format 3 retains active and archived native journals and rejects malformed archived runtime state", async t => {
  const f = await fixture(t);
  const converted = upgradeConversationRuntimeState({ metadata: original.conversationMetadata, conversationLog: original.conversationLog });
  const active = { ...original, schemaVersion: 3, scopeId: "colleague_fresh", runtimeId: "owner:colleague_fresh", conversationLog: [], conversationMetadata: {} };
  const archived = { ...original, runtimeId: "owner", archivedAt: "2026-10-06T00:00:00.000Z", conversationMetadata: converted.metadata,
    unconfirmedMessages: [], freshOperation: { operationId: "rotate", conversationId: active.scopeId } };
  delete archived.schemaVersion;
  active.previousConversations = [archived];
  const file = await f.write("owner", active);
  const before = await readFile(file, "utf8");
  await f.run(false);
  await f.run(true);
  await upgradeColleagueConversations({ ...f, apply: true, report: () => {} });
  await upgradeColleagueConversationHistory({ ...f, apply: true, report: () => {} });
  assert.equal(await readFile(file, "utf8"), before);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
  const broken = structuredClone(active);
  broken.previousConversations[0].conversationMetadata.runtime.version = 99;
  await writeFile(file, JSON.stringify(broken));
  for (const upgrade of [upgradeColleagueConversations, upgradeColleagueConversationRuntime, upgradeColleagueConversationHistory]) {
    await assert.rejects(upgrade({ ...f, apply: true, report: () => {} }), /unsupported runtime version/);
  }
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), broken);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
});

// Captured from the frozen original product/controlled native producer. Only the
// fixture's physical HOME is relocated; product/native IDs and written words stay exact.
async function nativeContinuityFixture(t, { schema = 3, longHome = false } = {}) {
  const f = await fixture(t);
  const captured = JSON.parse(await readFile(new URL("../fixtures/colleagueNativeContinuity.json", import.meta.url), "utf8"));
  const product = JSON.parse(captured.originalProductBytes);
  const receipt = JSON.parse(captured.stoppedNativeReceiptBytes);
  const env = { HOME: path.join(f.root, longHome ? "h".repeat(210) : "home") };
  await mkdir(env.HOME, { recursive: true });
  const scopeWorkdir = path.join(f.systemRoot, "colleague", "NDI", product.scopeId);
  const receiptPath = path.join(scopeWorkdir, "claude-conversations", product.scopeId, `${product.conversationId}.json`);
  await mkdir(path.dirname(receiptPath), { recursive: true });
  receipt.nativeWorkdir = env.HOME;
  await writeFile(receiptPath, JSON.stringify(receipt));
  const encodedHome = env.HOME.normalize("NFC").replace(/[^a-zA-Z0-9]/gu, "-");
  const projectDirectory = path.join(env.HOME, ".claude", "projects", encodedHome.length > 200 ? `${encodedHome.slice(0, 200)}-one` : encodedHome);
  await mkdir(projectDirectory, { recursive: true });
  const nativePath = path.join(projectDirectory, `${product.conversationId}.jsonl`);
  await writeFile(nativePath, captured.nativeHistoryBytes);
  const filePath = await f.write("NDI", product);
  const report = (level, message) => f.reports.push({ level, message });
  if (schema >= 2) await upgradeColleagueConversations({ ...f, backupRoot: path.join(f.root, "outer-backup"), apply: true, report });
  if (schema === 3) await upgradeColleagueConversationHistory({ ...f, backupRoot: path.join(f.root, "history-backup"), apply: true, report });
  const backupRoot = path.join(f.systemRoot, "upgrades", "backups", "20261009-colleague-native-continuity");
  return { ...f, env, product, receipt, receiptPath, nativePath, projectDirectory, scopeWorkdir, filePath, backupRoot,
    run: (apply, extraReport = () => {}, pendingUpgrades = ["20261009-colleague-native-continuity"]) => upgradeColleagueNativeContinuity({ systemRoot: f.systemRoot,
      backupRoot, env, apply, pendingUpgrades, report: (level, message) => { report(level, message); extraReport(level, message); } }) };
}

test("native continuity preflight creates no installation or backup and accepts earlier pending product upgrades", async t => {
  const empty = await fixture(t);
  await upgradeColleagueNativeContinuity({ ...empty, backupRoot: path.join(empty.systemRoot, "upgrades", "backups", "native"), env: process.env, apply: false, report() {} });
  await assert.rejects(stat(empty.systemRoot), { code: "ENOENT" });
  for (const schema of [1, 2, 3]) {
    const f = await nativeContinuityFixture(t, { schema });
    const before = await readFile(f.filePath, "utf8");
    await f.run(false, undefined, schema === 3 ? undefined : ["20261006-colleague-conversation-history", "20261009-colleague-native-continuity"]);
    assert.equal(await readFile(f.filePath, "utf8"), before);
    await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
    // Once the upgrade that converts it is recorded, the check refuses it as the apply does.
    if (schema !== 3) await assert.rejects(f.run(false), /Complete earlier numbered/);
    if (schema !== 3) await assert.rejects(f.run(true), /Complete earlier numbered/);
    assert.equal(await readFile(f.filePath, "utf8"), before);
  }
});

test("native continuity restores the actual original UUID/account pin with exact history, backups and stable retry", async t => {
  const f = await nativeContinuityFixture(t);
  const before = await readFile(f.filePath, "utf8"), native = await readFile(f.nativePath, "utf8"), receipt = await readFile(f.receiptPath, "utf8");
  await f.run(true);
  const written = await readFile(f.filePath, "utf8"), next = JSON.parse(written), previous = JSON.parse(before);
  const { conversationMetadata, ...retained } = next;
  assert.deepEqual(retained, previous);
  assert.deepEqual(next.conversationLog, f.product.conversationLog);
  assert.equal(next.conversationMetadata.runtime.binding.conversationId, f.product.conversationId);
  assert.deepEqual(next.conversationMetadata.runtime.binding, { conversationId: f.product.conversationId,
    workdir: f.env.HOME, scopeWorkdir: f.scopeWorkdir, configRoot: path.join(f.env.HOME, ".claude"),
    executionId: "", sent: true, accountIdentity: f.receipt.accountIdentity.slice(7) });
  assert.equal(next.conversationMetadata.runtime.configuration.integrationId, undefined, "Native account guard must not become an external-connection first-use guard");
  assert.equal(next.conversationMetadata.runtime.configuration.model, f.product.assistantSelection.modelId);
  assert.equal(next.conversationMetadata.runtime.lastEngine, "claude");
  assert.equal(Object.keys(next.conversationMetadata.runtime.seen).length, 4);
  assert.equal(next.conversationMetadata.runtime.request, undefined, "Do not fabricate or replay the old native request");
  assert.equal(await readFile(f.nativePath, "utf8"), native);
  assert.equal(await readFile(f.receiptPath, "utf8"), receipt);
  const relative = path.relative(f.systemRoot, f.filePath);
  assert.equal(await readFile(path.join(f.backupRoot, "before", relative), "utf8"), before);
  assert.equal((await stat(path.join(f.backupRoot, "before", relative))).mode & 0o777, 0o600);
  assert.equal((await stat(f.filePath)).mode & 0o777, 0o600);
  await f.run(false);
  await f.run(true);
  assert.equal(await readFile(f.filePath, "utf8"), written);
});

const nativeRefusals = [
  ["active product", async f => { const saved = JSON.parse(await readFile(f.filePath, "utf8")); saved.status = "working"; await writeFile(f.filePath, JSON.stringify(saved)); }, /changed selection or unfinished\/unsupported state/],
  ["unknown effect", async f => { const saved = JSON.parse(await readFile(f.filePath, "utf8")); saved.retiredConversation.operation = { status: "unknown" }; await writeFile(f.filePath, JSON.stringify(saved)); }, /changed selection or unfinished\/unsupported state/],
  ["changed selection", async f => { const saved = JSON.parse(await readFile(f.filePath, "utf8")); saved.assistantSelection.modelId = "other"; await writeFile(f.filePath, JSON.stringify(saved)); }, /changed selection or unfinished\/unsupported state/],
  ["missing receipt", f => rm(f.receiptPath), /scoped Claude receipt is missing/],
  ["running receipt", async f => { f.receipt.executionId = "still-owned"; await writeFile(f.receiptPath, JSON.stringify(f.receipt)); }, /does not prove a stopped completed turn and exact account pin/],
  ["unconfirmed receipt", async f => { f.receipt.state = "unknown"; await writeFile(f.receiptPath, JSON.stringify(f.receipt)); }, /does not prove a stopped completed turn and exact account pin/],
  ["different native turn", async f => { f.receipt.lastMessageId = "other"; await writeFile(f.receiptPath, JSON.stringify(f.receipt)); }, /does not prove a stopped completed turn and exact account pin/],
  ["missing account", async f => { delete f.receipt.accountIdentity; await writeFile(f.receiptPath, JSON.stringify(f.receipt)); }, /does not prove a stopped completed turn and exact account pin/],
  ["multiple provider pins", async f => { f.receipt.accountIdentities.deepseek = f.receipt.accountIdentity; await writeFile(f.receiptPath, JSON.stringify(f.receipt)); }, /Claude provider key/],
  ["foreign home", async f => { f.receipt.nativeWorkdir = f.root; await writeFile(f.receiptPath, JSON.stringify(f.receipt)); }, /belongs to another credential home/],
  ["partial newer user", async f => { await writeFile(f.nativePath, await readFile(f.nativePath, "utf8") + '{"type":"user","uuid":"newer"'); }, /incomplete frame/],
  ["complete newer user", async f => { await writeFile(f.nativePath, await readFile(f.nativePath, "utf8") + JSON.stringify({ type: "user", uuid: "newer", message: { content: "Unconfirmed work" } }) + "\n"); }, /newer\/unconfirmed request, active goal or no final answer/],
  ["active native goal", async f => { await writeFile(f.nativePath, await readFile(f.nativePath, "utf8") + JSON.stringify({ type: "attachment", timestamp: "2026-10-09T00:00:00Z", attachment: { type: "goal_status", condition: "Still working", met: false } }) + "\n"); }, /newer\/unconfirmed request, active goal or no final answer/],
  ["missing native answer", async f => { const frames = (await readFile(f.nativePath, "utf8")).trim().split("\n").map(JSON.parse); await writeFile(f.nativePath, frames.filter(frame => frame.uuid !== `${f.receipt.lastMessageId}-answer`).map(JSON.stringify).join("\n") + "\n"); }, /no final carrier/],
  ["missing native file", f => rm(f.nativePath), /native history is missing or not a regular file/],
  ["symlink native file", async f => { const other = path.join(f.root, "other.jsonl"); await writeFile(other, await readFile(f.nativePath, "utf8")); await rm(f.nativePath); await symlink(other, f.nativePath); }, /native history is missing or not a regular file/],
  ["symlink receipt", async f => { const other = path.join(f.root, "other.json"); await writeFile(other, await readFile(f.receiptPath, "utf8")); await rm(f.receiptPath); await symlink(other, f.receiptPath); }, /requires a regular file/],
  ["foreign current owner", async f => { const saved = JSON.parse(await readFile(f.filePath, "utf8")); const foreign = { ...saved, scopeId: "colleague_foreign", runtimeId: "other", retiredConversation: undefined,
    conversationMetadata: { runtime: { version: 3, engine: "claude", segmentId: "foreign", lastEngine: "claude", configuration: {}, predecessors: [], seen: {}, binding: { conversationId: f.product.conversationId } } } }; await f.write("other", foreign); }, /claimed by another Colleague scope/]
];
// Each row names the refusal it proves, so a row whose own guard went missing fails even when a later one still throws.
for (const [name, alter, refusal] of nativeRefusals) test(`native continuity refuses ${name} before any backup or product change`, async t => {
  const f = await nativeContinuityFixture(t);
  await alter(f);
  const before = await readFile(f.filePath, "utf8");
  await assert.rejects(f.run(false), refusal);
  await assert.rejects(f.run(true), refusal);
  assert.equal(await readFile(f.filePath, "utf8"), before);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
});

test("native continuity refuses ambiguous native long paths", async t => {
  const f = await nativeContinuityFixture(t, { longHome: true });
  await mkdir(`${f.projectDirectory.slice(0, -3)}two`);
  await assert.rejects(f.run(false), /ambiguous/);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
});

test("native continuity reinspects original evidence before finishing a backed-up publication", async t => {
  const f = await nativeContinuityFixture(t);
  const before = await readFile(f.filePath, "utf8");
  await f.run(true);
  await writeFile(f.filePath, before); // Simulate interruption before this backed-up replacement.
  const tail = await readFile(f.nativePath, "utf8");
  await writeFile(f.nativePath, tail + '{"type":"user"');
  await assert.rejects(f.run(true), /incomplete frame/);
  assert.equal(await readFile(f.filePath, "utf8"), before);
  await writeFile(f.nativePath, tail);
  await f.run(true);
  assert.equal(JSON.parse(await readFile(f.filePath, "utf8")).conversationMetadata.runtime.binding.conversationId, f.product.conversationId);
});

test("native continuity detects changes during preparation before publishing any owner", async t => {
  const f = await nativeContinuityFixture(t);
  const before = await readFile(f.filePath, "utf8");
  await assert.rejects(f.run(true, (_level, message) => {
    if (message.includes("retain the exact original")) writeFileSync(f.nativePath, "changed\n");
  }), /changed during inspection/);
  assert.equal(await readFile(f.filePath, "utf8"), before);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
});

test("native continuity never publishes an old prepared pin after a valid receipt changes on retry", async t => {
  const f = await nativeContinuityFixture(t);
  const before = await readFile(f.filePath, "utf8");
  await f.run(true);
  const written = await readFile(f.filePath, "utf8");
  await writeFile(f.filePath, before);
  f.receipt.accountIdentity = `sha256:${"b".repeat(64)}`;
  f.receipt.accountIdentities.anthropic = f.receipt.accountIdentity;
  await writeFile(f.receiptPath, JSON.stringify(f.receipt));
  await assert.rejects(f.run(true), /prepared native binding differs/);
  assert.equal(await readFile(f.filePath, "utf8"), before);
  assert.equal(await readFile(path.join(f.backupRoot, "after", path.relative(f.systemRoot, f.filePath)), "utf8"), written);
});

const oldCodexPolicy = "565d936fcb00d90ddef65fa80b1db8ed6d3bb4faec815cf15dc8723e4d259a16";
const emptyCodexPolicy = "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945";
async function codexPolicyFixture(t) {
  const f = await fixture(t);
  const saved = structuredClone(original);
  saved.schemaVersion = 3;
  saved.runtimeId = "owner:colleague_retained";
  saved.previousConversations = [];
  saved.status = "ready";
  saved.conversationMetadata.runtime.version = 3;
  saved.conversationMetadata.runtime.lastEngine = "codex";
  delete saved.conversationMetadata.runtime.request;
  saved.conversationMetadata.runtime.binding = { threadId: "exact-native-thread", executionId: "", accountIdentity: "original-account",
    workdir: path.join(f.systemRoot, "colleague/owner/colleague_retained"), configRoot: path.join(f.root, "original-home/.codex"),
    toolSchemaIdentity: oldCodexPolicy, goal: { status: "active", condition: "Retained original goal" } };
  const previous = { ...structuredClone(saved), scopeId: "colleague_older", runtimeId: "owner", archivedAt: "2026-10-09T00:00:00Z",
    freshOperation: { operationId: "original-fresh-operation", conversationId: saved.scopeId }, unconfirmedMessages: [] };
  delete previous.schemaVersion; delete previous.previousConversations;
  previous.conversationMetadata.runtime.binding.threadId = "older-private-thread";
  saved.previousConversations = [previous];
  saved.conversationLog[0].metadata.applicationTools = [{ id: "settled-effect", status: "complete", result: { ok: true } }];
  const filePath = await f.write("owner", saved);
  const nativePath = path.join(f.root, "native-rollout.jsonl");
  await writeFile(nativePath, "original native bytes; independent native goal retained\n");
  const backupRoot = path.join(f.systemRoot, "upgrades/backups/20261010-colleague-codex-completed-policy");
  return { ...f, saved, filePath, nativePath, backupRoot,
    run: (apply, report = () => {}) => upgradeColleagueCodexCompletedPolicy({ systemRoot: f.systemRoot, backupRoot, apply,
      report: (level, message) => { f.reports.push({ level, message }); report(level, message); } }) };
}

test("Codex tool-policy check is read-only and retirement preserves the original selection, full history and native files", async t => {
  const empty = await fixture(t);
  await upgradeColleagueCodexCompletedPolicy({ ...empty, backupRoot: path.join(empty.systemRoot, "upgrades/backups/codex-policy"), apply: false, report() {} });
  await assert.rejects(stat(empty.systemRoot), { code: "ENOENT" });
  const f = await codexPolicyFixture(t), before = await readFile(f.filePath, "utf8"), native = await readFile(f.nativePath, "utf8");
  await f.run(false);
  assert.equal(await readFile(f.filePath, "utf8"), before);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
  await f.run(true);
  const afterBytes = await readFile(f.filePath, "utf8"), after = JSON.parse(afterBytes), old = JSON.parse(before);
  assert.deepEqual({ ...after, conversationMetadata: old.conversationMetadata }, old);
  const runtime = after.conversationMetadata.runtime, previous = runtime.predecessors.at(-1);
  assert.deepEqual(runtime.binding, { threadId: "", workdir: old.conversationMetadata.runtime.binding.workdir,
    configRoot: old.conversationMetadata.runtime.binding.configRoot, executionId: "" });
  assert.deepEqual(previous.binding, old.conversationMetadata.runtime.binding);
  assert.deepEqual(previous.configuration, old.conversationMetadata.runtime.configuration);
  assert.equal(previous.replacement.retireNative, true);
  assert.equal(previous.replacement.operation, "select");
  assert.equal(previous.successorId, runtime.segmentId);
  assert.equal(runtime.lastEngine, "");
  assert.deepEqual(runtime.seen, {});
  assert.equal(runtime.request, undefined);
  assert.equal(runtime.replacement, undefined);
  assert.equal(await readFile(f.nativePath, "utf8"), native);
  const relative = path.relative(f.systemRoot, f.filePath);
  assert.equal(await readFile(path.join(f.backupRoot, "before", relative), "utf8"), before);
  assert.equal(await readFile(path.join(f.backupRoot, "after", relative), "utf8"), afterBytes);
  assert.equal((await stat(path.join(f.backupRoot, "before", relative))).mode & 0o777, 0o600);
  assert.equal((await stat(f.filePath)).mode & 0o777, 0o600);
  await f.run(false);
  await f.run(true);
  assert.equal(await readFile(f.filePath, "utf8"), afterBytes, "Retry keeps exact successor and operation identities");
});

const unknownPolicy = /tool policy is missing or unknown/;
const unsettledWork = /active, pending or unconfirmed work/;
const foreignBinding = /does not match its original private application scope or configuration path/;
const codexPolicyRefusals = [
  ["unknown policy", saved => { saved.conversationMetadata.runtime.binding.toolSchemaIdentity = "a".repeat(64); }, unknownPolicy],
  ["missing policy", saved => { delete saved.conversationMetadata.runtime.binding.toolSchemaIdentity; }, unknownPolicy],
  ["active application", saved => { saved.status = "working"; }, unsettledWork],
  ["pending request", saved => { saved.conversationMetadata.runtime.request = { messageId: "pending", text: "Retained pending words", attachments: [], at: "2026-10-10T00:00:00Z", attempted: false }; }, unsettledWork],
  ["active native receipt", saved => { saved.conversationMetadata.runtime.nativeTurn = { active: true }; }, unsettledWork],
  ["unconfirmed observation cleanup", saved => { saved.conversationMetadata.runtime.binding.observationLoss = { stopped: false }; }, unsettledWork],
  ["missing observation cleanup confirmation", saved => { saved.conversationMetadata.runtime.binding.observationLoss = {}; }, unsettledWork],
  ["pending native input", saved => { saved.conversationMetadata.runtime.binding.codexAppServerRun = { state: "completed", pendingUserMessageClientIds: ["unconfirmed"] }; }, unsettledWork],
  ["active saved run", saved => { saved.conversationMetadata.runtime.binding.codexAppServerRun = { state: "active" }; }, unsettledWork],
  ["running canonical turn", saved => { saved.conversationLog[0].metadata.runtime.status = "running"; }, unsettledWork],
  ["unknown effect", saved => { saved.conversationLog[0].metadata.applicationTools[0].status = "unknown"; }, unsettledWork],
  ["missing effect result", saved => { delete saved.conversationLog[0].metadata.applicationTools[0].result; }, unsettledWork],
  ["retired uncertain effect", saved => { saved.retiredConversation.operation = { status: "unknown" }; }, unsettledWork],
  ["reserved assignment", saved => { saved.assignments = [{ turns: [{ status: "reserved" }] }]; }, unsettledWork],
  ["foreign scope path", saved => { saved.conversationMetadata.runtime.binding.workdir += "/foreign"; }, foreignBinding],
  ["relative configuration", saved => { saved.conversationMetadata.runtime.binding.configRoot = "relative"; }, foreignBinding],
  ["unfinished Undo", saved => { saved.conversationMetadata.runtime.replacement = { reason: "rewind" }; }, /unfinished Undo operation/]
];
for (const [name, alter, refusal] of codexPolicyRefusals) test(`Codex tool-policy refuses ${name} without backups, replay or product changes`, async t => {
  const f = await codexPolicyFixture(t);
  alter(f.saved); await writeFile(f.filePath, JSON.stringify(f.saved));
  const before = await readFile(f.filePath, "utf8"), native = await readFile(f.nativePath, "utf8");
  await assert.rejects(f.run(false), refusal);
  await assert.rejects(f.run(true), refusal);
  assert.equal(await readFile(f.filePath, "utf8"), before);
  assert.equal(await readFile(f.nativePath, "utf8"), native);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
});

test("Codex tool-policy leaves empty, inert and other engine bindings unchanged", async t => {
  for (const change of [saved => { saved.conversationMetadata.runtime.binding.toolSchemaIdentity = emptyCodexPolicy; },
    saved => { saved.conversationMetadata.runtime.binding.threadId = ""; },
    saved => { saved.conversationMetadata.runtime.engine = "claude"; saved.conversationMetadata.runtime.binding = { conversationId: "retained" }; }]) {
    const f = await codexPolicyFixture(t); change(f.saved); await writeFile(f.filePath, JSON.stringify(f.saved));
    const before = await readFile(f.filePath, "utf8"); await f.run(false); await f.run(true);
    assert.equal(await readFile(f.filePath, "utf8"), before);
    await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
  }
});

test("Codex tool-policy resumes a partial publication using exact prepared IDs and rejects changed backup or product bytes", async t => {
  const f = await codexPolicyFixture(t), before = await readFile(f.filePath, "utf8");
  await f.run(true);
  const after = await readFile(f.filePath, "utf8");
  await writeFile(f.filePath, before);
  await f.run(true);
  assert.equal(await readFile(f.filePath, "utf8"), after);
  const relative = path.relative(f.systemRoot, f.filePath), backup = path.join(f.backupRoot, "after", relative);
  await writeFile(backup, after + " ");
  await assert.rejects(f.run(true), /after copy is missing or changed/);
  assert.equal(await readFile(f.filePath, "utf8"), after);
  await writeFile(backup, after);
  await writeFile(f.filePath, JSON.stringify({ ...JSON.parse(before), error: "Independent product writer changed state" }));
  await assert.rejects(f.run(true), /differs from both upgrade copies/);
});

test("Codex tool-policy detects a product writer during preparation before backing up or publishing", async t => {
  const f = await codexPolicyFixture(t), before = await readFile(f.filePath, "utf8");
  const changed = JSON.stringify({ ...f.saved, error: "Concurrent product writer" });
  await assert.rejects(f.run(true, (level, message) => { if (level === "warning" && message.includes("retire only")) writeFileSync(f.filePath, changed); }), /changed during preparation/);
  assert.equal(await readFile(f.filePath, "utf8"), changed);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
  assert.notEqual(changed, before);
});

test("Codex tool-policy numbered wrapper requires the existing feature owner and preserves check/apply context", async t => {
  const f = await codexPolicyFixture(t);
  assert.equal(codexCompletedPolicyUpgrade.id, "20261010-colleague-codex-completed-policy");
  await assert.rejects(codexCompletedPolicyUpgrade.run({ ...f, apply: false, report() {} }), /tool-policy owner is required/);
  const calls = [];
  for (const apply of [false, true]) await codexCompletedPolicyUpgrade.run({ systemRoot: f.systemRoot, backupRoot: f.backupRoot,
    apply, report() {}, upgradeColleagueCodexCompletedPolicy: async context => {
      calls.push(context.apply);
      assert.equal(context.systemRoot, f.systemRoot);
      assert.equal(context.backupRoot, f.backupRoot);
      await upgradeColleagueCodexCompletedPolicy(context);
    } });
  assert.deepEqual(calls, [false, true]);
  assert.equal(JSON.parse(await readFile(f.filePath, "utf8")).conversationMetadata.runtime.binding.threadId, "");
});

test("Codex tool-policy retry finishes multiple owners without reconstructing history or replacement IDs", async t => {
  const f = await codexPolicyFixture(t), second = structuredClone(f.saved);
  second.runtimeId = "second:colleague_retained";
  second.previousConversations = [];
  second.conversationMetadata.runtime.binding.workdir = path.join(f.systemRoot, "colleague/second/colleague_retained");
  second.conversationMetadata.runtime.binding.threadId = "second-private-thread";
  const secondPath = await f.write("second", second);
  let published = 0;
  await assert.rejects(f.run(true, (_level, message) => { if (message.startsWith("Published state:") && ++published === 1) throw new Error("Interrupted product publication"); }), /Interrupted product publication/);
  const manifest = JSON.parse(await readFile(path.join(f.backupRoot, "manifest.json"), "utf8"));
  assert.equal(manifest.files.length, 2);
  const prepared = await Promise.all(manifest.files.map(entry => readFile(path.join(f.backupRoot, "after", entry.path), "utf8")));
  await f.run(true);
  assert.equal(await readFile(f.filePath, "utf8"), prepared[manifest.files.findIndex(entry => entry.path === path.relative(f.systemRoot, f.filePath))]);
  assert.equal(await readFile(secondPath, "utf8"), prepared[manifest.files.findIndex(entry => entry.path === path.relative(f.systemRoot, secondPath))]);
  await f.run(true);
  assert.deepEqual(JSON.parse(await readFile(path.join(f.backupRoot, "manifest.json"), "utf8")), manifest);
});

test("Codex tool-policy requires earlier outer-schema publication before apply while check stays read-only", async t => {
  const f = await codexPolicyFixture(t);
  f.saved.schemaVersion = 2;
  await writeFile(f.filePath, JSON.stringify(f.saved));
  const before = await readFile(f.filePath, "utf8");
  await f.run(false);
  assert.equal(await readFile(f.filePath, "utf8"), before);
  await assert.rejects(f.run(true), /Complete earlier numbered/);
  assert.equal(await readFile(f.filePath, "utf8"), before);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
});


// Literal frozen869ebb protocol.outputSchema, independently retained as the
// original producer's persisted prompt grammar (current shared schema differs).
const originalOpenCodeSchema = {
  type: "object", additionalProperties: false,
  required: ["kind", "text", "toolName", "arguments"],
  properties: {
    kind: { type: "string", enum: ["reply", "tool"] },
    text: { type: "string", description: "The final reply, or a brief progress sentence for the first tool request; empty for subsequent tool requests." }, toolName: { type: "string" }, arguments: { type: "string" }
  }
};
// Original schema1 fields and original MessageV2 storage grammar; controlled
// SQLite fixture proof, not an authenticated historical native conversion.
async function openCodeContinuityFixture(t) {
  const f = await fixture(t);
  const product = { schemaVersion: 1, scopeId: "colleague_opencode_original", conversationId: "ses_original",
    assistantSelection: { engineId: "opencode", modelProviderId: "deepseek", modelId: "deepseek-flash", agentId: "build", variantId: "high" },
    status: "ready", error: "", operation: null, runId: "msg_original_user", currentTurnId: "000001",
    conversationLog: [{ turnId: "000001", messages: [
      { role: "user", text: "Keep this original discussion.", messageId: "authored_original" },
      { role: "assistant", text: "The frozen OpenCode discussion is settled." }
    ] }], watches: [], observations: [], assignments: [] };
  const filePath = await f.write("NDI", product);
  const scopeWorkdir = path.join(f.systemRoot, "colleague", "NDI", product.scopeId);
  await mkdir(scopeWorkdir, { recursive: true });
  const databasePath = path.join(f.systemRoot, "services", "opencode", "opencode.db");
  await mkdir(path.dirname(databasePath), { recursive: true });
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(databasePath);
  database.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, revert TEXT);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
    CREATE TABLE session_input (session_id TEXT, promoted_seq INTEGER);`);
  database.prepare("INSERT INTO session VALUES (?, ?, NULL, NULL)").run(product.conversationId, scopeWorkdir);
  database.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run(product.runId, product.conversationId, 1, JSON.stringify({ role: "user", time: { created: 1 } }));
  database.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("msg_original_final", product.conversationId, 2,
    JSON.stringify({ role: "assistant", parentID: product.runId, finish: "stop", time: { created: 2, completed: 3 } }));
  database.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("prt_original_input", product.runId, product.conversationId,
    JSON.stringify({ type: "text", text: openCodeDetachedPrompt({ outputSchema: originalOpenCodeSchema,
      prompt: JSON.stringify({ assistantName: "Colleague", autonomous: false, readOnly: false, userMessages: [
        { messageId: product.conversationLog[0].messages[0].messageId, text: product.conversationLog[0].messages[0].text }
      ] }) }) }));
  database.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("prt_original_final", "msg_original_final", product.conversationId,
    JSON.stringify({ type: "text", text: JSON.stringify({ kind: "reply", text: product.conversationLog[0].messages[1].text, toolName: "", arguments: "" }) }));
  database.close();
  await upgradeColleagueConversations({ ...f, backupRoot: path.join(f.root, "outer-backup"), apply: true, report() {} });
  await upgradeColleagueConversationHistory({ ...f, backupRoot: path.join(f.root, "history-backup"), apply: true, report() {} });
  const backupRoot = path.join(f.systemRoot, "upgrades", "backups", "20261009-colleague-native-continuity");
  return { ...f, product, filePath, scopeWorkdir, databasePath, backupRoot,
    run: apply => upgradeColleagueNativeContinuity({ systemRoot: f.systemRoot, backupRoot, env: {}, apply, report() {} }) };
}

test("native continuity keeps the original OpenCode scope/session/database and written history without inventing an old key", async t => {
  const f = await openCodeContinuityFixture(t);
  const before = await readFile(f.filePath, "utf8");
  const native = await readFile(f.databasePath);
  await f.run(false);
  assert.equal(await readFile(f.filePath, "utf8"), before);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
  await f.run(true);
  const written = await readFile(f.filePath, "utf8");
  const next = JSON.parse(written);
  const { conversationMetadata, ...retained } = next;
  assert.deepEqual(retained, JSON.parse(before));
  assert.equal(conversationMetadata.runtime.engine, "opencode");
  assert.equal(conversationMetadata.runtime.binding.sessionId, f.product.conversationId);
  assert.equal(conversationMetadata.runtime.binding.workdir, f.scopeWorkdir);
  assert.equal(conversationMetadata.runtime.binding.databasePath, f.databasePath);
  assert.equal(path.dirname(conversationMetadata.runtime.binding.directory), path.join(f.scopeWorkdir, "native"));
  assert.equal(conversationMetadata.runtime.binding.accountIdentity, undefined);
  assert.equal(conversationMetadata.runtime.binding.executionId, "");
  assert.equal(conversationMetadata.runtime.request, undefined);
  assert.equal(conversationMetadata.runtime.configuration.integrationId, "deepseek");
  assert.deepEqual(await readFile(f.databasePath), native);
  assert.equal(await readFile(path.join(f.backupRoot, "before", path.relative(f.systemRoot, f.filePath)), "utf8"), before);
  assert.equal((await stat(f.filePath)).mode & 0o777, 0o600);
  await f.run(false);
  await f.run(true);
  assert.equal(await readFile(f.filePath, "utf8"), written);
  assert.deepEqual(await readFile(f.databasePath), native);
});

const openCodeNewerWork = /newer or unconfirmed work, or no final answer/;
const openCodeInput = /input does not match the last authored product request/;
for (const [change, refusal] of [
  ["foreign directory", /does not prove the original private scope and exact unrewound request/],
  ["pending native request", /unpromoted native request/],
  ["newer user", openCodeNewerWork],
  ["unfinished answer", openCodeNewerWork],
  ["wrong final", /answer differs from its written product reply/],
  ["native journal", /journal sidecar/],
  ["missing original schema suffix", openCodeInput],
  ["changed original schema suffix", openCodeInput]
]) {
  test(`native OpenCode continuity refuses ${change} before publishing any metadata`, async t => {
    const f = await openCodeContinuityFixture(t);
    const { DatabaseSync } = await import("node:sqlite");
    if (change === "native journal") await writeFile(`${f.databasePath}-wal`, "Retained uncheckpointed storage");
    else {
      const db = new DatabaseSync(f.databasePath);
      if (change === "foreign directory") db.prepare("UPDATE session SET directory = ?").run(f.root);
      if (change === "pending native request") db.exec("INSERT INTO session_input VALUES ('ses_original', NULL)");
      if (change === "newer user") db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("msg_newer", "ses_original", 4, JSON.stringify({ role: "user", time: { created: 4 } }));
      if (change === "unfinished answer") db.prepare("UPDATE message SET data = ? WHERE id = 'msg_original_final'").run(JSON.stringify({ role: "assistant", parentID: "msg_original_user", time: { created: 2 } }));
      if (change === "missing original schema suffix" || change === "changed original schema suffix") {
        const part = JSON.parse(db.prepare("SELECT data FROM part WHERE id = 'prt_original_input'").get().data);
        const suffix = openCodeDetachedPrompt({ outputSchema: originalOpenCodeSchema });
        part.text = part.text.slice(0, -suffix.length) + (change === "changed original schema suffix" ? openCodeDetachedPrompt({ outputSchema: { type: "object" } }) : "");
        db.prepare("UPDATE part SET data = ? WHERE id = 'prt_original_input'").run(JSON.stringify(part));
      }
      if (change === "wrong final") db.prepare("UPDATE part SET data = ? WHERE id = 'prt_original_final'").run(JSON.stringify({ type: "text", text: JSON.stringify({ kind: "reply", text: "A different answer", toolName: "", arguments: "" }) }));
      db.close();
    }
    const product = await readFile(f.filePath, "utf8");
    const native = await readFile(f.databasePath);
    await assert.rejects(f.run(false), refusal);
    await assert.rejects(f.run(true), refusal);
    assert.equal(await readFile(f.filePath, "utf8"), product);
    assert.deepEqual(await readFile(f.databasePath), native);
    await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
  });
}

// Original external Claude pins include the key, but not the native endpoint.
// Reuse both owners when adapting that receipt to the current connection pin.
async function externalClaudeContinuityFixture(t) {
  const f = await nativeContinuityFixture(t);
  const { claudeProviderAccountIdentity } = await import("../../packages/vibe64-terminals/src/server/claudeConversationAccounts.js");
  const { codexProviderPaths } = await import("../../packages/vibe64-core/src/server/codexProviderConnections.js");
  const providerId = "deepseek", apiKey = "fixture-original-private-provider-key";
  const configRoot = path.join(f.env.HOME, ".claude");
  // State from before the stores' move (20261201-private-secret-stores), which this upgrade precedes: the key is
  // below the state root, beside its sign-in status.
  const connectionPath = codexProviderPaths(f.systemRoot, providerId, "claude").formerConnectionPath;
  await mkdir(path.dirname(connectionPath), { recursive: true });
  await writeFile(connectionPath, JSON.stringify({ apiKey, claudeReady: true }));
  const saved = JSON.parse(await readFile(f.filePath, "utf8"));
  saved.assistantSelection = { ...saved.assistantSelection, modelProviderId: providerId, modelId: "deepseek-flash" };
  saved.retiredConversation.assistantSelection = saved.assistantSelection;
  f.receipt.accountIdentity = claudeProviderAccountIdentity(configRoot, providerId, apiKey);
  f.receipt.accountIdentities = { [providerId]: f.receipt.accountIdentity };
  await writeFile(f.receiptPath, JSON.stringify(f.receipt));
  await writeFile(f.filePath, JSON.stringify(saved));
  return { ...f, configRoot, providerId, apiKey, connectionPath };
}

test("native continuity verifies original external Claude key pins and translates through the actual identity owners without changing credentials", async t => {
  const f = await externalClaudeContinuityFixture(t);
  const { claudeConnectionIdentity } = await import("@jskit-ai/assistant-core/server/claude-process");
  const { curatedCodexProvider } = await import("../../packages/vibe64-core/src/shared/curatedCodexProviders.js");
  const before = await readFile(f.filePath, "utf8"), keyBytes = await readFile(f.connectionPath, "utf8");
  const nativeBytes = await readFile(f.nativePath, "utf8"), receiptBytes = await readFile(f.receiptPath, "utf8");
  await f.run(false);
  assert.equal(await readFile(f.filePath, "utf8"), before);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
  await f.run(true);
  const converted = JSON.parse(await readFile(f.filePath, "utf8"));
  const { conversationMetadata, ...retained } = converted;
  assert.deepEqual(retained, JSON.parse(before));
  assert.equal(conversationMetadata.runtime.binding.conversationId, f.product.conversationId);
  assert.equal(conversationMetadata.runtime.binding.accountIdentity, undefined);
  assert.deepEqual(conversationMetadata.runtime.binding.connectionIdentities, { [f.providerId]:
    claudeConnectionIdentity(f.configRoot, f.providerId, curatedCodexProvider(f.providerId).claudeBaseUrl, f.apiKey) });
  assert.equal(conversationMetadata.runtime.configuration.integrationId, f.providerId);
  assert.equal(conversationMetadata.runtime.binding.executionId, "");
  assert.equal(conversationMetadata.runtime.request, undefined);
  assert.equal(await readFile(f.connectionPath, "utf8"), keyBytes);
  assert.equal(await readFile(f.nativePath, "utf8"), nativeBytes);
  assert.equal(await readFile(f.receiptPath, "utf8"), receiptBytes);
  const written = await readFile(f.filePath, "utf8");
  await f.run(true);
  assert.equal(await readFile(f.filePath, "utf8"), written);
});

for (const [name, change] of [
  ["missing original external Claude key", f => rm(f.connectionPath)],
  ["replaced original external Claude key", f => writeFile(f.connectionPath, JSON.stringify({ apiKey: "fixture-replacement-key", claudeReady: true }))],
  ["unverified external Claude connection", f => markCodexAuthReconnecting(path.dirname(f.connectionPath))]
]) test(`native continuity refuses ${name} without touching product or credentials`, async t => {
  const f = await externalClaudeContinuityFixture(t);
  await change(f);
  const before = await readFile(f.filePath, "utf8"), receiptBytes = await readFile(f.receiptPath, "utf8");
  await assert.rejects(f.run(false), /original.*(?:key|connection)/);
  await assert.rejects(f.run(true), /original.*(?:key|connection)/);
  assert.equal(await readFile(f.filePath, "utf8"), before);
  assert.equal(await readFile(f.receiptPath, "utf8"), receiptBytes);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
});

// Controlled original schema1 product shape plus the supported native rollout
// and separate native goal-store schema. This is not authentic legacy custody.
async function codexContinuityFixture(t, { providerId = "openai" } = {}) {
  const f = await nativeContinuityFixture(t, { schema: 1 });
  const { DatabaseSync } = await import("node:sqlite");
  const product = structuredClone(f.product);
  product.assistantSelection = { ...product.assistantSelection, engineId: "codex", agentId: "codex", modelProviderId: providerId, modelId: providerId === "openai" ? "gpt-6.1-sol" : "deepseek-flash" };
  product.conversationId = "01234567-0123-4567-89ab-0123456789ab";
  product.runId = "12345678-0123-4567-89ab-0123456789ab";
  await writeFile(f.filePath, JSON.stringify(product));
  await upgradeColleagueConversations({ ...f, backupRoot: path.join(f.root, "outer-codex"), apply: true, report() {} });
  await upgradeColleagueConversationHistory({ ...f, backupRoot: path.join(f.root, "history-codex"), apply: true, report() {} });
  const configRoot = path.join(f.env.HOME, ".codex"), sqliteHome = path.join(f.root, "native-sqlite");
  let nativeRoot = configRoot;
  if (providerId !== "openai") {
    const { codexProviderPaths } = await import("../../packages/vibe64-core/src/server/codexProviderConnections.js");
    const paths = codexProviderPaths(f.systemRoot, providerId);
    nativeRoot = paths.codexHome;
    await mkdir(path.dirname(paths.formerConnectionPath), { recursive: true });
    await writeFile(paths.formerConnectionPath, JSON.stringify({ apiKey: "fixture-existing-codex-provider-key" }));
  }
  await mkdir(path.join(nativeRoot, "sessions", "2026", "10", "10"), { recursive: true });
  await mkdir(sqliteHome);
  const goalPath = path.join(sqliteHome, "goals_1.sqlite");
  const database = new DatabaseSync(goalPath);
  database.exec("CREATE TABLE thread_goals(thread_id TEXT PRIMARY KEY,goal_id TEXT NOT NULL,objective TEXT NOT NULL,status TEXT NOT NULL,token_budget INTEGER,tokens_used INTEGER NOT NULL,time_used_seconds INTEGER NOT NULL,created_at_ms INTEGER NOT NULL,updated_at_ms INTEGER NOT NULL)");
  database.close();
  f.env.CODEX_SQLITE_HOME = sqliteHome;
  const nativePath = path.join(nativeRoot, "sessions", "2026", "10", "10", `rollout-2026-10-10T00-00-00-${product.conversationId}.jsonl`);
  const last = product.conversationLog.at(-1);
  const authored = last.messages.find(message => message.role === "user"), answer = last.messages.find(message => message.role === "assistant").text;
  const reply = JSON.stringify({ kind: "reply", text: answer, toolName: "", arguments: "" });
  const rows = [
    { type: "session_meta", payload: { id: product.conversationId, cwd: f.scopeWorkdir, model_provider: providerId, dynamic_tools: [] } },
    { type: "event_msg", payload: { type: "task_started", turn_id: product.runId } },
    { type: "turn_context", payload: { turn_id: product.runId, cwd: f.scopeWorkdir, model: product.assistantSelection.modelId } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: JSON.stringify({ assistantName: "Colleague", autonomous: false, readOnly: false, userMessages: [{ messageId: authored.messageId, text: authored.text }] }) }] } },
    { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: reply }] } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: product.runId, last_agent_message: reply } }
  ];
  const writeNative = () => writeFile(nativePath, rows.map(JSON.stringify).join("\n") + "\n");
  await writeNative();
  return { ...f, product, configRoot, nativeRoot, sqliteHome, goalPath, nativePath, rows, writeNative, DatabaseSync };
}

test("native continuity keeps the exact original Codex thread/scope/completed turn with stopped native goal custody and no invented account", async t => {
  const f = await codexContinuityFixture(t);
  const before = await readFile(f.filePath, "utf8"), native = await readFile(f.nativePath), goals = await readFile(f.goalPath);
  await f.run(false);
  assert.equal(await readFile(f.filePath, "utf8"), before);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
  await f.run(true);
  const written = await readFile(f.filePath, "utf8"), next = JSON.parse(written);
  const { conversationMetadata, ...retained } = next;
  assert.deepEqual(retained, JSON.parse(before));
  assert.equal(conversationMetadata.runtime.engine, "codex");
  assert.deepEqual(conversationMetadata.runtime.binding, { threadId: f.product.conversationId, workdir: f.scopeWorkdir, configRoot: f.configRoot,
    executionId: "", processInstanceId: "", toolSchemaIdentity: emptyCodexPolicy });
  assert.equal(conversationMetadata.runtime.binding.accountIdentity, undefined, "Original schema1 had no old native account digest to fabricate");
  assert.equal(conversationMetadata.runtime.request, undefined);
  assert.equal(conversationMetadata.runtime.configuration.integrationId, undefined);
  assert.equal(conversationMetadata.runtime.configuration.systemPrompt, instructions);
  await openImportedCodex(next, f);
  assert.deepEqual(await readFile(f.nativePath), native);
  assert.deepEqual(await readFile(f.goalPath), goals);
  assert.equal(await readFile(path.join(f.backupRoot, "before", path.relative(f.systemRoot, f.filePath)), "utf8"), before);
  await f.run(true);
  assert.equal(await readFile(f.filePath, "utf8"), written);
});

const codexScope = /does not prove this exact private native scope and provider/;
const codexAdmitted = /exact final admitted product request with no newer native work/;
const codexContinuityRefusals = [
  ["foreign native scope", f => { f.rows[0].payload.cwd = f.root; return f.writeNative(); }, codexScope],
  ["foreign native provider", f => { f.rows[0].payload.model_provider = "deepseek"; return f.writeNative(); }, codexScope],
  ["foreign native thread", f => { f.rows[0].payload.id = "ffffffff-0123-4567-89ab-0123456789ab"; return f.writeNative(); }, codexScope],
  ["forked native history", f => { f.rows[0].payload.forked_from_id = "other"; return f.writeNative(); }, codexScope],
  ["different native tool policy", f => { f.rows[0].payload.dynamic_tools = [{ name: "unowned" }]; return f.writeNative(); }, codexScope],
  ["uncompleted native request", f => { f.rows.pop(); return f.writeNative(); }, codexAdmitted],
  ["wrong completed native turn", f => { f.rows.at(-1).payload.turn_id = "ffffffff-0123-4567-89ab-0123456789ab"; return f.writeNative(); }, /completion does not match its active native turn/],
  ["different native final", f => { f.rows.at(-1).payload.last_agent_message = JSON.stringify({ kind: "reply", text: "Different", toolName: "", arguments: "" }); return f.writeNative(); }, /answer differs from its written product reply/],
  ["newer native work", f => { f.rows.push({ type: "event_msg", payload: { type: "task_started", turn_id: "ffffffff-0123-4567-89ab-0123456789ab" } }); return f.writeNative(); }, codexAdmitted],
  ["native Undo", f => { f.rows.push({ type: "event_msg", payload: { type: "thread_rolled_back" } }); return f.writeNative(); }, /unsupported rewound history/],
  ["partial native tail", async f => writeFile(f.nativePath, await readFile(f.nativePath, "utf8") + '{"type":'), /incomplete final record/],
  ["live native goal journal", f => writeFile(`${f.goalPath}-wal`, "owned-live-native-wal"), /journal sidecar/],
  ["missing native goal store", f => rm(f.goalPath), /ENOENT.*goals_1\.sqlite/],
  ["ambiguous native rollout", async f => { await mkdir(path.join(f.configRoot, "archived_sessions")); await writeFile(path.join(f.configRoot, "archived_sessions", path.basename(f.nativePath)), await readFile(f.nativePath)); }, /rollout is missing, ambiguous or compressed/],
  ["different native model", f => { f.rows[2].payload.model = "other"; return f.writeNative(); }, /turn context differs/],
  ["missing final turn context", f => { f.rows.splice(2, 1); return f.writeNative(); }, codexAdmitted],
  ["known final native error", f => { f.rows.at(-1).payload.error = { message: "Fixture native failure" }; return f.writeNative(); }, codexAdmitted],
  ["newer authored item in the native batch", f => { const input = JSON.parse(f.rows[3].payload.content[0].text); input.userMessages.push({ messageId: "newer", text: "Unwritten newer instruction" }); f.rows[3].payload.content[0].text = JSON.stringify(input); return f.writeNative(); }, codexAdmitted],
  ["inherited native history", f => { f.rows[0].payload.history_base = { thread_id: "other" }; return f.writeNative(); }, codexScope],
  ["subagent inherited boundary", f => { f.rows[0].payload.subagent_history_start_ordinal = 0; return f.writeNative(); }, codexScope],
  ["subagent source", f => { f.rows[0].payload.source = { subagent: "other" }; return f.writeNative(); }, codexScope],
  ["autonomous input on an authored product reply", f => { const input = JSON.parse(f.rows[3].payload.content[0].text); input.autonomous = true; f.rows[3].payload.content[0].text = JSON.stringify(input); return f.writeNative(); }, codexAdmitted],
  ["malformed final application input", f => { const input = JSON.parse(f.rows[3].payload.content[0].text); input.userMessages = "unverified"; f.rows[3].payload.content[0].text = JSON.stringify(input); return f.writeNative(); }, codexAdmitted],
  ["malformed native tool policy", f => { f.rows[0].payload.dynamic_tools = "unknown"; return f.writeNative(); }, codexScope],
  ["unknown native history mode", f => { f.rows[0].payload.history_mode = "unknown"; return f.writeNative(); }, codexScope],
  ["different authored native input", f => { f.rows[3].payload.content[0].text = JSON.stringify({ userMessages: [{ messageId: "foreign", text: "Different" }] }); return f.writeNative(); }, codexAdmitted]
];
for (const status of ["active", "blocked", "usage_limited", "budget_limited"]) {
  codexContinuityRefusals.push([`unsettled native goal ${status}`, f => {
    const database = new f.DatabaseSync(f.goalPath);
    database.prepare("INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?,?,?)").run(f.product.conversationId, "abcdefab-0123-4567-89ab-0123456789ab", "Retained native goal", status, null, 0, 0, 1, 1);
    database.close();
  }, /goal is not paused or complete/]);
}
for (const [name, alter, refusal] of codexContinuityRefusals) test(`native continuity refuses original Codex ${name} before backup/publication`, async t => {
  const f = await codexContinuityFixture(t);
  await alter(f);
  const before = await readFile(f.filePath, "utf8"), native = await readFile(f.nativePath);
  await assert.rejects(f.run(false), refusal);
  await assert.rejects(f.run(true), refusal);
  assert.equal(await readFile(f.filePath, "utf8"), before);
  assert.deepEqual(await readFile(f.nativePath), native);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
});


test("native continuity preserves original external Codex provider history HOME separately from the shared app binding HOME", async t => {
  const f = await codexContinuityFixture(t, { providerId: "deepseek" });
  const before = await readFile(f.filePath, "utf8"), native = await readFile(f.nativePath);
  assert.notEqual(f.nativeRoot, f.configRoot);
  await f.run(true);
  const next = JSON.parse(await readFile(f.filePath, "utf8"));
  const { conversationMetadata, ...retained } = next;
  assert.deepEqual(retained, JSON.parse(before));
  assert.equal(conversationMetadata.runtime.binding.threadId, f.product.conversationId);
  assert.equal(conversationMetadata.runtime.binding.configRoot, f.configRoot, "Retain the current original host's app binding fence");
  assert.equal(conversationMetadata.runtime.configuration.integrationId, "deepseek");
  assert.equal(conversationMetadata.runtime.binding.accountIdentity, undefined);
  assert.deepEqual(await readFile(f.nativePath), native, "Provider-native history remains in its exact original HOME");
});

for (const status of ["paused", "complete"]) test(`native continuity preserves an original Codex ${status} native goal without changing it`, async t => {
  const f = await codexContinuityFixture(t);
  const database = new f.DatabaseSync(f.goalPath);
  database.prepare("INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?,?,?)").run(f.product.conversationId,
    "abcdefab-0123-4567-89ab-0123456789ab", "Retained native goal", status, null, 4, 5, 1, 2);
  database.close();
  const goals = await readFile(f.goalPath);
  await f.run(true);
  assert.equal(JSON.parse(await readFile(f.filePath, "utf8")).conversationMetadata.runtime.binding.threadId, f.product.conversationId);
  assert.deepEqual(await readFile(f.goalPath), goals);
});


test("native continuity retains original Codex authored identity across completed tool continuations and existing compacted history", async t => {
  const f = await codexContinuityFixture(t);
  const olderRun = "abcdefab-0123-4567-89ab-0123456789ab";
  // The original run loop empties pending userMessages after its first response.
  // Compaction keeps the original rollout; no replacement-history reconstruction.
  f.rows[1].payload.turn_id = olderRun;
  f.rows[2].payload.turn_id = olderRun;
  f.rows[4].payload.content[0].text = JSON.stringify({ kind: "tool", toolName: "existing-read-only-tool", arguments: "{}", text: "" });
  f.rows[5].payload = { type: "task_complete", turn_id: olderRun, last_agent_message: f.rows[4].payload.content[0].text };
  f.rows.push({ type: "event_msg", payload: { type: "task_started", turn_id: f.product.runId } },
    { type: "compacted", payload: { replacement_history: [] } },
    { type: "turn_context", payload: { turn_id: f.product.runId, cwd: f.scopeWorkdir, model: f.product.assistantSelection.modelId } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: JSON.stringify({ autonomous: false, readOnly: false, userMessages: [], feedback: "The read succeeded." }) }] } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: f.product.runId, last_agent_message: JSON.stringify({ kind: "reply", text: f.product.conversationLog.at(-1).messages.find(message => message.role === "assistant").text, toolName: "", arguments: "" }) } });
  await f.writeNative();
  const native = await readFile(f.nativePath);
  await f.run(true);
  assert.equal(JSON.parse(await readFile(f.filePath, "utf8")).conversationMetadata.runtime.binding.threadId, f.product.conversationId);
  assert.deepEqual(await readFile(f.nativePath), native);
});

for (const engine of ["codex", "claude", "opencode"]) test(`native continuity retains the original ${engine} autonomous watched-update turn without treating its currentTurnId as a user reply`, async t => {
  const f = await (engine === "codex" ? codexContinuityFixture(t) : engine === "claude" ? nativeContinuityFixture(t) : openCodeContinuityFixture(t));
  const saved = JSON.parse(await readFile(f.filePath, "utf8"));
  const answer = saved.conversationLog.at(-1).messages.find(message => message.role === "assistant").text;
  saved.conversationLog.push({ turnId: "000999", messages: [
    { role: "system", text: "An update from your watched conversations." }, { role: "assistant", text: answer }
  ] });
  assert.notEqual(saved.conversationLog.at(-1).turnId, saved.retiredConversation.currentTurnId);
  const input = JSON.stringify({ autonomous: true, readOnly: true, observations: [{ id: "original-watched-update" }], userMessages: [] });
  if (engine === "codex") {
    f.rows[3].payload.content[0].text = input;
    await f.writeNative();
  } else if (engine === "claude") {
    const frames = (await readFile(f.nativePath, "utf8")).trim().split("\n").map(JSON.parse);
    frames.find(frame => frame.type === "user" && frame.uuid === f.receipt.lastMessageId).message.content = input;
    await writeFile(f.nativePath, frames.map(JSON.stringify).join("\n") + "\n");
  } else {
    const { DatabaseSync } = await import("node:sqlite");
    const database = new DatabaseSync(f.databasePath);
    database.prepare("UPDATE part SET data = ? WHERE id = ?").run(JSON.stringify({ type: "text", text: openCodeDetachedPrompt({ prompt: input, outputSchema: originalOpenCodeSchema }) }), "prt_original_input");
    database.close();
  }
  await writeFile(f.filePath, JSON.stringify(saved));
  const before = await readFile(f.filePath, "utf8");
  await f.run(true);
  const next = JSON.parse(await readFile(f.filePath, "utf8"));
  const { conversationMetadata, ...retained } = next;
  assert.deepEqual(retained, JSON.parse(before));
  assert.equal(conversationMetadata.runtime.engine, engine);
  assert.equal(conversationMetadata.runtime.request, undefined);
});


for (const carrier of ["StructuredOutput", "successful structured result"]) test(`native Claude continuity qualifies ${carrier} only with its original completed scoped receipt and exact canonical reply`, async t => {
  const f = await nativeContinuityFixture(t);
  const frames = (await readFile(f.nativePath, "utf8")).trim().split("\n").map(JSON.parse);
  const frame = frames.find(frame => frame.uuid === `${f.receipt.lastMessageId}-answer`);
  const envelope = JSON.parse(frame.message.content[0].text);
  if (carrier === "StructuredOutput") frame.message.content = [{ type: "tool_use", id: "original_structured_output", name: "StructuredOutput", input: envelope }];
  else {
    frames.splice(frames.indexOf(frame), 1);
    frames.push({ type: "result", subtype: "success", is_error: false, uuid: "original_successful_result", structured_output: envelope });
  }
  await writeFile(f.nativePath, frames.map(JSON.stringify).join("\n") + "\n");
  const before = await readFile(f.filePath, "utf8"), native = await readFile(f.nativePath);
  await f.run(true);
  const { conversationMetadata, ...retained } = JSON.parse(await readFile(f.filePath, "utf8"));
  assert.deepEqual(retained, JSON.parse(before));
  assert.equal(conversationMetadata.runtime.binding.conversationId, f.product.conversationId);
  assert.deepEqual(await readFile(f.nativePath), native);
});

for (const [conflict, refusal] of [
  ["competing StructuredOutput", /native Claude answer differs from its written product reply/],
  ["recorded terminal failure", /newer\/unconfirmed request, active goal or no final answer/]
]) test(`native Claude continuity refuses ${conflict} despite an old completed receipt`, async t => {
  const f = await nativeContinuityFixture(t);
  const frames = (await readFile(f.nativePath, "utf8")).trim().split("\n").map(JSON.parse);
  if (conflict === "competing StructuredOutput") frames.push({ type: "assistant", uuid: "competing_candidate", message: { content: [
    { type: "tool_use", id: "competing_tool_output", name: "StructuredOutput", input: { kind: "reply", text: "A competing reply", toolName: "", arguments: "" } }
  ] } });
  else frames.push({ type: "result", uuid: "recorded_failure", subtype: "error_during_execution", is_error: true, errors: ["Native failed"] });
  await writeFile(f.nativePath, frames.map(JSON.stringify).join("\n") + "\n");
  const product = await readFile(f.filePath, "utf8"), native = await readFile(f.nativePath);
  await assert.rejects(f.run(false), refusal);
  await assert.rejects(f.run(true), refusal);
  assert.equal(await readFile(f.filePath, "utf8"), product);
  assert.deepEqual(await readFile(f.nativePath), native);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
});


// Exercise the real SDK's saved configuration/open path without admitting work.
async function openImportedCodex(saved, f) {
  const storage = createMemoryConversationStorage();
  await storage.write(saved.runtimeId, transaction => transaction.writeMetadata(structuredClone(saved.conversationMetadata)));
  const runtime = createConversationRuntime({ storage, authorize: () => true,
    host: { workdir: f.scopeWorkdir, env: f.env,
      execution: { start() { throw new Error("Opening configuration must not start native work"); },
        run() { throw new Error("Opening configuration must not start native work"); },
        stop() { throw new Error("Opening configuration must not stop native work"); } } } });
  try { await runtime.open({ id: saved.runtimeId }); }
  finally { await runtime.close(); }
}

test("native instructions repair preserves the already imported failed request and exact binding with SDK-openable configuration", async t => {
  const f = await codexContinuityFixture(t);
  await f.run(true);
  const saved = JSON.parse(await readFile(f.filePath, "utf8"));
  saved.conversationMetadata.runtime.configuration.systemPrompt = "";
  saved.status = "failed";
  saved.error = "Conversation configuration requires systemPrompt and optional integrationId, model and effort.";
  saved.conversationLog.push({ turnId: "000003", messages: [{ role: "user", messageId: "failed-recall", text: "Retained failed recall" }] });
  await writeFile(f.filePath, JSON.stringify(saved));
  const before = await readFile(f.filePath, "utf8"), native = await readFile(f.nativePath), goals = await readFile(f.goalPath);
  await assert.rejects(openImportedCodex(saved, f), /configuration requires systemPrompt/);
  const backupRoot = path.join(f.systemRoot, "upgrades/backups", nativeInstructionsUpgrade.id);
  const run = apply => nativeInstructionsUpgrade.run({ systemRoot: f.systemRoot, backupRoot, apply,
    upgradeColleagueNativeInstructions, report() {} });
  await run(false);
  assert.equal(await readFile(f.filePath, "utf8"), before);
  await assert.rejects(stat(backupRoot), { code: "ENOENT" });
  await run(true);
  const after = await readFile(f.filePath, "utf8"), next = JSON.parse(after);
  assert.deepEqual(next, { ...saved, conversationMetadata: { ...saved.conversationMetadata,
    runtime: { ...saved.conversationMetadata.runtime, configuration: { ...saved.conversationMetadata.runtime.configuration, systemPrompt: instructions } } } });
  await openImportedCodex(next, f);
  assert.deepEqual(await readFile(f.nativePath), native);
  assert.deepEqual(await readFile(f.goalPath), goals);
  const relative = path.relative(f.systemRoot, f.filePath);
  assert.equal(await readFile(path.join(backupRoot, "before", relative), "utf8"), before);
  assert.equal(await readFile(path.join(backupRoot, "after", relative), "utf8"), after);
  assert.equal((await stat(path.join(backupRoot, "before", relative))).mode & 0o777, 0o600);
  await run(false);
  await run(true);
  assert.equal(await readFile(f.filePath, "utf8"), after);
  assert.equal(await readFile(path.join(backupRoot, "before", relative), "utf8"), before);
});

test("native instructions repair skips existing nonempty configuration and has no owner fallback", async t => {
  const f = await codexContinuityFixture(t);
  await f.run(true);
  const before = await readFile(f.filePath, "utf8");
  const backupRoot = path.join(f.systemRoot, "upgrades/backups", nativeInstructionsUpgrade.id);
  await upgradeColleagueNativeInstructions({ systemRoot: f.systemRoot, backupRoot, apply: true, report() {} });
  assert.equal(await readFile(f.filePath, "utf8"), before);
  await assert.rejects(stat(backupRoot), { code: "ENOENT" });
  await assert.rejects(nativeInstructionsUpgrade.run({}), /native-instructions owner is required/);
});

for (const [name, change] of [
  ["foreign native binding", saved => { saved.conversationMetadata.runtime.binding.threadId = "foreign"; }],
  ["changed model", saved => { saved.assistantSelection.modelId = "other"; }],
  ["unknown configuration", saved => { saved.conversationMetadata.runtime.configuration.extra = true; }],
  ["active work", saved => { saved.status = "working"; }],
  ["pending native request", saved => { saved.conversationMetadata.runtime.request = {}; }],
  ["uncertain effect", saved => { saved.operation = { status: "unknown" }; }]
]) test(`native instructions repair refuses ${name} before any backup or mutation`, async t => {
  const f = await codexContinuityFixture(t);
  await f.run(true);
  const saved = JSON.parse(await readFile(f.filePath, "utf8"));
  saved.conversationMetadata.runtime.configuration.systemPrompt = "";
  change(saved);
  await writeFile(f.filePath, JSON.stringify(saved));
  const before = await readFile(f.filePath, "utf8"), native = await readFile(f.nativePath);
  const backupRoot = path.join(f.systemRoot, "upgrades/backups", nativeInstructionsUpgrade.id);
  for (const apply of [false, true]) {
    await assert.rejects(upgradeColleagueNativeInstructions({ systemRoot: f.systemRoot, backupRoot, apply, report() {} }), /known unchanged imported|active, pending or unconfirmed/);
  }
  assert.equal(await readFile(f.filePath, "utf8"), before);
  assert.deepEqual(await readFile(f.nativePath), native);
  await assert.rejects(stat(backupRoot), { code: "ENOENT" });
});

test("native instructions repair retries verified prepared bytes and rejects intervening product changes", async t => {
  const f = await codexContinuityFixture(t);
  await f.run(true);
  const saved = JSON.parse(await readFile(f.filePath, "utf8"));
  saved.conversationMetadata.runtime.configuration.systemPrompt = "";
  await writeFile(f.filePath, JSON.stringify(saved));
  const before = await readFile(f.filePath, "utf8");
  const backupRoot = path.join(f.systemRoot, "upgrades/backups", nativeInstructionsUpgrade.id);
  let interrupt = true;
  const run = apply => upgradeColleagueNativeInstructions({ systemRoot: f.systemRoot, backupRoot, apply,
    report(_level, message) { if (interrupt && message.startsWith("Published state:")) throw new Error("publication interrupted"); } });
  await assert.rejects(run(true), /publication interrupted/);
  interrupt = false;
  const after = await readFile(f.filePath, "utf8");
  await run(false);
  await run(true);
  assert.equal(await readFile(f.filePath, "utf8"), after);
  assert.equal(await readFile(path.join(backupRoot, "before", path.relative(f.systemRoot, f.filePath)), "utf8"), before);
  const changed = JSON.stringify({ ...JSON.parse(after), error: "A writer changed the record" });
  await writeFile(f.filePath, changed);
  await assert.rejects(run(true), /differs from both upgrade copies/);
  assert.equal(await readFile(f.filePath, "utf8"), changed);
});

test("native continuity retries its original prepared empty configuration before the separate instructions repair", async t => {
  const f = await codexContinuityFixture(t);
  const before = await readFile(f.filePath, "utf8");
  await f.run(true);
  const saved = JSON.parse(await readFile(f.filePath, "utf8"));
  saved.conversationMetadata.runtime.configuration.systemPrompt = "";
  // Retain an original-format before/after publication through the same owner.
  await rm(f.backupRoot, { recursive: true });
  await writeFile(f.filePath, before);
  await publishStateUpgradeFiles({ systemRoot: f.systemRoot, backupRoot: f.backupRoot, apply: true, report() {},
    prepareUpdates: async () => [{ filePath: f.filePath, original: before, contents: JSON.stringify(saved) }] });
  const written = await readFile(f.filePath, "utf8");
  await f.run(false);
  await f.run(true);
  assert.equal(await readFile(f.filePath, "utf8"), written);
  assert.equal(await readFile(path.join(f.backupRoot, "before", path.relative(f.systemRoot, f.filePath)), "utf8"), before);
  const backupRoot = path.join(f.systemRoot, "upgrades/backups", nativeInstructionsUpgrade.id);
  await upgradeColleagueNativeInstructions({ systemRoot: f.systemRoot, backupRoot, apply: true, report() {} });
  assert.equal(JSON.parse(await readFile(f.filePath, "utf8")).conversationMetadata.runtime.configuration.systemPrompt, instructions);
});


async function retiredOperationFixture(t) {
  const f = await fixture(t);
  f.backupRoot = path.join(f.systemRoot, "upgrades", "backups", "retired-operation");
  const saved = {
    schemaVersion: 3, scopeId: "colleague_retained", runtimeId: "owner", status: "ready", error: "",
    assistantSelection: { engineId: "codex", modelProviderId: "openai", modelId: "selected" },
    previousConversations: [], conversationMetadata: {}, watches: [{ watchId: "retained" }],
    conversationLog: [{ turnId: "000001", messages: [{ role: "user", text: "Ordinary question", messageId: "accepted" },
      { role: "assistant", text: "Retained answer", messageId: "written" }] }]
  };
  saved.retiredConversation = { conversationId: "original-native", runId: "original-run", currentTurnId: "000001",
    assistantSelection: structuredClone(saved.assistantSelection), operation: { id: "306b972e-5b6c-483c-8b5e-616c2d23d1c3", status: "completed",
      toolName: "assistant_action_execute", arguments: '{"actionId":"vibe64.colleague.conversation-summary.read","version":1,"input":{"projectSlug":"canary","sessionId":"original-session"}}', result: { ok: true, result: { actionId: "vibe64.colleague.conversation-summary.read", version: 1, result: { ok: true, messages: [] } } }, at: "2026-10-01T00:00:00Z" } };
  const filePath = await f.write("owner", saved);
  const run = (apply, backupRoot = f.backupRoot) => repairColleagueRetiredOperation({ systemRoot: f.systemRoot,
    backupRoot, apply, report: (level, message) => f.reports.push({ level, message }) });
  return { ...f, saved, filePath, run };
}

test("completed retired marker repair is read-only before apply and preserves every other byte of state semantically", async t => {
  const f = await retiredOperationFixture(t);
  const before = await readFile(f.filePath, "utf8");
  const native = path.join(path.dirname(f.filePath), "original-native.jsonl");
  await writeFile(native, "immutable native completion and account receipts");
  await f.run(false);
  assert.equal(await readFile(f.filePath, "utf8"), before);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
  await f.run(true);
  const afterBytes = await readFile(f.filePath, "utf8"), after = JSON.parse(afterBytes);
  const { operation, ...retired } = f.saved.retiredConversation;
  assert.deepEqual(after, { ...f.saved, retiredConversation: { ...retired, completedOperationReceipt: operation } });
  assert.equal(await readFile(native, "utf8"), "immutable native completion and account receipts");
  const relative = path.relative(f.systemRoot, f.filePath);
  assert.equal(await readFile(path.join(f.backupRoot, "before", relative), "utf8"), before);
  assert.equal(await readFile(path.join(f.backupRoot, "after", relative), "utf8"), afterBytes);
  assert.equal((await stat(f.filePath)).mode & 0o777, 0o600);
  await f.run(false); await f.run(true);
  assert.equal(await readFile(f.filePath, "utf8"), afterBytes);
  // The later ordinary ledger uses a separate backup root after native continuity.
  await f.run(true, path.join(f.systemRoot, "upgrades", "backups", "later-normal"));
  await assert.rejects(stat(path.join(f.systemRoot, "upgrades", "backups", "later-normal")), { code: "ENOENT" });
  assert.ok(f.reports.some(({ level }) => level === "warning"));
});

for (const [name, alter] of [
  ["unfinished", saved => { saved.retiredConversation.operation.status = "executing"; }],
  ["unknown", saved => { saved.retiredConversation.operation.status = "unknown"; }],
  ["conflicting receipt", saved => { saved.retiredConversation.completedOperationReceipt = {}; }],
  ["changed selection", saved => { saved.assistantSelection.modelId = "different"; }],
  ["active application", saved => { saved.status = "working"; }],
  ["current operation", saved => { saved.operation = { status: "completed" }; }],
  ["missing result", saved => { delete saved.retiredConversation.operation.result; }],
  ["failed result", saved => { saved.retiredConversation.operation.result.ok = false; }],
  ["different result action", saved => { saved.retiredConversation.operation.result.result.actionId = "vibe64.projects.list"; }],
  ["different result version", saved => { saved.retiredConversation.operation.result.result.version = 2; }],
  ["failed nested result", saved => { saved.retiredConversation.operation.result.result.result.ok = false; }],
  ["invalid arguments", saved => { saved.retiredConversation.operation.arguments = "private text"; }],
  ["object arguments", saved => { saved.retiredConversation.operation.arguments = {}; }],
  ["array arguments", saved => { saved.retiredConversation.operation.arguments = "[]"; }],
  ["invalid ID", saved => { saved.retiredConversation.operation.id = ""; }],
  ["invalid tool", saved => { saved.retiredConversation.operation.toolName = ""; }],
  ["pending delivery", saved => { saved.conversationMetadata.request = {}; }],
  ["unconfirmed tool", saved => { saved.conversationLog[0].metadata = { applicationTools: [{ status: "unknown" }] }; }],
  ["reserved assignment", saved => { saved.assignments = [{ turns: [{ status: "reserved" }] }]; }],
  ["earlier outer schema", saved => { saved.schemaVersion = 2; }]
]) test(`completed retired marker repair refuses ${name} without publication`, async t => {
  const f = await retiredOperationFixture(t); alter(f.saved);
  await writeFile(f.filePath, JSON.stringify(f.saved));
  const before = await readFile(f.filePath, "utf8");
  await assert.rejects(f.run(false), /unchanged completed legacy receipt/);
  await assert.rejects(f.run(true), /unchanged completed legacy receipt/);
  assert.equal(await readFile(f.filePath, "utf8"), before);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
});

test("completed retired marker repair leaves other engines, current runtime and fresh history unchanged", async t => {
  for (const alter of [saved => { saved.retiredConversation.assistantSelection.engineId = "claude"; },
    saved => { saved.conversationMetadata.runtime = { version: 3 }; },
    saved => { saved.freshOperation = { operationId: "existing-fresh" }; },
    saved => { delete saved.retiredConversation.operation; }]) {
    const f = await retiredOperationFixture(t); alter(f.saved); await writeFile(f.filePath, JSON.stringify(f.saved));
    const before = await readFile(f.filePath, "utf8"); await f.run(true);
    assert.equal(await readFile(f.filePath, "utf8"), before);
    await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
  }
});

test("completed retired marker repair resumes exact BEFORE and rejects modified destination or backup", async t => {
  const f = await retiredOperationFixture(t);
  const before = await readFile(f.filePath, "utf8"); await f.run(true);
  const after = await readFile(f.filePath, "utf8");
  await writeFile(f.filePath, before); await f.run(true);
  assert.equal(await readFile(f.filePath, "utf8"), after);
  await writeFile(f.filePath, after + " ");
  await assert.rejects(f.run(true), /differs from both upgrade copies/);
  await writeFile(f.filePath, after);
  const relative = path.relative(f.systemRoot, f.filePath);
  await writeFile(path.join(f.backupRoot, "before", relative), before + " ");
  await assert.rejects(f.run(true), /before copy is missing or changed/);
});

test("completed retired marker repair rejects a new eligible owner after manifest preparation", async t => {
  const f = await retiredOperationFixture(t); await f.run(true);
  const next = { ...f.saved, runtimeId: "another", scopeId: "colleague_another" };
  await f.write("another", next);
  await assert.rejects(f.run(true), /new eligible Colleague owner/);
});


test("completed marker repair leaves the unchanged native continuity proof mandatory", async t => {
  const f = await retiredOperationFixture(t);
  const runContinuity = () => upgradeColleagueNativeContinuity({ systemRoot: f.systemRoot,
    backupRoot: path.join(f.systemRoot, "upgrades", "backups", "native-continuity"), env: process.env, apply: false, report() {} });
  await assert.rejects(runContinuity(), /unfinished\/unsupported state/);
  await f.run(true);
  // The toy fixture has no real native UUID/history: removing the completed
  // application marker must not turn it into a qualified native binding.
  await assert.rejects(runContinuity(), /unfinished\/unsupported state/);
});


async function historicalInteractiveFixture(t) {
  const f = await codexContinuityFixture(t);
  const inputRow = f.rows.find(row => row.type === "response_item" && row.payload.role === "user");
  const original = JSON.parse(inputRow.payload.content[0].text);
  const input = { focus: { projectSlug: "original" }, userMessages: original.userMessages,
    observations: [], readOnly: false, recentConversation: [], previousOperation: null, feedback: "", tools: [] };
  inputRow.payload.content[0].text = JSON.stringify(input);
  await f.writeNative();
  const backupRoot = path.join(f.systemRoot, "upgrades/backups/historical-interactive/before-continuity-bootstrap");
  return { ...f, input, inputRow, backupRoot, writeInput: async () => { inputRow.payload.content[0].text = JSON.stringify(input); await f.writeNative(); },
    runHistorical: apply => upgradeColleagueHistoricalInteractiveContinuity({ systemRoot: f.systemRoot, backupRoot, apply, env: f.env, report() {} }) };
}

test("separate original interactive correction preserves native identity and history while strict published owner still refuses missing autonomous", async t => {
  const f = await historicalInteractiveFixture(t);
  const before = await readFile(f.filePath, "utf8"), native = await readFile(f.nativePath), goals = await readFile(f.goalPath);
  await assert.rejects(f.run(false), /exact final admitted product request/);
  await f.runHistorical(false);
  assert.equal(await readFile(f.filePath, "utf8"), before);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
  await f.runHistorical(true);
  const after = await readFile(f.filePath, "utf8"), next = JSON.parse(after);
  const { conversationMetadata, ...retained } = next;
  assert.deepEqual(retained, JSON.parse(before));
  assert.equal(conversationMetadata.runtime.binding.threadId, f.product.conversationId);
  assert.equal(conversationMetadata.runtime.binding.executionId, "");
  assert.deepEqual(await readFile(f.nativePath), native);
  assert.deepEqual(await readFile(f.goalPath), goals);
  await f.runHistorical(false); await f.runHistorical(true);
  assert.equal(await readFile(f.filePath, "utf8"), after);
  await f.run(false); // Current common owner is never reimported by the old script.
});

const notOriginalInteractive = /not the known pre-autonomous interactive protocol/;
for (const [name, alter, refusal] of [
  ["observed update", f => { f.input.observations.push({ id: "watched" }); }, notOriginalInteractive],
  ["read-only update", f => { f.input.readOnly = true; }, notOriginalInteractive],
  ["unknown protocol field", f => { f.input.foreign = true; }, notOriginalInteractive],
  ["different authored words", f => { f.input.userMessages[0].text = "foreign"; }, codexAdmitted],
  ["missing tools", f => { delete f.input.tools; }, notOriginalInteractive],
  ["unfinished native turn", f => { f.rows.pop(); }, codexAdmitted],
  ["different native final", f => { f.rows.at(-1).payload.last_agent_message = JSON.stringify({ kind: "reply", text: "foreign", toolName: "", arguments: "" }); }, /answer differs from its written product reply/]
]) test(`original interactive correction refuses ${name} and leaves native/product bytes intact`, async t => {
  const f = await historicalInteractiveFixture(t); alter(f); await f.writeInput();
  const before = await readFile(f.filePath), native = await readFile(f.nativePath);
  await assert.rejects(f.runHistorical(false), refusal); await assert.rejects(f.runHistorical(true), refusal);
  assert.deepEqual(await readFile(f.filePath), before); assert.deepEqual(await readFile(f.nativePath), native);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
});


test("historical continuity leaves current interactive/autonomous protocol untouched and with its strict original owner", async t => {
  for (const autonomous of [false, true]) {
    const f = await historicalInteractiveFixture(t); f.input.autonomous = autonomous; await f.writeInput();
    const before = await readFile(f.filePath), native = await readFile(f.nativePath);
    await f.runHistorical(false); await f.runHistorical(true);
    assert.deepEqual(await readFile(f.filePath), before); assert.deepEqual(await readFile(f.nativePath), native);
    await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
    if (!autonomous) { await f.run(false); await f.run(true); assert.equal(JSON.parse(await readFile(f.filePath)).conversationMetadata.runtime.binding.threadId, f.product.conversationId); }
    else { await assert.rejects(f.run(false), /exact final admitted product request/); }
  }
});
