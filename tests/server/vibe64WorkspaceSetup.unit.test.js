import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { configureVibe64Host, runVibe64Command } from "@local/vibe64-execution/server";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { Vibe64SessionRuntime } from "@local/vibe64-runtime/server/runtime";
import {
  currentProjectRequestContext,
  runWithProjectRequestContext
} from "@local/vibe64-core/server/projectRequestContext";
import {
  __testables,
  workspaceSetupState,
  workspaceSetupStateFromMetadata
} from "@local/vibe64-runtime/server/workspaceSetupState";
import { createWorkspaceSetupRunner } from "../../packages/vibe64-terminals/src/server/workspaceSetup.js";
import { WORKSPACE_SETUP_COMMAND_TIMEOUT_MS } from "../../packages/vibe64-terminals/src/server/workspaceSetupRules.js";
import {
  initializeGenesisProject,
  inspectVibe64WorkspaceSetup,
  parseVibe64WorkspaceSetupLines
} from "../../packages/vibe64-genesis/src/server/index.js";
import {
  managedSessionSourceRoot,
  projectRuntimeRoot,
  sourceMetadata,
  sourcePath,
  withTemporaryRoot,
  projectServiceCollaborators
} from "./vibe64TestHelpers.js";

const { WORKSPACE_SETUP_TRANSCRIPT_MAX_LENGTH, WORKSPACE_SETUP_TRANSCRIPT_TRUNCATED_MARKER } = __testables;

const execFileAsync = promisify(execFile);

// storeDoubles(store) names the store operations a test replaces; the rest stay real.
async function workspaceSession(targetRoot, sessionId = "workspace-session", {
  projectSessionSourceRoot = "",
  storeDoubles = () => ({})
} = {}) {
  const sourceRoot = sourcePath(targetRoot, sessionId);
  await mkdir(path.join(sourceRoot, "web"), {
    recursive: true
  });
  const store = createVibe64SessionStore({ projectContextRoot: targetRoot, projectRuntimeRoot: projectRuntimeRoot(targetRoot) });
  const runtime = new Vibe64SessionRuntime({
    promptEnvironment: {
      SETUP_ENV_PROBE: "from-prompt-environment"
    },
    projectContextRoot: targetRoot,
    projectRuntimeRoot: projectRuntimeRoot(targetRoot),
    projectSessionSourceRoot,
    store: Object.freeze({ ...store, ...storeDoubles(store) })
  });
  await runtime.store.createSession({
    metadata: sourceMetadata(targetRoot, sessionId),
    runtimeKind: "genesis",
    sessionId
  });
  return {
    runtime,
    session: await runtime.store.readSession(sessionId),
    sourceRoot
  };
}

function readyProject() {
  return {
    async projectEnvironmentStatus() { return { status: "ready" }; },
    // A database of each session's own: a failed step keeps its own words.
    async developmentDatabasePolicy() { return { developmentDatabase: { managed: true, scope: "session" } }; }
  };
}

function readySetup(overrides = {}) {
  return {
    components: ["jskit"],
    diagnostics: [],
    recipeHash: "sha256:recipe",
    runtimeRequirements: ["nodejs"],
    source: "project",
    stackHash: "sha256:stack",
    status: "ready",
    steps: [{
      argv: ["npm", "install"],
      label: "Install JavaScript dependencies",
      runtimeRequirements: ["nodejs"],
      workdir: "."
    }],
    ...overrides
  };
}

test("workspace preparation executes declared argv in order through the managed gateway", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session, sourceRoot } = await workspaceSession(targetRoot);
    const calls = [];
    const workflowCalls = [];
    const workflowId = "7abcf25f-8c93-4965-91ac-7f6c866ad39b";
    const runner = createWorkspaceSetupRunner({
      async startWorkflow(input) {
        workflowCalls.push(input);
        assert.equal(calls.length, 0);
        return { ok: true, workflow: { id: workflowId } };
      },
      async finishWorkflow(id, options) {
        workflowCalls.push({ id, ...options });
        assert.equal(calls.length, 2);
      },
      project: {
        inspectWorkspaceSetup: () => readySetup({
          steps: [{
            argv: ["composer", "install", "--no-interaction"],
            label: "Install PHP dependencies",
            runtimeRequirements: ["composer", "php"],
            workdir: "."
          }, {
            argv: ["npm", "install"],
            label: "Install JavaScript dependencies",
            runtimeRequirements: ["nodejs"],
            workdir: "web"
          }]
        }),
        ...readyProject(),
        async projectExecutionEnvironment(input) {
          assert.equal(input.includeResourceConfiguration, true);
          return {
            environment: { PROJECT_SETTING: "configured-secret-value" },
            resourceConfigurationFingerprint: "b".repeat(64)
          };
        }
      },
      async runCommand(request) {
        calls.push(request);
        return {
          exitCode: 0,
          ok: true,
          output: request.command === "composer"
            ? "Downloading PHP packages\nconfigured-secret-value\n"
            : "Installing JavaScript packages\nAPI_TOKEN=raw-token\n"
        };
      }
    });

    const started = await runner.start({ runtime, session });
    assert.equal(started.state.status, "running");
    assert.match(started.state.transcript, /\[Install PHP dependencies\] Running\./u);
    assert.equal(runner.isRunning(session.sessionId), true);
    assert.equal(await runner.wait(session.sessionId), await started.completion);
    assert.equal(runner.isRunning(session.sessionId), false);

    assert.equal(workflowCalls.length, 2);
    assert.deepEqual(workflowCalls[0].operation, { kind: "workspace-setup" });
    assert.equal(workflowCalls[0].sourceRoot, sourceRoot);
    assert.deepEqual(workflowCalls[0].configuration, { environmentFingerprint: "b".repeat(64) });
    assert.equal(JSON.stringify(workflowCalls).includes("configured-secret-value"), false);
    assert.deepEqual(workflowCalls[0].steps, [
      { argv: ["composer", "install", "--no-interaction"], workdir: "." },
      { argv: ["npm", "install"], workdir: "web" }
    ]);
    assert.deepEqual(workflowCalls[0].runtimes, ["node26", "composer", "php"]);
    assert.equal(workflowCalls[0].env.SETUP_ENV_PROBE, "from-prompt-environment");
    assert.deepEqual(workflowCalls[1], { id: workflowId, outcome: "succeeded", defer: true });

    assert.deepEqual(calls.map(({ command, args, cwd }) => ({ args, command, cwd })), [{
      args: ["install", "--no-interaction"],
      command: "composer",
      cwd: sourceRoot
    }, {
      args: ["install"],
      command: "npm",
      cwd: path.join(sourceRoot, "web")
    }]);
    for (const call of calls) {
      assert.equal(call.execution.workflowId, workflowId);
      assert.equal(call.execution.sessionId, session.sessionId);
      assert.equal(call.actor, "app");
      assert.equal(call.envPolicy, "project");
      assert.deepEqual(call.allowedRoots, [sourceRoot]);
      assert.deepEqual(call.project.runtimeConfigEnv, {
        PROJECT_SETTING: "configured-secret-value"
      });
      assert.equal(Object.hasOwn(call.project, "databaseEnv"), false);
      assert.deepEqual(call.runtimes, ["node26", "composer", "php"]);
      assert.equal(call.timeout, WORKSPACE_SETUP_COMMAND_TIMEOUT_MS);
    }

    const stored = workspaceSetupStateFromMetadata(
      (await runtime.store.readSession(session.sessionId)).metadata
    );
    assert.equal(stored.status, "succeeded");
    assert.equal(stored.currentLabel, "Install JavaScript dependencies");
    assert.equal(stored.recipeHash, "sha256:recipe");
    assert.equal(stored.diagnostic, "");
    assert.match(stored.transcript, /\[Install PHP dependencies\] Running\./u);
    assert.match(stored.transcript, /Downloading PHP packages/u);
    assert.match(stored.transcript, /\[Install JavaScript dependencies\] Succeeded\./u);
    assert.match(stored.transcript, /Workspace preparation succeeded\./u);
    assert.doesNotMatch(stored.transcript, /configured-secret-value|raw-token|--no-interaction/u);
    assert.match(stored.transcript, /\[redacted\]/u);
  });
});


test("every Workspace setup step gets its project's setup cache, made on demand outside the session and kept", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const projectRoot = managedSessionSourceRoot(targetRoot);
    const cache = path.join(projectRoot, "setup-cache");
    const calls = [];
    const runnerFor = () => createWorkspaceSetupRunner({
      async startWorkflow() { return { ok: true, workflow: { id: "7abcf25f-8c93-4965-91ac-7f6c866ad39b" } }; },
      async finishWorkflow() {},
      project: {
        inspectWorkspaceSetup: () => readySetup({
          steps: [{ argv: ["composer", "install"], label: "Install PHP dependencies", runtimeRequirements: ["php"], workdir: "." },
            { argv: ["npm", "ci"], label: "Install JavaScript dependencies", runtimeRequirements: ["nodejs"], workdir: "." }]
        }),
        ...readyProject(),
        async projectExecutionEnvironment() { return { environment: {}, resourceConfigurationFingerprint: "b".repeat(64) }; }
      },
      async runCommand(request) {
        calls.push(request);
        await writeFile(path.join(request.setupCacheDirectory, request.command), "kept\n");
        return { exitCode: 0, ok: true, output: "" };
      }
    });

    for (const sessionId of ["first-session", "second-session"]) {
      const { runtime, session } = await workspaceSession(targetRoot, sessionId, { projectSessionSourceRoot: projectRoot });
      const started = await runnerFor().start({ runtime, session });
      await started.completion;
      assert.equal(workspaceSetupStateFromMetadata((await runtime.store.readSession(session.sessionId)).metadata).status, "succeeded");
    }
    assert.deepEqual(calls.map(({ setupCacheDirectory }) => setupCacheDirectory), [cache, cache, cache, cache]);
    assert.equal(await readFile(path.join(cache, "npm"), "utf8"), "kept\n");
  });
});

// On 24 Nov 2026 a hosted session's preparation after a restart ran for minutes ("Keep connected JSKIT AI in effect
// (npm)") while a message waited for it, and the server's log had no line about the preparation at all.
test("workspace preparation logs its run and each step's start, finish and duration", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    const logged = [];
    const record = level => (fields, message) => logged.push({ level, message, ...fields });
    const logger = { debug() {}, error: record("error"), info: record("info"), warn: record("warn"), child() { return logger; } };
    const runner = createWorkspaceSetupRunner({
      logger,
      async startWorkflow() { return { ok: true, workflow: { id: "7abcf25f-8c93-4965-91ac-7f6c866ad39c" } }; },
      async finishWorkflow() {},
      project: {
        inspectWorkspaceSetup: () => readySetup({
          steps: [{ argv: ["npm", "install"], label: "Install JavaScript dependencies", runtimeRequirements: ["nodejs"], workdir: "." },
            { argv: ["npm", "run", "db:prepare"], label: "Prepare the database", runtimeRequirements: ["nodejs"], workdir: "." }]
        }),
        ...readyProject(),
        async projectExecutionEnvironment() { return { environment: { PROJECT_SETTING: "configured-secret-value" } }; }
      },
      async runCommand(request) {
        return request.args.includes("db:prepare")
          ? { exitCode: 2, ok: false, output: "configured-secret-value refused\n" }
          : { exitCode: 0, ok: true, output: "installed\n" };
      }
    });
    const started = await runner.start({ runtime, session });
    assert.equal((await started.completion).status, "failed");
    const events = logged.filter(({ event }) => String(event || "").startsWith("vibe64.workspace_setup."));
    assert.deepEqual(events.map(({ event, phase, label, outcome }) => [event, phase, label ?? "", outcome ?? ""]), [
      ["vibe64.workspace_setup.run", "started", "", ""],
      ["vibe64.workspace_setup.step", "started", "Install JavaScript dependencies", ""],
      ["vibe64.workspace_setup.step", "finished", "Install JavaScript dependencies", "succeeded"],
      ["vibe64.workspace_setup.step", "started", "Prepare the database", ""],
      ["vibe64.workspace_setup.step", "finished", "Prepare the database", "failed"],
      ["vibe64.workspace_setup.run", "finished", "", "failed"]
    ]);
    for (const event of events) {
      assert.equal(event.sessionId, session.sessionId);
      // The default log level keeps every one of them.
      assert.equal(event.level, "warn");
    }
    for (const event of events.filter(({ phase }) => phase === "finished")) assert.ok(Number.isFinite(event.durationMs));
    assert.equal(events.find(({ label, phase }) => label === "Prepare the database" && phase === "finished").exitCode, 2);
    assert.equal(JSON.stringify(events).includes("configured-secret-value"), false);
  });
});

test("a requested connected preparation returns at once and records each progress step", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const labels = [];
    const { runtime, session } = await workspaceSession(targetRoot, undefined, { storeDoubles: (store) => ({
      async writeMetadataValue(id, name, value) {
        if (name === "workspace_setup") labels.push(JSON.parse(value).currentLabel);
        return store.writeMetadataValue(id, name, value);
      }
    }) });
    const stored = async () => workspaceSetupStateFromMetadata(
      (await runtime.store.readSession(session.sessionId)).metadata
    );
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let preparations = 0;
    const people = [];
    const lines = ["[Connected] jskit copied at abcdef012345.", "[Connected] genesis ready at 111111111111."];
    const runner = createWorkspaceSetupRunner({
      async startWorkflow() { return { ok: true, workflow: { id: "6f0a9a54-2a43-4d7b-9a3e-6c1b4c0b8f11" } }; },
      async finishWorkflow() {},
      async connectedPreparation({ mode, onProgress, vibe64User }) {
        if (mode === "inspect") return { inputsHash: "sha256:connected", sourceRoots: [] };
        preparations += 1;
        people.push(vibe64User);
        await onProgress("Copying connected repository jskit");
        await gate;
        return { inputsHash: "sha256:connected", lines };
      },
      project: {
        inspectWorkspaceSetup: () => readySetup({ connectedDevelopment: { inputsHash: "sha256:connected" } }),
        ...readyProject(),
        async projectExecutionEnvironment() { return { environment: {}, resourceConfigurationFingerprint: "c".repeat(64) }; }
      },
      async runCommand() { return { exitCode: 0, ok: true, output: "" }; }
    });

    const person = { username: "ada" };
    const started = await runner.start({ retry: true, runtime, session, vibe64User: person });
    assert.equal(started.state.status, "running");
    assert.equal(started.state.currentLabel, "Preparing connected repositories");
    assert.equal(runner.isRunning(session.sessionId), true);
    const again = await runner.start({ retry: true, runtime, session });
    assert.equal(again.completion, started.completion, "a repeated start joins the running preparation");
    await waitForStoredLabel(stored, "Copying connected repository jskit");
    assert.equal((await stored()).status, "running");

    release();
    const finished = await started.completion;
    assert.equal(finished.status, "succeeded");
    assert.equal(preparations, 1);
    assert.deepEqual(people, [person], "connected preparation knows the person who asked");
    assert.ok(labels.indexOf("Checking connected repositories") > labels.indexOf("Copying connected repository jskit"),
      "the label names the access recheck after copying");
    const transcript = (await stored()).transcript;
    for (const line of lines) assert.ok(transcript.includes(line), `transcript reports: ${line}`);
    assert.equal(runner.isRunning(session.sessionId), false);
    assert.equal((await stored()).status, "succeeded");
  });
});

