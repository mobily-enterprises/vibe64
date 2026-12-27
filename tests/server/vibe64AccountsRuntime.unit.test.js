import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createAssistantRoutingStore } from "@local/vibe64-core/server/assistantRoutingStore";
import { createSessionAgentManager } from "../../packages/vibe64-terminals/src/server/agent/sessionAgentManager.js";
import { sessionAgentManagerDefaults } from "../fixtures/sessionAgentManagerDefaults.js";
import { createService as createTerminalsService } from "../../packages/vibe64-terminals/src/server/service.js";
import { terminalsServiceCollaborators } from "../fixtures/terminalsServiceCollaborators.js";
import { createServiceToolCatalog } from "@jskit-ai/assistant-core/server";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { Vibe64ActionPolicyProvider } from "@local/vibe64-core/server/Vibe64ActionPolicyProvider";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import {
  createCapabilityRuntime,
  defineProvider
} from "@jskit-ai/kernel/shared/capabilities";

import {
  VIBE64_SYSTEM_ROOT_ENV,
  VIBE64_TARGET_ROOT_ENV
} from "@local/vibe64-core/server/studioRoots";
import {
  createPersonalAiProfileStore
} from "@local/vibe64-core/server/personalAiProfile";
import {
  CODEX_RECONNECT_REQUIRED_CODE,
  codexAuthMarkerPath,
  markCodexAuthReconnecting,
  markCodexReconnectRequired,
  readCodexAuthStatus,
  readCodexLoginId,
  readCodexSignInKind
} from "@local/vibe64-core/server/codexAuthState";
import {
  closeTerminalSessionsForNamespacePrefix,
  readTerminalSession,
  startTerminalSession
} from "@local/vibe64-execution/server/terminalSessions";
import {
  PROJECT_REPOSITORY_MODE_GITHUB,
  PROJECT_REPOSITORY_MODE_LOCAL_SOURCE,
  PROJECT_REPOSITORY_MODE_MANAGED_GIT
} from "@local/vibe64-core/server/projectRepository";
import { Vibe64AccountsFeature } from "../../packages/vibe64-accounts/src/server/Vibe64AccountsFeature.js";
import { createConnections } from "../../packages/vibe64-accounts/src/server/connections.js";
import { createPersonalProfile, NO_PERSONAL_PROFILE } from "../../packages/vibe64-accounts/src/server/personalProfile.js";
import {
  ACTION_LOGOUT_ACCOUNT,
  ACTION_READ_ACCOUNTS,
  ACTION_START_ACCOUNT_AUTH,
  createAccountsActions
} from "../../packages/vibe64-accounts/src/server/accountsActions.js";
import {
  GITHUB_RECONNECT_REQUIRED_CODE,
  githubCliFailureDetails
} from "../../packages/vibe64-accounts/src/server/githubCliAuth.js";
import { readGithubStatus } from "../../packages/vibe64-accounts/src/server/githubAccountStatus.js";
import { createService } from "../../packages/vibe64-accounts/src/server/service.js";
import { createAccountsRuntime } from "../../packages/vibe64-accounts/src/server/accountsRuntime.js";
import { ACCOUNT_AUTH_NAMESPACE } from "../../packages/vibe64-accounts/src/server/authCommands.js";
import {
  createVibe64AccountAuthSessionChangedPublisher,
  createVibe64AccountsChangedPublisher,
  createVibe64ConnectionsChangedPublisher
} from "../../packages/vibe64-accounts/src/server/accountRealtimeEvents.js";
import {
  VIBE64_ACCOUNT_AUTH_SESSION_CHANGED_EVENT,
  VIBE64_CONNECTIONS_CHANGED_EVENT
} from "../../packages/vibe64-accounts/src/shared/accountEvents.js";
import {
  STUDIO_MANAGED_CODEX_NO_UPDATE_CONFIG
} from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { readClaudeCodeAuthStatus } from "@local/studio-terminal-core/server/claudeRuntime";
import { configureVibe64Host, GITHUB_ACCOUNT_MODE_USER } from "@local/vibe64-execution/server";
import process from "node:process";

// None of the shell's Vibe64 settings (roots, commands, tokens) reaches these tests: this file's own process, which the
// runner's HOME and Git settings already isolate, is stripped of them before anything reads its environment, and each
// test names the roots it needs. A test that wants one sets it itself (`withEnv`, or the `env` it passes).
for (const name of Object.keys(process.env)) {
  if (name.startsWith("VIBE64_")) delete process.env[name];
}

// The server configures the Studio project context before any feature reads it.
configureStudioProjectContext({ env: process.env });
// A host with people: a caller with no signed-in person is nobody (actsAsWorkspaceOwner), so the owner's own AI
// management names the owner.
const WORKSPACE_OWNER = Object.freeze({ role: "owner", username: "owner" });

// These tests describe a host with runtime packs.
const RUNTIME_PACK_ROOT = mkdtempSync(path.join(os.tmpdir(), "vibe64-test-packs-"));
process.on("exit", () => rmSync(RUNTIME_PACK_ROOT, { force: true, recursive: true }));
configureVibe64Host({ runtimePackRoot: RUNTIME_PACK_ROOT });
const MANAGED_CLAUDE_COMMAND = path.join(RUNTIME_PACK_ROOT, "managed-bin", "claude");
const MANAGED_CODEX_COMMAND = path.join(RUNTIME_PACK_ROOT, "managed-bin", "codex");

async function withTempDir(callback) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-accounts-runtime-"));
  try {
    return await callback(root);
  } finally {
    await rm(root, {
      force: true,
      recursive: true
    });
  }
}

// The accounts service with the collaborators a composition supplies: no personal profile, no routing view, a
// silent logger, and Claude Code's status read from the account runtime's own credential home. A test's own
// collaborators replace these.
function createTestService(dependencies) {
  return createService({
    env: process.env,
    inspectRoutingConfiguration: async () => {
      throw new Error("Model routing is not part of this accounts check.");
    },
    logger: silentLogger,
    personalProfile: NO_PERSONAL_PROFILE,
    readClaudeAccountStatus: () => readClaudeCodeAuthStatus({
      env: dependencies.env ?? process.env,
      credentialHome: dependencies.accountRuntime.claudeContext()
    }),
    ...dependencies
  });
}

// The terminals service as Accounts uses it, with nothing connected: no AI provider, a signed-out Claude Code, no
// running agents to restart, and no routing view or selection access. Spread it first so a test's own operations
// replace these.
const ACCOUNTS_TERMINALS = Object.freeze({
  configureAssistantRuntime() {},
  async inspectAssistantRoutingConfiguration() {
    throw new Error("Model routing is not part of this accounts check.");
  },
  async invalidateAgentRuntimes() {
    return { ok: true };
  },
  async listAssistantCapabilities() {
    return { ok: true, engines: [] };
  },
  async readClaudeAccountStatus() {
    return { loggedIn: false };
  },
  async requireAssistantSelectionAccess() {
    throw Object.assign(new Error("The selected AI connection is unavailable."), { code: "vibe64_assistant_connection_unavailable" });
  },
  async verifyAssistantConnection() {
    return { ok: false, error: "No AI provider is connected." };
  }
});

// The terminals catalogue as a connected AI provider reports it.
const CONNECTED_AI_TERMINALS = Object.freeze({
  ...ACCOUNTS_TERMINALS,
  async listAssistantCapabilities() {
    return { ok: true, engines: [{ modelProviders: [{ id: "deepseek", connected: true }] }] };
  }
});

// Stands in for the gateway, whose resolved env always carries a PATH: a
// terminal gets exactly the env it is given.
function startGatewayAuthTestTerminal(input = {}, overrides = {}) {
  const terminal = input.terminal || {};
  return startTerminalSession({
    args: input.args,
    command: input.command,
    commandPreview: terminal.commandPreview,
    cwd: input.cwd,
    env: { PATH: process.env.PATH, ...input.env },
    maxRunning: terminal.maxRunning,
    metadata: terminal.metadata,
    namespace: terminal.namespace,
    onClose: terminal.onClose,
    onOutput: terminal.onOutput,
    reuseRunning: terminal.reuseRunning,
    runningLimitFilter: terminal.runningLimitFilter,
    ...overrides
  });
}

test("standalone accounts service saves and exposes the installation personal profile", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const personalProfileStore = createPersonalAiProfileStore({ systemRoot });
    const service = createTestService({ logger: silentLogger,
      invalidateAgentRuntimes: async () => null,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({
        env: process.env,
        requireExplicitRoots: true,
        systemRoot
      }),
      personalProfile: createPersonalProfile({ store: personalProfileStore })
    });

    const saved = await service.savePersonalAiProfile({
      preferredName: "  Ada   Lovelace "
    });
    assert.equal(saved.ok, true);
    assert.deepEqual(saved.personalProfile, {
      available: true,
      preferredName: "Ada Lovelace",
      scope: "installation",
      version: 1
    });

    const status = await service.getStatus({
      providerIds: ["codex"]
    });
    assert.equal(status.ok, true);
    assert.deepEqual(status.personalProfile, saved.personalProfile);
  });
});

async function writeReadyCodexMarker(systemRoot) {
  const markerPath = codexAuthMarkerPath(systemRoot);
  await mkdir(path.dirname(markerPath), {
    recursive: true
  });
  await writeFile(
    markerPath,
    `${JSON.stringify({
      connected: true,
      loginId: "12345678-1234-4123-8123-123456789abc",
      updatedAt: "2026-06-17T00:00:00.000Z",
      version: 1
    }, null, 2)}\n`,
    "utf8"
  );
}

async function writeReadyGithubHome(githubHome, {
  email = "local@example.test",
  name = "Local User",
  username = "local-user"
} = {}) {
  await mkdir(path.join(githubHome, ".config", "gh"), {
    recursive: true
  });
  await writeFile(
    path.join(githubHome, ".config", "gh", "hosts.yml"),
    [
      "github.com:",
      "    users:",
      `        ${username}:`,
      "            oauth_token: test-token",
      "    git_protocol: https",
      "    oauth_token: test-token",
      `    user: ${username}`,
      ""
    ].join("\n"),
    "utf8"
  );
  await writeFile(
    path.join(githubHome, ".gitconfig"),
    [
      "[credential \"https://github.com\"]",
      "\thelper = ",
      "\thelper = !/usr/bin/gh auth git-credential",
      "[user]",
      `\tname = ${name}`,
      `\temail = ${email}`,
      ""
    ].join("\n"),
    "utf8"
  );
}

async function writeReadyAccounts({
  githubHome = "",
  systemRoot,
  ...github
} = {}) {
  await writeReadyCodexMarker(systemRoot);
  if (githubHome) {
    await writeReadyGithubHome(githubHome, github);
  }
}

async function waitForAccountRuntimeCondition(predicate, message = "Timed out waiting for account runtime condition.") {
  // These flows start a real Node child that must start, close and finalize: on a loaded test machine that takes more
  // than a second, so the cap only catches a real hang, under the test's own 10 s limit.
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await delay(20);
  }
  assert.fail(message);
}

// The values stay set until the callback's promise settles, so asynchronous work inside it sees them too.
async function withEnv(values, callback) {
  const previous = new Map();
  for (const key of Object.keys(values)) {
    previous.set(key, process.env[key]);
    if (values[key] == null) {
      delete process.env[key];
    } else {
      process.env[key] = values[key];
    }
  }
  try {
    return await callback();
  } finally {
    for (const [key, value] of previous) {
      if (value == null) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

async function startAccountsFeature({
  accountRuntime = null,
  env = {},
  logger = { debug() {}, info() {}, warn() {}, error() {} },
  project = null,
  terminals = ACCOUNTS_TERMINALS
} = {}) {
  const registeredRoutes = [];
  const publishedEvents = [];
  const registeredListeners = [];
  let observed = null;
  const projectApi = project || {
    currentTargetRoot() {
      return "";
    },
    async readCurrentProject() {
      return {};
    }
  };
  const observer = defineProvider({
    id: "test.vibe64-accounts-observer",
    requires: {
      accounts: "vibe64.accounts",
      actions: "runtime.actions",
      connections: "vibe64.connections"
    },
    setup(dependencies) {
      observed = dependencies;
    }
  });
  const runtime = createCapabilityRuntime({
    providers: [
      ActionProvider,
      Vibe64ActionPolicyProvider,
      Vibe64AccountsFeature,
      observer
    ],
    inputs: {
      "vibe64.project": projectApi,
      "runtime.env": env,
      "runtime.events": {
        async publish(event) {
          publishedEvents.push(event);
          return event;
        },
        register(listener) {
          registeredListeners.push(listener);
        }
      },
      "runtime.fastify": {
        get(pathname, options, handler) {
          registeredRoutes.push({ handler, method: "GET", options, path: pathname });
        }
      },
      "runtime.http": {
        router: {
          register(method, pathname, options, handler) {
            registeredRoutes.push({ handler, method, options, path: pathname });
          }
        }
      },
      ...(accountRuntime ? { "vibe64.accounts.runtime": accountRuntime } : {}),
      "runtime.logger": logger,
      "vibe64.terminals": terminals
    }
  });
  await runtime.start();
  return {
    ...observed,
    project: projectApi,
    publishedEvents,
    registeredListeners,
    registeredRoutes,
    runtime
  };
}

test("account readiness reads the AI catalogue as the person asking, even outside a project", async () => {
  const seen = [];
  const owner = { username: "owner", role: "owner" };
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    await writeReadyCodexMarker(systemRoot);
    const feature = await startAccountsFeature({ env: { [VIBE64_SYSTEM_ROOT_ENV]: systemRoot },
      terminals: { ...ACCOUNTS_TERMINALS,
        async listAssistantCapabilities(input, options = {}) {
          seen.push({ input, options });
          return { ok: true, engines: [{ modelProviders: [{ id: "deepseek", connected: true }] }] };
        } }
    });
    try {
      const status = await feature.connections.getStatus({ vibe64User: owner });
      assert.equal(status.connections?.find((row) => row.id === "ai")?.connected, true, JSON.stringify(status));
      assert.deepEqual(seen.map(({ options }) => options.vibe64User), [owner]);
    } finally { await feature.runtime.shutdown(); }
  });
});

test("account changes write one operational line each: failures at warn, completions at info, with their duration", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const lines = [];
    const logger = Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, (fields, message) => {
      lines.push({ level, fields, message });
    }]));
    const feature = await startAccountsFeature({ env: { [VIBE64_SYSTEM_ROOT_ENV]: systemRoot }, logger,
      terminals: { ...ACCOUNTS_TERMINALS, async invalidateAgentRuntimes(input) {
        if (input.provider === "claude") throw new Error("Claude requires a prepared session workspace.");
        return { ok: true };
      } }
    });
    try {
      const owner = { role: "owner", username: "owner" };
      const refused = await feature.accounts.logout({ accountId: "claude", vibe64User: owner });
      assert.equal(refused.ok, false);
      assert.equal(refused.error, "Claude requires a prepared session workspace.");
      const removed = await feature.accounts.removeCodexProvider({ engineId: "codex", modelProviderId: "deepseek", vibe64User: owner });
      assert.equal(removed.ok, true, JSON.stringify(removed));
      const changes = lines.filter(({ fields }) => fields.component === "vibe64-accounts");
      assert.deepEqual(changes.map(({ level, fields }) => [level, fields.event, fields.operation]), [
        ["warn", "vibe64.accounts.change_failed", "logout"],
        ["info", "vibe64.accounts.change_completed", "remove-provider-key"]
      ]);
      const [failure, completion] = changes.map(({ fields }) => fields);
      assert.equal(failure.accountId, "claude");
      assert.equal(failure.actor, "owner");
      assert.equal(failure.error, "Claude requires a prepared session workspace.");
      assert.equal(typeof failure.durationMs, "number");
      assert.equal(completion.engineId, "codex");
      assert.equal(completion.modelProviderId, "deepseek");
      assert.equal(typeof completion.durationMs, "number");
    } finally { await feature.runtime.shutdown(); }
  });
});

test("accounts feature reads roots only from its named runtime env capability", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const targetRoot = path.join(root, "target");
    await mkdir(targetRoot, {
      recursive: true
    });
    await writeReadyCodexMarker(systemRoot);

    // The process environment names the wrong roots through startup and the status read alike, so a root read from it
    // at any point, not only during startup's synchronous part, shows up here.
    await withEnv({
      [VIBE64_SYSTEM_ROOT_ENV]: path.join(root, "wrong-system"),
      [VIBE64_TARGET_ROOT_ENV]: path.join(root, "wrong-target")
    }, async () => {
      const feature = await startAccountsFeature({
        env: {
          [VIBE64_SYSTEM_ROOT_ENV]: systemRoot,
          [VIBE64_TARGET_ROOT_ENV]: targetRoot
        }
      });
      try {
        const status = await feature.accounts.getStatus({
          accountIds: ["codex"]
        });
        assert.equal(status.ok, true);
        assert.equal(status.ready, true);
        assert.equal(status.accounts.find((account) => account.id === "codex")?.connected, true);
        assert.equal(status.targetRoot, targetRoot);
        assert.equal(feature.registeredRoutes.some((route) => route.path.endsWith("/vibe64/accounts")), true);
      } finally {
        await feature.runtime.shutdown();
      }
    });
  });
});

