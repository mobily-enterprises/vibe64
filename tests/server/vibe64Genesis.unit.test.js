import { createVibe64HostContextRegistry } from "../../packages/vibe64-genesis/src/server/hostContextRegistry.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { codexRuntimeContext } from "@local/studio-terminal-core/server/codexRuntimeContext";
import {
  GENESIS_CALL_WEB_PATH,
  GENESIS_DERIVED_ARTIFACT_PATHS,
  addGenesisStack,
  assertGenesisPromptTask,
  vibe64HostContextResolverPath,
  vibe64ConversationInstructions,
  genesisCommandShimDirectory,
  genesisPackageBinDirectory,
  genesisPromptRequest,
  genesisPromptTask,
  initializeGenesisProject,
  inspectGenesisCollaboration,
  inspectGenesisDerivedArtifacts,
  inspectGenesisEngineering,
  inspectGenesisEnvironment,
  inspectGenesisProjectFormat,
  inspectGenesisVerification,
  inspectVibe64Outputs,
  inspectVibe64WorkspaceSetup,
  inspectVibe64Deployment,
  inspectVibe64ArchitectureInspection,
  parseVibe64DeploymentLines,
  parseVibe64OutputsLines,
  parseVibe64WorkspaceSetupLines,
  renderGenesisPrompt,
  setGenesisCollaboration,
  setGenesisEngineeringProfile,
  vibe64Driver,
  withGenesisCommandShim
} from "../../packages/vibe64-genesis/src/server/index.js";
import {
  vibe64DriverInputFromRegistry
} from "../../packages/vibe64-genesis/src/server/promptContext.js";
import { AGENT_SESSION_COMMAND_TIMEOUT_MS } from "../../packages/vibe64-terminals/src/server/agentSessionCommandRun.js";
import {
  RESOURCE_ENVIRONMENT_CONTRACT,
  normalizeResourceEnvironment
} from "../../packages/vibe64-project/src/server/resourceEnvironment.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";

const execFileAsync = promisify(execFile);

async function initializeGit(projectRoot) {
  await execFileAsync("git", ["init", "--initial-branch=main"], {
    cwd: projectRoot
  });
}

test("Genesis inspection never falls back to the server working directory", async () => {
  await assert.rejects(
    () => inspectGenesisEnvironment({}),
    /explicit absolute projectRoot/u
  );
  await assert.rejects(
    () => inspectGenesisEnvironment({ projectRoot: "relative-project" }),
    /explicit absolute projectRoot/u
  );
  await assert.rejects(
    () => inspectGenesisProjectFormat({}),
    /explicit absolute projectRoot/u
  );
});

test("Architecture inspection uses the actual Genesis Stack boundary and explicit project root", async () => {
  await assert.rejects(() => inspectVibe64ArchitectureInspection({}), /explicit absolute projectRoot/u);
  await withTemporaryRoot(async projectRoot => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });
    const stackPath = path.join(projectRoot, 'genesis/stack.md');
    await writeFile(stackPath, `${await readFile(stackPath, 'utf8')}\n## Architecture inspection\n\n- Nothing.\n`);
    const inspected = await inspectVibe64ArchitectureInspection({ projectRoot });
    assert.equal(inspected.contract, 'vibe64.architecture-inspection.v1');
    assert.equal(inspected.status, 'ready');
    assert.deepEqual(inspected.inspectors, []);
    assert.match(inspected.stackHash, /^sha256:[a-f0-9]{64}$/u);
  });
});

// A host recognises a declared check from the Stack's own Verification commands, which Genesis reads once and runs none
// of, with the Stack identity verify records beside them.
test("Genesis verification inspection returns the Stack's declared commands and its identity, running none", async () => {
  await assert.rejects(() => inspectGenesisVerification({}), /explicit absolute projectRoot/u);
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });
    const stackPath = path.join(projectRoot, "genesis/stack.md");
    await writeFile(stackPath, "# Stack\n\n## Components\n\n## Verification\n\n" +
      "- Verify `tests`: `npm` `test`\n- Verify `browser`: `npx` `playwright` `test` `--project=chromium`\n");
    const inspected = await inspectGenesisVerification({ projectRoot });
    assert.deepEqual(inspected, {
      stackHash: (await inspectGenesisEnvironment({ projectRoot })).stackHash,
      commands: [
        { label: "tests", argv: ["npm", "test"] },
        { label: "browser", argv: ["npx", "playwright", "test", "--project=chromium"] }
      ]
    });
    assert.match(inspected.stackHash, /^sha256:[a-f0-9]{64}$/u);
    await assert.rejects(readFile(path.join(projectRoot, ".genesis/verification.json")), { code: "ENOENT" });

    // The identity follows the section: without the browser entry, and with no Verification section at all.
    await writeFile(stackPath, "# Stack\n\n## Components\n\n## Verification\n\n- Verify `tests`: `npm` `test`\n");
    const changed = await inspectGenesisVerification({ projectRoot });
    assert.deepEqual(changed.commands, [{ label: "tests", argv: ["npm", "test"] }]);
    assert.notEqual(changed.stackHash, inspected.stackHash);
    await writeFile(stackPath, "# Stack\n\n## Components\n");
    const none = await inspectGenesisVerification({ projectRoot });
    assert.deepEqual(none, { stackHash: (await inspectGenesisEnvironment({ projectRoot })).stackHash, commands: [] });
    assert.notEqual(none.stackHash, changed.stackHash);
  });
});

test("Genesis project-format inspection identifies a migratable unversioned project", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });
    await rm(path.join(projectRoot, "genesis", "version"));

    const projectFormat = await inspectGenesisProjectFormat({ projectRoot });

    assert.equal(projectFormat.status, "unversioned");
    assert.equal(projectFormat.action, "migrate");
    assert.equal(projectFormat.projectVersion, null);
    assert.equal(projectFormat.supportedVersion, 3);
  });
});

test("Genesis format gate does not inventory source or interpret Stack guidance", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await mkdir(path.join(projectRoot, "genesis"));
    await writeFile(path.join(projectRoot, "genesis/version"), "3\n");
    await writeFile(path.join(projectRoot, "genesis/stack.md"), "invalid Stack guidance");
    await writeFile(path.join(projectRoot, ".git/index"), "unreadable index");
    assert.equal((await inspectGenesisProjectFormat({ projectRoot })).status, "current");
    await writeFile(path.join(projectRoot, "genesis/version"), "999\n");
    const newer = await inspectGenesisProjectFormat({ projectRoot });
    assert.equal(newer.status, "newer");
    assert.equal(newer.action, "update-genesis");
  });
});

