import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { prepareAgentHelperCommand } from "../../packages/vibe64-terminals/src/server/agentHelperCommand.js";

import {
  __testables,
  VIBE64_AGENT_ENV_COMMAND_SOCKET_ENV,
  VIBE64_AGENT_ENV_COMMAND_TOKEN_ENV,
  createAgentEnvCommandService,
  prepareAgentEnvCommand
} from "../../packages/vibe64-terminals/src/server/agentEnvCommand.js";
import { NO_STAGING_ENVIRONMENT } from "../../packages/vibe64-terminals/src/server/stagingEnvironment.js";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { NO_SAVED_ENV_VALUE_LINKS } from "../../packages/vibe64-terminals/src/server/savedEnvValueLinks.js";
import { currentProjectRequestContext, runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { runCollecting as runWithInput } from "./childInputTestHelpers.js";
import { endedRequest, openRequest, withSessionRequests } from "../fixtures/agentEnvRequests.js";
import { AGENT_ENV_CONTROL_TIMEOUT_MS, agentEnvWrapperSource } from "../../packages/vibe64-execution/src/server/runtime/agentEnvWrapperSource.js";

const {
  AGENT_ENV_COMMAND_NAME,
  VIBE64_AGENT_ENV_COMMAND_CONTRACT_VERSION_ENV,
  VIBE64_AGENT_ENV_COMMAND_SESSION_ID_ENV
} = __testables;

function createProjectService({
  records = []
} = {}) {
  const state = {
    contexts: [],
    currentProject: {
      projectRoot: "/srv/projects/demo",
      slug: "demo"
    },
    records: [...records],
    saves: []
  };
  return withSessionRequests({
    state,
    async readCurrentProject() {
      return state.currentProject;
    },
    async readEnv(input = {}) {
      assert.equal(input.environment, "dev");
      return {
        env: {
          records: state.records
        },
        ok: true
      };
    },
    async runInProjectContext(slug, operation) {
      state.contexts.push(slug);
      return operation();
    },
    async saveEnvUserValues(input = {}) {
      state.saves.push(input);
      for (const [key, value] of Object.entries(input.values || {})) {
        state.records = state.records.filter((record) => record.key !== key);
        if (value.remove !== true) {
          state.records.push({
            editable: true,
            key,
            owner: "user",
            requiredFor: [],
            scope: "dev",
            secret: value.secret === true,
            source: "user",
            value: value.value,
            valuePresent: String(value.value ?? "").length > 0
          });
        }
      }
      return {
        env: {
          records: state.records
        },
        ok: true
      };
    }
  });
}

function createStagingProvider({
  staging = null,
  records = []
} = {}) {
  const state = {
    stagingStatusReads: [],
    reads: [],
    records: [...records],
    removes: [],
    sets: []
  };
  return {
    state,
    isUserValueRecord(record = null) {
      return record?.source === "user_override";
    },
    async readStagingStatus(input = {}) {
      state.stagingStatusReads.push(input);
      return { staging, ok: true };
    },
    async readRecords(input = {}) {
      state.reads.push(input);
      return {
        ok: true,
        records: state.records
      };
    },
    async removeVariable(input = {}) {
      state.removes.push(input);
      state.records = state.records.filter((record) => record.key !== input.key);
      return {
        ok: true
      };
    },
    async setVariable(input = {}) {
      state.sets.push(input);
      state.records = [
        ...state.records.filter((record) => record.key !== input.key),
        {
          editable: true,
          key: input.key,
          owner: "user",
          requiredFor: [],
          scope: "staging",
          secret: input.secret === true,
          source: "user_override",
          value: input.secret ? "********" : input.value,
          valuePresent: String(input.value ?? "").length > 0
        }
      ];
      return {
        ok: true
      };
    }
  };
}

test("agent Env status reports both scopes without exposing values", async () => {
  const project = createProjectService({
    records: [{
      editable: true,
      key: "PUBLIC_ORIGIN",
      owner: "user",
      requiredFor: ["server"],
      scope: "dev",
      secret: false,
      source: "user",
      value: "https://development.example.test",
      valuePresent: true
    }]
  });
  const staging = createStagingProvider({
    records: [{
      editable: true,
      key: "API_TOKEN",
      owner: "user",
      requiredFor: ["staging-publish"],
      scope: "staging",
      secret: true,
      source: "user_override",
      value: "********",
      valuePresent: true
    }]
  });
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: staging,
    savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    project
  });
  await command.bindSession("status-session");

  const result = await command.run({
    args: ["status", "all", "--json"],
    sessionId: "status-session"
  });
  const payload = JSON.parse(result.stdout);

  assert.equal(result.ok, true);
  assert.equal(payload.scopes.development.records[0].key, "PUBLIC_ORIGIN");
  assert.equal(payload.scopes.staging.records[0].key, "API_TOKEN");
  assert.equal(payload.scopes.staging.records[0].secret, true);
  assert.equal(payload.scopes.staging.records[0].state, "configured");
  assert.equal(payload.scopes.staging.records[0].stored, true);
  assert.equal(Object.hasOwn(payload.scopes.development.records[0], "value"), false);
  assert.equal(Object.hasOwn(payload.scopes.staging.records[0], "value"), false);
  assert.doesNotMatch(result.stdout, /development\.example\.test/u);
  assert.doesNotMatch(result.stdout, /\*\*\*\*\*\*\*\*/u);
  assert.deepEqual(project.state.contexts, ["demo"]);

  const help = await command.run({ args: ["--help"], sessionId: "status-session" });
  assert.match(help.stdout, /--secret marks the value as a secret/u);
  assert.match(help.stdout, /keys\nwhose names look secret .* become secrets automatically/u);
  assert.match(help.stdout, /pipe\nit to env set <scope> <KEY> --secret\. Never write it into the generated \.env/u);
});

test("agent Env persists and reports empty development and staging values", async () => {
  const project = createProjectService();
  const staging = createStagingProvider();
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: staging,
    savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    project
  });
  await command.bindSession("empty-session");

  const development = await command.run({
    args: ["set", "development", "EMPTY_SECRET", "--secret", "--json"],
    sessionId: "empty-session",
    stdin: ""
  });
  const stagingResult = await command.run({
    args: ["set", "staging", "EMPTY_PLAIN", "--json"],
    sessionId: "empty-session",
    stdin: ""
  });
  const status = await command.run({
    args: ["status", "all", "--json"],
    sessionId: "empty-session"
  });
  const removedStaging = await command.run({
    args: ["remove", "staging", "EMPTY_PLAIN", "--json"],
    sessionId: "empty-session"
  });
  const developmentPayload = JSON.parse(development.stdout);
  const stagingPayload = JSON.parse(stagingResult.stdout);
  const statusPayload = JSON.parse(status.stdout);
  const removedStagingPayload = JSON.parse(removedStaging.stdout);

  assert.equal(development.ok, true);
  assert.equal(developmentPayload.created, true);
  assert.equal(developmentPayload.empty, true);
  assert.equal(stagingResult.ok, true);
  assert.equal(stagingPayload.created, true);
  assert.equal(stagingPayload.empty, true);
  assert.deepEqual(project.state.saves[0].values, {
    EMPTY_SECRET: {
      secret: true,
      value: ""
    }
  });
  assert.deepEqual(staging.state.sets, [{
    actor: null,
    key: "EMPTY_PLAIN",
    projectSlug: "demo",
    secret: false,
    value: ""
  }]);
  assert.equal(removedStagingPayload.changed, true);
  assert.deepEqual(staging.state.removes, [{
    actor: null,
    key: "EMPTY_PLAIN",
    projectSlug: "demo"
  }]);
  assert.deepEqual(statusPayload.scopes.development.records[0], {
    configured: false,
    editable: true,
    key: "EMPTY_SECRET",
    missing: true,
    owner: "user",
    requiredFor: [],
    scope: "development",
    secret: true,
    source: "user",
    state: "empty",
    stored: true
  });
  assert.equal(statusPayload.scopes.staging.records[0].state, "empty");
  assert.equal(statusPayload.scopes.staging.records[0].stored, true);
});