test("standalone registers connection actions once and host-owned account runtimes supply their own wiring", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    configureStudioProjectContext({ env: {}, explicitSystemRoot: systemRoot, explicitProjectsRoot: path.join(root, "projects"), home: root,
      runtimeProfile: { mode: "local", local: true } });
    try {
      for (const hostOwned of [false, true]) {
        const feature = await startAccountsFeature({ env: { [VIBE64_SYSTEM_ROOT_ENV]: systemRoot },
          ...(hostOwned ? { accountRuntime: createAccountsRuntime({ env: process.env, systemRoot, requireExplicitRoots: true }) } : {}),
          terminals: ACCOUNTS_TERMINALS
        });
        try {
          const definitions = feature.actions.listDefinitions();
          assert.equal(definitions.length, hostOwned ? 13 : 18);
          assert.equal(definitions.filter(({ id }) => id.startsWith("vibe64.accounts.ai-connections.")).length, hostOwned ? 0 : 5);
          for (const definition of definitions) assert.equal(definition.extensions.vibe64.projectScoped, false);
        } finally { await feature.runtime.shutdown(); }
      }
    } finally { configureStudioProjectContext({ env: process.env }); }
  });
});

test("accounts feature keeps assistant readiness aligned with Codex sign-in state", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    let assistantRuntime;
    const feature = await startAccountsFeature({
      env: { [VIBE64_SYSTEM_ROOT_ENV]: systemRoot },
      terminals: {
        ...ACCOUNTS_TERMINALS,
        configureAssistantRuntime(input) {
          assistantRuntime = input;
        }
      }
    });
    try {
      assert.equal(typeof assistantRuntime.claudeConnectionStatus, "function", "the feature registers both sign-in hooks");
      assert.equal(await assistantRuntime.codexConnectionStatus(), false);
      await writeReadyCodexMarker(systemRoot);
      assert.equal(await assistantRuntime.codexConnectionStatus(), true);
      await rm(codexAuthMarkerPath(systemRoot));
      assert.equal(await assistantRuntime.codexConnectionStatus(), false);
      await writeReadyCodexMarker(systemRoot);
      await markCodexReconnectRequired(systemRoot);
      assert.equal(await assistantRuntime.codexConnectionStatus(), false);
    } finally {
      await feature.runtime.shutdown();
    }
  });
});

test("Accounts, assistant readiness and Claude conversations share one Claude Code status read", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const statusReads = path.join(root, "status-reads");
    const previousHome = process.env.HOME;
    // A credential home of its own, so no other test's status read is reused.
    process.env.HOME = path.join(root, "home");
    await mkdir(process.env.HOME, { recursive: true });
    await mkdir(path.dirname(MANAGED_CLAUDE_COMMAND), { recursive: true });
    await writeFile(MANAGED_CLAUDE_COMMAND, [
      "#!/bin/sh",
      `[ "$1 $2" = "auth status" ] && echo read >> '${statusReads}'`,
      "echo '{\"loggedIn\":true,\"email\":\"person@example.test\",\"authMethod\":\"claude.ai\"}'",
      ""
    ].join("\n"), { mode: 0o755 });
    const unused = () => assert.fail("Reading Claude Code's account must not touch a project.");
    // The terminals service as the server composes it, with the runtime's own env.
    const terminals = createTerminalsService(terminalsServiceCollaborators({ env: { [VIBE64_SYSTEM_ROOT_ENV]: systemRoot }, logger: silentLogger,
      project: { createRuntime: unused, createRuntimeWithoutSource: unused, createSessionStore: unused, readCurrentProject: unused,
        readEnv: unused, runInProjectContext: unused, saveEnvUserValues: unused } }));
    let readiness;
    const feature = await startAccountsFeature({ env: { [VIBE64_SYSTEM_ROOT_ENV]: systemRoot },
      terminals: Object.create(terminals, { configureAssistantRuntime: { value(input) {
        readiness = input;
        return terminals.configureAssistantRuntime(input);
      } } }) });
    try {
      // A conversation's account identity, the Accounts page and the readiness check.
      assert.equal((await terminals.readClaudeAccountStatus()).email, "person@example.test");
      assert.equal((await feature.accounts.getClaudeStatus()).account.connected, true);
      assert.equal(await readiness.claudeConnectionStatus(), true);
      const reads = (await readFile(statusReads, "utf8")).split("\n").filter(Boolean).length;
      assert.equal(reads, 1, "one account is read once per status cache period");
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await feature.runtime.shutdown();
      await terminals.close();
      await rm(MANAGED_CLAUDE_COMMAND, { force: true });
    }
  });
});

test("accounts actions capture the feature API and keep auth-session reads event-free", async () => {
  const calls = [];
  const actions = createAccountsActions({
    accounts: {
      async getStatus(input) {
        calls.push(input);
        return { ok: true };
      }
    }
  });
  const readAction = actions.find((action) => action.id === ACTION_READ_ACCOUNTS);
  const logoutAction = actions.find((action) => action.id === ACTION_LOGOUT_ACCOUNT);
  const startAction = actions.find((action) => action.id === ACTION_START_ACCOUNT_AUTH);

  assert.equal(Object.hasOwn(readAction, "events"), false);
  assert.equal(logoutAction.events.length, 2);
  assert.deepEqual(await readAction.execute({ refresh: true }), { ok: true });
  assert.deepEqual(calls, [{ refresh: true }]);

  const authSessionEvent = startAction.events
    .map((buildEvent) => buildEvent({
      context: {
        actor: { id: "1001" }
      },
      result: {
        account: { id: "codex" },
        id: "auth-session-1",
        outputVersion: 1,
        status: "authenticating"
      }
    }))
    .find((event) => event?.realtime?.event === VIBE64_ACCOUNT_AUTH_SESSION_CHANGED_EVENT);
  assert.equal(authSessionEvent.actorId, "1001");
  assert.equal(authSessionEvent.realtime.audience, "actor_user");
  assert.equal(Object.hasOwn(authSessionEvent.realtime.payload, "session"), false);
});

test("accounts feature reports connection readiness with the AI connection in place of Codex", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    await writeReadyCodexMarker(systemRoot);
    const feature = await startAccountsFeature({
      env: { [VIBE64_SYSTEM_ROOT_ENV]: systemRoot },
      project: {
        currentTargetRoot() {
          return "";
        },
        async readCurrentProject() {
          return { repository: { mode: PROJECT_REPOSITORY_MODE_MANAGED_GIT } };
        }
      },
      terminals: CONNECTED_AI_TERMINALS
    });
    try {
      const status = await feature.connections.getStatus({});
      assert.equal(status.ok, true);
      assert.equal(status.ready, true);
      assert.deepEqual(status.connections.map((connection) => connection.id), ["ai"]);
    } finally {
      await feature.runtime.shutdown();
    }
  });
});

test("connection readiness contains only the accounts required by the current project", async () => {
  const accountStatus = {
    accounts: [
      {
        connected: true,
        id: "codex",
        required: true
      },
      {
        connected: true,
        id: "github",
        required: true
      }
    ],
    ok: true,
    ready: true
  };
  const connections = createConnections({
    accounts: {
      async getStatus() {
        return accountStatus;
      }
    },
    project: {
      async readCurrentProject() {
        return {
          repository: {
            mode: PROJECT_REPOSITORY_MODE_GITHUB
          }
        };
      }
    },
    terminals: CONNECTED_AI_TERMINALS
  });

  const projectStatus = await connections.getStatus({});
  assert.equal(projectStatus.ready, true);
  assert.equal(projectStatus.blockedReason, "");
  assert.deepEqual(projectStatus.connections.map((connection) => connection.id), [
    "ai",
    "github"
  ]);
});

test("accounts status can read Codex-only readiness without a GitHub user", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    await writeReadyCodexMarker(systemRoot);
    const service = createTestService({ logger: silentLogger,
      invalidateAgentRuntimes: async () => null,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({
        env: process.env,
        githubAccountMode: GITHUB_ACCOUNT_MODE_USER,
        requireExplicitRoots: true,
        systemRoot
      }),
      project: {
        currentTargetRoot() {
          return "";
        }
      }
    });

    const status = await service.getStatus({
      providerIds: ["codex"]
    });

    assert.equal(status.ok, true);
    assert.equal(status.ready, true);
    assert.deepEqual(status.accounts.map((account) => account.id), ["codex"]);
  });
});

test("connections service requests GitHub only for GitHub repository projects", async () => {
  const accountInputs = [];
  let currentProject = {
    repository: {
      mode: PROJECT_REPOSITORY_MODE_MANAGED_GIT
    }
  };
  const connections = createConnections({
    accounts: {
      async getStatus(input = {}) {
        accountInputs.push(input);
        const accountIds = Array.isArray(input.providerIds) ? input.providerIds : [];
        return {
          accounts: accountIds.map((accountId) => ({
            connected: true,
            id: accountId,
            required: true
          })),
          ok: true,
          ready: true
        };
      }
    },
    project: {
      async readCurrentProject() {
        return currentProject;
      },
      async listProjects() {
        throw new Error("Connection readiness should not list every project.");
      }
    },
    terminals: CONNECTED_AI_TERMINALS
  });

  const managedStatus = await connections.getStatus({});
  currentProject = {
    repository: {
      mode: PROJECT_REPOSITORY_MODE_GITHUB
    }
  };
  const githubStatus = await connections.getStatus({});

  assert.deepEqual(accountInputs.map((input) => input.providerIds), [
    ["codex"],
    ["codex", "github"]
  ]);
  assert.deepEqual(managedStatus.connections.map((connection) => connection.id), ["ai"]);
  assert.deepEqual(githubStatus.connections.map((connection) => connection.id), ["ai", "github"]);
});

test("connections service treats local-source projects with GitHub metadata as non-GitHub", async () => {
  const accountInputs = [];
  const currentProject = {
    githubRepository: {
      fullName: "example/local-origin"
    },
    repository: {
      mode: PROJECT_REPOSITORY_MODE_LOCAL_SOURCE
    },
    repositoryMode: PROJECT_REPOSITORY_MODE_LOCAL_SOURCE
  };
  const connections = createConnections({
    accounts: {
      async getStatus(input = {}) {
        accountInputs.push(input);
        const accountIds = Array.isArray(input.providerIds) ? input.providerIds : [];
        return {
          accounts: accountIds.map((accountId) => ({
            connected: true,
            id: accountId,
            required: true
          })),
          ok: true,
          ready: true
        };
      }
    },
    project: {
      async readCurrentProject() {
        return currentProject;
      }
    },
    terminals: CONNECTED_AI_TERMINALS
  });

  const status = await connections.getStatus({});

  assert.deepEqual(accountInputs.map((input) => input.providerIds), [
    ["codex"]
  ]);
  assert.deepEqual(status.connections.map((connection) => connection.id), ["ai"]);
});

test("auth-session publisher emits a scoped session event", async () => {
  const events = [];
  const publishAuthSessionChanged = createVibe64AccountAuthSessionChangedPublisher({
    events: {
      async publish(event) {
        events.push(event);
        return event;
      }
    }
  });

  await publishAuthSessionChanged({
    account: {
      id: "codex"
    },
    id: "auth-session-1",
    outputVersion: 2,
    status: "authenticating",
    terminalStatus: "running"
  }, {
    actorId: "1001",
    reason: "terminal-output"
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].entity, "account-auth-session");
  assert.equal(events[0].entityId, "auth-session-1");
  assert.equal(Object.hasOwn(events[0], "meta"), false);
  assert.equal(events[0].actorId, "1001");
  assert.equal(events[0].realtime.event, VIBE64_ACCOUNT_AUTH_SESSION_CHANGED_EVENT);
  assert.equal(events[0].realtime.audience, "actor_user");
  assert.deepEqual(events[0].realtime.payload, {
    accountId: "codex",
    outputVersion: 2,
    reason: "terminal-output",
    sessionId: "auth-session-1",
    status: "authenticating",
    terminalStatus: "running"
  });
});

test("connection publisher invalidates every client without exposing connection material", async () => {
  const events = [];
  const publishConnectionChanged = createVibe64ConnectionsChangedPublisher({
    events: {
      async publish(event) {
        events.push(event);
        return event;
      }
    }
  });

  await publishConnectionChanged("zai-coding-plan", {
    connected: true,
    operation: "updated",
    reason: "replaced",
    status: "connected"
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].entityId, "zai-coding-plan");
  assert.equal(events[0].realtime.event, VIBE64_CONNECTIONS_CHANGED_EVENT);
  assert.deepEqual(events[0].realtime.payload, {
    connected: true,
    connectionId: "zai-coding-plan",
    reason: "replaced",
    status: "connected"
  });
  assert.equal(JSON.stringify(events[0]).includes("apiKey"), false);
});

test("an AI account set tells the terminals service to continue the goals its account stopped, and resume the turns its usage limit cut, once per change", async () => {
  let continued = 0;
  let resumed = 0;
  const feature = await startAccountsFeature({
    terminals: { ...ACCOUNTS_TERMINALS, continueGoalsAfterAccountSet: async () => { continued += 1; },
      resumeLimitedTurns: async () => { resumed += 1; } }
  });
  try {
    const listener = feature.registeredListeners.find(({ id }) => id === "vibe64.accounts.goals-after-account-set");
    // The runtime's events reach the listener as JSKIT's do: each event it matches, handled.
    const events = { async publish(event) { if (listener.matches(event)) await listener.handle(event); return event; } };
    const publishAccountChanged = createVibe64AccountsChangedPublisher({ events });
    const publishConnectionChanged = createVibe64ConnectionsChangedPublisher({ events });
    const set = [
      // A sign-in that finished connected (its twin connection event is not counted again), an API key saved, an
      // OpenCode provider connected.
      () => publishAccountChanged("claude", { account: { id: "claude", connected: true }, reason: "terminal-close" }),
      () => publishAccountChanged("codex", { reason: "provider-key-saved" }),
      () => publishConnectionChanged("zai-coding-plan", { connected: true, reason: "created" })
    ];
    for (const [index, change] of set.entries()) {
      await change();
      assert.equal(continued, index + 1);
      assert.equal(resumed, index + 1, "F54: a turn its usage limit cut resumes once its AI account changed");
    }
    for (const change of [
      () => publishAccountChanged("claude", { account: { id: "claude", connected: false }, reason: "terminal-close" }),
      () => publishAccountChanged("github", { account: { id: "github", connected: true }, reason: "terminal-close" }),
      () => publishAccountChanged("codex", { reason: "provider-key-removed" }),
      () => publishConnectionChanged("zai-coding-plan", { connected: false, reason: "removed" })
    ]) await change();
    assert.equal(continued, set.length, "a sign-out, GitHub and a removal continue nothing");
    assert.equal(resumed, set.length, "nor resume anything");
  } finally {
    await feature.runtime.shutdown();
  }
});

test("GitHub identity save updates Git config without starting an auth terminal", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const githubHome = path.join(root, "homes", "tony");
    const vibe64User = {
      home: githubHome,
      gid: 1001,
      uid: 1001,
      username: "tony"
    };
    const commands = [];
    const terminalStarts = [];
    const service = createTestService({ logger: silentLogger,
      invalidateAgentRuntimes: async () => null,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({
        env: process.env,
        githubAccountMode: GITHUB_ACCOUNT_MODE_USER,
        requireExplicitRoots: true,
        systemRoot
      }),
      project: {
        currentTargetRoot() {
          return "";
        }
      },
      runHostToolCommand: async (args = []) => {
        commands.push(args);
        if (args[0] === "bash" && args[1] === "-lc") {
          return {
            ok: true,
            output: ""
          };
        }
        if (args[0] === "gh" && args[1] === "auth" && args[2] === "status") {
          return {
            ok: true,
            output: "Logged in to github.com. Token scopes: repo, read:org, gist, workflow."
          };
        }
        if (args[0] === "gh" && args[1] === "api") {
          return {
            ok: true,
            stdout: "octocat"
          };
        }
        if (args[0] === "git" && args.includes("credential.helper")) {
          return {
            ok: true,
            output: "!/usr/bin/gh auth git-credential",
            stdout: "!/usr/bin/gh auth git-credential"
          };
        }
        if (args[0] === "git" && args.at(-1) === "user.name") {
          return {
            ok: true,
            stdout: "Tony"
          };
        }
        if (args[0] === "git" && args.at(-1) === "user.email") {
          return {
            ok: true,
            stdout: "tony@example.test"
          };
        }
        throw new Error(`Unexpected host command: ${args.join(" ")}`);
      },
      runAuthTerminalCommand: (input) => {
        terminalStarts.push(input);
        throw new Error("saveGitIdentity must not start an auth terminal");
      }
    });

    const result = await service.saveGitIdentity({
      gitUserEmail: "tony@example.test",
      gitUserName: "Tony",
      vibe64User
    });

    assert.equal(result.ok, true);
    assert.equal(result.account.connected, true);
    assert.equal(result.account.username, "octocat");
    assert.equal(terminalStarts.length, 0);
    assert.equal(commands[0][0], "bash");
    assert.match(commands[0][2], /git config --global user\.name Tony/u);
    assert.match(commands[0][2], /git config --global user\.email tony@example\.test/u);
  });
});

