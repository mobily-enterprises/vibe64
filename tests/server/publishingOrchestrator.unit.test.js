// The local release flow with real project state (targets, history,
// confirmations) and stand-ins for Git, builds and destinations: one confirmed
// plan builds each package once and fans out to every target, a failing target
// leaves the release partial, confirming the same plan again finishes only what
// is left, and history records everything the person confirmed.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { vibe64PackagingInspection } from "../../packages/vibe64-genesis/src/server/packaging.js";
import { createConfirmationService } from "../../packages/vibe64-publishing/src/server/confirmationService.js";
import { createReleaseOrchestrator } from "../../packages/vibe64-publishing/src/server/releaseOrchestrator.js";
import { __testables, changelogSection } from "../../packages/vibe64-publishing/src/server/releaseRecords.js";
import { createReleaseHistoryStore } from "../../packages/vibe64-publishing/src/server/state/releaseHistoryStore.js";
import { createTargetsStore } from "../../packages/vibe64-publishing/src/server/state/targetsStore.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

const { outputExcerpt } = __testables;

const COMMIT = "c".repeat(40);
const PERSON = { kind: "person", id: "ada" };
const PACKAGING = vibe64PackagingInspection({
  environment: { stackHash: "sha256:s", environmentDefaults: [] },
  section: { status: "ready", stackHash: "sha256:s", lines: [
    "### Package `sdk`: Notes SDK",
    "- Packer: `npm`",
    "- Version from: `package.json`",
    "### Package `py`: Notes for Python",
    "- Packer: `python-dist`",
    "- Build `Build`: `python` `-m` `build`",
    "- Output: `dist`",
    "- Version from: `pyproject.toml`"
  ] }
});

const EXTERNAL_PACKAGING = vibe64PackagingInspection({
  environment: { stackHash: "sha256:s", environmentDefaults: [] },
  section: { status: "ready", stackHash: "sha256:s", lines: [
    "### Package `sdk`: Notes SDK",
    "- Packer: `npm`",
    "- Version from: `package.json`",
    "### Package `ext`: Notes plugin",
    "- Packer: `npm`",
    "- Version from: `external`"
  ] }
});

// The session's current versions, and the refusals the real writer's prepareReleaseChange makes for a package.
const SESSION_VERSIONS = { sdk: "1.2.0", py: "1.2.0", ext: "2.0.0" };
function refusedChange({ entry, version }) {
  if (entry.versionFrom === "external") {
    return Object.assign(new Error(`Package ${entry.id} takes its version from its own release tool.`), { code: "VIBE64_PUBLISH_VERSION_EXTERNAL" });
  }
  const [next, current] = [version, SESSION_VERSIONS[entry.id]].map((value) => value.split(".").map(Number));
  const order = next.map((part, index) => part - current[index]).find((difference) => difference !== 0) ?? 0;
  return order > 0 ? null : Object.assign(new Error(`Version ${version} must be newer than the current ${SESSION_VERSIONS[entry.id]}.`), {
    code: "VIBE64_PUBLISH_PREPARE_VERSION_NOT_NEWER"
  });
}

const APP_PACKAGING = vibe64PackagingInspection({
  environment: { stackHash: "sha256:s", environmentDefaults: [] },
  section: { status: "ready", stackHash: "sha256:s", lines: [
    "### Package `web`: Notes web",
    "- Packer: `web-bundle`",
    "- Build `Build`: `npm` `run` `build`",
    "- Output: `dist`",
    "### Package `app`: Notes",
    "- Packer: `capacitor`",
    "- Content: package `web`",
    "- Platforms: `android`",
    "- Id: `com.example.notes`",
    "- Name: `Notes`",
    "- Icon: `icon.png`",
    "- Version from: `package.json`"
  ] }
});

