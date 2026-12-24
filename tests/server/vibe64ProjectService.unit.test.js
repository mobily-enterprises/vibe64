import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fsPromises, { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  createService
} from "../../packages/vibe64-project/src/server/service.js";
import {
  createService as createCurrentAppService
} from "../../packages/current-app/src/server/service.js";
import { createSessionsService } from "./vibe64SessionsTestHelpers.js";
import {
  createStudioProjectContext
} from "../../packages/vibe64-core/src/server/studioProjectContext.js";
import {
  runWithProjectRequestContext
} from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import {
  SESSION_SOURCE_PATH_AUTHORITY_MANAGED
} from "../../packages/vibe64-core/src/server/sessionSourcePath.js";
import {
  addGenesisStack,
  initializeGenesisProject
} from "../../packages/vibe64-genesis/src/server/index.js";
import {
  runVibe64RenewalAgentWriteExclusive
} from "../../packages/vibe64-runtime/src/server/agentWriteLock.js";
import {
  sourceMetadata,
  sourcePath,
  withTemporaryRoot,
  projectServiceCollaborators
} from "./vibe64TestHelpers.js";

const execFileAsync = promisify(execFile);

function project(targetRoot, options = {}) {
  return createService({ ...projectServiceCollaborators(), logger: console,
    env: {},
    projectContext: createStudioProjectContext({
      env: process.env,
      explicitManagedSourceRoot: path.join(path.dirname(targetRoot), "managed-source"),
      explicitSystemRoot: path.join(path.dirname(targetRoot), "system"),
      explicitTargetRoot: targetRoot,
      home: path.dirname(targetRoot)
    }),
    ...options
  });
}

function collaborationHarness() {
  const states = new Map();
  // How Genesis was asked to find each project root it read the collaboration approach of.
  const rootModes = [];
  const defaults = Object.freeze({
    experience: "comfortable",
    explanationStyle: "concise",
    requirements: "",
    responseLength: "concise",
    tone: "encouraging"
  });
  return {
    async inspectCollaboration({ projectRoot, rootMode }) {
      rootModes.push(rootMode);
      return {
        ...(states.get(projectRoot) || defaults),
        choices: {},
        status: states.has(projectRoot) ? "configured" : "defaulted"
      };
    },
    rootModes,
    state(projectRoot) {
      return states.get(projectRoot) || null;
    },
    async setCollaboration(input) {
      if (/^#{1,6}(?:\s|$)/mu.test(input.requirements || "")) {
        const error = new Error("Project collaboration requirements cannot contain Markdown headings.");
        error.code = "COLLABORATION_REQUIREMENTS_INVALID";
        throw error;
      }
      states.set(input.projectRoot, {
        experience: input.experience,
        explanationStyle: input.explanationStyle,
        requirements: input.requirements,
        responseLength: input.responseLength,
        tone: input.tone
      });
      return { status: "updated" };
    }
  };
}

/** Where a project's Development Env values are kept: below its own folder in the editor's private state. */
function privateEnvValuesPath(projectRuntimeRoot) {
  return path.join(path.dirname(path.dirname(projectRuntimeRoot)), "editor-private", "projects",
    path.basename(projectRuntimeRoot), "env", "user-values.json");
}

test("prepared execution reuses confirmed resources without source admission and keeps cold resources locked", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const sessionId = "prepared-environment";
    const sourceRoot = sourcePath(targetRoot, sessionId);
    await mkdir(path.join(sourceRoot, ".git", "info"), { recursive: true });
    const resource = {
      component: "example", resource: {
        id: "service", kind: "example", environmentAlternatives: [{
          preferred: true, bindings: { endpoint: "SERVICE_ENDPOINT" }
        }]
      }
    };
    let prepared = false;
    let provisions = 0;
    const provided = () => ({
      contract: "vibe64.resource-environment.v2", ok: true, prepared,
      resourceValues: [{
        declaration: { component: "example", id: "service", kind: "example" },
        values: { endpoint: "https://service.example.test" }
      }]
    });
    const service = project(targetRoot, {
      inspectEnvironment: () => ({
        components: [], environmentDefaults: [], files: [{ format: "dotenv", path: ".env" }],
        resources: [resource], status: "ready"
      }),
      resourceEnvironmentProvider: {
        managedDevelopmentDatabase: true,
        environmentForProvisionedResources: provided,
        async environmentForResources() { provisions += 1; prepared = true; return provided(); }
      }
    });
    const runtime = await service.createRuntimeWithoutSource();
    await runtime.store.createSession({ metadata: sourceMetadata(targetRoot, sessionId), runtimeKind: "genesis", sessionId });
    const input = { sessionId, reusePrepared: true };
    await service.projectExecutionEnvironment(input);
    assert.equal(provisions, 1);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const holding = runtime.store.runSessionExclusive(sessionId, "agent-write-mode", async () => {
      entered.resolve(); await release.promise;
    });
    await entered.promise;
    try {
      assert.deepEqual(await service.projectExecutionEnvironment(input), { SERVICE_ENDPOINT: "https://service.example.test" });
      prepared = false;
      await assert.rejects(() => service.projectExecutionEnvironment(input), { code: "vibe64_agent_write_mode_busy" });
      assert.equal(provisions, 1);
    } finally { release.resolve(); await holding; }
    await service.projectExecutionEnvironment(input);
    assert.equal(provisions, 2);
  });
});

test("a session's prompts are checked against the Env its commands receive, the session's managed database included, or pending until created", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const sessionId = "prompt-environment";
    await mkdir(path.join(sourcePath(targetRoot, sessionId), ".git", "info"), { recursive: true });
    const database = { component: "jskit-mysql", resource: { id: "database", kind: "mysql", environmentAlternatives: [{
      preferred: true, bindings: { database: "DB_NAME", host: "DB_HOST", password: "DB_PASSWORD", port: "DB_PORT", username: "DB_USER" }
    }] } };
    const values = { database: "session_db", host: "127.0.0.1", password: "pw-session", port: "3306", username: "session" };
    const reader = { ...values, password: "pw-reader", port: 3306, username: "reader" };
    let created = false;
    const provided = () => ({ contract: "vibe64.resource-environment.v2", ok: true, prepared: true,
      databaseToolEnvironment: { contract: "vibe64.database-tool-environment.v1", kind: "mysql", read: reader,
        write: { ...values, port: 3306 } },
      resourceValues: [{ declaration: { component: "jskit-mysql", id: "database", kind: "mysql" }, values }] });
    // The host's database service does not exist yet: nothing is created until the session's first command.
    const provisioned = () => (created ? provided()
      : { contract: "vibe64.resource-environment.v2", ok: true, prepared: false, resourceValues: [] });
    const service = project(targetRoot, {
      env: { EDITOR_ONLY: "editor" },
      inspectEnvironment: () => ({ components: [], environmentDefaults: [{ name: "DB_CLIENT", value: "mysql2" }],
        files: [], resources: [database], status: "ready" }),
      resourceEnvironmentProvider: { managedDevelopmentDatabase: true,
        environmentForProvisionedResources: provisioned, environmentForResources() { created = true; return provided(); } }
    });
    const runtime = await service.createRuntimeWithoutSource();
    await runtime.store.createSession({ metadata: sourceMetadata(targetRoot, sessionId), runtimeKind: "genesis", sessionId });
    const session = await runtime.store.readSession(sessionId);
    // The project-level Env, resolved without a session, has no session database: a prompt checked against it
    // called DB_NAME, DB_HOST, DB_PASSWORD, DB_PORT and DB_USER missing.
    assert.equal((await runtime.resolvePromptEnvironment()).DB_HOST, undefined);
    // The session's prompts get what its commands get: its managed database, the Stack's defaults, and nothing of the
    // editor's own environment.
    // Before the database exists, the prompt names it as created at the session's first command, not missing.
    assert.deepEqual(await runtime.resolveSessionPromptEnvironment(session), {
      environment: { DB_CLIENT: "mysql2" }, pendingResources: [{ component: "jskit-mysql", id: "database" }]
    });
    const expected = { DB_CLIENT: "mysql2", DB_HOST: "127.0.0.1", DB_NAME: "session_db", DB_PASSWORD: "pw-session",
      DB_PORT: "3306", DB_USER: "session" };
    assert.deepEqual(await service.projectExecutionEnvironment({ sessionId }), expected);
    assert.deepEqual(await runtime.resolveSessionPromptEnvironment(session), { environment: expected, pendingResources: [] });
  });
});

test("a browser suite's Env reaches its test-data target's database copy, or no database, never the session's development one", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const sessionId = "browser-suite-environment";
    await mkdir(path.join(sourcePath(targetRoot, sessionId), ".git", "info"), { recursive: true });
    const database = { component: "jskit-mysql", resource: { id: "database", kind: "mysql", environmentAlternatives: [{
      preferred: true, bindings: { database: "DB_NAME", host: "DB_HOST", password: "DB_PASSWORD", port: "DB_PORT", username: "DB_USER" }
    }], optionalBindings: { browserTestDatabase: "BROWSER_TEST_DB_NAME", testDatabase: "TEST_DB_NAME" } } };
    const connection = { database: "session_db", host: "127.0.0.1", password: "pw-session", port: "3306", username: "session" };
    const values = { ...connection, browserTestDatabase: "session_db_browser", testDatabase: "session_db_test" };
    const provided = () => ({ contract: "vibe64.resource-environment.v2", ok: true, prepared: true,
      databaseToolEnvironment: { contract: "vibe64.database-tool-environment.v1", kind: "mysql",
        read: { ...connection, password: "pw-reader", port: 3306, username: "reader" }, write: { ...connection, port: 3306 } },
      resourceValues: [{ declaration: { component: "jskit-mysql", id: "database", kind: "mysql" }, values }] });
    const service = project(targetRoot, {
      inspectEnvironment: () => ({ components: [], environmentDefaults: [{ name: "DB_CLIENT", value: "mysql2" }],
        files: [], resources: [database], status: "ready" }),
      resourceEnvironmentProvider: { managedDevelopmentDatabase: true,
        environmentForProvisionedResources: provided, environmentForResources: provided }
    });
    const runtime = await service.createRuntimeWithoutSource();
    await runtime.store.createSession({ metadata: sourceMetadata(targetRoot, sessionId), runtimeKind: "genesis", sessionId });
    const development = await service.projectInspectionEnvironment({ sessionId, target: "preview" });
    assert.equal(development.DB_NAME, "session_db");
    const onTestData = await service.projectInspectionEnvironment({ sessionId, target: "preview", browserSuiteData: "test" });
    assert.deepEqual(onTestData, { ...development, DB_NAME: "session_db_browser", TEST_DB_NAME: "session_db_browser" });
    for (const browserSuiteData of ["development", "unknown"]) {
      const none = await service.projectInspectionEnvironment({ sessionId, target: "preview", browserSuiteData });
      assert.deepEqual(none, { ...development, DB_HOST: "vibe64-no-database-in-browser-runs.invalid",
        DB_NAME: "vibe64_no_database_in_browser_runs", DB_PASSWORD: "vibe64_no_database_in_browser_runs", DB_PORT: "1",
        DB_USER: "vibe64_no_database_in_browser_runs", BROWSER_TEST_DB_NAME: "vibe64_no_database_in_browser_runs",
        TEST_DB_NAME: "vibe64_no_database_in_browser_runs" }, browserSuiteData);
    }
  });
});

test("execution preparation rechecks current declarations after acquiring source admission", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const sessionId = "environment-recheck";
    const sourceRoot = sourcePath(targetRoot, sessionId);
    await mkdir(path.join(sourceRoot, ".git", "info"), { recursive: true });
    let inspections = 0;
    const service = project(targetRoot, {
      inspectEnvironment: () => ({
        components: [], environmentDefaults: [{ name: "SETTING", value: ++inspections === 1 ? "stale" : "current" }],
        files: [{ format: "dotenv", path: ".env" }], resources: [], status: "ready"
      })
    });
    const store = await service.createSessionStore();
    await store.createSession({ metadata: sourceMetadata(targetRoot, sessionId), runtimeKind: "genesis", sessionId });
    assert.deepEqual(await service.projectExecutionEnvironment({ sessionId, reusePrepared: true }), { SETTING: "current" });
    assert.equal(inspections, 2);
    assert.match(await readFile(path.join(sourceRoot, ".env"), "utf8"), /SETTING=current/u);
  });
});

test("an explicit project exposes one plain Genesis project", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot);
    const response = await service.listProjects();

    assert.equal(response.ok, true);
    assert.equal(response.hasSelection, true);
    assert.equal(response.projects.length, 1);
    assert.equal(response.currentProject.path, targetRoot);
    assert.equal(response.currentProject.selected, true);
    assert.equal("workflowRepositoryProfile" in response.currentProject, false);
    assert.equal("adapter" in response.currentProject, false);
  });
});

test("a catalog project can be created and selected without project-type setup", async () => {
  await withTemporaryRoot(async (temporaryRoot) => {
    const projectsRoot = path.join(temporaryRoot, "projects");
    const projectContext = createStudioProjectContext({
      env: process.env,
      explicitManagedSourceRoot: path.join(temporaryRoot, "managed-source"),
      explicitProjectsRoot: projectsRoot,
      explicitSystemRoot: path.join(temporaryRoot, "system"),
      home: temporaryRoot
    });
    const service = createService({ ...projectServiceCollaborators(), logger: console,
      env: {},
      projectContext
    });

    const created = await service.createProject({
      name: "Book catalogue"
    });

    assert.equal(created.ok, true);
    assert.equal(created.currentProject.slug, "book-catalogue");
    assert.equal((await service.listProjects()).projects.length, 1);
    assert.equal(service.currentTargetRoot(), path.join(projectsRoot, "book-catalogue"));
  });
});