test("agent Env creates development values through the project service and never echoes them", async () => {
  const project = createProjectService({
    records: [{
      editable: true,
      key: "API_TOKEN",
      owner: "user",
      requiredFor: ["server"],
      scope: "dev",
      secret: true,
      source: "genesis-stack:app:api",
      value: "",
      valuePresent: false
    }]
  });
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: NO_STAGING_ENVIRONMENT, savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    project
  });
  await command.bindSession("development-session");
  const secretValue = "private-development-value";

  const result = await command.run({
    args: ["set", "development", "API_TOKEN", "--secret"],
    sessionId: "development-session",
    stdin: secretValue
  });

  assert.equal(result.ok, true);
  assert.match(result.stdout, /Created development Env API_TOKEN/u);
  assert.match(result.stdout, /outside Git/u);
  assert.doesNotMatch(result.stdout, new RegExp(secretValue, "u"));
  assert.deepEqual(project.state.saves, [{
    environment: "dev",
    sessionId: "development-session",
    values: {
      API_TOKEN: {
        secret: true,
        value: secretValue
      }
    }
  }]);
});

test("agent Env drops one final line ending from stdin and keeps every other character", async () => {
  const project = createProjectService();
  const staging = createStagingProvider();
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: staging,
    savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    project
  });
  await command.bindSession("line-ending-session");
  const setValue = (scope, key, stdin) => command.run({
    args: ["set", scope, key, "--json"],
    sessionId: "line-ending-session",
    stdin
  });
  const cases = [
    // `echo "$KEY" |`: the newline echo adds is not part of the key.
    ["ECHOED", "provider-api-key-0123456789\n", "provider-api-key-0123456789"],
    // `printf '%s' "$KEY" |`: no line ending, nothing dropped.
    ["PRINTED", "exact-value", "exact-value"],
    // A value that really ends with a line break arrives with two and keeps one.
    ["DOUBLED", "-----END KEY-----\n\n", "-----END KEY-----\n"],
    ["WINDOWS", "crlf-value\r\n", "crlf-value"],
    ["SPACED", "  inner  spaces\tand tab \n", "  inner  spaces\tand tab "],
    ["MULTILINE", "first\nsecond\n", "first\nsecond"],
    ["LONE_CR", "carriage\r", "carriage\r"]
  ];

  for (const [key, stdin, stored] of cases) {
    const result = await setValue("development", key, stdin);
    assert.equal(result.ok, true, key);
    assert.deepEqual(project.state.saves.at(-1).values, { [key]: { value: stored } }, key);
  }

  const echoedEmpty = await setValue("development", "ECHOED_EMPTY", "\n");
  assert.equal(JSON.parse(echoedEmpty.stdout).empty, true);
  assert.equal(project.state.saves.at(-1).values.ECHOED_EMPTY.value, "");

  const stagingResult = await setValue("staging", "TOGETHER_API_KEY", "together-key\n");
  assert.equal(JSON.parse(stagingResult.stdout).empty, false);
  assert.equal(staging.state.sets.at(-1).value, "together-key");
  assert.equal(staging.state.sets.at(-1).secret, true);
  await setValue("staging", "STAGING_DOUBLED", "pem\n\n");
  assert.equal(staging.state.sets.at(-1).value, "pem\n");
});

test("agent Env staging writes use only the host staging provider", async () => {
  const project = createProjectService();
  const staging = createStagingProvider();
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: staging,
    savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    project
  });
  // The person whose request the session's AI works on reaches the host with each change.
  const actor = { role: "member", username: "teammate" };
  await command.bindSession("staging-session");
  project.requests.set("staging-session", openRequest(actor));
  const secretValue = "private-staging-value";

  const result = await command.run({
    args: ["set", "staging", "DEPLOY_TOKEN", "--json"],
    sessionId: "staging-session",
    stdin: secretValue
  });
  const payload = JSON.parse(result.stdout);

  assert.equal(payload.scope, "staging");
  assert.equal(payload.key, "DEPLOY_TOKEN");
  assert.equal(payload.created, true);
  assert.equal(payload.secret, true);
  assert.equal(Object.hasOwn(payload, "value"), false);
  assert.deepEqual(staging.state.sets, [{
    actor,
    key: "DEPLOY_TOKEN",
    projectSlug: "demo",
    secret: true,
    value: secretValue
  }]);
  assert.deepEqual(project.state.saves, []);
  assert.deepEqual(project.state.contexts, ["demo"]);
  assert.deepEqual(staging.state.reads, [{ projectSlug: "demo" }]);
  assert.doesNotMatch(result.stdout, new RegExp(secretValue, "u"));

  const removed = await command.run({ args: ["remove", "staging", "DEPLOY_TOKEN"], sessionId: "staging-session" });
  assert.equal(removed.exitCode, 0);
  assert.deepEqual(staging.state.removes, [{ actor, key: "DEPLOY_TOKEN", projectSlug: "demo" }]);

  // A host's refusal of that person reaches the agent as the host worded it.
  staging.setVariable = async () => ({ ok: false, code: "vibe64_owner_required", error: "Only the owner changes staging values here." });
  const refused = await command.run({
    args: ["set", "staging", "DEPLOY_TOKEN"],
    sessionId: "staging-session",
    stdin: secretValue
  });
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.code, "vibe64_owner_required");
  assert.equal(refused.stderr, "Only the owner changes staging values here.\n");
  assert.doesNotMatch(`${refused.stdout || ""}${refused.stderr}`, new RegExp(secretValue, "u"));
});

test("agent Env refuses system-managed values and unavailable staging writes", async () => {
  const project = createProjectService({
    records: [{
      editable: false,
      key: "DATABASE_URL",
      owner: "system",
      requiredFor: [],
      scope: "dev",
      secret: true,
      source: "vibe64-host:managed-resource",
      value: "********",
      valuePresent: true
    }]
  });
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: NO_STAGING_ENVIRONMENT, savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    project
  });
  await command.bindSession("guard-session");

  const managed = await command.run({
    args: ["set", "development", "DATABASE_URL"],
    sessionId: "guard-session",
    stdin: "attempted-override"
  });
  const staging = await command.run({
    args: ["set", "staging", "API_TOKEN"],
    sessionId: "guard-session",
    stdin: "attempted-staging"
  });

  assert.equal(managed.ok, false);
  assert.equal(managed.code, "vibe64_agent_env_command_managed_value");
  assert.doesNotMatch(managed.stderr, /attempted-override/u);
  assert.equal(staging.ok, false);
  assert.equal(staging.code, "vibe64_agent_env_command_staging_unavailable");
  assert.doesNotMatch(staging.stderr, /attempted-staging/u);
  // Without a host's Production Env, production writes say so; prod is no scope; production is never read back.
  const production = await command.run({ args: ["set", "production", "API_TOKEN"], sessionId: "guard-session", stdin: "attempted-production" });
  assert.equal(production.ok, false);
  assert.equal(production.code, "vibe64_agent_env_command_production_unavailable");
  assert.doesNotMatch(production.stderr, /attempted-production/u);
  const prod = await command.run({ args: ["status", "prod"], sessionId: "guard-session" });
  assert.equal(prod.exitCode, 2);
  assert.equal(prod.code, "vibe64_agent_env_command_usage");
  assert.equal(prod.stderr.split("\n")[0], "Status accepts only an optional development, staging, production or all scope.");
  const read = await command.run({ args: ["get", "production", "API_TOKEN"], sessionId: "guard-session" });
  assert.equal(read.exitCode, 2);
  assert.equal(read.code, "vibe64_agent_env_command_production_unreadable");
  assert.deepEqual(project.state.saves, []);
});

