// A finished Master pass records itself by its own run, whatever other run log of a Master pass the source holds, and
// never records a run that is not its pass's own. 27 Dec 2026 (F86): a "Master pass (UX only)" finished cleanly (every
// finding proven, its final check green, its work saved), then the chat said "Master pass ended: nothing was recorded,
// since its run log is another Master pass's ("Master pass (ux) the whole app")", and the project's pass record had no
// UX pass entry, so the finished pass counted as never run. That release matched the ended request to Genesis's run log
// by the request's text (the person's words against the words the agent logged), so its own run, logged in other
// words, or a run log another Master pass left, recorded nothing. Since passes came out of plans (26 Dec 2026) the
// finish is Genesis's own (`genesis pass finish`): the run records its pass when it is that pass's own run, and the
// Master pass when the queue the run names (its queue id) has finished every pass, read from the run itself, never
// from a run log. Here, against the real Genesis through Vibe64's adapter: a Master pass of the UX pass, whose source
// holds another Master pass's run log still running and an earlier abandoned UX pass run, records the UX pass and the
// Master pass; a run since a commit that is not where the UX pass's record counts from records nothing.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { genesisCommandShimDirectory, initializeGenesisProject } from "@local/vibe64-genesis/server";
import { assertCommandSpawnerRuns, startCommandSpawner } from "../../packages/vibe64-execution/src/server/engines/commandSpawner.js";
import { createGenesisPassRun } from "../../packages/vibe64-terminals/src/server/genesisPassRun.js";

const GENESIS = path.join(genesisCommandShimDirectory(), "genesis");
// A real Genesis call starts Git a few times: the steps below are some 20 of them.
const TIMEOUT = { timeout: 120_000 };
let base;
let root;
let context;
let startCommit;

const passRun = createGenesisPassRun();
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const head = () => git("rev-parse", "HEAD");
/** The project's pass record, both its files: the first passes' (passes.json) and those added since (passes-added.json). */
const recordFile = async (file) => JSON.parse(await readFile(path.join(root, "genesis", file), "utf8").catch(() => "{}"));
const record = async () => ({ ...await recordFile("passes.json"), ...await recordFile("passes-added.json") });
async function commit(files, message) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  git("add", "-A");
  git("commit", "-q", "-m", message);
  return head();
}
/** One event of a run log, as an agent logs it with `genesis passes log`. */
const logEvent = (run, event) => execFileSync(process.execPath, [GENESIS, "passes", "log", run, JSON.stringify(event)], {
  cwd: root, encoding: "utf8"
});

/** Walks the open run of `pass` through its read, fix, review and a real verification, as Vibe64 does. */
async function walkToFinish(pass) {
  const { ledger } = await passRun.status(context, { pass });
  if (ledger.unread.length) await passRun.tick(context, { files: ledger.unread, by: "host:vibe64" });
  await passRun.step(context, { step: "fixed" });
  await passRun.step(context, { step: "reviewed", through: head() });
  const { tree } = await passRun.status(context);
  await passRun.step(context, { step: "verified", head: head(), tree, exit: 0, ref: "chk-whole" });
}

before(async () => {
  startCommandSpawner();
  await assertCommandSpawnerRuns();
  base = await mkdtemp(path.join(os.tmpdir(), "master-pass-own-run-"));
  root = path.join(base, "source");
  await mkdir(root);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Pass Own Run");
  git("config", "user.email", "pass-own-run@example.invalid");
  git("config", "commit.gpgsign", "false");
  await writeFile(path.join(root, "src.js"), "export const a = 1;\n");
  await initializeGenesisProject({ projectRoot: root });
  startCommit = await commit({ "genesis/blueprint.md": "# Blueprint\n\nA tiny library.\n" }, "Start");
  const trusted = path.join(base, "trusted");
  context = { runtime: { store: { paths: () => ({ trustedRecordsRoot: trusted }) } }, session: { sessionId: "session-1" }, sourceRoot: root };
}, TIMEOUT);
after(() => rm(base, { recursive: true, force: true }));

test("a finished Master pass records its pass and itself, whatever other Master pass's run log is there", TIMEOUT, async () => {
  // Another Master pass of the same pass, logged in other words, still running in the source's run log.
  logEvent("master-pass", { kind: "start", request: "Master pass (ux) the whole app", startCommit, passes: ["ux-pass"] });
  logEvent("master-pass", { kind: "pass-start", pass: "ux-pass", runKind: "full" });
  // An earlier run of the same pass, ended without a record.
  await passRun.start(context, { pass: "ux-pass", scope: { kind: "whole" } });
  await passRun.abandon(context, { pass: "ux-pass", reason: "stopped by the person" });
  assert.equal((await record())["ux-pass"], undefined);

  const queue = await passRun.queueAdd(context, { passes: ["ux-pass"], scope: "whole", verify: "end", request: "Master pass (UX only)" });
  const started = await passRun.queueNext(context);
  assert.deepEqual([started.run.pass, started.run.queueId], ["ux-pass", queue.id]);
  const fix = await commit({ "src.js": "export const a = 2;\n" }, "Clearer a");
  await walkToFinish("ux-pass");

  const finished = await passRun.finish(context, { next: false });
  assert.equal(finished.recorded, true, "the finished pass is its own run, so it records itself");
  const passes = await record();
  assert.ok(passes["ux-pass"]?.lastRun, "the UX pass has its entry");
  assert.ok(passes["master-pass"]?.lastRun, "the Master pass that ran it has its entry");
  assert.deepEqual(passes["master-pass"].passes, ["ux-pass"]);
  // Each counts from the commit the pass finished at, its done commit, on which its own record commit follows.
  assert.deepEqual([finished.doneCommit, passes["ux-pass"].commit, passes["master-pass"].commit], [fix, fix, fix]);
  assert.equal(git("rev-parse", `${finished.recordCommit}^`), fix);
  assert.equal(git("status", "--porcelain", "--untracked-files=no"), "");
  // The other Master pass's run log is left as it was: still running, its request its own.
  const log = JSON.parse(await readFile(path.join(root, git("rev-parse", "--git-path", "genesis/passes"), "master-pass.json"), "utf8"));
  assert.deepEqual([log.state, log.request], ["running", "Master pass (ux) the whole app"]);
});

test("a run that is not its pass's own (since a commit its record doesn't count from) records nothing", TIMEOUT, async () => {
  const kept = await record();
  const { queue } = await passRun.queue(context);
  await commit({ "src.js": "export const a = 3;\n" }, "Another change");
  const recordedHead = head();
  const foreign = await passRun.start(context, { pass: "ux-pass", scope: { kind: "since", since: startCommit } });
  assert.equal(foreign.run.queueId ?? null, null, "a run of no queue");
  await walkToFinish("ux-pass");

  const finished = await passRun.finish(context, { next: false });
  assert.deepEqual([finished.recorded, finished.recordCommit], [false, null]);
  assert.equal(head(), recordedHead, "no record commit");
  assert.deepEqual(await record(), kept, "neither the UX pass's entry nor the Master pass's changes");
  assert.deepEqual((await passRun.queue(context)).queue, queue, "the finished queue is not marked by another run");
});