test("GitHub is ready only with a token that holds every scope by name, whatever else gh prints", async () => {
  await withTempDir(async (systemRoot) => {
    // gh's own layout: one block per account, the active one's scopes quoted.
    const accountBlock = (login, scopes, active = true) => [
      `  ✓ Logged in to github.com account ${login} (keyring)`,
      `  - Active account: ${active}`,
      "  - Git operations protocol: https",
      "  - Token: gho_************************************",
      `  - Token scopes: ${scopes.map(scope => `'${scope}'`).join(", ")}`
    ].join("\n");
    const ghStatus = (...blocks) => ["github.com", ...blocks].join("\n");
    const status = (login, scopes, output = ghStatus(accountBlock(login, scopes))) => readGithubStatus({
      githubContext: { accountMode: GITHUB_ACCOUNT_MODE_USER, username: "tony" },
      previousGithub: null,
      systemRoot,
      runHostToolCommand: async (args = []) => {
        if (args[0] === "gh" && args[2] === "status") return { ok: true, output };
        if (args[0] === "gh" && args[1] === "api") return { ok: true, stdout: login, output: login };
        if (args.includes("credential.helper")) return { ok: true, stdout: "!/usr/bin/gh auth git-credential" };
        if (args.at(-1) === "user.name") return { ok: true, stdout: "Tony" };
        if (args.at(-1) === "user.email") return { ok: true, stdout: "tony@example.test" };
        throw new Error(`Unexpected host command: ${args.join(" ")}`);
      }
    });

    const ready = await status("octocat", ["gist", "read:org", "repo", "workflow"]);
    assert.equal(ready.connected, true);

    // public_repo is not repo, and a login that spells a scope is not that scope.
    const narrow = await status("workflow-bot", ["gist", "public_repo", "read:org"]);
    assert.equal(narrow.connected, false);
    assert.match(narrow.message, /Missing scopes: repo, workflow\./u);
    const another = await status("octocat", ["admin:repo_hook", "read:org", "gist", "workflow"]);
    assert.equal(another.connected, false);
    assert.match(another.message, /Missing scopes: repo\./u);

    // Only the active account's token counts: an inactive account's broader token, listed first, does not.
    const inactiveBroader = await status("octocat", [], ghStatus(
      accountBlock("octocat-admin", ["gist", "read:org", "repo", "workflow"], false),
      accountBlock("octocat", ["gist", "read:org"])
    ));
    assert.equal(inactiveBroader.connected, false);
    assert.match(inactiveBroader.message, /Missing scopes: repo, workflow\./u);
  });
});

test("GitHub auth terminal running limit is scoped to the OS user", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const adaHome = path.join(root, "homes", "ada");
    const graceHome = path.join(root, "homes", "grace");
    await Promise.all([
      mkdir(adaHome, {
        recursive: true
      }),
      mkdir(graceHome, {
        recursive: true
      })
    ]);
    const terminalStarts = [];
    const service = createTestService({ logger: silentLogger,
      invalidateAgentRuntimes: async () => null,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({
        env: process.env,
        githubAccountMode: GITHUB_ACCOUNT_MODE_USER,
        requireExplicitRoots: true,
        systemRoot
      }),
      project: {
        currentTargetRoot() {
          return root;
        }
      },
      runAuthTerminalCommand: (input = {}) => {
        terminalStarts.push(input);
        return startGatewayAuthTestTerminal(input, {
          args: ["-e", "process.stdin.resume(); setInterval(() => {}, 1000);"],
          command: process.execPath,
          commandPreview: "node auth terminal",
          env: {}
        });
      }
    });

    try {
      const ada = await service.startAuth({
        accountId: "github",
        gitUserEmail: "ada@example.test",
        gitUserName: "Ada",
        mode: "browser",
        vibe64User: {
          home: adaHome,
          gid: 1001,
          uid: 1001,
          username: "ada"
        }
      });
      const grace = await service.startAuth({
        accountId: "github",
        gitUserEmail: "grace@example.test",
        gitUserName: "Grace",
        mode: "browser",
        vibe64User: {
          home: graceHome,
          gid: 1002,
          uid: 1002,
          username: "grace"
        }
      });
      const reusedAda = await service.startAuth({
        accountId: "github",
        gitUserEmail: "ada@example.test",
        gitUserName: "Ada",
        mode: "browser",
        vibe64User: {
          home: adaHome,
          gid: 1001,
          uid: 1001,
          username: "ada"
        }
      });

      assert.equal(ada.ok, true);
      assert.equal(grace.ok, true);
      assert.equal(reusedAda.ok, true);
      assert.equal(reusedAda.id, ada.id);
      assert.equal(terminalStarts.length, 2, "reusing Ada's login must not launch another managed execution");
      assert.equal(typeof terminalStarts[0].terminal.runningLimitFilter, "function");
    } finally {
      await closeTerminalSessionsForNamespacePrefix("vibe64-accounts");
    }
  });
});

test("GitHub auth terminal uses a gateway real-user PTY request", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const githubHome = path.join(root, "homes", "ada");
    const actorUid = process.getuid() === 1001 ? 1002 : 1001;
    const actorGid = process.getgid() === 1001 ? 1002 : 1001;
    await Promise.all([
      mkdir(systemRoot, {
        recursive: true
      }),
      mkdir(githubHome, {
        recursive: true
      })
    ]);

    const terminalRequests = [];
    const service = createTestService({ logger: silentLogger,
      invalidateAgentRuntimes: async () => null,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({
        env: process.env,
        githubAccountMode: GITHUB_ACCOUNT_MODE_USER,
        requireExplicitRoots: true,
        systemRoot
      }),
      project: {
        currentTargetRoot() {
          return root;
        }
      },
      runAuthTerminalCommand: async (input) => {
        terminalRequests.push(input);
        return startGatewayAuthTestTerminal(input, {
          args: ["-e", "process.stdin.resume(); setInterval(() => {}, 1000);"],
          command: process.execPath,
          commandPreview: "node auth terminal",
          env: {}
        });
      },
      runHostToolCommand: async () => ({ ok: false, output: "Fixture GitHub account is not connected.", stdout: "" })
    });

    try {
      const result = await service.startAuth({
        accountId: "github",
        gitUserEmail: "ada@example.test",
        gitUserName: "Ada",
        mode: "browser",
        vibe64User: {
          home: githubHome,
          gid: actorGid,
          uid: actorUid,
          username: "ada"
        }
      });

      assert.equal(result.ok, true);
      assert.equal(terminalRequests.length, 1);
      assert.equal(terminalRequests[0].actor, "owner-user");
      assert.equal(terminalRequests[0].command, "bash");
      assert.equal(terminalRequests[0].credentialHome.home, githubHome);
      assert.equal(terminalRequests[0].credentialHome.uid, actorUid);
      assert.equal(terminalRequests[0].credentialHome.gid, actorGid);
      assert.equal(terminalRequests[0].credentialHome.username, "ada");
      assert.equal(terminalRequests[0].cwd, githubHome);
      assert.equal(terminalRequests[0].envPolicy, "auth");
      assert.equal(terminalRequests[0].mode, "pty");
      assert.equal(terminalRequests[0].purpose, "github");
      assert.equal(terminalRequests[0].terminal.helperPayloadRoot, systemRoot);
      assert.equal(terminalRequests[0].terminal.metadata.userKey, "ada");
      assert.equal(terminalRequests[0].terminal.namespace, "vibe64-accounts");
    } finally {
      await closeTerminalSessionsForNamespacePrefix("vibe64-accounts");
    }
  });
});

test("GitHub auth terminal finalization checks and publishes the same OS user context", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const githubHome = path.join(root, "homes", "ada");
    const vibe64User = {
      home: githubHome,
      gid: 1001,
      uid: 1001,
      username: "ada"
    };
    await Promise.all([
      mkdir(systemRoot, {
        recursive: true
      }),
      mkdir(githubHome, {
        recursive: true
      })
    ]);

    const hostCommands = [];
    const publishedAccounts = [];
    const publishedSessions = [];
    const service = createTestService({ logger: silentLogger,
      invalidateAgentRuntimes: async () => null,
      accountRuntime: createAccountsRuntime({
        env: process.env,
        githubAccountMode: GITHUB_ACCOUNT_MODE_USER,
        requireExplicitRoots: true,
        systemRoot
      }),
      project: {
        currentTargetRoot() {
          return root;
        }
      },
      publishAccountChanged: async (accountId, event = {}) => {
        publishedAccounts.push({
          accountId,
          event
        });
      },
      publishAuthSessionChanged: async (session = {}, event = {}) => {
        publishedSessions.push({
          event,
          session
        });
      },
      runAuthTerminalCommand: (input = {}) => startGatewayAuthTestTerminal(input, {
        args: ["-e", ""],
        command: process.execPath,
        commandPreview: "node auth terminal",
        env: {}
      }),
      runHostToolCommand: async (args = [], options = {}) => {
        hostCommands.push({
          args,
          options
        });
        assert.equal(options.toolHomeSource, githubHome);
        assert.equal(options.username, "ada");
        assert.equal(options.hostUid, 1001);
        assert.equal(options.hostGid, 1001);
        if (args[0] === "gh" && args[1] === "auth" && args[2] === "status") {
          return {
            ok: true,
            output: "Logged in to github.com. Token scopes: repo, read:org, gist, workflow."
          };
        }
        if (args[0] === "gh" && args[1] === "api") {
          return {
            ok: true,
            stdout: "ada-github"
          };
        }
        if (args[0] === "git" && args.includes("credential.helper")) {
          return {
            ok: true,
            output: "!/usr/bin/gh auth git-credential",
            stdout: "!/usr/bin/gh auth git-credential"
          };
        }
        if (args[0] === "git" && args.at(-1) === "user.name") {
          return {
            ok: true,
            stdout: "Ada"
          };
        }
        if (args[0] === "git" && args.at(-1) === "user.email") {
          return {
            ok: true,
            stdout: "ada@example.test"
          };
        }
        throw new Error(`Unexpected host command: ${args.join(" ")}`);
      }
    });

    const session = await service.startAuth({
      accountId: "github",
      gitUserEmail: "ada@example.test",
      gitUserName: "Ada",
      mode: "browser",
      vibe64User
    });
    assert.equal(session.ok, true);

    await waitForAccountRuntimeCondition(
      () => publishedAccounts.some((entry) => entry.accountId === "github" && entry.event.account?.connected === true),
      "GitHub auth terminal close did not publish connected account status."
    );

    const connected = publishedAccounts.find((entry) => entry.accountId === "github" && entry.event.account?.connected === true);
    assert.equal(connected.event.account.username, "ada-github");
    assert.equal(connected.event.status, "connected");
    assert.equal(connected.event.authSessionId, session.id);
    assert.equal(hostCommands.length, 5);
    assert.ok(publishedSessions.some((entry) => entry.session.id === session.id && entry.session.account?.connected === true));
    assert.equal(publishedSessions.every((entry) => entry.event.actorId === "1001"), true);
  });
});

test("GitHub auth terminal failure publishes useful terminal output", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const githubHome = path.join(root, "homes", "ada");
    const vibe64User = {
      home: githubHome,
      gid: 1001,
      uid: 1001,
      username: "ada"
    };
    await Promise.all([
      mkdir(systemRoot, {
        recursive: true
      }),
      mkdir(githubHome, {
        recursive: true
      })
    ]);

    const publishedSessions = [];
    const service = createTestService({ logger: silentLogger,
      invalidateAgentRuntimes: async () => null,
      publishAccountChanged: async () => null,
      accountRuntime: createAccountsRuntime({
        env: process.env,
        githubAccountMode: GITHUB_ACCOUNT_MODE_USER,
        requireExplicitRoots: true,
        systemRoot
      }),
      project: {
        currentTargetRoot() {
          return root;
        }
      },
      publishAuthSessionChanged: async (session = {}, event = {}) => {
        publishedSessions.push({
          event,
          session
        });
      },
      runAuthTerminalCommand: (input = {}) => startGatewayAuthTestTerminal(input, {
        args: [
          "-e",
          "process.stdout.write('First copy your one-time code: 2024-22017\\n'); process.stderr.write('auth failed for unit test\\n'); process.exit(1);"
        ],
        command: process.execPath,
        commandPreview: "node auth terminal",
        env: {}
      }),
      runHostToolCommand: async (args = [], options = {}) => {
        assert.equal(options.toolHomeSource, githubHome);
        assert.equal(options.username, "ada");
        if (args[0] === "gh" && args[1] === "auth" && args[2] === "status") {
          return {
            ok: false,
            output: "gh: Bad credentials (HTTP 401)",
            stderr: "gh: Bad credentials (HTTP 401)"
          };
        }
        return {
          ok: false,
          output: "",
          stderr: ""
        };
      }
    });

    const session = await service.startAuth({
      accountId: "github",
      gitUserEmail: "ada@example.test",
      gitUserName: "Ada",
      mode: "browser",
      vibe64User
    });
    assert.equal(session.ok, true);

    await waitForAccountRuntimeCondition(
      () => publishedSessions.some((entry) => entry.session.id === session.id && entry.session.status === "failed"),
      "GitHub auth terminal failure did not publish failed auth session output."
    );

    const failed = publishedSessions.find((entry) => entry.session.id === session.id && entry.session.status === "failed");
    assert.match(failed.session.output, /First copy your one-time code: 2024-22017/u);
    assert.match(failed.session.output, /auth failed for unit test/u);
    assert.equal(failed.session.account.connected, false);
  });
});

test("accounts service delegates account host commands to runtime override", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const githubHome = path.join(root, "homes", "ada");
    const vibe64User = {
      home: githubHome,
      gid: 1001,
      uid: 1001,
      username: "ada"
    };
    const baseRuntime = createAccountsRuntime({
      env: process.env,
      githubAccountMode: GITHUB_ACCOUNT_MODE_USER,
      requireExplicitRoots: true,
      systemRoot
    });
    const commands = [];
    let activeCommands = 0;
    let maximumActiveCommands = 0;
    const service = createTestService({ logger: silentLogger,
      invalidateAgentRuntimes: async () => null,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: {
        ...baseRuntime,
        runHostToolCommand: async (args = [], options = {}, { fallback = null } = {}) => {
          assert.equal(typeof fallback, "function");
          commands.push({
            args,
            options
          });
          assert.equal(options.toolHomeSource, githubHome);
          assert.equal(options.username, "ada");
          activeCommands += 1;
          maximumActiveCommands = Math.max(maximumActiveCommands, activeCommands);
          await new Promise((resolve) => setImmediate(resolve));
          activeCommands -= 1;
          if (args[0] === "gh" && args[1] === "auth" && args[2] === "status") {
            return {
              ok: true,
              output: "Logged in to github.com. Token scopes: repo, read:org, gist, workflow."
            };
          }
          if (args[0] === "gh" && args[1] === "api") {
            return {
              ok: true,
              stdout: "ada-github"
            };
          }
          if (args[0] === "git" && args.includes("credential.helper")) {
            return {
              ok: true,
              output: "store",
              stdout: "store"
            };
          }
          if (args[0] === "git" && args.at(-1) === "user.name") {
            return {
              ok: true,
              stdout: "Ada"
            };
          }
          if (args[0] === "git" && args.at(-1) === "user.email") {
            return {
              ok: true,
              stdout: "ada@example.test"
            };
          }
          throw new Error(`Unexpected host command: ${args.join(" ")}`);
        }
      },
      runHostToolCommand: async () => {
        throw new Error("default account host command should not be used when runtime overrides it");
      }
    });

    const status = await service.getStatus({
      providerIds: ["github"],
      refresh: true,
      vibe64User
    });
    const github = status.accounts.find((account) => account.id === "github");

    assert.equal(github.connected, true);
    assert.equal(github.username, "ada-github");
    assert.equal(commands.length, 5);
    assert.equal(maximumActiveCommands, 5);
  });
});