// The time a host's provider says a secret was set, in a provider-held record.
const PROVIDER_SET_AT = "2026-12-01T00:00:00.000Z";

/** A host's Production Env; `heldBy: "provider"` keeps its secrets at the provider (no copy), as a host may. */
function createProductionProvider({ records = [], refuse = null, heldBy = null } = {}) {
  const state = { reads: [], records: [...records], removes: [], sets: [] };
  const atProvider = (secret) => heldBy === "provider" && secret === true;
  return {
    state,
    async readRecords(input = {}) {
      state.reads.push(input);
      // A value a host wrongly answered is still never printed.
      return { ok: true, records: state.records.map((record) => ({ ...record, value: "host-answered-production-value" })) };
    },
    async removeVariable(input = {}) {
      if (refuse) return refuse;
      state.removes.push(input);
      const held = state.records.find((record) => record.key === input.key);
      state.records = state.records.filter((record) => record.key !== input.key);
      return { ok: true, ...(held?.source === "provider" ? { source: "provider" } : {}) };
    },
    async setVariable(input = {}) {
      if (refuse) return refuse;
      state.sets.push(input);
      state.records = [...state.records.filter((record) => record.key !== input.key), {
        change: atProvider(input.secret) ? "set" : "added",
        editable: true,
        key: input.key,
        owner: "user",
        secret: input.secret === true,
        services: input.services || ["web"],
        source: atProvider(input.secret) ? "provider" : "production_env",
        ...(atProvider(input.secret) ? { setAt: PROVIDER_SET_AT } : {}),
        valuePresent: true
      }];
      return { ok: true, ...(atProvider(input.secret) ? { source: "provider" } : {}) };
    }
  };
}

test("agent Env production writes reach the host's Production Env by stdin alone, and never print a value", async () => {
  const project = createProjectService();
  const productionEnvironmentProvider = createProductionProvider();
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: NO_STAGING_ENVIRONMENT, savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    productionEnvironmentProvider, project
  });
  const actor = { id: 7, role: "owner" };
  await command.bindSession("production-session");
  project.requests.set("production-session", openRequest(actor));
  const generated = "generated-production-secret-0123456789";

  const secret = await command.run({
    args: ["set", "production", "APP_KEY", "--secret"],
    sessionId: "production-session",
    stdin: `${generated}\n`
  });
  const plain = await command.run({
    args: ["set", "production", "PUBLIC_ORIGIN", "--services=web,worker", "--json"],
    sessionId: "production-session",
    stdin: "https://example.test"
  });
  const status = await command.run({ args: ["status", "production", "--json"], sessionId: "production-session" });
  const all = await command.run({ args: ["status", "all"], sessionId: "production-session" });
  const removed = await command.run({ args: ["remove", "production", "PUBLIC_ORIGIN"], sessionId: "production-session" });

  assert.equal(secret.ok, true);
  assert.match(secret.stdout, /Created production Env APP_KEY\.\nStored by Vibe64 outside Git; the value was not printed\.\n/u);
  assert.match(secret.stdout, /reaches Production only when the person deploys to production; the Production page's Plan lists the change/u);
  assert.equal(plain.ok, true);
  assert.deepEqual(productionEnvironmentProvider.state.sets, [
    { actor, key: "APP_KEY", projectSlug: "demo", secret: true, services: null, sessionId: "production-session", value: generated },
    { actor, key: "PUBLIC_ORIGIN", projectSlug: "demo", secret: false, services: ["web", "worker"], sessionId: "production-session",
      value: "https://example.test" }
  ]);
  const records = JSON.parse(status.stdout).scopes.production.records;
  assert.deepEqual(records.map((record) => [record.key, record.secret, record.services, record.change]), [
    ["APP_KEY", true, ["web"], "added"],
    ["PUBLIC_ORIGIN", false, ["web", "worker"], "added"]
  ]);
  assert.equal(records.some((record) => Object.hasOwn(record, "value")), false);
  assert.match(all.stdout, /Production Env:\n {2}APP_KEY — configured, secret, editable, goes to web, added since the last Deploy to production/u);
  assert.match(removed.stdout, /Removed production Env PUBLIC_ORIGIN\./u);
  assert.deepEqual(productionEnvironmentProvider.state.removes, [
    { actor, key: "PUBLIC_ORIGIN", projectSlug: "demo", sessionId: "production-session" }
  ]);
  for (const result of [secret, plain, status, all, removed]) {
    assert.doesNotMatch(`${result.stdout}${result.stderr || ""}`, /generated-production-secret|host-answered-production-value|example\.test/u);
  }
  assert.ok(productionEnvironmentProvider.state.reads.length > 0);
  for (const read of productionEnvironmentProvider.state.reads) assert.deepEqual([read.actor, read.projectSlug], [actor, "demo"]);
});

// 078-1, 111-1: the command acts for the person whose request the session's AI works on, read for each command, never
// the person whose request prepared the session's commands (an engine keeps those while it is healthy).
test("agent Env commands act for the person whose open request the AI works on, never whoever prepared the session's commands", async () => {
  const project = createProjectService();
  const OWNER = { id: 1, role: "owner", username: "kim" };
  const MEMBER = { id: 2, role: "member", username: "geoff" };
  const owner = { ok: false, code: "vibe64_owner_required", error: "Only the workspace owner can change the Production Env." };
  // The host's own check, as a host makes it: only the owner changes the Production Env.
  const production = createProductionProvider();
  const productionEnvironmentProvider = {
    ...production,
    setVariable: (input) => input.actor?.role === "owner" ? production.setVariable(input) : owner,
    removeVariable: (input) => input.actor?.role === "owner" ? production.removeVariable(input) : owner
  };
  const staging = createStagingProvider();
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: staging, savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS, productionEnvironmentProvider, project
  });
  // The owner's request prepared the session's commands.
  await runWithProjectRequestContext({ slug: "demo", vibe64User: OWNER }, () => command.bindSession("shared-session"));
  const set = () => command.run({ args: ["set", "production", "APP_KEY", "--secret"], sessionId: "shared-session",
    stdin: "generated-0123456789" });

  project.requests.set("shared-session", openRequest(MEMBER));
  const byMember = await set();
  assert.equal(byMember.ok, false);
  assert.equal(byMember.code, "vibe64_owner_required");
  await command.run({ args: ["set", "staging", "DEPLOY_TOKEN"], sessionId: "shared-session", stdin: "member-value" });
  assert.deepEqual(staging.state.sets.map((one) => one.actor), [MEMBER]);

  project.requests.set("shared-session", endedRequest(OWNER));
  assert.equal((await set()).code, "vibe64_owner_required", "an ended request acts for no one");
  project.requests.delete("shared-session");
  assert.equal((await set()).code, "vibe64_owner_required", "no request, no person");
  assert.deepEqual(production.state.sets, []);

  project.requests.set("shared-session", openRequest(OWNER));
  assert.equal((await set()).ok, true);
  assert.deepEqual(production.state.sets.map((one) => one.actor), [OWNER]);
});