test("a failed connected preparation names its repository and reason, and its retry never shows that failure as progress", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    const stored = async () => workspaceSetupStateFromMetadata(
      (await runtime.store.readSession(session.sessionId)).metadata
    );
    const lastLine = text => text.trim().split("\n").at(-1);
    let unavailable = true;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const runner = createWorkspaceSetupRunner({
      async startWorkflow() { return { ok: true, workflow: { id: "6f0a9a54-2a43-4d7b-9a3e-6c1b4c0b8f11" } }; },
      async finishWorkflow() {},
      async connectedPreparation({ mode, onProgress }) {
        if (mode === "inspect") return { inputsHash: "sha256:connected", sourceRoots: [] };
        if (unavailable) {
          throw Object.assign(new Error("Connected repository vibe64: GitHub refused the clone."),
            { code: "vibe64_connected_copy_failed" });
        }
        await onProgress("Copying connected repository vibe64");
        await gate;
        return { inputsHash: "sha256:connected", lines: ["[Connected] jskit ready at 111111111111."] };
      },
      project: {
        inspectWorkspaceSetup: () => readySetup({ connectedDevelopment: { inputsHash: "sha256:connected" } }),
        ...readyProject(),
        async projectExecutionEnvironment() { return { environment: {}, resourceConfigurationFingerprint: "c".repeat(64) }; }
      },
      async runCommand() { return { exitCode: 0, ok: true, output: "" }; }
    });

    const failed = await (await runner.start({ retry: true, runtime, session })).completion;
    assert.equal(failed.status, "failed");
    assert.equal(failed.diagnostic, "Connected repository vibe64: GitHub refused the clone.",
      "the diagnostic names the connected repository that failed");
    assert.match(failed.transcript, /\nConnected repository vibe64: GitHub refused the clone\.\n/u,
      "the output keeps the reason, not only the failed step");
    assert.equal(lastLine(failed.transcript), "[Prepare connected repositories] Failed.");

    unavailable = false;
    const retried = await runner.start({
      retry: true,
      runtime,
      session: await runtime.getSessionWithoutSource(session.sessionId)
    });
    assert.equal(lastLine(retried.state.transcript), "[Preparing connected repositories] Running.",
      "a retry's first progress is its own, never the earlier attempt's failure");
    await waitForStoredLabel(stored, "Copying connected repository vibe64");
    assert.equal(lastLine((await stored()).transcript), "[Preparing connected repositories] Running.");
    release();
    const succeeded = await retried.completion;
    assert.equal(succeeded.status, "succeeded");
    assert.equal(succeeded.transcript.match(/Workspace preparation retry started\./gu)?.length, 1,
      "the retry is recorded once");
    assert.ok(succeeded.transcript.includes("[Connected] jskit ready at 111111111111."));
  });
});

for (const [phase, change] of ["environment preparation", "admission"].flatMap((phase) =>
  ["command", "removed setup", "estimates", "removed estimates", "invalid estimates"].map((change) => [phase, change]))) {
  test(`workspace preparation rechecks ${change} after ${phase} before execution`, async () => {
    await withTemporaryRoot(async (targetRoot) => {
      const { runtime, session, sourceRoot } = await workspaceSession(targetRoot);
      await execFileAsync("git", ["init", "--initial-branch=main"], { cwd: sourceRoot });
      await initializeGenesisProject({ projectRoot: sourceRoot });
      const stackPath = path.join(sourceRoot, "genesis/stack.md");
      const setup = "- Prepare `Prepare app` with `nodejs`: `node` `before.js`";
      const estimates = "## Resource estimates\n\n### Workspace setup\n- Typical MiB: `128`\n- High MiB: `256`\n";
      const original = `# Stack\n\n## Components\n\n## Workspace setup\n\n${setup}\n\n${estimates}`;
      const updated = change === "command" ? original.replace("`before.js`", "`after.js`")
        : change === "removed setup" ? original.replace(setup, "- Nothing.")
        : change === "estimates" ? original.replace("`256`", "`512`")
        : change === "removed estimates" ? original.replace(estimates, "")
        : original.replace("`256`", "`invalid`");
      await writeFile(stackPath, original);
      const initial = await inspectVibe64WorkspaceSetup({ projectRoot: sourceRoot });
      assert.equal(initial.status, "ready");
      assert.equal(initial.resourceEstimates.status, "ready");
      let environmentCalls = 0;
      const admissions = [];
      const commands = [];
      const finishes = [];
      const workflowId = "4c6a4b6c-1fde-4364-9f48-5b1cafb2535c";
      const runner = createWorkspaceSetupRunner({
        project: {
          inspectWorkspaceSetup: inspectVibe64WorkspaceSetup,
          ...readyProject(),
          async projectExecutionEnvironment() {
            environmentCalls += 1;
            if (phase === "environment preparation") await writeFile(stackPath, updated);
            return { environment: {}, resourceConfigurationFingerprint: "a".repeat(64) };
          }
        },
        async startWorkflow(input) {
          admissions.push(input);
          if (phase === "admission") await writeFile(stackPath, updated);
          return { ok: true, workflow: { id: workflowId } };
        },
        async finishWorkflow(id, options) { finishes.push({ id, ...options }); },
        async runCommand(input) {
          commands.push(input);
          return { ok: true, exitCode: 0 };
        }
      });
      const result = await (await runner.start({ runtime, session })).completion;
      assert.equal(environmentCalls, 1, "Reinspection must not repeat environment provisioning.");
      assert.equal(await readFile(stackPath, "utf8"), updated);
      if (phase === "admission" || change === "command" || change === "removed setup") {
        assert.equal(result.status, "failed");
        assert.match(result.diagnostic, /Workspace setup changed.*Retry/iu);
        assert.equal(result.recipeHash, initial.recipeHash);
        assert.equal(admissions.length, phase === "admission" ? 1 : 0);
        assert.deepEqual(finishes, phase === "admission" ? [{ id: workflowId, outcome: "failed", defer: true }] : [],
          "A source change during admission releases the unused workflow.");
        assert.equal(commands.length, 0);
        assert.equal(runner.isRunning(session.sessionId), false);
        if (change === "command") {
          const retried = await runner.start({
            runtime,
            session: await runtime.getSessionWithoutSource(session.sessionId),
            retry: true
          });
          assert.equal((await retried.completion).status, "succeeded");
          assert.equal(commands.length, 1);
          assert.deepEqual(commands[0].args, ["after.js"]);
          assert.deepEqual(admissions.at(-1).steps, [{ argv: ["node", "after.js"], workdir: "." }]);
        }
      } else {
        assert.equal(result.status, "succeeded", result.diagnostic);
        assert.equal(result.recipeHash, initial.recipeHash, "Optional estimates do not change the setup recipe.");
        assert.equal(admissions.length, 1);
        assert.equal(commands.length, 1);
        const current = await inspectVibe64WorkspaceSetup({ projectRoot: sourceRoot });
        assert.deepEqual(admissions[0].estimates, current.resourceEstimates);
        assert.notDeepEqual(admissions[0].estimates, initial.resourceEstimates);
        assert.deepEqual(admissions[0].steps, [{ argv: ["node", "before.js"], workdir: "." }]);
        assert.deepEqual(commands[0].args, ["before.js"]);
      }
    });
  });
}

test("source invalidation survives restart and reruns an unchanged preparation recipe", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    let installs = 0;
    const options = {
      project: { ...readyProject(), inspectWorkspaceSetup: () => readySetup() },
      async runCommand() { installs += 1; return { ok: true }; }
    };
    const runner = createWorkspaceSetupRunner(options);
    await (await runner.start({ runtime, session })).completion;
    const prepared = await runtime.getSessionWithoutSource(session.sessionId);
    assert.equal(await runner.isPrepared({ runtime, session: prepared }), true);
    assert.equal((await runner.start({ runtime, session: prepared })).completion, null);

    await runner.invalidate({ runtime, session: prepared, diagnostic: "Source updated; preparation is required." });
    const restored = await runtime.getSessionWithoutSource(session.sessionId);
    const restartedRunner = createWorkspaceSetupRunner(options);
    assert.equal(restored.workspaceSetup.status, "required");
    assert.equal(await restartedRunner.isPrepared({ runtime, session: restored }), false);
    assert.equal((await (await restartedRunner.start({ runtime, session: restored })).completion).status, "succeeded");
    assert.equal(installs, 2);

    const current = await runtime.getSessionWithoutSource(session.sessionId);
    await (await restartedRunner.start({ runtime, session: current, retry: true })).completion;
    assert.equal(installs, 3, "Explicit preparation retries must also repair a previously successful installation.");
  });
});

/** A Git repository at `root` with one commit, as a session source or a connected copy is. */
async function gitRepository(root) {
  await mkdir(root, { recursive: true });
  const git = (...args) => execFileAsync("git", ["-c", "user.name=Vibe64 Test", "-c", "user.email=vibe64@example.test", ...args],
    { cwd: root });
  await git("init", "--quiet", "--initial-branch=main");
  await writeFile(path.join(root, "README.md"), "initial\n");
  await git("add", ".");
  await git("commit", "--quiet", "-m", "initial");
  return git;
}

test("a successful preparation records the exact tree it prepared, and only that tree skips its steps after an Update", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session, sourceRoot } = await workspaceSession(targetRoot);
    const libraryRoot = path.join(path.dirname(sourceRoot), "connected", "library");
    const source = await gitRepository(sourceRoot);
    const library = await gitRepository(libraryRoot);
    let recipeHash = "sha256:recipe";
    let failing = false;
    let steps = 0;
    const runner = createWorkspaceSetupRunner({
      async connectedPreparation({ mode }) {
        return mode === "inspect" ? { inputsHash: "sha256:connected", sourceRoots: [libraryRoot] } : { inputsHash: "sha256:connected", lines: [] };
      },
      project: {
        ...readyProject(),
        inspectWorkspaceSetup: () => readySetup({ connectedDevelopment: { inputsHash: "sha256:connected" }, recipeHash }),
        async projectExecutionEnvironment() { return { environment: {}, resourceConfigurationFingerprint: "c".repeat(64) }; }
      },
      async runCommand() {
        steps += 1;
        return failing ? { exitCode: 1, ok: false, output: "npm failed" } : { exitCode: 0, ok: true, output: "" };
      }
    });
    const current = () => runtime.getSessionWithoutSource(session.sessionId);
    // As Update does before it changes the source, then the preparation that follows it.
    const afterUpdate = async ({ sourceChange = true } = {}) => {
      await runner.invalidate({ runtime, session: await current(), diagnostic: "Source updated.", sourceChange });
      const started = await runner.start({ runtime, session: await current() });
      return started.completion ? (await started.completion).status : `${started.state.status} without a run`;
    };
    const head = async (git) => (await git("rev-parse", "HEAD")).stdout.trim();

    assert.equal((await (await runner.start({ runtime, session })).completion).status, "succeeded");
    const recorded = (await current()).workspaceSetup.preparedTree;
    assert.equal(recorded.recipeHash, "sha256:recipe");
    assert.equal(recorded.commit, await head(source));
    assert.match(recorded.changes, /^sha256:[0-9a-f]{64}$/u);
    assert.deepEqual(recorded.connected.map(({ name, commit }) => ({ name, commit })), [{ name: "library", commit: await head(library) }]);

    assert.equal(await afterUpdate(), "succeeded without a run", "an unchanged tree skips preparation");
    assert.match((await current()).workspaceSetup.transcript, /This source is already prepared, so no step runs again\.$/u);
    assert.equal(steps, 1);

    await writeFile(path.join(sourceRoot, "README.md"), "changed\n");
    assert.equal(await afterUpdate(), "succeeded", "a changed source prepares");
    await library("commit", "--quiet", "--allow-empty", "-m", "peer");
    assert.equal(await afterUpdate(), "succeeded", "a changed connected repository prepares");
    recipeHash = "sha256:recipe-2";
    assert.equal(await afterUpdate(), "succeeded", "a changed recipe prepares");
    assert.equal(steps, 4);
    assert.equal(await afterUpdate({ sourceChange: false }), "succeeded", "a reason other than a source change prepares any tree");
    assert.equal(steps, 5);

    failing = true;
    await writeFile(path.join(sourceRoot, "README.md"), "half installed\n");
    assert.equal(await afterUpdate(), "failed");
    assert.equal(Object.hasOwn((await current()).workspaceSetup, "preparedTree"), false, "a failed preparation records no tree");
    failing = false;
    // Back on the last prepared tree: the failed run may have changed what that preparation installed.
    await writeFile(path.join(sourceRoot, "README.md"), "changed\n");
    assert.equal(await afterUpdate(), "succeeded");
    assert.equal(steps, 7);
  });
});

test("only a successful or required setup keeps a well-formed prepared tree", () => {
  const preparedTree = {
    changes: `sha256:${"b".repeat(64)}`,
    commit: "a".repeat(40),
    connected: [{ changes: `sha256:${"d".repeat(64)}`, commit: "c".repeat(40), name: "library" }],
    recipeHash: "sha256:recipe"
  };
  for (const status of ["succeeded", "required"]) {
    assert.deepEqual(workspaceSetupState({ preparedTree, status }).preparedTree, preparedTree);
  }
  for (const state of [{ status: "failed", preparedTree }, { status: "running", preparedTree },
    { status: "succeeded", preparedTree: { ...preparedTree, commit: "not-a-commit" } },
    { status: "succeeded", preparedTree: { ...preparedTree, connected: [{ ...preparedTree.connected[0], name: "../escape" }] } },
    { status: "succeeded", preparedTree: { ...preparedTree, recipeHash: "" } }]) {
    assert.equal(Object.hasOwn(workspaceSetupState(state), "preparedTree"), false, JSON.stringify(state));
  }
});