async function fixture(t, { savedPackaging = null, failing = new Set(), failingBuilds = new Set(), verification = "passed", app = false, external = false, publishGate = null, keyStatus = { exists: true, unlocked: true, entries: [], recoveryKit: null } } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-publishing-orchestrator-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtimeRoot = path.join(root, "publishing");
  const calls = { builds: [], publishes: [], tags: [], pushes: [], dryRuns: [], versionCodes: [], prepared: [], savedReads: [], checkouts: [], prunes: [] };
  const baseline = {
    supported: true, mode: "local_source", repositoryRoot: path.join(root, "project"), branch: "main",
    baselineRef: "refs/heads/main", upstreamRef: "refs/remotes/origin/main", commit: COMMIT, saved: true, pushed: true,
    remote: { name: "origin", url: "https://github.com/ada/notes.git", githubRepository: "ada/notes" }, message: ""
  };
  const repository = {
    baseline: async () => baseline,
    readRelease: async (_root, commit) => {
      calls.savedReads.push(commit);
      if (savedPackaging) return { packaging: savedPackaging, versions: {} };
      if (external) return { packaging: EXTERNAL_PACKAGING, versions: { sdk: "1.2.0", ext: "2.0.0" } };
      return app ? { packaging: APP_PACKAGING, versions: { app: "1.2.0" } } : { packaging: PACKAGING, versions: { sdk: "1.2.0", py: "1.2.0" } };
    },
    existingTags: async () => [],
    subjectsSince: async () => ["Add offline drafts", "Release 1.1.0"],
    withCheckout: async (_root, commit, operation) => { calls.checkouts.push(commit); return operation(root); },
    fileAtCommit: async () => "# Changelog\n\n## 1.2.0 - 2026-10-23\n\n- Offline drafts.\n\n## 1.1.0 - 2026-10-01\n\n- First.\n",
    createTags: async (_facts, { tags }) => { calls.tags.push(...tags); return { created: tags, existing: [] }; },
    pushTags: async (_facts, tags) => { calls.pushes.push(...tags); return { pushed: tags }; }
  };
  const credentials = {
    facts: async ({ targets }) => Object.fromEntries(targets.map((target) => [target.id, target.account ? { ok: true, verified: true } : { ok: false, message: `${target.id} has no account` }])),
    dryRun: async ({ target }) => { calls.dryRuns.push(target.id); return { alreadyPublished: false, files: [{ path: "index.js", size: 10 }], destination: target.destination }; },
    publish: async ({ target, version, artifacts, previous }) => {
      calls.publishes.push({ id: target.id, account: target.account, version, digest: artifacts.digest, previous: previous?.status || null, tag: target.tag, notes: target.notes });
      if (publishGate) await publishGate;
      if (failing.has(target.id)) throw Object.assign(new Error(`${target.id} registry said no`), { code: "VIBE64_PUBLISH_UPLOAD_FAILED", details: { output: `HTTPError: 403 Forbidden from ${os.homedir()}/upload` } });
      return { target: target.id, version, checksum: `sha256:${target.id}`, status: "proven", alreadyPublished: false, proof: { integrity: `sha512-${target.id}`, token: "never-shown" } };
    },
    safeReport: (report) => ({ alreadyPublished: report.alreadyPublished, files: report.files }),
    safeOutcome: ({ status, version, checksum, alreadyPublished, proof }) => ({ status, version, checksum, alreadyPublished, proof: { integrity: proof.integrity } })
  };
  const packaging = {
    androidTemplate: { id: "vibe64.capacitor-android.v2", capacitor: "9.0.0", buildTools: "36.0.0" },
    gatherAndroidSourceFacts: async () => null,
    gatherAndroidToolchainFacts: async () => ({ java: null, androidSdk: false }),
    pruneResultStore: async (input) => { calls.prunes.push(input); },
    buildPackage: async ({ packageId, version, planHash, versionCode }) => {
      calls.builds.push(packageId);
      if (versionCode) calls.versionCodes.push(versionCode);
      if (failingBuilds.has(packageId)) throw Object.assign(new Error("Build failed with exit code 1."), { code: "VIBE64_PUBLISH_BUILD_FAILED" });
      return { artifacts: { digest: `sha256:${packageId}-${version}`, manifest: { planHash, files: [{ path: `${packageId}-${version}.tgz`, size: 100, sha256: `sha256:${packageId}` }] }, reused: false } };
    }
  };
  const targets = createTargetsStore({ runtimeRoot });
  const history = createReleaseHistoryStore({ runtimeRoot, logger: silentLogger });
  const confirmations = createConfirmationService({ runtimeRoot });
  const orchestrator = createReleaseOrchestrator({
    projectRuntimeRoot: root,
    resultStore: path.join(runtimeRoot, "results"),
    targets,
    history,
    confirmations,
    keys: { status: async () => keyStatus },
    toolchains: { status: async () => ({ java: { ready: false } }), androidToolchains: async () => null, registryTools: async () => ({}) },
    repository,
    verification: { status: async (commit) => ({ commit, status: verification }) },
    credentials,
    logger: silentLogger,
    sourceWriter: { check: async ({ packages }) => {
      for (const change of packages) {
        const refusal = refusedChange(change);
        if (refusal) throw refusal;
      }
    }, prepareAndWrite: async ({ entry, version }) => {
      const refusal = refusedChange({ entry, version });
      if (refusal) throw refusal;
      calls.prepared.push(`${entry.id}@${version}`);
      return { package: entry.id, previousVersion: "1.1.0", version, files: [{ path: "package.json" }, { path: "CHANGELOG.md" }] };
    } },
    packaging,
    baseEnvironment: {}
  });
  if (app) {
    await targets.add({ destination: "github-releases", package: "app", channel: "latest", account: "github-main", settings: { repository: "ada/notes" } });
  } else {
    await targets.add({ destination: "npm", package: "sdk", channel: "latest", account: "npm-main", settings: { registry: "http://127.0.0.1:4873/" } });
    await targets.add({ destination: "github-releases", package: "sdk", channel: "latest", account: "github-main", settings: { repository: "ada/notes" } });
    await targets.add({ destination: "pypi", package: "py", account: "pypi-main", settings: { repository: "http://127.0.0.1:8080/", index: "http://127.0.0.1:8080/simple/" } });
  }
  return { orchestrator, history, targets, confirmations, calls, runtimeRoot, baseline };
}