test("a catalog project without a baseline checkout does not inspect its metadata directory", async () => {
  await withTemporaryRoot(async (temporaryRoot) => {
    const projectsRoot = path.join(temporaryRoot, "projects");
    const projectContext = createStudioProjectContext({
      env: process.env,
      explicitManagedSourceRoot: path.join(temporaryRoot, "managed-source"),
      explicitProjectsRoot: projectsRoot,
      explicitSystemRoot: path.join(temporaryRoot, "system"),
      home: temporaryRoot
    });
    let inspections = 0;
    const service = createService({ ...projectServiceCollaborators(), logger: console,
      env: {},
      inspectEnvironment() {
        inspections += 1;
        throw new Error("the project metadata directory is not source");
      },
      projectContext
    });
    await service.createProject({ name: "Remote catalogue" });
    const hostedNamespace = path.join(projectsRoot, "remote-catalogue");
    await mkdir(path.join(hostedNamespace, ".git"), {
      recursive: true
    });
    await writeFile(path.join(hostedNamespace, ".git", "config"), "must-not-be-inspected\n", "utf8");

    const response = await service.readEnv();

    assert.equal(response.ok, true);
    assert.equal(response.env.configSource.sourceRoot, "");
    assert.equal(response.env.stackWarning, undefined);
    assert.equal(inspections, 0);
  });
});

test("repository identities require a real project source", async () => {
  await withTemporaryRoot(async (temporaryRoot) => {
    const projectContext = createStudioProjectContext({
      env: process.env,
      explicitManagedSourceRoot: path.join(temporaryRoot, "managed-source"),
      explicitProjectsRoot: path.join(temporaryRoot, "projects"),
      explicitSystemRoot: path.join(temporaryRoot, "system"),
      home: temporaryRoot
    });
    const service = createService({ ...projectServiceCollaborators(), logger: console,
      env: {},
      projectContext
    });
    await service.createProject({ name: "Remote catalogue" });

    const response = await service.readPreviewApplicationIdentities();

    assert.equal(response.ok, false);
    assert.equal(
      response.errors[0].code,
      "vibe64_preview_application_identities_source_required"
    );
  });
});

test("catalogue engineering settings follow the selected session source and save through Genesis", async () => {
  await withTemporaryRoot(async (temporaryRoot) => {
    const projectContext = createStudioProjectContext({
      env: process.env,
      explicitManagedSourceRoot: path.join(temporaryRoot, "managed-source"),
      explicitProjectsRoot: path.join(temporaryRoot, "projects"),
      explicitSystemRoot: path.join(temporaryRoot, "system"),
      home: temporaryRoot
    });
    const inspections = [];
    const selections = [];
    let selectedProfile = "focused.v1";
    const profiles = [
      {
        description: "Small, direct changes for ordinary product work.",
        id: "focused.v1",
        name: "Focused"
      },
      {
        description: "Long-lived product work with explicit compatibility and operational care.",
        id: "durable.v1",
        name: "Durable product"
      }
    ];
    const service = createService({ ...projectServiceCollaborators(), logger: console,
      env: {},
      async inspectEngineering({ projectRoot }) {
        inspections.push(projectRoot);
        return {
          profile: profiles.find((profile) => profile.id === selectedProfile),
          profiles,
          status: "configured"
        };
      },
      projectContext,
      async setEngineeringProfile(input) {
        selections.push(input);
        selectedProfile = input.profile;
        return { status: "updated" };
      }
    });
    await service.createProject({ name: "Engineering catalogue" });

    const unavailable = await service.readEngineeringSettings({});
    assert.equal(unavailable.ok, true);
    assert.equal(unavailable.engineering.available, false);
    assert.match(unavailable.engineering.unavailableReason, /Create or select an AI session/u);
    assert.deepEqual(inspections, []);

    const sessionId = "engineering-session";
    const sessionSource = path.join(
      temporaryRoot,
      "managed-source",
      "sessions",
      "active",
      sessionId,
      "source"
    );
    await mkdir(sessionSource, { recursive: true });
    const store = await service.createSessionStore();
    await store.createSession({
      metadata: {
        source_kind: "session_clone",
        source_path: sessionSource,
        source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
      },
      runtimeKind: "genesis",
      sessionId
    });
    await store.updateCurrentSession(sessionId);

    const initial = await service.readEngineeringSettings({});
    assert.equal(initial.engineering.available, true);
    assert.equal(initial.engineering.profile.id, "focused.v1");
    assert.equal(initial.engineering.source.sessionId, sessionId);
    assert.deepEqual(inspections, [sessionSource]);

    const saved = await service.saveEngineeringProfile({
      profile: "durable.v1",
      sessionId
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.engineering.profile.id, "durable.v1");
    assert.deepEqual(selections, [{
      profile: "durable.v1",
      projectRoot: sessionSource
    }]);
    assert.equal(saved.projectSlug, "engineering-catalogue");
  });
});

test("managed database defaults persist an explicit shared scope and provider-owned name", async () => {
  await withTemporaryRoot(async (temporaryRoot) => {
    const projectsRoot = path.join(temporaryRoot, "projects");
    const projectContext = createStudioProjectContext({
      env: process.env,
      explicitManagedSourceRoot: path.join(temporaryRoot, "managed-source"),
      explicitProjectsRoot: projectsRoot,
      explicitSystemRoot: path.join(temporaryRoot, "system"),
      home: temporaryRoot
    });
    const localService = createService({ ...projectServiceCollaborators(), logger: console,
      env: {},
      projectContext
    });
    const projectContextRoot = path.join(projectsRoot, "shared-default");
    const providerCalls = [];

    assert.deepEqual(await localService.managedDevelopmentDatabaseDefaults({
      projectContextRoot,
      slug: "shared-default"
    }), {});

    const service = createService({ ...projectServiceCollaborators(), logger: console,
      env: {},
      projectContext,
      resourceEnvironmentProvider: {
        developmentDatabaseNameForProject(input) {
          providerCalls.push(input);
          return "unit_shared_default";
        },
        async environmentForResources() {
          return { environment: {} };
        },
        managedDevelopmentDatabase: true
      }
    });
    await assert.rejects(
      () => service.managedDevelopmentDatabaseDefaults({
        projectContextRoot: "relative-project",
        slug: "shared-default"
      }),
      {
        code: "vibe64_managed_development_database_project_root_invalid"
      }
    );
    assert.deepEqual(providerCalls, []);
    const defaults = await service.managedDevelopmentDatabaseDefaults({
      projectContextRoot,
      slug: "shared-default"
    });
    assert.deepEqual(defaults, {
      developmentDatabaseName: "unit_shared_default",
      developmentDatabaseScope: "project"
    });
    assert.deepEqual(providerCalls, [{
      projectContextRoot,
      serviceDataRoot: projectContext.serviceDataRoot,
      slug: "shared-default"
    }]);

    const created = await service.createProject({
      ...defaults,
      name: "Shared default"
    });
    assert.equal(created.ok, true);
    assert.equal(created.currentProject.developmentDatabaseName, "unit_shared_default");
    assert.equal(created.currentProject.developmentDatabaseScope, "project");

    const persisted = await projectContext.readWorkspaceProject({
      slug: "shared-default"
    });
    assert.equal(persisted.project.developmentDatabaseName, "unit_shared_default");
    assert.equal(persisted.project.developmentDatabaseScope, "project");
  });
});

test("managed development database scope is project state: a shared database switches to one per session while sessions are open, and back to shared only once they are closed", async () => {
  await withTemporaryRoot(async (temporaryRoot) => {
    const projectsRoot = path.join(temporaryRoot, "projects");
    const projectContext = createStudioProjectContext({
      env: process.env,
      explicitManagedSourceRoot: path.join(temporaryRoot, "managed-source"),
      explicitProjectsRoot: projectsRoot,
      explicitSystemRoot: path.join(temporaryRoot, "system"),
      home: temporaryRoot
    });
    let nameRequests = 0;
    const nameRequestInputs = [];
    const service = createService({ ...projectServiceCollaborators(), logger: console,
      env: {},
      projectContext,
      resourceEnvironmentProvider: {
        developmentDatabaseNameForProject(input) {
          nameRequests += 1;
          nameRequestInputs.push(input);
          return "kim_shared_catalogue";
        },
        async environmentForResources() {
          return { environment: {} };
        },
        managedDevelopmentDatabase: true
      }
    });
    await service.createProject({ name: "Shared catalogue" });

    const initial = await service.readSettings({});
    assert.deepEqual(initial.developmentDatabase, {
      allowSharedDatabaseSessions: false,
      canChange: true,
      managed: true,
      openSessionCount: 0,
      options: {
        project: { available: true },
        session: { available: true }
      },
      scope: "session"
    });
    const saved = await service.saveDevelopmentDatabaseScope({
      scope: "project"
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.scope, "project");
    assert.equal(nameRequests, 1);
    assert.deepEqual(nameRequestInputs, [{
      projectContextRoot: path.join(projectsRoot, "shared-catalogue"),
      serviceDataRoot: projectContext.serviceDataRoot,
      slug: "shared-catalogue"
    }]);
    assert.equal(
      (await service.listProjects()).currentProject.developmentDatabaseName,
      "kim_shared_catalogue"
    );

    const store = await service.createSessionStore();
    await store.createSession({
      runtimeKind: "genesis",
      sessionId: "ghost-session"
    });
    assert.deepEqual((await service.readSettings({})).developmentDatabase, {
      allowSharedDatabaseSessions: false,
      canChange: true,
      managed: true,
      openSessionCount: 0,
      options: {
        project: { available: true },
        session: { available: true }
      },
      scope: "project"
    });

    const sessionSource = path.join(temporaryRoot, "managed-source", "sessions", "active", "open-session", "source");
    await mkdir(sessionSource, { recursive: true });
    await store.createSession({
      metadata: {
        source_kind: "session_clone",
        source_path: sessionSource,
        source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
      },
      runtimeKind: "genesis",
      sessionId: "open-session"
    });
    // A shared database can switch to one per session while sessions are open.
    const oneOpen = (await service.readSettings({})).developmentDatabase;
    assert.equal(oneOpen.canChange, true);
    assert.equal(oneOpen.openSessionCount, 1);
    assert.equal(oneOpen.options.project.available, true);
    assert.equal(oneOpen.options.session.available, true);
    assert.equal(oneOpen.disabledReason, undefined);

    const secondSessionSource = path.join(
      temporaryRoot,
      "managed-source",
      "sessions",
      "active",
      "second-open-session",
      "source"
    );
    await mkdir(secondSessionSource, { recursive: true });
    await store.createSession({
      metadata: {
        label: "Second task",
        source_kind: "session_clone",
        source_path: secondSessionSource,
        source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
      },
      runtimeKind: "genesis",
      sessionId: "second-open-session"
    });
    const twoOpen = (await service.readSettings({})).developmentDatabase;
    assert.equal(twoOpen.canChange, true);
    assert.equal(twoOpen.openSessionCount, 2);
    assert.equal(twoOpen.options.project.available, false);
    assert.equal(twoOpen.options.session.available, true);
    assert.match(twoOpen.options.project.disabledReason, /open-session, Second task/u);

    const enabled = await service.saveDevelopmentDatabaseScope({
      scope: "project", allowSharedDatabaseSessions: true
    });
    assert.equal(enabled.ok, true);
    assert.equal(enabled.allowSharedDatabaseSessions, true);
    assert.equal(enabled.openSessionCount, 2);
    assert.equal((await service.developmentDatabasePolicy()).creation.canCreate, true);
    assert.equal((await projectContext.readWorkspaceProject({ slug: "shared-catalogue" })).project.allowSharedDatabaseSessions, true);
    const disabled = await service.saveDevelopmentDatabaseScope({
      scope: "project", allowSharedDatabaseSessions: false
    });
    assert.equal(disabled.ok, true);
    assert.equal(disabled.allowSharedDatabaseSessions, false);
    assert.equal(disabled.openSessionCount, 2, "disabling the override preserves both open sessions");
    assert.equal((await service.developmentDatabasePolicy()).creation.canCreate, false);

    // With both sessions open, the shared database switches to one per session; the shared one's name is kept, so
    // the shared database stays as it is. Switching back to a shared database needs both sessions closed.
    const perSession = await service.saveDevelopmentDatabaseScope({ scope: "session" });
    assert.equal(perSession.ok, true);
    assert.equal(perSession.scope, "session");
    assert.equal(perSession.openSessionCount, 2);
    assert.equal(perSession.canChange, false);
    assert.match(perSession.disabledReason, /open-session, Second task/u);
    assert.equal((await service.listProjects()).currentProject.developmentDatabaseName, "kim_shared_catalogue");
    const blocked = await service.saveDevelopmentDatabaseScope({ scope: "project" });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.errors[0].code, "vibe64_development_database_scope_busy");

    await store.writeStatus("open-session", "archived");
    await store.publishSessionArchive("open-session");
    await store.writeStatus("second-open-session", "archived");
    await store.publishSessionArchive("second-open-session");
    assert.deepEqual((await service.readSettings({})).developmentDatabase, {
      allowSharedDatabaseSessions: false,
      canChange: true,
      managed: true,
      openSessionCount: 0,
      options: {
        project: { available: true },
        session: { available: true }
      },
      scope: "session"
    });
    const savedAgain = await service.saveDevelopmentDatabaseScope({
      scope: "project"
    });
    assert.equal(savedAgain.ok, true);
    assert.equal(nameRequests, 1, "the shared database's kept name is used again");
  });
});

test("scope saving and session creation share one project policy boundary", async (t) => {
  await withTemporaryRoot(async (temporaryRoot) => {
    const projectContext = createStudioProjectContext({
      env: process.env,
      explicitManagedSourceRoot: path.join(temporaryRoot, "managed-source"),
      explicitProjectsRoot: path.join(temporaryRoot, "projects"),
      explicitSystemRoot: path.join(temporaryRoot, "system"),
      home: temporaryRoot
    });

    let reportNamingStarted;
    let releaseNaming;
    const namingStarted = new Promise((resolve) => {
      reportNamingStarted = resolve;
    });
    const namingCanFinish = new Promise((resolve) => {
      releaseNaming = resolve;
    });
    const project = createService({ ...projectServiceCollaborators(), logger: console,
      env: {},
      projectContext,
      resourceEnvironmentProvider: {
        async developmentDatabaseNameForProject() {
          reportNamingStarted();
          await namingCanFinish;
          return "unit_serialized_database";
        },
        async environmentForResources() {
          return { environment: {} };
        },
        managedDevelopmentDatabase: true
      }
    });
    await project.createProject({ name: "Serialized database" });

    const openSessions = [];
    let createCalls = 0;
    const runtime = {
      async createSession() {
        createCalls += 1;
        const session = {
          sessionId: "serialized-session",
          status: "active",
          workspaceSetup: { status: "unconfigured" }
        };
        openSessions.push(session);
        return session;
      },
      async getSession() {
        return { ...openSessions[0] };
      },
      getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
      async listSessionSummaries() {
        return openSessions.map((session) => ({ ...session }));
      },
      store: {
        async listSessionsForRenewal() {
          return [];
        }
      }
    };
    const sessionsService = createSessionsService({
      initializeModelRouting: async () => ({ ok: true }),
      project: {
        async createRuntime() {
          return runtime;
        },
        createRuntimeWithoutSource(options) { return this.createRuntime(options); },
        developmentDatabasePolicy(input) {
          return project.developmentDatabasePolicy(input);
        },
        runProjectSessionPolicyExclusive(operation, options) {
          return project.runProjectSessionPolicyExclusive(operation, options);
        }
      },
      terminals: {
        async resolveAssistantPurpose() {
          return { available: true, connectionIdentity: "workspace-ai", effectiveSelection: {
            engineId: "opencode", agentId: "build", modelProviderId: "opencode", modelId: "big-pickle",
            variantId: "", catalogRevision: `sha256:${"a".repeat(64)}`
          } };
        },
        async requireAssistantSelectionAccess() {
          return { ok: true };
        }
      },
      setupRunner: {
        isRunning: () => false,
        start: () => ({ completion: null }),
        wait: () => null
      }
    });

    // The creation meets the policy lock the save holds: its lock file cannot be made.
    const policyLock = path.join(project.currentProjectRuntimeRoot(), "locks", "session-policy.lock");
    const contended = Promise.withResolvers();
    const open = fsPromises.open;
    const observedOpen = t.mock.method(fsPromises, "open", async (...args) => {
      try {
        return await open(...args);
      } catch (error) {
        if (args[0] === policyLock && args[1] === "wx" && error.code === "EEXIST") {
          contended.resolve();
        }
        throw error;
      }
    });
    syncBuiltinESMExports();
    const saving = project.saveDevelopmentDatabaseScope({
      scope: "project"
    });
    await namingStarted;
    const creating = sessionsService.createSession({});
    try {
      await Promise.race([
        contended.promise,
        creating.then((outcome) => assert.fail(
          `Session creation settled without contending on the held policy lock: ${JSON.stringify(outcome)}`
        ))
      ]);
    } finally {
      observedOpen.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(createCalls, 0);

    releaseNaming();
    const [saved, created] = await Promise.all([saving, creating]);
    assert.equal(saved.ok, true);
    assert.equal(saved.scope, "project");
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.sessionId, "serialized-session");
    assert.equal(created.creation.canCreate, false);
    assert.deepEqual(created.limits, {
      maxOpenSessions: 1,
      openSessionCount: 1
    });
    assert.equal(createCalls, 1);
    assert.equal(
      (await project.listProjects()).currentProject.developmentDatabaseScope,
      "project"
    );
  });
});

test("project settings keep Genesis collaboration and Vibe64 prompt hints separate", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const collaboration = collaborationHarness();
    const service = project(targetRoot, collaboration);
    const initial = await service.readSettings({
      vibe64User: { role: "member" }
    });
    assert.equal(initial.ok, true);
    assert.equal(initial.collaboration.canEdit, false);
    assert.equal(initial.collaboration.available, true);
    assert.deepEqual(initial.collaboration, {
      available: true,
      canEdit: false,
      choices: {},
      experience: "comfortable",
      explanationStyle: "concise",
      requirements: "",
      responseLength: "concise",
      source: {
        rootKind: "standalone-source",
        sessionId: ""
      },
      status: "defaulted",
      tone: "encouraging",
      unavailableReason: ""
    });
    assert.deepEqual(initial.promptHints, { canEdit: false, enabled: true });

    const denied = await service.saveCollaborationSettings({
      experience: "expert",
      explanationStyle: "conclusions",
      requirements: "Keep it practical.",
      responseLength: "very_short",
      tone: "direct",
      vibe64User: { role: "member" }
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, "vibe64_owner_required");
    assert.equal(collaboration.state(targetRoot), null);

    const saved = await service.saveCollaborationSettings({
      experience: "expert",
      explanationStyle: "conclusions",
      requirements: "Keep it practical.",
      responseLength: "very_short",
      tone: "direct",
      vibe64User: { role: "owner" }
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.collaboration.canEdit, true);
    assert.equal(saved.collaboration.requirements, "Keep it practical.");
    assert.deepEqual(collaboration.state(targetRoot), {
      experience: "expert",
      explanationStyle: "conclusions",
      requirements: "Keep it practical.",
      responseLength: "very_short",
      tone: "direct"
    });
    const promptHints = await service.savePromptHints({
      promptHints: false,
      vibe64User: { role: "owner" }
    });
    assert.deepEqual(promptHints.promptHints, { canEdit: true, enabled: false });

    const memberRead = await service.readSettings({
      vibe64User: { role: "member" }
    });
    assert.equal(memberRead.collaboration.canEdit, false);
    assert.equal(memberRead.collaboration.requirements, "Keep it practical.");
    assert.deepEqual(memberRead.promptHints, { canEdit: false, enabled: false });
  });
});

