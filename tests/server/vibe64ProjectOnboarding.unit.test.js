import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createService } from "../../packages/vibe64-project/src/server/service.js";
import { createStudioProjectContext } from "../../packages/vibe64-core/src/server/studioProjectContext.js";
import { addGenesisStack, applyGenesisTemplate, initializeGenesisProject, inspectGenesisEnvironment, listGenesisTemplates, setGenesisCollaboration, setGenesisEngineeringProfile } from "../../packages/vibe64-genesis/src/server/index.js";
import { GIT_REPOSITORY_LAYOUT_ARGS } from "../../packages/vibe64-execution/src/server/env/gitRepositoryLayout.js";
import { recordChildProcessStarts } from "./childProcessStarts.js";
import { sourceMetadata, sourcePath, withTemporaryRoot, projectServiceCollaborators } from "./vibe64TestHelpers.js";

const exec = promisify(execFile);
const sessionId = "2026-09-06_10-00-00";

// Before each Git command the editor's own Git starts on a session's source, Git's own layout read checks that the
// repository is that folder's own (gitRepositoryLayout.js, security pass): its --show-toplevel asks for no project root.
// It is the command's own -c options followed by GIT_REPOSITORY_LAYOUT_ARGS, nothing else.
function isRepositoryLayoutCheck({ command, args }) {
  const options = args.slice(0, args.length - GIT_REPOSITORY_LAYOUT_ARGS.length);
  return command === "git" &&
    args.slice(options.length).join("\0") === GIT_REPOSITORY_LAYOUT_ARGS.join("\0") &&
    options.every((arg, index) => (index % 2 === 0 ? arg === "-c" : !arg.startsWith("-")));
}

async function fixture(targetRoot, options = {}) {
  const templateRoot = path.join(path.dirname(targetRoot), "template");
  const root = sourcePath(targetRoot, sessionId);
  for (const cwd of [templateRoot, root]) {
    await mkdir(cwd, { recursive: true });
    await exec("git", ["init", "--quiet", "--initial-branch=public"], { cwd });
    await initializeGenesisProject({ projectRoot: cwd });
  }
  await addGenesisStack({ projectRoot: templateRoot, pieces: ["nodejs"] });
  await writeFile(path.join(templateRoot, "genesis/blueprint.md"), "# Blueprint\n\nA command line starter.\n");
  await writeFile(path.join(templateRoot, "app.js"), "console.log('ready');\n");
  await exec("git", ["add", "-A"], { cwd: templateRoot });
  await exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--quiet", "-m", "Starter"], { cwd: templateRoot });
  const catalog = { schemaVersion: 1, templates: [{ id: "nodejs/public", technology: "nodejs", name: "Test", repository: templateRoot, branch: "public" }] };
  const templateSources = [{ namespace: "test", catalog }];
  // Another service over the same project, for a host's resources.
  const serviceWith = (hostOptions = {}) => createService({ ...projectServiceCollaborators(), logger: console,
    env: {},
    ...options,
    ...hostOptions,
    projectContext: createStudioProjectContext({
      env: process.env,
      explicitManagedSourceRoot: path.join(path.dirname(targetRoot), "managed-source"),
      explicitSystemRoot: path.join(path.dirname(targetRoot), "system"),
      explicitTargetRoot: targetRoot,
      home: path.dirname(targetRoot)
    }),
    applyTemplate: (input) => applyGenesisTemplate({ ...input, templateSources }),
    listTemplates: (input) => listGenesisTemplates({ ...input, templateSources })
  });
  const service = serviceWith();
  const store = await service.createSessionStore();
  await store.createSession({ sessionId, metadata: sourceMetadata(targetRoot, sessionId) });
  return { root, service, serviceWith, store, templateRoot };
}