test("a plan refused for a saved Packaging section with problems names its problem, and one with no packages asks for one", async (t) => {
  const inspection = (section) => vibe64PackagingInspection({ environment: { stackHash: "sha256:s", environmentDefaults: [] }, section: { stackHash: "sha256:s", ...section } });
  const diagnostics = [{ message: "Package `sdk` has no Packer line." }, { message: "Package `py` names no Output." }];
  const blocked = await fixture(t, { savedPackaging: inspection({ status: "blocked", lines: [], diagnostics }) });
  await assert.rejects(blocked.orchestrator.plan(), {
    code: "vibe64_publishing_packaging_missing",
    message: "The saved Packaging section has a problem: Package `sdk` has no Packer line (and 1 more). Fix it and Save before releasing."
  });
  const empty = await fixture(t, { savedPackaging: inspection({ status: "missing" }) });
  await assert.rejects(empty.orchestrator.plan(), {
    code: "vibe64_publishing_packaging_missing",
    message: "Add a Packaging section and Save it before releasing."
  });
});

// Writing the versions was refused with "Packaging is not ready on the saved project." whatever was wrong.
test("a prepare refused for the saved Packaging says what is wrong with it, a missing one, or why nothing saved can be read", async (t) => {
  const inspection = (section) => vibe64PackagingInspection({ environment: { stackHash: "sha256:s", environmentDefaults: [] }, section: { stackHash: "sha256:s", ...section } });
  const diagnostics = [{ message: "Package `sdk` has no Packer line." }, { message: "Package `py` names no Output." }];
  const input = { sessionId: "s1", versions: { sdk: "1.3.0" }, notes: "x" };
  const blocked = await fixture(t, { savedPackaging: inspection({ status: "blocked", lines: [], diagnostics }) });
  await assert.rejects(blocked.orchestrator.prepareRelease(input), {
    code: "vibe64_publishing_saved_packaging_missing",
    message: "The saved Packaging section has a problem: Package `sdk` has no Packer line (and 1 more). Fix it and Save before releasing."
  });
  const empty = await fixture(t, { savedPackaging: inspection({ status: "missing" }) });
  await assert.rejects(empty.orchestrator.prepareRelease(input), {
    code: "vibe64_publishing_saved_packaging_missing",
    message: "Add a Packaging section and Save it before releasing."
  });
  const unsaved = await fixture(t);
  Object.assign(unsaved.baseline, { supported: false, commit: "", message: "The project has no saved work on main yet." });
  await assert.rejects(unsaved.orchestrator.prepareRelease(input), {
    code: "vibe64_publishing_saved_packaging_missing",
    message: "The project has no saved work on main yet."
  });
  assert.deepEqual([blocked, empty, unsaved].flatMap(({ calls }) => calls.prepared), []);
});

async function confirm(orchestrator, plan, actor = PERSON) {
  const { token } = await orchestrator.openConfirmation({ planHash: plan.planHash, actor });
  const started = await orchestrator.confirmRelease({ planHash: plan.planHash, token, actor });
  await orchestrator.settle(started.releaseId);
  return started;
}

test("one confirmed plan builds each package once, fans out to every target and records the release", async (t) => {
  const { orchestrator, calls, history } = await fixture(t);
  const suggestion = await orchestrator.suggestRelease();
  assert.deepEqual(suggestion.packages.find(({ id }) => id === "sdk").suggestions.map(({ version }) => version), ["1.2.1", "1.3.0", "2.0.0"]);
  assert.equal(suggestion.notes, "- Add offline drafts");
  assert.equal(suggestion.packages.find(({ id }) => id === "sdk").released, false, "the saved version can go out as it is");

  const plan = await orchestrator.plan();
  assert.equal(plan.preflight.ready, true, JSON.stringify(plan.preflight.checks.filter(({ ok }) => !ok)));
  assert.deepEqual(plan.tags, ["py@1.2.0", "sdk@1.2.0"]);
  assert.match(plan.planId, /^[0-9a-f]{4}$/u);

  const started = await confirm(orchestrator, plan);
  assert.equal(started.resumed, false);
  assert.deepEqual(calls.builds.sort(), ["py", "sdk"], "each package builds once even with two targets");
  assert.deepEqual(calls.tags.sort(), ["py@1.2.0", "sdk@1.2.0"]);
  assert.deepEqual(calls.pushes.sort(), ["py@1.2.0", "sdk@1.2.0"]);
  assert.deepEqual(calls.publishes.map(({ id }) => id).sort(), ["py-pypi", "sdk-github-releases", "sdk-npm"]);
  assert.deepEqual(calls.publishes.map(({ account }) => account).sort(), ["github-main", "npm-main", "pypi-main"], "each target signs in with its own account");
  const github = calls.publishes.find(({ id }) => id === "sdk-github-releases");
  assert.equal(github.tag, "sdk@1.2.0");
  assert.equal(github.notes, "- Offline drafts.", "release notes come from the saved CHANGELOG entry");

  const record = await orchestrator.readRelease(started.releaseId);
  assert.equal(record.status, "succeeded");
  assert.equal(record.planHash, plan.planHash);
  assert.equal(record.confirmedBy, "ada");
  assert.deepEqual(record.versions, { py: "1.2.0", sdk: "1.2.0" });
  assert.equal(record.targets["sdk-npm"].proof.integrity, "sha512-sdk-npm");
  assert.ok(record.steps.every(({ status }) => status === "done"), JSON.stringify(record.steps));
  const stored = JSON.parse(await readFile(path.join(history.directory, `${started.releaseId}.json`), "utf8"));
  assert.equal(stored.toolchain.node, process.versions.node);
  assert.deepEqual(Object.keys(stored.packages).sort(), ["py", "sdk"]);
  assert.doesNotMatch(JSON.stringify(stored), /never-shown/u, "history keeps only the safe proof");

  const state = await orchestrator.readState();
  assert.equal(state.targets.find(({ id }) => id === "sdk-npm").latest.version, "1.2.0");
  assert.equal((await orchestrator.suggestRelease()).packages.find(({ id }) => id === "sdk").released, true);
  assert.equal(state.releases[0].id, started.releaseId);
});