// F-R5: a session used only through its AI terminal has no open request. Its command then acts for the person who made
// the session, by the editor's trusted record created_by, as the host resolves them now: the owner's own session keeps
// changing Staging and Production, a member's session gets only the member's permissions, and a session with no such
// record, one whose maker is no longer a member, one whose last request someone else sent, and a created_by the session
// wrote in its own folder get nobody.
test("with no request open, agent Env commands act for the session's maker by its trusted record, never one the session wrote", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-env-maker-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const OWNER = { id: 1, role: "owner", username: "kim" };
  const MEMBER = { id: 2, role: "member", username: "geoff" };
  const members = new Map([[OWNER.username, OWNER], [MEMBER.username, MEMBER]]);
  const resolved = [];
  // The host's resolution of a person now: one who is no longer a member is refused.
  const resolvePerson = async (person) => {
    resolved.push(person?.username);
    const member = members.get(person?.username);
    if (!member) throw Object.assign(new Error("No longer a member."), { code: "vibe64_assistant_actor_unavailable" });
    return member;
  };
  const refusal = { ok: false, code: "vibe64_owner_required", error: "Only the workspace owner can change it." };
  const production = createProductionProvider();
  const staging = createStagingProvider();
  const ownerOnly = (change) => (input) => input.actor?.role === "owner" ? change(input) : refusal;
  // A store that keeps trusted records in the editor's private state, as a managed host's projects do, and one that
  // keeps none (its runtime root is below no state root's projects folder), whose records its sessions write.
  const store = createVibe64SessionStore({ projectContextRoot: path.join(root, "state", "projects", "demo"),
    projectRuntimeRoot: path.join(root, "state", "projects", "demo") });
  const loose = createVibe64SessionStore({ projectContextRoot: path.join(root, "loose"), projectRuntimeRoot: path.join(root, "loose") });
  const project = createProjectService();
  project.createSessionStore = async ({ sessionId }) => (sessionId === "loose-made" ? loose : store);
  const command = createAgentEnvCommandService({
    logger: silentLogger,
    productionEnvironmentProvider: { ...production, setVariable: ownerOnly(production.setVariable),
      removeVariable: ownerOnly(production.removeVariable) },
    project,
    resolvePerson,
    savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    stagingEnvironmentProvider: { ...staging, setVariable: ownerOnly(staging.setVariable), removeVariable: ownerOnly(staging.removeVariable) }
  });
  for (const id of ["owner-made", "member-made", "gone-made", "unrecorded", "planted"]) {
    await store.createSession({ runtimeKind: "genesis", sessionId: id });
  }
  await loose.createSession({ runtimeKind: "genesis", sessionId: "loose-made" });
  await store.writeMetadataValue("owner-made", "created_by", "kim");
  await store.writeMetadataValue("member-made", "created_by", "geoff");
  await store.writeMetadataValue("gone-made", "created_by", "ann");
  // What a session's AI can write: its own metadata folder.
  await mkdir(store.paths("planted").metadataRoot, { recursive: true });
  await writeFile(path.join(store.paths("planted").metadataRoot, "created_by"), "kim\n");
  await loose.writeMetadataValue("loose-made", "created_by", "kim");
  const set = async (sessionId, scope) => {
    await command.bindSession(sessionId);
    return command.run({ args: ["set", scope, "API_KEY", "--secret"], sessionId, stdin: "generated-0123456789" });
  };

  for (const scope of ["staging", "production"]) {
    const owned = await set("owner-made", scope);
    assert.equal(owned.ok, true, `${scope}: ${owned.stderr}`);
  }
  assert.deepEqual(production.state.sets.map((one) => one.actor), [OWNER]);
  assert.deepEqual(staging.state.sets.map((one) => one.actor), [OWNER]);
  for (const sessionId of ["member-made", "gone-made", "unrecorded", "planted", "loose-made"]) {
    for (const scope of ["staging", "production"]) {
      assert.equal((await set(sessionId, scope)).code, "vibe64_owner_required", `${sessionId} ${scope}`);
    }
  }
  assert.deepEqual(new Set(resolved), new Set(["kim", "geoff", "ann"]), "only a trusted record's maker is resolved");

  // The owner's session whose last request a member sent: that request's work may still run, so it acts for nobody.
  await store.writeMetadataValue("owner-made", "assistant_routing_request", JSON.stringify(endedRequest(MEMBER)));
  assert.equal((await set("owner-made", "production")).code, "vibe64_owner_required");
  await store.writeMetadataValue("owner-made", "assistant_routing_request", JSON.stringify(endedRequest(OWNER)));
  assert.equal((await set("owner-made", "production")).ok, true);
  // An open request still acts for its sender, whoever made the session.
  await store.writeMetadataValue("owner-made", "assistant_routing_request", JSON.stringify(openRequest(MEMBER)));
  assert.equal((await set("owner-made", "production")).code, "vibe64_owner_required");
  assert.deepEqual(production.state.sets.map((one) => one.actor), [OWNER, OWNER]);
  assert.deepEqual(staging.state.sets.map((one) => one.actor), [OWNER]);
});

test("agent Env production secrets a host keeps at its provider are set there by stdin alone, listed with their set time, removed there, and never printed", async () => {
  const project = createProjectService();
  const productionEnvironmentProvider = createProductionProvider({ heldBy: "provider" });
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: NO_STAGING_ENVIRONMENT, savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    productionEnvironmentProvider, project
  });
  const actor = { id: 7, role: "owner" };
  await command.bindSession("provider-session");
  project.requests.set("provider-session", openRequest(actor));
  const run = (args, stdin = "") => command.run({ args, sessionId: "provider-session", stdin });
  const generated = "generated-provider-secret-0123456789";

  const secret = await run(["set", "production", "APP_KEY", "--secret"], `${generated}\n`);
  assert.equal(secret.ok, true);
  assert.match(secret.stdout, /^Set Production secret APP_KEY at the provider: Vibe64 keeps no copy, and the value was not printed\.\n/u);
  assert.match(secret.stdout, /reaches Production only when the person deploys to production/u);
  const again = await run(["set", "production", "APP_KEY", "--secret", "--services=web,worker", "--json"], "generated-provider-secret-again");
  assert.deepEqual(productionEnvironmentProvider.state.sets.map((one) => one.services), [null, ["web", "worker"]], "a secret's services go to the host as a plain setting's do");
  assert.equal(JSON.parse(again.stdout).heldBy, "provider");
  const plain = await run(["set", "production", "PUBLIC_ORIGIN", "--json"], "https://example.test");
  assert.equal(Object.hasOwn(JSON.parse(plain.stdout), "heldBy"), false, "a plain entry stays the host's");

  const records = JSON.parse((await run(["status", "production", "--json"])).stdout).scopes.production.records;
  assert.deepEqual(records.map((record) => [record.key, record.source, record.setAt ?? null]), [
    ["APP_KEY", "provider", PROVIDER_SET_AT], ["PUBLIC_ORIGIN", "production_env", null]
  ]);
  const all = await run(["status", "all"]);
  assert.match(all.stdout, new RegExp(`Production Env:\n {2}APP_KEY — configured, secret, editable, held by the provider, goes to web, worker, set ${PROVIDER_SET_AT}, set since the last Deploy to production`, "u"));
  const removed = await run(["remove", "production", "APP_KEY"]);
  assert.match(removed.stdout, /^Removed Production secret APP_KEY at the provider\.\n/u);
  for (const result of [secret, again, plain, all, removed]) {
    assert.doesNotMatch(`${result.stdout}${result.stderr || ""}`, /generated-provider-secret|host-answered-production-value/u);
  }
});