const STEP_SKIPPED = "Skipped: what it reads and runs is unchanged since it last succeeded.";

/**
 * A session whose source is a Git repository with dependency manifests, a migrations folder and docs, and
 * a runner over a recipe that installs from `package.json` and `package-lock.json`, migrates from
 * `database/migrations` and builds without naming what it reads. Changing `f.steps` changes the recipe, as
 * editing the Stack does; `f.failing` names a step that fails; `f.resourcePreparation` is what the host
 * reports about the session's resources.
 */
async function declaredInputsSession(targetRoot) {
  const { runtime, session, sourceRoot } = await workspaceSession(targetRoot);
  const git = await gitRepository(sourceRoot);
  const write = async (file, content) => {
    await mkdir(path.dirname(path.join(sourceRoot, file)), { recursive: true });
    await writeFile(path.join(sourceRoot, file), content);
  };
  await write("package.json", "{\"name\":\"app\"}\n");
  await write("package-lock.json", "{\"lockfileVersion\":3}\n");
  await write("database/migrations/001-create.sql", "create table notes (id integer);\n");
  await write("docs/guide.md", "# Guide\n");
  await git("add", ".");
  await git("commit", "--quiet", "-m", "application");
  const step = (label, argv, inputs) => ({ argv, ...(inputs ? { inputs } : {}), label, runtimeRequirements: ["nodejs"], workdir: "." });
  const f = {
    commit: async (message) => { await git("add", "."); await git("commit", "--quiet", "-m", message); },
    failing: "",
    ran: [],
    resourcePreparation: null,
    steps: [
      step("Install dependencies", ["npm", "install"], ["package.json", "package-lock.json"]),
      step("Migrate database", ["npm", "run", "migrate"], ["database/migrations"]),
      step("Build assets", ["npm", "run", "build"])
    ],
    write
  };
  const runner = createWorkspaceSetupRunner({
    project: {
      ...readyProject(),
      inspectWorkspaceSetup: () => readySetup({
        recipeHash: `sha256:${createHash("sha256").update(JSON.stringify(f.steps)).digest("hex")}`,
        steps: f.steps
      }),
      async projectExecutionEnvironment() {
        return {
          environment: {},
          resourceConfigurationFingerprint: "c".repeat(64),
          ...(f.resourcePreparation ? { resourcePreparation: f.resourcePreparation } : {})
        };
      }
    },
    async runCommand(request) {
      f.ran.push(request.execution.label);
      return request.execution.label === f.failing
        ? { exitCode: 1, ok: false, output: `${f.failing} failed` }
        : { exitCode: 0, ok: true, output: "" };
    }
  });
  f.sourceRoot = sourceRoot;
  f.current = async () => (await runtime.getSessionWithoutSource(session.sessionId)).workspaceSetup;
  f.invalidate = async ({ diagnostic = "Source updated.", sourceChange = true } = {}) => runner.invalidate({
    runtime,
    session: await runtime.getSessionWithoutSource(session.sessionId),
    diagnostic,
    sourceChange
  });
  /** One preparation, as after an Update (or an explicit retry): its status and the steps it ran. */
  f.prepare = async ({ retry = false, update = true } = {}) => {
    if (update) await f.invalidate();
    f.ran = [];
    const started = await runner.start({ retry, runtime, session: await runtime.getSessionWithoutSource(session.sessionId) });
    const state = started.completion ? await started.completion : started.state;
    const attempt = state.transcript.split(/^Workspace preparation (?:retry )?started[^\n]*$/mu).at(-1);
    return { attempt, ran: f.ran, status: state.status };
  };
  return f;
}

test("a docs-only Update after a full preparation runs no install step, and says it skipped it", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const f = await declaredInputsSession(targetRoot);
    const first = await f.prepare({ update: false });
    assert.equal(first.status, "succeeded");
    assert.deepEqual(first.ran, ["Install dependencies", "Migrate database", "Build assets"]);
    assert.equal((await f.current()).preparedSteps.length, 2, "each step that names its inputs is recorded");

    await f.write("docs/guide.md", "# Guide\n\nMore.\n");
    await f.write("README.md", "Read me.\n");
    await f.commit("docs");
    const docs = await f.prepare();
    assert.equal(docs.status, "succeeded");
    assert.deepEqual(docs.ran, ["Build assets"], "only the step that names nothing it reads runs");
    assert.match(docs.attempt, new RegExp(`^\\[Install dependencies\\] ${STEP_SKIPPED.replaceAll(".", "\\.")}$`, "mu"));
    assert.match(docs.attempt, new RegExp(`^\\[Migrate database\\] ${STEP_SKIPPED.replaceAll(".", "\\.")}$`, "mu"));
    assert.doesNotMatch(docs.attempt, /\[(?:Install dependencies|Migrate database)\] Running\./u);
    assert.match(docs.attempt, /\[Build assets\] Running\.[\s\S]*Workspace preparation succeeded\.$/u);
  });
});

test("a changed input reruns only its step, committed, uncommitted or untracked, and an undeclared step runs every time", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const f = await declaredInputsSession(targetRoot);
    await f.prepare({ update: false });

    await f.write("package-lock.json", "{\"lockfileVersion\":3,\"packages\":{}}\n");
    assert.deepEqual((await f.prepare()).ran, ["Install dependencies", "Build assets"], "an uncommitted lockfile change");
    // An unchanged tree runs no step at all; a docs change beside it reaches the per-step records.
    await f.write("docs/guide.md", "# Guide\n\nAgain.\n");
    assert.deepEqual((await f.prepare()).ran, ["Build assets"], "the same lockfile again");
    await f.commit("lock");
    assert.deepEqual((await f.prepare()).ran, ["Build assets"], "committing the prepared lockfile changes nothing it reads");

    await f.write("database/migrations/002-index.sql", "create index notes_id on notes (id);\n");
    assert.deepEqual((await f.prepare()).ran, ["Migrate database", "Build assets"], "an untracked migration");
    await f.commit("migration");
    await f.write("package.json", "{\"name\":\"app\",\"dependencies\":{\"left-pad\":\"1.3.0\"}}\n");
    await f.commit("dependency");
    assert.deepEqual((await f.prepare()).ran, ["Install dependencies", "Build assets"], "a committed manifest change");
  });
});

test("a changed command reruns its step even when what it reads is unchanged", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const f = await declaredInputsSession(targetRoot);
    await f.prepare({ update: false });
    f.steps[0] = { ...f.steps[0], argv: ["npm", "ci"] };
    assert.deepEqual((await f.prepare()).ran, ["Install dependencies", "Build assets"]);
    f.steps[1] = { ...f.steps[1], workdir: "database" };
    assert.deepEqual((await f.prepare()).ran, ["Migrate database", "Build assets"]);
    f.steps[1] = { ...f.steps[1], inputs: ["database/migrations", "database/seeds"] };
    assert.deepEqual((await f.prepare()).ran, ["Migrate database", "Build assets"], "naming other inputs is another step");
    await f.write("docs/guide.md", "# Guide\n\nAgain.\n");
    assert.deepEqual((await f.prepare()).ran, ["Build assets"], "its new record skips it next time");
  });
});

test("a failed step is never recorded: it runs again, while a step that succeeded before it stays skipped", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const f = await declaredInputsSession(targetRoot);
    await f.prepare({ update: false });
    const recorded = (await f.current()).preparedSteps;

    await f.write("database/migrations/002-broken.sql", "create broken;\n");
    f.failing = "Migrate database";
    const failed = await f.prepare();
    assert.equal(failed.status, "failed");
    assert.deepEqual(failed.ran, ["Migrate database"]);
    const kept = (await f.current()).preparedSteps;
    assert.deepEqual(kept, recorded.filter((_, index) => index === 0), "the failed step's record is gone, the install's stays");

    // Even back on the migrations it last succeeded with: the failed run may have half-applied them.
    await rm(path.join(f.sourceRoot, "database/migrations/002-broken.sql"));
    f.failing = "";
    assert.deepEqual((await f.prepare()).ran, ["Migrate database", "Build assets"]);
    assert.deepEqual((await f.current()).preparedSteps, recorded);
  });
});

test("a step that names a connected repository's files beside the source runs again only when they change", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session, sourceRoot } = await workspaceSession(targetRoot);
    const libraryRoot = path.join(path.dirname(sourceRoot), "connected", "library");
    await gitRepository(sourceRoot);
    const library = await gitRepository(libraryRoot);
    await writeFile(path.join(libraryRoot, "package-lock.json"), "{\"lockfileVersion\":3}\n");
    await library("add", ".");
    await library("commit", "--quiet", "-m", "lock");
    const entry = (inputs) => `- Prepare \`Install the library's dependencies\` from ${inputs} with \`nodejs\`: \`npm\` \`ci\``;
    for (const input of ["../connected/../package.json", "../elsewhere/package.json", "../connected/library", "../connected/Library/package.json"]) {
      assert.throws(() => parseVibe64WorkspaceSetupLines([entry(`\`${input}\``)]), { code: "VIBE64_WORKSPACE_SETUP_INVALID" }, input);
    }
    const steps = [
      ...parseVibe64WorkspaceSetupLines([entry("`package.json` `../connected/library/package-lock.json`")]),
      { argv: ["npm", "run", "build"], label: "Build assets", runtimeRequirements: ["nodejs"], workdir: "." }
    ];
    const ran = [];
    const runner = createWorkspaceSetupRunner({
      async connectedPreparation({ mode }) {
        return mode === "inspect" ? { inputsHash: "sha256:connected", sourceRoots: [libraryRoot] } : { inputsHash: "sha256:connected", lines: [] };
      },
      project: {
        ...readyProject(),
        inspectWorkspaceSetup: () => readySetup({ connectedDevelopment: { inputsHash: "sha256:connected" }, steps }),
        async projectExecutionEnvironment() { return { environment: {}, resourceConfigurationFingerprint: "c".repeat(64) }; }
      },
      async runCommand(request) {
        ran.push(request.execution.label);
        return { exitCode: 0, ok: true, output: "" };
      }
    });
    const current = () => runtime.getSessionWithoutSource(session.sessionId);
    const afterUpdate = async () => {
      await runner.invalidate({ runtime, session: await current(), diagnostic: "Source updated.", sourceChange: true });
      ran.length = 0;
      const started = await runner.start({ runtime, session: await current() });
      assert.equal((await started.completion).status, "succeeded");
      return [...ran];
    };

    assert.equal((await (await runner.start({ runtime, session })).completion).status, "succeeded");
    assert.deepEqual(ran, ["Install the library's dependencies", "Build assets"]);
    await writeFile(path.join(sourceRoot, "README.md"), "changed\n");
    assert.deepEqual(await afterUpdate(), ["Build assets"], "the session's own unnamed file");
    await writeFile(path.join(libraryRoot, "README.md"), "changed\n");
    assert.deepEqual(await afterUpdate(), ["Build assets"], "the connected repository's unnamed file");
    await writeFile(path.join(libraryRoot, "package-lock.json"), "{\"lockfileVersion\":3,\"packages\":{}}\n");
    assert.deepEqual(await afterUpdate(), ["Install the library's dependencies", "Build assets"], "its uncommitted lockfile");
    await library("commit", "--quiet", "-am", "lock");
    assert.deepEqual(await afterUpdate(), ["Build assets"], "the same lockfile committed");
  });
});

test("an explicit retry and new or changed resources run every step", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const f = await declaredInputsSession(targetRoot);
    const all = ["Install dependencies", "Migrate database", "Build assets"];
    f.resourcePreparation = { identity: "a".repeat(64), preserved: false };
    assert.deepEqual((await f.prepare({ update: false })).ran, all);
    f.resourcePreparation = { identity: "a".repeat(64), preserved: true };
    assert.deepEqual((await f.prepare()).ran, ["Build assets"], "the resources the steps last ran on");

    assert.deepEqual((await f.prepare({ retry: true, update: false })).ran, all, "Prepare workspace runs every step");
    f.resourcePreparation = { identity: "b".repeat(64), preserved: true };
    assert.deepEqual((await f.prepare()).ran, all, "other resources");
    f.resourcePreparation = { identity: "b".repeat(64), preserved: false };
    assert.deepEqual((await f.prepare()).ran, all, "a database created again");
    f.resourcePreparation = { identity: "b".repeat(64), preserved: true };
    assert.deepEqual((await f.prepare()).ran, ["Build assets"]);
  });
});

test("only well-formed step records are kept, and only an Update's invalidation keeps them", async () => {
  const digest = (character) => `sha256:${character.repeat(64)}`;
  const preparedSteps = [{ inputs: digest("b"), step: digest("a") }, { inputs: digest("d"), step: digest("c") }];
  for (const status of ["succeeded", "required", "running", "failed"]) {
    assert.deepEqual(workspaceSetupState({ preparedSteps, status }).preparedSteps, preparedSteps, status);
  }
  for (const state of [{ status: "unconfigured", preparedSteps },
    { status: "succeeded", preparedSteps: [{ ...preparedSteps[0], inputs: "sha256:short" }] },
    { status: "succeeded", preparedSteps: [preparedSteps[0], { ...preparedSteps[1], step: preparedSteps[0].step }] },
    { status: "succeeded", preparedSteps: Array.from({ length: 65 }, (_, index) => ({ inputs: digest("b"), step: `sha256:${index.toString(16).padStart(64, "0")}` })) },
    { status: "succeeded", preparedSteps: { [digest("a")]: digest("b") } }]) {
    assert.equal(Object.hasOwn(workspaceSetupState(state), "preparedSteps"), false, JSON.stringify(state).slice(0, 200));
  }

  await withTemporaryRoot(async (targetRoot) => {
    const f = await declaredInputsSession(targetRoot);
    await f.prepare({ update: false });
    const recorded = (await f.current()).preparedSteps;
    await f.write("docs/guide.md", "# Guide\n\nAgain.\n");
    assert.deepEqual((await f.prepare()).ran, ["Build assets"]);
    assert.deepEqual((await f.current()).preparedSteps, recorded);
    // Another reason (a missing Agent Skill) asks for every step to run again, as before.
    await f.invalidate({ diagnostic: "Reinstall the packages.", sourceChange: false });
    assert.equal(Object.hasOwn(await f.current(), "preparedSteps"), false);
    assert.deepEqual((await f.prepare({ update: false })).ran, ["Install dependencies", "Migrate database", "Build assets"]);
  });
});