// The result store kept every build of every plan for good: nothing removed one.
test("after each run the result store is pruned, keeping the run's builds and those of every release that has not finished", async (t) => {
  const failing = new Set(["py-pypi"]);
  const { orchestrator, calls, runtimeRoot } = await fixture(t, { failing });
  const plan = await orchestrator.plan();
  await confirm(orchestrator, plan);
  const resultStore = path.join(runtimeRoot, "results");
  assert.deepEqual(calls.prunes, [{ resultStore, keep: [plan.planHash, plan.planHash] }], "the partial release is resumed by its plan, so its builds stay");
  failing.clear();
  await confirm(orchestrator, plan);
  assert.deepEqual(calls.prunes.at(-1), { resultStore, keep: [plan.planHash] });
});

test("a failing target leaves the release partial and the same confirmed plan resumes only what is left", async (t) => {
  const failing = new Set(["py-pypi"]);
  const { orchestrator, calls } = await fixture(t, { failing });
  const plan = await orchestrator.plan();
  const first = await confirm(orchestrator, plan);
  const partial = await orchestrator.readRelease(first.releaseId);
  assert.equal(partial.status, "partial");
  assert.equal(partial.targets["py-pypi"].status, "failed");
  assert.match(partial.targets["py-pypi"].error.message, /registry said no/u);
  assert.equal(partial.targets["sdk-npm"].status, "proven");
  const failedLog = (await orchestrator.readLogs(first.releaseId)).log.filter(({ level }) => level === "error").map(({ message }) => message);
  assert.ok(failedLog.some((message) => /py-pypi: py-pypi registry said no/u.test(message)));
  assert.ok(failedLog.includes("HTTPError: 403 Forbidden from ~/upload"), "the tool's own output says why, with home shortened");

  failing.clear();
  calls.publishes.length = 0;
  const again = await confirm(orchestrator, plan);
  assert.equal(again.resumed, true);
  assert.equal(again.releaseId, first.releaseId, "the same release record is finished");
  const resumed = await orchestrator.readRelease(first.releaseId);
  assert.equal(resumed.status, "succeeded");
  assert.deepEqual(
    calls.publishes.map(({ id, previous }) => [id, previous]).sort(),
    [["py-pypi", "failed"], ["sdk-github-releases", "proven"], ["sdk-npm", "proven"]],
    "proven targets are handed their proof so they finish at once"
  );
  assert.equal((await orchestrator.listHistory()).length, 1);
});

test("an unfinished app release keeps its build number, so the same plan resumes; later releases count past all history", async (t) => {
  const failing = new Set(["app-github-releases"]);
  const { orchestrator, calls, history, baseline } = await fixture(t, { failing, app: true });
  const plan = await orchestrator.plan();
  assert.equal(plan.preflight.ready, true, JSON.stringify(plan.preflight.checks.filter(({ ok }) => !ok)));
  assert.deepEqual(plan.packages.map(({ id, buildNumber }) => [id, buildNumber ?? null]), [["web", null], ["app", 1]]);
  const first = await confirm(orchestrator, plan);
  assert.equal((await orchestrator.readRelease(first.releaseId)).status, "failed");

  failing.clear();
  const retry = await orchestrator.plan();
  assert.equal(retry.planHash, plan.planHash, "retrying the unfinished release is the same plan");
  const again = await confirm(orchestrator, retry);
  assert.equal(again.resumed, true);
  assert.equal(again.releaseId, first.releaseId);
  assert.deepEqual(calls.versionCodes, [1, 1], "the retry builds with the same build number");
  assert.equal((await orchestrator.readRelease(first.releaseId)).status, "succeeded");

  for (let index = 0; index < 205; index += 1) await history.create({ kind: "dry-run", savedCommit: baseline.commit, buildNumbers: {}, steps: [], targets: {} });
  baseline.commit = "d".repeat(40);
  const next = await orchestrator.plan();
  assert.equal(next.packages.find(({ id }) => id === "app").buildNumber, 2, "build numbers keep growing however many newer records exist");
});