test("agent Env never reads production back, takes values on stdin only and reports the host's refusal", async () => {
  const project = createProjectService();
  const productionEnvironmentProvider = createProductionProvider();
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: NO_STAGING_ENVIRONMENT, savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    productionEnvironmentProvider, project
  });
  await command.bindSession("guard-production");
  const run = (args, stdin = "") => command.run({ args, sessionId: "guard-production", stdin });

  for (const args of [["get", "production", "APP_KEY"], ["export", "production"]]) {
    const refused = await run(args);
    assert.equal(refused.exitCode, 2);
    assert.equal(refused.code, "vibe64_agent_env_command_production_unreadable");
    assert.match(refused.stderr, /Production values are never read back/u);
  }
  // A value given as an argument is refused before anything is read or written, for every scope.
  for (const args of [["set", "production", "APP_KEY", "--secret=argument-production-value"],
    ["set", "production", "APP_KEY", "argument-production-value"],
    ["set", "development", "APP_KEY", "--value=argument-production-value"]]) {
    const refused = await run(args);
    assert.equal(refused.exitCode, 2);
    assert.equal(refused.code, "vibe64_agent_env_command_usage");
    assert.match(refused.stderr, /^A value goes in on stdin only, never as an argument/u);
    assert.doesNotMatch(refused.stderr, /argument-production-value/u);
  }
  const empty = await run(["set", "production", "APP_KEY", "--secret"], "\n");
  assert.equal(empty.code, "vibe64_agent_env_command_production_secret_empty");
  for (const [args, stdin] of [[["set", "development", "APP_KEY", "--services=web"], "value"],
    [["set", "production", "APP_KEY", "--services="], "value"], [["link", "production", "APP_KEY", "saved", "field"], ""]]) {
    const refused = await run(args, stdin);
    assert.equal(refused.exitCode, 2, args.join(" "));
    assert.equal(refused.code, "vibe64_agent_env_command_usage");
  }
  assert.deepEqual(productionEnvironmentProvider.state.sets, []);
  assert.deepEqual(project.state.saves, []);

  const owner = "Only the workspace owner can change the Production Env: the people who may deploy to production.";
  const memberCommand = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: NO_STAGING_ENVIRONMENT, savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    productionEnvironmentProvider: createProductionProvider({ refuse: { ok: false, code: "vibe64_owner_required", error: owner } }),
    project
  });
  await memberCommand.bindSession("member-production");
  const refused = await memberCommand.run({ args: ["set", "production", "APP_KEY", "--secret"], sessionId: "member-production",
    stdin: "member-production-value" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "vibe64_owner_required");
  assert.equal(refused.stderr, `${owner}\n`);
});

test("every agent Env operation refuses an option, argument, stdin or request field it doesn't read, and a missing argument, through the helpers' one refusal once the session's binding is checked, naming what it takes, and changes nothing", async () => {
  const project = createProjectService({
    records: [{
      editable: true, key: "OLD_VALUE", owner: "user", requiredFor: [], scope: "dev", secret: false, source: "user",
      value: "old", valuePresent: true
    }]
  });
  const productionEnvironmentProvider = createProductionProvider();
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: NO_STAGING_ENVIRONMENT, savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    productionEnvironmentProvider, project
  });
  await command.bindSession("unread-session");
  const run = (args, stdin = "") => command.run({ args, sessionId: "unread-session", stdin });
  const first = (result) => result.stderr.split("\n")[0];

  // What an operation doesn't read: a misspelt option among them, named without what follows its =, and an extra
  // argument or stdin by what it is, never its text; each through refuseUnreadFields, as every helper command.
  for (const [args, stdin, words] of [
    [["set", "development", "APP_KEY", "--secrt"], "kept-private", "env set does not read --secrt: nothing changed. It takes "
      + "<development|staging|production>, <KEY>, --secret, --services=, --json, stdin."],
    [["set", "production", "APP_KEY", "--service=web"], "kept-private", "env set does not read --service=: nothing changed."],
    [["status", "development", "--secret"], "", "env status does not read --secret: nothing changed. It takes "
      + "<development|staging|production|all>, --json."],
    [["remove", "development", "OLD_VALUE", "kept-private"], "", "env remove does not read an argument after <KEY>: nothing "
      + "changed. It takes <development|staging|production>, <KEY>, --json."],
    [["remove", "development", "OLD_VALUE"], "kept-private", "env remove does not read stdin: nothing changed."],
    [["saved", "kept-private", "kept-private"], "", "env saved does not read 2 arguments after saved: nothing changed. It "
      + "takes --json."],
    [["export", "staging", "--all"], "", "env export does not read --all: nothing changed. It takes staging, --json."]
  ]) {
    const refused = await run(args, stdin);
    assert.deepEqual([refused.ok, refused.exitCode, refused.code], [false, 2, "vibe64_command_input_unread"], args.join(" "));
    assert.ok(first(refused).startsWith(words), `${args.join(" ")}: ${first(refused)}`);
    assert.doesNotMatch(refused.stderr + refused.error + JSON.stringify(refused), /kept-private|=web/u);
  }
  // A missing or empty argument, named among what the operation takes.
  for (const [args, words] of [
    [["set", "development"], "env set needs <KEY>: nothing changed. It takes <development|staging|production>, <KEY>"],
    [["remove"], "env remove needs <development|staging|production>, <KEY>: nothing changed."],
    [["link", "development", "API_KEY", "saved-id"], "env link needs <field-id>: nothing changed."],
    [["get", "staging", ""], "env get needs <KEY>: nothing changed. It takes staging, <KEY>, --json."]
  ]) {
    const refused = await run(args, args[0] === "set" ? "value" : "");
    assert.deepEqual([refused.ok, refused.exitCode, refused.code], [false, 2, "vibe64_command_input_missing"], args.join(" "));
    assert.ok(first(refused).includes(words), `${args.join(" ")}: ${first(refused)}`);
  }
  // A request field the command doesn't read: a value sent as `value` instead of on stdin is refused, not saved empty.
  const misnamed = await command.run({ args: ["set", "development", "APP_KEY"], sessionId: "unread-session", value: "kept-private" });
  assert.deepEqual([misnamed.ok, misnamed.code], [false, "vibe64_command_input_unread"]);
  assert.equal(misnamed.error, "env does not read value: nothing changed. It takes args, stdin.");
  // Only once the session's binding is checked: a session the command isn't bound to hears that, not what it sent.
  for (const request of [{ args: ["set", "development", "APP_KEY", "--secrt"], stdin: "kept-private" },
    { args: ["set", "development", "APP_KEY"], value: "kept-private" }, { args: ["remove"] }]) {
    const unbound = await command.run({ ...request, sessionId: "never-bound-session" });
    assert.deepEqual([unbound.ok, unbound.code], [false, "vibe64_agent_env_command_project_binding_missing"],
      JSON.stringify(request.args));
  }
  assert.deepEqual(project.state.saves, [], "nothing changed");
  assert.deepEqual(productionEnvironmentProvider.state.sets, []);
  // What each operation reads still runs.
  assert.equal((await run(["status", "development", "--json"])).exitCode, 0);
  assert.equal((await run(["remove", "development", "OLD_VALUE", "--json"])).exitCode, 0);
});

test("agent Env refuses a stale session binding after the project identity changes", async () => {
  const project = createProjectService();
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: NO_STAGING_ENVIRONMENT, savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    project
  });
  await command.bindSession("stale-session");
  project.state.currentProject = {
    projectRoot: "/srv/projects/recreated-demo",
    slug: "demo"
  };

  const result = await command.run({
    args: ["status", "development"],
    sessionId: "stale-session"
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "vibe64_agent_env_command_project_binding_changed");
});

