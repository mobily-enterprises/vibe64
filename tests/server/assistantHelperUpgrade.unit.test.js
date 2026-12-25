import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { __testables as assistantHelperUpgradeTestables, upgradeAssistantHelpers } from "../../packages/vibe64-accounts/src/server/assistantHelperUpgrade.js";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { upgradeSessionConversations } from "@local/vibe64-runtime/server/conversationStorageUpgrade";
import { upgradeChatTranscripts } from "./vibe64TestHelpers.js";

import { __testables as codexHelperThreadLedgerTestables, createCodexHelperThreadLedger }
  from "../../packages/vibe64-terminals/src/server/codexHelperThreadLedger.js";

const { upgradeAssistantHelperSession, upgradeAssistantHelperTurn } = assistantHelperUpgradeTestables;
const { codexHelperThreadRecordId, defineCodexHelperThreadRecord } = codexHelperThreadLedgerTestables;

const selection = { schema: "vibe64.assistant-selection.v1", engineId: "codex", agentId: "codex",
  modelProviderId: "deepseek", modelId: "deepseek-flash", variantId: "max",
  catalogRevision: `sha256:${"a".repeat(64)}`, selectionSource: "explicit" };
const configuration = { schemaVersion: 3, revision: 17, orchestrators: { codex: {
  senior: selection, junior: { ...selection, variantId: "high" }, intern: selection,
  router: { ...selection, variantId: "low" }, sharedBackup: selection
} } };
const profile = { profileId: "economy", workloadId: "prompt_hint", model: selection.modelId, thinking: "low",
  providerId: "codex", revision: "recorded-profile", limits: { maxInputCharacters: 24000, maxOutputCharacters: 2500, timeoutMs: 120000 },
  policy: { environmentAccess: false, networkAccess: false, repositoryWrite: false, tools: "none" },
  request: { allowProviderModelFallback: false, reasoning: true, summary: false } };
const metadata = {
  assistant_routing: JSON.stringify({ mode: "intern", workflowEngineId: "codex", review: true, override: selection }),
  assistant_routing_request: JSON.stringify({ schemaVersion: 3, mode: "auto", status: "failed", messageId: "one",
    submittedBy: { username: "member", role: "member" }, input: { message: "intern and economy are my words" },
    configuration, helper: { executionId: "cleanup-one", executionProfile: profile }, assignments: { router: selection } })
};

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-helper-upgrade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const backupRoot = path.join(systemRoot, "upgrades/backups/20260927-assistant-helper");
  const file = path.join(systemRoot, "ai-connections/routing.json");
  const projectRoot = path.join(systemRoot, "projects/example");
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: projectRoot });
  return { root, systemRoot, backupRoot, file, projectRoot, store,
    async config(value = configuration) { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, JSON.stringify(value)); },
    run: (apply = false, report = () => {}) => upgradeAssistantHelpers({ systemRoot, backupRoot, apply, report })
  };
}
async function populate(f, id) {
  await f.store.createSession({ sessionId: id, runtimeKind: "genesis" });
  for (const [key, value] of Object.entries(metadata)) await f.store.writeMetadataValue(id, key, value);
  await f.store.writeSessionConversation(id, "temporary", { routingMetadata: metadata, providerConversationId: "native-temp" });
  const turnRoot = path.join(f.store.paths(id).conversationLogRoot, "000001");
  await mkdir(turnRoot, { recursive: true });
  await writeFile(path.join(turnRoot, "user.20260927T090000000Z.one.md"), "intern and economy are my words\n");
  await writeFile(path.join(f.store.paths(id).conversationLogRoot, "000001/metadata.json"), JSON.stringify({ messageId: "one",
    assistantRouting: { requestedMode: "intern", resolvedMode: "intern", destination: selection } }));
  await f.store.writeJsonArtifact(id, "assistant/prompt-hint-tasks/one.json", { executionProfile: profile, executionId: "retained" });
  await f.store.writeBackgroundTaskEvent(id, "save-work", { patch: { status: "ready", commitTitleExecutionProfile: profile } });
}