test("the page and preflight judge a phone install key and its recovery kit the same way", async (t) => {
  const certificateSha256 = "ab".repeat(32);
  // A kit saved after the key was made, but without it.
  const keyStatus = { exists: true, unlocked: true, entries: [{ id: "android-sideload:app", kind: "android-sideload-key", createdAt: "2026-10-23T10:00:00Z" }],
    recoveryKit: { createdAt: "2026-10-23T11:00:00Z", entryIds: [] } };
  const { orchestrator, targets } = await fixture(t, { app: true, keyStatus });
  await targets.add({ destination: "android-sideload", package: "app", settings: { certificateSha256 } });
  const state = await orchestrator.readState();
  const phone = state.targets.find((target) => target.destination === "android-sideload");
  assert.deepEqual(phone.installKey, { entryId: "android-sideload:app", exists: true, coveredByRecoveryKit: false });
  assert.equal(state.keys.entries[0].coveredByRecoveryKit, false);
  const plan = await orchestrator.plan({ targetIds: [phone.id] });
  assert.match(plan.preflight.checks.find(({ id }) => id === "phone-install-key").message, /Download a recovery kit that includes/u);

  keyStatus.recoveryKit.entryIds = ["android-sideload:app"];
  const covered = await orchestrator.readState();
  assert.equal(covered.targets.find(({ id }) => id === phone.id).installKey.coveredByRecoveryKit, true);
  assert.equal(covered.keys.entries[0].coveredByRecoveryKit, true);
  assert.equal((await orchestrator.plan({ targetIds: [phone.id] })).preflight.checks.find(({ id }) => id === "phone-install-key").ok, true);
});

// The owner, 22 Dec 2026: the person's own typed yes to the AI's `[1] Publish the packages? <each package and its
// version>` publishes, as them, with the Packages page's checks; what needs the page, it leaves to the page.
test("the person's typed yes publishes the current plan as them, and leaves to the Packages page what a yes can't confirm", async (t) => {
  const { orchestrator, calls, baseline, runtimeRoot } = await fixture(t);
  const ASKED = "sdk 1.2.0 and py 1.2.0, to npm, GitHub Releases and PyPI.";
  await assert.rejects(orchestrator.confirmAnswered({ asked: ASKED, actor: { kind: "assistant", id: "assistant" } }),
    { code: "VIBE64_PUBLISH_CONFIRMATION_NOT_PERSON" });
  // A yes to other versions than the plan's publishes nothing, and says which the plan has.
  await assert.rejects(orchestrator.confirmAnswered({ asked: "sdk 1.1.0 and py 1.2.0.", actor: PERSON }),
    { code: "VIBE64_PUBLISH_ANSWER_VERSIONS", message: /sdk 1\.2\.0/u });
  // What stops the release, and what needs the person's acknowledgement, is named; neither is a yes's to give.
  baseline.pushed = false;
  await assert.rejects(orchestrator.confirmAnswered({ asked: ASKED, actor: PERSON }),
    { code: "VIBE64_PUBLISH_PREFLIGHT_BLOCKED", message: /Push the saved baseline before releasing\./u });
  baseline.pushed = true;
  await createReleaseHistoryStore({ runtimeRoot, logger: silentLogger }).create({ kind: "release", status: "succeeded", toolchain: { node: "0.0.1-earlier" }, targets: {} });
  await assert.rejects(orchestrator.confirmAnswered({ asked: ASKED, actor: PERSON }),
    { code: "VIBE64_PUBLISH_PREFLIGHT_UNACKNOWLEDGED", message: /Tools since the last release: Changed since the last release: node 0\.0\.1-earlier/u });
  assert.deepEqual([calls.builds, calls.publishes], [[], []]);
  assert.equal((await orchestrator.listHistory({ limit: 10 })).length, 1, "nothing was confirmed");

  const fresh = await fixture(t);
  const started = await fresh.orchestrator.confirmAnswered({ asked: ASKED, actor: PERSON });
  assert.match(started.message, /^Publish the packages started: /u);
  for (const part of ["sdk 1.2.0", "py 1.2.0", "commit ccccccc"]) assert.ok(started.message.includes(part), started.message);
  await fresh.orchestrator.settle(started.releaseId);
  assert.deepEqual(fresh.calls.publishes.map(({ id }) => id).sort(), ["py-pypi", "sdk-github-releases", "sdk-npm"]);
  const record = await fresh.orchestrator.readRelease(started.releaseId);
  assert.deepEqual([record.status, record.confirmedBy, record.planHash], ["succeeded", "ada", (await fresh.orchestrator.plan()).planHash]);
});