test("an empty session offers starters and applies only the configured selection into that session", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { root, service, templateRoot } = await fixture(targetRoot);
    await setGenesisCollaboration({
      experience: "expert",
      explanationStyle: "conclusions",
      projectRoot: root,
      requirements: "- Preserve the project's existing terminology.",
      responseLength: "very_short",
      tone: "direct"
    });
    await setGenesisEngineeringProfile({ profile: "durable.v1", projectRoot: root });
    const collaboration = await readFile(path.join(root, "genesis/collaboration.md"), "utf8");
    const engineering = await readFile(path.join(root, "genesis/engineering.md"), "utf8");
    await exec("git", ["add", "-A"], { cwd: root });
    await exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--quiet", "-m", "Initial context"], { cwd: root });
    const originalCommit = (await exec("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
    const templateCommit = (await exec("git", ["rev-parse", "HEAD"], { cwd: templateRoot })).stdout.trim();
    const before = await service.readOnboarding({ sessionId });
    assert.equal(before.ok, true);
    assert.equal(before.inspection.state, "new");
    const choice = before.templates.find(({ id }) => id === "test:nodejs/public");
    assert.ok(choice, "the applied template must be offered by this installation's catalogue");
    const page = await service.readOnboarding({ sessionId, templateOffset: 0 });
    assert.deepEqual(page.templates, before.templates.slice(0, 10));
    assert.equal(page.templateTotal, before.templates.length);
    assert.deepEqual((await service.readOnboarding({ sessionId, templateId: choice.id })).templates, [choice]);
    assert.deepEqual((await service.readOnboarding({ sessionId, templateId: "missing:starter" })).templates, []);
    assert.deepEqual((await service.readOnboarding({ sessionId, templateOffset: before.templates.length })).templates, []);
    const observed = [];
    service.setTemplateApplicationObserver((input) => { observed.push(input); });
    const result = await service.applyTemplate({ sessionId, templateId: choice.id, repository: "/untrusted-browser-input", branch: "wrong" });
    assert.equal(result.ok, true, JSON.stringify(result));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(observed, [{ sessionId }], "an applied starter hands its session to workspace preparation");
    assert.equal((await service.readOnboarding({ sessionId })).inspection.state, "ready");
    assert.equal(result.application.template.id, choice.id);
    assert.deepEqual(result.application.source, { repository: templateRoot, branch: "public", revision: templateCommit });
    assert.equal(await readFile(path.join(root, "genesis/collaboration.md"), "utf8"), collaboration);
    assert.equal(await readFile(path.join(root, "genesis/engineering.md"), "utf8"), engineering);
    assert.equal((await exec("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim(), originalCommit);
    assert.equal(await readFile(path.join(root, "app.js"), "utf8"), "console.log('ready');\n");
    await assert.rejects(readFile(path.join(targetRoot, "app.js")), { code: "ENOENT" });
    assert.equal((await service.applyTemplate({ sessionId, templateId: "test:nodejs/public" })).ok, false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(observed.length, 1, "a refused starter does not prepare the workspace");
    assert.throws(() => service.setTemplateApplicationObserver({}), TypeError);
  });
});

test("onboarding preserves described, incomplete and incompatible Genesis sources", async (t) => {
  for (const scenario of [
    { name: "described", state: "ready", format: "current", action: "work" },
    { name: "missing intent", state: "adoption", format: "current", action: "adopt" },
    { name: "unversioned", state: "attention", format: "unversioned", action: "migrate", diagnostic: "PROJECT_FORMAT_UNVERSIONED" },
    { name: "outdated", state: "attention", format: "outdated", action: "migrate", diagnostic: "PROJECT_FORMAT_OUTDATED" },
    { name: "newer", state: "attention", format: "newer", action: "update-genesis", diagnostic: "PROJECT_FORMAT_NEWER" },
    { name: "invalid version", state: "attention", format: "invalid", action: "repair", diagnostic: "PROJECT_FORMAT_INVALID" },
    { name: "invalid Stack", state: "attention", format: "current", action: "repair" }
  ]) {
    await t.test(scenario.name, async () => {
      await withTemporaryRoot(async (targetRoot) => {
        const { root, service } = await fixture(targetRoot);
        await addGenesisStack({ projectRoot: root, pieces: ["nodejs"] });
        await writeFile(path.join(root, "application.js"), "console.log('existing application');\n");
        await writeFile(path.join(root, "genesis/blueprint.md"), scenario.name === "missing intent"
          ? "# Blueprint\n"
          : "# Blueprint\n\nA command-line application for inspecting invoices.\n");
        const versionPath = path.join(root, "genesis/version");
        const version = Number(await readFile(versionPath, "utf8"));
        if (scenario.name === "unversioned") await unlink(versionPath);
        if (scenario.name === "outdated") await writeFile(versionPath, `${version - 1}\n`);
        if (scenario.name === "newer") await writeFile(versionPath, `${version + 1}\n`);
        if (scenario.name === "invalid version") await writeFile(versionPath, "not a version\n");
        if (scenario.name === "invalid Stack") await writeFile(path.join(root, "genesis/stack.md"), "# Stack\n\n## Components\n\n- `not-a-real-technology`\n");
        await exec("git", ["add", "-A"], { cwd: root });
        await exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--quiet", "-m", "Existing application"], { cwd: root });
        const originalCommit = (await exec("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();

        const opening = await service.readOnboarding({ sessionId });
        assert.equal(opening.ok, true, JSON.stringify(opening));
        assert.equal(opening.inspection.state, scenario.state);
        assert.equal(opening.inspection.projectFormat.status, scenario.format);
        assert.equal(opening.inspection.nextAction, scenario.action);
        assert.equal(opening.inspection.templateEligible, false);
        assert.deepEqual(opening.templates, []);
        if (scenario.diagnostic) assert.equal(opening.inspection.diagnostics[0].code, scenario.diagnostic);
        assert.equal(opening.updateFirst, null);
        if (scenario.state === "attention") assert.ok(opening.inspection.diagnostics.length > 0);
        else assert.deepEqual(opening.inspection.diagnostics, []);
        const rejected = await service.applyTemplate({ sessionId, templateId: "test:nodejs/public" });
        assert.equal(rejected.ok, false);
        assert.equal(rejected.code, "TEMPLATE_PROJECT_NOT_EMPTY");
        assert.equal((await exec("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim(), originalCommit);
        assert.equal((await exec("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: root })).stdout, "");
      });
    });
  }
});

test("a ready session's setup reads its Env declaration from the session's own source without starting Git, and inspects the project there without asking Git for its root", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const inspections = [];
    const { root, service } = await fixture(targetRoot, {
      async inspectEnvironment(options) {
        const recorded = recordChildProcessStarts();
        try {
          const declaration = await inspectGenesisEnvironment(options);
          inspections.push({ declaration, starts: recorded.starts });
          return declaration;
        } finally {
          recorded.stop();
        }
      }
    });
    await addGenesisStack({ projectRoot: root, pieces: ["nodejs"] });
    await writeFile(path.join(root, "genesis/blueprint.md"), "# Blueprint\n\nA command-line application for inspecting invoices.\n");
    await writeFile(path.join(root, "application.js"), "console.log('existing application');\n");
    await exec("git", ["add", "-A"], { cwd: root });
    await exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--quiet", "-m", "Existing application"], { cwd: root });
    const reading = recordChildProcessStarts();
    let opening;
    try {
      opening = await service.readOnboarding({ sessionId });
    } finally {
      reading.stop();
    }
    assert.equal(opening.inspection.state, "ready", JSON.stringify(opening));
    assert.deepEqual(opening.environmentSetup, { missingKeys: [], warning: "" });
    const rootLookups = reading.starts.filter((start) => start.args.includes("--show-toplevel") && !isRepositoryLayoutCheck(start));
    assert.deepEqual(rootLookups, []);
    assert.equal(inspections.length, 1);
    // The session's source is its clone's own root: Genesis reads its Stack there, as Git would have found it.
    assert.deepEqual(inspections[0].declaration.components, ["nodejs"]);
    // Its one operation starts no git, so nothing to check one either (genesisProcessStarter.js).
    assert.deepEqual(inspections[0].starts, []);
  });
});

test("setup that needs attention waits for Update while it failed or the session is behind, then is offered again", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { root, service, store } = await fixture(targetRoot);
    await addGenesisStack({ projectRoot: root, pieces: ["nodejs"] });
    await writeFile(path.join(root, "genesis/blueprint.md"), "# Blueprint\n\nA command-line application for inspecting invoices.\n");
    await unlink(path.join(root, "genesis/version"));
    const saved = "e".repeat(40);
    await store.writeMetadataValue(sessionId, "repository_update_check", JSON.stringify({ ahead: 1, behind: 2, canonicalCommit: saved,
      checkedAt: "2026-11-03T12:00:00.000Z", incomingVersions: [{ commit: "f".repeat(40), message: "Port to JSKIT 0.3.0" }] }));
    let opening = await service.readOnboarding({ sessionId });
    assert.equal(opening.inspection.state, "attention");
    assert.deepEqual([opening.updateFirst.reason, opening.updateFirst.behind, opening.updateFirst.incomingVersions[0].shortCommit],
      ["behind", 2, "ffffffff"]);
    assert.match(opening.updateFirst.message, /^Main has 2 newer saved versions\. Update this session to take them in \(any unsaved work stays\) before saving\./);
    await store.writeBackgroundTaskEvent(sessionId, "update-session", { patch: { status: "failed", code: "vibe64_session_update_conflict",
      conflictPaths: ["package.json"], error: "1 file needs review before this session can update." } });
    opening = await service.readOnboarding({ sessionId });
    assert.equal(opening.updateFirst.reason, "failed");
    assert.match(opening.updateFirst.message, /Update needs repair first/);
    await store.writeBackgroundTaskEvent(sessionId, "update-session", { patch: { status: "ready", code: "", conflictPaths: [], error: "" } });
    await store.writeMetadataValue(sessionId, "repository_update_check", JSON.stringify({ ahead: 1, behind: 0, canonicalCommit: saved,
      checkedAt: "2026-11-03T12:05:00.000Z" }));
    opening = await service.readOnboarding({ sessionId });
    assert.equal(opening.inspection.state, "attention");
    assert.equal(opening.updateFirst, null, "after Update succeeds, setup is inspected and repaired against the updated session");
  });
});

test("existing source is adoption and a stale template request preserves it", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { root, service } = await fixture(targetRoot);
    await writeFile(path.join(root, "application.unknown"), "mature implementation");
    const opening = await service.readOnboarding({ sessionId });
    assert.equal(opening.inspection.state, "adoption");
    assert.deepEqual(opening.templates, []);
    const result = await service.applyTemplate({ sessionId, templateId: "test:nodejs/public" });
    assert.equal(result.ok, false);
    assert.equal(await readFile(path.join(root, "application.unknown"), "utf8"), "mature implementation");
    await assert.rejects(readFile(path.join(root, "app.js")), { code: "ENOENT" });
  });
});

test("template application requires an explicit open session and shares the agent write lock", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { root, service, store } = await fixture(targetRoot);
    assert.equal((await service.applyTemplate({ templateId: "test:nodejs/public" })).ok, false);
    let release;
    let entered;
    const gate = new Promise((resolve) => { release = resolve; });
    const ready = new Promise((resolve) => { entered = resolve; });
    const holding = store.runSessionExclusive(sessionId, "agent-write-mode", async () => {
      entered();
      await gate;
    });
    await ready;
    try {
      const result = await service.applyTemplate({ sessionId, templateId: "test:nodejs/public" });
      assert.equal(result.ok, false);
      assert.equal(result.code, "vibe64_agent_write_mode_busy");
      await assert.rejects(readFile(path.join(root, "app.js")), { code: "ENOENT" });
    } finally {
      release();
      await holding;
    }
  });
});