test("GitHub status retries transient host read failures before requiring reconnect", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const githubHome = path.join(root, "homes", "octocat");
    const vibe64User = {
      github: {
        connectedAt: "2026-07-05T16:11:03.389Z",
        id: 1,
        login: "octocat"
      },
      home: githubHome,
      gid: 1001,
      uid: 1001,
      username: "octocat"
    };
    let statusAttempts = 0;
    const service = createTestService({ logger: silentLogger,
      invalidateAgentRuntimes: async () => null,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({
        env: process.env,
        githubAccountMode: GITHUB_ACCOUNT_MODE_USER,
        previousGithub: (input = {}) => input.vibe64User?.github || null,
        requireExplicitRoots: true,
        systemRoot
      }),
      runHostToolCommand: async (args = []) => {
        if (args[0] === "gh" && args[1] === "auth" && args[2] === "status") {
          statusAttempts += 1;
          if (statusAttempts === 1) {
            return {
              ok: false,
              output: "EAGAIN: resource temporarily unavailable, read",
              stderr: "EAGAIN: resource temporarily unavailable, read"
            };
          }
          return {
            ok: true,
            output: "Logged in to github.com. Token scopes: repo, read:org, gist, workflow."
          };
        }
        if (args[0] === "gh" && args[1] === "api") {
          return {
            ok: true,
            output: "octocat",
            stdout: "octocat"
          };
        }
        if (args[0] === "git" && args.includes("credential.helper")) {
          return {
            ok: true,
            output: "!/usr/bin/gh auth git-credential",
            stdout: "!/usr/bin/gh auth git-credential"
          };
        }
        if (args[0] === "git" && args.at(-1) === "user.name") {
          return {
            ok: true,
            output: "octocat",
            stdout: "octocat"
          };
        }
        if (args[0] === "git" && args.at(-1) === "user.email") {
          return {
            ok: true,
            output: "owner@example.test",
            stdout: "owner@example.test"
          };
        }
        throw new Error(`Unexpected host command: ${args.join(" ")}`);
      }
    });

    const status = await service.getStatus({
      providerIds: ["github"],
      refresh: true,
      vibe64User
    });
    const github = status.accounts.find((account) => account.id === "github");

    assert.equal(statusAttempts, 2);
    assert.equal(github.connected, true);
    assert.equal(github.status, "connected");
    assert.equal(github.username, "octocat");
  });
});

// Incident 2026-10-25: the cached "connected as @login" card showed empty
// Git name and email fields although the person's Git config had both.
test("a GitHub card shows the person's current Git name and email", async () => {
  await withTempDir(async (root) => {
    const vibe64User = {
      github: { connectedAt: "2026-07-05T16:11:03.389Z", id: 1, login: "octocat" },
      home: path.join(root, "homes", "octocat"),
      gid: 1001,
      uid: 1001,
      username: "octocat"
    };
    const reads = [];
    const service = createTestService({ logger: silentLogger,
      invalidateAgentRuntimes: async () => null,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({
        env: process.env,
        githubAccountMode: GITHUB_ACCOUNT_MODE_USER,
        previousGithub: (input = {}) => input.vibe64User?.github || null,
        requireExplicitRoots: true,
        systemRoot: path.join(root, "system")
      }),
      runHostToolCommand: async (args = [], options = {}) => {
        reads.push({ args, username: options.username });
        if (args.join(" ") === "git config --global --get user.name") return { ok: true, stdout: "Octo Cat\n" };
        if (args.join(" ") === "git config --global --get user.email") return { ok: true, stdout: "octo@example.test\n" };
        throw new Error(`Unexpected host command: ${args.join(" ")}`);
      }
    });

    const status = await service.getStatus({ providerIds: ["github"], vibe64User });
    const github = status.accounts.find((account) => account.id === "github");

    assert.equal(github.status, "connected");
    assert.equal(github.username, "octocat");
    assert.deepEqual(github.gitIdentity, { email: "octo@example.test", name: "Octo Cat" });
    assert.deepEqual(reads.map(({ username }) => username), ["octocat", "octocat"]);
  });
});

test("GitHub transient host read failures are not classified as reconnect-required", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const githubHome = path.join(root, "homes", "octocat");
    const vibe64User = {
      github: {
        connectedAt: "2026-07-05T16:11:03.389Z",
        id: 1,
        login: "octocat"
      },
      home: githubHome,
      gid: 1001,
      uid: 1001,
      username: "octocat"
    };
    let statusAttempts = 0;
    const service = createTestService({ logger: silentLogger,
      invalidateAgentRuntimes: async () => null,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({
        env: process.env,
        githubAccountMode: GITHUB_ACCOUNT_MODE_USER,
        previousGithub: (input = {}) => input.vibe64User?.github || null,
        requireExplicitRoots: true,
        systemRoot
      }),
      runHostToolCommand: async (args = []) => {
        if (args[0] === "gh" && args[1] === "auth" && args[2] === "status") {
          statusAttempts += 1;
          return {
            ok: false,
            output: "EAGAIN: resource temporarily unavailable, read",
            stderr: "EAGAIN: resource temporarily unavailable, read"
          };
        }
        if (args[0] === "gh" && args[1] === "api") {
          return {
            ok: true,
            output: "octocat",
            stdout: "octocat"
          };
        }
        if (args[0] === "git" && args.includes("credential.helper")) {
          return {
            ok: true,
            output: "!/usr/bin/gh auth git-credential",
            stdout: "!/usr/bin/gh auth git-credential"
          };
        }
        if (args[0] === "git" && args.at(-1) === "user.name") {
          return {
            ok: true,
            output: "octocat",
            stdout: "octocat"
          };
        }
        if (args[0] === "git" && args.at(-1) === "user.email") {
          return {
            ok: true,
            output: "owner@example.test",
            stdout: "owner@example.test"
          };
        }
        throw new Error(`Unexpected host command: ${args.join(" ")}`);
      }
    });

    const status = await service.getStatus({
      providerIds: ["github"],
      refresh: true,
      vibe64User
    });
    const github = status.accounts.find((account) => account.id === "github");

    assert.equal(statusAttempts, 3);
    assert.equal(github.connected, false);
    assert.equal(github.code, "vibe64_github_status_temporarily_unavailable");
    assert.equal(github.status, "not_connected");
    assert.equal(github.previousUsername, "octocat");
    assert.doesNotMatch(github.message, /Reconnect GitHub/u);
  });
});

test("GitHub CLI auth failures are classified as reconnect-required", () => {
  const failure = githubCliFailureDetails({
    output: "gh: Bad credentials (HTTP 401)"
  });

  assert.equal(failure.code, GITHUB_RECONNECT_REQUIRED_CODE);
  assert.equal(failure.reconnectRequired, true);
  assert.equal(failure.statusCode, 409);
  assert.match(failure.message, /Reconnect GitHub/u);
});

test("cached GitHub status preserves proven invalid and logout states until live auth succeeds", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const githubHome = path.join(root, "homes", "local-user");
    const vibe64User = {
      github: {
        connectedAt: "2026-07-05T16:11:03.389Z",
        id: 1,
        login: "local-user"
      },
      home: githubHome,
      gid: 1002,
      uid: 1002,
      username: "local-user"
    };
    await writeReadyAccounts({
      githubHome,
      systemRoot
    });
    await chmod(githubHome, 0o000);

    const commands = [];
    try {
      const service = createTestService({ logger: silentLogger,
        invalidateAgentRuntimes: async () => null,
        publishAuthSessionChanged: async () => null,
        accountRuntime: createAccountsRuntime({
          env: process.env,
          githubAccountMode: GITHUB_ACCOUNT_MODE_USER,
          previousGithub: (input = {}) => input.vibe64User?.github || null,
          requireExplicitRoots: true,
          systemRoot
        }),
        project: {
          currentTargetRoot() {
            return "";
          }
        },
        publishAccountChanged: async () => null,
        runHostToolCommand: async (args = []) => {
          commands.push(args);
          if (
            args[0] === MANAGED_CODEX_COMMAND &&
            args[1] === "-c" &&
            args[2] === STUDIO_MANAGED_CODEX_NO_UPDATE_CONFIG &&
            args.includes("login") &&
            args.includes("status")
          ) {
            return {
              ok: true,
              output: "Logged in"
            };
          }
          if (args[0] === "gh" && args[1] === "auth" && args[2] === "logout") {
            return {
              ok: true,
              output: "Logged out"
            };
          }
          if (args[0] === "gh" && args[1] === "auth" && args[2] === "status") {
            return {
              ok: true,
              output: "Logged in to github.com. Token scopes: repo, read:org, gist, workflow."
            };
          }
          if (args[0] === "gh" && args[1] === "api") {
            return {
              ok: true,
              stdout: "local-user"
            };
          }
          if (args[0] === "git" && args.includes("credential.helper")) {
            return {
              ok: true,
              output: "!/usr/bin/gh auth git-credential",
              stdout: "!/usr/bin/gh auth git-credential"
            };
          }
          if (args[0] === "git" && args.at(-1) === "user.name") {
            return {
              ok: true,
              stdout: "Local User"
            };
          }
          if (args[0] === "git" && args.at(-1) === "user.email") {
            return {
              ok: true,
              stdout: "local@example.test"
            };
          }
          throw new Error(`Unexpected host command: ${args.join(" ")}`);
        }
      });

      const initialStatus = await service.getStatus({
        providerIds: ["github"],
        vibe64User
      });
      assert.equal(initialStatus.accounts.find((account) => account.id === "github")?.connected, true);
      // The cached card reads only the person's Git name and email, no live auth.
      assert.deepEqual(commands.splice(0), [
        ["git", "config", "--global", "--get", "user.name"],
        ["git", "config", "--global", "--get", "user.email"]
      ]);

      const invalid = await service.recordGithubAuthInvalid({
        reason: "repository-owners",
        vibe64User
      });
      assert.equal(invalid.ok, true);
      assert.equal(invalid.account.code, GITHUB_RECONNECT_REQUIRED_CODE);
      assert.equal(invalid.account.status, "reconnect_required");

      const localStatus = await service.getStatus({
        providerIds: ["github"],
        vibe64User
      });
      const localGithub = localStatus.accounts.find((account) => account.id === "github");
      assert.equal(localGithub.connected, false);
      assert.equal(localGithub.code, GITHUB_RECONNECT_REQUIRED_CODE);
      assert.equal(localGithub.status, "reconnect_required");
      assert.equal(commands.length, 0);

      const liveStatus = await service.getStatus({
        providerIds: ["github"],
        refresh: true,
        vibe64User
      });
      const liveGithub = liveStatus.accounts.find((account) => account.id === "github");
      assert.equal(liveGithub.connected, true);
      assert.equal(liveGithub.username, "local-user");
      assert.equal(commands.length, 5);

      const clearedStatus = await service.getStatus({
        providerIds: ["github"],
        vibe64User
      });
      assert.equal(clearedStatus.accounts.find((account) => account.id === "github")?.connected, true);
      assert.equal(commands.length, 7);

      const logout = await service.logout({
        accountId: "github",
        vibe64User
      });
      assert.equal(logout.ok, true);
      assert.equal(logout.account.connected, false);
      assert.equal(commands.length, 8);

      const loggedOutStatus = await service.getStatus({
        providerIds: ["github"],
        vibe64User
      });
      assert.equal(loggedOutStatus.accounts.find((account) => account.id === "github")?.connected, false);
      assert.equal(commands.length, 8);
    } finally {
      await chmod(githubHome, 0o700);
    }
  });
});