test("agent Env removes only stored user values", async () => {
  const project = createProjectService({
    records: [{
      editable: true,
      key: "OLD_VALUE",
      owner: "user",
      requiredFor: [],
      scope: "dev",
      secret: false,
      source: "user",
      value: "old",
      valuePresent: true
    }]
  });
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: NO_STAGING_ENVIRONMENT, savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    project
  });
  await command.bindSession("remove-session");

  const removed = await command.run({
    args: ["remove", "development", "OLD_VALUE"],
    sessionId: "remove-session"
  });
  const unchanged = await command.run({
    args: ["remove", "development", "MISSING_VALUE"],
    sessionId: "remove-session"
  });

  assert.match(removed.stdout, /Removed development Env OLD_VALUE/u);
  // A name the Env doesn't store (a misspelt one) is refused, never answered as a removal that changed nothing.
  assert.deepEqual([unchanged.ok, unchanged.exitCode, unchanged.code], [false, 1, "vibe64_agent_env_command_key_not_stored"]);
  assert.equal(unchanged.stderr, "Development Env MISSING_VALUE is not stored, so nothing changed: env remove takes a name the "
    + "development Env stores (vibe64-helper env status development lists them).\n");
  assert.equal(project.state.saves.length, 1);
  assert.deepEqual(project.state.saves[0].values, {
    OLD_VALUE: {
      remove: true
    }
  });
});

test("agent Env wrapper forwards stdin over its authenticated session socket", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-env-command-"));
  const project = createProjectService();
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: NO_STAGING_ENVIRONMENT, savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    project
  });
  const sessionId = "wrapper-session";
  const secretValue = "wrapper-private-value";
  try {
    const prepared = await prepareAgentEnvCommand({
      commandService: command,
      sessionId,
      wrapperHostDir: root
    });

    assert.equal(prepared.ok, true);
    assert.equal((await stat(path.join(root, AGENT_ENV_COMMAND_NAME))).isFile(), true);
    assert.equal(prepared.env[VIBE64_AGENT_ENV_COMMAND_SESSION_ID_ENV], sessionId);
    assert.equal(prepared.env[VIBE64_AGENT_ENV_COMMAND_CONTRACT_VERSION_ENV], "1");
    assert.equal(prepared.env[VIBE64_AGENT_ENV_COMMAND_SOCKET_ENV], prepared.hostSocketPath);
    assert.match(prepared.env[VIBE64_AGENT_ENV_COMMAND_TOKEN_ENV], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);

    await prepareAgentHelperCommand({ env: process.env, wrapperHostDir: root });
    const executed = await runWithInput(path.join(root, "vibe64-helper"), [
      "env",
      "set",
      "development",
      "WRAPPER_TOKEN",
      "--secret"
    ], {
      env: {
        ...process.env,
        ...prepared.env
      },
      input: secretValue
    });

    assert.equal(executed.code, 0);
    assert.match(executed.stdout, /Created development Env WRAPPER_TOKEN/u);
    assert.doesNotMatch(executed.stdout, new RegExp(secretValue, "u"));
    assert.equal(executed.stderr, "");
    assert.equal(project.state.saves[0].values.WRAPPER_TOKEN.value, secretValue);

    const empty = await runWithInput(prepared.hostWrapperPath, [
      "set",
      "development",
      "EMPTY_WRAPPER_VALUE"
    ], {
      env: {
        ...process.env,
        ...prepared.env
      },
      input: ""
    });

    assert.equal(empty.code, 0);
    assert.match(empty.stdout, /Created development Env EMPTY_WRAPPER_VALUE with an empty value/u);
    assert.equal(project.state.saves[1].values.EMPTY_WRAPPER_VALUE.value, "");

    // The shell pipelines an agent writes: echo's newline is dropped, printf '%s' is kept exactly.
    const pipelineEnv = {
      ...process.env,
      ...prepared.env,
      PIPED_VALUE: "piped-value-with-trailing-space "
    };
    const echoed = await runWithInput("sh", [
      "-c",
      "echo \"$PIPED_VALUE\" | \"$0\" env set development ECHOED_VALUE",
      path.join(root, "vibe64-helper")
    ], { env: pipelineEnv });
    const printed = await runWithInput("sh", [
      "-c",
      "printf '%s' \"$PIPED_VALUE\" | \"$0\" env set development PRINTED_VALUE",
      path.join(root, "vibe64-helper")
    ], { env: pipelineEnv });

    assert.equal(echoed.code, 0, echoed.stderr);
    assert.equal(printed.code, 0, printed.stderr);
    assert.equal(project.state.saves[2].values.ECHOED_VALUE.value, "piped-value-with-trailing-space ");
    assert.equal(project.state.saves[3].values.PRINTED_VALUE.value, "piped-value-with-trailing-space ");

    // The editor reads the command in any case, so the wrapper reads the piped value for SET as for set: once it sent
    // none, and the key was saved empty.
    const upper = await runWithInput(prepared.hostWrapperPath, ["SET", "development", "UPPER_VALUE"], {
      env: { ...process.env, ...prepared.env },
      input: "upper-value"
    });
    assert.equal(upper.code, 0, upper.stderr);
    assert.equal(project.state.saves[4].values.UPPER_VALUE.value, "upper-value");
  } finally {
    await command.closeAllForSession(sessionId);
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

test("two projects' sessions of one id each reach only their own project's Env through their own control, and closing one leaves the other's working", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-env-command-projects-"));
  const inProject = (slug, operation) => runWithProjectRequestContext({ slug }, operation);
  const ranIn = [];
  // Each project's Env holds one value named after it; the project service answers for the project its request runs in.
  const project = withSessionRequests({
    async readCurrentProject() {
      const slug = currentProjectRequestContext()?.slug;
      return { projectRoot: `/srv/projects/${slug}`, slug };
    },
    async readEnv() {
      const slug = currentProjectRequestContext()?.slug;
      return {
        env: {
          records: [{
            editable: true, key: `${slug.toUpperCase()}_ONLY`, owner: "user", requiredFor: [], scope: "dev",
            secret: false, source: "user", value: slug, valuePresent: true
          }]
        },
        ok: true
      };
    },
    runInProjectContext(slug, operation) {
      ranIn.push(slug);
      return inProject(slug, operation);
    }
  });
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: NO_STAGING_ENVIRONMENT, savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    project
  });
  // Two projects' sessions started in the same second share an id.
  const sessionId = "same-second-session";
  const prepare = (slug) => inProject(slug, async () => {
    const wrapperHostDir = path.join(root, slug);
    await mkdir(wrapperHostDir);
    return prepareAgentEnvCommand({ commandService: command, sessionId, wrapperHostDir });
  });
  const developmentKeys = async (prepared) => {
    const result = await runWithInput(prepared.hostWrapperPath, ["status", "development", "--json"], {
      env: { ...process.env, ...prepared.env }
    });
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout).scopes.development.records.map((record) => record.key);
  };
  try {
    const shop = await prepare("shop");
    const blog = await prepare("blog");

    assert.deepEqual(await developmentKeys(shop), ["SHOP_ONLY"]);
    assert.deepEqual(await developmentKeys(blog), ["BLOG_ONLY"]);
    await inProject("shop", () => command.closeAllForSession(sessionId));
    assert.deepEqual(await developmentKeys(blog), ["BLOG_ONLY"]);
    assert.deepEqual(ranIn, ["shop", "blog", "blog"]);
  } finally {
    await inProject("shop", () => command.closeAllForSession(sessionId));
    await inProject("blog", () => command.closeAllForSession(sessionId));
    await rm(root, { force: true, recursive: true });
  }
});