test("the Genesis boundary reads a shared session checkout without granting unrelated compiler calls trust", {
  skip: process.platform === "win32"
}, async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });
    await addGenesisStack({ projectRoot, pieces: ["jskit-mysql"] });
    const { stdout } = await execFileAsync("which", ["git"]);
    const realGit = stdout.trim();
    const bin = path.join(projectRoot, "test-bin");
    await mkdir(bin);
    const wrapper = path.join(bin, "git");
    await writeFile(wrapper, `#!/bin/sh\nexport GIT_TEST_ASSUME_DIFFERENT_OWNER=1\nexec '${realGit.replaceAll("'", "'\\''")}' "$@"\n`);
    await chmod(wrapper, 0o755);
    const boundary = new URL("../../packages/vibe64-genesis/src/server/index.js", import.meta.url).href;
    await execFileAsync(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { inspectEnvironment } from "genesis-compiler";
      import { inspectGenesisEnvironment, inspectGenesisProjectFormat, inspectVibe64Outputs } from ${JSON.stringify(boundary)};
      const projectRoot = ${JSON.stringify(projectRoot)};
      await assert.rejects(inspectEnvironment({ projectRoot }), { code: "GIT_REPOSITORY_UNTRUSTED" });
      const [environment, format, outputs] = await Promise.all([
        inspectGenesisEnvironment({ projectRoot }),
        inspectGenesisProjectFormat({ projectRoot }),
        inspectVibe64Outputs({ projectRoot })
      ]);
      assert.equal(environment.resources[0].resource.kind, "mysql");
      assert.deepEqual(environment.resources[0].resource.optionalBindings, {
        browserTestDatabase: "BROWSER_TEST_DB_NAME",
        testDatabase: "TEST_DB_NAME"
      });
      assert.equal(format.status, "current");
      assert.ok(outputs.contract);
      await assert.rejects(inspectEnvironment({ projectRoot }), { code: "GIT_REPOSITORY_UNTRUSTED" });
    `], { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  });
});

test("the Genesis hook shim trusts only the registered provider session worktree", {
  skip: process.platform === "win32"
}, async () => {
  await withTemporaryRoot(async (root) => {
    const projectRoot = path.join(root, "session");
    const otherRoot = path.join(root, "other");
    for (const directory of [projectRoot, otherRoot]) {
      await mkdir(directory);
      await initializeGit(directory);
      await initializeGenesisProject({ projectRoot: directory });
    }
    const { stdout } = await execFileAsync("which", ["git"]);
    const bin = path.join(root, "bin");
    await mkdir(bin);
    const wrapper = path.join(bin, "git");
    await writeFile(wrapper, `#!/bin/sh\nexport GIT_TEST_ASSUME_DIFFERENT_OWNER=1\nexec '${stdout.trim().replaceAll("'", "'\\''")}' "$@"\n`);
    await chmod(wrapper, 0o755);
    const registryPath = path.join(root, "registry.json");
    await writeFile(registryPath, JSON.stringify({
      sessions: [{ upstreamSessionId: "provider-session", workdir: projectRoot }]
    }));
    const shim = path.join(genesisCommandShimDirectory(), "genesis");
    const env = {
      ...process.env,
      GENESIS_HOST_CONTEXT_INPUT: JSON.stringify({ sessionId: "provider-session" }),
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      GENESIS_HOST_CONTEXT_RESOLVER_DATA: JSON.stringify({ registryPath })
    };
    // The session hook, which reads the project through Git: from Genesis 1.11.0 the turn hook composes only the host's
    // context and reads nothing of the project, so it never meets an untrusted worktree.
    const run = (target = projectRoot, options = {}) => execFileAsync(process.execPath, [
      shim, "hook", "session", "--project-root", target
    ], { cwd: projectRoot, env, ...options });
    // A trusted worktree is served: the hook ends cleanly with the project's session guidance, where an untrusted one
    // has the refusal on stderr below.
    const trusted = async (result) => {
      const { stderr, stdout } = await result;
      assert.doesNotMatch(stderr, /GIT_REPOSITORY_UNTRUSTED|The Genesis hook failed/u);
      assert.equal(stderr, "", "the hook ran to its end with nothing to report");
      assert.notEqual(stdout.trim(), "", "a session of a trusted worktree gets the project's guidance");
    };
    await trusted(run());
    const nativeEnv = { ...env };
    delete nativeEnv.GENESIS_HOST_CONTEXT_INPUT;
    const native = run(projectRoot, { env: nativeEnv });
    native.child.stdin.end(JSON.stringify({ session_id: "provider-session" }));
    await trusted(native);
    const childEnv = { ...env, GENESIS_HOST_CONTEXT_INPUT: JSON.stringify({
      sessionId: "child-session", parentSessionIds: ["nested-child", "provider-session"]
    }) };
    await trusted(run(projectRoot, { env: childEnv }));
    // An untrusted worktree fails the hook, which never fails its conversation: Genesis's
    // diagnostic stays on stderr and the hook exits 0 with no guidance.
    const untrusted = async (...args) => {
      const { stdout, stderr } = await run(...args);
      assert.equal(stdout, "");
      assert.match(stderr, /GIT_REPOSITORY_UNTRUSTED[\s\S]*The Genesis hook failed \(exit 1\); the conversation continues without its guidance\./u);
    };
    await untrusted(otherRoot, { env: childEnv });
    await untrusted(otherRoot);
    await untrusted(projectRoot, {
      env: { ...env, GENESIS_HOST_CONTEXT_INPUT: '{"sessionId":"unknown"}' }
    });
    await untrusted(projectRoot, { cwd: otherRoot });
    await untrusted(projectRoot, {
      env: { ...env, GENESIS_HOST_CONTEXT_RESOLVER_DATA: "" }
    });
  });
});

test("the Genesis integration maps Vibe actions to explicit Genesis tasks and requests", () => {
  assert.equal(genesisPromptTask({ genesisTask: "program" }), "program");
  assert.equal(genesisPromptTask({ genesisTask: "adopt" }), "adopt");
  assert.equal(genesisPromptTask({ genesisTask: "deslop", promptId: "anything" }), "deslop");
  assert.equal(genesisPromptTask({ genesisTask: "ui-pass" }), "ui-pass");
  assert.equal(genesisPromptTask({ promptId: "obsolete-prompt-id" }), "work");
  assert.equal(genesisPromptTask({ promptId: "unknown" }), "work");
  assert.equal(assertGenesisPromptTask("review", { required: true }), "review");
  assert.throws(
    () => genesisPromptTask({ genesisTask: "deslopp" }),
    /Unknown Genesis prompt task: deslopp/u
  );
  assert.throws(
    () => assertGenesisPromptTask("", { required: true }),
    /require an explicit task/u
  );
  assert.equal(genesisPromptRequest({ conversationRequest: "  Build it.  " }), "Build it.");
  assert.equal(genesisPromptRequest({}, { label: "Inspect this" }), "Inspect this");
});