// A preparation no person started (after a message, an Update or a Preview start) that stopped at the connected
// repositories wrote its reason over the whole output and forgot what earlier runs prepared, so the next one ran every
// install step again on an unchanged tree.
test("a preparation stopped at its connected repositories before any step ran keeps the output and what was prepared", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session, sourceRoot } = await workspaceSession(targetRoot);
    const git = await gitRepository(sourceRoot);
    await writeFile(path.join(sourceRoot, "package.json"), "{\"name\":\"app\"}\n");
    await git("add", ".");
    await git("commit", "--quiet", "-m", "application");
    const waiting = "Select Prepare workspace to copy this session's connected repositories with your GitHub account.";
    const refused = "Connected repository library: GitHub refused the clone.";
    let stop = null;
    const ran = [];
    const runner = createWorkspaceSetupRunner({
      async connectedPreparation({ mode }) {
        if (mode === "inspect") return { inputsHash: "sha256:connected", sourceRoots: [] };
        if (stop) throw stop;
        return { inputsHash: "sha256:connected", lines: [] };
      },
      project: {
        ...readyProject(),
        inspectWorkspaceSetup: () => readySetup({
          connectedDevelopment: { inputsHash: "sha256:connected" },
          steps: [
            { argv: ["npm", "install"], inputs: ["package.json"], label: "Install dependencies", runtimeRequirements: ["nodejs"], workdir: "." },
            { argv: ["npm", "run", "build"], label: "Build assets", runtimeRequirements: ["nodejs"], workdir: "." }
          ]
        }),
        async projectExecutionEnvironment() { return { environment: {}, resourceConfigurationFingerprint: "c".repeat(64) }; }
      },
      async runCommand(request) {
        ran.push(request.execution.label);
        return { exitCode: 0, ok: true, output: "" };
      }
    });
    const current = async () => (await runtime.getSessionWithoutSource(session.sessionId)).workspaceSetup;
    /** One start no person asked for: the state it leaves and the steps it ran. */
    const unrequested = async () => {
      ran.length = 0;
      const started = await runner.start({ runtime, session: await runtime.getSessionWithoutSource(session.sessionId) });
      const state = started.completion ? await started.completion : started.state;
      return { ran: [...ran], state };
    };
    const invalidate = async () => runner.invalidate({
      runtime,
      session: await runtime.getSessionWithoutSource(session.sessionId),
      diagnostic: "Source updated.",
      sourceChange: true
    });

    assert.deepEqual((await unrequested()).ran, ["Install dependencies", "Build assets"]);
    const prepared = await current();
    await invalidate();

    // It waits for a person: nothing failed and nothing ran.
    stop = Object.assign(new Error(waiting), { code: "vibe64_connected_copy_person_required" });
    const waited = (await unrequested()).state;
    assert.equal(waited.status, "required");
    assert.ok(waited.transcript.startsWith(prepared.transcript), "the earlier output stays");
    assert.ok(waited.transcript.endsWith("Source updated.\n" + waiting), "after the reason it was invalidated");
    assert.deepEqual(waited.preparedTree, prepared.preparedTree, "the prepared tree stays");
    assert.deepEqual(waited.preparedSteps, prepared.preparedSteps, "the step records stay");
    assert.equal((await unrequested()).state.transcript, waited.transcript, "the same wait again adds nothing");
    stop = null;
    const resumed = await unrequested();
    assert.equal(resumed.state.status, "succeeded");
    assert.deepEqual(resumed.ran, [], "the tree it prepared is unchanged, so no step runs");

    // It fails before any step ran, on the tree it prepared: every step record still holds, but a failed state never
    // carries the prepared tree, so once the copies work again only the steps naming their inputs are skipped.
    await invalidate();
    stop = Object.assign(new Error(refused), { code: "vibe64_connected_copy_failed" });
    const failedState = (await unrequested()).state;
    assert.equal(failedState.status, "failed");
    assert.equal(failedState.diagnostic, refused);
    assert.ok(failedState.transcript.startsWith(resumed.state.transcript), "the earlier output stays");
    assert.ok(failedState.transcript.endsWith(`Source updated.\n${refused}\n[Prepare connected repositories] Failed.`));
    assert.deepEqual(failedState.preparedSteps, prepared.preparedSteps, "the step records stay");
    assert.equal(Object.hasOwn(failedState, "preparedTree"), false, "a failed state keeps no prepared tree");
    assert.equal((await unrequested()).state.transcript, failedState.transcript, "the same failure again adds nothing");
    stop = null;
    assert.deepEqual((await unrequested()).ran, ["Build assets"], "on the unchanged tree, only the step that names nothing it reads runs");
  });
});

// The stop already recorded was compared with the raw reason, while the state keeps it sanitised and cut to 1600
// characters: a long reason, or Git's output naming a URL with its credentials, never matched, so every start no
// person asked for wrote the same stop into the output again.
test("the same connected-repository stop is recorded once whatever its length or the credentials in it", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session, sourceRoot } = await workspaceSession(targetRoot);
    await gitRepository(sourceRoot);
    let stop = null;
    const runner = createWorkspaceSetupRunner({
      async connectedPreparation({ mode }) {
        if (mode === "inspect") return { inputsHash: "sha256:connected", sourceRoots: [] };
        throw stop;
      },
      project: {
        ...readyProject(),
        inspectWorkspaceSetup: () => readySetup({ connectedDevelopment: { inputsHash: "sha256:connected" }, steps: [] }),
        async projectExecutionEnvironment() { return { environment: {}, resourceConfigurationFingerprint: "c".repeat(64) }; }
      },
      async runCommand() { return { exitCode: 0, ok: true, output: "" }; }
    });
    const unrequested = async () => {
      const started = await runner.start({ runtime, session: await runtime.getSessionWithoutSource(session.sessionId) });
      return started.completion ? await started.completion : started.state;
    };
    const long = `Connected repository library: GitHub refused the clone: ${"x".repeat(2000)}`;
    const credentials = "Connected repository library: fatal: could not read from https://kim:ghp_secret0123456789@github.com/example/library.git";
    for (const [code, reason] of [["vibe64_connected_copy_failed", long], ["vibe64_connected_copy_failed", credentials],
      ["vibe64_connected_copy_person_required", long], ["vibe64_connected_copy_person_required", credentials]]) {
      stop = Object.assign(new Error(reason), { code });
      const first = await unrequested();
      // Neither the diagnostic nor the output (Expand's, kept in the session's metadata) keeps the credential.
      const stored = workspaceSetupStateFromMetadata((await runtime.store.readSession(session.sessionId)).metadata);
      for (const [where, text] of [["diagnostic", first.diagnostic], ["output", first.transcript], ["stored output", stored.transcript],
        ["stored diagnostic", stored.diagnostic]]) {
        assert.equal(/ghp_secret0123456789|kim:/u.test(text), false, `${code}: the ${where} keeps no credential`);
      }
      const again = await unrequested();
      assert.deepEqual([again.transcript, again.updatedAt], [first.transcript, first.updatedAt], `${code}: ${reason.slice(0, 60)}`);
    }
  });
});

test("workspace preparation state bounds and normalizes durable transcripts", () => {
  const oldState = workspaceSetupStateFromMetadata({
    workspace_setup: JSON.stringify({
      currentLabel: "Install dependencies",
      recipeHash: "sha256:old-shape",
      status: "succeeded"
    })
  });
  assert.equal(oldState.transcript, "");

  const bounded = workspaceSetupState({
    status: "running",
    transcript: `\u001b[31m${"x".repeat(WORKSPACE_SETUP_TRANSCRIPT_MAX_LENGTH * 2)}tail\u001b[0m`
  });
  assert.equal(bounded.transcript.length, WORKSPACE_SETUP_TRANSCRIPT_MAX_LENGTH);
  assert.equal(bounded.transcript.startsWith(WORKSPACE_SETUP_TRANSCRIPT_TRUNCATED_MARKER), true);
  assert.equal(bounded.transcript.endsWith("tail"), true);
  assert.equal(bounded.transcript.includes("\u001b"), false);
});

test("resource refusal preserves its decision identity across reload and clears it after successful preparation", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    const id = "cc295f04-3870-4020-9352-900f872848eb";
    let rejected = true;
    let commands = 0;
    const runner = createWorkspaceSetupRunner({ project: { ...readyProject(), inspectWorkspaceSetup: () => readySetup() },
      async startWorkflow() {
        return rejected ? { ok: false, code: "vibe64_capacity_rejected", error: "Insufficient peak headroom.", admission: { id } }
          : { ok: true, workflow: null };
      },
      async runCommand() { commands += 1; return { ok: true, exitCode: 0, output: "Prepared." }; }
    });
    const state = await (await runner.start({ runtime, session })).completion;
    assert.equal(state.status, "failed");
    assert.equal(state.resourceAdmissionId, id);
    assert.equal(commands, 0);
    const stored = await runtime.store.readSession(session.sessionId);
    assert.equal(workspaceSetupStateFromMetadata(stored.metadata).resourceAdmissionId, id);
    const current = await runtime.getSessionWithoutSource(session.sessionId);
    assert.equal(current.workspaceSetup.resourceAdmissionId, id);
    rejected = false;
    const prepared = await (await runner.start({ runtime, session: current, retry: true })).completion;
    assert.equal(prepared.status, "succeeded");
    assert.equal(prepared.resourceAdmissionId, undefined);
    assert.equal(commands, 1);
    assert.equal((await runtime.getSessionWithoutSource(session.sessionId)).workspaceSetup.resourceAdmissionId, undefined);
    assert.equal(workspaceSetupState({ status: "failed", resourceAdmissionId: "../forged" }).resourceAdmissionId, undefined);
    assert.equal(workspaceSetupState({ status: "running", resourceAdmissionId: id }).resourceAdmissionId, undefined);
  });
});

test("workspace preparation transcript remains visible after a runtime restart", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot, "restart-session");
    const runner = createWorkspaceSetupRunner({
      project: { ...readyProject(), inspectWorkspaceSetup: () => readySetup() },
      async runCommand() {
        return {
          exitCode: 0,
          ok: true,
          output: `${"x".repeat(WORKSPACE_SETUP_TRANSCRIPT_MAX_LENGTH * 2)}Restorable workspace output.`
        };
      }
    });

    const started = await runner.start({ runtime, session });
    await started.completion;
    const restartedRuntime = new Vibe64SessionRuntime({
      promptEnvironment: process.env,
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot)
    });
    const restored = await restartedRuntime.getSessionWithoutSource(session.sessionId);
    assert.equal(restored.workspaceSetup.status, "succeeded");
    assert.equal(
      restored.workspaceSetup.transcript.length <= WORKSPACE_SETUP_TRANSCRIPT_MAX_LENGTH,
      true
    );
    assert.equal(
      restored.workspaceSetup.transcript.startsWith(WORKSPACE_SETUP_TRANSCRIPT_TRUNCATED_MARKER),
      true
    );
    assert.match(restored.workspaceSetup.transcript, /Restorable workspace output\./u);
    assert.match(restored.workspaceSetup.transcript, /Workspace preparation succeeded\./u);
  });
});

test("workspace preparation configuration never infers a package manager", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    let commandCount = 0;
    const runner = createWorkspaceSetupRunner({
      project: {
        ...readyProject(),
        inspectWorkspaceSetup: () => ({
          components: [],
          diagnostics: [],
          runtimeRequirements: [],
          source: null,
          stackHash: "sha256:empty",
          status: "unconfigured",
          steps: []
        })
      },
      async runCommand() {
        commandCount += 1;
      }
    });

    const result = await runner.start({ runtime, session });
    assert.equal(result.completion, null);
    assert.equal(result.state.status, "unconfigured");
    assert.equal(commandCount, 0);

    const repeated = await runner.start({
      runtime,
      session: await runtime.getSessionWithoutSource(session.sessionId)
    });
    assert.deepEqual(repeated.state, result.state);
    assert.equal(
      (await runtime.store.readSession(session.sessionId)).metadata.workspace_setup,
      undefined
    );
  });
});

test("workspace preparation starts when a later Stack declaration supplies a recipe", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    let configured = false;
    let commandCount = 0;
    const runner = createWorkspaceSetupRunner({
      project: {
        ...readyProject(),
        inspectWorkspaceSetup: () => configured
          ? readySetup()
          : {
              components: [],
              diagnostics: [],
              runtimeRequirements: [],
              source: null,
              stackHash: "sha256:empty",
              status: "unconfigured",
              steps: []
            }
      },
      async runCommand() {
        commandCount += 1;
        return {
          exitCode: 0,
          ok: true
        };
      }
    });

    const unconfigured = await runner.start({ runtime, session });
    assert.equal(unconfigured.state.status, "unconfigured");
    configured = true;

    const started = await runner.start({
      runtime,
      session: await runtime.getSessionWithoutSource(session.sessionId)
    });
    assert.equal(started.state.status, "running");
    assert.equal((await started.completion).status, "succeeded");
    assert.equal(commandCount, 1);
  });
});

test("workspace preparation reruns a successful recipe after its identity changes", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    let recipeHash = "sha256:retired-contract";
    let commandCount = 0;
    const runner = createWorkspaceSetupRunner({
      project: { ...readyProject(), inspectWorkspaceSetup: () => readySetup({ recipeHash }) },
      async runCommand() {
        commandCount += 1;
        return {
          exitCode: 0,
          ok: true
        };
      }
    });

    const initial = await runner.start({ runtime, session });
    assert.equal((await initial.completion).recipeHash, "sha256:retired-contract");

    recipeHash = "sha256:current-contract";
    const migrated = await runner.start({
      runtime,
      session: await runtime.getSessionWithoutSource(session.sessionId)
    });
    assert.equal(migrated.state.status, "running");
    assert.equal((await migrated.completion).recipeHash, "sha256:current-contract");
    assert.equal(commandCount, 2);
  });
});