test("project settings saves report the project's slug, not its raw directory name", async () => {
  await withTemporaryRoot(async (root) => {
    const targetRoot = path.join(root, "My App");
    await mkdir(targetRoot, { recursive: true });
    const service = project(targetRoot, collaborationHarness());
    const owner = { role: "owner" };
    const collaboration = await service.saveCollaborationSettings({
      experience: "expert", explanationStyle: "conclusions", requirements: "",
      responseLength: "very_short", tone: "direct", vibe64User: owner
    });
    assert.equal(collaboration.ok, true);
    assert.equal(collaboration.projectSlug, "my-app");
    const promptHints = await service.savePromptHints({ promptHints: false, vibe64User: owner });
    assert.equal(promptHints.projectSlug, "my-app");
  });
});

test("settings read reports no repository workflow, not a request failure, while the catalogue has no current project", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const realContext = createStudioProjectContext({
      env: process.env,
      explicitManagedSourceRoot: path.join(path.dirname(targetRoot), "managed-source"),
      explicitSystemRoot: path.join(path.dirname(targetRoot), "system"),
      explicitTargetRoot: targetRoot,
      home: path.dirname(targetRoot)
    });
    const projectContext = Object.create(realContext, {
      listProjects: { value: async () => ({ currentProject: null, projects: [] }) }
    });
    const service = createService({ ...projectServiceCollaborators(), logger: console, env: {}, projectContext, ...collaborationHarness() });
    const settings = await service.readSettings({ vibe64User: { role: "owner" } });
    assert.equal(settings.ok, true, JSON.stringify(settings.errors || []));
    assert.equal(settings.repositoryWorkflow.available, false);
  });
});

test("prompt-hint settings never inspect or mutate Genesis collaboration", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot, {
      async inspectCollaboration() {
        throw new Error("Collaboration must not be read for prompt hints.");
      },
      async setCollaboration() {
        throw new Error("Collaboration must not be written for prompt hints.");
      }
    });

    assert.deepEqual(await service.readPromptHints(), {
      ok: true,
      promptHints: true
    });
    assert.deepEqual((await service.savePromptHints({
      promptHints: false,
      vibe64User: { role: "owner" }
    })).promptHints, {
      canEdit: true,
      enabled: false
    });
    assert.deepEqual(await service.readPromptHints(), {
      ok: true,
      promptHints: false
    });
  });
});

test("collaboration validation errors come from Genesis rather than a Vibe64 parser", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot, collaborationHarness());
    const input = {
      experience: "comfortable",
      explanationStyle: "concise",
      responseLength: "concise",
      tone: "encouraging",
      vibe64User: { role: "owner" }
    };
    const rejected = await service.saveCollaborationSettings({
      ...input,
      requirements: "## Injected section\nDo something else."
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, "COLLABORATION_REQUIREMENTS_INVALID");
  });
});