test("the Vibe64 driver contributes stable session rules and no turn context", () => {
  const session = vibe64Driver({
    conversationKind: "main",
    scope: "session",
    session: {
      managedDatabaseRefresh: true,
      managedEnvironment: true,
      managedGit: true,
      managedPreview: true
    }
  });

  assert.match(session, /no more than three concise/u);
  assert.match(session, /`\[1\] Question`/u);
  assert.match(session, /`Possible answers:`/u);
  assert.match(session, /vibe64-helper preview status/u);
  assert.match(session, /when its login blocks Preview inspection/u);
  assert.match(session, /vibe64-helper preview browser identity <configured-name>/u);
  assert.match(session, /wait for their choices before configuring access/u);
  assert.match(session, /Do not create users, change roles, reset passwords/u);
  assert.match(session, /per-run enable flag and secret/u);
  assert.match(session, /A web app with login accounts has an application-owned adapter/u);
  assert.match(session, /set it up from the app framework's own pattern as part of the work instead of merely offering it/u);
  assert.match(session, /continue independent setup work/u);
  assert.match(session, /vibe64-helper --help/u);
  // A server or a long run goes in the AI tool's own background mode or Preview, never detached: on a managed host
  // whatever a command leaves running is stopped when that command ends, and a command sees and signals only its own
  // processes, so the application's servers are found and stopped through Preview.
  assert.match(session, /Run a server or a long run, such as a whole test suite, in your tool's own background mode with a long time limit, reading its output there, or run the application's servers as Preview; never detach one with `&`, `nohup`, `setsid`, `disown` or `screen`\. On a managed host, whatever a command leaves running is stopped when that command ends, and each command sees and signals only its own processes: `ps`, `kill` and `\/proc` never reach Preview's servers or another command's, so restart or stop them through Preview\./u);
  assert.doesNotMatch(session, /vibe64-(?:preview|playwright|env|database|github)\b/u);
  // A repository's own instructions and scripts (npx playwright, a test:e2e script) never start Playwright in a
  // managed session: the same suite runs through vibe64-helper playwright, the helper's no-runtime advice aside.
  assert.match(session, /Never start Playwright directly in this session, even when the repository's own instructions or scripts say to: not `npx playwright`, not `playwright test`, and not an npm or package script that runs it, such as a repository's `test:e2e`\./u);
  assert.match(session, /Run the same suite and arguments with `vibe64-helper playwright test <args>` \(a package script: `vibe64-helper playwright npm-run <script>`\)/u);
  assert.match(session, /run the project's own Playwright only when `vibe64-helper playwright` says this computer has no managed browser runtime\./u);
  assert.doesNotMatch(vibe64Driver({
    conversationKind: "main", scope: "session",
    session: { managedDatabaseRefresh: false, managedEnvironment: false, managedGit: false, managedPreview: false }
  }), /Never start Playwright directly/u);
  assert.match(session, /vibe64-helper env status/u);
  // An agent command's 30-minute limit ends everything it started, so a database server, dev server or watcher never
  // runs through one: database tests use the declared test databases on the session's own server.
  assert.match(session, new RegExp(`A managed shell command ends after ${AGENT_SESSION_COMMAND_TIMEOUT_MS / 60_000} minutes, and every process it started ends with it`, "u"));
  assert.match(session, /never start `mariadbd`, `mysqld` or `postgres` yourself/u);
  assert.match(session, /`TEST_DB_NAME` for `jskit test --databases` \(`npm test`\) and `BROWSER_TEST_DB_NAME` for browser workers: each test file or worker gets its own copy, made from one schema snapshot and dropped when the run ends/u);
  assert.match(session, /a worker or queue as an App Service declared for Preview/u);
  // The project's servers the host runs: one pointer to their command's help, and its one safety rule.
  assert.match(session, /`vibe64-helper services --help`: the project's database server and cache, their logs, and ending what holds a lock that never clears/u);
  assert.match(session, /a server every project shares restarts or stops only with `--reason`, raised as a problem first\./u);
  assert.doesNotMatch(session, /services sql|as the database server's administrator/u);
  assert.match(session, /refers to a saved key, account or accounts hub, run `vibe64-helper env saved`/u);
  assert.match(session, /vibe64-helper database refresh/u);
  assert.match(session, /vibe64-helper github refresh/u);
  assert.match(session, /vibe64-helper github issue-link <number>/u);
  assert.match(session, /primary Markdown link/u);
  assert.match(session, /GitHub URL as a secondary link/u);
  assert.doesNotMatch(vibe64Driver({
    conversationKind: "main", scope: "session",
    session: { managedDatabaseRefresh: false, managedEnvironment: false, managedGit: false, managedPreview: false }
  }), /vibe64-helper github|preview-identity\.command\.v1/u);
  // data-overview.json's upkeep and the main ERD's tidying: the guidance carries their rules, which
  // vibe64AgentSpecs.unit.test.js checks are the database-diagrams spec's own text.
  assert.match(session, /To inspect or tidy the main ERD, run `vibe64-helper database erd --json`/u);
  assert.match(session, /When the project source has data-overview\.json, maintain its main actors and explicit supporting-table groups as the schema changes\./u);
  assert.match(session, /Never invent foreign keys or cardinalities\./u);

  assert.match(session, /fenced `vibe64-integration` block/u);
  assert.doesNotMatch(vibe64Driver({
    conversationKind: "temporary",
    scope: "session",
    session: { managedDatabaseRefresh: true, managedEnvironment: true, managedGit: true, managedPreview: true }
  }), /vibe64-integration/u);
  assert.doesNotMatch(session, /tone|response length|policy revision|actor id|do not reveal/iu);
  assert.throws(
    () => vibe64Driver({
      scope: "turn"
    }),
    /session and ephemeral scopes only/u
  );
});

test("managed Git reporting rules distinguish confirmed work, unattempted actions and unknown effects, as the managed-git spec lists them", () => {
  for (const conversationKind of ["main", "temporary"]) {
    const input = {
      conversationKind,
      scope: "session",
      session: { managedDatabaseRefresh: false, managedEnvironment: false, managedGit: true, managedPreview: false }
    };
    const context = vibe64Driver(input);
    // The rules (confirmed work, unattempted actions, unknown effects) are always loaded, and `vibe64-helper spec
    // managed-git`, which a failed command's own output names, lists them as vibe64AgentSpecs.unit.test.js checks.
    assert.match(context, /which requested action failed, which earlier work is confirmed complete, what remains undone or unconfirmed, and the next safe action/u);
    assert.match(context, /failure stage, execution budget and execution reference/u);
    assert.match(context, /does not establish invalid authentication, exhausted AI quota, a GitHub outage or a suspension problem/u);
    assert.match(context, /Separate recorded facts from hypotheses; say the cause is unknown/u);
    assert.match(context, /Recommend reconnection only when the reported error explicitly calls for it/u);
    assert.match(context, /commandSubmitted=false, the requested Git\/GitHub action was not attempted/u);
    assert.match(context, /read-only check.*before repeating any write/u);
    assert.match(context, /Never claim that a comment was posted or not posted/u);
    assert.match(context, /If verification is unavailable, report the outcome as unknown and stop/u);
    assert.match(context, /`vibe64-helper spec managed-git` lists these Git and gh rules/u);
    assert.doesNotMatch(vibe64Driver({ ...input, session: { ...input.session, managedGit: false } }), /managed-git|commandSubmitted|which requested action failed/u);
  }
});

test("Genesis initialization creates its complete technology-neutral project", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);

    const result = await initializeGenesisProject({ projectRoot });

    assert.equal(result.status, "updated");
    assert.equal(await readFile(path.join(projectRoot, "genesis", "version"), "utf8"), "3\n");
    assert.match(await readFile(path.join(projectRoot, "genesis", "blueprint.md"), "utf8"), /# Blueprint/u);
    assert.match(await readFile(path.join(projectRoot, "genesis", "collaboration.md"), "utf8"), /# Collaboration approach/u);
    assert.match(await readFile(path.join(projectRoot, "genesis", "engineering.md"), "utf8"), /focused\.v1/u);
    assert.match(await readFile(path.join(projectRoot, "genesis", "stack.md"), "utf8"), /# Stack/u);
    const hooks = JSON.parse(await readFile(path.join(projectRoot, ".codex", "hooks.json"), "utf8"));
    assert.deepEqual(Object.keys(hooks.hooks), ["SessionStart", "UserPromptSubmit"]);
    assert.match(
      await readFile(
        path.join(projectRoot, ".opencode", "plugins", "genesis-project-guidance.js"),
        "utf8"
      ),
      /session\.compacted/u
    );
    assert.ok(JSON.parse(await readFile(path.join(projectRoot, ".genesis", "machine-city.json"), "utf8")));
    assert.ok(JSON.parse(await readFile(path.join(projectRoot, ".genesis", "program-city.json"), "utf8")));
  });
});

async function sessionHook({ projectRoot, conversationKind, session }) {
  const registry = await createVibe64HostContextRegistry();
  try {
    await registry.register("test-session", { scope: "session", conversationKind, session }, projectRoot);
    const { stdout } = await execFileAsync(process.execPath, [
      path.join(genesisCommandShimDirectory(), "genesis"), "hook", "session"
    ], { cwd: projectRoot, env: { ...process.env,
      GENESIS_HOST_CONTEXT_RESOLVER: vibe64HostContextResolverPath(),
      GENESIS_HOST_CONTEXT_RESOLVER_DATA: JSON.stringify({ registryPath: registry.registryPath }),
      GENESIS_HOST_CONTEXT_INPUT: JSON.stringify({ session_id: "test-session" })
    } });
    assert.equal(stdout, "", "the managed Genesis hook yields to the native system lane");
    return vibe64ConversationInstructions({ workdir: projectRoot, promptContext: { scope: "session", conversationKind, session } });
  } finally { await registry.close(); }
}

test("the Genesis boundary composes source-owned collaboration once with Vibe64 session context", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });
    const initial = await inspectGenesisCollaboration({ projectRoot });
    await setGenesisCollaboration({
      experience: "expert",
      explanationStyle: "conclusions",
      projectRoot,
      requirements: "- Use Australian English.",
      responseLength: "very_short",
      tone: "direct"
    });
    const output = await sessionHook({
      conversationKind: "temporary",
      projectRoot,
      session: {
        managedDatabaseRefresh: true,
        managedEnvironment: true,
        managedGit: true,
        managedPreview: true
      }
    });

    assert.equal(initial.contract, "genesis.collaboration.v1");
    assert.match(output, /Be direct, calm, and matter-of-fact\./u);
    assert.match(output, /Assume the user is an expert/u);
    assert.match(output, /Use very short sentences/u);
    assert.match(output, /including progress updates and final responses/u);
    assert.match(output, /Use Australian English\./u);
    assert.match(output, /temporary conversation in the selected session worktree/u);
    assert.match(output, /vibe64-helper env set/u);
    assert.match(output, /to follow `APP_ENV` \(`vibe64-helper spec deployment`\): logged in `development` and `test`; in `staging`, email and SMS only to `STAGING_EMAIL_TO` and `STAGING_SMS_TO`/u);
    assert.match(output, /never decide it from `NODE_ENV`, which only picks optimised builds/u);
    assert.match(output, /Vibe64 gives this session `development` and the host gives a deployment its own/u);
    assert.match(output, /vibe64-helper database refresh/u);
    assert.match(output, /vibe64-helper spec managed-git/u);
    assert.match(output, /which earlier work is confirmed complete/u);
    assert.match(output, /commandSubmitted=false/u);
    assert.match(output, /Separate recorded facts from hypotheses/u);
    assert.doesNotMatch(output, /do not edit files or run state-changing commands|only for inspection/u);
  });
});