test("unchanged setup provisions newly declared resources before reusing a successful recipe", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    let prepared = true;
    let preparations = 0;
    let commands = 0;
    const runner = createWorkspaceSetupRunner({
      project: {
        inspectWorkspaceSetup: () => readySetup(),
        async projectEnvironmentStatus() { return { status: prepared ? "ready" : "not-prepared" }; },
        async projectExecutionEnvironment() {
          preparations += 1;
          prepared = true;
          return { environment: { DB_NAME: "prepared_database" }, resourceConfigurationFingerprint: null };
        }
      },
      async runCommand(input) {
        commands += 1;
        assert.equal(prepared, true, "Resources are prepared before application setup runs.");
        assert.equal(input.project.runtimeConfigEnv.DB_NAME, "prepared_database");
        return { ok: true };
      }
    });
    assert.equal((await (await runner.start({ runtime, session })).completion).status, "succeeded");
    const stored = await runtime.getSessionWithoutSource(session.sessionId);
    assert.equal(await runner.isPrepared({ runtime, session: stored }), true);
    prepared = false;
    assert.equal(await runner.isPrepared({ runtime, session: stored }), false);
    const started = await runner.start({ runtime, session: stored });
    assert.ok(started.completion, "The same recipe must run when its resources are not ready.");
    assert.equal((await started.completion).status, "succeeded");
    assert.equal(preparations, 2);
    assert.equal(commands, 2);
    const current = await runtime.getSessionWithoutSource(session.sessionId);
    assert.equal((await runner.start({ runtime, session: current })).completion, null);
    assert.equal(preparations, 2, "Ready resources preserve setup reuse.");
  });
});

test("a failed preparation keeps the Stack runtimes it used, so its panel can check them", () => {
  assert.deepEqual(workspaceSetupState({ status: "failed", runtimes: ["ruby", "cpp", "ruby", "../x", " python "] }).runtimes,
    ["ruby", "cpp", "python"]);
  assert.equal(Object.hasOwn(workspaceSetupState({ status: "succeeded", runtimes: ["ruby"] }), "runtimes"), false);
  assert.equal(Object.hasOwn(workspaceSetupState({ status: "failed", runtimes: [] }), "runtimes"), false);
});

test("resource identity is retained only on valid successful setup state", () => {
  const resourceIdentity = "a".repeat(64);
  assert.equal(workspaceSetupState({ status: "succeeded", resourceIdentity }).resourceIdentity, resourceIdentity);
  for (const state of [{ status: "failed", resourceIdentity }, { status: "running", resourceIdentity },
    { status: "succeeded", resourceIdentity: [resourceIdentity] }, { status: "succeeded", resourceIdentity: "unknown" }]) {
    assert.equal(Object.hasOwn(workspaceSetupState(state), "resourceIdentity"), false);
  }
});

for (const scenario of ["preserved", "created", "changed identity", "unknown", "legacy", "removed evidence"]) {
  test(`resource recovery ${scenario} preserves only proven successful application setup`, async () => {
    await withTemporaryRoot(async targetRoot => {
      const { runtime, session } = await workspaceSession(targetRoot);
      let prepared = true;
      let identity = "a".repeat(64);
      let evidence = { identity, preserved: false };
      let preparations = 0;
      let commands = 0;
      let includesEvidence = true;
      const runner = createWorkspaceSetupRunner({
        project: {
          inspectWorkspaceSetup: () => readySetup(),
          async projectEnvironmentStatus() {
            return { status: prepared ? "ready" : "not-prepared",
              ...(includesEvidence ? { resourcePreparation: { identity, preserved: prepared } } : {}) };
          },
          async projectExecutionEnvironment() {
            preparations += 1;
            prepared = true;
            return { environment: {}, resourcePreparation: evidence };
          }
        },
        async runCommand() { commands += 1; return { ok: true }; }
      });
      const initial = await (await runner.start({ runtime, session })).completion;
      assert.equal(initial.resourceIdentity, identity);
      let stored = await runtime.getSessionWithoutSource(session.sessionId);
      if (scenario === "legacy") {
        const { resourceIdentity: _identity, ...legacy } = stored.workspaceSetup;
        await runtime.store.writeMetadataValue(session.sessionId, "workspace_setup", JSON.stringify(legacy));
        stored = await runtime.getSessionWithoutSource(session.sessionId);
      }
      prepared = false;
      if (scenario === "changed identity") identity = "b".repeat(64);
      evidence = ["unknown", "removed evidence"].includes(scenario) ? null : { identity, preserved: scenario !== "created" };
      if (scenario === "removed evidence") { includesEvidence = false; prepared = true; }
      assert.equal(await runner.isPrepared({ runtime, session: stored }), false);
      const result = await runner.start({ runtime, session: stored });
      const final = result.completion ? await result.completion : result.state;
      assert.equal(final.status, "succeeded");
      assert.equal(commands, scenario === "preserved" ? 1 : 2);
      assert.equal(preparations, 2, "Resource recovery must not provision twice before executing the full recipe.");
      assert.equal(final.resourceIdentity, evidence?.identity);
      if (scenario === "preserved") {
        assert.equal(result.completion, null);
        assert.equal(final.finishedAt, initial.finishedAt, "Recovery retains the actual application setup receipt.");
        assert.equal(await runner.isPrepared({ runtime, session: stored }), true);
        const retry = await runner.start({ runtime, session: stored, retry: true });
        assert.equal((await retry.completion).status, "succeeded");
        assert.equal(commands, 2, "Explicit preparation still reruns the complete recipe.");
      }
    });
  });
}

for (const failure of ["provisioning failed", "still unprepared", "recipe changed"]) {
  test(`resource recovery refuses cached success when ${failure}`, async () => {
    await withTemporaryRoot(async targetRoot => {
      const { runtime, session } = await workspaceSession(targetRoot);
      const resourcePreparation = { identity: "a".repeat(64), preserved: true };
      let prepared = true;
      let recovering = false;
      let recipeHash = "sha256:recipe";
      let commands = 0;
      const runner = createWorkspaceSetupRunner({
        project: {
          inspectWorkspaceSetup: () => readySetup({ recipeHash }),
          async projectEnvironmentStatus() { return { status: prepared ? "ready" : "not-prepared", resourcePreparation }; },
          async projectExecutionEnvironment() {
            if (recovering && failure === "provisioning failed") throw new Error("Database unavailable.");
            prepared = !recovering || failure !== "still unprepared";
            if (recovering && failure === "recipe changed") recipeHash = "sha256:changed";
            return { environment: {}, resourcePreparation };
          }
        },
        async runCommand() { commands += 1; return { ok: true }; }
      });
      await (await runner.start({ runtime, session })).completion;
      prepared = false;
      recovering = true;
      const result = await runner.start({ runtime,
        session: await runtime.getSessionWithoutSource(session.sessionId) });
      assert.equal(result.completion, null);
      assert.equal(result.state.status, "failed");
      assert.equal(result.state.resourceIdentity, undefined);
      assert.equal(commands, 1);
      assert.match(result.state.diagnostic, failure === "provisioning failed" ? /Database unavailable/u
        : failure === "still unprepared" ? /environment is not ready/u : /setup changed/u);
    });
  });
}

test("workspace preparation treats a missing Genesis Stack as unconfigured", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    const runner = createWorkspaceSetupRunner({
      project: {
        ...readyProject(),
        inspectWorkspaceSetup: async () => {
          const error = new Error("Run genesis init first.");
          error.code = "STACK_REQUIRED";
          throw error;
        }
      }
    });

    const result = await runner.start({ runtime, session });
    assert.equal(result.completion, null);
    assert.equal(result.state.status, "unconfigured");
    assert.equal(result.state.diagnostic, "");
  });
});

test("workspace preparation reports project contract decisions with Genesis's message and never picks one", async () => {
  for (const [code, status] of [["STACK_SECTION_AMBIGUOUS", "ambiguous"], ["STACK_PROJECT_CONTRACTS_INCOMPLETE", "failed"]]) {
    await withTemporaryRoot(async (targetRoot) => {
      const { runtime, session } = await workspaceSession(targetRoot);
      const message = `${code}: author one complete project \`## Connected development\` section in genesis/stack.md.`;
      const commands = [];
      const runner = createWorkspaceSetupRunner({
        inspectProjectFormat: async () => ({ action: "none", status: "current" }),
        project: { ...readyProject(), inspectWorkspaceSetup: async () => { throw Object.assign(new Error(message), { code }); } },
        async runCommand(request) { commands.push(request); return { ok: true, exitCode: 0, output: "" }; }
      });
      for (const retry of [false, true]) {
        const result = await runner.start({ runtime, retry,
          session: await runtime.getSessionWithoutSource(session.sessionId) });
        assert.equal(result.completion, null);
        assert.equal(result.state.status, status, `${code} keeps its project-decision status`);
        assert.equal(result.state.diagnostic, message);
        assert.equal(result.state.recipeHash, "");
      }
      assert.deepEqual(commands, [], "no migration or setup command runs for a project decision");
    });
  }
});

test("workspace preparation retry migrates a recognized legacy Genesis project before setup", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session, sourceRoot } = await workspaceSession(targetRoot);
    const calls = [];
    let inspectionCount = 0;
    let formatInspectionCount = 0;
    const legacyError = () => {
      const error = new Error("Genesis project files are unversioned. Run genesis migrate.");
      error.code = "PROJECT_FORMAT_UNVERSIONED";
      return error;
    };
    const runner = createWorkspaceSetupRunner({
      inspectProjectFormat() {
        formatInspectionCount += 1;
        return {
          action: "migrate",
          projectVersion: null,
          status: "unversioned",
          supportedVersion: 2
        };
      },
      project: {
        ...readyProject(),
        inspectWorkspaceSetup() {
          inspectionCount += 1;
          if (inspectionCount < 3) {
            throw legacyError();
          }
          return readySetup();
        }
      },
      async runCommand(request) {
        calls.push(request);
        if (request.command !== "genesis") return { exitCode: 0, ok: true, output: "Dependencies are current." };
        const answer = JSON.stringify({
          status: "updated",
          summary: "Migrated Genesis project format from unversioned to 2.",
          fromVersion: null,
          toVersion: 2,
          changedFiles: [],
          diagnostics: []
        });
        return { exitCode: 0, ok: true, output: answer, stdout: answer };
      }
    });

    const failed = await runner.start({ runtime, session });
    assert.equal(failed.completion, null);
    assert.equal(failed.state.status, "failed");
    assert.equal(formatInspectionCount, 0);
    assert.equal(calls.length, 0);

    const retried = await runner.start({
      retry: true,
      runtime,
      session: await runtime.getSessionWithoutSource(session.sessionId)
    });
    assert.equal(retried.state.status, "running");
    const succeeded = await retried.completion;
    assert.equal(succeeded.status, "succeeded");
    assert.equal(formatInspectionCount, 1);
    assert.equal(inspectionCount, 5, "The migrated recipe is rechecked after environment preparation and admission.");
    assert.deepEqual(calls.map(({ args, command, cwd }) => ({ args, command, cwd })), [{
      args: ["migrate", "--json"],
      command: "genesis",
      cwd: sourceRoot
    }, {
      args: ["install"],
      command: "npm",
      cwd: sourceRoot
    }]);
    assert.equal(calls[0].actor, "app");
    assert.deepEqual(calls[0].allowedRoots, [sourceRoot]);
    assert.equal(calls[0].envPolicy, "project");
    assert.deepEqual(calls[0].gitSafeDirectories, [sourceRoot]);
    assert.equal(calls[0].purpose, "source");
    assert.deepEqual(calls[0].runtimes, ["node26", "git"]);
    assert.equal(calls[0].shimDirs.some((directory) => (
      directory.endsWith(path.join("packages", "vibe64-genesis", "bin"))
    )), true);
    assert.equal(calls[0].timeout, WORKSPACE_SETUP_COMMAND_TIMEOUT_MS);
    assert.match(succeeded.transcript, /Workspace preparation retry started\./u);
    assert.match(succeeded.transcript, /\[Migrate Genesis project\] Running\./u);
    assert.match(succeeded.transcript, /Migrated Genesis project format from unversioned to 2\./u);
    assert.match(succeeded.transcript, /\[Migrate Genesis project\] Succeeded\./u);
    assert.match(succeeded.transcript, /\[Install JavaScript dependencies\] Succeeded\./u);
  });
});

// Genesis 1.12.0 refuses a pass record in the shape earlier Genesis wrote until `genesis migrate` converts it once: the
// session's preparation runs it in the session's source on any start, and commits what it changed as a commit of its
// own, so the session never reads "unsaved" with a change nobody made; the session's next Save carries it.
const OLD_PASS_RECORD = { "genesis/passes.json": "{\n  \"review\": \"2026-12-01T09:00:00Z\"\n}\n",
  "genesis/passes-added.json": "{\n  \"deslop\": \"2026-12-02T09:00:00Z\"\n}\n" };
const CONVERTED_PASS_RECORD = "{\n  \"deslop\": {\n    \"commit\": \"" + "b".repeat(40) + "\",\n    \"lastRun\": \"2026-12-02T09:00:00Z\"\n  }\n}\n";
const GENESIS_IGNORES = "# Genesis\n/.genesis/\n";

/**
 * A session whose committed pass record Genesis refuses until `genesis migrate` converts it, and a runner whose
 * `genesis migrate --json` does what Genesis's does to it: rewrites genesis/passes.json, removes
 * genesis/passes-added.json, adds its ignores to .gitignore, writes its ignored index, and reports each of those, and a
 * file it left as it was, as changed. `before(sourceRoot, git)` makes the session's own changes before it runs.
 */