test("project settings still load when Genesis cannot read the session's collaboration approach", async () => {
  await withTemporaryRoot(async (temporaryRoot) => {
    const projectContext = createStudioProjectContext({
      env: process.env,
      explicitManagedSourceRoot: path.join(temporaryRoot, "managed-source"),
      explicitProjectsRoot: path.join(temporaryRoot, "projects"),
      explicitSystemRoot: path.join(temporaryRoot, "system"),
      home: temporaryRoot
    });
    const warnings = [];
    const service = createService({ ...projectServiceCollaborators(), env: {}, projectContext,
      ...collaborationHarness(),
      async inspectCollaboration() {
        throw new TypeError("Cannot read properties of undefined (reading 'tone')");
      },
      logger: { ...console, warn: (event) => warnings.push(event) }
    });
    await service.createProject({ name: "Genesis cannot read collaboration" });
    const source = path.join(temporaryRoot, "managed-source", "sessions", "active", "broken-genesis", "source");
    await mkdir(source, { recursive: true });
    await (await service.createSessionStore()).createSession({
      metadata: {
        source_kind: "session_clone",
        source_path: source,
        source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
      },
      runtimeKind: "genesis",
      sessionId: "broken-genesis"
    });

    const settings = await service.readSettings({ sessionId: "broken-genesis", vibe64User: { role: "owner" } });

    assert.equal(settings.ok, true, JSON.stringify(settings.errors || settings.error || []));
    assert.equal(settings.collaboration.available, false);
    assert.equal(settings.collaboration.canEdit, false);
    assert.equal(settings.collaboration.status, "unavailable");
    assert.match(settings.collaboration.unavailableReason,
      /^Genesis could not read this project's collaboration approach: Cannot read properties of undefined \(reading 'tone'\)/u);
    assert.equal(settings.promptHints.enabled, true);
    assert.deepEqual(warnings.filter((event) => event.event === "vibe64.project_settings.collaboration_unavailable")
      .map((event) => event.sessionId), ["broken-genesis"]);
  });
});

test("catalogue collaboration follows the selected session source while prompt hints remain project-wide", async () => {
  await withTemporaryRoot(async (temporaryRoot) => {
    const projectsRoot = path.join(temporaryRoot, "projects");
    const projectContext = createStudioProjectContext({
      env: process.env,
      explicitManagedSourceRoot: path.join(temporaryRoot, "managed-source"),
      explicitProjectsRoot: projectsRoot,
      explicitSystemRoot: path.join(temporaryRoot, "system"),
      home: temporaryRoot
    });
    const collaboration = collaborationHarness();
    const service = createService({ ...projectServiceCollaborators(), logger: console, env: {}, projectContext, ...collaboration });
    await service.createProject({ name: "Source-owned collaboration" });
    const store = await service.createSessionStore();
    const firstSource = path.join(
      temporaryRoot,
      "managed-source",
      "sessions",
      "active",
      "first-session",
      "source"
    );
    const secondSource = path.join(
      temporaryRoot,
      "managed-source",
      "sessions",
      "active",
      "second-session",
      "source"
    );
    await Promise.all([
      mkdir(firstSource, { recursive: true }),
      mkdir(secondSource, { recursive: true })
    ]);
    await store.createSession({
      metadata: {
        source_kind: "session_clone",
        source_path: firstSource,
        source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
      },
      runtimeKind: "genesis",
      sessionId: "first-session"
    });
    await store.createSession({
      metadata: {
        source_kind: "session_clone",
        source_path: secondSource,
        source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
      },
      runtimeKind: "genesis",
      sessionId: "second-session"
    });
    await service.saveCollaborationSettings({
      experience: "beginner",
      explanationStyle: "teaching",
      requirements: "First only",
      responseLength: "detailed",
      sessionId: "first-session",
      tone: "encouraging",
      vibe64User: { role: "owner" }
    });

    const secondBeforeSave = await service.readSettings({
      sessionId: "second-session"
    });
    assert.equal(secondBeforeSave.collaboration.requirements, "");
    assert.equal(secondBeforeSave.promptHints.enabled, true);
    await service.saveCollaborationSettings({
      experience: "expert",
      explanationStyle: "conclusions",
      requirements: "Second only",
      responseLength: "very_short",
      sessionId: "second-session",
      tone: "military",
      vibe64User: { role: "owner" }
    });
    await service.savePromptHints({
      promptHints: false,
      vibe64User: { role: "owner" }
    });

    const first = await service.readSettings({ sessionId: "first-session" });
    const second = await service.readSettings({ sessionId: "second-session" });
    assert.equal(first.collaboration.requirements, "First only");
    assert.equal(second.collaboration.requirements, "Second only");
    assert.equal(first.promptHints.enabled, false);
    assert.equal(second.promptHints.enabled, false);
    // A session's source is its clone's own root, so Genesis takes it as the project root without asking Git.
    assert.ok(collaboration.rootModes.length > 0);
    assert.deepEqual(collaboration.rootModes.filter((mode) => mode !== "directory"), []);
  });
});

for (const setting of ["collaboration", "engineering"]) {
  test(`real Genesis ${setting} settings preserve source identity, validation, and renewal exclusion`, async (t) => {
    await withTemporaryRoot(async (targetRoot) => {
      const service = project(targetRoot);
      const store = await service.createSessionStore();
      const sessionId = `${setting}-selected`;
      const siblingSessionId = `${setting}-sibling`;
      const sessionSource = sourcePath(targetRoot, sessionId);
      const siblingSource = sourcePath(targetRoot, siblingSessionId);
      for (const projectRoot of [targetRoot, sessionSource, siblingSource]) {
        await mkdir(projectRoot, { recursive: true });
        await execFileAsync("git", ["init"], { cwd: projectRoot });
        await initializeGenesisProject({ projectRoot });
      }
      for (const id of [sessionId, siblingSessionId]) {
        await store.createSession({
          metadata: sourceMetadata(targetRoot, id),
          runtimeKind: "genesis",
          sessionId: id
        });
      }
      await store.updateCurrentSession(siblingSessionId);
      const fileName = `${setting}.md`;
      const selectedFile = path.join(sessionSource, "genesis", fileName);
      const siblingFile = path.join(siblingSource, "genesis", fileName);
      const standaloneFile = path.join(targetRoot, "genesis", fileName);
      const siblingBefore = await readFile(siblingFile);
      const standaloneBefore = await readFile(standaloneFile);
      const selectedBefore = await readFile(selectedFile);
      const read = setting === "collaboration"
        ? service.readSettings
        : service.readEngineeringSettings;
      const save = setting === "collaboration"
        ? service.saveCollaborationSettings
        : service.saveEngineeringProfile;
      const input = {
        ...(setting === "collaboration"
          ? {
              experience: "expert",
              explanationStyle: "conclusions",
              requirements: "- Keep this session's explanations practical.",
              responseLength: "very_short",
              tone: "direct"
            }
          : { profile: "durable.v1" }),
        sessionId,
        vibe64User: { role: setting === "collaboration" ? "owner" : "member" }
      };
      if (setting === "collaboration") {
        const denied = await save({ ...input, vibe64User: { role: "member" } });
        assert.equal(denied.ok, false);
        assert.equal(denied.code, "vibe64_owner_required");
        assert.deepEqual(await readFile(selectedFile), selectedBefore);
      }
      const saved = await save(input);
      assert.equal(saved.ok, true);
      assert.equal(saved[setting].source.sessionId, sessionId);
      assert.equal(saved[setting].source.rootKind, "session-source");
      if (setting === "collaboration") {
        for (const field of ["experience", "explanationStyle", "requirements", "responseLength", "tone"]) {
          assert.equal(saved.collaboration[field], input[field]);
        }
      } else {
        assert.equal(saved.engineering.profile.id, input.profile);
      }
      const readBack = await read(input);
      assert.equal(readBack.ok, true);
      assert.deepEqual(readBack[setting], saved[setting]);
      assert.notDeepEqual(await readFile(selectedFile), selectedBefore);
      assert.deepEqual(await readFile(siblingFile), siblingBefore);
      assert.deepEqual(await readFile(standaloneFile), standaloneBefore);

      const savedBytes = await readFile(selectedFile);
      const invalid = await save({
        ...input,
        ...(setting === "collaboration"
          ? { requirements: "## Unexpected section\nDo something else." }
          : { profile: "missing-profile.v1" })
      });
      assert.equal(invalid.ok, false);
      assert.equal(invalid.code, setting === "collaboration"
        ? "COLLABORATION_INVALID"
        : "ENGINEERING_PROFILE_UNKNOWN");
      assert.deepEqual(await readFile(selectedFile), savedBytes);
      const retryInput = {
        ...input,
        ...(setting === "collaboration"
          ? { requirements: "- A valid retry for this source." }
          : { profile: "high-assurance.v1" })
      };
      const retried = await save(retryInput);
      assert.equal(retried.ok, true);
      assert.deepEqual((await read(retryInput))[setting], retried[setting]);
      const retryBytes = await readFile(selectedFile);
      assert.notDeepEqual(retryBytes, savedBytes);

      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const exclusive = runVibe64RenewalAgentWriteExclusive({ store }, sessionId, async () => {
        entered.resolve();
        await release.promise;
      });
      const exclusiveOutcome = exclusive.then(
        (value) => ({ value }),
        (error) => ({ error })
      );
      try {
        await Promise.race([
          entered.promise,
          exclusiveOutcome.then((outcome) => assert.fail(
            `Renewal write exclusion ended before its held operation: ${JSON.stringify(outcome)}`
          ))
        ]);
        const blocked = await save(input);
        assert.equal(blocked.ok, false);
        assert.equal(blocked.code, "vibe64_agent_write_mode_busy");
        assert.deepEqual(await readFile(selectedFile), retryBytes);
      } finally {
        release.resolve();
        await exclusiveOutcome;
      }
      assert.equal((await exclusiveOutcome).value.acquired, true);
      const afterRelease = await save(input);
      assert.equal(afterRelease.ok, true);
      assert.deepEqual((await read(input))[setting], afterRelease[setting]);

      const beforeQuiesce = await readFile(selectedFile);
      const renewalId = `${setting}-renewal`;
      await store.quiesceSessionForRenewal({ renewalId, sourceSessionId: sessionId });
      const quiesced = await save(retryInput);
      assert.equal(quiesced.ok, false);
      assert.equal(quiesced.code, "vibe64_session_renewal_quiesced");
      assert.deepEqual(await readFile(selectedFile), beforeQuiesce);
      await store.restoreSessionAfterRenewalCancellation({ renewalId, sourceSessionId: sessionId });
      assert.equal((await save(retryInput)).ok, true);

      const beforeSourceLock = await readFile(selectedFile);
      const sourceLockEntered = Promise.withResolvers();
      const releaseSourceLock = Promise.withResolvers();
      const contended = Promise.withResolvers();
      const lockPath = path.join(service.currentProjectRuntimeRoot(), "locks", "source-mutation.lock");
      const open = fsPromises.open;
      const observedOpen = t.mock.method(fsPromises, "open", async (...args) => {
        try {
          return await open(...args);
        } catch (error) {
          if (args[0] === lockPath && args[1] === "wx" && error.code === "EEXIST") {
            contended.resolve();
          }
          throw error;
        }
      });
      syncBuiltinESMExports();
      const sourceLock = service.runProjectSourceExclusive(async () => {
        sourceLockEntered.resolve();
        await releaseSourceLock.promise;
      }, { operation: "settings-acceptance-held-source-write" });
      const sourceLockOutcome = sourceLock.then(
        (value) => ({ value }),
        (error) => ({ error })
      );
      let sourceSave;
      let sourceSaveSettled = false;
      try {
        await Promise.race([
          sourceLockEntered.promise,
          sourceLockOutcome.then((outcome) => assert.fail(
            `Project source exclusion ended before its held operation: ${JSON.stringify(outcome)}`
          ))
        ]);
        sourceSave = save(input);
        const sourceSaveOutcome = sourceSave.then(
          (value) => {
            sourceSaveSettled = true;
            return { value };
          },
          (error) => {
            sourceSaveSettled = true;
            return { error };
          }
        );
        await Promise.race([
          contended.promise,
          sourceSaveOutcome.then((outcome) => assert.fail(
            `Settings save settled without contending on the held source lock: ${JSON.stringify(outcome)}`
          ))
        ]);
        assert.equal(sourceSaveSettled, false);
        assert.deepEqual(await readFile(selectedFile), beforeSourceLock);
      } finally {
        releaseSourceLock.resolve();
        await Promise.allSettled([sourceLock, sourceSave]);
        observedOpen.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal((await sourceLockOutcome).error, undefined);
      const afterSourceLock = await sourceSave;
      assert.equal(afterSourceLock.ok, true);
      assert.deepEqual(afterSourceLock[setting], saved[setting]);
      assert.deepEqual((await read(input))[setting], afterSourceLock[setting]);
      assert.deepEqual(await readFile(selectedFile), savedBytes);

      const beforeUnavailableSource = await readFile(selectedFile);
      for (const operation of [read, save]) {
        const missing = await operation({ ...input, sessionId: `${setting}-unknown` });
        assert.equal(missing.ok, false);
        assert.equal(missing.code, "vibe64_session_not_found");
      }
      const unavailableSessionId = `${setting}-without-source`;
      await store.createSession({ runtimeKind: "genesis", sessionId: unavailableSessionId });
      const unavailable = await read({ ...input, sessionId: unavailableSessionId });
      assert.equal(unavailable.ok, true);
      assert.equal(unavailable[setting].available, false);
      assert.equal(unavailable[setting].source.sessionId, unavailableSessionId);
      const unavailableSave = await save({ ...input, sessionId: unavailableSessionId });
      assert.equal(unavailableSave.ok, false);
      assert.equal(unavailableSave.code, `vibe64_${setting}_source_required`);
      assert.deepEqual(await readFile(selectedFile), beforeUnavailableSource);

      await rm(sessionSource, { recursive: true });
      for (const operation of [read, save]) {
        const removed = await operation(input);
        assert.equal(removed.ok, false);
        assert.equal(removed.code, "vibe64_project_path_not_accessible");
      }
      await assert.rejects(stat(sessionSource), { code: "ENOENT" });
      assert.deepEqual(await readFile(siblingFile), siblingBefore);
      assert.deepEqual(await readFile(standaloneFile), standaloneBefore);
    });
  });
}

test("standalone collaboration is keyed to the exact local source folder", async () => {
  await withTemporaryRoot(async (temporaryRoot) => {
    const systemRoot = path.join(temporaryRoot, "system");
    const firstRoot = path.join(temporaryRoot, "first", "same-name");
    const secondRoot = path.join(temporaryRoot, "second", "same-name");
    await Promise.all([
      mkdir(firstRoot, { recursive: true }),
      mkdir(secondRoot, { recursive: true })
    ]);
    const collaboration = collaborationHarness();
    const standaloneService = (targetRoot) => createService({ ...projectServiceCollaborators(), logger: console,
      ...collaboration,
      env: {},
      projectContext: createStudioProjectContext({
        env: process.env,
        explicitManagedSourceRoot: path.join(temporaryRoot, "managed-source"),
        explicitSystemRoot: systemRoot,
        explicitTargetRoot: targetRoot,
        home: temporaryRoot,
        runtimeProfile: {
          local: true,
          mode: "local"
        }
      })
    });
    const firstService = standaloneService(firstRoot);
    const secondService = standaloneService(secondRoot);
    await firstService.saveCollaborationSettings({
      experience: "comfortable",
      explanationStyle: "concise",
      requirements: "First folder",
      responseLength: "concise",
      tone: "playful"
    });

    assert.equal((await firstService.readSettings({})).collaboration.requirements, "First folder");
    assert.equal((await secondService.readSettings({})).collaboration.requirements, "");
    // A standalone folder may sit inside a repository whose root Git finds.
    assert.deepEqual(collaboration.rootModes.filter((mode) => mode !== undefined), []);
    await assert.rejects(stat(path.join(firstRoot, "settings", "ai-policy.json")), {
      code: "ENOENT"
    });
  });
});

test("the project service exposes the selected session source without leaking its storage layout", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot);
    const store = await service.createSessionStore();
    await store.createSession({
      runtimeKind: "genesis",
      sessionId: "selected-session"
    });

    assert.equal(await service.readSelectedSessionSource(), null);
    await store.updateCurrentSession("selected-session");
    await assert.rejects(
      service.readSelectedSessionSource(),
      { code: "vibe64_selected_session_source_unavailable" }
    );
    await store.writeMetadataValue("selected-session", "source_kind", "session_clone");
    await store.writeMetadataValue("selected-session", "source_path_authority", "managed_session_source");
    await store.writeMetadataValue(
      "selected-session",
      "source_path",
      path.join(targetRoot, "sessions", "active", "selected-session", "source")
    );

    assert.deepEqual(await service.readSelectedSessionSource(), {
      sessionId: "selected-session",
      sourceRoot: path.join(targetRoot, "sessions", "active", "selected-session", "source")
    });
  });
});