test("starter selection waits for brief assistant preparation under the existing source lock", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const release = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const events = [];
    const { service, store } = await fixture(targetRoot, {
      logger: {
        warn(event) {
          if (event.operation === "apply-project-template") {
            events.push(event);
            release.resolve();
          }
        }
      }
    });
    const holding = store.runSessionExclusive(sessionId, "agent-write-mode", async () => {
      entered.resolve();
      await release.promise;
    }, { operation: "prepare-agent-session" });
    await entered.promise;
    try {
      const result = await service.applyTemplate({ sessionId, templateId: "test:nodejs/public" });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.application.status, "applied");
      assert.equal(events[0].event, "vibe64.session_lock.contended");
      assert.equal(events[0].owner.operation, "prepare-agent-session");
    } finally {
      release.resolve();
      await holding;
    }
  });
});

test("environment preparation waits for a brief holder of the source lock", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const release = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const events = [];
    const { service, store } = await fixture(targetRoot, {
      logger: {
        warn(event) {
          if (event.operation === "prepare-project-environment") {
            events.push(event);
            release.resolve();
          }
        }
      }
    });
    // Workspace setup prepares its environment in the background while the
    // request that started it may still be releasing the same lock.
    const holding = store.runSessionExclusive(sessionId, "agent-write-mode", async () => {
      entered.resolve();
      await release.promise;
    }, { operation: "prepare-workspace" });
    await entered.promise;
    try {
      const environment = await service.projectExecutionEnvironment({ sessionId, target: "workspace-setup" });
      assert.equal(typeof environment, "object");
      assert.equal(events[0].event, "vibe64.session_lock.contended");
      assert.equal(events[0].owner.operation, "prepare-workspace");
    } finally {
      release.resolve();
      await holding;
    }
  });
});