async function passRecordConversion(targetRoot, before = async () => {}) {
  const { runtime, session, sourceRoot } = await workspaceSession(targetRoot);
  const git = await gitRepository(sourceRoot);
  await mkdir(path.join(sourceRoot, "genesis"), { recursive: true });
  await writeFile(path.join(sourceRoot, ".gitignore"), "node_modules/\n");
  await writeFile(path.join(sourceRoot, "genesis", "blueprint.md"), "# Blueprint\n");
  for (const [file, text] of Object.entries(OLD_PASS_RECORD)) await writeFile(path.join(sourceRoot, file), text);
  await git("add", ".");
  await git("commit", "--quiet", "-m", "Pass record before Genesis 1.12");
  await before(sourceRoot, git);
  const calls = [];
  const probes = [];
  let converted = false;
  const runner = createWorkspaceSetupRunner({
    async listPasses(options) {
      probes.push(options.projectRoot);
      if (!converted) {
        throw Object.assign(new Error("The pass record is in the shape Genesis wrote before 1.12.0; run `genesis migrate` once."),
          { code: "PASS_RECORD_CONVERSION_REQUIRED" });
      }
      return { unavailable: null, passes: [], master: null };
    },
    project: { ...readyProject(), inspectWorkspaceSetup: () => readySetup() },
    async runCommand(request) {
      calls.push(request);
      if (request.command !== "genesis") return { exitCode: 0, ok: true, output: "Dependencies are current." };
      converted = true;
      await writeFile(path.join(sourceRoot, "genesis", "passes.json"), CONVERTED_PASS_RECORD);
      await rm(path.join(sourceRoot, "genesis", "passes-added.json"));
      await appendFile(path.join(sourceRoot, ".gitignore"), GENESIS_IGNORES);
      await mkdir(path.join(sourceRoot, ".genesis"), { recursive: true });
      await writeFile(path.join(sourceRoot, ".genesis", "index.json"), "{}\n");
      const answer = JSON.stringify({
        status: "updated",
        summary: "Genesis project format 3 is current.",
        changedFiles: [".genesis/index.json", ".gitignore", "genesis/blueprint.md", "genesis/passes-added.json", "genesis/passes.json"],
        diagnostics: []
      });
      return { exitCode: 0, ok: true, output: answer, stdout: answer };
    }
  });
  const head = (await git("rev-parse", "HEAD")).stdout.trim();
  const succeeded = await (await runner.start({ runtime, session })).completion;
  assert.equal(succeeded.status, "succeeded", succeeded.diagnostic);
  assert.deepEqual(probes, [sourceRoot]);
  assert.deepEqual(calls.map(({ args, command, cwd }) => ({ args, command, cwd })), [
    { args: ["migrate", "--json"], command: "genesis", cwd: sourceRoot },
    { args: ["install"], command: "npm", cwd: sourceRoot }
  ], "genesis migrate, then the setup's own steps");
  assert.match(succeeded.transcript, /converts the project's pass record once, in this session's source, and Vibe64 commits the conversion/u);
  assert.match(succeeded.transcript, /Genesis project format 3 is current\.\nChanged files:\n {2}- \.genesis\/index\.json\n/u);
  assert.match(succeeded.transcript, /\[Migrate Genesis project\] Succeeded\./u);
  const output = async (...args) => (await git(...args)).stdout;
  return { head, output, sourceRoot, transcript: succeeded.transcript };
}

test("workspace preparation converts a pass record Genesis refuses, once, and commits only what it changed, as its own commit", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { head, output, sourceRoot, transcript } = await passRecordConversion(targetRoot);

    assert.equal(await output("status", "--porcelain", "--untracked-files=all"), "", "the session's tree is clean");
    assert.equal((await output("rev-parse", "HEAD^")).trim(), head, "one new commit, on the session's branch");
    assert.equal((await output("rev-parse", "--abbrev-ref", "HEAD")).trim(), "main");
    assert.equal((await output("log", "-1", "--format=%s")).trim(), "Genesis 1.12 pass record");
    assert.match(await output("log", "-1", "--format=%b"),
      /^`genesis migrate` converted the pass record to the form Genesis 1.12 reads \(genesis\/passes-added\.json merged into genesis\/passes\.json\) and added Genesis's ignores\./u);
    // Only what the migration reported and Git shows changed: not its ignored index, not the file it left as it was.
    assert.equal(await output("show", "--name-status", "--no-renames", "--format=", "HEAD"),
      "M\t.gitignore\nD\tgenesis/passes-added.json\nM\tgenesis/passes.json\n");
    assert.equal(await output("show", "HEAD:genesis/passes.json"), CONVERTED_PASS_RECORD);
    // Nobody has spoken in this session: its commit names Vibe64 itself, as every commit in a session's source does then.
    assert.equal((await output("log", "-1", "--format=%an|%cn")).trim(), "Vibe64|Vibe64");
    const commit = (await output("rev-parse", "--short=12", "HEAD")).trim();
    assert.match(transcript, new RegExp(`Committed "Genesis 1\\.12 pass record" \\(${commit}\\): `
      + "\\.gitignore, genesis/passes-added\\.json, genesis/passes\\.json\\.", "u"));
    assert.equal(await readFile(path.join(sourceRoot, ".genesis", "index.json"), "utf8"), "{}\n");
  });
});

test("a pass record conversion never commits the session's own uncommitted edits, and commits nothing that held them", async () => {
  // Edits of the session's own elsewhere stay as they were, uncommitted, staged or not; the conversion is committed.
  await withTemporaryRoot(async (targetRoot) => {
    const { head, output, sourceRoot } = await passRecordConversion(targetRoot, async (root, git) => {
      await writeFile(path.join(root, "README.md"), "the person's edit\n");
      await writeFile(path.join(root, "notes.md"), "staged by the person\n");
      await git("add", "notes.md");
      await writeFile(path.join(root, "draft.md"), "untracked\n");
    });
    assert.equal((await output("rev-parse", "HEAD^")).trim(), head);
    assert.equal((await output("log", "-1", "--format=%s")).trim(), "Genesis 1.12 pass record");
    assert.equal(await output("show", "--name-status", "--no-renames", "--format=", "HEAD"),
      "M\t.gitignore\nD\tgenesis/passes-added.json\nM\tgenesis/passes.json\n");
    assert.equal(await output("status", "--porcelain", "--untracked-files=all"), " M README.md\nA  notes.md\n?? draft.md\n");
    assert.equal(await readFile(path.join(sourceRoot, "README.md"), "utf8"), "the person's edit\n");
    assert.equal(await output("show", ":notes.md"), "staged by the person\n");
    assert.equal(await readFile(path.join(sourceRoot, "draft.md"), "utf8"), "untracked\n");
  });

  // An edit of the session's own in a file the conversion changes: nothing is committed, and the transcript says why.
  await withTemporaryRoot(async (targetRoot) => {
    const { head, output, sourceRoot, transcript } = await passRecordConversion(targetRoot, async (root) => {
      await appendFile(path.join(root, ".gitignore"), "dist/\n");
    });
    assert.equal((await output("rev-parse", "HEAD")).trim(), head, "no commit");
    assert.equal(await output("status", "--porcelain", "--untracked-files=all"),
      " M .gitignore\n D genesis/passes-added.json\n M genesis/passes.json\n");
    assert.equal(await readFile(path.join(sourceRoot, ".gitignore"), "utf8"), `node_modules/\ndist/\n${GENESIS_IGNORES}`);
    assert.match(transcript, /Left the migration uncommitted: \.gitignore already held this session's own uncommitted changes, and Vibe64 commits only its own\./u);
  });
});

/**
 * A session whose committed Genesis project is format 2, with its pass record before Genesis 1.12 when `passRecord`,
 * whose setup Genesis refuses to inspect until it is migrated, and a runner whose `genesis migrate --json` does what
 * Genesis's does to it: writes format 3 to genesis/version, converts the pass record it finds, adds its ignores to
 * .gitignore, writes its ignored index, and reports each of those, and a file it left as it was, as changed. Prepare
 * workspace (`retry`) runs it. `before(sourceRoot, git)` makes the session's own changes before it runs.
 */
async function retriedFormatMigration(targetRoot, { passRecord = false, before = async () => {} } = {}) {
  const { runtime, session, sourceRoot } = await workspaceSession(targetRoot);
  const git = await gitRepository(sourceRoot);
  await mkdir(path.join(sourceRoot, "genesis"), { recursive: true });
  await writeFile(path.join(sourceRoot, ".gitignore"), "node_modules/\n");
  await writeFile(path.join(sourceRoot, "genesis", "stack.md"), "# Stack\n");
  await writeFile(path.join(sourceRoot, "genesis", "version"), "2\n");
  if (passRecord) for (const [file, text] of Object.entries(OLD_PASS_RECORD)) await writeFile(path.join(sourceRoot, file), text);
  await git("add", ".");
  await git("commit", "--quiet", "-m", "Genesis project format 2");
  await before(sourceRoot, git);
  const calls = [];
  let migrated = false;
  const runner = createWorkspaceSetupRunner({
    inspectProjectFormat: () => ({ action: "migrate", projectVersion: 2, status: "outdated", supportedVersion: 3 }),
    project: {
      ...readyProject(),
      inspectWorkspaceSetup() {
        if (!migrated) throw Object.assign(new Error("Project format 2 is older than this CLI's format 3. Run `genesis migrate`."), { code: "PROJECT_FORMAT_OUTDATED" });
        return readySetup();
      }
    },
    async runCommand(request) {
      calls.push(request);
      if (request.command !== "genesis") return { exitCode: 0, ok: true, output: "Dependencies are current." };
      migrated = true;
      await writeFile(path.join(sourceRoot, "genesis", "version"), "3\n");
      const converted = passRecord ? ["genesis/passes-added.json", "genesis/passes.json"] : [];
      if (passRecord) {
        await writeFile(path.join(sourceRoot, "genesis", "passes.json"), CONVERTED_PASS_RECORD);
        await rm(path.join(sourceRoot, "genesis", "passes-added.json"));
      }
      await appendFile(path.join(sourceRoot, ".gitignore"), GENESIS_IGNORES);
      await mkdir(path.join(sourceRoot, ".genesis"), { recursive: true });
      await writeFile(path.join(sourceRoot, ".genesis", "index.json"), "{}\n");
      const answer = JSON.stringify({
        status: "updated",
        summary: "Migrated Genesis project format from 2 to 3.",
        fromVersion: 2,
        toVersion: 3,
        changedFiles: [".genesis/index.json", ".gitignore", ...converted, "genesis/stack.md", "genesis/version"],
        diagnostics: []
      });
      return { exitCode: 0, ok: true, output: answer, stdout: answer };
    }
  });
  const head = (await git("rev-parse", "HEAD")).stdout.trim();
  const succeeded = await (await runner.start({ retry: true, runtime, session })).completion;
  assert.equal(succeeded.status, "succeeded", succeeded.diagnostic);
  assert.deepEqual(calls.map(({ args, command, cwd }) => ({ args, command, cwd })), [
    { args: ["migrate", "--json"], command: "genesis", cwd: sourceRoot },
    { args: ["install"], command: "npm", cwd: sourceRoot }
  ], "genesis migrate, then the setup's own steps");
  assert.match(succeeded.transcript, /Workspace preparation retry started\.\n\[Migrate Genesis project\] Running\./u);
  assert.match(succeeded.transcript, /Migrated Genesis project format from 2 to 3\.\nChanged files:\n {2}- \.genesis\/index\.json\n/u);
  assert.match(succeeded.transcript, /\[Migrate Genesis project\] Succeeded\./u);
  const output = async (...args) => (await git(...args)).stdout;
  return { head, output, sourceRoot, transcript: succeeded.transcript };
}

test("Prepare workspace's format migration commits only what Genesis changed, as one commit naming what it did", async () => {
  for (const { passRecord, subject, body, files } of [{
    passRecord: false,
    subject: "Genesis project format 2 → 3",
    body: "`genesis migrate` migrated the project's Genesis format from 2 to 3 and added Genesis's ignores. ",
    files: "M\t.gitignore\nM\tgenesis/version\n"
  }, {
    passRecord: true,
    subject: "Genesis project format 2 → 3 and 1.12 pass record",
    body: "`genesis migrate` migrated the project's Genesis format from 2 to 3, converted the pass record to the form "
      + "Genesis 1.12 reads (genesis/passes-added.json merged into genesis/passes.json) and added Genesis's ignores. ",
    files: "M\t.gitignore\nD\tgenesis/passes-added.json\nM\tgenesis/passes.json\nM\tgenesis/version\n"
  }]) {
    await withTemporaryRoot(async (targetRoot) => {
      const { head, output, sourceRoot, transcript } = await retriedFormatMigration(targetRoot, { passRecord });
      assert.equal(await output("status", "--porcelain", "--untracked-files=all"), "", "the session's tree is clean");
      assert.equal((await output("rev-parse", "HEAD^")).trim(), head, "one new commit, on the session's branch");
      assert.equal((await output("rev-parse", "--abbrev-ref", "HEAD")).trim(), "main");
      assert.equal((await output("log", "-1", "--format=%s")).trim(), subject);
      assert.ok((await output("log", "-1", "--format=%b")).startsWith(body), await output("log", "-1", "--format=%b"));
      // Only what the migration reported and Git shows changed: not its ignored index, not the file it left as it was.
      assert.equal(await output("show", "--name-status", "--no-renames", "--format=", "HEAD"), files);
      assert.equal(await output("show", "HEAD:genesis/version"), "3\n");
      assert.equal((await output("log", "-1", "--format=%an|%cn")).trim(), "Vibe64|Vibe64");
      const commit = (await output("rev-parse", "--short=12", "HEAD")).trim();
      const committed = files.trim().split("\n").map((line) => line.split("\t")[1]).join(", ");
      assert.ok(transcript.includes(`Committed "${subject}" (${commit}): ${committed}.`), transcript);
      assert.equal(await readFile(path.join(sourceRoot, ".genesis", "index.json"), "utf8"), "{}\n");
    });
  }
});

test("Prepare workspace's format migration never commits the session's own edits, and commits nothing that held them", async () => {
  // Edits of the session's own elsewhere stay as they were, uncommitted, staged or not; the migration is committed.
  await withTemporaryRoot(async (targetRoot) => {
    const { head, output, sourceRoot } = await retriedFormatMigration(targetRoot, {
      async before(root, git) {
        await writeFile(path.join(root, "README.md"), "the person's edit\n");
        await writeFile(path.join(root, "notes.md"), "staged by the person\n");
        await git("add", "notes.md");
        await writeFile(path.join(root, "draft.md"), "untracked\n");
      }
    });
    assert.equal((await output("rev-parse", "HEAD^")).trim(), head);
    assert.equal((await output("log", "-1", "--format=%s")).trim(), "Genesis project format 2 → 3");
    assert.equal(await output("show", "--name-status", "--no-renames", "--format=", "HEAD"), "M\t.gitignore\nM\tgenesis/version\n");
    assert.equal(await output("status", "--porcelain", "--untracked-files=all"), " M README.md\nA  notes.md\n?? draft.md\n");
    assert.equal(await readFile(path.join(sourceRoot, "README.md"), "utf8"), "the person's edit\n");
    assert.equal(await output("show", ":notes.md"), "staged by the person\n");
    assert.equal(await readFile(path.join(sourceRoot, "draft.md"), "utf8"), "untracked\n");
  });

  // An edit of the session's own in a file the migration changes: nothing is committed, and the transcript says why.
  await withTemporaryRoot(async (targetRoot) => {
    const { head, output, sourceRoot, transcript } = await retriedFormatMigration(targetRoot, {
      async before(root) { await appendFile(path.join(root, ".gitignore"), "dist/\n"); }
    });
    assert.equal((await output("rev-parse", "HEAD")).trim(), head, "no commit");
    assert.equal(await output("status", "--porcelain", "--untracked-files=all"), " M .gitignore\n M genesis/version\n");
    assert.equal(await readFile(path.join(sourceRoot, ".gitignore"), "utf8"), `node_modules/\ndist/\n${GENESIS_IGNORES}`);
    assert.match(transcript, /Left the migration uncommitted: \.gitignore already held this session's own uncommitted changes, and Vibe64 commits only its own\./u);
  });
});

test("workspace preparation leaves a pass record Genesis reads, or refuses otherwise, to the Passes page", async () => {
  for (const answer of [async () => ({ unavailable: null, passes: [], master: null }),
    async () => { throw Object.assign(new Error("genesis/passes.json is not JSON."), { code: "PASS_RECORD_INVALID" }); }]) {
    await withTemporaryRoot(async (targetRoot) => {
      const { runtime, session } = await workspaceSession(targetRoot);
      const calls = [];
      const runner = createWorkspaceSetupRunner({
        listPasses: answer,
        project: { ...readyProject(), inspectWorkspaceSetup: () => readySetup() },
        async runCommand(request) { calls.push(request); return { exitCode: 0, ok: true, output: "" }; }
      });
      const succeeded = await (await runner.start({ runtime, session })).completion;
      assert.equal(succeeded.status, "succeeded");
      assert.deepEqual(calls.map(({ command }) => command), ["npm"], "no migration runs");
    });
  }
});

test("workspace preparation never migrates a current project after an inspection failure", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    let commandCount = 0;
    const runner = createWorkspaceSetupRunner({
      inspectProjectFormat() {
        return {
          action: null,
          projectVersion: 2,
          status: "current",
          supportedVersion: 2
        };
      },
      project: {
        ...readyProject(),
        inspectWorkspaceSetup() {
          throw new Error("The current Stack contract is incomplete.");
        }
      },
      async runCommand() {
        commandCount += 1;
        return { exitCode: 0, ok: true };
      }
    });

    const result = await runner.start({ retry: true, runtime, session });
    assert.equal(result.completion, null);
    assert.equal(result.state.status, "failed");
    assert.match(result.state.diagnostic, /current Stack contract is incomplete/u);
    assert.equal(commandCount, 0);
  });
});