test("Env is user-owned and reaches Genesis sessions without an adapter", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    let environmentInspections = 0;
    const service = project(targetRoot, {
      inspectEnvironment() {
        environmentInspections += 1;
        return { components: [], environmentDefaults: [], files: [], resources: [], status: "ready" };
      },
      env: {
        PLATFORM_VALUE: "platform"
      }
    });

    const saved = await service.saveEnvUserValues({
      environment: "dev",
      values: {
        BOOKS_API_KEY: {
          secret: true,
          value: "secret-value"
        },
        BOOKS_ORIGIN: {
          secret: false,
          value: "http://books.test"
        }
      }
    });

    assert.equal(saved.ok, true);
    assert.equal(saved.env.records.find((record) => record.key === "BOOKS_API_KEY").value, "********");
    assert.deepEqual(await service.revealEnvSecret({
      environment: "dev",
      key: "BOOKS_API_KEY"
    }), {
      key: "BOOKS_API_KEY",
      ok: true,
      value: "secret-value"
    });
    // A direct caller is held to the owner rule the action applies, as Download is.
    const memberReveal = await service.revealEnvSecret({ environment: "dev", key: "BOOKS_API_KEY", vibe64User: { role: "member" } });
    assert.equal(memberReveal.ok, false);
    assert.equal(memberReveal.code, "vibe64_owner_required");
    assert.equal(JSON.stringify(memberReveal).includes("secret-value"), false);
    const publicValueReveal = await service.revealEnvSecret({
      environment: "dev",
      key: "BOOKS_ORIGIN"
    });
    assert.equal(publicValueReveal.code, "vibe64_env_variable_not_secret");
    assert.equal(publicValueReveal.ok, false);
    const projectRuntimeRoot = service.currentProjectRuntimeRoot();
    assert.notEqual(projectRuntimeRoot, targetRoot);
    // The values are in the editor's private state, below the project's own folder there, which no session, agent or
    // Preview reads; nothing is written where the project's runtime state is, which every session reads.
    const privateValues = privateEnvValuesPath(projectRuntimeRoot);
    assert.equal(path.basename(path.dirname(projectRuntimeRoot)), "projects");
    assert.equal((await stat(privateValues)).mode & 0o777, 0o600);
    assert.equal((await stat(path.dirname(privateValues))).mode & 0o777, 0o700);
    for (const unread of [path.join(projectRuntimeRoot, "env", "user-values.json"), path.join(targetRoot, "env", "user-values.json")]) {
      await assert.rejects(stat(unread), { code: "ENOENT" });
    }
    // What a session writes where editors before 1 Dec 2026 kept them is never read.
    await mkdir(path.join(projectRuntimeRoot, "env"), { recursive: true });
    await writeFile(path.join(projectRuntimeRoot, "env", "user-values.json"), JSON.stringify({ version: 1,
      environments: { dev: { BOOKS_API_KEY: { secret: true, value: "planted-by-a-session" } } } }));
    assert.equal((await service.revealEnvSecret({ environment: "dev", key: "BOOKS_API_KEY" })).value, "secret-value");
    assert.deepEqual(await service.projectExecutionEnvironment({
      scope: "dev"
    }), {
      BOOKS_API_KEY: "secret-value",
      BOOKS_ORIGIN: "http://books.test"
    });

    const beforeRuntime = environmentInspections;
    const runtime = await service.createRuntime();
    await runtime.store.createSession({ runtimeKind: "genesis", sessionId: "env-lazy-read" });
    await runtime.getSessionWithoutSource("env-lazy-read");
    assert.equal(environmentInspections, beforeRuntime);
    const promptEnvironment = await runtime.resolvePromptEnvironment();
    assert.equal(promptEnvironment.PLATFORM_VALUE, "platform");
    assert.equal(promptEnvironment.BOOKS_API_KEY, "secret-value");
    assert.equal(environmentInspections, beforeRuntime + 1);
    assert.equal(runtime.adapter, undefined);
  });
});

test("the owner downloads every Env record with its real value as one .env file", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const sessionId = "env-download";
    await mkdir(path.join(sourcePath(targetRoot, sessionId), ".git", "info"), { recursive: true });
    const resource = { component: "example", resource: { id: "service", kind: "example",
      environmentAlternatives: [{ preferred: true, bindings: { endpoint: "SERVICE_ENDPOINT", token: "SERVICE_TOKEN" } }] } };
    const provided = () => ({ contract: "vibe64.resource-environment.v2", ok: true, prepared: true,
      resourceValues: [{ declaration: { component: "example", id: "service", kind: "example" },
        values: { endpoint: "https://managed.example.test/a b", token: "managed-$ecret" } }] });
    const service = project(targetRoot, {
      inspectEnvironment: () => ({ components: [], environmentDefaults: [{ name: "APP_MODE", value: "demo" }],
        files: [], resources: [resource], status: "ready" }),
      savedEnvValues: { label: "Test vault",
        async valuesForProject() {
          return { contract: "vibe64.saved-env-values.v1", values: [{ key: "PAYMENTS_KEY", value: "sk_test_linked", secret: true }] };
        } },
      resourceEnvironmentProvider: { managedDevelopmentDatabase: true,
        environmentForProvisionedResources: provided, environmentForResources: provided }
    });
    const runtime = await service.createRuntimeWithoutSource();
    await runtime.store.createSession({ metadata: sourceMetadata(targetRoot, sessionId), runtimeKind: "genesis", sessionId });
    assert.equal((await service.saveEnvUserValues({ environment: "dev", sessionId, values: {
      API_KEY: { secret: true, value: "sk_live_\"quoted\"" },
      EMPTY_VALUE: { secret: false, value: "" },
      NOTES: { secret: false, value: "line one\nline two" }
    } })).ok, true);

    const read = await service.readEnv({ environment: "dev", sessionId });
    const downloaded = await service.downloadEnv({ environment: "dev", sessionId, vibe64User: { role: "owner" } });
    assert.equal(downloaded.ok, true, JSON.stringify(downloaded));
    const [header, user, system] = downloaded.content.split("\n\n");
    assert.match(header, /^# Project: \S+\n# Environment: development\n# Downloaded: \d{4}-\d\d-\d\dT[\d:.]+Z$/u);
    assert.equal(user, [
      "# User values",
      "API_KEY='sk_live_\"quoted\"'",
      "APP_MODE=demo",
      "EMPTY_VALUE=",
      "NOTES=\"line one\\nline two\"",
      "PAYMENTS_KEY=sk_test_linked"
    ].join("\n"));
    assert.equal(system, [
      "# System values",
      "SERVICE_ENDPOINT='https://managed.example.test/a b'",
      "SERVICE_TOKEN='managed-$ecret'",
      ""
    ].join("\n"));
    const assigned = downloaded.content.split("\n").filter((line) => /^[A-Z_]+=/u.test(line)).map((line) => line.split("=")[0]);
    assert.deepEqual(assigned.sort(), read.env.records.map((record) => record.key).sort(), "every record Env shows is included");
    assert.equal(JSON.stringify(read).includes("sk_live_"), false, "the ordinary read still masks secrets");

    const denied = await service.downloadEnv({ environment: "dev", sessionId, vibe64User: { role: "member" } });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, "vibe64_owner_required");
    assert.equal(JSON.stringify(denied).includes("sk_live_"), false);
  });
});

test("Env keeps Stack defaults for resource bindings and asks only for the missing value", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot, {
      inspectEnvironment() {
        return {
          components: ["spring-boot-mysql"],
          environmentDefaults: [
            { name: "DB_HOST", value: "127.0.0.1" },
            { name: "DB_NAME", value: "spring" }
          ],
          files: [],
          resources: [{
            component: "project",
            resource: {
              id: "database",
              kind: "mysql",
              environmentAlternatives: [{
                allowEmpty: ["password"],
                bindings: { database: "DB_NAME", host: "DB_HOST", password: "DB_PASSWORD" },
                preferred: true
              }]
            }
          }],
          status: "ready"
        };
      }
    });

    const { records } = (await service.readEnv()).env;
    const record = (key) => records.find((entry) => entry.key === key);
    assert.equal(record("DB_HOST").source, "genesis-stack:default");
    assert.equal(record("DB_HOST").value, "127.0.0.1");
    assert.equal(record("DB_HOST").missing, false);
    assert.equal(record("DB_NAME").value, "spring");
    assert.equal(record("DB_PASSWORD").source, "genesis-stack:project:database");
    assert.equal(record("DB_PASSWORD").secret, true);
  });
});

test("Env asks for a secrets store's values but its CA certificate, which it offers without requiring and never as a secret", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const bindings = {
      url: "SECRETS_URL", mount: "SECRETS_MOUNT", path: "SECRETS_PATH", roleId: "SECRETS_ROLE_ID", secretId: "SECRETS_SECRET_ID",
      transitMount: "SECRETS_TRANSIT_MOUNT", transitKey: "SECRETS_TRANSIT_KEY", caCertificate: "SECRETS_CA_CERTIFICATE"
    };
    const service = project(targetRoot, {
      inspectEnvironment() {
        return {
          components: [],
          environmentDefaults: [],
          files: [],
          resources: [{ component: "project", resource: { id: "vault", kind: "secrets", environmentAlternatives: [{ bindings, preferred: true }] } }],
          status: "ready"
        };
      }
    });

    const { records } = (await service.readEnv()).env;
    const record = (key) => records.find((entry) => entry.key === key);
    for (const name of Object.values(bindings).filter((name) => name !== "SECRETS_CA_CERTIFICATE")) {
      assert.deepEqual([record(name)?.source, record(name)?.requiredFor], ["genesis-stack:project:vault", ["server"]], name);
    }
    const certificate = record("SECRETS_CA_CERTIFICATE");
    assert.deepEqual([certificate?.source, certificate?.secret, certificate?.requiredFor], ["genesis-stack:project:vault", false, []]);
  });
});

test("Genesis Stack defaults remain editable fallbacks for project Env values", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    let fallback = ".host-config/public-source";
    const service = project(targetRoot, {
      inspectEnvironment() {
        return {
          components: [],
          environmentDefaults: [{
            name: "VIBE64_PUBLIC_SOURCE_ROOT",
            value: fallback
          }],
          files: [],
          resources: [],
          status: "ready"
        };
      }
    });

    const initial = await service.readEnv();
    assert.deepEqual(initial.env.records.find((record) => record.key === "VIBE64_PUBLIC_SOURCE_ROOT"), {
      editable: true,
      key: "VIBE64_PUBLIC_SOURCE_ROOT",
      missing: false,
      owner: "user",
      requiredFor: [],
      scope: "dev",
      secret: false,
      source: "genesis-stack:default",
      value: ".host-config/public-source",
      valuePresent: true
    });

    const saved = await service.saveEnvUserValues({
      environment: "dev",
      values: {
        VIBE64_PUBLIC_SOURCE_ROOT: {
          secret: false,
          value: "/srv/vibe64/sessions/selected/source"
        }
      }
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.env.records.find((record) => record.key === "VIBE64_PUBLIC_SOURCE_ROOT").value,
      "/srv/vibe64/sessions/selected/source");
    assert.deepEqual(await service.projectExecutionEnvironment({ scope: "dev" }), {
      VIBE64_PUBLIC_SOURCE_ROOT: "/srv/vibe64/sessions/selected/source"
    });

    fallback = ".host-config/current-public-source";
    const removed = await service.saveEnvUserValues({
      environment: "dev",
      values: {
        VIBE64_PUBLIC_SOURCE_ROOT: { remove: true }
      }
    });
    const restored = removed.env.records.find((record) => record.key === "VIBE64_PUBLIC_SOURCE_ROOT");
    assert.equal(restored.source, "genesis-stack:default");
    assert.equal(removed.ok, true);
    assert.equal(restored.value, fallback);
    assert.equal(restored.owner, "user");
    assert.equal(restored.editable, true);
    assert.deepEqual(await service.projectExecutionEnvironment({ scope: "dev" }), {
      VIBE64_PUBLIC_SOURCE_ROOT: fallback
    });
  });
});

test("lazy prompt environment stays with the runtime's project when resolved from another request", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const contexts = ["alpha", "beta"].map((slug) => ({
      // A project's runtime root is below the state root's projects folder, beside the private state.
      projectRuntimeRoot: path.join(targetRoot, "state", "projects", slug),
      slug,
      sourceRoot: path.join(targetRoot, slug, "source"),
      targetRoot: path.join(targetRoot, slug, "source")
    }));
    for (const context of contexts) {
      await mkdir(context.sourceRoot, { recursive: true });
    }
    const service = project(targetRoot, {
      inspectEnvironment() {
        return { components: [], environmentDefaults: [], files: [], resources: [], status: "ready" };
      }
    });
    const runtime = await runWithProjectRequestContext(contexts[0], async () => {
      await service.saveEnvUserValues({
        environment: "dev",
        values: { PROJECT_VALUE: { secret: false, value: "alpha" } }
      });
      return service.createRuntimeWithoutSource();
    });
    await runWithProjectRequestContext(contexts[1], async () => {
      await service.saveEnvUserValues({
        environment: "dev",
        values: { PROJECT_VALUE: { secret: false, value: "beta" } }
      });
      assert.equal((await runtime.resolvePromptEnvironment()).PROJECT_VALUE, "alpha");
      const otherRuntime = await service.createRuntimeWithoutSource();
      assert.equal((await otherRuntime.resolvePromptEnvironment()).PROJECT_VALUE, "beta");
    });
  });
});