test("Genesis accepts fully enabled main and temporary instructions with maximum host guidance", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });
    const hostGuidance = "é".repeat(3072); // 6144 UTF-8 bytes: the most a host may give (promptContext.js)
    for (const conversationKind of ["main", "temporary"]) {
      // Genesis's own answer, whole: its fallback also carries the host guidance, so neither may happen unseen.
      const cuts = [];
      const output = await vibe64ConversationInstructions({
        workdir: projectRoot,
        promptContext: { scope: "session", conversationKind, hostGuidance,
          session: { managedDatabaseRefresh: true, managedEnvironment: true, managedGit: true, managedPreview: true } }
      }, { onGenesisUnavailable: (error) => { throw error; }, onHostGuidanceCut: (warning) => cuts.push(warning) });
      assert.deepEqual(cuts, []);
      assert.ok(output.includes(hostGuidance));
      assert.match(output, /vibe64-helper session message-project/u);
      assert.match(output, /\[--session <id-or-name>\]/u);
      assert.match(output, /Reply to the exact source session/u);
      assert.match(output, /Without --session, the pinned\/selected session receives it/u);
      assert.match(output, /first run `vibe64-helper session list-project <project>`/u);
      assert.match(output, /If exactly one other active session is listed, use it; ask only when several could be meant/u);
      // 2026-11-28: an AI stuck on a database lock it couldn't clear asked for help in a file nobody read, three times.
      // 2026-12-01: the AI raises a problem the host may turn into a ticket, tells the person and carries on.
      assert.match(output, /outside your reach and you can't fix it yourself \(the platform, a managed service such as the project's database server, access you don't have\), raise a problem with `vibe64-helper raise-problem "<title>" "<what's wrong, what you tried, what you need>"` instead of waiting or guessing, and tell the person in your reply what you raised and where it went; then keep working on whatever you can\./u);
      assert.match(output, /You are not told of replies, and each raise is a new problem\. Where nothing hosts this editor, nothing is sent: tell the person what is wrong and what you need\./u);
      assert.doesNotMatch(output, /vibe64-helper need-/u);
      // 2026-11-30: a private value the main chat's AI needs is asked for on a card, never in the chat; a temporary
      // chat is never told where a given value is, so it doesn't ask.
      const secretLine = /Never ask for a password, token or key in the chat: `vibe64-helper secret ask NAME --label "what it is for"` asks the person on a card, and you are told the file that holds it \(`vibe64-helper secret --help`\)\./u;
      if (conversationKind === "main") assert.match(output, secretLine);
      else assert.doesNotMatch(output, secretLine);
      // Both chats update a session that is behind before building on its old code; only the main chat, while
      // automatic save is on, saves its own finished stages, and tells the sessions it works with.
      assert.match(output, /When `repository\.updateFirst` says this session is behind, update it with `vibe64-helper session update` before building on the old code, at a point where you can deal with a conflict\./u);
      // A shell tool's own time limit (often 2 minutes) must not leave the AI unsure whether Update finished.
      assert.match(output, /Update can take several minutes, so give the command a long time limit \(up to 30 minutes\); if your tool stops it early, Update carries on: read `vibe64-helper session status --json` until `repository\.updateFirst\.reason` is no longer `running`\./u);
      assert.match(output, /If it does, stop your other work and resolve them first, as it explains, or, if you can't now, leave them \(Update leaves a repository with clashing files unchanged\) and tell the person\./u);
      assert.match(output, /run `vibe64-helper preview restart --wait` when it says Preview still runs the old code\. Update never saves\./u);
      // Newer saved versions on main come in only through Update, which keeps unsaved work; the AI offers no merge of
      // its own and names a session only as Vibe64 names it.
      assert.match(output, /Newer saved versions on main come in only through Update, which keeps unsaved work: never merge, pull or rebase them in yourself, or offer the person a merge\. Name the session that saved one only as Vibe64 names it, never from the commits\./u);
      if (conversationKind === "main") {
        assert.match(output, /While your turn's instructions say Vibe64 saves the work automatically, save each finished and checked stage of a plan, or a finished piece of work, with `vibe64-helper session save` \(never mid-edit; a long time limit, as for Update\), after `vibe64-helper session update` when `repository\.updateFirst` says this session is behind\./u);
        assert.match(output, /Once it saves, tell the sessions you are working with \(`vibe64-helper session message-project`\) to run `vibe64-helper session update`\. With automatic save off it refuses: leave Save to the person\./u);
      } else {
        assert.match(output, /A temporary chat never saves: `vibe64-helper session save` refuses here, so leave Save to the person\./u);
        assert.doesNotMatch(output, /save each finished and checked stage/u);
      }
    }
  });
});

test("Vibe64 uses configured beginner detail for main and temporary task progress", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });
    await setGenesisCollaboration({
      experience: "beginner",
      explanationStyle: "teaching",
      projectRoot,
      responseLength: "detailed"
    });
    for (const conversationKind of ["main", "temporary"]) {
      const output = await sessionHook({
        conversationKind,
        projectRoot,
        session: {
          managedDatabaseRefresh: false,
          managedEnvironment: false,
          managedGit: false,
          managedPreview: false
        }
      });
      assert.match(output, /Assume the user is new to software development/u);
      assert.match(output, /Give thorough, structured explanations/u);
      assert.match(output, /teaching-oriented way/u);
      assert.match(output, /including progress updates and final responses/u);
      assert.doesNotMatch(output, /Keep interim progress updates brief/u);
    }
  });
});

test("the host resolver maps one provider session to the normalized Vibe64 driver input", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    const registryPath = path.join(projectRoot, "context-registry.json");
    const promptContext = {
      conversationKind: "main",
      scope: "session",
      session: {
        managedDatabaseRefresh: true,
        managedEnvironment: true,
        managedGit: true,
        managedPreview: true
      }
    };
    await writeFile(registryPath, `${JSON.stringify({
      sessions: [{
        promptContext,
        upstreamSessionId: "provider-session-1",
        workdir: projectRoot
      }]
    })}\n`, "utf8");

    assert.deepEqual(await vibe64DriverInputFromRegistry({
      data: { registryPath },
      providerSessionId: "provider-session-1",
      scope: "session"
    }), promptContext);
    assert.equal(await vibe64DriverInputFromRegistry({
      data: { registryPath },
      providerSessionId: "provider-session-1",
      scope: "turn"
    }), null);
    assert.equal(await vibe64DriverInputFromRegistry({
      data: { registryPath },
      providerSessionId: "missing-provider-session",
      scope: "turn"
    }), null);
    const request = { data: { registryPath }, providerSessionId: "provider-session-1", scope: "session" };
    await assert.rejects(vibe64DriverInputFromRegistry(request, { workdir: path.join(projectRoot, "another-project") }), /different project directory/);
    assert.deepEqual(await vibe64DriverInputFromRegistry({ ...request, providerSessionId: "native-child", parentSessionIds: [request.providerSessionId] }, { workdir: projectRoot }), promptContext);
    await assert.rejects(vibe64DriverInputFromRegistry({ ...request, parentSessionIds: "invalid" }), /Invalid native conversation ancestry/);
    await writeFile(registryPath, "{}");
    await assert.rejects(vibe64DriverInputFromRegistry(request), /ownership registry is invalid/);
  });
});

test("the exact Genesis boundary inspects and selects source-owned engineering profiles", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });
    await writeFile(
      path.join(projectRoot, "genesis", "engineering.md"),
      "# Engineering approach\n\n## Profile\n\n- `focused.v1`\n\n## Project requirements\n\n- Preserve offline support.\n",
      "utf8"
    );

    const initial = await inspectGenesisEngineering({ projectRoot });
    const selected = await setGenesisEngineeringProfile({
      profile: "durable.v1",
      projectRoot
    });
    const updated = await inspectGenesisEngineering({ projectRoot });

    assert.equal(initial.contract, "genesis.engineering.v1");
    assert.equal(initial.profile.id, "focused.v1");
    assert.deepEqual(initial.profiles.map((profile) => profile.id), [
      "focused.v1",
      "durable.v1",
      "high-assurance.v1"
    ]);
    assert.equal(selected.contract, "genesis.engineering.v1");
    assert.equal(selected.profile.id, "durable.v1");
    assert.equal(updated.profile.id, "durable.v1");
    assert.match(updated.requirements, /Preserve offline support/u);
  });
});