test("Helper upgrade preserves user choices and authored content while removing the direct-chat role", async t => {
  const f = await fixture(t); await f.config(); await populate(f, "active");
  const source = await readFile(f.file, "utf8");
  await f.run();
  assert.equal(await readFile(f.file, "utf8"), source);
  assert.equal(await f.store.readMetadataValue("active", "assistant_routing"), metadata.assistant_routing);
  await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
  await f.run(true);
  const saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(saved.schemaVersion, 4);
  assert.equal(saved.revision, 17);
  assert.deepEqual(saved.orchestrators.codex.helper, selection);
  assert.equal(Object.hasOwn(saved.orchestrators.codex, "intern"), false);
  assert.deepEqual(saved.orchestrators.codex.router, configuration.orchestrators.codex.router);
  assert.deepEqual(JSON.parse(await f.store.readMetadataValue("active", "assistant_routing")), { mode: "junior", workflowEngineId: "codex", review: false });
  const request = JSON.parse(await f.store.readMetadataValue("active", "assistant_routing_request"));
  assert.equal(request.helper.executionProfile.profileId, "helper");
  assert.equal(request.helper.executionId, "cleanup-one");
  assert.deepEqual((await f.store.readBackgroundTask("active", "save-work")).commitTitleExecutionProfile,
    { ...profile, profileId: "helper" });
  assert.equal(request.input.message, "intern and economy are my words");
  assert.equal(request.submittedBy.username, "member");
  assert.equal(JSON.parse(await f.store.readArtifact("active", "assistant/prompt-hint-tasks/one.json")).executionProfile.profileId, "helper");
  assert.equal(await readFile(path.join(f.backupRoot, "before/ai-connections/routing.json"), "utf8"), source);
  const published = await readFile(f.file, "utf8");
  await f.run(); await f.run(true);
  assert.equal(await readFile(f.file, "utf8"), published);
  await upgradeSessionConversations({ systemRoot: f.systemRoot, apply: true,
    backupRoot: path.join(f.systemRoot, "upgrades/backups/20261002-session-conversations"), report: () => {} });
  await upgradeChatTranscripts(f.systemRoot);
  const history = await f.store.readConversationTail("active");
  assert.equal(history[0].user.text, "intern and economy are my words");
  assert.equal(history[0].metadata.assistantRouting.resolvedMode, "helper");
});

test("Helper upgrade includes closing and archived histories", async t => {
  const f = await fixture(t); await f.config();
  await populate(f, "closing");
  await mkdir(f.store.paths().closingSessionsRoot, { recursive: true });
  const closingRoot = path.join(f.store.paths().closingSessionsRoot, "closing");
  await rename(f.store.paths("closing").sessionRoot, closingRoot);
  await populate(f, "archived");
  await f.store.writeStatus("archived", "archived");
  await f.store.publishSessionArchive("archived");
  await f.run(true);
  assert.equal(JSON.parse(await readFile(path.join(closingRoot, "metadata/assistant_routing"), "utf8")).mode, "junior");
  await upgradeSessionConversations({ systemRoot: f.systemRoot, apply: true,
    backupRoot: path.join(f.systemRoot, "upgrades/backups/20261002-session-conversations"), report: () => {} });
  await upgradeChatTranscripts(f.systemRoot);
  assert.equal((await f.store.readConversationTail("archived"))[0].metadata.assistantRouting.resolvedMode, "helper");
});

