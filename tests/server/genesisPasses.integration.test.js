import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  genesisPackageBinDirectory,
  initializeGenesisProject,
  listGenesisPasses,
  renderGenesisPrompt
} from "../../packages/vibe64-genesis/src/server/index.js";
import { createProjectPasses } from "../../packages/vibe64-terminals/src/server/projectPasses.js";
import { assistantModePrompt } from "@local/vibe64-runtime/shared/assistantRouting";
import {
  EARLIER_GENESIS_IDENTITY_PASS,
  EARLIER_GENESIS_MASTER_PASS,
  GENESIS_MASTER_PASS,
  GENESIS_PASSES,
  GENESIS_UI_MASTERCLASS_PASS
} from "../fixtures/genesisPasses.js";

// No pass run is open: Genesis's pass status (genesisPassRun.js) answers none, and the real Genesis is never run here.
const NO_PASS_RUN = Object.freeze({ status: async () => ({ run: null, queue: null }) });

const run = promisify(execFile);
const DAY = 24 * 60 * 60 * 1000;
// Every pass Genesis lists: the ten every project is offered, then the UI masterclass pass, which runs only when named.
const LISTED = [...GENESIS_PASSES, GENESIS_UI_MASTERCLASS_PASS];
/**
 * The list and Master pass the installed Genesis gives: the fixture's, or, from a Genesis up to 1.10.41, which recommends
 * the Visual identity once a first working version exists and runs it in a Master pass that names none, the earlier ones.
 * Vibe64 runs the Visual identity only when a person names it from either. The order the Master pass runs its passes in
 * is the installed Genesis's own, as Genesis lists it (`order`, read with listGenesisPasses): the fixture holds which
 * passes it runs, never their order, which Genesis changes (1.10.65 runs the Speed pass before the Quality pass).
 * @param {{ passes: { id: string, recommend: { when: string } }[] }} listed
 * @param {string[]} order the Master pass's passes, in the order the installed Genesis lists them
 */
function installedGenesis(listed, order) {
  const earlier = listed.passes.some(({ id, recommend }) => id === "identity-pass" && recommend.when === "first-version");
  const master = earlier ? EARLIER_GENESIS_MASTER_PASS : GENESIS_MASTER_PASS;
  assert.deepEqual([...order].sort(), [...master.passes].sort(), "the Master pass runs the passes the fixture names");
  return earlier
    ? { passes: LISTED.map((pass) => pass.id === "identity-pass" ? EARLIER_GENESIS_IDENTITY_PASS : pass), master: { ...master, passes: order } }
    : { passes: LISTED, master: { ...master, passes: order } };
}

/**
 * Turns Git's automatic maintenance off in a test's own repository, as Vibe64 does in the repositories it owns
 * (gitUpkeep.js), with gc.auto too. From Git 2.54 every `git commit` starts
 * `git maintenance run --auto --detach`, which packs the repository behind the test while its next commits write: on 23
 * Dec 2026 two of three runs on the test machines lost a commit object mid-test (`git log`: "Could not read 9592533…",
 * "Failed to traverse parents"; a pack of 69 objects appeared that nothing here writes), so a pass's files since its
 * last run read null instead of 30.
 * @param {(args: string[]) => Promise<unknown>} git
 */
async function withoutGitMaintenance(git) {
  await git(["config", "gc.auto", "0"]);
  await git(["config", "maintenance.auto", "false"]);
}