test("agent Env preparation repairs one missing cached socket and fences its old generation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-env-command-repair-"));
  const project = createProjectService();
  const command = createAgentEnvCommandService({ logger: silentLogger, stagingEnvironmentProvider: NO_STAGING_ENVIRONMENT, savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    project });
  const sessionId = "env-repair-session";
  try {
    const options = {
      commandService: command,
      sessionId,
      wrapperHostDir: root
    };
    const first = await prepareAgentEnvCommand(options);
    await rm(first.hostSocketPath, { force: true });

    const [left, right] = await Promise.all([
      prepareAgentEnvCommand(options),
      prepareAgentEnvCommand(options)
    ]);

    assert.notEqual(left.controlGenerationId, first.controlGenerationId);
    assert.equal(right.controlGenerationId, left.controlGenerationId);
    assert.equal((await stat(left.hostSocketPath)).isSocket(), true);
    const stale = await runWithInput(first.hostWrapperPath, ["status"], {
      env: {
        ...process.env,
        ...first.env
      }
    });
    assert.notEqual(stale.code, 0);
    assert.match(stale.stderr, /vibe64_agent_control_unavailable/u);
    const current = await runWithInput(left.hostWrapperPath, ["status"], {
      env: {
        ...process.env,
        ...left.env
      }
    });
    assert.equal(current.code, 0);
  } finally {
    await command.closeAllForSession(sessionId);
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

// What a host could hand back, including fields and values the command must never pass on.
function hostedStagingStatus() {
  return {
    addresses: [
      { label: "Vibe64 URL", url: "https://books.example.test" },
      { label: "custom domain", url: "https://books.example.com" }
    ],
    blockers: ["Secret 'Stripe' is not set for staging."],
    environmentValues: { SESSION_SECRET: "host-secret-value" },
    error: "npm ERR! host-build-output",
    latestStagingPublish: { at: "2026-11-06T09:00:05.000Z", error: "host-failure-detail", status: "failed" },
    notes: ["The project owner changes Staging Env on the project's Staging page."],
    records: [
      { generated: true, key: "SESSION_SECRET", requiredFor: [], secret: true, source: "user_override",
        sourceLabel: "generated by Vibe64", value: "host-secret-value", valuePresent: true },
      { key: "PUBLIC_ORIGIN", requiredFor: [], secret: false, source: "user_override",
        sourceLabel: "Staging Env value", value: "https://plain-host-value.example.test", valuePresent: true },
      { key: "STRIPE_KEY", requiredFor: ["server"], secret: true, source: "user_override", valuePresent: false }
    ],
    release: {
      commit: "0123456789abcdef0123456789abcdef01234567",
      stagingPublishedAt: "2026-11-06T09:00:00.000Z",
      environment: { values: { PUBLIC_ORIGIN: "https://plain-host-value.example.test" } },
      id: "20261106_090000z-ab12cd34",
      serveEnvironment: [{ effect: "production (the host's default for Node apps)", key: "NODE_ENV", value: "production-value" }],
      steps: [
        { command: "npm ci", label: "Install", role: "prepare" },
        { command: "npm start", label: "Start", role: "serve" },
        { command: "rm -rf /", label: "Injected", role: "restart" }
      ]
    },
    state: "on-staging"
  };
}

test("agent staging status shows the bound project's staging and never a value", async () => {
  const project = createProjectService();
  const staging = createStagingProvider({ staging: hostedStagingStatus() });
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: staging,
    savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    project
  });
  await command.bindSession("staging-session");

  const human = await command.run({ args: ["staging", "status"], sessionId: "staging-session" });
  const json = await command.run({ args: ["staging", "--json"], sessionId: "staging-session" });
  const payload = JSON.parse(json.stdout);

  assert.equal(human.ok, true);
  assert.equal(human.exitCode, 0);
  assert.match(human.stdout, /^Staging: published$/mu);
  assert.match(human.stdout, /^ {2}https:\/\/books\.example\.com \(custom domain\)$/mu);
  assert.match(human.stdout, /^Current release: 20261106_090000z-ab12cd34$/mu);
  assert.match(human.stdout, /^ {2}Commit: 0123456789abcdef0123456789abcdef01234567$/mu);
  assert.match(human.stdout, /^ {2}Serve \(Start\): npm start$/mu);
  assert.match(human.stdout, /^ {2}Serve NODE_ENV: production \(the host's default for Node apps\)$/mu);
  assert.match(human.stdout, /^Latest publish: failed at 2026-11-06T09:00:05\.000Z$/mu);
  assert.match(human.stdout, /^ {2}SESSION_SECRET — generated, set, secret \(generated by Vibe64\)$/mu);
  assert.match(human.stdout, /^ {2}PUBLIC_ORIGIN — set, plain \(Staging Env value\)$/mu);
  assert.match(human.stdout, /^ {2}STRIPE_KEY — not set, required for server, secret \(user_override\)$/mu);
  assert.match(human.stdout, /^Missing before the next publish:\n {2}Secret 'Stripe' is not set for staging\.$/mu);
  assert.match(human.stdout, /Staging page\.$/mu);
  for (const output of [human.stdout, json.stdout]) {
    for (const leaked of ["host-secret-value", "plain-host-value", "host-build-output", "host-failure-detail",
      "production-value", "rm -rf"]) {
      assert.equal(output.includes(leaked), false, `${leaked} never reaches the agent`);
    }
  }
  assert.deepEqual(Object.keys(payload).sort(),
    ["addresses", "aiAccess", "blockers", "latestStagingPublish", "notes", "ok", "records", "release", "state"]);
  // A host that says nothing about it does not let the session use staging itself.
  assert.deepEqual(payload.aiAccess, { enabled: false, reason: "" });
  assert.match(human.stdout, /^AI access to staging: off$/mu);
  assert.deepEqual(payload.records.map((record) => Object.keys(record).sort())[0],
    ["configured", "generated", "key", "requiredFor", "secret", "source", "sourceLabel"]);
  assert.deepEqual(payload.release.steps.map((step) => step.role), ["prepare", "serve"]);
  assert.deepEqual(Object.keys(payload.release).sort(), ["commit", "id", "serveEnvironment", "stagingPublishedAt", "steps"]);
  assert.deepEqual(payload.release.serveEnvironment.map((entry) => Object.keys(entry).sort()), [["effect", "key"]]);
  // Only the session's bound project is asked for.
  assert.deepEqual(staging.state.stagingStatusReads,
    [{ actor: null, projectSlug: "demo" }, { actor: null, projectSlug: "demo" }]);
  assert.deepEqual(project.state.contexts, ["demo", "demo"]);
  assert.deepEqual(staging.state.sets, []);
  assert.deepEqual(staging.state.removes, []);

  const help = await command.run({ args: ["staging", "--help"], sessionId: "staging-session" });
  assert.match(help.stdout, /vibe64-helper staging status \[--json\]/u);
  assert.match(help.stdout, /never shows a value and changes nothing/u);
  const wrong = await command.run({ args: ["staging", "restart"], sessionId: "staging-session" });
  assert.equal(wrong.exitCode, 2);
  assert.match(wrong.stderr, /staging accepts only status and --json/u);
});

test("agent staging status says plainly when the installation does not publish to staging", async () => {
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: NO_STAGING_ENVIRONMENT, savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    project: createProjectService()
  });
  await command.bindSession("local-session");
  const result = await command.run({ args: ["staging", "status"], sessionId: "local-session" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "vibe64_agent_staging_status_unavailable");
  assert.equal(result.stderr, "This Vibe64 installation does not publish projects.\n");
});