test("Vibe64 interprets setup from the pinned Stack package and owns the opaque Outputs contract", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });
    await addGenesisStack({
      pieces: ["jskit"],
      projectRoot
    });
    assert.match(
      await readFile(path.join(projectRoot, "genesis", "stack.md"), "utf8"),
      /## Stack packages\n- `genesis-stack`/u
    );

    const waitingSetup = await inspectVibe64WorkspaceSetup({
      environment: {},
      projectRoot
    });
    assert.equal(waitingSetup.status, "unconfigured");
    assert.equal(waitingSetup.diagnostics[0].code, "VIBE64_WORKSPACE_SETUP_WAITING");

    await writeFile(path.join(projectRoot, "package.json"), "{}\n", "utf8");
    const stackPath = path.join(projectRoot, "genesis", "stack.md");
    const stack = await readFile(stackPath, "utf8");
    const outputsStart = stack.indexOf("## Outputs\n");
    const outputsEnd = stack.indexOf("\n## ", outputsStart + 1);
    assert.notEqual(outputsStart, -1);
    assert.notEqual(outputsEnd, -1);
    await writeFile(
      stackPath,
      `${stack.slice(0, outputsStart)}## Outputs\n\n### Target \`app\`: Run app\n\n- Default.\n- Mode: \`interactive\`\n- Runtimes: \`nodejs\`\n- Run \`Develop\`: \`npm\` \`run\` \`develop\`\n\n#### Presentation\n\n- Kind: \`web\`\n- Ready when: \`GET\` \`/api/health\` returns \`200\`\n${stack.slice(outputsEnd)}`,
      "utf8"
    );
    const setup = await inspectVibe64WorkspaceSetup({
      environment: {},
      projectRoot
    });
    const outputs = await inspectVibe64Outputs({
      environment: {},
      projectRoot
    });

    assert.equal(setup.status, "ready");
    assert.equal(setup.contract, "vibe64.workspace-setup.v1");
    assert.deepEqual(setup.steps.map((step) => step.argv), [["npm", "install"]]);
    assert.equal(outputs.status, "ready");
    assert.equal(outputs.contract, "vibe64.outputs.v1");
    assert.equal(outputs.targets[0].id, "app");
    assert.deepEqual(outputs.targets[0].runtimeRequirements, ["nodejs"]);
    assert.deepEqual(outputs.targets[0].steps.map((step) => step.argv), [
      ["npm", "run", "develop"]
    ]);
  });
});

// Genesis's "repository" mode reads the top level of the Git worktree around projectRoot; Vibe64's projectRoot is the
// project itself, so one in a folder of a larger repository reads its own Stack, and checks its own paths against it.
test("a project in a folder of a larger repository reads its own Stack, never the repository's", async () => {
  await withTemporaryRoot(async (root) => {
    const repositoryRoot = path.join(root, "repository");
    const projectRoot = path.join(repositoryRoot, "public");
    const outsideRoot = path.join(root, "outside");
    await mkdir(repositoryRoot);
    await initializeGit(repositoryRoot);
    await initializeGenesisProject({ projectRoot: repositoryRoot });
    await cp(path.join(repositoryRoot, "genesis"), path.join(projectRoot, "genesis"), { recursive: true });
    await cp(path.join(repositoryRoot, "genesis"), path.join(outsideRoot, "genesis"), { recursive: true });
    const stack = (setup, server) => ["# Stack", "", "## Components", "", "## Workspace setup", "", setup, "",
      "## Deployment", "", "- Runtimes: `nodejs`", "- Ready when: `GET` `/health` returns `204`",
      `- Serve \`Start\`: \`node\` \`${server}\``, ""].join("\n");
    await writeFile(path.join(repositoryRoot, "genesis/stack.md"), stack(
      "- Prepare `Install the other project` with `nodejs` in `other` when `other/package.json` exists: `npm` `ci`",
      "repository.js"
    ));
    await writeFile(path.join(projectRoot, "genesis/stack.md"), stack(
      "- Prepare `Install dependencies` with `nodejs` when `package.json` exists: `npm` `ci`",
      "project.js"
    ));
    await writeFile(path.join(projectRoot, "package.json"), "{}\n");
    const serverOf = async (options) => (await inspectVibe64Deployment(options)).steps.at(-1).argv;

    const setup = await inspectVibe64WorkspaceSetup({ environment: {}, projectRoot });
    assert.deepEqual(setup.diagnostics, []);
    assert.deepEqual(setup.steps.map((step) => step.argv), [["npm", "ci"]]);
    assert.deepEqual(await serverOf({ projectRoot }), ["node", "project.js"]);
    assert.deepEqual(await serverOf({ projectRoot, rootMode: "repository" }), ["node", "project.js"]);
    assert.deepEqual(await serverOf({ projectRoot: repositoryRoot }), ["node", "repository.js"]);
    // A folder in no repository at all is still Genesis's to refuse in "repository" mode.
    await assert.rejects(serverOf({ projectRoot: outsideRoot }), { code: "GIT_REPOSITORY_REQUIRED" });
  });
});

test("Vibe64 owns deployment interpretation while Genesis exposes its opaque Stack section", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });

    const environment = await inspectGenesisEnvironment({ projectRoot });
    await writeFile(
      path.join(projectRoot, "genesis", "stack.md"),
      [
        "# Stack",
        "",
        "## Components",
        "",
        "## Deployment",
        "",
        "- Runtimes: `nodejs`",
        "- Ready when: `GET` `/health` returns `204`",
        "- Serve `Start`: `node` `server.js`",
        ""
      ].join("\n"),
      "utf8"
    );
    const deployment = await inspectVibe64Deployment({ projectRoot });

    assert.equal(environment.contract, "genesis.environment.v2");
    assert.equal(deployment.contract, "vibe64.application-deployment.v2");
    assert.equal(deployment.status, "ready");
    assert.equal(deployment.readiness.path, "/health");
    assert.deepEqual(deployment.steps.at(-1).argv, ["node", "server.js"]);
  });
});

test("Outputs in development need the Stack's missing database but not its missing bucket", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });
    const resource = (declaration) => ["```json genesis-resource", JSON.stringify(declaration, null, 2), "```", ""];
    await writeFile(path.join(projectRoot, "genesis", "stack.md"), [
      "# Stack", "", "## Components", "", "## Resources", "",
      ...resource({ id: "database", kind: "postgresql", environmentAlternatives: [{ preferred: true, bindings: { url: "DATABASE_URL" } }] }),
      ...resource({ id: "files", kind: "bucket", environmentAlternatives: [{ preferred: true, bindings: {
        accessKeyId: "FILES_S3_ACCESS_KEY_ID", bucket: "FILES_S3_BUCKET", endpoint: "FILES_S3_ENDPOINT",
        region: "FILES_S3_REGION", secretAccessKey: "FILES_S3_SECRET_ACCESS_KEY"
      } }] }),
      "## Outputs", "",
      "### Target `app`: Run app", "", "- Default.", "- Mode: `interactive`", "- Runtimes: `nodejs`", "- Run `Develop`: `npm` `run` `develop`", "",
      "#### Presentation", "", "- Kind: `web`", "- Ready when: `GET` `/api/health` returns `200`", ""
    ].join("\n"), "utf8");

    // Genesis reports both missing; Outputs, which run in development, keep the database alone.
    const environment = await inspectGenesisEnvironment({ environment: {}, projectRoot });
    assert.deepEqual(environment.diagnostics.map(({ details }) => details.resource), ["database", "files"]);
    const blocked = await inspectVibe64Outputs({ environment: {}, projectRoot });
    assert.equal(blocked.status, "blocked");
    assert.deepEqual(blocked.diagnostics.map(({ details }) => details.resource), ["database"]);
    assert.equal(blocked.targets[0].available, false);
    assert.equal(blocked.targets[0].disabledReason,
      "This app needs its database before Preview can start: set DATABASE_URL in Dash → Dev Env, then press Check again.");

    const ready = await inspectVibe64Outputs({ environment: { DATABASE_URL: "postgres://127.0.0.1/app" }, projectRoot });
    assert.equal(ready.status, "ready");
    assert.deepEqual(ready.diagnostics, []);
    assert.equal(ready.targets[0].available, true);
    assert.deepEqual(ready.resources.map(({ resource }) => resource.kind), ["postgresql", "bucket"]);
  });
});