test("Passes read Genesis's own list for a fresh project: never run, then a recorded run with its runs, and the suggestions", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-genesis-passes-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  // A managed session's source, holding a fresh Genesis project with one commit.
  const source = path.join(root, "sessions", "active", "session-1", "source");
  await mkdir(source, { recursive: true });
  const git = (args, env = {}) => run("git", args, { cwd: source, env: { ...process.env, ...env } });
  await git(["init", "--initial-branch=main"]);
  await git(["config", "user.name", "Vibe64 Test"]);
  await git(["config", "user.email", "vibe64@example.test"]);
  await withoutGitMaintenance(git);
  await initializeGenesisProject({ projectRoot: source });
  await git(["add", "-A"]);
  // Committed two days ago, so it never shares the second of the recorded run below.
  const created = new Date(Date.now() - 2 * DAY).toISOString();
  await git(["commit", "-q", "-m", "A fresh Genesis project"], { GIT_AUTHOR_DATE: created, GIT_COMMITTER_DATE: created });

  // Genesis lists all eleven passes, the Test pass among them, none run, each with its one whole-app run, deep, and,
  // but for the passes that run only when named, its requests since a base commit, and the Master pass, which leaves
  // those out when no passes are named; the fixture the other tests use is the same list. From Genesis 1.11.0 a whole
  // run is unsized, so a listing costs the same whatever the project's size: Vibe64 counts a pass's files itself.
  const shape = ({ id, title, description, recommend, request, lastRun, unavailable, runs, sinceBase }) =>
    ({ id, title, description, recommend, request, lastRun, unavailable, runs, sinceBase });
  const masterShape = ({ id, title, description, request, lastRun, lastPasses, unavailable, passes, onlyWhenNamed, runs }) =>
    ({ id, title, description, request, lastRun, lastPasses, unavailable, passes, onlyWhenNamed, runs });
  const listed = await listGenesisPasses({ projectRoot: source });
  assert.equal(listed.unavailable, null, "the Genesis Vibe64 runs runs every pass");
  const genesis = installedGenesis(listed, listed.master.passes);
  assert.deepEqual(listed.passes.map(shape), genesis.passes.map(shape));
  assert.deepEqual(masterShape(listed.master), masterShape(genesis.master));

  const clock = { now: Date.now() };
  const passes = createProjectPasses({
    passRun: NO_PASS_RUN,
    sessionContext: async (sessionId) => ({
      runtime: { stateRoot: path.join(root, "state") },
      session: { sessionId, metadata: { source_path: source, source_path_authority: "managed_session_source", source_kind: "session_clone" } }
    }),
    now: () => clock.now
  });
  const read = async () => {
    const result = await passes.readSessionPasses("session-1");
    assert.equal(result.ok, true, JSON.stringify(result));
    return { ...result, byId: Object.fromEntries(result.passes.map((pass) => [pass.id, pass])) };
  };
  const fresh = await read();
  assert.deepEqual(fresh.passes.map(({ lastRun }) => lastRun), LISTED.map(() => null), "the list shows Never completed for each");
  assert.equal(fresh.recommendation, "", "an app with one commit is too new for any suggestion");

  // Archiving a pass's plan records it from the plan's request (passes done --request --commit), which commits the
  // record alone; that commit marks the record, so the list shows when and offers its since-last run from it.
  const before = Math.floor(Date.now() / 1000) * 1000;
  const genesisCli = path.join(genesisPackageBinDirectory(), "genesis");
  await run(genesisCli, ["passes", "done", "--request", "Quality pass the whole app deeply.", "--commit"], { cwd: source });
  // A request that is not a pass's records nothing, and says so with exit 3.
  await assert.rejects(run(genesisCli, ["passes", "done", "--request", "Tidy the README.", "--commit"], { cwd: source }), { code: 3 });
  const recordCommit = (await git(["rev-parse", "HEAD"])).stdout.trim();
  assert.match((await git(["log", "-1", "--format=%s"])).stdout, /^Pass finished: Quality pass at [0-9a-f]+\n$/u);
  assert.equal((await git(["status", "--porcelain"])).stdout, "", "the record is committed on its own");
  const recorded = await read();
  const { lastRun } = recorded.byId["quality-pass"];
  assert.match(lastRun, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u);
  assert.ok(Date.parse(lastRun) >= before);
  assert.ok(recorded.passes.every(({ id, lastRun: other }) => id === "quality-pass" || other === null));
  assert.deepEqual(recorded.byId["quality-pass"].runs.map(({ id }) => id), ["whole", "since-last"], "its record's commit is in HEAD's history");
  assert.equal(recorded.byId["quality-pass"].filesSince, 0, "and nothing has changed since it");

  // Thirty commits a day after that run, each adding a file, and three weeks on: every pass is due.
  const changed = new Date(Date.parse(lastRun) + DAY).toISOString();
  await mkdir(path.join(source, "src"), { recursive: true });
  for (let index = 0; index < 30; index += 1) {
    await writeFile(path.join(source, "src", `change-${index}.txt`), `${index}\n`);
    await git(["add", "src"]);
    await git(["commit", "-q", "-m", `Change ${index}`], { GIT_AUTHOR_DATE: changed, GIT_COMMITTER_DATE: changed });
  }
  clock.now = Date.parse(lastRun) + 22 * DAY;
  const due = await read();
  assert.equal(due.byId["quality-pass"].filesSince, 30, "the files changed since the commit its since-last run names");
  // Genesis's pass record files never count as changes (projectPasses.js countChangedFiles).
  const headFiles = (await git(["ls-tree", "-r", "--name-only", "HEAD"])).stdout.trim().split("\n")
    .filter((file) => !["genesis/passes.json", "genesis/passes-added.json"].includes(file)).length;
  assert.equal(due.byId.deslop.filesSince, headFiles, "a pass never completed counts every file in HEAD but the record files");
  const [whole, since] = due.byId["quality-pass"].runs;
  assert.deepEqual({ id: whole.id, request: whole.request }, { id: "whole", request: "Quality pass the whole app." });
  assert.ok(recordCommit.startsWith(since.commit), `${since.commit} is the commit that carries the record`);
  assert.deepEqual(since, {
    id: "since-last",
    label: `Since last completed (${since.commit}, 30 commits)`,
    request: `Quality pass: the changes since commit ${since.commit}, judged against the whole app.`,
    commit: since.commit,
    commitsSince: 30
  });
  assert.ok(due.passes.filter(({ id }) => id !== "quality-pass").every(({ runs }) => runs.map(({ id }) => id).join() === "whole"),
    "a pass never completed has only its whole-app run");

  // The plan's Review and Deslop sends only Genesis's requests since a base, framed as Vibe64 sends a pass's turn: Genesis
  // scopes each to that base and never asks the AI to record it, so they leave every pass's last completed run, and
  // the runs offered from it, as they were.
  // Genesis keeps its pass record in genesis/passes.json, and the entries an older Genesis would refuse (Review, the
  // Master pass) in genesis/passes-added.json.
  // Genesis composes a prompt only for a described product; its own files never count in a run's size.
  await writeFile(path.join(source, "genesis", "blueprint.md"), "# Blueprint\n\nA small app whose people keep a list of contacts.\n");
  const ledgerFiles = () => Promise.all(["passes.json", "passes-added.json"]
    .map((name) => readFile(path.join(source, "genesis", name), "utf8").catch(() => null)));
  const ledger = await ledgerFiles();
  for (const [id, deep] of [["quality-pass", false], ["quality-pass", true], ["deslop", false], ["review", true]]) {
    const { sinceBase } = due.byId[id];
    const request = (deep ? sinceBase.deep : sinceBase.request).replace("{base}", recordCommit);
    const intent = id === "deslop" ? "deslop" : "pass";
    const rendered = await renderGenesisPrompt({
      environment: process.env,
      action: { genesisTask: id },
      input: { request: assistantModePrompt("senior", request, { intent }), automaticGenesisTask: true },
      // Genesis refusing the request would send it as written: show its reason instead.
      onGenesisUnavailable: (error) => { throw error; },
      projectRoot: source
    });
    assert.equal(rendered.context.task, id);
    // Genesis 1.10.63: the full run since a commit (sinceBase.deep) is a run since the commit its request names, read
    // range by range; the lighter run (sinceBase.request) starts from the diff of the base it names. From Genesis 1.11
    // the full run since the commit of the pass's own record is its since-last run, which Genesis reads as that run,
    // named by the run's short commit (and which the host's finish records, contract amendment 3).
    const ownSince = deep ? due.byId[id].runs.find((run) => run.id === "since-last" && recordCommit.startsWith(run.commit)) : null;
    if (deep) assert.equal(Boolean(ownSince), id === "quality-pass", `${id}: only the recorded pass's run since its record is its since-last run`);
    const [commit, from] = ownSince ? [ownSince.commit, "the commit of its last completed run"]
      : [recordCommit, deep ? "the commit its request names" : "the base its request names"];
    assert.match(rendered.prompt, new RegExp(`run over the changes since commit ${commit}, ${from}`, "u"), `${id} ${deep}`);
    assert.doesNotMatch(rendered.prompt, /PASS RECORD|passes done/u, `${id} ${deep}: never recorded as the pass's own run`);
  }
  // From Genesis 1.10.51 a pass's own whole-app run has no record step either: archiving its plan records it.
  const wholeRun = await renderGenesisPrompt({
    environment: process.env,
    action: { genesisTask: "quality-pass" },
    input: { request: assistantModePrompt("senior", "Quality pass the whole app deeply.", { intent: "pass" }), automaticGenesisTask: true },
    onGenesisUnavailable: (error) => { throw error; },
    projectRoot: source
  });
  assert.equal(wholeRun.context.task, "quality-pass");
  assert.doesNotMatch(wholeRun.prompt, /PASS RECORD|passes done/u, "the pass's prompt asks the AI to record nothing");
  const after = await read();
  assert.deepEqual(await ledgerFiles(), ledger, "the pass record is unchanged");
  for (const { id } of listed.passes) {
    assert.equal(after.byId[id].lastRun, due.byId[id].lastRun, id);
    assert.deepEqual(after.byId[id].runs, due.byId[id].runs, `${id}: its runs, Since last completed among them, are unchanged`);
    assert.deepEqual(after.byId[id].sinceBase, due.byId[id].sinceBase, id);
  }
  // Due passes come in Genesis's Master pass order (review, test, security, data, speed, quality, ux, …, deslop), so the
  // suggestion is the pass a Master pass would run next; the full test suite, which that order doesn't name, never
  // recorded passing, comes before a pass that has run (F2, 26 Dec 2026); Later and Dismiss move on to the next. The Visual identity and the UI masterclass pass, never run, are never among them: they
  // run only when a person names them.
  const order = [];
  let current = due.recommendation;
  for (const action of ["snooze", "dismiss", "snooze", "dismiss", "snooze", "dismiss", "snooze", "dismiss", "snooze", "dismiss"]) {
    order.push(current);
    current = (await passes.changePassRecommendation("session-1", { passId: current, action })).recommendation;
  }
  assert.deepEqual(order, ["review", "test-pass", "security-pass", "data-pass", "speed-pass", "full-test-suite",
    "quality-pass", "ux-pass", "ui-pass", "deslop"], "due passes in the Master pass order, the never-passed suite before a pass that ran");
  assert.equal(current, "", "every pass is snoozed or dismissed, but the two that run only when named, which are never suggested");
  clock.now += 7 * DAY;
  const later = await read();
  // Review, the first of the Master pass order, was snoozed; Deslop, the last, was dismissed.
  assert.equal(later.recommendation, "review", "a snooze ends after a week");
  assert.equal(later.byId.deslop.dismissed, true, "a dismissal lasts until the pass completes again");

  // Genesis's whole Master pass: the order several passes run in, and its runs, which
  // Passes' Run sends when every pass is selected (since e4bb66a23, 23 Dec 2026, "A Master pass can now be started from
  // Passes"; before it the list kept only the order).
  assert.deepEqual(later.master, genesis.master);
});