test("vibe64-helper staging status reaches the session's Env command socket", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-staging-command-"));
  const staging = createStagingProvider({ staging: hostedStagingStatus() });
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: staging, savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    project: createProjectService()
  });
  const sessionId = "staging-wrapper-session";
  try {
    const prepared = await prepareAgentEnvCommand({ commandService: command, sessionId, wrapperHostDir: root });
    await prepareAgentHelperCommand({ env: process.env, wrapperHostDir: root });
    const executed = await runWithInput(path.join(root, "vibe64-helper"), ["staging", "status"], {
      env: { ...process.env, ...prepared.env }
    });
    assert.equal(executed.code, 0, executed.stderr);
    assert.match(executed.stdout, /^Staging: published$/mu);
    assert.doesNotMatch(executed.stdout, /host-secret-value/u);
    assert.deepEqual(staging.state.stagingStatusReads, [{ actor: null, projectSlug: "demo" }]);
  } finally {
    await command.closeAllForSession(sessionId);
    await rm(root, { force: true, recursive: true });
  }
});

// A project's tests often blank every *_TOKEN for their children, and a command the agent starts may run with nothing
// but PATH: those children are still the session's, and the control file the server wrote names the same control.
test("the agent Env wrapper reaches its control through the control file when its environment is blanked or gone", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-env-control-file-"));
  const command = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: NO_STAGING_ENVIRONMENT, savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    project: createProjectService({ records: [{
      editable: true, key: "FILE_FALLBACK", owner: "user", requiredFor: [], scope: "dev", secret: false, source: "user",
      value: "x", valuePresent: true
    }] })
  });
  const sessionId = "env-control-file-session";
  try {
    const prepared = await prepareAgentEnvCommand({ commandService: command, sessionId, wrapperHostDir: root });
    const controlFile = path.join(root, "controls", "env.json");
    assert.equal((await stat(controlFile)).mode & 0o777, 0o600, "only the session's own account reads the control file");
    const named = JSON.parse(await readFile(controlFile, "utf8"));
    assert.equal(named.sessionId, sessionId);
    assert.equal(named.socketPath, prepared.hostSocketPath);
    assert.equal(named.token, prepared.env[VIBE64_AGENT_ENV_COMMAND_TOKEN_ENV]);

    const keys = (env) => runWithInput(prepared.hostWrapperPath, ["status", "development", "--json"], { env });
    const blanked = await keys({ ...process.env, ...prepared.env, [VIBE64_AGENT_ENV_COMMAND_TOKEN_ENV]: "" });
    assert.equal(blanked.code, 0, blanked.stderr);
    assert.deepEqual(JSON.parse(blanked.stdout).scopes.development.records.map((record) => record.key), ["FILE_FALLBACK"]);
    const bare = await keys({ PATH: process.env.PATH });
    assert.equal(bare.code, 0, bare.stderr);
    assert.deepEqual(JSON.parse(bare.stdout).scopes.development.records.map((record) => record.key), ["FILE_FALLBACK"]);

    // With no file and no environment the control is unavailable.
    await rm(controlFile);
    const refused = await keys({ PATH: process.env.PATH });
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /^vibe64_agent_control_unavailable: Managed Env control identity is unavailable\./u);
  } finally {
    await command.closeAllForSession(sessionId);
    await rm(root, { force: true, recursive: true });
  }
});

// 19 Dec 2026, a hosted Claude session: `vibe64-helper env set production JSKIT_STORAGE_DRIVER` printed "Managed Env
// control is unavailable. Reconnect the assistant." though the control was there and made the change 14 s later (the
// Production Env's history: added at 07:14:13.487): the wrapper gave up after 5 s, while a Production change reads the
// project's saved work from GitHub first, and called its own wait running out "unavailable". It waits for a change
// that long, and a wait that runs out says the outcome is unknown and how to see it, never that the control is gone.
test("the agent Env wrapper waits for a slow change, and a wait that runs out says its outcome is unknown, not that the control is gone", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-env-wrapper-wait-"));
  const socketPath = path.join(root, "control.sock");
  let answer = null;
  const server = createServer((request, response) => {
    request.resume();
    request.once("end", () => {
      if (answer) setTimeout(() => response.end(JSON.stringify(answer)), 150);
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  const wrapper = path.join(root, "vibe64-env");
  const env = {
    ...process.env,
    VIBE64_AGENT_ENV_COMMAND_SOCKET: socketPath,
    VIBE64_AGENT_ENV_COMMAND_SESSION_ID: "slow-session",
    VIBE64_AGENT_ENV_COMMAND_TOKEN: "token",
    VIBE64_AGENT_ENV_COMMAND_GENERATION: "generation",
    VIBE64_AGENT_ENV_COMMAND_CONTRACT_VERSION: "1"
  };
  try {
    assert.ok(AGENT_ENV_CONTROL_TIMEOUT_MS >= 60_000, "a Production change's GitHub read takes longer than 5 s");
    await writeFile(wrapper, agentEnvWrapperSource({ timeoutMs: 100 }));
    await chmod(wrapper, 0o755);
    const silent = await runWithInput(wrapper, ["set", "production", "SLOW"], { env, input: "s3" });
    assert.equal(silent.code, 1);
    assert.match(silent.stderr, /^vibe64_agent_control_timeout: .*outcome is unknown.*vibe64-helper env status production/u);
    assert.doesNotMatch(silent.stderr, /control_unavailable|Reconnect/u);
    answer = { ok: true, exitCode: 0, stdout: "Stored by Vibe64 outside Git; the value was not printed." };
    await writeFile(wrapper, agentEnvWrapperSource({ timeoutMs: 1_000 }));
    const slow = await runWithInput(wrapper, ["set", "production", "SLOW"], { env, input: "s3" });
    assert.deepEqual([slow.code, slow.stdout.trim(), slow.stderr], [0, answer.stdout, ""]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { force: true, recursive: true });
  }
});

test("the agent Env wrapper answers a reply it cannot read with one line saying the outcome is unknown, never a stack", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-env-wrapper-unreadable-"));
  const socketPath = path.join(root, "control.sock");
  const server = createServer((request, response) => {
    request.resume();
    request.once("end", () => response.end("<html>404 Not Found</html>"));
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  const wrapper = path.join(root, "vibe64-env");
  const env = {
    ...process.env,
    VIBE64_AGENT_ENV_COMMAND_SOCKET: socketPath,
    VIBE64_AGENT_ENV_COMMAND_SESSION_ID: "html-session",
    VIBE64_AGENT_ENV_COMMAND_TOKEN: "token",
    VIBE64_AGENT_ENV_COMMAND_GENERATION: "generation",
    VIBE64_AGENT_ENV_COMMAND_CONTRACT_VERSION: "1"
  };
  try {
    await writeFile(wrapper, agentEnvWrapperSource({ timeoutMs: 1_000 }));
    await chmod(wrapper, 0o755);
    const result = await runWithInput(wrapper, ["status", "production"], { env, input: "" });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^vibe64_agent_control_unavailable: .*cannot read.*outcome is unknown.*vibe64-helper env status production/u);
    assert.equal(result.stderr.trim().split("\n").length, 1);
    assert.doesNotMatch(result.stderr, /\bat |node:|file:\/\//u);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { force: true, recursive: true });
  }
});