test("the person confirms the exact current plan; an assistant opens and confirms none", async (t) => {
  const { orchestrator, calls, targets } = await fixture(t);
  const plan = await orchestrator.plan();
  await assert.rejects(orchestrator.openConfirmation({ planHash: plan.planHash, actor: { kind: "assistant", id: "assistant" } }), { code: "VIBE64_PUBLISH_CONFIRMATION_NOT_PERSON" });

  const { token } = await orchestrator.openConfirmation({ planHash: plan.planHash, actor: PERSON });
  await assert.rejects(orchestrator.confirmRelease({ planHash: plan.planHash, token, actor: { kind: "assistant", id: "assistant" } }), { code: "VIBE64_PUBLISH_CONFIRMATION_NOT_PERSON" });
  await targets.update("sdk-npm", { account: "npm-other" });
  await assert.rejects(orchestrator.confirmRelease({ planHash: plan.planHash, token, actor: PERSON }), { code: "VIBE64_PUBLISH_CONFIRMATION_PLAN_CHANGED" },
    "the account that signs in is part of what the person confirmed");
  await targets.update("sdk-npm", { account: "npm-main" });
  await targets.remove("py-pypi");
  await assert.rejects(orchestrator.confirmRelease({ planHash: plan.planHash, token, actor: PERSON }), { code: "VIBE64_PUBLISH_CONFIRMATION_PLAN_CHANGED" });
  assert.equal(calls.publishes.length, 0);
});

test("preflight blocks a release whose checks did not pass, and a dry run publishes nothing", async (t) => {
  const blocked = await fixture(t, { verification: "failed" });
  const plan = await blocked.orchestrator.plan();
  assert.equal(plan.preflight.blocked, true);
  assert.equal(plan.preflight.checks.find(({ id }) => id === "verification-passed").ok, false);
  await assert.rejects(blocked.orchestrator.openConfirmation({ planHash: plan.planHash, actor: PERSON }), { code: "VIBE64_PUBLISH_PREFLIGHT_BLOCKED" });

  const { orchestrator, calls } = await fixture(t);
  const ready = await orchestrator.plan({ targetIds: ["sdk-npm"] });
  assert.deepEqual(ready.targets.map(({ id }) => id), ["sdk-npm"]);
  const dry = await orchestrator.dryRun({ planHash: ready.planHash, targetIds: ["sdk-npm"] });
  await orchestrator.settle(dry.releaseId);
  const record = await orchestrator.readRelease(dry.releaseId);
  assert.equal(record.kind, "dry-run");
  assert.equal(record.status, "succeeded");
  assert.deepEqual(calls.dryRuns, ["sdk-npm"]);
  assert.deepEqual(calls.tags, [], "a dry run never tags");
  assert.deepEqual(calls.publishes, [], "a dry run never publishes");
  const state = await orchestrator.readState();
  assert.deepEqual(state.releases.map(({ id, kind }) => [id, kind]), [[dry.releaseId, "dry-run"]], "the page history shows dry runs");
  assert.equal(state.targets.find(({ id }) => id === "sdk-npm").latest, null, "a dry run is never a published version");
});

test("the last successful release still counts after 51 dry runs since it", async (t) => {
  const { orchestrator, runtimeRoot } = await fixture(t);
  let clock = Date.parse("2026-10-01T10:00:00.000Z");
  const earlier = createReleaseHistoryStore({ runtimeRoot, now: () => new Date(clock += 60_000).toISOString(), logger: silentLogger });
  const release = await earlier.create({
    kind: "release",
    status: "succeeded",
    tags: ["v1.2.0"],
    versions: { sdk: "1.2.0" },
    toolchain: { node: "0.0.1-earlier" },
    targets: { "sdk-npm": { status: "proven", version: "1.2.0" } }
  });
  for (let index = 0; index < 51; index += 1) {
    await earlier.create({ kind: "dry-run", status: "succeeded" });
  }

  const plan = await orchestrator.plan({ targetIds: ["sdk-npm"] });
  assert.ok(
    plan.preflight.acknowledgementsNeeded.includes("toolchain-unchanged"),
    "the toolchain check compares with the last successful release"
  );
  const suggestion = await orchestrator.suggestRelease();
  assert.equal(suggestion.packages.find(({ id }) => id === "sdk").released, true, "1.2.0 is already published");
  const state = await orchestrator.readState();
  assert.equal(state.targets.find(({ id }) => id === "sdk-npm").latest.releaseId, release.id);
});