test("saving or removing Env values immediately refreshes declared environment files", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    await mkdir(path.join(targetRoot, ".git", "info"), {
      recursive: true
    });
    const service = project(targetRoot, {
      inspectEnvironment() {
        return {
          components: ["example-stack"],
          environmentDefaults: [],
          files: [{ format: "dotenv", path: ".env" }],
          resources: [],
          status: "ready"
        };
      }
    });

    const saved = await service.saveEnvUserValues({
      environment: "dev",
      values: {
        PREVIEW_AUTH_SECRET: {
          secret: true,
          value: "temporary-secret"
        }
      }
    });
    assert.equal(saved.ok, true);
    assert.match(await readFile(path.join(targetRoot, ".env"), "utf8"), /PREVIEW_AUTH_SECRET=temporary-secret/u);

    const removed = await service.saveEnvUserValues({
      environment: "dev",
      values: {
        PREVIEW_AUTH_SECRET: {
          remove: true
        }
      }
    });
    assert.equal(removed.ok, true);
    assert.doesNotMatch(await readFile(path.join(targetRoot, ".env"), "utf8"), /PREVIEW_AUTH_SECRET/u);
  });
});

test("reserved Vibe64 Env names require an explicit Genesis Stack declaration", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot);
    const response = await service.saveEnvUserValues({
      values: {
        VIBE64_INTERNAL_OVERRIDE: "unsafe"
      }
    });

    assert.equal(response.ok, false);
    assert.equal(response.errors[0].code, "vibe64_env_reserved_key");
    assert.deepEqual(response.params, { key: "VIBE64_INTERNAL_OVERRIDE" });

    // A reserved name saved before the rule (PR-1205CE96, 11 Dec 2026) is still removed when the person deletes it.
    const privateValues = privateEnvValuesPath(service.currentProjectRuntimeRoot());
    await mkdir(path.dirname(privateValues), { recursive: true });
    await writeFile(privateValues, JSON.stringify({ version: 1,
      environments: { dev: { VIBE64_JSKIT_SOURCE_ROOT: { secret: true, value: "/old/jskit-ai/sessions/pinned/source" } } } }));
    const removed = await service.saveEnvUserValues({ environment: "dev", values: { VIBE64_JSKIT_SOURCE_ROOT: { remove: true } } });
    assert.equal(removed.ok, true, JSON.stringify(removed.errors));
    assert.doesNotMatch(await readFile(privateValues, "utf8"), /VIBE64_JSKIT_SOURCE_ROOT/u);
  });
});

test("APP_ENV is refused as an Env value in every scope, while an old one can still be removed", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot);
    for (const environment of ["dev", "staging"]) {
      const response = await service.saveEnvUserValues({ environment, values: { APP_ENV: "production" } });
      assert.equal(response.ok, false);
      assert.equal(response.errors[0].code, "vibe64_env_app_env_reserved");
      assert.match(response.errors[0].message, /Vibe64 runs everything a session starts with APP_ENV=development, and a host gives each deployment its own/u);
    }
    assert.equal((await service.saveEnvUserValues({ environment: "dev", values: { APP_ENV: { remove: true } } })).ok, true);
  });
});

test("SIDE_EFFECTS, which APP_ENV replaced, is refused as an Env value naming its Env, while an old one can still be removed", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot);
    for (const [environment, envName] of [["dev", "Development Env"], ["staging", "Staging Env"]]) {
      const response = await service.saveEnvUserValues({ environment, values: { SIDE_EFFECTS: "live" } });
      assert.equal(response.ok, false);
      assert.equal(response.errors[0].code, "vibe64_env_side_effects_replaced");
      assert.equal(response.errors[0].message, `SIDE_EFFECTS was replaced by APP_ENV; remove it from ${envName}.`);
    }
    assert.equal((await service.saveEnvUserValues({ environment: "dev", values: { SIDE_EFFECTS: { remove: true } } })).ok, true);
  });
});

test("STAGING_REACHES_REAL_PEOPLE is refused as an Env value in every scope, naming who gives it, while an old one can still be removed", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot);
    for (const environment of ["dev", "staging"]) {
      const response = await service.saveEnvUserValues({ environment, values: { STAGING_REACHES_REAL_PEOPLE: "true" } });
      assert.equal(response.ok, false);
      assert.equal(response.errors[0].code, "vibe64_env_staging_reaches_real_people_reserved");
      assert.equal(response.errors[0].message, "STAGING_REACHES_REAL_PEOPLE is not an Env value: a host gives it to a "
        + "Staging only while the project's owner marks that real people use that Staging.");
    }
    const removed = await service.saveEnvUserValues({ environment: "dev", values: { STAGING_REACHES_REAL_PEOPLE: { remove: true } } });
    assert.equal(removed.ok, true);
  });
});

test("Genesis Stack resources define expected Env names without technology checks in Vibe64", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot, {
      inspectEnvironment() {
        return {
          components: ["example-stack"],
          environmentDefaults: [],
          files: [],
          resources: [{
            component: "example-stack",
            resource: {
              environmentAlternatives: [{
                allowEmpty: [],
                bindings: {
                  origin: "EXAMPLE_ORIGIN",
                  token: "VIBE64_EXAMPLE_TOKEN"
                },
                preferred: true
              }],
              id: "example-service",
              kind: "example-service"
            }
          }],
          status: "missing-inputs"
        };
      }
    });

    const read = await service.readEnv();
    assert.deepEqual(read.env.records.map((record) => record.key), [
      "EXAMPLE_ORIGIN",
      "VIBE64_EXAMPLE_TOKEN"
    ]);
    assert.equal(read.env.records.every((record) => record.valuePresent === false), true);
    assert.equal(read.env.records.every((record) => record.requiredFor.includes("server")), true);

    const saved = await service.saveEnvUserValues({
      values: {
        VIBE64_EXAMPLE_TOKEN: {
          secret: true,
          value: "allowed-by-stack"
        }
      }
    });
    assert.equal(saved.ok, true);
  });
});

test("project execution Env reuses an exact internally authorized session record", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const sourceSessionId = "renewal-source";
    const sessionId = "renewal-successor";
    const sessionSource = sourcePath(targetRoot, sessionId);
    await mkdir(sessionSource, { recursive: true });
    const inspectedRoots = [];
    const service = project(targetRoot, {
      inspectEnvironment({ projectRoot }) {
        inspectedRoots.push(projectRoot);
        return {
          components: [],
          environmentDefaults: [],
          files: [],
          resources: [],
          status: "ready"
        };
      }
    });
    const runtime = await service.createRuntimeWithoutSource();
    await runtime.store.createSession({
      runtimeKind: "genesis",
      sessionId: sourceSessionId
    });
    await runtime.store.quiesceSessionForRenewal({
      renewalId: "renewal-env-projection",
      sourceSessionId
    });
    await runtime.store.createRenewalPendingSession({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      confirmedAt: "2026-08-24T01:01:00.000Z",
      metadata: sourceMetadata(targetRoot, sessionId),
      renewalId: "renewal-env-projection",
      renewedFrom: sourceSessionId,
      runtimeKind: "genesis",
      sessionId,
      startedAt: "2026-08-24T01:00:00.000Z"
    });
    const session = await runtime.store.readSessionForRenewal(sessionId);

    const projected = await runVibe64RenewalAgentWriteExclusive(
      runtime,
      sessionId,
      () => service.projectExecutionEnvironment({
        session,
        sessionId
      })
    );
    assert.equal(projected.acquired, true);
    assert.deepEqual(projected.value, {});
    assert.equal(inspectedRoots.at(-1), sessionSource);
    assert.equal(inspectedRoots.filter((root) => root === sessionSource).length, 1);
    await assert.rejects(
      () => service.projectExecutionEnvironment({ sessionId }),
      { code: "vibe64_session_renewal_private" }
    );
  });
});

test("current-app inspection resolves Env without materializing session files", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const activeSessionId = "current-app-active";
    const quiescedSessionId = "current-app-quiesced";
    const activeSource = sourcePath(targetRoot, activeSessionId);
    const quiescedSource = sourcePath(targetRoot, quiescedSessionId);
    for (const sourceRoot of [activeSource, quiescedSource]) {
      await mkdir(path.join(sourceRoot, ".git", "info"), { recursive: true });
    }
    let blockNextTargetInspection = false;
    let releaseTargetInspection = null;
    let targetInspectionStarted = null;
    const targetInspectionStart = new Promise((resolve) => {
      targetInspectionStarted = resolve;
    });
    const environmentDeclaration = () => ({
      components: ["example-stack"],
      environmentDefaults: [],
      files: [{ format: "dotenv", path: ".env" }],
      resources: [],
      status: "ready"
    });
    const service = project(targetRoot, {
      inspectEnvironment({ projectRoot }) {
        if (blockNextTargetInspection && projectRoot === quiescedSource) {
          blockNextTargetInspection = false;
          targetInspectionStarted();
          return new Promise((resolve) => {
            releaseTargetInspection = () => resolve(environmentDeclaration());
          });
        }
        return environmentDeclaration();
      }
    });
    await service.saveEnvUserValues({
      environment: "dev",
      values: {
        CURRENT_APP_VALUE: {
          secret: false,
          value: "active-value"
        }
      }
    });
    const store = await service.createSessionStore();
    await store.createSession({
      metadata: sourceMetadata(targetRoot, activeSessionId),
      runtimeKind: "genesis",
      sessionId: activeSessionId
    });
    await store.createSession({
      metadata: sourceMetadata(targetRoot, quiescedSessionId),
      runtimeKind: "genesis",
      sessionId: quiescedSessionId
    });
    const inspected = [];
    const currentApp = createCurrentAppService({
      env: process.env,
      inspectOutputs(input) {
        assert.equal(input.environment.CURRENT_APP_VALUE, "active-value");
        inspected.push(input.projectRoot);
        return {
          components: [],
          diagnostics: [],
          resources: [],
          runtimeRequirements: [],
          stackHash: "stack-hash",
          status: "ready",
          targets: []
        };
      },
      project: service
    });

    const active = await currentApp.inspectCurrentApp({ sessionId: activeSessionId });
    assert.equal(active.ok, true);
    await assert.rejects(
      () => readFile(path.join(activeSource, ".env"), "utf8"),
      { code: "ENOENT" }
    );
    assert.deepEqual(inspected, [activeSource]);

    const envPath = path.join(quiescedSource, ".env");
    const excludePath = path.join(quiescedSource, ".git", "info", "exclude");
    await writeFile(envPath, "preserved-env\n", "utf8");
    await writeFile(excludePath, "preserved-exclude\n", "utf8");
    blockNextTargetInspection = true;
    const pendingInspection = currentApp.inspectCurrentApp({ sessionId: quiescedSessionId });
    await targetInspectionStart;
    await store.quiesceSessionForRenewal({
      renewalId: "renewal-current-app",
      sourceSessionId: quiescedSessionId
    });
    releaseTargetInspection();

    const completed = await pendingInspection;
    assert.equal(completed.ok, true);
    assert.equal(await readFile(envPath, "utf8"), "preserved-env\n");
    assert.equal(await readFile(excludePath, "utf8"), "preserved-exclude\n");
    assert.deepEqual(inspected, [activeSource, quiescedSource]);
  });
});

test("Env saving cannot update project state or source projection once renewal is quiesced", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const sessionId = "env-save-renewal";
    const sessionSource = sourcePath(targetRoot, sessionId);
    await mkdir(path.join(sessionSource, ".git", "info"), { recursive: true });
    const declaration = {
      components: ["example-stack"],
      environmentDefaults: [],
      files: [{ format: "dotenv", path: ".env" }],
      resources: [],
      status: "ready"
    };
    const service = project(targetRoot, {
      inspectEnvironment() {
        return declaration;
      }
    });
    const store = await service.createSessionStore();
    await store.createSession({
      metadata: sourceMetadata(targetRoot, sessionId),
      runtimeKind: "genesis",
      sessionId
    });
    const initial = await service.saveEnvUserValues({
      environment: "dev",
      sessionId,
      values: {
        SESSION_VALUE: {
          secret: false,
          value: "preserved-value"
        }
      }
    });
    assert.equal(initial.ok, true);
    const envPath = path.join(sessionSource, ".env");
    const excludePath = path.join(sessionSource, ".git", "info", "exclude");
    const userValuesPath = privateEnvValuesPath(service.currentProjectRuntimeRoot());
    const beforeRenewal = {
      env: await readFile(envPath, "utf8"),
      excludes: await readFile(excludePath, "utf8"),
      userValues: await readFile(userValuesPath, "utf8")
    };

    await store.quiesceSessionForRenewal({
      renewalId: "renewal-env-save",
      sourceSessionId: sessionId
    });
    const pendingSave = service.saveEnvUserValues({
      environment: "dev",
      sessionId,
      values: {
        SESSION_VALUE: {
          secret: false,
          value: "must-not-be-written"
        }
      }
    });


    const blocked = await pendingSave;
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "vibe64_session_renewal_quiesced");
    assert.equal(await readFile(envPath, "utf8"), beforeRenewal.env);
    assert.equal(await readFile(excludePath, "utf8"), beforeRenewal.excludes);
    assert.equal(await readFile(userValuesPath, "utf8"), beforeRenewal.userValues);
  });
});