test("workspace preparation keeps a failed Genesis migration recoverable", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    let inspectionCount = 0;
    const runner = createWorkspaceSetupRunner({
      inspectProjectFormat() {
        return {
          action: "migrate",
          status: "outdated"
        };
      },
      project: {
        ...readyProject(),
        inspectWorkspaceSetup() {
          inspectionCount += 1;
          throw new Error("Run genesis migrate.");
        }
      },
      async runCommand() {
        return {
          exitCode: 1,
          ok: false,
          stderr: "The legacy Stack cannot be migrated automatically."
        };
      }
    });

    const result = await runner.start({ retry: true, runtime, session });

    assert.equal(result.completion, null);
    assert.equal(result.state.status, "failed");
    assert.equal(inspectionCount, 1);
    assert.match(result.state.diagnostic, /cannot be migrated automatically/u);
    assert.match(result.state.transcript, /\[Migrate Genesis project\] Running\./u);
    assert.match(result.state.transcript, /\[Migrate Genesis project\] Failed\./u);
  });
});

test("ambiguous setup remains an actionable session state without executing either recipe", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    let commandCount = 0;
    const runner = createWorkspaceSetupRunner({
      project: {
        ...readyProject(),
        inspectWorkspaceSetup: () => ({
          diagnostics: [{
            code: "STACK_SECTION_AMBIGUOUS",
            message: "JSKIT and Laravel both declare workspace setup. Add one project override."
          }],
          status: "blocked",
          steps: []
        })
      },
      async runCommand() {
        commandCount += 1;
      }
    });

    const result = await runner.start({ runtime, session });
    assert.equal(result.state.status, "ambiguous");
    assert.match(result.state.diagnostic, /both declare workspace setup/u);
    assert.equal(commandCount, 0);
    assert.equal((await runtime.store.readSession(session.sessionId)).status, "active");

    const repeated = await runner.start({
      runtime,
      session: await runtime.getSessionWithoutSource(session.sessionId)
    });
    assert.deepEqual(repeated.state, result.state);
  });
});

test("a program that isn't installed reads as one plain sentence", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    const runner = createWorkspaceSetupRunner({
      async startWorkflow() { return { ok: true, workflow: { id: "setup-workflow" } }; },
      async finishWorkflow() {},
      project: {
        inspectWorkspaceSetup: () => readySetup(),
        ...readyProject(),
        async projectExecutionEnvironment() {
          return { environment: {}, resourceConfigurationFingerprint: "d".repeat(64) };
        }
      },
      async runCommand() {
        return { exitCode: 1, ok: false, error: "Command failed with ENOENT: npm ci\nspawn npm ENOENT" };
      }
    });
    const finished = await (await runner.start({ runtime, session })).completion;
    assert.equal(finished.status, "failed");
    assert.equal(finished.diagnostic, "Vibe64 couldn't find npm on this computer, so this step couldn't run.");
  });
});

// A step that printed a warning and then hung was reported by that warning alone: the command runner's result always
// carries what it printed, so the diagnostic never said the step had been stopped.
test("a step stopped by its time limit or a signal says so before what it printed", async () => {
  // As the command runner answers a step it stopped: what it printed, and its own one-line summary.
  const stoppedResults = {
    "timed out after 15 minutes": {
      error: "Command timed out after 900000 milliseconds: npm install",
      exitCode: 1,
      ok: false,
      output: "npm warn deprecated left-pad@1.3.0",
      signal: "SIGTERM",
      stderr: "npm warn deprecated left-pad@1.3.0",
      timedOut: true
    },
    "ended by SIGKILL": {
      error: "Command was killed with SIGKILL (Forced termination): npm install",
      exitCode: 1,
      ok: false,
      output: "npm warn deprecated left-pad@1.3.0",
      signal: "SIGKILL",
      stderr: "npm warn deprecated left-pad@1.3.0",
      timedOut: false
    }
  };
  for (const [ending, result] of Object.entries(stoppedResults)) {
    await withTemporaryRoot(async (targetRoot) => {
      const { runtime, session } = await workspaceSession(targetRoot);
      const runner = createWorkspaceSetupRunner({
        project: { ...readyProject(), inspectWorkspaceSetup: () => readySetup() },
        runCommand: async () => result
      });
      const finished = await (await runner.start({ runtime, session })).completion;
      assert.equal(finished.status, "failed", ending);
      assert.equal(finished.diagnostic, `Install JavaScript dependencies ${ending}.\nnpm warn deprecated left-pad@1.3.0`, ending);
      assert.ok(finished.transcript.includes(`npm warn deprecated left-pad@1.3.0\n${result.error}\n`),
        `${ending}: the output says how the step ended`);
    });
  }
});

// Release 25: the database a project's sessions shared had six migrations another session applied from unsaved work,
// and a session's Prepare database failed with the migration tool's "directory is corrupt".
test("Prepare database refused for migrations another session applied to the shared database says so, with the two ways out", async () => {
  const knex = "Error: The migration directory is corrupt, the following files are missing: 20261205200000_site_contact_senders.cjs, "
    + "20261205190000_visitor_sign_in_attempts_long_address.cjs\n    at validateMigrationList (Migrator.js:733:11)";
  const prepare = async (scope) => withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    const runner = createWorkspaceSetupRunner({
      async startWorkflow() { return { ok: true, workflow: { id: "setup-workflow" } }; },
      async finishWorkflow() {},
      project: {
        inspectWorkspaceSetup: () => readySetup(),
        ...readyProject(),
        async projectExecutionEnvironment() {
          return { environment: {}, resourceConfigurationFingerprint: "d".repeat(64) };
        },
        async developmentDatabasePolicy() { return { developmentDatabase: { managed: true, scope } }; }
      },
      async runCommand() { return { exitCode: 1, ok: false, stderr: knex }; }
    });
    return (await runner.start({ runtime, session })).completion;
  });
  const shared = await prepare("project");
  assert.equal(shared.status, "failed");
  assert.equal(shared.diagnostic, "This project's sessions share one development database, and it has migrations this "
    + "session's code doesn't have: 20261205200000_site_contact_senders.cjs, 20261205190000_visitor_sign_in_attempts_long_address.cjs. "
    + "Another session sharing this database applied them from work that isn't saved yet. Save that session's work, then "
    + "update this session and retry; or switch the project to a separate database for each session in Project settings, then retry.");
  // A session's own database: the tool's own words stay.
  const own = await prepare("session");
  assert.match(own.diagnostic, /^Error: The migration directory is corrupt/u);
});

test("a step whose tool hid the runtime guard's refusal still ends with the blocked tool and its fix", async (t) => {
  await withTemporaryRoot(async (targetRoot) => {
    // A host with runtime packs, whose guard-bin python3 refuses a step that did not declare `python`: its refusal on
    // stderr, and the tool and its Stack runtime in the record the command's environment names.
    const packRoot = path.join(targetRoot, "runtime-packs");
    await mkdir(path.join(packRoot, "guard-bin"), { recursive: true });
    await writeFile(path.join(packRoot, "guard-bin", "python3"), [
      "#!/bin/sh",
      "echo 'Vibe64 runtime error: python3 requires runtime python.' >&2",
      "record=\"${VIBE64_BLOCKED_TOOLS_FILE:-}\"",
      "if [ -n \"$record\" ] && [ -f \"$record\" ] && [ -w \"$record\" ]; then printf 'python3\\tpython\\n' >> \"$record\"; fi",
      "exit 127"
    ].join("\n"), { mode: 0o755 });
    configureVibe64Host({ runtimePackRoot: packRoot });
    t.after(() => configureVibe64Host(null));
    const { runtime, session } = await workspaceSession(targetRoot);
    const runner = createWorkspaceSetupRunner({
      async startWorkflow() { return { ok: true, workflow: { id: "6f0c2b8e-4d1a-4c3b-9e2f-1a2b3c4d5e6f" } }; },
      async finishWorkflow() {},
      project: {
        // As `npm ci` building a native module through node-gyp: it keeps only its own line of what Python printed.
        inspectWorkspaceSetup: () => readySetup({
          steps: [{
            argv: ["sh", "-c", "python3 --version 2>/dev/null || { echo \"gyp ERR! find Python - executable path is ''\" >&2; exit 1; }"],
            label: "Install dependencies",
            runtimeRequirements: ["nodejs", "cpp"],
            workdir: "."
          }]
        }),
        ...readyProject(),
        async projectExecutionEnvironment() {
          return { environment: {}, resourceConfigurationFingerprint: "e".repeat(64) };
        }
      },
      runCommand: runVibe64Command
    });

    const finished = await (await runner.start({ runtime, session })).completion;
    assert.equal(finished.status, "failed", finished.transcript);
    assert.doesNotMatch(finished.transcript, /Vibe64 runtime error/u, "the step's tool hid the guard's own message");
    const fix = "Blocked by Vibe64: python3 needs the Stack runtime `python`; add it to this step's `with` runtimes in genesis/stack.md.";
    assert.equal(finished.diagnostic.split("\n").at(-1), fix);
    const output = finished.transcript.split("\n");
    assert.equal(output.at(-2), fix);
    assert.equal(output.at(-1), "[Install dependencies] Failed.");
  });
});

test("command failure records a short diagnostic and leaves the session active", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    let shouldFail = true;
    const workflowOutcomes = [];
    const runner = createWorkspaceSetupRunner({
      async startWorkflow() { return { ok: true, workflow: { id: "setup-workflow" } }; },
      async finishWorkflow(id, options) { workflowOutcomes.push({ id, ...options }); },
      project: {
        inspectWorkspaceSetup: () => readySetup(),
        ...readyProject(),
        async projectExecutionEnvironment(input) {
          assert.equal(input.includeResourceConfiguration, true);
          return {
            environment: { REGISTRY_TOKEN: "retry-secret" },
            resourceConfigurationFingerprint: "c".repeat(64)
          };
        }
      },
      async runCommand() {
        return shouldFail
          ? {
              exitCode: 1,
              ok: false,
              stderr: "npm could not reach the registry using retry-secret"
            }
          : {
              exitCode: 0,
              ok: true,
              output: "Dependencies are current."
            };
      }
    });

    const started = await runner.start({ runtime, session });
    const finished = await started.completion;
    assert.equal(finished.status, "failed");
    assert.equal(finished.currentLabel, "Install JavaScript dependencies");
    assert.equal(finished.diagnostic, "npm could not reach the registry using [redacted]");
    assert.match(finished.transcript, /npm could not reach the registry using \[redacted\]/u);
    assert.doesNotMatch(finished.transcript, /retry-secret/u);
    assert.match(finished.transcript, /\[Install JavaScript dependencies\] Failed\./u);
    assert.equal((await runtime.store.readSession(session.sessionId)).status, "active");
    assert.deepEqual(workflowOutcomes, [{ id: "setup-workflow", outcome: "failed", defer: true }]);

    shouldFail = false;
    const retried = await runner.start({
      retry: true,
      runtime,
      session: await runtime.getSessionWithoutSource(session.sessionId)
    });
    const succeeded = await retried.completion;
    assert.equal(succeeded.status, "succeeded");
    assert.deepEqual(workflowOutcomes[1], { id: "setup-workflow", outcome: "succeeded", defer: true });
    assert.match(succeeded.transcript, /Workspace preparation retry started\./u);
    assert.match(succeeded.transcript, /Dependencies are current\./u);
    assert.equal(
      succeeded.transcript.match(/\[Install JavaScript dependencies\] Failed\./gu)?.length,
      1
    );
    assert.equal(
      succeeded.transcript.match(/\[Install JavaScript dependencies\] Succeeded\./gu)?.length,
      1
    );
  });
});