test("a project that declares an older genesis-compiler is served the Genesis Vibe64 runs: every pass runs, and one is suggested", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-genesis-passes-old-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = path.join(root, "sessions", "active", "session-1", "source");
  await mkdir(source, { recursive: true });
  const git = (args) => run("git", args, { cwd: source });
  await git(["init", "--initial-branch=main"]);
  await git(["config", "user.name", "Vibe64 Test"]);
  await git(["config", "user.email", "vibe64@example.test"]);
  await withoutGitMaintenance(git);
  await initializeGenesisProject({ projectRoot: source });
  // genesis-compiler 1.10.15, as the project installs it: a release from before passes, with its two pass skills.
  // It serves only the project's own scripts; Vibe64's Genesis serves the project.
  const pinned = path.join(source, "node_modules", "genesis-compiler");
  for (const skill of ["genesis-deslop", "genesis-program", "genesis-project", "genesis-ui-pass"]) {
    await mkdir(path.join(pinned, "skills", skill), { recursive: true });
  }
  await writeFile(path.join(pinned, "package.json"), JSON.stringify({ name: "genesis-compiler", version: "1.10.15" }));
  await writeFile(path.join(source, "package.json"), JSON.stringify({ name: "app", devDependencies: { "genesis-compiler": "1.10.15" } }));
  await writeFile(path.join(source, ".gitignore"), "node_modules/\n", { flag: "a" });
  await git(["add", "-A"]);
  await git(["commit", "-q", "-m", "A project that declares an older Genesis"]);
  // Forty files the app has since gained, in one saved change.
  await mkdir(path.join(source, "src"), { recursive: true });
  for (let index = 0; index < 40; index += 1) await writeFile(path.join(source, "src", `part-${index}.js`), `export default ${index};\n`);
  await git(["add", "-A"]);
  await git(["commit", "-q", "-m", "Forty files"]);

  const passes = createProjectPasses({
    passRun: NO_PASS_RUN,
    sessionContext: async (sessionId) => ({
      runtime: { stateRoot: path.join(root, "state") },
      session: { sessionId, metadata: { source_path: source, source_path_authority: "managed_session_source", source_kind: "session_clone" } }
    })
  });
  const result = await passes.readSessionPasses("session-1");
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.unavailable, null, "the Genesis Vibe64 runs runs every pass, whatever the project declares");
  assert.deepEqual(result.passes.map(({ id }) => id), LISTED.map(({ id }) => id));
  // Genesis's own order, as the installed Genesis lists it for this project.
  const genesis = installedGenesis(result, (await listGenesisPasses({ projectRoot: source })).master.passes);
  for (const pass of result.passes) {
    assert.equal(pass.unavailable, null, pass.id);
    assert.deepEqual(pass.runs.map(({ id }) => id), ["whole"], `${pass.id}, never completed, offers only its whole-app run`);
    if (!genesis.passes.find(({ id }) => id === pass.id).sinceBase) assert.equal(pass.sinceBase, null, `${pass.id} runs only when named, never over a base`);
    else assert.ok(pass.sinceBase?.request, pass.id);
  }
  assert.ok(result.passes.every(({ filesSince }) => filesSince >= 40), "every pass, never completed, is due by the app's files");
  assert.notEqual(result.recommendation, "", "so one is suggested");
  assert.deepEqual(result.master, genesis.master,
    "and Genesis's Master pass, with several passes in Genesis's order and its runs");
  assert.doesNotMatch(JSON.stringify(result), /npm install|genesis-compiler@|commit the change/u, "nothing asks the project to change its dependencies");
});