// Case #219 (dreambuildrun): the Stack binds its secrets store's CA with `allowEmpty`, the workspace's OpenBao is plain
// http and gives none, and the name was left unset, so Genesis's check before Preview started found it missing.
test("a secrets store served without a CA writes the CA name its Stack allows empty as empty, and Preview may start", async () => {
  const bindings = {
    url: "SECRETS_URL", mount: "SECRETS_MOUNT", path: "SECRETS_PATH", roleId: "SECRETS_ROLE_ID", secretId: "SECRETS_SECRET_ID",
    transitMount: "SECRETS_TRANSIT_MOUNT", transitKey: "SECRETS_TRANSIT_KEY", caCertificate: "SECRETS_CA_CERTIFICATE"
  };
  // The managed store's values (managedSecretsResource.js's linkValues): plain http on loopback, so no caCertificate.
  const served = { url: "http://127.0.0.1:22400", mount: "secret", path: "v64-development-0123456789abcdef",
    roleId: "v64-development-0123456789abcdef", secretId: "s".repeat(43), transitMount: "transit",
    transitKey: "v64-development-0123456789abcdef" };
  const pem = "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ2E=\n-----END CERTIFICATE-----\n";
  const contributed = (resources, values) => normalizeResourceEnvironment(resources, {
    contract: RESOURCE_ENVIRONMENT_CONTRACT,
    ok: true,
    prepared: true,
    resourceValues: [{ declaration: { component: resources[0].component, id: "secrets", kind: "secrets" }, values }]
  }, { requireDatabaseTool: false }).environment;
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });
    // dreambuildrun's declaration, as its genesis/stack.md writes it.
    const declared = { id: "secrets", kind: "secrets", environmentAlternatives: [{ bindings, allowEmpty: ["caCertificate"], preferred: true }] };
    await writeFile(path.join(projectRoot, "genesis", "stack.md"), [
      "# Stack", "", "## Components", "", "## Resources", "",
      "```json genesis-resource", JSON.stringify(declared, null, 2), "```", "",
      "## Outputs", "",
      "### Target `app`: Run app", "", "- Default.", "- Mode: `interactive`", "- Runtimes: `nodejs`", "- Run `Develop`: `npm` `run` `develop`", "",
      "#### Presentation", "", "- Kind: `web`", "- Ready when: `GET` `/api/health` returns `200`", ""
    ].join("\n"), "utf8");
    const { resources } = await inspectGenesisEnvironment({ environment: {}, projectRoot });

    const environment = contributed(resources, served);
    assert.equal(environment.SECRETS_CA_CERTIFICATE, "", "written empty, never invented, never left unset");
    assert.equal(environment.SECRETS_URL, served.url);
    const ready = await inspectVibe64Outputs({ environment, projectRoot });
    assert.deepEqual(ready.diagnostics, []);
    assert.equal(ready.status, "ready");
    assert.equal(ready.targets[0].available, true);
    // Genesis's check needs the name present: unset, Preview can't start.
    const { SECRETS_CA_CERTIFICATE: _unset, ...withoutName } = environment;
    const blocked = await inspectVibe64Outputs({ environment: withoutName, projectRoot });
    assert.equal(blocked.targets[0].available, false);
    assert.deepEqual(blocked.diagnostics.map(({ details }) => details.resource), ["secrets"]);

    // A store with its own CA gives its PEM, whole.
    assert.equal(contributed(resources, { ...served, caCertificate: pem }).SECRETS_CA_CERTIFICATE, pem);
    // The declaration as written, before Genesis sorts it, is read the same.
    assert.equal(contributed([{ component: "project", resource: { ...declared, optionalBindings: {} } }], served).SECRETS_CA_CERTIFICATE, "");
    // The older shape, which allows nothing empty (an alternative without allowEmpty): the name stays unset, as before.
    const older = { ...declared, environmentAlternatives: [{ bindings, preferred: true }] };
    assert.equal(Object.hasOwn(contributed([{ component: "project", resource: older }], served), "SECRETS_CA_CERTIFICATE"), false);
  });
});

test("Vibe64 rejects unsafe Deployment content that Genesis deliberately leaves opaque", () => {
  const invalid = [
    ["- Runtimes: `nodejs`", "- Serve `Start`: `npm` `start`"],
    ["- Workdir: `../escape`", "- Ready when: `GET` `/` returns `200`", "- Serve `Start`: `npm` `start`"],
    ["- Runtimes: `nodejs`", "- Ready when: `GET` `/` returns `200`", "- Serve `Start`: `npm start`"],
    ["- Recreate on restore: `../node_modules`", "- Ready when: `GET` `/` returns `200`", "- Prepare `Install`: `npm` `ci`", "- Serve `Start`: `npm` `start`"],
    ["- Recreate on restore: `node_modules`", "- Ready when: `GET` `/` returns `200`", "- Build `Build`: `npm` `run` `build`", "- Serve `Start`: `npm` `start`"],
    ["- Ready when: `GET` `/` returns `200`", "- Serve `Start`: `npm` `start`", "- Build `After start`: `npm` `run` `build`"],
    ["```json vibe64.application-deployment.v1", "{\"version\":1}", "```"]
  ];
  for (const lines of invalid) {
    assert.throws(
      () => parseVibe64DeploymentLines(lines),
      (error) => error?.code === "VIBE64_DEPLOYMENT_INVALID"
    );
  }
});

test("Vibe64 setup and Outputs parse only their canonical Markdown grammar", () => {
  assert.deepEqual(parseVibe64WorkspaceSetupLines([
    "- Prepare `Install` with `nodejs`: `npm` `install`"
  ]), [{
    label: "Install",
    argv: ["npm", "install"],
    runtimeRequirements: ["nodejs"],
    workdir: "."
  }]);

  const outputs = parseVibe64OutputsLines([
    "### Target `app`: Run app",
    "",
    "- Default.",
    "- Mode: `interactive`",
    "- Data: `test`",
    "- Runtimes: `nodejs`",
    "- Run `Develop`: `npm` `run` `develop`",
    "",
    "#### Presentation",
    "",
    "- Kind: `web`",
    "- Ready when: `GET` `/health` returns `200`",
    "",
    "#### Preview identity",
    "",
    "- Command: `tools/preview-identity`",
    "- Protocol: `vibe64.preview-identity.command.v1`",
    "- Identity types: `email`",
    "- Runtimes: `nodejs`"
  ]);
  assert.equal(outputs.targets[0].steps[0].role, "run");
  assert.equal(outputs.targets[0].presentation.kind, "web");
  assert.equal(outputs.targets[0].dataMode, "test");
  assert.equal(outputs.targets[0].previewIdentity.protocol, "vibe64.preview-identity.command.v1");

  assert.throws(
    () => parseVibe64WorkspaceSetupLines([
      "```json vibe64.workspace-setup.v1",
      "{\"version\":1}",
      "```"
    ]),
    (error) => error?.code === "VIBE64_WORKSPACE_SETUP_INVALID"
  );
  assert.throws(
    () => parseVibe64OutputsLines([
      "```json vibe64.outputs.v1",
      "{\"version\":1}",
      "```"
    ]),
    (error) => error?.code === "VIBE64_OUTPUTS_INVALID"
  );
});

test("Outputs Preview identity is the one validator of the preview identity command contract", () => {
  const target = (identityLines) => [
    "### Target `app`: Run app",
    "",
    "- Default.",
    "- Mode: `interactive`",
    "- Runtimes: `nodejs`",
    "- Run `Develop`: `npm` `run` `develop`",
    "",
    "#### Presentation",
    "",
    "- Kind: `web`",
    "- Ready when: `GET` `/health` returns `200`",
    "",
    "#### Preview identity",
    "",
    "- Command: `tools/preview-identity`",
    "- Protocol: `vibe64.preview-identity.command.v1`",
    "- Identity types: `email`",
    ...identityLines
  ];
  assert.deepEqual(parseVibe64OutputsLines(target([
    "- Enabled environment: `APP_PREVIEW_IDENTITY_ENABLED`",
    "- Secret environment: `APP_PREVIEW_IDENTITY_SECRET`"
  ])).targets[0].previewIdentity, {
    command: ["tools/preview-identity"],
    environment: {
      enabled: "APP_PREVIEW_IDENTITY_ENABLED",
      secret: "APP_PREVIEW_IDENTITY_SECRET"
    },
    identityTypes: ["email"],
    protocol: "vibe64.preview-identity.command.v1",
    runtimes: [],
    timeoutMs: 10_000
  });
  for (const [lines, message] of [
    [["- Enabled environment: `APP_ID`", "- Secret environment: `APP_ID`"], /must differ/u],
    [["- Secret environment: `PATH`"], /environment name `PATH` is reserved by Vibe64 \(.*PATH.*\)\. Choose another name\./u],
    [["- Secret environment: `XDG_RUNTIME_DIR`"], /environment name `XDG_RUNTIME_DIR` is reserved: names starting with XDG_ belong to Vibe64\./u],
    [["- Enabled environment: `app_enabled`"], /enabled environment name `app_enabled` must use uppercase letters, digits and _/u],
    [["- Timeout ms: `30001`"], /from 1 through 30000/u],
    [["- Timeout ms: `0`"], /from 1 through 30000/u]
  ]) {
    assert.throws(() => parseVibe64OutputsLines(target(lines)), message);
  }
  assert.throws(
    () => parseVibe64OutputsLines(target([]).map((line) => (
      line === "- Command: `tools/preview-identity`" ? "- Command: `node` `tools/preview-identity.mjs`" : line
    ))),
    /literal app-owned project-relative executable/u
  );
});

