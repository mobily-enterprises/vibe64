import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CODEX_RECONNECT_REQUIRED_CODE,
  CODEX_RECONNECT_REQUIRED_MESSAGE,
  readCodexAuthStatus
} from "../../packages/vibe64-core/src/server/codexAuthState.js";
import { createCodexAccountPreparation } from "../../packages/vibe64-terminals/src/server/codexAccountPreparation.js";

// What a Codex terminal or app-server start does when Codex needs a reconnect, cannot be checked, or has no account
// home: the reconnect marker the Connect Codex prompt reads, the failure that stops a retry loop, and the home refusals.

const catalogRevision = `sha256:${"a".repeat(64)}`;

async function systemRootFolder(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-codex-account-preparation-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

function preparationFor({ systemRoot = "", preflight = async () => {}, toolHomeSource = "/fixture/native-codex-home",
  toolHomeRequired = true, providerOptions = {}, threadConfigs = [] } = {}) {
  const preflights = [];
  const preparation = createCodexAccountPreparation({
    runtimeHost: {
      resolvedCodexToolHomeSource: () => toolHomeSource,
      codexRuntimeForTerminalEnv: () => ({ providerOptions: { systemRoot, ...providerOptions } })
    },
    providerConnections: {
      async runtimeOptions(providerId) { return { toolHomeSource: `/fixture/provider-homes/${providerId}` }; },
      async threadConfig(providerId) { threadConfigs.push(providerId); }
    },
    codexToolHomeRequired: toolHomeRequired,
    codexAuthPreflight: async (...args) => { preflights.push(args); return preflight(...args); },
    codexAppServerProviderOptions: { systemRoot }
  });
  return { preparation, preflights };
}

const reconnectError = () => Object.assign(new Error("Codex login expired."), { code: CODEX_RECONNECT_REQUIRED_CODE });
const RECONNECT_FAILURE = {
  code: CODEX_RECONNECT_REQUIRED_CODE,
  errors: [{ code: CODEX_RECONNECT_REQUIRED_CODE, message: CODEX_RECONNECT_REQUIRED_MESSAGE }],
  ok: false,
  error: CODEX_RECONNECT_REQUIRED_MESSAGE,
  retryable: false
};

test("an error that says Codex needs a reconnect is a non-retryable failure and leaves the reconnect marker for the Connect Codex prompt", async (t) => {
  const systemRoot = await systemRootFolder(t);
  const { preparation } = preparationFor({ systemRoot });
  assert.deepEqual(await preparation.codexReconnectTerminalFailureForError(reconnectError(), { reason: "codex-terminal-start" }), RECONNECT_FAILURE);
  const status = await readCodexAuthStatus(systemRoot);
  assert.deepEqual([status.status, status.code, status.reason], ["reconnect_required", CODEX_RECONNECT_REQUIRED_CODE, "codex-terminal-start"]);
});

test("any other error is no reconnect failure and writes no marker", async (t) => {
  const systemRoot = await systemRootFolder(t);
  const { preparation } = preparationFor({ systemRoot });
  assert.equal(await preparation.codexReconnectTerminalFailureForError(new Error("Codex failed."), { reason: "codex-terminal" }), null);
  assert.equal(await preparation.codexReconnectTerminalFailureForError(null), null);
  assert.equal(await readCodexAuthStatus(systemRoot), null);
});

test("the reconnect failure is returned when its marker cannot be written or there is no system root to write it in", async (t) => {
  const systemRoot = await systemRootFolder(t);
  // A system root that is a file: the marker's folders cannot be made under it.
  const blocked = path.join(systemRoot, "not-a-folder");
  await writeFile(blocked, "file");
  assert.deepEqual(await preparationFor({ systemRoot: blocked }).preparation.codexReconnectTerminalFailureForError(reconnectError()), RECONNECT_FAILURE);
  assert.deepEqual(await preparationFor({ systemRoot: "" }).preparation.codexReconnectTerminalFailureForError(reconnectError()), RECONNECT_FAILURE);
});

test("the auth preflight answers a reconnect as the reconnect failure with its marker, and any other error as one that could not be checked", async (t) => {
  const systemRoot = await systemRootFolder(t);
  const reconnect = preparationFor({ systemRoot, preflight: async () => { throw reconnectError(); } });
  assert.deepEqual(await reconnect.preparation.codexAuthPreflightFailure({ reason: "codex-app-server" }), RECONNECT_FAILURE);
  assert.equal((await readCodexAuthStatus(systemRoot)).reason, "codex-app-server");

  const otherRoot = await systemRootFolder(t);
  const failing = preparationFor({ systemRoot: otherRoot, preflight: async () => {
    throw Object.assign(new Error("The login service is down."), { code: "login_down" });
  } });
  assert.deepEqual(await failing.preparation.codexAuthPreflightFailure(), {
    code: "login_down", errors: undefined, ok: false, retryable: false,
    error: "Codex authentication could not be checked: The login service is down."
  });
  assert.equal(await readCodexAuthStatus(otherRoot), null, "an error that is no reconnect leaves no marker");
});

test("the auth preflight passes when Codex is ready and is not asked for a model provider's own account", async (t) => {
  const ready = preparationFor({ systemRoot: await systemRootFolder(t) });
  assert.equal(await ready.preparation.codexAuthPreflightFailure({ reason: "codex-terminal", toolHomeSource: "/fixture/home" }), null);
  assert.equal(ready.preflights.length, 1);
  assert.equal(ready.preflights[0][1].reason, "codex-terminal");
  assert.equal(ready.preflights[0][0].toolHomeSource, "/fixture/home");

  const provider = preparationFor({ systemRoot: await systemRootFolder(t), providerOptions: { modelProviderId: "zai" },
    preflight: async () => { throw reconnectError(); } });
  assert.equal(await provider.preparation.codexAuthPreflightFailure(), null);
  assert.equal(provider.preflights.length, 0, "a provider's own account is not checked against Codex's sign-in");
});

test("a terminal needing Codex's account home is refused, not retried, when it has no storage or the home is missing", async (t) => {
  const root = await systemRootFolder(t);
  const noStorage = preparationFor({ toolHomeSource: "" });
  assert.deepEqual(await noStorage.preparation.codexToolHomeResult({}), { ok: false, retryable: false,
    error: "Codex account storage is not available. Connect Codex before starting a Codex terminal." });
  assert.deepEqual(await preparationFor({ toolHomeSource: "", toolHomeRequired: false }).preparation.codexToolHomeResult({}),
    { ok: true, toolHomeSource: "" });

  const missing = path.join(root, "missing-home");
  assert.deepEqual(await preparationFor({ toolHomeSource: missing }).preparation.codexToolHomeResult({}), { ok: false, retryable: false,
    error: "Codex is not ready for terminals. Connect Codex before continuing." });
  assert.deepEqual(await preparationFor({ toolHomeSource: missing, toolHomeRequired: false }).preparation.codexToolHomeResult({}),
    { ok: true, toolHomeSource: missing });
  await mkdir(missing);
  assert.deepEqual(await preparationFor({ toolHomeSource: missing }).preparation.codexToolHomeResult({}), { ok: true, toolHomeSource: missing });
});

test("a missing home is made again for a session whose routing home belonged to a provider connection, and only for it", async (t) => {
  const root = await systemRootFolder(t);
  const home = path.join(root, "routing-home");
  const selection = { schema: "vibe64.assistant-selection.v1", engineId: "codex", agentId: "codex", modelProviderId: "zai",
    modelId: "glm-5.3", variantId: "", catalogRevision };
  const session = (extra = {}) => ({ metadata: { assistant_selection: JSON.stringify(selection), ...extra } });

  const threadConfigs = [];
  const recreating = preparationFor({ toolHomeSource: home, threadConfigs });
  assert.deepEqual(await recreating.preparation.codexToolHomeResult(session({ codex_routing_home_provider: "an-uncurated-provider" })),
    { ok: true, toolHomeSource: home });
  assert.deepEqual(threadConfigs, ["zai"], "the provider's thread configuration is made again");
  assert.equal((await stat(home)).isDirectory(), true);
  assert.equal((await stat(home)).mode & 0o777, 0o700);

  const other = path.join(root, "other-home");
  const refused = preparationFor({ toolHomeSource: other, threadConfigs: [] });
  const openai = { metadata: { assistant_selection: JSON.stringify({ ...selection, modelProviderId: "openai" }) } };
  assert.equal((await refused.preparation.codexToolHomeResult(openai)).ok, false, "without the routing home mark the home is not made");
  assert.equal((await refused.preparation.codexToolHomeResult({ metadata: { ...openai.metadata, codex_routing_home_provider: "an-uncurated-provider" } })).ok,
    false, "a routing home mark without a provider connection's selection does not make it either");
  await assert.rejects(stat(other), { code: "ENOENT" });
});