test("prepare writes the version change into the session; release notes come from the changelog", async (t) => {
  const { orchestrator } = await fixture(t);
  const prepared = await orchestrator.prepareRelease({ sessionId: "s1", versions: { sdk: "1.3.0" }, notes: "- Faster sync." });
  assert.deepEqual(prepared.packages, [{ id: "sdk", previousVersion: "1.1.0", version: "1.3.0", files: ["package.json", "CHANGELOG.md"] }]);
  await assert.rejects(orchestrator.prepareRelease({ sessionId: "s1", versions: { sdk: "next" }, notes: "x" }), { code: "vibe64_publishing_version_invalid" });
  await assert.rejects(orchestrator.prepareRelease({ sessionId: "s1", versions: { sdk: "1.3.0+ci" }, notes: "x" }), { code: "vibe64_publishing_version_invalid" },
    "a version no release tag can hold is never written");
  assert.equal(changelogSection("## 2.0.0 - d\n\n- B\n\n## 1.0.0 - d\n\n- A\n", "1.0.0"), "- A");
  assert.equal(changelogSection("# Changelog\n", "1.0.0"), null);
});

test("a prepare with one version it refuses writes no package, not even those before it", async (t) => {
  const { orchestrator, calls } = await fixture(t);
  await assert.rejects(orchestrator.prepareRelease({ sessionId: "s1", versions: { sdk: "1.3.0", py: "next" }, notes: "x" }),
    { code: "vibe64_publishing_version_invalid" });
  await assert.rejects(orchestrator.prepareRelease({ sessionId: "s1", versions: { sdk: "1.3.0", web: "1.0.0" }, notes: "x" }),
    { code: "vibe64_publishing_package_version_unmanaged" });
  assert.deepEqual(calls.prepared, [], "the session is never left half-changed");
});

// A later package's own refusal (a version not newer than the session's, or one Vibe64 only reads) came only once the
// packages before it were written, leaving the session half-changed.
test("a later package the writer refuses, or one with an external version, leaves every package unwritten", async (t) => {
  const { orchestrator, calls } = await fixture(t);
  await assert.rejects(orchestrator.prepareRelease({ sessionId: "s1", versions: { sdk: "1.3.0", py: "1.1.0" }, notes: "x" }),
    { code: "VIBE64_PUBLISH_PREPARE_VERSION_NOT_NEWER" });
  assert.deepEqual(calls.prepared, [], "sdk is not written when py is refused");

  const withExternal = await fixture(t, { external: true });
  await assert.rejects(withExternal.orchestrator.prepareRelease({ sessionId: "s1", versions: { sdk: "1.3.0", ext: "2.1.0" }, notes: "x" }),
    { code: "vibe64_publishing_package_version_unmanaged" });
  assert.deepEqual(withExternal.calls.prepared, [], "sdk is not written when ext only reads its version");
});

// Two releases at once built into the same result store, tagged and uploaded every target twice: one release or dry
// run runs at a time, whichever way it was confirmed.
test("while a release runs, no other release or dry run starts, however it is confirmed", async (t) => {
  let open;
  const publishGate = new Promise((resolve) => { open = resolve; });
  const { orchestrator, calls } = await fixture(t, { publishGate });
  const started = [];
  t.after(async () => {
    open();
    await Promise.all(started.map((id) => orchestrator.settle(id)));
  });
  const plan = await orchestrator.plan();
  const tokens = [];
  for (let index = 0; index < 2; index += 1) tokens.push((await orchestrator.openConfirmation({ planHash: plan.planHash, actor: PERSON })).token);
  // Two confirmations of the same plan at once (two tabs, a double press).
  const both = await Promise.allSettled(tokens.map((token) => orchestrator.confirmRelease({ planHash: plan.planHash, token, actor: PERSON })));
  started.push(...both.filter(({ status }) => status === "fulfilled").map(({ value }) => value.releaseId));
  assert.equal(started.length, 1, JSON.stringify(both.map(({ status, reason }) => reason?.code || status)));
  assert.equal(both.find(({ status }) => status === "rejected").reason.code, "VIBE64_PUBLISH_RELEASE_RUNNING");

  const again = await orchestrator.openConfirmation({ planHash: plan.planHash, actor: PERSON });
  await assert.rejects(orchestrator.confirmRelease({ planHash: plan.planHash, token: again.token, actor: PERSON }), { code: "VIBE64_PUBLISH_RELEASE_RUNNING" });
  await assert.rejects(orchestrator.confirmAnswered({ asked: "sdk 1.2.0 and py 1.2.0.", actor: PERSON }), { code: "VIBE64_PUBLISH_RELEASE_RUNNING" });
  await assert.rejects(orchestrator.dryRun({ planHash: plan.planHash }), { code: "VIBE64_PUBLISH_RELEASE_RUNNING" });

  open();
  await orchestrator.settle(started[0]);
  assert.deepEqual(calls.builds.sort(), ["py", "sdk"]);
  assert.deepEqual(calls.publishes.map(({ id }) => id).sort(), ["py-pypi", "sdk-github-releases", "sdk-npm"], "each target is published once");
  assert.equal((await orchestrator.listHistory()).length, 1);
  assert.equal((await orchestrator.readRelease(started[0])).status, "succeeded");
});