test("Vibe64 executes the materialized JSKIT Deployment declaration exactly", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });
    await addGenesisStack({ pieces: ["jskit"], projectRoot });

    const deployment = await inspectVibe64Deployment({ projectRoot });

    assert.equal(deployment.contract, "vibe64.application-deployment.v2");
    assert.equal(deployment.source, "project");
    assert.deepEqual(deployment.artifact, { disposablePaths: ["node_modules"] });
    assert.deepEqual(deployment.steps.map(({ role, argv }) => ({ role, argv })), [
      { role: "prepare", argv: ["npm", "ci"] },
      { role: "build", argv: ["npm", "run", "build"] },
      // The project declares production mode on its own Serve step; Vibe64 never sets it.
      { role: "serve", argv: ["env", "NODE_ENV=production", "npm", "start"] }
    ]);
    assert.deepEqual(deployment.readiness, {
      kind: "http",
      method: "GET",
      path: "/api/health",
      status: 200
    });
  });
});

test("the exact Genesis boundary exposes the portable derived-artifact contract", () => {
  const result = inspectGenesisDerivedArtifacts();

  assert.equal(result.contract, "genesis.derived-artifacts.v1");
  assert.deepEqual(GENESIS_DERIVED_ARTIFACT_PATHS, [
    ".genesis/machine-city.json",
    ".genesis/program-city.json",
    ".genesis/call-web.json"
  ]);
  assert.equal(GENESIS_CALL_WEB_PATH, ".genesis/call-web.json");
  assert.deepEqual(
    result.artifacts.map((artifact) => artifact.recreator),
    ["index-codebase", "index-codebase", "index-codebase"]
  );
});

test("a blank initialized project stays in Genesis onboarding before ordinary work", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });

    const rendered = await renderGenesisPrompt({
      environment: process.env,
      action: {
        promptId: "conversation"
      },
      input: {
        conversationRequest: "Build a book catalogue."
      },
      projectRoot
    });

    assert.equal(rendered.context.genesis, true);
    assert.equal(rendered.context.requestedTask, "work");
    assert.equal(rendered.context.task, "start");
    assert.match(rendered.prompt, /Build a book catalogue\./u);
    assert.match(rendered.prompt, /"projectKind": "new"/u);
    assert.match(rendered.prompt, /"availableStackPieces": \[/u);
    assert.match(rendered.prompt, /"id": "jskit"/u);
    assert.match(rendered.prompt, /"id": "jskit-mysql"/u);
    assert.doesNotMatch(rendered.prompt, /"id": "vue"/u);
    for (const id of ["django-postgresql", "jskit-postgresql", "postgresql", "rails-postgresql", "spring-boot-postgresql"]) {
      assert.doesNotMatch(rendered.prompt, new RegExp(`"id": "${id}"`, "u"), id);
    }
    assert.match(
      rendered.prompt,
      /being built, who or what will use or invoke it, and the first observable\s+useful outcome/u
    );
    assert.match(rendered.prompt, /A Stack choice is not product intent/u);
    assert.match(rendered.prompt, /offer only relevant technology choices/u);
    assert.match(rendered.prompt, /Never silently select one/u);
    assert.match(rendered.prompt, /On confirmation, run\s+the Genesis `stack add <piece\.\.\.>` operation/u);
    assert.doesNotMatch(rendered.prompt, /VIBE64 NEW-PROJECT OPENING/u);
    assert.doesNotMatch(rendered.prompt, /explicit Vibe64 host default/u);
    assert.doesNotMatch(rendered.prompt, /COLLABORATION APPROACH|ENGINEERING APPROACH/u);
  });
});

test("Vibe64 uses the current bounded opening and component-scoped Stack guidance", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });
    await writeFile(
      path.join(projectRoot, "genesis", "blueprint.md"),
      "# Blueprint\n\nPeople manage an existing application.\n",
      "utf8"
    );
    await addGenesisStack({ pieces: ["jskit", "vue"], projectRoot });
    await writeFile(path.join(projectRoot, "app.js"), "export const app = true;\n", "utf8");

    const opening = await renderGenesisPrompt({
      environment: process.env,
      action: {
        genesisTask: "start"
      },
      input: {
        conversationRequest: "Continue the existing work."
      },
      projectRoot
    });

    assert.equal(opening.context.genesis, true);
    assert.equal(opening.context.task, "start");
    assert.match(opening.prompt, /"projectKind": "existing"/u);
    assert.match(opening.prompt, /"moduleCount": 0/u);
    assert.doesNotMatch(opening.prompt, /"availableStackPieces"/u);
    assert.match(opening.prompt, /run the Genesis `context <relevant-path\.\.\.>`\s+operation/u);
    assert.match(opening.prompt, /### `jskit`/u);
    assert.match(opening.prompt, /### `vue`/u);
    assert.match(opening.prompt, /https:\/\/vuejs\.org\//u);

    const rendered = await renderGenesisPrompt({
      environment: process.env,
      input: {
        conversationRequest: "Continue the existing work."
      },
      projectRoot
    });

    assert.equal(rendered.context.genesis, true);
    assert.equal(rendered.context.task, "work");
    assert.match(rendered.prompt, /Continue the existing work\./u);
    assert.match(rendered.prompt, /SELECTED STACK GUIDANCE/u);

    const commit = "a".repeat(40);
    const deslop = await renderGenesisPrompt({
      environment: process.env,
      action: {
        genesisTask: "deslop"
      },
      input: {
        request: `Deslop commit ${commit}.`
      },
      projectRoot
    });

    assert.equal(deslop.context.task, "deslop");
    assert.match(deslop.prompt, new RegExp(`Deslop commit ${commit}\\.`, "u"));
    assert.match(deslop.prompt, /explicit commit.*takes precedence/su);
    // From Genesis 1.12 a dirty worktree is allowed by what Deslop does with it: it takes its own changes from the
    // task's history, not the whole dirty diff, keeps the rest and the staging, and leaves its cleanup uncommitted.
    assert.match(deslop.prompt, /Your own changes come from task and edit history, not the whole dirty diff;[\s\S]*?Preserve unrelated edits and existing staging\.\s+Without a PASS RUN, leave the cleanup uncommitted for review\./u);
    assert.doesNotMatch(deslop.prompt, /Require a clean worktree/u);
    assert.match(deslop.prompt, /SELECTED STACK CLEANUP GUIDANCE/u);
    assert.match(deslop.prompt, /For every affected JSKIT screen/u);

    const ownChanges = await renderGenesisPrompt({
      environment: process.env,
      action: { genesisTask: "deslop" },
      input: { request: "Deslop" },
      projectRoot
    });
    assert.match(ownChanges.prompt, /select your own changes for the current task across preceding turns/u);
    assert.match(ownChanges.prompt, /committed or uncommitted/u);

    // The UI pass's scope is its request, as Deslop's commit range is.
    for (const request of [
      "Run the UI pass on the changes the current task made.",
      "Run the UI pass on this section of the app: the bookings pages.",
      "Run the UI pass on the whole app."
    ]) {
      const uiPass = await renderGenesisPrompt({
        environment: process.env,
        action: { genesisTask: "ui-pass" },
        input: { request },
        projectRoot
      });
      assert.equal(uiPass.context.requestedTask, "ui-pass");
      assert.equal(uiPass.context.task, "ui-pass");
      assert.equal(uiPass.originalPrompt, request);
      assert.ok(uiPass.prompt.includes(request), request);
      assert.match(uiPass.prompt, /SELECTED STACK UI PASS GUIDANCE/u);
    }
  });
});

test("Genesis owns the opening conversation for an existing uninitialized project", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await writeFile(path.join(projectRoot, "app.js"), "export const answer = 42;\n", "utf8");

    const rendered = await renderGenesisPrompt({
      environment: process.env,
      input: {
        conversationRequest: "Change the answer."
      },
      projectRoot
    });

    assert.equal(rendered.context.genesis, true);
    assert.equal(rendered.context.requestedTask, "work");
    assert.equal(rendered.context.task, "start");
    assert.match(rendered.prompt, /"projectKind": "existing-uninitialized"/u);
    assert.match(
      rendered.prompt,
      /Recommend preparing the project for guided editing/u
    );
    assert.match(rendered.prompt, /Do not require the person to know Genesis terminology/u);
    assert.match(rendered.prompt, /Otherwise, run it when they approve/u);
    await assert.rejects(
      () => readFile(path.join(projectRoot, "genesis", "blueprint.md"), "utf8"),
      { code: "ENOENT" }
    );
  });
});