test("hidden renewal resource cleanup requires and reuses its exact internal session record", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const sourceSessionId = "renewal-source";
    const successorSessionId = "renewal-successor";
    const successorSource = sourcePath(targetRoot, successorSessionId);
    await mkdir(successorSource, { recursive: true });
    const released = [];
    const service = project(targetRoot, {
      resourceEnvironmentProvider: {
        async environmentForResources() {
          return { environment: {} };
        },
        async removeSessionResources(input) {
          released.push(input);
          return { ok: true };
        }
      }
    });
    const store = await service.createSessionStore();
    await store.createSession({
      runtimeKind: "genesis",
      sessionId: sourceSessionId
    });
    await store.quiesceSessionForRenewal({
      renewalId: "renewal-resource-cleanup",
      sourceSessionId
    });
    await store.createRenewalPendingSession({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      confirmedAt: "2026-08-24T01:01:00.000Z",
      metadata: sourceMetadata(targetRoot, successorSessionId),
      renewalId: "renewal-resource-cleanup",
      renewedFrom: sourceSessionId,
      runtimeKind: "genesis",
      sessionId: successorSessionId,
      startedAt: "2026-08-24T01:00:00.000Z"
    });
    const hiddenSuccessor = await store.readSessionForRenewal(successorSessionId);

    await assert.rejects(
      () => service.releaseSessionResources({ sessionId: successorSessionId }),
      { code: "vibe64_session_renewal_private" }
    );
    assert.deepEqual(await service.releaseSessionResources({
      session: hiddenSuccessor,
      sessionId: successorSessionId
    }), { ok: true });
    assert.equal(released.length, 1);
    assert.equal(released[0].sessionId, successorSessionId);
    assert.equal(released[0].sourceRoot, successorSource);
  });
});

test("a host maps semantic database values onto exact Laravel-style Stack bindings", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const sessionId = "session-1";
    const sessionSource = sourcePath(targetRoot, sessionId);
    await Promise.all([
      mkdir(path.join(targetRoot, ".git", "info"), {
        recursive: true
      }),
      mkdir(path.join(sessionSource, ".git", "info"), {
        recursive: true
      })
    ]);
    const providerCalls = [];
    const released = [];
    const resolvedProviderCalls = [];
    const managedEnvironment = {
      contract: "vibe64.resource-environment.v2",
      databaseToolEnvironment: {
        contract: "vibe64.database-tool-environment.v1",
        kind: "mysql",
        read: {
          database: "managed_catalogue",
          host: "127.0.0.1",
          password: "reader-secret",
          port: 23060,
          username: "managed_reader"
        },
        write: {
          database: "managed_catalogue",
          host: "127.0.0.1",
          password: "managed-secret",
          port: 23060,
          username: "managed_writer"
        }
      },
      resourceValues: [{
        declaration: {
          component: "example-stack",
          id: "database",
          kind: "mysql"
        },
        values: {
          database: "managed_catalogue",
          host: "127.0.0.1",
          password: "managed-secret",
          port: 23060,
          testDatabase: "managed_catalogue_test",
          url: "mysql://managed_writer:managed-secret@127.0.0.1:23060/managed_catalogue",
          username: "managed_writer"
        }
      }]
    };
    const service = project(targetRoot, {
      inspectEnvironment() {
        return {
          components: ["example-stack"],
          environmentDefaults: [{
            name: "DB_CONNECTION",
            sources: ["component:example-stack"],
            value: "mysql"
          }],
          files: [{ format: "dotenv", path: ".env" }],
          resources: [{
            component: "example-stack",
            resource: {
              environmentAlternatives: [{
                allowEmpty: ["password"],
                bindings: {
                  database: "DB_DATABASE",
                  host: "DB_HOST",
                  password: "DB_PASSWORD",
                  port: "DB_PORT",
                  username: "DB_USERNAME"
                },
                preferred: true
              }, {
                allowEmpty: [],
                bindings: {
                  url: "DATABASE_URL"
                },
                preferred: false
              }],
              id: "database",
              kind: "mysql",
              optionalBindings: {
                testDatabase: "TEST_DB_NAME"
              }
            }
          }],
          status: "missing-inputs"
        };
      },
      resourceEnvironmentProvider: {
        managedDevelopmentDatabase: true,
        async environmentForProvisionedResources(input) {
          resolvedProviderCalls.push(input);
          return managedEnvironment;
        },
        async environmentForResources(input) {
          providerCalls.push(input);
          return managedEnvironment;
        },
        async removeSessionResources(input) {
          released.push(input);
          return { ok: true };
        }
      }
    });

    const read = await service.readEnv();
    const unconfigured = Object.fromEntries(read.env.records.map((record) => [record.key, record]));
    assert.deepEqual(Object.keys(unconfigured).sort(), [
      "DB_CONNECTION",
      "DB_DATABASE",
      "DB_HOST",
      "DB_PASSWORD",
      "DB_PORT",
      "DB_USERNAME"
    ]);
    assert.equal(unconfigured.DB_CONNECTION.value, "mysql");
    assert.equal(unconfigured.DB_DATABASE.owner, "user");
    assert.equal(unconfigured.DB_PASSWORD.value, "********");
    assert.equal(unconfigured.DB_PASSWORD.valuePresent, false);
    assert.equal(JSON.stringify(read).includes("managed-secret"), false);

    assert.deepEqual(await service.projectExecutionEnvironment(), {
      DB_CONNECTION: "mysql"
    });
    assert.equal(providerCalls.length, 0);

    const store = await service.createSessionStore();
    await store.createSession({
      metadata: sourceMetadata(targetRoot, sessionId),
      runtimeKind: "genesis",
      sessionId
    });

    const sessionRead = await service.readEnv({ sessionId });
    const configured = Object.fromEntries(sessionRead.env.records.map((record) => [record.key, record]));
    assert.deepEqual(Object.keys(configured).sort(), [
      "DB_CONNECTION",
      "DB_DATABASE",
      "DB_HOST",
      "DB_PASSWORD",
      "DB_PORT",
      "DB_USERNAME",
      "TEST_DB_NAME"
    ]);
    assert.equal(configured.DB_DATABASE.value, "managed_catalogue");
    assert.equal(configured.DB_DATABASE.owner, "system");
    assert.equal(configured.DB_DATABASE.source, "vibe64-host:managed-resource:mysql:database");
    assert.equal(configured.DB_PASSWORD.value, "********");
    assert.equal(configured.DB_PASSWORD.valuePresent, true);
    assert.equal(configured.TEST_DB_NAME.value, "managed_catalogue_test");
    assert.equal(JSON.stringify(sessionRead).includes("managed-secret"), false);
    assert.deepEqual(await service.revealEnvSecret({
      key: "DB_PASSWORD",
      sessionId
    }), {
      key: "DB_PASSWORD",
      ok: true,
      value: "managed-secret"
    });

    assert.deepEqual(await service.projectExecutionEnvironment({ sessionId }), {
      DB_CONNECTION: "mysql",
      DB_DATABASE: "managed_catalogue",
      DB_HOST: "127.0.0.1",
      DB_PASSWORD: "managed-secret",
      DB_PORT: "23060",
      DB_USERNAME: "managed_writer",
      TEST_DB_NAME: "managed_catalogue_test"
    });
    const materialized = await readFile(path.join(sessionSource, ".env"), "utf8");
    assert.match(materialized, /DB_CONNECTION=mysql/u);
    assert.match(materialized, /DB_USERNAME=managed_writer/u);
    assert.match(materialized, /DB_PASSWORD=managed-secret/u);
    assert.doesNotMatch(materialized, /reader-secret|managed_reader/u);
    assert.match(await readFile(path.join(sessionSource, ".git", "info", "exclude"), "utf8"), /^\/\.env$/mu);
    const tool = await service.sessionDatabaseEnvironment({ sessionId });
    assert.equal(tool.databaseToolEnvironment.read.username, "managed_reader");
    assert.equal(tool.databaseToolEnvironment.write.username, "managed_writer");
    assert.equal(providerCalls.length, 1);
    assert.equal(resolvedProviderCalls.length, 3);
    assert.equal(providerCalls.every((call) => call.sessionId === sessionId), true);
    assert.equal(resolvedProviderCalls[0].sessionId, sessionId);
    assert.equal(resolvedProviderCalls[0].developmentDatabaseScope, "session");
    assert.equal(providerCalls.every((call) => call.developmentDatabaseScope === "session"), true);
    assert.deepEqual(providerCalls[0].resources.map(({ resource }) => resource.id), ["database"]);
    assert.deepEqual(providerCalls[0].resources.map(({ resource }) => resource.kind), ["mysql"]);
    assert.equal(Object.hasOwn(providerCalls[0], "environment"), false);

    const valuesFile = privateEnvValuesPath(service.currentProjectRuntimeRoot());
    await assert.rejects(stat(valuesFile), { code: "ENOENT" });
    for (const change of [{ value: "not-the-host-database" }, { remove: true }]) {
      const blocked = await service.saveEnvUserValues({ environment: "dev", sessionId, values: {
        UNRELATED_USER_VALUE: { value: "must-not-be-partially-written" },
        DB_DATABASE: change
      } });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.code, "vibe64_env_value_not_editable");
      await assert.rejects(stat(valuesFile), { code: "ENOENT" });
      assert.equal(await readFile(path.join(sessionSource, ".env"), "utf8"), materialized);
    }
    assert.equal(providerCalls.length, 1, "rejected changes never provision resources");

    assert.deepEqual(await service.releaseSessionResources({ sessionId }), { ok: true });
    assert.equal(released.length, 1);
    assert.equal(released[0].sessionId, sessionId);
    assert.equal(released[0].developmentDatabaseScope, "session");
  });
});

test("the installed JSKIT MySQL Stack materializes its declared names without exposing the reader", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const sessionId = "jskit-resource-session";
    const sessionSource = sourcePath(targetRoot, sessionId);
    await mkdir(path.join(sessionSource, ".git", "info"), { recursive: true });
    await execFileAsync("git", ["init"], { cwd: sessionSource });
    await initializeGenesisProject({ projectRoot: sessionSource });
    await addGenesisStack({
      pieces: ["jskit-mysql"],
      projectRoot: sessionSource
    });

    const service = project(targetRoot, {
      resourceEnvironmentProvider: {
        managedDevelopmentDatabase: true,
        async environmentForResources({ resources }) {
          const [{ component, resource }] = resources;
          return {
            contract: "vibe64.resource-environment.v2",
            databaseToolEnvironment: {
              contract: "vibe64.database-tool-environment.v1",
              kind: "mysql",
              read: {
                database: "jskit_catalogue",
                host: "127.0.0.1",
                password: "reader-private",
                port: 23060,
                username: "jskit_reader"
              },
              write: {
                database: "jskit_catalogue",
                host: "127.0.0.1",
                password: "writer-private",
                port: 23060,
                username: "jskit_writer"
              }
            },
            resourceValues: [{
              declaration: {
                component,
                id: resource.id,
                kind: resource.kind
              },
              values: {
                database: "jskit_catalogue",
                host: "127.0.0.1",
                password: "writer-private",
                port: 23060,
                testDatabase: "jskit_catalogue_test",
                url: "mysql://jskit_writer:writer-private@127.0.0.1:23060/jskit_catalogue",
                username: "jskit_writer"
              }
            }]
          };
        }
      }
    });
    const store = await service.createSessionStore();
    await store.createSession({
      metadata: sourceMetadata(targetRoot, sessionId),
      runtimeKind: "genesis",
      sessionId
    });

    assert.deepEqual(await service.projectExecutionEnvironment({ sessionId }), {
      DB_CLIENT: "mysql2",
      DB_HOST: "127.0.0.1",
      DB_NAME: "jskit_catalogue",
      DB_PASSWORD: "writer-private",
      DB_PORT: "23060",
      DB_USER: "jskit_writer",
      TEST_DB_NAME: "jskit_catalogue_test"
    });
    const dotenv = await readFile(path.join(sessionSource, ".env"), "utf8");
    assert.doesNotMatch(dotenv, /jskit_reader|reader-private/u);
  });
});

test("the installed JSKIT PostgreSQL Stack materializes its declared names without exposing the reader", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const sessionId = "jskit-postgresql-resource-session";
    const sessionSource = sourcePath(targetRoot, sessionId);
    await mkdir(path.join(sessionSource, ".git", "info"), { recursive: true });
    await execFileAsync("git", ["init"], { cwd: sessionSource });
    await initializeGenesisProject({ projectRoot: sessionSource });
    await addGenesisStack({
      pieces: ["jskit-postgresql"],
      projectRoot: sessionSource
    });

    const service = project(targetRoot, {
      resourceEnvironmentProvider: {
        managedDevelopmentDatabase: true,
        async environmentForResources({ resources }) {
          const [{ component, resource }] = resources;
          return {
            contract: "vibe64.resource-environment.v2",
            databaseToolEnvironment: {
              contract: "vibe64.database-tool-environment.v1",
              kind: "postgresql",
              read: {
                database: "jskit_catalogue",
                host: "127.0.0.1",
                password: "reader-private",
                port: 33060,
                username: "jskit_reader"
              },
              write: {
                database: "jskit_catalogue",
                host: "127.0.0.1",
                password: "writer-private",
                port: 33060,
                username: "jskit_writer"
              }
            },
            resourceValues: [{
              declaration: {
                component,
                id: resource.id,
                kind: resource.kind
              },
              values: {
                database: "jskit_catalogue",
                host: "127.0.0.1",
                password: "writer-private",
                port: 33060,
                url: "postgresql://jskit_writer:writer-private@127.0.0.1:33060/jskit_catalogue",
                username: "jskit_writer"
              }
            }]
          };
        }
      }
    });
    const store = await service.createSessionStore();
    await store.createSession({
      metadata: sourceMetadata(targetRoot, sessionId),
      runtimeKind: "genesis",
      sessionId
    });

    assert.deepEqual(await service.projectExecutionEnvironment({ sessionId }), {
      DB_CLIENT: "pg",
      DB_HOST: "127.0.0.1",
      DB_NAME: "jskit_catalogue",
      DB_PASSWORD: "writer-private",
      DB_PORT: "33060",
      DB_USER: "jskit_writer"
    });
    const dotenv = await readFile(path.join(sessionSource, ".env"), "utf8");
    assert.doesNotMatch(dotenv, /jskit_reader|reader-private/u);
  });
});

