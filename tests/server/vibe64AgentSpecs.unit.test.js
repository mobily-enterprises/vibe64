import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { __testables as agentSpecCliTestables, runAgentSpecCli } from "../../server/lib/agentSpecCli.js";
import { DEPLOYMENT_ENTRY_FORMS, parseVibe64DeploymentLines } from "../../packages/vibe64-genesis/src/server/applicationDeployment.js";
import { __testables as architectureInspectionTestables, ARCHITECTURE_INSPECTOR_FIELDS } from "../../packages/vibe64-genesis/src/server/architectureInspection.js";
import { __testables as architectureLayoutTestables } from "../../packages/vibe64-genesis/src/server/architectureLayout.js";
import {
  CONNECTED_DEVELOPMENT_ENTRY_FORMS,
  vibe64ConnectedDevelopmentInspection
} from "../../packages/vibe64-genesis/src/server/connectedDevelopment.js";
import { parseVibe64IntegrationSetupLines } from "../../packages/vibe64-genesis/src/server/integrationSetup.js";
import {
  BROWSER_SUITES_ENTRY_FORMS,
  parseVibe64BrowserSuitesLines
} from "../../packages/vibe64-genesis/src/server/browserSuites.js";
import { OUTPUTS_ENTRY_FORMS, parseVibe64OutputsLines } from "../../packages/vibe64-genesis/src/server/outputs.js";
import { PACKAGING_ENTRY_FORMS, parseVibe64PackagingLines } from "../../packages/vibe64-genesis/src/server/packaging.js";
import { parseVibe64ProjectServicesLines } from "../../packages/vibe64-genesis/src/server/projectServices.js";
import {
  VIBE64_RESOURCE_ESTIMATE_FIELDS,
  parseVibe64ResourceEstimatesLines
} from "../../packages/vibe64-genesis/src/server/resourceEstimates.js";
import { __testables as stackOperationTestables } from "../../packages/vibe64-genesis/src/server/stackOperation.js";
import { STAGING_DATA_ENTRY_FORMS, parseVibe64StagingDataLines } from "../../packages/vibe64-genesis/src/server/stagingData.js";
import { parseVibe64TestFilesLines } from "../../packages/vibe64-genesis/src/server/testFiles.js";
import { parseVibe64WorkspaceSetupLines } from "../../packages/vibe64-genesis/src/server/workspaceSetup.js";
import { MEMOBOT_DEPLOYMENT_LINES } from "../fixtures/deploymentServices.js";
import { VIBE64_SOURCE_EDITOR_AGENT_SPECS } from "../../packages/vibe64-source-editor/src/server/agentSpecs.js";
import { PREVIEW_APPLICATION_IDENTITY_LIMIT } from "../../packages/vibe64-core/src/server/previewAuth.js";
import {
  VIBE64_BROWSER_SUITE_RULES,
  VIBE64_DATABASE_DIAGRAM_RULES,
  VIBE64_MANAGED_GIT_RULES,
  vibe64Driver
} from "../../packages/vibe64-genesis/src/server/promptContext.js";
import { __testables as previewIdentityCommandTestables } from "../../packages/vibe64-terminals/src/server/previewIdentityCommand.js";

const { VIBE64_AGENT_SPECS } = agentSpecCliTestables;
const { parseVibe64ArchitectureInspectionLines } = architectureInspectionTestables;
const { parseVibe64ArchitectureLayoutLines } = architectureLayoutTestables;
const { SPEC_BY_ERROR_CODE } = stackOperationTestables;
const { normalizePreviewIdentityCommandResponse } = previewIdentityCommandTestables;