test("project environment setup does not require outputs and clears after Env is saved", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { root, service, serviceWith } = await fixture(targetRoot, {
      inspectEnvironment: () => ({
        components: [],
        environmentDefaults: [],
        files: [],
        resources: [{
          component: "example",
          resource: {
            id: "storage",
            kind: "object-storage",
            environmentAlternatives: [
              { preferred: true, bindings: { token: "STORAGE_TOKEN", region: "STORAGE_REGION" }, allowEmpty: ["region"] },
              { bindings: { url: "STORAGE_URL" } }
            ]
          }
        }]
      })
    });
    await writeFile(path.join(root, "genesis/blueprint.md"), "# Blueprint\n\nAn archive of research documents.\n");
    await writeFile(path.join(root, "research.md"), "# Research archive\n");
    await writeFile(path.join(root, "genesis/stack.md"), "# Stack\n\n## Components\n\n- `nodejs`\n");
    const initial = await service.readOnboarding({ sessionId });
    assert.equal(initial.inspection.state, "ready");
    assert.deepEqual(initial.environmentSetup.missingKeys, ["STORAGE_TOKEN", "STORAGE_REGION"]);
    // The editor's own process environment never reaches a session's processes, so it configures nothing: onboarding
    // and Env still ask for the project's own value, as the environment's status counts it.
    const editorEnvService = serviceWith({ env: { STORAGE_URL: "https://editor-own.example.test" } });
    assert.deepEqual((await editorEnvService.readOnboarding({ sessionId })).environmentSetup.missingKeys, ["STORAGE_TOKEN", "STORAGE_REGION"]);
    const editorEnv = await editorEnvService.readEnv({ sessionId });
    assert.deepEqual(editorEnv.env.records.find((record) => record.key === "STORAGE_TOKEN")?.requiredFor, ["server"]);
    assert.equal((await editorEnvService.projectEnvironmentStatus({ sessionId })).status, "missing-configuration");
    const saved =await service.saveEnvUserValues({ values: {
      STORAGE_TOKEN: { value: "private-token", secret: true },
      STORAGE_REGION: ""
    } });
    assert.equal(saved.ok, true);
    const configured = await service.readOnboarding({ sessionId });
    assert.deepEqual(configured.environmentSetup.missingKeys, []);
    assert.equal(JSON.stringify(configured).includes("private-token"), false);
    const savedAlternative = await service.saveEnvUserValues({ values: {
      STORAGE_TOKEN: "",
      STORAGE_URL: { value: "private-url", secret: true }
    } });
    assert.equal(savedAlternative.ok, true);
    const alternative = await service.readOnboarding({ sessionId });
    assert.deepEqual(alternative.environmentSetup.missingKeys, []);
    assert.equal(JSON.stringify(alternative).includes("private-url"), false);
    const hostedService = serviceWith({ resourceEnvironmentProvider: {
      managedDevelopmentDatabase: true,
      environmentForProvisionedResources: () => ({
        contract: "vibe64.resource-environment.v2", ok: true, prepared: true,
        resourceValues: [{
          declaration: { component: "example", id: "storage", kind: "object-storage" },
          values: { token: "host-private-token", region: "host-region" }
        }]
      }),
      environmentForResources() { assert.fail("Reading onboarding must never provision resources."); }
    } });
    await hostedService.saveEnvUserValues({ values: { STORAGE_URL: "" } });
    const hosted = await hostedService.readOnboarding({ sessionId });
    assert.equal(hosted.ok, true, JSON.stringify(hosted));
    assert.deepEqual(hosted.environmentSetup.missingKeys, []);
    assert.equal(JSON.stringify(hosted).includes("host-private-token"), false);
  });
});