test("managed app identities are stored in the repository source", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot);

    assert.deepEqual(await service.readPreviewApplicationIdentities(), {
      identities: [],
      ok: true
    });

    const saved = await service.savePreviewApplicationIdentities({
      identities: [
        {
          name: "Admin",
          type: "email",
          value: "admin@example.test"
        },
        {
          name: "user",
          type: "user-id",
          value: "42"
        }
      ]
    });

    assert.deepEqual(saved, {
      identities: [
        {
          name: "admin",
          type: "email",
          value: "admin@example.test"
        },
        {
          name: "user",
          type: "user-id",
          value: "42"
        }
      ],
      ok: true
    });
    assert.deepEqual(await service.readPreviewApplicationIdentities(), saved);

    const storedPath = path.join(
      targetRoot,
      ".vibe64",
      "preview-identities.json"
    );
    const stored = JSON.parse(await readFile(storedPath, "utf8"));
    assert.deepEqual(stored, {
      identities: saved.identities,
      version: 1
    });
    // Private on a person's own computer; a group-sharing host passes 0o660.
    assert.equal((await stat(storedPath)).mode & 0o777, 0o600);
    assert.deepEqual((await fsPromises.readdir(path.dirname(storedPath))).filter((name) => name.includes("preview-identities.json.")), [],
      "the atomic write leaves no temporary file beside the identities");
    await assert.rejects(() => readFile(path.join(
      service.currentProjectRuntimeRoot(),
      "preview",
      "application-identities.json"
    ), "utf8"), {
      code: "ENOENT"
    });
  });
});

test("managed app identities use the exact selected session source", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot);
    const store = await service.createSessionStore();
    const sessionSource = path.join(
      path.dirname(targetRoot),
      "managed-source",
      "sessions",
      "active",
      "identity-session",
      "source"
    );
    await mkdir(sessionSource, {
      recursive: true
    });
    await store.createSession({
      metadata: {
        source_kind: "session_clone",
        source_path: sessionSource,
        source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
      },
      runtimeKind: "genesis",
      sessionId: "identity-session"
    });

    const saved = await service.savePreviewApplicationIdentities({
      identities: [{
        name: "admin",
        type: "email",
        value: "admin@example.test"
      }],
      sessionId: "identity-session"
    });

    assert.deepEqual(
      await service.readPreviewApplicationIdentities({
        sessionId: "identity-session"
      }),
      saved
    );
    assert.deepEqual(JSON.parse(await readFile(path.join(
      sessionSource,
      ".vibe64",
      "preview-identities.json"
    ), "utf8")), {
      identities: saved.identities,
      version: 1
    });
    assert.deepEqual(await service.readPreviewApplicationIdentities(), {
      identities: [],
      ok: true
    });
  });
});

test("managed app identity writes cannot mutate a renewal-quiesced session source", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const sessionId = "identity-renewal";
    const sessionSource = sourcePath(targetRoot, sessionId);
    await mkdir(sessionSource, { recursive: true });
    const service = project(targetRoot, {
      inspectEnvironment() {
        const declaration = {
          components: [],
          environmentDefaults: [],
          files: [],
          resources: [],
          status: "ready"
        };
        return declaration;
      }
    });
    const store = await service.createSessionStore();
    await store.createSession({
      metadata: sourceMetadata(targetRoot, sessionId),
      runtimeKind: "genesis",
      sessionId
    });
    const active = await service.savePreviewApplicationIdentities({
      identities: [{
        name: "admin",
        type: "email",
        value: "admin@example.test"
      }],
      sessionId
    });
    assert.equal(active.ok, true);
    const storedPath = path.join(sessionSource, ".vibe64", "preview-identities.json");
    const storedBeforeRenewal = await readFile(storedPath, "utf8");
    await store.quiesceSessionForRenewal({
      renewalId: "renewal-preview-identities",
      sourceSessionId: sessionId
    });
    const pendingSave = service.savePreviewApplicationIdentities({
      identities: [{
        name: "member",
        type: "email",
        value: "member@example.test"
      }],
      sessionId
    });


    const blocked = await pendingSave;

    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "vibe64_session_renewal_quiesced");
    assert.equal(await readFile(storedPath, "utf8"), storedBeforeRenewal);
  });
});

test("managed app identity validation rejects ambiguous names", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot);
    const response = await service.savePreviewApplicationIdentities({
      identities: [
        {
          name: "admin",
          type: "email",
          value: "first@example.test"
        },
        {
          name: "ADMIN",
          type: "email",
          value: "second@example.test"
        }
      ]
    });

    assert.equal(response.ok, false);
    assert.equal(response.errors[0].code, "vibe64_invalid_application_identities_config");
    assert.equal(response.errors[0].message,
      "Managed app identity 1 (\"admin\") is not valid. The name \"admin\" is also used by identity 2. Each name must be unique.");
    assert.equal(response.messageCode, "vibe64_application_identity_name_duplicated");
    assert.deepEqual(response.messageParams, { name: "admin", position: 1 });
  });
});

async function writeStoredPreviewIdentities(sourceRoot, content) {
  const storedPath = path.join(sourceRoot, ".vibe64", "preview-identities.json");
  await mkdir(path.dirname(storedPath), { recursive: true });
  await writeFile(storedPath, typeof content === "string" ? content : `${JSON.stringify(content)}\n`, "utf8");
  return storedPath;
}

test("an invalid managed app identity still reads: the valid ones, and each invalid one in place with its reason", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot);
    await writeStoredPreviewIdentities(targetRoot, {
      identities: [
        { name: "you", type: "login", value: "kim" },
        { name: "admin", type: "email", value: "admin@example.test" },
        { name: "member", type: "login", value: "member" }
      ],
      version: 1
    });

    const read = await service.readPreviewApplicationIdentities();

    assert.equal(read.ok, true, JSON.stringify(read));
    assert.deepEqual(read.identities, [
      { name: "admin", type: "email", value: "admin@example.test" },
      { name: "member", type: "login", value: "member" }
    ]);
    assert.deepEqual(read.invalidIdentities, [{
      code: "vibe64_application_identity_name_reserved",
      name: "you",
      position: 1,
      reason: "The name \"you\" is reserved by Vibe64 (default, guest and you are). Choose another, such as admin or user.",
      type: "login",
      value: "kim"
    }]);
    assert.equal(read.fileProblem, undefined);
  });
});

test("a managed app identity file that is not an identity list reads as none, saying what is wrong with it", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot);
    for (const [content, problem] of [
      ["{\"identities\": [", /^\.vibe64\/preview-identities\.json is not valid JSON \(/u],
      [{ identities: [], version: 2 }, /^\.vibe64\/preview-identities\.json has version 2; this Vibe64 reads version 1\.$/u],
      [{ version: 1 }, /^\.vibe64\/preview-identities\.json has no "identities" list\.$/u],
      [["admin"], /^\.vibe64\/preview-identities\.json is not an identity list\.$/u]
    ]) {
      await writeStoredPreviewIdentities(targetRoot, content);
      const read = await service.readPreviewApplicationIdentities();
      assert.equal(read.ok, true, JSON.stringify(read));
      assert.deepEqual(read.identities, []);
      assert.match(read.fileProblem, problem);
    }

    const saved = await service.savePreviewApplicationIdentities({
      identities: [{ name: "admin", type: "email", value: "admin@example.test" }]
    });
    assert.equal(saved.ok, true, "saving replaces a file that could not be read");
    assert.deepEqual(await service.readPreviewApplicationIdentities(), saved);
  });
});

test("a save refuses an invalid managed app identity, naming it and the reason, and leaves the file as it was", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot);
    const stored = { identities: [{ name: "admin", type: "email", value: "admin@example.test" }], version: 1 };
    const storedPath = await writeStoredPreviewIdentities(targetRoot, stored);

    const response = await service.savePreviewApplicationIdentities({
      identities: [
        { name: "admin", type: "email", value: "admin@example.test" },
        { name: "you", type: "login", value: "kim" }
      ]
    });

    assert.equal(response.ok, false);
    assert.equal(response.errors[0].code, "vibe64_invalid_application_identities_config");
    assert.equal(response.errors[0].message,
      "Managed app identity 2 (\"you\") is not valid. The name \"you\" is reserved by Vibe64 (default, guest and you are). Choose another, such as admin or user.");
    assert.deepEqual(JSON.parse(await readFile(storedPath, "utf8")), stored);
  });
});

test("managed app identities ignore retired machine-local state", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot);
    const runtimeRoot = service.currentProjectRuntimeRoot();
    const retiredPath = path.join(
      runtimeRoot,
      "preview",
      "application-identities.json"
    );
    const identities = [
      {
        name: "admin",
        type: "email",
        value: "admin@example.test"
      },
      {
        name: "user",
        type: "login",
        value: "catalogue-user"
      }
    ];
    await mkdir(path.dirname(retiredPath), {
      recursive: true
    });
    await writeFile(retiredPath, `${JSON.stringify({
      identities,
      version: 1
    })}\n`, "utf8");

    assert.deepEqual(await service.readPreviewApplicationIdentities(), {
      identities: [],
      ok: true
    });
    assert.deepEqual(JSON.parse(await readFile(retiredPath, "utf8")), {
      identities,
      version: 1
    });
    await assert.rejects(() => readFile(path.join(
      targetRoot,
      ".vibe64",
      "preview-identities.json"
    ), "utf8"), {
      code: "ENOENT"
    });
  });
});

test("practice project runtime keeps its learning-space roots and lazy environment owner", async () => {
  await withTemporaryRoot(async root => {
    const { captureProjectRequestContext, currentProjectRequestContext } = await import("../../packages/vibe64-core/src/server/projectRequestContext.js");
    const projectsRoot = path.join(root, "projects");
    const core = createStudioProjectContext({ explicitProjectsRoot: projectsRoot, explicitSystemRoot: path.join(root, "system"),
      explicitManagedSourceRoot: projectsRoot, env: {}, home: root, learningSpace: { root: path.join(projectsRoot, ".learning") } });
    const service = createService({ ...projectServiceCollaborators(), logger: console, projectContext: core, env: { ORIGINAL_PRACTICE_ENV: "actual source owner" } });
    const actor = { uid: 42, username: "learner" };
    const practiceId = "12345678-1234-4234-8234-123456789abc";
    const pin = { course: { courseId: "intro-course", release: "0.1.0" }, topic: { schemaVersion: 1, topicId: "intro-topic", release: "0.1.0",
      repository: "example/learn-intro", commit: "a".repeat(40), topicHash: "b".repeat(64) }, lesson: { code: "INTRO-01", hash: "c".repeat(64) } };
    const training = { schemaVersion: 2, learnerKey: "NDI", practiceId, pin, exercise: { kind: "bundled", sourcePath: "training/exercises/app" } };
    const slug = `training-${practiceId.replaceAll("-", "")}`;
    await core.runWithPracticeProjectScope({ actor, training, access: "create" }, () => core.createWorkspaceProjectRecord({ slug, training }));
    let runtime;
    let captured;
    await core.runWithPracticeProjectScope({ actor, training, access: "write" }, () => service.runInProjectContext(slug, async () => {
      const current = currentProjectRequestContext();
      runtime = await service.createRuntimeWithoutSource();
      assert.equal(runtime.projectContextRoot, path.join(projectsRoot, ".learning", "NDI", practiceId, slug));
      assert.equal(runtime.projectContextRoot, current.targetRoot);
      assert.equal(runtime.stateRoot, current.projectRuntimeRoot);
      assert.equal(runtime.projectSessionSourceRoot, current.projectSessionSourceRoot);
      assert.equal(runtime.learningScope, null, "a practice project's runtime is an ordinary project runtime");
      captured = captureProjectRequestContext();
    }));
    await runWithProjectRequestContext({ slug: "other", targetRoot: root, vibe64User: { uid: 99 } }, async () => {
      assert.equal((await runtime.resolvePromptEnvironment()).ORIGINAL_PRACTICE_ENV, "actual source owner",
        "lazy environment remains with the admitted actual Project, not the caller's later context");
    });
    await runWithProjectRequestContext(captured, async () => {
      assert.equal((await service.createRuntimeWithoutSource()).projectContextRoot, runtime.projectContextRoot);
    });
  });
});

test("createRuntime refuses the retired inspectSource option instead of inspecting the source unseen", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot);
    await assert.rejects(service.createRuntime({ inspectSource: false }), /createRuntime takes no inspectSource option/u);
  });
});