test("Cancel stops the running preparation step and every later one, and the next preparation runs every step", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    const workflowOutcomes = [];
    const commands = [];
    let stopOnCancel = true;
    const runner = createWorkspaceSetupRunner({
      async startWorkflow() { return { ok: true, workflow: { id: "setup-workflow" } }; },
      async finishWorkflow(id, options) { workflowOutcomes.push({ id, ...options }); },
      project: {
        inspectWorkspaceSetup: () => readySetup({
          steps: [{
            argv: ["npm", "install"],
            label: "Install JavaScript dependencies",
            runtimeRequirements: ["nodejs"],
            workdir: "."
          }, {
            argv: ["npm", "run", "migrate"],
            label: "Prepare the database",
            runtimeRequirements: ["nodejs"],
            workdir: "."
          }]
        }),
        ...readyProject()
      },
      runCommand(request) {
        commands.push(request.args.join(" "));
        if (!stopOnCancel) return { exitCode: 0, ok: true };
        // As the command runner answers a stopped run once its processes are gone.
        return new Promise((resolve) => {
          request.signal.addEventListener("abort", () => resolve({
            code: "vibe64_command_cancelled", error: "Command cancelled.", exitCode: null, ok: false
          }), { once: true });
        });
      }
    });

    const cancel = new AbortController();
    const started = await runner.start({ runtime, session, signal: cancel.signal });
    assert.equal(started.state.status, "running");
    await waitForCondition(() => commands.length === 1);
    cancel.abort();
    const stopped = await started.completion;
    assert.equal(stopped.status, "failed");
    assert.equal(stopped.currentLabel, "Install JavaScript dependencies");
    assert.equal(stopped.diagnostic, "Workspace preparation was cancelled. Prepare workspace runs every step again.");
    assert.match(stopped.transcript, /\[Install JavaScript dependencies\] Cancelled\./u);
    assert.doesNotMatch(stopped.transcript, /Prepare the database/u);
    assert.deepEqual(commands, ["install"], "no later step runs");
    assert.deepEqual(workflowOutcomes, [{ id: "setup-workflow", outcome: "stopped", defer: true }]);
    assert.equal((await runtime.store.readSession(session.sessionId)).status, "active");

    stopOnCancel = false;
    const retried = await runner.start({
      retry: true,
      runtime,
      session: await runtime.getSessionWithoutSource(session.sessionId)
    });
    assert.equal((await retried.completion).status, "succeeded");
    assert.deepEqual(commands, ["install", "install", "run migrate"]);
    assert.deepEqual(workflowOutcomes[1], { id: "setup-workflow", outcome: "succeeded", defer: true });
  });
});

test("a Cancel before preparation is admitted runs no step and leaves no workflow open", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    const workflows = [];
    const runner = createWorkspaceSetupRunner({
      async startWorkflow() { workflows.push("started"); return { ok: true, workflow: { id: "setup-workflow" } }; },
      async finishWorkflow() { workflows.push("finished"); },
      project: { ...readyProject(), inspectWorkspaceSetup: () => readySetup() },
      runCommand: () => assert.fail("No step runs after Cancel.")
    });
    const cancel = new AbortController();
    cancel.abort();
    const stopped = await (await runner.start({ runtime, session, signal: cancel.signal })).completion;
    assert.equal(stopped.status, "failed");
    assert.equal(stopped.diagnostic, "Workspace preparation was cancelled. Prepare workspace runs every step again.");
    assert.deepEqual(workflows, []);
  });
});

// Waits, up to a deadline, until the stored setup state shows `label`, and fails naming it.
async function waitForStoredLabel(stored, label) {
  const deadline = Date.now() + 8000;
  let current = (await stored()).currentLabel;
  while (current !== label) {
    assert.ok(Date.now() < deadline, `The stored setup never showed "${label}"; it showed "${current}".`);
    await new Promise((resolve) => setTimeout(resolve, 2));
    current = (await stored()).currentLabel;
  }
}

async function waitForCondition(condition) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("The condition never held.");
}

test("a failed setup runs again on an explicit start; a success stays cached", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    let shouldFail = true;
    let commandCount = 0;
    const runner = createWorkspaceSetupRunner({
      project: { ...readyProject(), inspectWorkspaceSetup: () => readySetup() },
      async runCommand() {
        commandCount += 1;
        return shouldFail
          ? { exitCode: 1, ok: false, stderr: "The shared database has newer migrations." }
          : { exitCode: 0, ok: true };
      }
    });
    const current = () => runtime.getSessionWithoutSource(session.sessionId);

    assert.equal((await (await runner.start({ runtime, session })).completion).status, "failed");
    // An implicit start (after a turn or an update) reports the stored failure.
    const implicit = await runner.start({ runtime, session: await current() });
    assert.equal(implicit.completion, null);
    assert.equal(implicit.state.status, "failed");
    assert.equal(commandCount, 1);

    // Preview Start, ensure or restart runs the same recipe again.
    shouldFail = false;
    const explicit = await runner.start({ rerunFailed: true, runtime, session: await current() });
    assert.equal(explicit.state.status, "running");
    const succeeded = await explicit.completion;
    assert.equal(succeeded.status, "succeeded");
    assert.match(succeeded.transcript, /Workspace preparation retry started\./u);
    assert.equal(commandCount, 2);

    const cached = await runner.start({ rerunFailed: true, runtime, session: await current() });
    assert.equal(cached.completion, null);
    assert.equal(cached.state.status, "succeeded");
    assert.equal(commandCount, 2, "an explicit start reuses a successful setup");
  });
});

test("a long failure keeps its first line intact and marks the omitted middle", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    const frame = "/srv/source/node_modules/knex/lib/migrations/migrate/Migrator.js:733\n    throw new Error(\n          ^\n\n";
    const missing = Array.from({ length: 17 }, (_, index) => `202610${String(index).padStart(2, "0")}120000_step.cjs`).join(", ");
    const stack = Array.from({ length: 16 }, (_, index) => `    at frame${index} (/srv/source/node_modules/knex/lib/migrations/migrate/Migrator.js:${index}:7)`).join("\n");
    const stderr = `${frame}Error: The migration directory is corrupt, the following files are missing: ${missing}\n${stack}\n\nNode.js v26.5.0`;
    assert.ok(stderr.length > 1600);
    const runner = createWorkspaceSetupRunner({
      project: { ...readyProject(), inspectWorkspaceSetup: () => readySetup() },
      runCommand: async () => ({ exitCode: 1, ok: false, stderr })
    });
    const { diagnostic } = await (await runner.start({ runtime, session })).completion;
    assert.ok(diagnostic.length <= 1600);
    assert.match(diagnostic, /\nError: The migration directory is corrupt/u);
    assert.ok(diagnostic.startsWith("/srv/source/"));
    assert.match(diagnostic, /\n\[…\]\n {4}at frame\d/u, "the kept end starts on a whole line");
    assert.ok(diagnostic.endsWith("Node.js v26.5.0"));
  });
});

test("an active preparation is shared instead of starting another run", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { runtime, session } = await workspaceSession(targetRoot);
    let finishCommand;
    const commandFinished = new Promise((resolve) => {
      finishCommand = resolve;
    });
    const runner = createWorkspaceSetupRunner({
      project: { ...readyProject(), inspectWorkspaceSetup: () => readySetup() },
      runCommand: () => commandFinished
    });

    const started = await runner.start({ runtime, session });
    const joined = await runner.start({ runtime, session });
    assert.equal(joined.completion, started.completion);
    finishCommand({ exitCode: 0, ok: true });
    await started.completion;
  });
});

test("same raw session workspace preparations remain isolated across project contexts", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const sessionId = "shared-workspace-session";
    const alpha = await workspaceSession(path.join(targetRoot, "alpha"), sessionId);
    const beta = await workspaceSession(path.join(targetRoot, "beta"), sessionId);
    const contexts = {
      alpha: {
        projectRuntimeRoot: alpha.runtime.stateRoot,
        slug: "alpha",
        targetRoot: alpha.runtime.projectContextRoot
      },
      beta: {
        projectRuntimeRoot: beta.runtime.stateRoot,
        slug: "beta",
        targetRoot: beta.runtime.projectContextRoot
      }
    };
    const gates = Object.fromEntries(["alpha", "beta"].map((slug) => {
      let enter;
      let release;
      return [slug, {
        entered: new Promise((resolve) => {
          enter = resolve;
        }),
        enter,
        release: () => release(),
        wait: new Promise((resolve) => {
          release = resolve;
        })
      }];
    }));
    const resumedContexts = [];
    const runner = createWorkspaceSetupRunner({
      project: { ...readyProject(), inspectWorkspaceSetup: () => readySetup() },
      async runCommand() {
        const slug = currentProjectRequestContext()?.slug;
        gates[slug].enter();
        await gates[slug].wait;
        resumedContexts.push(currentProjectRequestContext()?.slug);
        return { exitCode: 0, ok: true };
      }
    });

    const alphaStarted = await runWithProjectRequestContext(
      contexts.alpha,
      () => runner.start({ runtime: alpha.runtime, session: alpha.session })
    );
    const betaStarted = await runWithProjectRequestContext(
      contexts.beta,
      () => runner.start({ runtime: beta.runtime, session: beta.session })
    );
    await Promise.all([gates.alpha.entered, gates.beta.entered]);

    assert.notEqual(alphaStarted.completion, betaStarted.completion);
    assert.equal(
      await runWithProjectRequestContext(contexts.alpha, () => runner.isRunning(sessionId)),
      true
    );
    assert.equal(
      await runWithProjectRequestContext(contexts.beta, () => runner.isRunning(sessionId)),
      true
    );

    gates.alpha.release();
    assert.equal((await alphaStarted.completion).status, "succeeded");
    assert.equal(
      await runWithProjectRequestContext(contexts.alpha, () => runner.isRunning(sessionId)),
      false
    );
    assert.equal(
      await runWithProjectRequestContext(contexts.beta, () => runner.isRunning(sessionId)),
      true
    );
    const betaWait = await runWithProjectRequestContext(contexts.beta, () => ({
      completion: runner.wait(sessionId)
    }));
    assert.equal(betaWait.completion, betaStarted.completion);

    gates.beta.release();
    assert.equal((await betaStarted.completion).status, "succeeded");
    assert.deepEqual(resumedContexts.sort(), ["alpha", "beta"]);
    assert.equal(
      await runWithProjectRequestContext(contexts.beta, () => runner.isRunning(sessionId)),
      false
    );
  });
});


test("admitted practice Workspace setup finishes in original owner control after fresh callback ends", async () => {
  await withTemporaryRoot(async root => {
    const { createStudioProjectContext } = await import("../../packages/vibe64-core/src/server/studioProjectContext.js");
    const { createService: createProjectService } = await import("../../packages/vibe64-project/src/server/service.js");
    const { assertProjectEffectAdmission } = await import("../../packages/vibe64-core/src/server/projectRequestContext.js");
    const working = path.join(root, "working");
    await mkdir(working);
    const core = createStudioProjectContext({ env: process.env, explicitTargetRoot: working, explicitSystemRoot: path.join(root, "system"),
      explicitManagedSourceRoot: path.join(root, "source"), home: root, runtimeProfile: { local: true } });
    const project = createProjectService({ ...projectServiceCollaborators(), projectContext: core });
    const training = { schemaVersion: 2, learnerKey: Buffer.from("42").toString("base64url"),
      practiceId: "12345678-1234-4234-8234-123456789abc",
      pin: { course: { courseId: "intro-course", release: "0.1.0" },
        topic: { schemaVersion: 1, topicId: "intro-topic", release: "0.1.0", repository: "example/learn-intro",
          commit: "b".repeat(40), topicHash: "a".repeat(64) }, lesson: { code: "INTRO-01", hash: "c".repeat(64) } },
      exercise: { kind: "bundled", sourcePath: "training/exercises/app" } };
    const slug = `training-${training.practiceId.replaceAll("-", "")}`;
    let release;
    const commandMayFinish = new Promise(resolve => { release = resolve; });
    let started;
    const commandStarted = new Promise(resolve => { started = resolve; });
    let calls = 0;
    let completion;
    let actualRuntime;
    const runner = createWorkspaceSetupRunner({ project: { ...project, inspectWorkspaceSetup: () => readySetup() },
      async runCommand(request) {
        calls++;
        started();
        await commandMayFinish;
        assert.equal(core.currentPracticeProjectScope().access, "control");
        assert.equal((await project.readCurrentProject()).slug, slug);
        assert.equal(currentProjectRequestContext().vibe64User.uid, 42);
        assert.throws(assertProjectEffectAdmission, { code: "vibe64_practice_effect_admission_required" });
        assert.equal(request.cwd, (await import("@local/vibe64-core/server/sessionSourcePath")).sessionSourcePath(
          await actualRuntime.store.readSession("practice-setup")));
        return { exitCode: 0, ok: true, output: "accepted setup completed\n" };
      }
    });
    await core.runWithPracticeProjectScope({ actor: { uid: 42, username: "learner" }, training, access: "create" }, async () => {
      await core.createWorkspaceProjectRecord({ slug, training });
      await project.runInProjectContext(slug, async () => {
        actualRuntime = await project.createRuntimeWithoutSource();
        const sourceRoot = (await import("@local/vibe64-core/server/sessionSourcePath")).managedSessionSourcePath(
          currentProjectRequestContext().projectSessionSourceRoot, "practice-setup");
        await mkdir(sourceRoot, { recursive: true });
        await actualRuntime.store.createSession({ sessionId: "practice-setup", runtimeKind: "genesis", metadata: {
          source_kind: "session_clone", source_path: sourceRoot, source_path_authority: (await import("@local/vibe64-core/server/sessionSourcePath")).SESSION_SOURCE_PATH_AUTHORITY_MANAGED
        } });
        const session = await actualRuntime.store.readSession("practice-setup");
        const setup = await runner.start({ runtime: actualRuntime, session });
        assert.equal(setup.state.status, "running");
        completion = setup.completion;
        await Promise.race([commandStarted, setup.completion.then(value => assert.fail(`setup ended before its delayed command: ${JSON.stringify(value)}`))]);
      });
    });
    release();
    const finished = await completion;
    assert.equal(finished.status, "succeeded", finished.diagnostic);
    assert.equal(calls, 1);
    assert.equal(workspaceSetupStateFromMetadata((await actualRuntime.store.readSession("practice-setup")).metadata).status, "succeeded");
    assert.equal(core.currentPracticeProjectScope(), null);
  });
});

test("a damaged stored workspace preparation status tells the person to prepare the workspace again", () => {
  const state = workspaceSetupStateFromMetadata({ workspace_setup: "{ not json" });
  assert.equal(state.status, "failed");
  assert.equal(state.diagnostic, "Stored workspace preparation status is invalid. Run Prepare workspace again to rebuild it.");
});