test("a fresh managed starter remains readable before database preparation and execution still provisions", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const resource = {
      component: "application",
      resource: {
        id: "database",
        kind: "mysql",
        environmentAlternatives: [{
          preferred: true,
          bindings: { database: "DB_NAME", host: "DB_HOST", password: "DB_PASSWORD", port: "DB_PORT", username: "DB_USER" }
        }]
      }
    };
    const pending = { contract: "vibe64.resource-environment.v2", prepared: false, resourceValues: [], ok: true };
    let provisionCalls = 0;
    let inspectionCalls = 0;
    let inspectionError = new Error("Stored database service metadata could not be read.");
    const { root, service } = await fixture(targetRoot, {
      inspectEnvironment: () => ({ components: [], environmentDefaults: [], files: [], resources: [resource] }),
      resourceEnvironmentProvider: {
        managedDevelopmentDatabase: true,
        environmentForProvisionedResources() {
          inspectionCalls += 1;
          if (inspectionError) throw inspectionError;
          return pending;
        },
        environmentForResources() {
          provisionCalls += 1;
          return pending;
        }
      }
    });
    const applied = await service.applyTemplate({ sessionId, templateId: "test:nodejs/public" });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.application.status, "applied");
    assert.equal(inspectionCalls, 0, "a successful source import must not depend on a later environment read");
    const failedInspection = await service.readOnboarding({ sessionId });
    assert.equal(failedInspection.ok, false);
    assert.match(failedInspection.error, /Stored database service metadata/);
    inspectionError = null;
    const inspected = await service.readOnboarding({ sessionId });
    assert.equal(inspected.ok, true, JSON.stringify(inspected));
    assert.equal(inspected.inspection.state, "ready");
    assert.deepEqual(inspected.templates, []);
    assert.deepEqual(inspected.environmentSetup.missingKeys, []);
    assert.deepEqual(await service.projectInspectionEnvironment({ sessionId }), {});
    assert.equal((await service.projectEnvironmentStatus({ sessionId })).status, "not-prepared");
    await assert.rejects(service.sessionDatabaseEnvironment({ sessionId }), {
      code: "vibe64_session_database_not_prepared"
    });
    pending.resourceValues = [{
      declaration: { component: "application", id: "database", kind: "mysql" },
      values: { database: "derived_name", host: "127.0.0.1", password: "unprepared-secret", port: "3306", username: "derived_writer" }
    }];
    const status = await service.projectEnvironmentStatus({ sessionId });
    assert.equal(status.status, "not-prepared", "Derived credentials do not establish resource preparation.");
    assert.deepEqual(status.resources, [{ id: "database", kind: "mysql", configured: true, required: true }]);
    assert.equal(JSON.stringify(status).includes("unprepared-secret"), false);
    assert.equal(JSON.stringify(status).includes("derived_writer"), false);
    await assert.rejects(service.sessionDatabaseEnvironment({ sessionId }), {
      code: "vibe64_session_database_not_prepared"
    });
    pending.resourceValues = [];
    assert.equal((await service.readEnv({ sessionId })).ok, true);
    assert.equal(provisionCalls, 0);
    await assert.rejects(readFile(path.join(root, ".env")), { code: "ENOENT" });
    await assert.rejects(service.projectExecutionEnvironment({ sessionId, reusePrepared: true }), {
      code: "vibe64_managed_database_resource_missing"
    });
    assert.equal(provisionCalls, 1, "an unprepared inspection must still enter normal execution preparation");
  });
});