test("Codex status exposes the account email and access scope without rotating auth or starting a runtime", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const daemonHome = path.join(root, "daemon");
    const authPath = path.join(daemonHome, ".codex", "auth.json");
    await mkdir(path.dirname(authPath), { recursive: true });
    await writeReadyCodexMarker(systemRoot);
    const markerBefore = await readFile(codexAuthMarkerPath(systemRoot), "utf8");
    const commands = [];
    const invalidations = [];
    const service = createTestService({ logger: silentLogger,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({ env: process.env, daemonHome, requireExplicitRoots: true, systemRoot }),
      project: { currentTargetRoot: () => "" },
      invalidateAgentRuntimes: async (input) => { invalidations.push(input); return { ok: true }; },
      runHostToolCommand: async (args) => {
        commands.push(args);
        return { ok: true, output: "Logged in using ChatGPT" };
      }
    });
    for (const [claims, expected] of [
      [{ email: "tony@example.com" }, "tony@example.com"],
      [{ "https://api.openai.com/profile": { email: "changed@example.com" } }, "changed@example.com"],
      [{ email: { unexpected: true } }, ""]
    ]) {
      const token = `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
      await writeFile(authPath, JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { id_token: token, access_token: "private-access-token", refresh_token: "private-refresh-token" }
      }));
      const local = await service.getStatus({ accountIds: ["codex"] });
      assert.equal(local.accounts[0].username, expected);
      assert.equal(local.accounts[0].ownerOnly, true);
      assert.equal(local.accounts[0].connected, true);
      assert.equal(commands.length, 0);
      assert.doesNotMatch(JSON.stringify(local), /private-access-token|private-refresh-token|header\./u);
    }
    await writeFile(authPath, JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { id_token: `header.${Buffer.from(JSON.stringify({ email: "live@example.com" })).toString("base64url")}.signature` }
    }));
    const refreshed = (await service.getCodexStatus()).account;
    assert.equal(refreshed.username, "live@example.com");
    assert.equal(refreshed.ownerOnly, true);
    assert.equal(commands.length, 1);
    // auth.json never decides who the sign-in is open to: the editor's record of how the owner signed in does, and
    // without one it is the owner's alone.
    for (const [contents, ownerOnly] of [
      [JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "private-api-key" }), true],
      [JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: "invalid" } }), true],
      ["{invalid json", true]
    ]) {
      await writeFile(authPath, contents);
      const status = await service.getStatus({ accountIds: ["codex"] });
      assert.equal(status.accounts[0].username, "");
      assert.equal(status.accounts[0].ownerOnly, ownerOnly);
      assert.equal(status.accounts[0].connected, true);
      assert.doesNotMatch(JSON.stringify(status), /private-api-key/u);
    }
    await rm(authPath);
    assert.equal((await service.getStatus({ accountIds: ["codex"] })).accounts[0].username, "");
    assert.deepEqual(invalidations, []);
    assert.equal(await readFile(codexAuthMarkerPath(systemRoot), "utf8"), markerBefore);
    await rm(codexAuthMarkerPath(systemRoot));
    assert.equal((await service.getStatus({ accountIds: ["codex"] })).accounts[0].connected, false);
  });
});

test("a fresh Vibe64 asks Codex itself on its first status read instead of trusting a marker no one wrote yet", async () => {
  for (const signedIn of [true, false]) {
    await withTempDir(async (root) => {
      const systemRoot = path.join(root, "system");
      const commands = [];
      const service = createTestService({ logger: silentLogger,
        publishAccountChanged: async () => null,
        publishAuthSessionChanged: async () => null,
        accountRuntime: createAccountsRuntime({ env: process.env, daemonHome: path.join(root, "daemon"), requireExplicitRoots: true, systemRoot }),
        project: { currentTargetRoot: () => "" },
        invalidateAgentRuntimes: async () => ({ ok: true }),
        runHostToolCommand: async (args) => {
          commands.push(args);
          return signedIn ? { ok: true, output: "Logged in using ChatGPT" } : { ok: false, exitCode: 1, output: "Not logged in" };
        }
      });
      const first = await service.getStatus({ accountIds: ["codex"] });
      assert.equal(first.accounts[0].connected, signedIn, "Codex signed in outside Vibe64 shows on the first read");
      assert.equal(commands.length, 1);
      assert.equal(Boolean(await readCodexLoginId(systemRoot)), signedIn, "the first read records a sign-in it finds");
      assert.equal((await service.getStatus({ accountIds: ["codex"] })).accounts[0].connected, signedIn);
      assert.equal(commands.length, 1, "later reads use what the first one recorded");
    });
  }
});

test("proven invalid Codex auth stays reconnect-required until a login session finalizes", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const daemonHome = path.join(root, "homes", "daemon");
    await writeReadyCodexMarker(systemRoot);
    await markCodexReconnectRequired(systemRoot, {
      reason: "codex-app-server-ensure-available"
    });

    const commands = [];
    const service = createTestService({ logger: silentLogger,
      invalidateAgentRuntimes: async () => null,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({
        env: process.env,
        daemonHome,
        requireExplicitRoots: true,
        systemRoot
      }),
      project: {
        currentTargetRoot() {
          return "";
        }
      },
      runHostToolCommand: async (args = []) => {
        commands.push(args);
        throw new Error(`Unexpected host command: ${args.join(" ")}`);
      }
    });

    const localStatus = await service.getStatus({
      accountIds: ["codex"]
    });
    const localCodex = localStatus.accounts.find((account) => account.id === "codex");
    assert.equal(localCodex.connected, false);
    assert.equal(localCodex.code, CODEX_RECONNECT_REQUIRED_CODE);
    assert.equal(localCodex.status, "reconnect_required");

    const refreshedCodex = await service.getCodexStatus();
    assert.equal(refreshedCodex.account.connected, false);
    assert.equal(refreshedCodex.account.code, CODEX_RECONNECT_REQUIRED_CODE);
    assert.equal(refreshedCodex.account.status, "reconnect_required");
    assert.deepEqual(commands, []);
  });
});

test("accounts runtime resolves Codex credentials from explicit daemon OS identity", async () => {
  await withTempDir(async (root) => {
    const daemonHome = path.join(root, "homes", "workspace-daemon");
    const runtime = createAccountsRuntime({
      env: process.env,
      daemonGid: 2002,
      daemonHome,
      daemonUid: 2001,
      daemonUsername: "workspace-daemon",
      requireExplicitRoots: true,
      systemRoot: path.join(root, "system")
    });
    const context = runtime.codexContext();

    assert.equal(context.gid, 2002);
    assert.equal(context.home, daemonHome);
    assert.equal(context.ok, true);
    assert.equal(context.scope, "app");
    assert.equal(context.toolHomeSource, daemonHome);
    assert.equal(context.uid, 2001);
    assert.equal(context.username, "workspace-daemon");
    assert.equal(context.userKey, "workspace-daemon");
    assert.equal(context.systemRoot, path.join(root, "system"));
    assert.equal(context.env.HOME, daemonHome);
    assert.equal(context.providerOptions.systemRoot, path.join(root, "system"));
    assert.equal(context.providerOptions.toolHomeSource, daemonHome);
  });
});

test("cancelled Codex auth sessions do not clear reconnect-required state", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const daemonHome = path.join(root, "homes", "daemon");
    await writeReadyCodexMarker(systemRoot);
    await markCodexReconnectRequired(systemRoot, {
      reason: "codex-app-server-ensure-available"
    });

    const terminalRequests = [];
    const published = [];
    const service = createTestService({ logger: silentLogger,
      invalidateAgentRuntimes: async () => null,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async (session, options = {}) => { published.push({ ...session, reason: options.reason }); },
      accountRuntime: createAccountsRuntime({
        env: process.env,
        daemonHome,
        requireExplicitRoots: true,
        systemRoot
      }),
      project: {
        currentTargetRoot() {
          return root;
        }
      },
      runHostToolCommand: async (args = []) => {
        if (
          args[0] === MANAGED_CODEX_COMMAND &&
          args[1] === "-c" &&
          args[2] === STUDIO_MANAGED_CODEX_NO_UPDATE_CONFIG &&
          args.includes("status")
        ) {
          return {
            ok: true,
            output: "Logged in using ChatGPT"
          };
        }
        throw new Error(`Unexpected host command: ${args.join(" ")}`);
      },
      runAuthTerminalCommand: (input = {}) => {
        terminalRequests.push(input);
        return startGatewayAuthTestTerminal(input, {
          args: ["-e", "setTimeout(() => {}, 60_000);"],
          command: process.execPath,
          commandPreview: "node -e setTimeout",
          env: {}
        });
      }
    });

    const session = await service.startAuth({ vibe64User: WORKSPACE_OWNER,
      accountId: "codex",
      mode: "device"
    });
    let cancel;
    try {
      assert.equal(session.ok, true);
      assert.equal(session.status, "authenticating");
      assert.equal(terminalRequests[0].purpose, "account");
    } finally {
      // The sign-in's terminal runs for 60 s: it ends here whether or not the checks above held.
      cancel = await service.cancelAuthSession({ vibe64User: WORKSPACE_OWNER,
        sessionId: session.id
      });
    }
    assert.equal(cancel.ok, true);
    const cancelled = published.find((entry) => entry.reason === "cancelled");
    assert.deepEqual([cancelled?.id, cancelled?.account?.id, cancelled?.status], [session.id, "codex", "cancelled"],
      "a cancel tells the sign-in's other open views at once");
    await waitForAccountRuntimeCondition(
      async () => (await readCodexAuthStatus(systemRoot))?.status === "reconnect_required",
      "Cancelling the device sign-in did not mark Codex for reconnecting."
    );

    const authStatus = await readCodexAuthStatus(systemRoot);
    assert.equal(authStatus.status, "reconnect_required");

    const refreshedCodex = await service.getCodexStatus();
    assert.equal(refreshedCodex.account.connected, false);
    assert.equal(refreshedCodex.account.code, CODEX_RECONNECT_REQUIRED_CODE);
    assert.equal(refreshedCodex.account.status, "reconnect_required");
  });
});

test("Codex auth marker generation invalidates app-server runtimes without rotating on status refresh", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const daemonHome = path.join(root, "homes", "daemon");
    const markerPath = codexAuthMarkerPath(systemRoot);
    const invalidations = [];
    let codexConnected = true;
    const service = createTestService({ logger: silentLogger,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({
        env: process.env,
        daemonHome,
        requireExplicitRoots: true,
        systemRoot
      }),
      invalidateAgentRuntimes: async (input = {}) => {
        invalidations.push(input);
        return {
          ok: true,
          providerCount: 1,
          stopped: 1
        };
      },
      project: {
        currentTargetRoot() {
          return "";
        }
      },
      runHostToolCommand: async (args = []) => {
        if (
          args[0] === MANAGED_CODEX_COMMAND &&
          args[1] === "-c" &&
          args[2] === STUDIO_MANAGED_CODEX_NO_UPDATE_CONFIG &&
          args.includes("logout")
        ) {
          codexConnected = false;
          return {
            ok: true,
            output: "Logged out"
          };
        }
        if (
          args[0] === MANAGED_CODEX_COMMAND &&
          args[1] === "-c" &&
          args[2] === STUDIO_MANAGED_CODEX_NO_UPDATE_CONFIG &&
          args.includes("status")
        ) {
          return codexConnected
            ? {
                ok: true,
                output: "Logged in using ChatGPT"
              }
            : {
                ok: false,
                output: "Not logged in"
              };
        }
        throw new Error(`Unexpected host command: ${args.join(" ")}`);
      }
    });

    const firstStatus = await service.getCodexStatus();
    const firstMarkerText = await readFile(markerPath, "utf8");
    const firstLoginId = await readCodexLoginId(systemRoot);
    assert.match(firstLoginId, /^[a-f0-9-]{36}$/u);

    assert.equal(firstStatus.ok, true);
    assert.equal(firstStatus.account.connected, true);
    assert.equal(invalidations.length, 1);
    assert.equal(invalidations[0].provider, "codex");
    assert.equal(invalidations[0].reason, "codex-status-refresh");
    assert.equal(invalidations[0].toolHomeSource, daemonHome);

    const secondStatus = await service.getCodexStatus();
    const secondMarkerText = await readFile(markerPath, "utf8");

    assert.equal(secondStatus.ok, true);
    assert.equal(secondStatus.account.connected, true);
    assert.equal(secondMarkerText, firstMarkerText);
    assert.equal(invalidations.length, 1);

    const logout = await service.logout({ vibe64User: WORKSPACE_OWNER,
      accountId: "codex"
    });

    assert.equal(logout.ok, true);
    assert.equal(logout.account.connected, false);
    assert.equal(invalidations.length, 2);
    assert.equal(invalidations[1].reason, "logout");
    assert.equal(await readCodexLoginId(systemRoot), "");
    await assert.rejects(
      () => readFile(markerPath, "utf8"),
      /ENOENT/u
    );
    codexConnected = true;
    await service.getCodexStatus();
    assert.notEqual(await readCodexLoginId(systemRoot), firstLoginId);
  });
});


test("Codex status retries unfinished auth turnover without another login", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    let invalidations = 0;
    const service = createTestService({ logger: silentLogger,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({
        env: process.env,
        daemonHome: path.join(root, "daemon"),
        requireExplicitRoots: true,
        systemRoot
      }),
      invalidateAgentRuntimes: async () => ({
        ok: ++invalidations > 1,
        providerCount: 1,
        stopped: invalidations > 1 ? 1 : 0
      }),
      runHostToolCommand: async () => ({ ok: true, output: "Logged in using ChatGPT" })
    });
    const pending = await service.getCodexStatus();
    assert.equal(pending.ok, false);
    assert.equal(pending.code, "vibe64_codex_auth_runtime_invalidation_failed");
    assert.equal((await readCodexAuthStatus(systemRoot)).status, "reconnecting");
    const pendingLoginId = await readCodexLoginId(systemRoot);
    const recovered = await service.getCodexStatus();
    assert.equal(recovered.account.connected, true);
    assert.equal(await readCodexAuthStatus(systemRoot), null);
    assert.equal(invalidations, 2);
    assert.equal(await readCodexLoginId(systemRoot), pendingLoginId);
    await service.getCodexStatus();
    assert.equal(invalidations, 2);
  });
});

test("ordinary Codex status reads never upgrade legacy login metadata", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const daemonHome = path.join(root, "daemon");
    await writeReadyCodexMarker(systemRoot);
    const markerPath = codexAuthMarkerPath(systemRoot);
    const marker = JSON.parse(await readFile(markerPath, "utf8"));
    delete marker.loginId;
    await writeFile(markerPath, JSON.stringify(marker));
    const authPath = path.join(daemonHome, ".codex", "auth.json");
    await mkdir(path.dirname(authPath), { recursive: true });
    const auth = JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: null, access_token: "native-token" } });
    await writeFile(authPath, auth);
    let probes = 0;
    let invalidations = 0;
    const options = {
      logger: silentLogger,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({ env: process.env, daemonHome, systemRoot }),
      invalidateAgentRuntimes: async () => { invalidations += 1; return { ok: true }; },
      runHostToolCommand: async () => {
        probes += 1;
        assert.equal(await readCodexLoginId(systemRoot), "");
        return { ok: true, output: "Logged in using ChatGPT" };
      }
    };
    const service = createTestService(options);
    const results = await Promise.all([
      service.getStatus({ accountIds: ["codex"] }),
      service.getStatus({ accountIds: ["codex"] })
    ]);
    assert.equal(results.every((result) => result.accounts[0].connected), true);
    assert.equal(await readCodexLoginId(systemRoot), "");
    assert.equal(probes, 0);
    assert.equal(invalidations, 0);
    const restarted = createTestService({ invalidateAgentRuntimes: async () => null, publishAccountChanged: async () => null, publishAuthSessionChanged: async () => null, ...options, runHostToolCommand: async () => ({ ok: true }) });
    assert.equal((await restarted.getCodexStatus()).account.connected, true);
    assert.equal(await readCodexLoginId(systemRoot), "");
    assert.equal(await readFile(markerPath, "utf8"), JSON.stringify(marker));
    assert.equal(invalidations, 0);
    assert.equal(await readFile(authPath, "utf8"), auth, "Vibe64 never rewrites native credentials");
  });
});

test("Codex creates a new local identity once per successful sign-in and preserves it on failure", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    await writeReadyCodexMarker(systemRoot);
    const initialId = await readCodexLoginId(systemRoot);
    const published = [];
    let exitCode = 0;
    let invalidations = 0;
    let statusProbes = 0;
    const service = createTestService({ logger: silentLogger,
      publishAccountChanged: async () => null,
      accountRuntime: createAccountsRuntime({ env: process.env, daemonHome: path.join(root, "daemon"), systemRoot }),
      project: { currentTargetRoot: () => root },
      invalidateAgentRuntimes: async () => { invalidations += 1; return { ok: true }; },
      inspectRoutingConfiguration: async () => { throw new Error("Routing catalogue is temporarily unavailable."); },
      runHostToolCommand: async () => { statusProbes += 1; return { ok: true, output: "Logged in using ChatGPT" }; },
      publishAuthSessionChanged: async (session) => { published.push(session); },
      runAuthTerminalCommand: (input) => startGatewayAuthTestTerminal(input, {
        args: ["-e", `process.exit(${exitCode});`],
        command: process.execPath,
        commandPreview: "fixture Codex login",
        env: {}
      })
    });
    const successful = await service.startAuth({ vibe64User: WORKSPACE_OWNER, accountId: "codex", mode: "device" });
    assert.equal(successful.ok, true);
    await waitForAccountRuntimeCondition(
      () => published.some((session) => session.id === successful.id && session.terminalStatus === "exited"),
      "Successful Codex sign-in did not finalize."
    );
    const loginId = await readCodexLoginId(systemRoot);
    assert.notEqual(loginId, initialId);
    assert.equal(invalidations, 1);
    const probesAtFinish = statusProbes;
    const completed = await service.readAuthSession({ vibe64User: WORKSPACE_OWNER, sessionId: successful.id });
    assert.equal(statusProbes, probesAtFinish, "Reading a finished sign-in reuses the status found when it finished");
    assert.equal(completed.status, "connected", "Routing setup failure does not undo successful authentication");
    assert.equal(completed.account.routing.ok, false);
    assert.equal(completed.account.routing.error, "Routing catalogue is temporarily unavailable.");
    assert.deepEqual(completed.account.routing, published.findLast((session) => session.id === successful.id).account.routing);
    await service.getCodexStatus();
    assert.equal(await readCodexLoginId(systemRoot), loginId);
    assert.equal(invalidations, 1, "Polling a completed sign-in must not rotate its ID again");

    exitCode = 1;
    const failed = await service.startAuth({ vibe64User: WORKSPACE_OWNER, accountId: "codex", mode: "device" });
    await waitForAccountRuntimeCondition(
      () => published.some((session) => session.id === failed.id && session.terminalStatus === "exited"),
      "Failed Codex sign-in did not finalize."
    );
    const failedSession = await service.readAuthSession({ vibe64User: WORKSPACE_OWNER, sessionId: failed.id });
    assert.equal(failedSession.account.routing, undefined, "A failed attempt does not reuse an earlier setup result");
    assert.equal(await readCodexLoginId(systemRoot), loginId);
    assert.equal(invalidations, 1);
  });
});

test("a finished sign-in is forgotten once a later sign-in finishes or the account signs out", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    await writeReadyCodexMarker(systemRoot);
    const published = [];
    const service = createTestService({ logger: silentLogger,
      publishAccountChanged: async () => null,
      accountRuntime: createAccountsRuntime({ env: process.env, daemonHome: path.join(root, "daemon"), systemRoot }),
      project: { currentTargetRoot: () => root },
      invalidateAgentRuntimes: async () => ({ ok: true }),
      runHostToolCommand: async (args) => ({ ok: true, output: args.includes("logout") ? "Logged out" : "Logged in using ChatGPT" }),
      publishAuthSessionChanged: async (session) => { published.push(session); },
      runAuthTerminalCommand: (input) => startGatewayAuthTestTerminal(input, {
        args: ["-e", "process.exit(0);"],
        command: process.execPath,
        commandPreview: "fixture Codex login",
        env: {}
      })
    });
    async function signIn() {
      const started = await service.startAuth({ vibe64User: WORKSPACE_OWNER, accountId: "codex", mode: "device" });
      assert.equal(started.ok, true, JSON.stringify(started));
      await waitForAccountRuntimeCondition(
        () => published.some((session) => session.id === started.id && session.terminalStatus === "exited"),
        "Codex sign-in did not finalize."
      );
      return started.id;
    }
    const first = await signIn();
    assert.equal((await service.readAuthSession({ vibe64User: WORKSPACE_OWNER, sessionId: first })).status, "connected");
    const second = await signIn();
    assert.equal((await service.readAuthSession({ vibe64User: WORKSPACE_OWNER, sessionId: first })).code, "unknown_auth_session",
      "a later finished sign-in supersedes the earlier one");
    assert.equal(readTerminalSession(first, { namespace: ACCOUNT_AUTH_NAMESPACE }).ok, false);
    assert.equal((await service.readAuthSession({ vibe64User: WORKSPACE_OWNER, sessionId: second })).status, "connected");
    const loggedOut = await service.logout({ vibe64User: WORKSPACE_OWNER, accountId: "codex" });
    assert.equal(loggedOut.ok, true, JSON.stringify(loggedOut));
    assert.equal((await service.readAuthSession({ vibe64User: WORKSPACE_OWNER, sessionId: second })).code, "unknown_auth_session",
      "signing out forgets the finished sign-in instead of reporting it connected");
    assert.equal(readTerminalSession(second, { namespace: ACCOUNT_AUTH_NAMESPACE }).ok, false);
  });
});

for (const connected of [true, false]) {
  test(`ordinary account reads recover pending Codex ${connected ? "login" : "logout"} after a restart`, async () => {
    await withTempDir(async (root) => {
      const systemRoot = path.join(root, "system");
      await markCodexAuthReconnecting(systemRoot, { reason: connected ? "auth-session-status" : "logout" });
      let probes = 0;
      let invalidations = 0;
      const service = createTestService({ logger: silentLogger,
        publishAccountChanged: async () => null,
        publishAuthSessionChanged: async () => null,
        accountRuntime: createAccountsRuntime({ env: process.env, daemonHome: path.join(root, "daemon"), systemRoot }),
        invalidateAgentRuntimes: async () => {
          invalidations += 1;
          return { ok: true, providerCount: 0, stopped: 0 };
        },
        runHostToolCommand: async () => {
          probes += 1;
          // jskit-test: fixed-wait - the latency of the host's status probe this stand-in simulates, so the second concurrent reader finds it running: codexAccountStatus.js readLiveCodexStatus hands a second caller the read in flight (codexStatusRead) with no event or state, and that caller reaches it only after its own file reads (readCodexLocalStatus), so no count of event loop turns bounds it; an authDebug event on that join, like the one the read's start sends, would let this probe hold until the second reader has joined
          await delay(20);
          return { ok: connected, output: connected ? "Logged in using ChatGPT" : "Not logged in" };
        }
      });
      const results = await Promise.all([
        service.getStatus({ accountIds: ["codex"] }),
        service.getStatus({ accountIds: ["codex"] })
      ]);
      for (const result of results) {
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.accounts[0].connected, connected);
        assert.notEqual(result.accounts[0].status, "reconnecting");
      }
      assert.equal(probes, 1, "Concurrent status readers share one recovery probe");
      assert.equal(invalidations, 1);
      assert.equal(await readCodexAuthStatus(systemRoot), null);
      await service.getStatus({ accountIds: ["codex"] });
      assert.equal(probes, 1, "Settled account reads remain local");
    });
  });
}

test("automatic Codex account recovery preserves an unverified transition and retries later", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    await markCodexAuthReconnecting(systemRoot, { reason: "auth-session-status" });
    let invalidations = 0;
    const service = createTestService({ logger: silentLogger,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({ env: process.env, daemonHome: path.join(root, "daemon"), systemRoot }),
      invalidateAgentRuntimes: async () => ({ ok: ++invalidations > 1 }),
      readClaudeAccountStatus: async () => ({ loggedIn: true, email: "owner@example.test", authMethod: "claude.ai" }),
      runHostToolCommand: async () => ({ ok: true, output: "Logged in using ChatGPT" })
    });
    // One account's failure is that account's row; the others stay readable.
    const refused = await service.getStatus({ accountIds: ["codex", "claude"] });
    assert.equal(refused.ok, true, JSON.stringify(refused));
    const [codex, claude] = refused.accounts;
    assert.equal(codex.id, "codex");
    assert.equal(codex.connected, false);
    assert.equal(codex.status, "reconnecting", "the unfinished sign-in change stays visible as such");
    assert.equal(codex.code, "vibe64_codex_auth_runtime_invalidation_failed");
    assert.match(codex.message, /could not retire every old runtime/u);
    assert.equal(claude.id, "claude");
    assert.equal(claude.connected, true);
    assert.equal(refused.ready, false);
    assert.equal((await readCodexAuthStatus(systemRoot)).status, "reconnecting");
    const recovered = await service.getStatus({ accountIds: ["codex"] });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.accounts[0].connected, true);
    assert.equal(await readCodexAuthStatus(systemRoot), null);
    assert.equal(invalidations, 2);
  });
});


test("an account whose status read throws reports that read as its own row", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    await writeReadyCodexMarker(systemRoot);
    const service = createTestService({ logger: silentLogger,
      invalidateAgentRuntimes: async () => null,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({ env: process.env, daemonHome: path.join(root, "daemon"), systemRoot }),
      readClaudeAccountStatus: async () => { throw Object.assign(new Error("Claude status read failed."), { code: "fixture_claude_status" }); },
      runHostToolCommand: async () => ({ ok: true, output: "Logged in using ChatGPT" })
    });
    const status = await service.getStatus({ accountIds: ["codex", "claude"] });
    assert.equal(status.ok, true, JSON.stringify(status));
    const [codex, claude] = status.accounts;
    assert.equal(codex.connected, true);
    assert.deepEqual([claude.id, claude.connected, claude.status, claude.code, claude.message, claude.required],
      ["claude", false, "error", "fixture_claude_status", "Claude status read failed.", false]);
    assert.equal(status.ready, true, "an optional account's failed read does not block readiness");
  });
});

test("a Claude check that gives no answer is a logged error row, never signed out", async () => {
  await withTempDir(async (root) => {
    let answer;
    const warnings = [];
    const service = createTestService({
      logger: { ...silentLogger, warn: (fields) => warnings.push(fields) },
      invalidateAgentRuntimes: async () => null,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({ env: process.env, daemonHome: path.join(root, "daemon"), systemRoot: path.join(root, "system") }),
      readClaudeAccountStatus: async () => answer
    });
    const claudeRow = async () => (await service.getStatus({ accountIds: ["claude"] })).accounts[0];
    const logged = () => warnings.splice(0).map(({ event, accountId, code, error }) => [event, accountId, code, error]);

    answer = { loggedIn: false, error: "The command timed out after 30000 ms." };
    let claude = await claudeRow();
    assert.deepEqual([claude.connected, claude.status, claude.code, claude.message],
      [false, "error", "vibe64_account_status_failed", "The command timed out after 30000 ms."]);
    assert.deepEqual(logged(), [["vibe64.accounts.status_failed", "claude", "", "The command timed out after 30000 ms."]]);

    answer = { loggedIn: false, error: "Claude Code didn't start.\nspawn EAGAIN" };
    claude = await claudeRow();
    assert.deepEqual([claude.connected, claude.status, claude.code], [false, "unavailable", "vibe64_cli_unavailable"]);
    assert.deepEqual(logged(), [["vibe64.accounts.status_failed", "claude", "vibe64_cli_unavailable", "Claude Code didn't start.\nspawn EAGAIN"]]);

    // Claude's own signed-out answer is the only "not connected", and is not a failure.
    answer = { loggedIn: false };
    claude = await claudeRow();
    assert.deepEqual([claude.connected, claude.status, claude.message], [false, "not_connected", "Sign in to Claude Code with your Claude plan."]);
    assert.deepEqual(logged(), []);
  });
});

test("a Codex check that gets no answer keeps its sign-in, login identity and runtimes until Codex answers signed out", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    await writeReadyCodexMarker(systemRoot);
    const markerPath = codexAuthMarkerPath(systemRoot);
    const markerText = await readFile(markerPath, "utf8");
    const invalidations = [];
    let answer = null;
    const service = createTestService({ logger: silentLogger,
      invalidateAgentRuntimes: async (input) => { invalidations.push(input.reason); return { ok: true }; },
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({ env: process.env, daemonHome: path.join(root, "daemon"), systemRoot }),
      runHostToolCommand: async () => answer
    });
    const refreshedCodex = async () => (await service.getStatus({ accountIds: ["codex"], refresh: true })).accounts[0];

    answer = { ok: false, exitCode: null, timedOut: true, output: "Command timed out after 20000 milliseconds" };
    const timedOut = await refreshedCodex();
    assert.deepEqual([timedOut.connected, timedOut.status, timedOut.code], [false, "error", "vibe64_account_status_failed"]);
    assert.equal(await readFile(markerPath, "utf8"), markerText, "a check with no answer keeps the sign-in marker and its loginId");
    assert.equal(await readCodexAuthStatus(systemRoot), null);
    assert.deepEqual(invalidations, [], "a check with no answer retires no runtime");

    // Codex's own signed-out answer still signs out.
    answer = { ok: false, exitCode: 1, output: "Not logged in" };
    const signedOut = await refreshedCodex();
    assert.deepEqual([signedOut.connected, signedOut.status], [false, "not_connected"]);
    await assert.rejects(readFile(markerPath, "utf8"), /ENOENT/u);
    assert.deepEqual(invalidations, ["accounts-status-refresh"]);
  });
});

test("without runtime packs a Codex that did not start keeps its sign-in instead of signing out", async () => {
  configureVibe64Host(null);
  try {
    await withTempDir(async (root) => {
      const systemRoot = path.join(root, "system");
      await writeReadyCodexMarker(systemRoot);
      const markerPath = codexAuthMarkerPath(systemRoot);
      const markerText = await readFile(markerPath, "utf8");
      const bin = path.join(root, "bin");
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const env = { ...process.env, HOME: path.join(root, "home"), PATH: bin };
      const invalidations = [];
      const service = createTestService({ logger: silentLogger,
        invalidateAgentRuntimes: async (input) => { invalidations.push(input.reason); return { ok: true }; },
        publishAccountChanged: async () => null,
        publishAuthSessionChanged: async () => null,
        accountRuntime: createAccountsRuntime({ env, daemonHome: path.join(root, "home"), systemRoot }),
        env,
        runHostToolCommand: async () => ({ ok: false, exitCode: 127, output: "codex: cannot execute" })
      });
      const unstartable = await service.getCodexStatus();
      assert.deepEqual([unstartable.account.connected, unstartable.account.status], [false, "unavailable"]);
      assert.equal(await readFile(markerPath, "utf8"), markerText, "a Codex that did not start keeps the sign-in marker and its loginId");
      assert.equal(await readCodexAuthStatus(systemRoot), null);
      assert.deepEqual(invalidations, [], "a Codex that did not start retires no runtime");
    });
  } finally {
    configureVibe64Host({ runtimePackRoot: RUNTIME_PACK_ROOT });
  }
});

test("without runtime packs a missing Claude Code is reported with its installer, not as signed out", async () => {
  configureVibe64Host(null);
  try {
    await withTempDir(async (root) => {
      const requests = [];
      const env = { ...process.env, HOME: path.join(root, "home"), VIBE64_CLAUDE_COMMAND: path.join(root, "absent", "claude") };
      const service = createTestService({ logger: silentLogger,
        invalidateAgentRuntimes: async () => null,
        publishAccountChanged: async () => null,
        publishAuthSessionChanged: async () => null,
        accountRuntime: createAccountsRuntime({ daemonHome: path.join(root, "home"), env, systemRoot: path.join(root, "system") }),
        env,
        runAuthTerminalCommand: async (input) => { requests.push(input); return { ok: true }; }
      });
      const status = await service.getStatus({ accountIds: ["claude"] });
      const [claude] = status.accounts;
      assert.equal(claude.status, "not_installed");
      assert.equal(claude.code, "vibe64_cli_not_installed");
      assert.equal(claude.connected, false);
      assert.equal(claude.install.command, "curl -fsSL https://claude.ai/install.sh | bash");
      assert.ok(status.missingTools.some((tool) => tool.id === "claude" && tool.install));
      const started = await service.startAuth({ accountId: "claude", mode: "browser", vibe64User: { role: "owner", username: "owner" } });
      assert.equal(started.code, "vibe64_cli_not_installed");
      assert.equal(requests.length, 0);
    });
  } finally {
    configureVibe64Host({ runtimePackRoot: RUNTIME_PACK_ROOT });
  }
});

test("Codex API-key sign-in refuses an empty key and hands the key to the login only through its environment", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    await writeReadyCodexMarker(systemRoot);
    const apiKey = "sk-fixture-codex-key-0123456789";
    const requests = [];
    const published = [];
    const service = createTestService({ logger: silentLogger,
      publishAccountChanged: async () => null,
      accountRuntime: createAccountsRuntime({ env: process.env, daemonHome: path.join(root, "daemon"), systemRoot }),
      project: { currentTargetRoot: () => root },
      invalidateAgentRuntimes: async () => ({ ok: true }),
      runHostToolCommand: async () => ({ ok: true, output: "Logged in using an API key" }),
      publishAuthSessionChanged: async (session) => { published.push(session); },
      // The stand-in login echoes the key it was given, as a CLI that printed it would.
      runAuthTerminalCommand: (input) => {
        requests.push(input);
        return startGatewayAuthTestTerminal(input, {
          args: ["-e", "process.stdout.write('key ' + process.env.VIBE64_CODEX_API_KEY);"],
          command: process.execPath,
          commandPreview: "fixture Codex login",
          env: { VIBE64_CODEX_API_KEY: input.env.VIBE64_CODEX_API_KEY }
        });
      }
    });

    for (const blank of [undefined, "", "   "]) {
      const refused = await service.startAuth({ vibe64User: WORKSPACE_OWNER, accountId: "codex", mode: "api_key", apiKey: blank });
      assert.equal(refused.ok, false);
      assert.equal(refused.code, "codex_api_key_required");
      assert.equal(refused.error, "OpenAI API key is required.");
    }
    assert.equal(requests.length, 0, "a refused start launches no login");

    const started = await service.startAuth({ vibe64User: WORKSPACE_OWNER, accountId: "codex", mode: "api_key", apiKey: `  ${apiKey}  ` });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.env.VIBE64_CODEX_API_KEY, apiKey, "the key reaches the login through its environment, trimmed");
    assert.equal(JSON.stringify({ args: request.args, command: request.command, preview: request.terminal.commandPreview })
      .includes(apiKey), false, "the key is in no argument and not in the command preview");
    assert.match(request.args.join("\n"), /login --with-api-key/u);
    assert.equal(JSON.stringify(started).includes(apiKey), false, "nor in what the caller reads");
    assert.equal(request.terminal.reuseRunning({ metadata: { accountId: "codex", mode: "api_key" } }), false,
      "a running API-key login is never taken for a new key's");
    assert.equal(request.terminal.reuseRunning({ metadata: { accountId: "codex", mode: "device" } }), false);

    await waitForAccountRuntimeCondition(
      () => published.some((session) => session.id === started.id && session.terminalStatus === "exited"),
      "The Codex API-key sign-in did not finalize."
    );
    const finished = await service.readAuthSession({ vibe64User: WORKSPACE_OWNER, sessionId: started.id });
    assert.match(finished.output, /key \[redacted-openai-api-key\]/u);
    assert.equal(JSON.stringify(finished).includes(apiKey), false, "the finished session shows no key");
    assert.equal(await readCodexSignInKind(systemRoot), "api-key", "who the sign-in is open to follows from the way it was made");
  });
});

test("a Codex sign-in mode the host does not allow is refused before any login starts", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    await writeReadyCodexMarker(systemRoot);
    const requests = [];
    const service = createTestService({ logger: silentLogger,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({
        allowedCodexAuthModes: ["browser"],
        daemonHome: path.join(root, "daemon"),
        env: process.env,
        systemRoot
      }),
      project: { currentTargetRoot: () => root },
      invalidateAgentRuntimes: async () => ({ ok: true }),
      runAuthTerminalCommand: async (input) => {
        requests.push(input);
        return { ok: false, code: "fixture_terminal", error: "Captured native login request." };
      }
    });
    for (const input of [{ mode: "device" }, { mode: "api_key", apiKey: "sk-fixture-codex-key-0123456789" }]) {
      const refused = await service.startAuth({ vibe64User: WORKSPACE_OWNER, accountId: "codex", ...input });
      assert.equal(refused.ok, false, input.mode);
      assert.equal(refused.code, "unsupported_auth_mode", input.mode);
    }
    assert.equal(requests.length, 0, "no login started for a mode the host disallows");
    assert.equal((await service.startAuth({ vibe64User: WORKSPACE_OWNER, accountId: "codex", mode: "browser" })).code, "fixture_terminal",
      "the allowed mode still starts");
    assert.equal(requests.length, 1);
  });
});

test("Claude authentication is owner-only and launches native login after runtime cleanup", async () => {
  await withTempDir(async (root) => {
    const requests = [];
    const invalidations = [];
    let cleanupAllowed = true;
    const service = createTestService({ logger: silentLogger,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({ env: process.env, daemonHome: path.join(root, "home"), systemRoot: path.join(root, "system") }),
      invalidateAgentRuntimes: async (input) => {
        invalidations.push(input);
        return { ok: cleanupAllowed, code: cleanupAllowed ? "" : "cleanup_unconfirmed" };
      },
      runAuthTerminalCommand: async (input) => {
        requests.push(input);
        return { ok: false, code: "fixture_terminal", error: "Captured native login request." };
      }
    });
    const member = { role: "user", username: "member" };
    assert.equal((await service.startAuth({ accountId: "claude", vibe64User: member })).code, "vibe64_owner_required");
    assert.equal((await service.logout({ accountId: "claude", vibe64User: member })).code, "vibe64_owner_required");
    assert.equal(requests.length, 0);
    assert.equal(invalidations.length, 0);
    const owner = { role: "owner", username: "owner" };
    const result = await service.startAuth({ accountId: "claude", mode: "browser", vibe64User: owner });
    assert.equal(result.code, "fixture_terminal");
    assert.deepEqual(invalidations, [{ provider: "claude", reason: "claude-auth-change" }]);
    assert.equal(requests[0].command, MANAGED_CLAUDE_COMMAND);
    assert.deepEqual(requests[0].args, ["auth", "login", "--claudeai"]);
    assert.equal(requests[0].mode, "pty");
    assert.equal(requests[0].credentialHome.home, path.join(root, "home"));
    assert.equal(requests[0].terminal.metadata.accountId, "claude");
    cleanupAllowed = false;
    assert.equal((await service.startAuth({ accountId: "claude", vibe64User: owner })).code, "cleanup_unconfirmed");
    assert.equal(requests.length, 1);
  });
});


test("a Claude account change goes through the terminals service without touching a project, and a refused change names why", async () => {
  await withTempDir(async (root) => {
    const systemRoot = path.join(root, "system");
    const unused = () => assert.fail("A Claude account change must not touch a project.");
    const terminals = createTerminalsService(terminalsServiceCollaborators({ env: { [VIBE64_SYSTEM_ROOT_ENV]: systemRoot }, logger: silentLogger,
      project: { createRuntime: unused, createRuntimeWithoutSource: unused, createSessionStore: unused, readCurrentProject: unused,
        readEnv: unused, runInProjectContext: unused, saveEnvUserValues: unused } }));
    let refusal = null;
    const requests = [];
    const service = createTestService({ logger: silentLogger,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({ env: process.env, daemonHome: path.join(root, "home"), systemRoot }),
      invalidateAgentRuntimes: async (input) => refusal || terminals.invalidateAgentRuntimes(input),
      runAuthTerminalCommand: async (input) => {
        requests.push(input);
        return { ok: false, code: "fixture_terminal", error: "Captured native login request." };
      }
    });
    const owner = { role: "owner", username: "owner" };
    try {
      assert.equal((await service.startAuth({ accountId: "claude", mode: "browser", vibe64User: owner })).code, "fixture_terminal");
      refusal = { ok: false, failed: [{ ok: false, providerId: "claude", error: "The Claude runtime is shutting down." }] };
      const refused = await service.startAuth({ accountId: "claude", mode: "browser", vibe64User: owner });
      assert.equal(refused.ok, false);
      assert.equal(refused.error, "The Claude runtime is shutting down.",
        "the refusal itself names why, so the person sees it instead of a generic failure");
      assert.equal(requests.length, 1, "a refused change does not start a login");
    } finally {
      // The service writes this run's record in the system folder as it starts: it finishes before the folder goes.
      await terminals.close();
    }
  });
});

test("Claude login receives its browser link as JSON and accepts code input only from the owner", async () => {
  await withTempDir(async (root) => {
    let request;
    let launches = 0;
    const authUrl = "https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A46237%2Fcallback&state=fixture&code_challenge=fixture-challenge&code_challenge_method=S256";
    const manualUrl = new URL(authUrl);
    manualUrl.searchParams.set("redirect_uri", "https://platform.claude.com/oauth/code/callback");
    const service = createTestService({ logger: silentLogger,
      invalidateAgentRuntimes: async () => null,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({ env: process.env, daemonHome: path.join(root, "home"), systemRoot: path.join(root, "system") }),
      runAuthTerminalCommand: async (input) => {
        launches += 1;
        request = input;
        return startGatewayAuthTestTerminal(input, {
          command: process.execPath,
          args: ["--input-type=module", "-e", `
            import { execFileSync } from 'node:child_process';
            execFileSync(process.env.BROWSER, [${JSON.stringify(authUrl)}], { env: process.env });
            process.stdout.write('Ready to sign in.');
            process.stdin.resume();
          `]
        });
      }
    });
    const owner = { role: "owner", username: "owner" };
    const member = { role: "user", username: "member" };
    const started = await service.startAuth({ accountId: "claude", vibe64User: owner });
    assert.equal(started.ok, true);
    try {
      let session;
      await waitForAccountRuntimeCondition(async () => {
        session = await service.readAuthSession({ sessionId: started.id, vibe64User: owner });
        return Boolean(session.authUrl);
      }, "The Claude sign-in link was not read.");
      assert.equal(session.authUrl, manualUrl.href);
      assert.equal(session.output.includes(authUrl), false);
      assert.equal(session.status, "authenticating");
      assert.equal((await service.readAuthSession({ sessionId: started.id, vibe64User: member })).ok, false);
      assert.equal(service.writeAuthTerminal({ sessionId: started.id, vibe64User: member }, "secret-code\r").ok, false);
      assert.equal(service.writeAuthTerminal({ sessionId: started.id, vibe64User: owner }, "secret-code\r").ok, true);
      const resumed = await service.startAuth({ accountId: "claude", vibe64User: owner });
      assert.equal(resumed.id, started.id);
      assert.equal(resumed.authUrl, manualUrl.href);
      assert.equal(launches, 1, "reusing login must not reserve another managed execution");
    } finally {
      await service.cancelAuthSession({ sessionId: started.id, vibe64User: owner });
    }
    await assert.rejects(readFile(request.env.VIBE64_CLAUDE_AUTH_HANDOFF), { code: "ENOENT" });
    const restarted = await service.startAuth({ accountId: "claude", vibe64User: owner });
    try {
      assert.equal(restarted.ok, true);
      assert.notEqual(restarted.id, started.id);
      assert.equal(launches, 2);
    } finally {
      await service.cancelAuthSession({ sessionId: restarted.id, vibe64User: owner });
    }
  });
});

test("Claude login announces its browser link when it lands, after the CLI's last output", async () => {
  await withTempDir(async (root) => {
    const published = [];
    // The stand-in CLI opens the browser once this file exists: after its last output has been published.
    const browserGo = path.join(root, "browser-go");
    const service = createTestService({ logger: silentLogger,
      invalidateAgentRuntimes: async () => null,
      publishAccountChanged: async () => null,
      accountRuntime: createAccountsRuntime({ env: process.env, daemonHome: path.join(root, "home"), systemRoot: path.join(root, "system") }),
      publishAuthSessionChanged: async (session) => { published.push(session); },
      // Like the real CLI: print the prompt, then run BROWSER, then wait silently.
      runAuthTerminalCommand: (input) => startGatewayAuthTestTerminal(input, {
        command: process.execPath,
        args: ["--input-type=module", "-e", `
          import { execFileSync } from 'node:child_process';
          import { existsSync } from 'node:fs';
          process.stdout.write('Opening browser to sign in.');
          while (!existsSync(${JSON.stringify(browserGo)})) await new Promise((resolve) => setTimeout(resolve, 5));
          execFileSync(process.env.BROWSER, ['https://claude.com/cai/oauth/authorize?code=true&state=fixture'], { env: process.env });
          process.stdin.resume();
        `]
      })
    });
    const owner = { role: "owner", username: "owner" };
    const started = await service.startAuth({ accountId: "claude", vibe64User: owner });
    assert.equal(started.ok, true);
    try {
      await waitForAccountRuntimeCondition(() => published.some((session) => session.id === started.id),
        "The Claude sign-in prompt was not published.");
      assert.equal(published.some((session) => session.authUrl), false, "the prompt carries no link");
      await writeFile(browserGo, "");
      await waitForAccountRuntimeCondition(
        () => published.some((session) => session.id === started.id && session.authUrl),
        "The Claude sign-in link was not published without a read."
      );
    } finally {
      await service.cancelAuthSession({ sessionId: started.id, vibe64User: owner });
    }
  });
});

test("curated Codex connection management uses the existing workspace owner authorization", async () => {
  await withTempDir(async (root) => {
    const denied = { ok: false, code: "owner_only", error: "Only the owner can manage Codex." };
    const checked = [];
    const service = createTestService({ logger: silentLogger,
      invalidateAgentRuntimes: async () => null,
      publishAccountChanged: async () => null,
      publishAuthSessionChanged: async () => null,
      accountRuntime: createAccountsRuntime({ env: process.env, systemRoot: path.join(root, "system"),
        requireAiManagement(input) {
          checked.push(input.vibe64User?.role);
          return input.vibe64User?.role === "owner" ? null : denied;
        }
      })
    });
    for (const method of ["readCodexProviders", "saveCodexProvider", "removeCodexProvider"]) {
      assert.deepEqual(await service[method]({ modelProviderId: "deepseek", apiKey: "never-sent", vibe64User: { role: "member" } }), denied);
      assert.deepEqual(await service[method]({ modelProviderId: "deepseek", apiKey: "never-sent" }), denied);
    }
    const visible = await service.readCodexProviders({ vibe64User: { role: "owner" } });
    assert.equal(visible.ok, true);
    assert.deepEqual(visible.providers.map(({ id, connected }) => ({ id, connected })), [
      { id: "deepseek", connected: false }, { id: "zai-coding-plan", connected: false }, { id: "zai", connected: false },
      { id: "custom", connected: false }
    ]);
    assert.equal(checked.length, 7);
  });
});

test("one default AI management policy refuses a team member for every AI setting and allows the owner", async () => {
  await withTempDir(async (root) => {
    const runtime = createAccountsRuntime({ env: process.env, systemRoot: path.join(root, "system") });
    const service = createTestService({ logger: silentLogger, invalidateAgentRuntimes: async () => null, publishAccountChanged: async () => null, publishAuthSessionChanged: async () => null, accountRuntime: runtime });
    const member = { role: "member", username: "member" };
    const owner = { role: "owner", username: "owner" };
    assert.equal(runtime.requireAiManagement({ vibe64User: owner }), null);
    assert.equal(runtime.requireAiManagement({}).code, "vibe64_owner_required", "on a host with people, no signed-in person is nobody");
    configureStudioProjectContext({ env: {}, explicitSystemRoot: path.join(root, "system"), explicitProjectsRoot: path.join(root, "projects"),
      home: root, runtimeProfile: { local: true, projectCatalogEnabled: false } });
    try {
      assert.equal(runtime.requireAiManagement({}), null, "the standalone editor's request with no signed-in person is its owner");
    } finally { configureStudioProjectContext({ env: process.env }); }
    assert.equal(runtime.requireAiManagement({ vibe64User: member }).code, "vibe64_owner_required");
    for (const [method, input] of [["readCodexProviders", {}], ["saveCodexProvider", { modelProviderId: "deepseek", apiKey: "never-sent" }],
      ["removeCodexProvider", { modelProviderId: "deepseek" }], ["previewModelRouting", { revision: 0, owner: {} }],
      ["saveModelRouting", { revision: 0, owner: {} }], ["startAuth", { accountId: "codex", mode: "device" }],
      ["startAuth", { accountId: "claude", mode: "browser" }], ["logout", { accountId: "claude" }]]) {
      assert.equal((await service[method]({ ...input, vibe64User: member })).code, "vibe64_owner_required", method);
    }
    assert.deepEqual(await service.initializeModelRouting({ vibe64User: member }), { ok: true, initialized: [] });
    assert.equal((await service.readCodexProviders({ vibe64User: owner })).ok, true);
    const composed = createAccountsRuntime({ env: process.env, systemRoot: path.join(root, "system"),
      requireAiManagement: () => ({ ok: false, code: "host_refused", error: "Refused by the host." }) });
    assert.equal((await createTestService({ logger: silentLogger, invalidateAgentRuntimes: async () => null, publishAccountChanged: async () => null, publishAuthSessionChanged: async () => null, accountRuntime: composed }).startAuth({ accountId: "claude", vibe64User: owner })).code, "host_refused",
      "a host policy replaces the default for Claude too");
    // Every caller reads the policy's answer at once, so a promise would refuse everyone without saying why.
    const asyncPolicy = createAccountsRuntime({ env: process.env, systemRoot: path.join(root, "system"), requireAiManagement: async () => null });
    assert.throws(() => asyncPolicy.requireAiManagement({ vibe64User: owner }), { name: "TypeError", message: /answers at once/u });
  });
});

async function routingAccountsFixture(root) {
  const selection = (engineId, modelProviderId, modelId) => ({ schema: "vibe64.assistant-selection.v1",
    engineId, modelProviderId, modelId, agentId: engineId, variantId: "", catalogRevision: `sha256:${"a".repeat(64)}`, selectionSource: "recommended" });
  const senior = selection("codex", "openai", "gpt-6-astra");
  const junior = selection("codex", "deepseek", "deepseek-flash");
  const pickle = selection("opencode", "opencode", "big-pickle");
  const routes = [senior, junior, pickle];
  const catalogCalls = [];
  const unavailable = new Set();
  const store = createAssistantRoutingStore({ systemRoot: root });
  const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, readRoutingConfiguration: () => store.read(),
    readAssistantAccess: async ({ assistantSelection: value }) => ({ available: !unavailable.has(value.modelId),
      ownerOnly: value.modelProviderId === "openai", connectionIdentity: `private-identity:${value.modelId}` }),
    providers: ["codex", "opencode", "claude"].map((engineId) => ({ id: engineId, transportId: `${engineId}_server`,
      async capabilities(_context, input) {
        catalogCalls.push({ engineId, input });
        const selected = routes.filter((row) => row.engineId === engineId && (!input.modelProviderId || row.modelProviderId === input.modelProviderId));
        return { engineId, label: engineId, transportId: `${engineId}_server`, revision: senior.catalogRevision,
          agents: [{ id: engineId, mode: "primary" }], modelProviders: [...new Set(selected.map(({ modelProviderId }) => modelProviderId))].map((id) => ({
            id, label: id, connected: true, models: selected.filter(({ modelProviderId }) => modelProviderId === id)
              .map(({ modelId }) => ({ id: modelId, label: modelId, status: unavailable.has(modelId) ? "unavailable" : "available", variants: [], capabilities: { toolcall: true } }))
          })) };
      }
    })) });
  const events = [];
  const denied = { ok: false, code: "owner_only", error: "Only the owner can configure routing." };
  const service = createTestService({ logger: silentLogger, invalidateAgentRuntimes: async () => null, publishAuthSessionChanged: async () => null, accountRuntime: createAccountsRuntime({ env: process.env, systemRoot: root,
    requireAiManagement: ({ vibe64User }) => vibe64User?.role === "owner" ? null : denied }),
    inspectRoutingConfiguration: (configuration, options) => manager.inspectRoutingConfiguration(configuration, options),
    publishAccountChanged: async (...args) => { events.push(args); } });
  const owner = { role: "owner", username: "owner" };
  const member = { role: "member", username: "member" };
  const assignments = { senior, junior, router: junior, quickHelper: junior,
    colleague: { follows: "senior" }, fix: { follows: "junior" }, explain: { follows: "quickHelper" } };
  return { service, store, manager, owner, member, denied, events, assignments, senior, junior, pickle, unavailable, catalogCalls };
}

test("model routing setup initializes missing roles once and preserves deliberate choices", async () => {
  await withTempDir(async (root) => {
    const f = await routingAccountsFixture(root);
    const preview = await f.service.readModelRouting({ vibe64User: f.member });
    assert.equal(preview.viewer.colleague.available, false, "reading does not initialize missing defaults");
    assert.equal(preview.viewer.senior.approvalRequired, true);
    assert.equal(preview.setups.owner.setupPreview.senior.available, true);
    assert.equal((await f.store.read()).revision, 0);
    // A team member's actions never write either setup.
    assert.deepEqual(await f.service.initializeModelRouting({ vibe64User: f.member }), { ok: true, initialized: [] });
    assert.deepEqual(await f.service.initializeModelRouting({ setup: "nonOwner", vibe64User: f.member }), { ok: true, initialized: [] });
    assert.equal((await f.store.read()).revision, 0, "a team member does not initialize routing");
    // The owner's internal setup accepts no values and fills only absent roles.
    const first = await f.service.initializeModelRouting({ vibe64User: f.owner });
    assert.equal(first.ok, true, first.error);
    assert.equal(first.initialized.length, 7);
    const saved = await f.store.read();
    for (const role of ["senior", "junior"]) assert.equal(saved.owner[role].modelId, "gpt-6-astra", role);
    assert.equal(saved.owner.quickHelper.modelId, "deepseek-flash", "a workspace key outranks a plan for Quick helper");
    assert.ok(saved.owner.router.schema);
    assert.deepEqual([saved.owner.colleague, saved.owner.fix, saved.owner.explain],
      [{ follows: "senior" }, { follows: "junior" }, { follows: "quickHelper" }]);
    assert.deepEqual(saved.nonOwner, {}, "only the requested setup is initialized");
    assert.deepEqual(await f.service.initializeModelRouting({ vibe64User: f.owner }), { ok: true, initialized: [] });
    assert.deepEqual(await f.store.read(), saved);
    const chosen = { ...saved.owner, junior: { ...f.senior, selectionSource: "explicit" }, quickHelper: null };
    delete chosen.router;
    await f.store.write({ ...saved, owner: chosen }, saved.revision);
    const result = await f.service.initializeModelRouting({ vibe64User: f.owner });
    assert.deepEqual(result.initialized, [{ setup: "owner", role: "router" }]);
    const current = await f.store.read();
    assert.equal(current.owner.quickHelper, null, "explicitly off is not a missing assignment");
    assert.deepEqual(current.owner.junior, chosen.junior);
    const nextPreview = await f.service.readModelRouting({ vibe64User: f.owner });
    assert.equal(nextPreview.setups.owner.setupPreview.prompt_hint.available, false);
    const unsupported = await f.service.initializeModelRouting({ setup: "everyone", vibe64User: f.owner });
    assert.deepEqual([unsupported.ok, unsupported.error], [false, "Choose a supported AI setup to fill in Models."]);
    const team = await f.service.initializeModelRouting({ setup: "nonOwner", vibe64User: f.owner });
    assert.equal(team.ok, true, team.error);
    const teamSaved = (await f.store.read()).nonOwner;
    assert.notEqual(teamSaved.colleague.modelProviderId, "openai", "the team setup never takes a personal plan");
    assert.deepEqual([teamSaved.fix, teamSaved.explain], [{ follows: "colleague" }, { follows: "quickHelper" }]);
    assert.deepEqual((await f.store.read()).owner, current.owner);
    assert.equal(f.events.length, 3);
  });
});

test("initializing a complete saved setup does not wait for live catalogues", async () => {
  await withTempDir(async (root) => {
    const f = await routingAccountsFixture(root);
    await f.store.write({ owner: f.assignments, nonOwner: {} }, 0);
    const service = createTestService({ logger: silentLogger, invalidateAgentRuntimes: async () => null, publishAccountChanged: async () => null, publishAuthSessionChanged: async () => null, accountRuntime: createAccountsRuntime({ env: process.env, systemRoot: root }),
      inspectRoutingConfiguration: async () => { throw new Error("Model discovery must not run."); } });
    assert.deepEqual(await service.initializeModelRouting({ vibe64User: f.owner }), { ok: true, initialized: [] });
    assert.equal((await f.store.read()).owner.quickHelper.modelId, f.junior.modelId);
  });
});

test("the session dialog's main selection reads a saved setup without waiting for live catalogues", async () => {
  await withTempDir(async (root) => {
    const f = await routingAccountsFixture(root);
    const unsaved = await f.service.readModelRouting({ vibe64User: f.owner, view: "main" });
    const full = await f.service.readModelRouting({ vibe64User: f.owner });
    assert.deepEqual(unsaved, { ok: true, revision: full.revision, canConfigure: true,
      mainSelection: full.setups.owner.roles.senior.recommendation });
    await f.store.write({ owner: f.assignments, nonOwner: {} }, 0);
    const service = createTestService({ logger: silentLogger, invalidateAgentRuntimes: async () => null, publishAccountChanged: async () => null, publishAuthSessionChanged: async () => null, accountRuntime: createAccountsRuntime({ env: process.env, systemRoot: root }),
      inspectRoutingConfiguration: async () => { throw new Error("Model discovery must not run."); } });
    const saved = await service.readModelRouting({ vibe64User: f.owner, view: "main" });
    assert.equal(saved.ok, true, saved.error);
    assert.equal(saved.mainSelection.modelId, f.senior.modelId);
    assert.equal(saved.canConfigure, true);
    // Only someone who manages AI may choose another model for a new session.
    const member = await f.service.readModelRouting({ vibe64User: f.member, view: "main" });
    assert.deepEqual([member.mainSelection.modelId, member.canConfigure], [f.senior.modelId, false]);
  });
});

test("a save patches only the requested roles of each setup and refuses unknown roles", async () => {
  await withTempDir(async (root) => {
    const f = await routingAccountsFixture(root);
    await f.store.write({ owner: f.assignments, nonOwner: {} }, 0);
    const before = await f.store.read();
    for (const changes of [{ owner: { sharedBackup: f.pickle } }, { nonOwner: { senior: f.pickle } }, { owner: { colleague: { follows: "colleague" } } }]) {
      const rejected = await f.service.saveModelRouting({ vibe64User: f.owner, revision: before.revision, ...changes });
      assert.equal(rejected.ok, false, JSON.stringify(changes));
      if (!changes.owner?.colleague) assert.equal(rejected.error, "Unknown role in Models.");
      assert.deepEqual(await f.store.read(), before);
    }
    const saved = await f.service.saveModelRouting({ vibe64User: f.owner, revision: before.revision,
      nonOwner: { colleague: f.pickle, fix: { follows: "colleague" } }, owner: { fix: { follows: "senior" } } });
    assert.equal(saved.ok, true, saved.error);
    const after = await f.store.read();
    assert.deepEqual(after.nonOwner, { colleague: { ...f.pickle, selectionSource: "explicit" }, fix: { follows: "colleague" } });
    assert.deepEqual(after.owner, { ...before.owner, fix: { follows: "senior" } });
    assert.equal(saved.setups.nonOwner.roles.fix.effective.modelId, "big-pickle");
    assert.equal(saved.setups.nonOwner.roles.explain.configured, false, "an absent role is not configured");
  });
});

test("model routing setup leaves an unusable setup untouched", async () => {
  await withTempDir(async (root) => {
    const f = await routingAccountsFixture(root);
    for (const model of ["gpt-6-astra", "deepseek-flash", "big-pickle"]) f.unavailable.add(model);
    const result = await f.service.initializeModelRouting({ vibe64User: f.owner });
    assert.deepEqual(result, { ok: true, initialized: [] });
    assert.equal((await f.store.read()).revision, 0);
    assert.equal(f.events.length, 0);
  });
});

test("model routing read and draft preview resolve both setups without writing", async () => {
  await withTempDir(async (root) => {
    const f = await routingAccountsFixture(root);
    const initial = await f.service.readModelRouting({ vibe64User: f.owner });
    assert.equal(initial.ok, true, initial.error);
    assert.equal(initial.revision, 0);
    assert.deepEqual(initial.team, { available: false, ownerName: "", memberCount: 0 });
    await assert.rejects(readFile(path.join(root, "ai-connections/routing.json")), { code: "ENOENT" });
    const draft = { revision: 0, owner: f.assignments, vibe64User: f.owner };
    const preview = await f.service.previewModelRouting(draft);
    assert.equal(preview.ok, true, preview.error);
    assert.equal(preview.setups.owner.preview.senior.effectiveSelection.modelId, "gpt-6-astra");
    assert.equal(preview.setups.owner.preview.fix.effectiveSelection.modelId, "deepseek-flash");
    assert.equal(preview.setups.nonOwner.preview.fix.reasonCode, "vibe64_team_ai_role_unconfigured");
    assert.equal((await f.store.read()).revision, 0);
    assert.deepEqual(f.events, []);
    assert.doesNotMatch(JSON.stringify(preview), /private-identity|connectionIdentity/);
    assert.deepEqual(await f.service.previewModelRouting({ ...draft, vibe64User: f.member }), f.denied);
    assert.deepEqual(await f.service.saveModelRouting({ ...draft, vibe64User: f.member }), f.denied);
    const saved = await f.service.saveModelRouting(draft);
    assert.equal(saved.ok, true, saved.error);
    const member = await f.service.readModelRouting({ vibe64User: f.member });
    assert.equal(member.canConfigure, false);
    assert.equal(member.viewer.junior.approvalRequired, true);
    assert.equal(member.viewer.fix.reasonCode, "vibe64_team_ai_role_unconfigured");
  });
});

test("model routing preserves unavailable assignments and their provenance while repairing another role", async () => {
  await withTempDir(async (root) => {
    const f = await routingAccountsFixture(root);
    await f.store.write({ owner: f.assignments, nonOwner: {} }, 0);
    f.unavailable.add(f.senior.modelId);
    const result = await f.service.saveModelRouting({ vibe64User: f.owner, revision: 1, owner: {
      senior: { ...f.senior, selectionSource: "explicit" }, quickHelper: { ...f.pickle, selectionSource: "explicit" }
    } });
    assert.equal(result.ok, true, result.error);
    const saved = await f.store.read();
    assert.deepEqual(saved.owner.senior, f.senior);
    assert.equal(saved.owner.quickHelper.engineId, "opencode");
    assert.equal(saved.owner.quickHelper.selectionSource, "explicit");
    // The Quality pass (2054ea2c5) names the model and where to choose another.
    assert.equal(result.setups.owner.roles.senior.error, `${f.senior.modelId} is no longer available. Choose another model in Models.`);
    const stale = await f.service.previewModelRouting({ vibe64User: f.owner, revision: 1 });
    assert.equal(stale.code, "vibe64_assistant_routing_stale");
    f.unavailable.delete(f.senior.modelId);
    const personal = await f.service.saveModelRouting({ vibe64User: f.owner, revision: 2, nonOwner: { colleague: f.senior } });
    assert.equal(personal.ok, false);
    assert.equal(personal.fieldErrors["nonOwner.colleague"], "Team members can't use personal plans. Choose a Workspace-use model.");
    assert.equal((await f.store.read()).revision, 2);
  });
});

test("first-session setup offers included OpenCode for chat and managed Router and Quick helper", async () => {
  await withTempDir(async (root) => {
    const f = await routingAccountsFixture(root);
    f.unavailable.add("gpt-6-astra");
    f.unavailable.add("deepseek-flash");
    const before = await f.service.readModelRouting({ vibe64User: f.member });
    assert.equal(before.setups.owner.setupPreview.auto.available, true);
    assert.equal(before.setups.owner.setupPreview.senior.available, true);
    assert.equal((await f.store.read()).revision, 0);
    const initialized = await f.service.initializeModelRouting({ vibe64User: f.owner });
    assert.equal(initialized.ok, true, initialized.error);
    const saved = await f.store.read();
    for (const role of ["senior", "junior", "router", "quickHelper"]) assert.equal(saved.owner[role].modelId, "big-pickle", role);
    const after = await f.service.readModelRouting({ vibe64User: f.owner });
    assert.equal(after.viewer.auto.available, true);
  });
});


test("Colleague routing tools inspect, search, preview and save through native owner and revision rules", async () => {
  await withTempDir(async root => {
    const f = await routingAccountsFixture(root);
    await f.store.write({ owner: f.assignments, nonOwner: { colleague: f.pickle, fix: { follows: "colleague" } } }, 0);
    let actor = f.owner;
    const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }), events: { async publish() {} } });
    actions.register({ contributorId: "accounts", domain: "accounts", actions: createAccountsActions({ accounts: f.service })
      .map(action => ({ channels: ["api", "automation"], surfaces: ["app"], ...action })) });
    registerVibe64ActionContext(actions, { resolveUser: async () => actor,
      authorizeProject() { assert.fail("Routing must work without a project."); } });
    const catalog = createServiceToolCatalog(actions);
    const context = { channel: "automation", surface: "app" };
    const toolSet = catalog.resolveToolSet(context);
    assert.deepEqual(toolSet.tools.map(tool => tool.actionId ?? tool.name).sort(), ["assistant_result_read", "vibe64.accounts.git-identity.save",
      ...["preview", "read", "save"].map(operation => `vibe64.accounts.model-routing.${operation}`)]);
    const execute = (operation, input = {}) => {
      const tool = toolSet.tools.find(tool => tool.actionId === `vibe64.accounts.model-routing.${operation}`);
      assert.doesNotThrow(() => catalog.toOpenAiToolSchema(tool));
      return catalog.executeToolCall({ toolName: tool.name, toolSet, context, argumentsText: JSON.stringify(input) });
    };
    const role = (result, setup, name) => result.result.setups.find(row => row.setup === setup).roles.find(row => row.role === name);
    const before = await f.store.read();
    const initial = await execute("read");
    assert.equal(initial.ok, true, JSON.stringify(initial));
    assert.equal(initial.result.revision, before.revision);
    assert.equal(initial.result.canConfigure, true);
    assert.equal(role(initial, "owner", "quickHelper").value.modelId, f.junior.modelId);
    assert.deepEqual([role(initial, "owner", "colleague").follows, role(initial, "nonOwner", "fix").effective.modelId], ["senior", "big-pickle"]);
    assert.doesNotMatch(JSON.stringify(initial), /private-identity|connectionIdentity|capabilities|setupValues/);
    const choices = await execute("read", { setup: "owner", choiceRole: "quickHelper", choiceSearch: "deepseek" });
    assert.equal(choices.ok, true, JSON.stringify(choices));
    assert.equal(choices.result.choiceCount, 1);
    assert.equal(choices.result.nextOffset, null);
    assert.equal(choices.result.choices[0].selection.modelId, f.junior.modelId);
    assert.equal(choices.result.choices[0].available, true);
    assert.equal(choices.result.choices[0].ownerOnly, false);
    assert.equal((await execute("read", { choiceRole: "quickHelper" })).result.ok, false);
    assert.equal((await execute("read", { setup: "owner", choiceOffset: 20 })).result.ok, false);
    const pageEnd = await execute("read", { setup: "owner", choiceRole: "quickHelper", choiceOffset: 20 });
    assert.deepEqual(pageEnd.result.choices, []);
    const draft = { revision: before.revision, owner: { quickHelper: f.pickle } };
    const preview = await execute("preview", draft);
    assert.equal(preview.ok, true, JSON.stringify(preview));
    assert.equal(role(preview, "owner", "quickHelper").value.modelId, f.pickle.modelId);
    assert.deepEqual(await f.store.read(), before, "preview must not persist");
    actor = f.member;
    const member = await execute("read");
    assert.equal(member.result.canConfigure, false);
    for (const operation of ["preview", "save"]) {
      const denied = await execute(operation, draft);
      assert.ok(denied.result, `${operation}: ${JSON.stringify(denied)}`);
      assert.equal(denied.result.ok, false);
    }
    assert.deepEqual(await f.store.read(), before);
    actor = f.owner;
    for (const invalid of [
      { owner: { unknownRole: f.senior } },
      { orchestrators: { codex: {} } },
      { owner: { quickHelper: { ...f.senior, apiKey: "must-not-pass" } } },
      { owner: { quickHelper: { ...f.senior, catalogRevision: "old" } } },
      { owner: { quickHelper: { modelId: "incomplete" } } },
      { owner: { colleague: { follows: "colleague" } } },
      { vibe64User: f.owner }, { projectSlug: "unnecessary" }
    ]) assert.equal((await execute("save", { ...draft, ...invalid })).result?.ok === true, false, JSON.stringify(invalid));
    assert.deepEqual(await f.store.read(), before);
    const saved = await execute("save", draft);
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.equal(saved.result.revision, before.revision + 1);
    const after = await f.store.read();
    assert.equal(after.owner.quickHelper.modelId, f.pickle.modelId);
    assert.deepEqual(after.owner.senior, before.owner.senior);
    assert.deepEqual(after.nonOwner, before.nonOwner);
    assert.equal((await execute("save", draft)).result.code, "vibe64_assistant_routing_stale");
    const personal = await execute("save", { ...draft, revision: after.revision, nonOwner: { quickHelper: f.senior } });
    assert.equal(personal.result.ok, false);
    assert.deepEqual(personal.result.invalidRoles, ["nonOwner.quickHelper"]);
    assert.deepEqual(await f.store.read(), after);
    const disabled = await execute("save", { ...draft, revision: after.revision, owner: { quickHelper: null } });
    assert.equal(disabled.result.ok, true, JSON.stringify(disabled));
    assert.equal((await f.store.read()).owner.quickHelper, null);
    actor = null;
    assert.equal((await execute("read")).ok, false);
  });
});

test("routing choice pages preserve the ordinary full view and bound filtered model discovery", async () => {
  await withTempDir(async root => {
    const choices = Array.from({ length: 43 }, (_, index) => ({ engineId: "codex", agentId: "codex",
      modelProviderId: "openai", modelId: `model-${index}`, label: `Choice ${index}`, providerLabel: "Codex (OpenAI)" }));
    const view = { engines: [{ engineId: "codex", error: "" }], setups: { owner: { roles: { quickHelper: { choices } } }, nonOwner: { roles: {} } } };
    const service = createTestService({ logger: silentLogger, invalidateAgentRuntimes: async () => null, publishAccountChanged: async () => null, publishAuthSessionChanged: async () => null, accountRuntime: createAccountsRuntime({ env: process.env, systemRoot: root }),
      inspectRoutingConfiguration: async () => view });
    assert.equal((await service.readModelRouting({})).setups, view.setups);
    const scope = { setup: "owner", choiceRole: "quickHelper" };
    const first = await service.readModelRouting(scope);
    assert.equal(first.choiceCount, 43);
    assert.equal(first.choices.length, 20);
    assert.equal(first.nextOffset, 20);
    const second = await service.readModelRouting({ ...scope, choiceOffset: first.nextOffset });
    assert.equal(second.choices[0].modelId, "model-20");
    assert.equal(second.nextOffset, 40);
    const last = await service.readModelRouting({ ...scope, choiceOffset: second.nextOffset });
    assert.equal(last.choices.length, 3);
    assert.equal(last.nextOffset, null);
    const filtered = await service.readModelRouting({ ...scope, choiceSearch: "CHOICE 42" });
    assert.deepEqual(filtered.choices, [choices[42]]);
    assert.equal(filtered.choiceCount, 1);
    assert.equal((await service.readModelRouting({ setup: "nonOwner", choiceRole: "senior" })).ok, false, "team setups have no Senior");
    await assert.rejects(readFile(path.join(root, "ai-connections/routing.json")), { code: "ENOENT" });
  });
});