test("a task Vibe64 chose itself goes as written in a project without a Blueprint", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await writeFile(path.join(projectRoot, "app.js"), "export const answer = 42;\n", "utf8");
    const finishing = "Automatic review: Check the preceding implementation against my request.";
    // An automatic finishing turn's review is not turned into the opening that prepares the project.
    const rendered = await renderGenesisPrompt({
      environment: process.env,
      action: { genesisTask: "review" },
      input: { request: finishing, automaticGenesisTask: true },
      projectRoot
    });
    assert.deepEqual(rendered, { prompt: finishing });
    // The same task asked for by the person still opens with preparing the project.
    const asked = await renderGenesisPrompt({ environment: process.env, action: { genesisTask: "review" }, input: { request: finishing }, projectRoot });
    assert.equal(asked.context.task, "start");
  });
});

test("a project file Genesis cannot read sends the request as written", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });
    const stackPath = path.join(projectRoot, "genesis/stack.md");
    const stack = await readFile(stackPath, "utf8");
    await writeFile(stackPath, `${stack.trimEnd()}\n\n## Verification\n\n- Verify \`changed\`: \`npm\` \`run\` \`test:changed\` (while working)\n`);
    const request = "Why does the project not start?";
    assert.deepEqual(await renderGenesisPrompt({ environment: process.env, input: { conversationRequest: request }, projectRoot }),
      { prompt: request });
    await writeFile(stackPath, stack);
    await writeFile(path.join(projectRoot, "genesis/engineering.md"), "Notes without an engineering profile.\n");
    const review = "Review the latest change.";
    assert.deepEqual(await renderGenesisPrompt({ environment: process.env, action: { genesisTask: "review" },
      input: { request: review }, projectRoot }), { prompt: review });
  });
});

test("Genesis failing for a reason of its own sends the request as written", async () => {
  await withTemporaryRoot(async (root) => {
    // Genesis cannot read a project that is not there; the message still goes.
    const request = "Why does the project not start?";
    assert.deepEqual(await renderGenesisPrompt({ environment: process.env, input: { conversationRequest: request },
      projectRoot: path.join(root, "missing") }), { prompt: request });
  });
});

test("a genesis-compiler the project declares, even a copy missing a skill, never stops the message", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });
    // The project lists genesis-compiler, and its installed copy here has no UI pass skill; Vibe64's Genesis
    // serves the project all the same.
    const installed = path.join(path.dirname(genesisPackageBinDirectory()), "genesis-compiler");
    const copy = path.join(projectRoot, "node_modules/genesis-compiler");
    await mkdir(copy, { recursive: true });
    await writeFile(path.join(copy, "package.json"), JSON.stringify({ name: "genesis-compiler", version: "0.0.0" }));
    await cp(path.join(installed, "skills"), path.join(copy, "skills"), { recursive: true });
    await rm(path.join(copy, "skills/genesis-ui-pass"), { recursive: true, force: true });
    await writeFile(path.join(projectRoot, "package.json"), JSON.stringify({ devDependencies: { "genesis-compiler": "0.0.0" } }));
    const request = "Hello";
    const { context, prompt } = await renderGenesisPrompt({ environment: process.env, input: { conversationRequest: request }, projectRoot });
    assert.ok(prompt.includes(request), "the message goes");
    assert.equal(context?.genesis, true, "Vibe64's Genesis composed it, whatever copy the project declares");
    assert.equal(context.task, "start");
  });
});

test("Codex execution shims receive the installed Genesis executable exactly once", () => {
  const bin = genesisCommandShimDirectory();
  const first = withGenesisCommandShim(["/managed/git", genesisPackageBinDirectory(), bin]);
  const second = withGenesisCommandShim(first);

  assert.deepEqual(first, ["/managed/git", bin]);
  assert.equal(second.filter((entry) => entry === bin).length, 1);
});

test("Codex thread commands run Vibe64's Genesis without a project dependency", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });
    await writeFile(path.join(projectRoot, "app.js"), "export const answer = 42;\n", "utf8");
    const codexRuntime = codexRuntimeContext({
      env: process.env,
      shimDirs: withGenesisCommandShim(),
      terminalEnv: {
        GENESIS_RESOURCE: "available"
      }
    });

    assert.equal(codexRuntime.ok, true);
    assert.equal(Object.hasOwn(codexRuntime.terminalEnv, "PATH"), false);
    // A plain shell with the command's own PATH: a login shell would read the machine's profile, which may put another
    // `genesis` first.
    const discovery = await execFileAsync("bash", ["-c", "command -v genesis"], {
      cwd: projectRoot,
      env: codexRuntime.terminalProcessEnv
    });
    assert.equal(discovery.stdout.trim(), path.join(genesisCommandShimDirectory(), "genesis"));

    const indexed = await execFileAsync("genesis", ["index", "app.js"], {
      cwd: projectRoot,
      env: codexRuntime.terminalProcessEnv
    });
    assert.match(indexed.stdout, /index: ready/u);
  });
});

test("the managed Genesis command exposes Vibe64's curated Stack catalog", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });

    const result = await execFileAsync(path.join(genesisCommandShimDirectory(), "genesis"), [
      "stack",
      "add",
      "jskit"
    ], {
      cwd: projectRoot
    });

    assert.match(result.stdout, /stack: updated/u);
    const stack = await readFile(path.join(projectRoot, "genesis", "stack.md"), "utf8");
    assert.match(stack, /- `genesis-stack`/u);
    assert.match(stack, /- `jskit`/u);
    assert.match(stack, /- `nodejs`/u);
  });
});

test("the managed Genesis command migrates a legacy Stack into Vibe64 contracts", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });
    await Promise.all([
      rm(path.join(projectRoot, "genesis", "version")),
      writeFile(
        path.join(projectRoot, "genesis", "stack.md"),
        "# Stack\n\n## Stack packages\n\n- `genesis-stack`\n\n## Components\n\n- `nodejs`\n- `jskit`\n",
        "utf8"
      )
    ]);

    await execFileAsync(path.join(genesisCommandShimDirectory(), "genesis"), [
      "migrate"
    ], {
      cwd: projectRoot
    });

    assert.equal(await readFile(path.join(projectRoot, "genesis", "version"), "utf8"), "3\n");
    assert.match(
      await readFile(path.join(projectRoot, "genesis", "collaboration.md"), "utf8"),
      /# Collaboration approach/u
    );
    const stack = await readFile(path.join(projectRoot, "genesis", "stack.md"), "utf8");
    assert.match(stack, /## Workspace setup/u);
    assert.match(stack, /## Outputs/u);
    assert.match(stack, /## Verification/u);
  });
});

test("the temporary onboarding gate preserves the installed PostgreSQL Stack piece", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await initializeGit(projectRoot);
    await initializeGenesisProject({ projectRoot });

    const result = await execFileAsync(path.join(genesisCommandShimDirectory(), "genesis"), [
      "stack",
      "add",
      "jskit-postgresql"
    ], {
      cwd: projectRoot
    });

    assert.match(result.stdout, /stack: updated/u);
    const stack = await readFile(path.join(projectRoot, "genesis", "stack.md"), "utf8");
    assert.match(stack, /- `jskit-postgresql`/u);
    assert.match(stack, /- `postgresql`/u);
  });
});

test("already-loaded older OpenCode turn adapters skip the compiler when the host disables the lane", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    const loader = path.join(projectRoot, "no-compiler.mjs");
    await writeFile(loader, `import { registerHooks } from "node:module";
      registerHooks({ resolve(specifier, context, next) {
        if (specifier.startsWith("genesis-compiler")) throw new Error("The disabled hook loaded the compiler.");
        return next(specifier, context);
      } });`);
    const result = await execFileAsync(process.execPath, [
      "--import", loader, path.join(genesisCommandShimDirectory(), "genesis"),
      "hook", "turn", "--project-root", projectRoot
    ], { cwd: projectRoot, env: {
      ...process.env, GENESIS_TURN_CONTEXT_ENABLED: "0",
      VIBE64_OPENCODE_SESSION_ENV_REGISTRY: "/unavailable-registry"
    } });
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
  });
});


test("a retired Learning registry context is refused like any other unsupported driver scope", async () => {
  // Learning v2 retired the Main lesson teacher and its native learning
  // instructions; a registry row that still names that scope is refused.
  await withTemporaryRoot(async projectRoot => {
    const registryPath = path.join(projectRoot, "learning-context-registry.json");
    const request = { data: { registryPath }, providerSessionId: "learning-native", scope: "session" };
    await writeFile(registryPath, JSON.stringify({ sessions: [{ upstreamSessionId: "learning-native", workdir: projectRoot,
      promptContext: { scope: "learning", instructions: "Teach the saved learner." }, conversation: { nativeTools: false } }] }));
    await assert.rejects(vibe64DriverInputFromRegistry(request, { workdir: projectRoot }), /supports session and ephemeral scopes only/);
  });
});