// A managed database service stops while nothing uses it, and its sessions'
// prepared state goes with it. Database prepares again a session whose
// preparation succeeded with these exact resources, as Preview does; a session
// never prepared, prepared with other resources, or failed still asks for it.
test("Database prepares again a session prepared with the same resources, and only that session", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const resource = {
      component: "application",
      resource: {
        id: "database",
        kind: "mysql",
        environmentAlternatives: [{
          preferred: true,
          bindings: { database: "DB_NAME", host: "DB_HOST", password: "DB_PASSWORD", port: "DB_PORT", username: "DB_USER" }
        }]
      }
    };
    const identity = "a".repeat(64);
    const endpoint = (username) => ({ database: "catalogue", host: "127.0.0.1", password: `${username}-secret`, port: 23060, username });
    let prepared = false;
    const provisioned = [];
    const environment = () => ({
      contract: "vibe64.resource-environment.v2",
      ok: true,
      prepared,
      resourcePreparation: { identity, preserved: prepared },
      resourceValues: [{
        declaration: { component: "application", id: "database", kind: "mysql" },
        values: { database: "catalogue", host: "127.0.0.1", password: "writer-secret", port: 23060, username: "writer" }
      }],
      ...(prepared ? { databaseToolEnvironment: {
        contract: "vibe64.database-tool-environment.v1", kind: "mysql", read: endpoint("reader"), write: endpoint("writer")
      } } : {})
    });
    const { service, store } = await fixture(targetRoot, {
      inspectEnvironment: () => ({ components: [], environmentDefaults: [], files: [], resources: [resource] }),
      resourceEnvironmentProvider: {
        managedDevelopmentDatabase: true,
        environmentForProvisionedResources: () => environment(),
        environmentForResources(input) {
          provisioned.push(input.sessionId);
          prepared = true;
          return environment();
        }
      }
    });
    const setup = (state) => store.writeMetadataValue(sessionId, "workspace_setup",
      JSON.stringify({ recipeHash: "sha256:recipe", ...state }));
    const notPrepared = { code: "vibe64_session_database_not_prepared" };

    await assert.rejects(service.sessionDatabaseEnvironment({ sessionId }), notPrepared, "never prepared");
    await setup({ status: "succeeded", resourceIdentity: "b".repeat(64) });
    await assert.rejects(service.sessionDatabaseEnvironment({ sessionId }), notPrepared, "prepared with other resources");
    await setup({ status: "failed", diagnostic: "Migrations failed." });
    await assert.rejects(service.sessionDatabaseEnvironment({ sessionId }), notPrepared, "failed preparation");
    assert.deepEqual(provisioned, [], "Database never prepares a session that was not prepared with these resources");

    await setup({ status: "succeeded", resourceIdentity: identity });
    const tool = await service.sessionDatabaseEnvironment({ session: await store.readSession(sessionId), sessionId });
    assert.equal(tool.databaseToolEnvironment.write.username, "writer");
    assert.equal(tool.databaseToolEnvironment.read.username, "reader");
    assert.deepEqual(provisioned, [sessionId], "the stopped service's session is prepared again once");
    await service.sessionDatabaseEnvironment({ sessionId });
    assert.deepEqual(provisioned, [sessionId], "a prepared session is read without preparing");
  });
});