test("interrupted publication resumes from verified backups without selecting a new model", async t => {
  const f = await fixture(t); await f.config(); await populate(f, "active");
  await assert.rejects(f.run(true, (_level, message) => { if (message.startsWith("Published state:")) throw new Error("power loss"); }), /power loss/);
  assert.equal(JSON.parse(await readFile(f.file, "utf8")).schemaVersion, 4);
  assert.equal(JSON.parse(await f.store.readMetadataValue("active", "assistant_routing")).mode, "intern");
  await f.run(true);
  assert.equal(JSON.parse(await f.store.readMetadataValue("active", "assistant_routing")).mode, "junior");
  // The resumed run keeps the saved choices: Helper is the former third role's model, and the router is untouched.
  const saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.deepEqual(saved.orchestrators.codex.helper, configuration.orchestrators.codex.intern);
  assert.equal(Object.hasOwn(saved.orchestrators.codex, "intern"), false);
  assert.deepEqual(saved.orchestrators.codex.router, configuration.orchestrators.codex.router);
  assert.equal(saved.revision, configuration.revision);
});

test("ownership moves to the Helper ledger before the original is retired", async t => {
  const f = await fixture(t); await f.config();
  const now = new Date().toISOString();
  const current = defineCodexHelperThreadRecord({
    schemaVersion: 1, revision: 1, createdAt: now, updatedAt: now, lifecycle: "ready",
    projectRuntimeRoot: f.projectRoot, projectContextRoot: f.root, sessionId: "active", threadId: "native-one",
    turnId: "", workdir: path.join(f.root, "source"), ownershipId: "same-owner",
    executionProfile: { ...profile, profileId: "helper" },
    identity: { providerId: "codex", providerKeyFingerprint: `sha256:${"c".repeat(64)}`,
      transportId: "codex_app_server", server: { userAgent: "vibe64/0.149.0" },
      runtime: { accountIdentitySignature: `sha256:${"a".repeat(64)}`, authStateSignature: `v1:${"b".repeat(24)}`,
        executionMode: "helper", executionContextHash: "c".repeat(12), provider: "codex_app_server",
        runtimeDir: path.join(f.root, "native-runtime"), endpoint: `unix://${f.root}/native.sock`,
        runtimesHash: "d".repeat(12), terminalEnvHash: "e".repeat(12), toolHomeSource: "", transport: "unix" }
    }
  });
  const previous = { ...current, executionProfile: profile,
    identity: { ...current.identity, runtime: { ...current.identity.runtime, executionMode: "economy" } } };
  const name = `${codexHelperThreadRecordId(current)}.json`;
  const oldRoot = path.join(f.projectRoot, "codex-economy-thread-ownership");
  const target = path.join(f.projectRoot, "codex-helper-thread-ownership", name);
  await mkdir(oldRoot, { recursive: true });
  await writeFile(path.join(oldRoot, name), JSON.stringify(previous));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, "");
  await assert.rejects(f.run(true), /Conflicting Helper ownership/);
  assert.deepEqual(JSON.parse(await readFile(path.join(oldRoot, name))), previous);
  await rm(target);
  await f.run(true);
  assert.deepEqual(await createCodexHelperThreadLedger({ projectRuntimeRoot: f.projectRoot }).readAll(), {
    failures: [], records: [current]
  });
  assert.deepEqual(await readdir(oldRoot), []);
  assert.equal(JSON.parse(await readFile(path.join(f.backupRoot, "before/projects/example/codex-economy-thread-ownership", name), "utf8")).threadId, "native-one");
});

test("accepted third-role work retains its model, actor and unconfirmed receipt", () => {
  const request = { schemaVersion: 3, mode: "intern", resolvedMode: "intern", status: "uncertain", attemptedMessageId: "one",
    assignments: { intern: selection }, configuration, submittedBy: { username: "member" },
    decision: { role: "intern", purpose: "intern", instructionPurpose: "intern", effectiveSelection: selection, connectionIdentity: "original" } };
  const result = upgradeAssistantHelperSession({ metadata: { assistant_routing_request: JSON.stringify(request) }, conversations: [] });
  const next = JSON.parse(result.metadata.assistant_routing_request);
  assert.equal(next.mode, "junior");
  assert.equal(next.attemptedMessageId, "one");
  assert.equal(next.status, "uncertain");
  assert.deepEqual(next.assignments.junior, selection);
  assert.equal(next.decision.seniorJuniorPair.junior.connectionIdentity, "original");
  assert.deepEqual(next.submittedBy, request.submittedBy);
  assert.equal(upgradeAssistantHelperTurn({ assistantRouting: { requestedMode: "intern", resolvedMode: "intern" } }).assistantRouting.resolvedMode, "helper");
});