// Each Stack section spec's printed example must parse with its real parser.
const SECTION_PARSERS = {
  "workspace-setup": (lines) => parseVibe64WorkspaceSetupLines(lines),
  outputs: (lines) => parseVibe64OutputsLines(lines),
  deployment: (lines) => parseVibe64DeploymentLines(lines),
  packaging: (lines) => parseVibe64PackagingLines(lines),
  "resource-estimates": (lines) => parseVibe64ResourceEstimatesLines(lines, {
    targets: [{ id: "app", mode: "interactive" }],
    hasWorkspaceSetup: true
  }),
  "connected-development": (lines) => {
    const inspection = vibe64ConnectedDevelopmentInspection({ status: "ready", lines });
    assert.equal(inspection.status, "ready");
    return inspection;
  },
  "project-services": (lines) => parseVibe64ProjectServicesLines(lines),
  "integration-setup": (lines) => parseVibe64IntegrationSetupLines(lines),
  "staging-data": (lines) => parseVibe64StagingDataLines(lines),
  "test-files": (lines) => parseVibe64TestFilesLines(lines),
  "architecture-inspection": (lines) => parseVibe64ArchitectureInspectionLines(lines),
  "architecture-layout": (lines) => parseVibe64ArchitectureLayoutLines(lines),
  "browser-suites": (lines) => parseVibe64BrowserSuitesLines(lines)
};