test("the saved project's Packaging is kept for the current saved commit only", async (t) => {
  const { orchestrator, calls, baseline } = await fixture(t);
  for (const commit of ["c", "d", "e"]) {
    baseline.commit = commit.repeat(40);
    await orchestrator.readState();
    await orchestrator.readState();
  }
  assert.deepEqual(calls.savedReads, ["c", "d", "e"].map((commit) => commit.repeat(40)), "each saved commit is read once while it is current");
  baseline.commit = "c".repeat(40);
  await orchestrator.readState();
  assert.equal(calls.savedReads.length, 4, "an earlier saved commit's reading is not kept for the editor's whole life");
});

test("a build that fails stops before tagging, so the next try is not blocked by its tags", async (t) => {
  const { orchestrator, calls } = await fixture(t, { failingBuilds: new Set(["py"]) });
  const plan = await orchestrator.plan();
  const started = await confirm(orchestrator, plan);
  const record = await orchestrator.readRelease(started.releaseId);
  assert.equal(record.status, "failed");
  assert.deepEqual(calls.tags, [], "no tag was created");
  assert.deepEqual(calls.pushes, [], "no tag was pushed");
  assert.deepEqual(calls.publishes, []);
  assert.ok(record.steps.findIndex(({ id }) => id.startsWith("build:")) < record.steps.findIndex(({ id }) => id.startsWith("tag:")), "builds come before tags");
  assert.ok(record.steps.filter(({ id }) => id.startsWith("tag:")).every(({ status }) => status === "pending"), JSON.stringify(record.steps));
});

test("a long failure output keeps where tools say why: its first lines and its last", () => {
  const usage = Array.from({ length: 200 }, (_, index) => `npm error   --option-${index}  explains an option`).join("\n");
  const output = `npm error \`npm ci\` can only install packages when package.json and package-lock.json are in sync.\n${usage}\nnpm error A complete log of this run can be found in: ~/debug.log`;
  const excerpt = outputExcerpt(output);
  assert.ok(excerpt.length <= 1800, String(excerpt.length));
  assert.match(excerpt, /^npm error `npm ci` can only install packages/u);
  assert.match(excerpt, /\n…\n/u);
  assert.match(excerpt, /A complete log of this run can be found in: ~\/debug\.log$/u);
  assert.equal(outputExcerpt("short"), "short");
});

test("a GitHub Releases target is blocked unless it names the repository this project's remote is on", async (t) => {
  const { orchestrator, baseline, calls } = await fixture(t);
  const check = async () => {
    const plan = await orchestrator.plan();
    return { plan, check: plan.preflight.checks.find(({ id }) => id === "github-release-repository") };
  };
  const matching = await check();
  assert.equal(matching.check.ok, true);
  assert.equal(matching.check.message, "The tag goes to ada/notes with the release.");
  assert.equal(matching.plan.preflight.blocked, false);

  baseline.remote.githubRepository = "ada/another";
  const other = await check();
  assert.equal(other.check.ok, false);
  assert.equal(other.check.message, "sdk-github-releases publishes to another repository than this project's remote (ada/another).");
  assert.equal(other.plan.preflight.blocked, true, "a release into another repository is blocked");
  await assert.rejects(orchestrator.openConfirmation({ planHash: other.plan.planHash, actor: PERSON }), { code: "VIBE64_PUBLISH_PREFLIGHT_BLOCKED" });

  baseline.remote.githubRepository = null;
  const none = await check();
  assert.equal(none.check.ok, false);
  assert.equal(none.check.message, "GitHub Releases needs this project's remote on GitHub, so the release tag can be pushed there.");
  assert.equal(none.plan.preflight.blocked, true);
  assert.deepEqual([calls.tags, calls.publishes], [[], []], "nothing was tagged or published");

  // A plan without a GitHub Releases target does not run the check.
  const npmOnly = await orchestrator.plan({ targetIds: ["sdk-npm"] });
  assert.equal(npmOnly.preflight.checks.some(({ id }) => id === "github-release-repository"), false);
});

// Every Review, target toggle and Publish plans again (a Publish 3 to 4 times), and an Android plan exported the whole
// saved commit each time to read the same icon and dependencies.
test("plans of one saved commit export it for the Android facts once, however many plans run", async (t) => {
  const checkoutsAfter = async (plans) => {
    const { orchestrator, calls } = await fixture(t, { app: true });
    for (let index = 0; index < plans; index += 1) await orchestrator.plan();
    return calls.checkouts.length;
  };
  const one = await checkoutsAfter(1);
  assert.equal(one, 1);
  assert.equal(await checkoutsAfter(4), one, "plans of the same saved commit must not export it again");
});

test("the history of one kind finds the latest release behind more dry runs than a page holds", async (t) => {
  const { orchestrator, history } = await fixture(t);
  const release = await history.create({ kind: "release", status: "succeeded" });
  for (let index = 0; index < 35; index += 1) await history.create({ kind: "dry-run", status: "succeeded" });
  assert.deepEqual((await orchestrator.listHistory({ kind: "release", limit: 1 })).map(({ id }) => id), [release.id]);
});