test("conflicting settings, corrupt JSON and symlinks stop before changing state", async t => {
  // Each stored state is refused for its own reason.
  for (const [source, refusal] of [
    ["{broken", /^Error: Model routing is invalid JSON\. Repair it before upgrading Helper settings\.$/u],
    [JSON.stringify({ ...configuration, schemaVersion: 9 }), /^Error: Run the preceding model-routing upgrades before upgrading Helper settings\.$/u],
    [JSON.stringify({ ...configuration, orchestrators: { codex: { intern: selection, helper: selection } } }),
      /^Error: Both previous and current Helper assignments exist\. Resolve the conflict before upgrading\.$/u]
  ]) {
    const f = await fixture(t); await f.config(); await writeFile(f.file, source);
    await assert.rejects(f.run(true), refusal);
    assert.equal(await readFile(f.file, "utf8"), source);
    await assert.rejects(stat(f.backupRoot), { code: "ENOENT" });
  }
  const f = await fixture(t); await f.config(); await populate(f, "active");
  const file = path.join(f.store.paths("active").artifactsRoot, "assistant/prompt-hint-tasks/one.json");
  await rm(file); await symlink(f.file, file);
  await assert.rejects(f.run(true), /symbolic link/);
  assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")), configuration);
});

test("damaged connections, saved session routing and ownership records are refused in words that name what to inspect", async t => {
  const f = await fixture(t); await f.config();
  const connections = path.join(f.systemRoot, "ai-connections/connections.json");
  await writeFile(connections, "{broken");
  await assert.rejects(f.run(true), /^Error: AI connections is invalid JSON\. Repair them before upgrading Helper settings\.$/u);
  await rm(connections);

  await populate(f, "active");
  await f.store.writeMetadataValue("active", "assistant_routing", "{broken");
  await assert.rejects(f.run(true), (error) => {
    assert.match(error.message, /^A session's saved model routing is invalid JSON\. Inspect its saved routing before upgrading Helper settings\. It is in session active\. \(project example\)$/u);
    assert.doesNotMatch(error.message, /broken/u);
    return true;
  });
  await f.store.writeMetadataValue("active", "assistant_routing", metadata.assistant_routing);

  const oldRoot = path.join(f.projectRoot, "codex-economy-thread-ownership");
  const name = `${"a".repeat(64)}.json`;
  await mkdir(oldRoot, { recursive: true });
  await writeFile(path.join(oldRoot, name), "{broken");
  await assert.rejects(f.run(true), (error) => {
    assert.match(error.message, new RegExp(`^Helper ownership record ${name} of project example is invalid JSON\\. Inspect it before upgrading Helper settings\\.$`, "u"));
    return true;
  });
});

test("provider defaults are renamed without changing the Helper assignment or connection credentials", async t => {
  const f = await fixture(t); await f.config();
  const file = path.join(f.systemRoot, "ai-connections/connections.json");
  const connection = { apiKey: "keep-private", economyModelId: "provider-default", label: "Connection" };
  await writeFile(file, JSON.stringify({ version: 5, connections: { custom: connection } }));
  await f.run(true);
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(saved.connections.custom, { apiKey: "keep-private", defaultModelId: "provider-default", label: "Connection" });
  assert.deepEqual((JSON.parse(await readFile(f.file, "utf8"))).orchestrators.codex.helper, selection);
});

test("current Custom routing keeps its destination, receipts and untouched bytes", async t => {
  const f = await fixture(t);
  const current = { schemaVersion: 4, revision: 17, orchestrators: { codex: { senior: selection, junior: selection, helper: selection } } };
  await f.config(current);
  await f.store.createSession({ sessionId: "current", runtimeKind: "genesis" });
  const preferences = { mode: "custom", workflowEngineId: "codex", override: selection, review: false };
  const request = { schemaVersion: 4, mode: "custom", resolvedMode: "custom", status: "uncertain", workflowEngineId: "codex",
    assignments: { custom: selection }, configuration: { revision: 17, orchestrators: current.orchestrators },
    attemptedMessageId: "one", threadId: "native", submittedBy: { username: "member" } };
  const raw = JSON.stringify(request, null, 2);
  await f.store.writeMetadataValue("current", "assistant_routing", JSON.stringify(preferences));
  await f.store.writeMetadataValue("current", "assistant_routing_request", raw);
  const configBytes = await readFile(f.file, "utf8");
  await f.run(); await f.run(true);
  assert.equal(await readFile(f.file, "utf8"), configBytes);
  assert.equal(await f.store.readMetadataValue("current", "assistant_routing_request"), raw);
  assert.deepEqual(JSON.parse(await f.store.readMetadataValue("current", "assistant_routing")), preferences);
  const olderCustom = { ...request, schemaVersion: 3, configuration };
  const converted = upgradeAssistantHelperSession({ metadata: { assistant_routing_request: JSON.stringify(olderCustom) }, conversations: [] });
  const migrated = JSON.parse(converted.metadata.assistant_routing_request);
  assert.equal(migrated.schemaVersion, 4);
  assert.deepEqual(migrated.assignments, olderCustom.assignments);
  assert.equal(migrated.attemptedMessageId, olderCustom.attemptedMessageId);
  assert.equal(migrated.threadId, olderCustom.threadId);
  assert.deepEqual(migrated.configuration.orchestrators.codex.helper, configuration.orchestrators.codex.intern);
  const attribution = { requestedMode: "custom", resolvedMode: "custom", destination: selection };
  assert.deepEqual(upgradeAssistantHelperTurn({ assistantRouting: attribution }), { assistantRouting: attribution });
  const unsupportedRequest = /^Error: Saved routing has an unsupported routing request\. Inspect it before upgrading\.$/u;
  for (const [patch, refusal] of [
    [{ status: "unknown" }, unsupportedRequest],
    [{ assignments: { intern: selection } }, /^Error: Saved routing contains an unknown assignment role\.$/u],
    [{ configuration }, /^Error: Saved model routing has an unsupported shape\./u],
    [{ assignments: {} }, unsupportedRequest]
  ]) {
    assert.throws(() => upgradeAssistantHelperSession({ metadata: { assistant_routing_request: JSON.stringify({ ...request, ...patch }) }, conversations: [] }),
      refusal);
  }
});

test("native routing validation retains the original owned Helper profile conversion", () => {
  const current = { schemaVersion: 4, revision: 17, orchestrators: { codex: { senior: selection, junior: selection } } };
  const saved = { schemaVersion: 4, mode: "custom", status: "done", assignments: { custom: selection }, configuration: current,
    helper: { executionId: "retained-helper", executionProfile: profile }, input: { message: "Keep intern and economy as my authored words" },
    messageId: "retained-message", threadId: "retained-native", submittedBy: { username: "member" } };
  const result = upgradeAssistantHelperSession({ metadata: { assistant_routing_request: JSON.stringify(saved) }, conversations: [] });
  assert.equal(typeof result.metadata.assistant_routing_request, "string", "the original profile owner must publish its conversion");
  const next = JSON.parse(result.metadata.assistant_routing_request);
  assert.deepEqual(next, { ...saved, helper: { ...saved.helper, executionProfile: { ...profile, profileId: "helper" } } });
  assert.deepEqual(upgradeAssistantHelperSession({ metadata: { assistant_routing_request: JSON.stringify(next) }, conversations: [] }).metadata, {});
});