async function cli(args) {
  const out = [];
  const err = [];
  const code = await runAgentSpecCli(args, { write: (text) => out.push(text), writeError: (text) => err.push(text) });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

function fencedBlocks(text, language) {
  return [...text.matchAll(new RegExp(`\`\`\`${language}\\n([\\s\\S]*?)\\n\`\`\``, "gu"))].map((match) => match[1]);
}

test("spec lists every contract, prints one by name and rejects unknown names", async () => {
  const names = VIBE64_AGENT_SPECS.map(({ name }) => name);
  assert.equal(new Set(names).size, names.length);
  for (const args of [[], ["--help"], ["-h"]]) {
    const listed = await cli(args);
    assert.equal(listed.code, 0);
    for (const name of names) assert.match(listed.stdout, new RegExp(`^  ${name} +\\S`, "mu"));
  }
  for (const name of names) {
    const printed = await cli([name]);
    assert.equal(printed.code, 0, name);
    assert.ok(printed.stdout.trim().startsWith("#"), name);
  }
  for (const args of [["unknown"], ["outputs", "extra"]]) {
    const unknown = await cli(args);
    assert.equal(unknown.code, 2);
    assert.equal(unknown.stdout, "");
    assert.match(unknown.stderr, /Unknown Vibe64 spec/u);
    assert.match(unknown.stderr, / {2}workspace-setup +Workspace setup/u);
  }
  for (const name of ["integration-setup-command", "integration-payments-laravel", "training-content"]) {
    assert.ok((await cli([name])).stdout.length > 1000, name);
  }
});

// The integration setup spec sent agents to its Google Ads guide by a link to a file the spec command did not serve.
test("every guide a served integration spec links to is served too", async () => {
  const docs = new URL("../../packages/vibe64-source-editor/docs/", import.meta.url);
  const served = await Promise.all(VIBE64_AGENT_SPECS.map(({ text }) => text()));
  const linked = new Set();
  for (const { text } of VIBE64_SOURCE_EDITOR_AGENT_SPECS) {
    for (const [, file] of (await text()).matchAll(/\]\(([\w.-]+\.md)(?:#[^)]*)?\)/gu)) linked.add(file);
  }
  assert.ok(linked.size > 0);
  for (const file of linked) {
    const guide = await readFile(new URL(file, docs), "utf8");
    assert.ok(served.includes(guide), `${file} is linked from a served spec but is not served`);
  }
});

test("every Stack section spec example parses with its real parser", async () => {
  const sectionSpecs = VIBE64_AGENT_SPECS.filter(({ section }) => section);
  assert.deepEqual(sectionSpecs.map(({ name }) => name).sort(), Object.keys(SECTION_PARSERS).sort());
  for (const spec of sectionSpecs) {
    const examples = fencedBlocks((await cli([spec.name])).stdout, "markdown");
    assert.ok(examples.length > 0, spec.name);
    for (const example of examples) {
      const [heading, ...lines] = example.split("\n");
      assert.equal(heading, `## ${spec.section}`);
      assert.ok(SECTION_PARSERS[spec.name](lines), spec.name);
    }
  }
});

test("printed entry forms are the parsers' own tables, and unknown entries list them", async () => {
  const outputs = (await cli(["outputs"])).stdout;
  for (const form of Object.values(OUTPUTS_ENTRY_FORMS).flat()) assert.ok(outputs.includes(form), form);
  assert.throws(
    () => parseVibe64OutputsLines(["### Target `app`: App", "- Mode: `interactive`", "#### Preview identity", "- Owner: `x`"]),
    (error) => OUTPUTS_ENTRY_FORMS.previewIdentity.every((form) => error.message.includes(form))
  );
  const deployment = (await cli(["deployment"])).stdout;
  for (const form of DEPLOYMENT_ENTRY_FORMS) assert.ok(deployment.includes(form), form);
  assert.throws(
    () => parseVibe64DeploymentLines(["- Restart `x`: `y`"]),
    (error) => DEPLOYMENT_ENTRY_FORMS.every((form) => error.message.includes(form))
  );
  const packaging = (await cli(["packaging"])).stdout;
  for (const form of PACKAGING_ENTRY_FORMS) assert.ok(packaging.includes(form), form);
  assert.throws(
    () => parseVibe64PackagingLines(["### Package `x`: X", "- Signing key: `k`"]),
    (error) => PACKAGING_ENTRY_FORMS.every((form) => error.message.includes(form))
  );
  const stagingData = (await cli(["staging-data"])).stdout;
  for (const form of Object.values(STAGING_DATA_ENTRY_FORMS).flat()) assert.ok(stagingData.includes(form), form);
  assert.throws(
    () => parseVibe64StagingDataLines(["- Database: `database`", "- Mode: own copy, empty", "- Owner: `x`"]),
    (error) => STAGING_DATA_ENTRY_FORMS.section.every((form) => error.message.includes(form))
  );
  const suites = (await cli(["browser-suites"])).stdout;
  for (const form of BROWSER_SUITES_ENTRY_FORMS) assert.ok(suites.includes(form), form);
  assert.throws(
    () => parseVibe64BrowserSuitesLines(["### Suite `e2e`: E2E", "- Owner: `x`"]),
    (error) => BROWSER_SUITES_ENTRY_FORMS.every((form) => error.message.includes(form))
  );
  const connected = (await cli(["connected-development"])).stdout;
  for (const form of CONNECTED_DEVELOPMENT_ENTRY_FORMS) assert.ok(connected.includes(form), form);
  const estimates = (await cli(["resource-estimates"])).stdout;
  for (const field of VIBE64_RESOURCE_ESTIMATE_FIELDS.keys()) assert.ok(estimates.includes(`- ${field}: `), field);
  const inspection = (await cli(["architecture-inspection"])).stdout;
  for (const field of Object.keys(ARCHITECTURE_INSPECTOR_FIELDS)) assert.ok(inspection.includes(`- ${field}: `), field);
  const identities = (await cli(["preview-identities"])).stdout;
  assert.match(identities, new RegExp(`At most ${PREVIEW_APPLICATION_IDENTITY_LIMIT} entries`, "u"));
  assert.match(identities, /vibe64-helper preview identities save < identities\.json/u);
  assert.match(identities, /Never create application accounts or change roles/u);
  assert.match(identities, /lists each skipped entry under `invalidIdentities`/u);
  assert.match(identities, /an invalid one is refused, naming it and the reason/u);
});

test("the Staging data spec has an assistant read the project's own Staging data first and finish an imported copy its scripts chose", async () => {
  const spec = (await cli(["staging-data"])).stdout;
  assert.match(spec, /Before proposing or changing a Staging data mode, read what the project already has: its `## Staging data` section, its own export or import scripts, and the files in the Project Dropzone's `staging-data` folder\./u);
  assert.match(spec, /A project with its own export and import scripts has chosen an imported copy: finish that one \(its `- Import:` line\) and propose no other mode unless the person asks\./u);
});

test("the Workspace setup spec gives every step a lasting setup cache, Stack-neutral, with its rules and one example per ecosystem", async () => {
  const spec = (await cli(["workspace-setup"])).stdout;
  assert.match(spec, /Every step gets `VIBE64_SETUP_CACHE_DIR`, a folder of this project's own that outlives the working copy and every Staging release, on a filesystem where programs may run\./u);
  assert.match(spec, /A step may keep downloads, package-manager caches \(npm, composer, pip, cargo…\) and built tools there, keyed by their exact versions or input hashes; it must check what it finds before using it, write each entry atomically, and work when the folder is empty: Vibe64 may empty it between runs, never during one\./u);
  assert.match(spec, /Never keep secrets or project data in it\. A release must not depend on it at run time: link or copy what it needs into the working copy\./u);
  for (const example of [/npm_config_cache=\$VIBE64_SETUP_CACHE_DIR\/npm/u, /COMPOSER_CACHE_DIR=\$VIBE64_SETUP_CACHE_DIR\/composer/u,
    /PIP_CACHE_DIR=\$VIBE64_SETUP_CACHE_DIR\/pip/u, /CARGO_HOME=\$VIBE64_SETUP_CACHE_DIR\/cargo/u,
    /\$VIBE64_SETUP_CACHE_DIR\/tools\/<name>-<sha256 of its inputs>/u]) {
    assert.match(spec, example);
  }
  assert.doesNotMatch(spec, /JSKIT|jskit/u, "the contract names no Stack");
});

test("the Deployment spec states the APP_ENV contract and keeps Prepare and Build free of the database", async () => {
  const deployment = (await cli(["deployment"])).stdout;
  assert.match(deployment, /The host gives every step `APP_ENV`, the environment it deploys to: `staging` or `production`\./u);
  assert.match(deployment, /No step, Generated secret or Setup code sets it, nor `SIDE_EFFECTS`, which `APP_ENV` replaced\./u);
  assert.match(deployment, /reads `APP_ENV` through one helper of the application's, never `NODE_ENV`, which only picks optimised builds and library modes/u);
  assert.match(deployment, /`development` and `test`: no email, SMS, push notification, webhook or connector write leaves the application/u);
  assert.match(deployment, /`staging`: email goes only to `STAGING_EMAIL_TO` and SMS only to `STAGING_SMS_TO`, and each is logged instead when its variable is unset/u);
  assert.match(deployment, /`production`: everything is real\./u);
  assert.match(deployment, /Nor does one set `STAGING_REACHES_REAL_PEOPLE`, which a host gives a Staging only while the project's owner marks that real people use it\./u);
  assert.match(deployment, /When the host also gives `STAGING_REACHES_REAL_PEOPLE=true` \(real people use that Staging\), email and SMS go to the people they are for instead, and everything else stays as `staging` has it/u);
  assert.match(deployment, /Vibe64 runs a session's commands and Preview with `development`, and automated test runs use `test`\./u);
  assert.match(deployment, /Read it when the application runs, never at build time\./u);
  assert.doesNotMatch(deployment, /Test copy|SIDE_EFFECTS ===/u);
  assert.match(deployment, /Prepare and Build never need the database or another managed service/u);
});

// Every name a service's Reaches or Setting is refused for: the host's own settings, its instance facts and SIDE_EFFECTS.
const SERVICE_REFUSED_SETTINGS = Object.freeze(["APP_ENV", "HOST", "PORT", "APP_PUBLIC_URL", "TRUSTED_PROXIES",
  "STAGING_REACHES_REAL_PEOPLE", "APP_REDIRECT_HOSTS", "SIDE_EFFECTS", "V64_COMPUTERS"]);

test("the Deployment spec names every setting a service's Reaches or Setting is refused for", async () => {
  const deployment = (await cli(["deployment"])).stdout;
  const rule = deployment.match(/No Reaches or Setting names [^\n]*/u)?.[0] || "";
  const setting = MEMOBOT_DEPLOYMENT_LINES.findIndex((line) => line.startsWith("- Setting `MEMOBOT_COMPUTERS_AGENT`"));
  for (const name of SERVICE_REFUSED_SETTINGS) {
    const lines = MEMOBOT_DEPLOYMENT_LINES.with(setting, `- Setting \`${name}\`: \`1\``);
    assert.throws(() => parseVibe64DeploymentLines(lines), { code: "VIBE64_DEPLOYMENT_INVALID" }, name);
    const named = name.startsWith("V64_") ? "any `V64_` name" : `\`${name}\``;
    assert.ok(rule.includes(named), `the spec's rule names ${named}: ${rule}`);
  }
});

test("the Deployment spec gives a host's production mode to Serve only and lets the project's own value win", async () => {
  const deployment = (await cli(["deployment"])).stdout;
  assert.match(deployment, /A host may also give Serve, and only Serve, its runtime's conventional production setting/u);
  assert.match(deployment, /a value the project sets itself, on the Serve step or in that Env, wins/u);
  assert.match(deployment, /declare it on the Serve step/u);
  assert.match(deployment, /skip the build tools/u);
  assert.match(deployment, /- Generated secrets: `NAME`\.\.\./u);
  assert.match(deployment, /never replaces a value someone set/u);
  assert.match(deployment, /- Setup code: `NAME`\n/u);
  assert.match(deployment, /Setup code names the one secret of that environment the application asks for when its first account registers on its empty database/u);
  assert.match(deployment, /shows its value only to the project owner; it is never printed, logged or given to an assistant/u);
  assert.match(deployment, /- Sandbox allows: `fuse` `gvisor`\n/u);
  assert.match(deployment, /- Packages: `package`\.\.\.\n/u);
  assert.match(deployment, /A host that builds the app's machine from a package collection installs exactly these/u);
  assert.match(deployment, /A host grants an allowance only where its owner permits it/u);
  assert.match(deployment, /An assistant never adds or changes this line on its own; it explains the failure and asks the person\./u);
  assert.match(deployment, /goes in one script per hosting environment, `scripts\/hosting\/<host>\.sh`, which the `HOSTING_SCRIPT` environment variable names and the Prepare step runs/u);
  assert.match(deployment, /It never works around Vibe64's rules: what Vibe64 provides, such as a runtime or a sandbox allowance, is declared in this section, never installed/u);
  assert.doesNotMatch(deployment, /hosted/u, "the public spec describes no hosting service");
  const [example] = fencedBlocks(deployment, "markdown");
  const serve = parseVibe64DeploymentLines(example.split("\n").slice(1)).steps.at(-1);
  assert.deepEqual(serve.argv, ["env", "NODE_ENV=production", "node", "server.js"]);
  assert.doesNotMatch(example.split("\n").filter((line) => !line.startsWith("- Serve ")).join("\n"), /NODE_ENV/u);
});

// Each rule the always-loaded guidance carries whole is one text that its spec also lists as a bullet: a spec read alone
// is complete, and the two never say different things.
function assertOneText(rules, spec, everything) {
  for (const rule of Object.values(rules).flat()) {
    assert.ok(spec.includes(`- ${rule}\n`), `the spec lists "${rule.slice(0, 60)}" as a bullet`);
    assert.ok(everything.includes(rule), `the always-loaded guidance carries "${rule.slice(0, 60)}"`);
  }
}

// The browser-suite and managed-Git rules moved out of the always-loaded guidance into these specs on 27 Nov 2026, only
// to keep room under Genesis's bound; on 30 Nov 2026 the owner chose richer guidance over squeezing it, so they are
// back in the guidance, word for word as the specs list them, and the specs keep them with the rest.
test("the session guidance carries the browser-suite and managed-Git rules whole, as the browser-tests and managed-git specs list them", async () => {
  const everything = vibe64Driver({ conversationKind: "main", scope: "session", session: {
    managedDatabaseRefresh: true, managedEnvironment: true, managedGit: true, managedPreview: true, managedPages: true
  } });
  const browser = (await cli(["browser-tests"])).stdout;
  assert.match(everything, /Before you write, change or run a browser suite, read `vibe64-helper spec browser-tests`/u);
  assert.match(everything, /Tests that write never use the person's development target\./u);
  for (const required of [
    "vibe64-helper preview targets --json", "vibe64-helper playwright --target", "npm-run <script>",
    "restores the previous Preview", "application must verify the server's actual test database",
    "preview-identity command must use the same database", "Never spoof safety checks",
    "add one through the project's existing Outputs contract", "external-effect controls are missing",
    "Each such target is a test server the project declares", "the project's own Run command and disposable data",
    "points `PLAYWRIGHT_BASE_URL` at it", "Specs create the data they need in fixtures",
    "tests that write never use the person's development target",
    "starts again on the current tree before the run",
    "on an unchanged tree (ignored files don't count) the next run reuses it",
    "every run's output names the tree it tested",
    "Pin `@playwright/test` exactly to the `platformVersion` that `vibe64-helper playwright readiness` reports",
    "pass `process.env.PLAYWRIGHT_STORAGE_STATE` unchanged to `use.storageState`", "that is a host defect",
    "Batch related browser tests in one managed suite", "Never kill test/Preview PIDs or change locks",
    "vibe64-helper playwright cancel <run-id>", "Keep test output small", "Do not rerun for output or reread unchanged logs"
  ]) assert.ok(browser.includes(required), required);
  for (const kept of ["Pin `@playwright/test`", "Batch related browser tests", "Keep test output small", "A target name is not proof"]) {
    assert.ok(everything.includes(kept), `${kept} is in the always-loaded guidance as well as the spec`);
  }
  assertOneText(VIBE64_BROWSER_SUITE_RULES, browser, everything);
  const git = (await cli(["managed-git"])).stdout;
  assert.match(everything, /`vibe64-helper spec managed-git` lists these Git and gh rules, and a failed command's own output names it\./u);
  assertOneText(VIBE64_MANAGED_GIT_RULES, git, everything);
  for (const pattern of [
    /which requested action failed, which earlier work is confirmed complete, what remains undone or unconfirmed, and the next safe action/u,
    /failure stage, execution budget and execution reference/u,
    /does not establish invalid authentication, exhausted AI quota, a GitHub outage or a suspension problem/u,
    /Separate recorded facts from hypotheses; say the cause is unknown/u,
    /Recommend reconnection only when the reported error explicitly calls for it/u,
    /commandSubmitted=false, the requested Git\/GitHub action was not attempted/u,
    /read-only check.*before repeating any write/u,
    /Never claim that a comment was posted or not posted/u,
    /If verification is unavailable, report the outcome as unknown and stop/u,
    /use authenticated managed `gh api` with the original attachment URL/u,
    /an unauthenticated 404 does not prove a private attachment is missing/u,
    /`--config-env`, `--exec-path`, `--upload-pack`, signing, submodule recursion/u
  ]) {
    assert.match(git, pattern);
    assert.match(everything, pattern);
  }
});

// The Database view's diagrams: a turn tidies the main ERD or writes data-overview.json when asked, or when a schema
// change meets a source that has that file. Their rules moved into a spec the guidance named (30 Nov 2026), only to make
// room under Genesis's bound for the rule that a Genesis pass's checklist is the plan it runs in; the owner chose richer
// guidance over squeezing it that day, so they are back in the guidance, as the spec lists them.
test("the session guidance carries every ERD and Data overview rule whole, as the database-diagrams spec lists them", async () => {
  const everything = vibe64Driver({ conversationKind: "main", scope: "session", session: {
    managedDatabaseRefresh: true, managedEnvironment: true, managedGit: true, managedPreview: true, managedPages: true
  } });
  assert.match(everything, /After a database migration or schema change, run `vibe64-helper database refresh` once/u);
  const { code, stdout: diagrams } = await cli(["database-diagrams"]);
  assert.equal(code, 0);
  for (const required of [
    "run `vibe64-helper database erd --json` for table rectangles, pins, routed connections and metrics",
    "send a revision-checked batch of table moves on stdin to `vibe64-helper database erd apply --json`",
    "it changes only diagram presentation", "Inspect the resulting paths before claiming improvement",
    "When the project source has data-overview.json, maintain its main actors and explicit supporting-table groups as the schema changes",
    "Use `vibe64-helper database overview --json` for the current schema, grouping, coverage and exact format instructions",
    "Preserve authored groupings, classify new tables, fix renamed/removed references, and check coverage afterward",
    "When asked to create a Data overview, use the same command and relevant application source; no one-hop membership rule applies",
    "Never invent foreign keys or cardinalities"
  ]) {
    assert.ok(diagrams.includes(required), required);
    assert.ok(everything.includes(required), `${required} is in the always-loaded guidance too`);
  }
  assertOneText(VIBE64_DATABASE_DIAGRAM_RULES, diagrams, everything);
});

// A project's browser suite tests the code Staging and Production run: its Data test target serves the production build,
// built once and reused while its sources are unchanged, one app server per worker. A test target that ran a development
// server tested other code, slower, and an agent that read "use the development server for routine checks" offered one.
test("a Data test target serves the production build, never a development server, in both specs, the guide and the Program", async () => {
  const outputs = (await cli(["outputs"])).stdout;
  const browser = (await cli(["browser-tests"])).stdout;
  const guide = await readFile(new URL("../../docs/managed-browser-tests.md", import.meta.url), "utf8");
  const program = await readFile(new URL("../../genesis/program/preview/managed-application.md", import.meta.url), "utf8");
  // The rule's words, wrapped however each text wraps its lines.
  const rule = new RegExp(("serves the application's production build, never a development server: built once per tree and " +
    "reused while a digest of its sources is unchanged, one app server per worker").split(" ").join("\\s+"), "u");
  for (const [name, text] of Object.entries({ outputs, browser, guide, program })) assert.match(text, rule, name);
  for (const [name, text] of Object.entries({ outputs, browser, guide })) assert.match(text, /jskit\s+browser-test-server/u, name);
  const [example] = fencedBlocks(outputs, "markdown");
  const testTarget = example.split("\n### ").find((target) => target.includes("- Data: `test`"));
  assert.match(testTarget, /- Run `[^`]+`: `node_modules\/\.bin\/jskit` `browser-test-server` `\{host\}` `\{port\}` `\{workers\}`/u);
  assert.doesNotMatch(guide, /Use the development server for routine checks/u);
  assert.doesNotMatch(program, /production builds are separate from\s+ordinary browser checks/u);
});

// What a check gets, wherever a host runs it, and how a project declares its whole suite: a project whose whole run
// listed its browser suite (test:e2e:list) in place of running it, pinned its budgets and bound TEST_DB_NAMES had nothing
// that told it otherwise. The session guidance names the spec before Verification or a test setup changes, and says
// where a helper agent's worktree goes: an agent whose helpers worked in worktrees outside the source (28 Nov) ran all
// their database tests on the session's one set of test databases, though its host sends checks from inside the
// source to machines with databases of their own.
test("the checks spec says what a check gets and that the declared Verification is the whole suite, part by part", async () => {
  const everything = vibe64Driver({ conversationKind: "main", scope: "session", session: {
    managedDatabaseRefresh: true, managedEnvironment: true, managedGit: true, managedPreview: true, managedPages: true
  } });
  assert.match(everything, /Before you change the Stack's Verification or Test files, or how tests are set up, read `vibe64-helper spec checks`/u);
  assert.match(everything,
    /A helper agent's worktree goes inside the source, in a folder Git ignores \(`\.worktrees\/<name>`\), not in TMPDIR, so the host runs its checks as the source's \(same spec\)\./u);
  const { code, stdout: checks } = await cli(["checks"]);
  assert.equal(code, 0);
  for (const required of [
    "possibly at another absolute path: never hard-code one", "`node_modules/.cache`",
    "Prepare steps run again only when their inputs change", "Declare each step's inputs",
    "`V64_TEST_CONCURRENCY`", "`PLAYWRIGHT_WORKERS`", "set by the host, never by the project", "`APP_ENV=development`",
    "`V64_TEST_MAX_FAILURES=20`", "never a check of named files", "Playwright `maxFailures`",
    "the names the Stack declares", "`TEST_DB_NAME`", "`BROWSER_TEST_DB_NAME`", "`testDatabase` and `browserTestDatabase`",
    "never gets administrator credentials", "with more test workers than that, JSKIT runs that many database files at once",
    "Declare every part of the project's checks as its own `- Verify` entry",
    "A part missing from Verification is a part no whole run covers", "The declared Verification is the whole suite",
    "never a listing", "owns its databases, ports and output folder", "never pin a worker or concurrency count",
    "its 10 slowest files",
    "A check run from a worktree inside the session's source gets that worktree's tree",
    "sends one there only from the source or a worktree inside it", "which every such run shares",
    "`git worktree add .worktrees/<name>` after adding `/.worktrees/` to the source's `.git/info/exclude`",
    "Save records a worktree Git doesn't ignore as an embedded repository", "never from a worktree in `TMPDIR`",
    "so helpers' database tests run side by side",
    "the first `Files of` entry one of whose patterns matches the file", "`## Test files` entry",
    "never make a test command need Vibe64"
  ]) assert.ok(checks.includes(required), required);
  assert.doesNotMatch(checks, /hosted|O[n]line|\/vibe64\/trees/u, "the public spec describes no hosting service");
});

test("the Preview identity protocol examples satisfy the real response validation", async () => {
  const spec = (await cli(["preview-identity-command"])).stdout;
  assert.match(spec, /runManagedPreviewIdentityCommand\(\{ env: process\.env, protocol: "vibe64\.preview-identity\.command\.v1", localHostnames: \[/u,
    "a JSKIT application passes its environment, since JSKIT reads none on its own");
  const [request, ...responses] = fencedBlocks(spec, "json").map((block) => JSON.parse(block));
  assert.equal(responses.length, 2);
  assert.equal(request.subject.kind, "selector");
  const [accepted, rejected] = responses.map((response) => normalizePreviewIdentityCommandResponse(response, {
    operation: request.operation,
    requestId: request.requestId
  }));
  assert.equal(accepted.ok, true);
  assert.equal(accepted.identity.email, "admin@example.com");
  assert.equal(rejected.ok, false);
  assert.equal(rejected.statusCode, 404);
});

test("every Vibe64 section error points to its listed spec, including wrapped errors", () => {
  const names = new Set(VIBE64_AGENT_SPECS.map(({ name }) => name));
  for (const name of Object.values(SPEC_BY_ERROR_CODE)) assert.ok(names.has(name), name);
  const invalid = {
    "workspace-setup": () => parseVibe64WorkspaceSetupLines(["- Run `x`"]),
    outputs: () => parseVibe64OutputsLines(["- Mode: `interactive`"]),
    deployment: () => parseVibe64DeploymentLines(["- Unknown."]),
    packaging: () => parseVibe64PackagingLines(["- Packer: `npm`"]),
    "resource-estimates": () => parseVibe64ResourceEstimatesLines(["- Typical MiB: `1`"]),
    "connected-development": () => vibe64ConnectedDevelopmentInspection({
      status: "ready",
      lines: ["- Sources file: `sources.json`", "- Verify `Check` with `node js`: `npm` `test`"]
    }),
    "project-services": () => parseVibe64ProjectServicesLines(["- Run `x`"]),
    "integration-setup": () => parseVibe64IntegrationSetupLines(["- Run `x`"]),
    "staging-data": () => parseVibe64StagingDataLines(["- Run `x`"]),
    "test-files": () => parseVibe64TestFilesLines(["- Run `x`"]),
    "architecture-inspection": () => parseVibe64ArchitectureInspectionLines(["- Runtime: `nodejs`"]),
    "architecture-layout": () => parseVibe64ArchitectureLayoutLines(["- Kind: `layer`"]),
    "browser-suites": () => parseVibe64BrowserSuitesLines(["- Run: `pytest`"])
  };
  for (const [name, parse] of Object.entries(invalid)) {
    assert.throws(parse, (error) => error.message.endsWith(` Exact grammar: vibe64-helper spec ${name}.`)
      && error.message.split("Exact grammar").length === 2, name);
  }
});
