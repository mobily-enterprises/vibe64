import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, test } from "node:test";
import { makePassRepo, standInRunGenesis } from "../fixtures/genesisPassStandIn.js";

// The stand-in for Genesis's `genesis pass` CLI that other tests drive through the pass adapter answers as
// genesis-compiler 1.11.0 does (genesisPassRunReal.unit.test.js runs the real one): a whole run walked from start to its
// record commit, the refusals (exit 2, a PASS_ code, nothing changed), a leave-out nobody but the person asked for
// waiting, since-last needing a record and reading only what changed after it, and the queue in the Master pass's
// order. One Git repository serves the whole file, its tests in order.
const COMMAND = "vibe64-helper pass";
let repo;

before(async () => {
  repo = await makePassRepo({
    "src/a.js": "export const a = 1;\n",
    "src/b.js": "export const b = 2;\n",
    "package-lock.json": "{}\n",
    "genesis/blueprint.md": "# Blueprint\n"
  });
});
after(() => repo.cleanup());

/**
 * Runs `genesis pass <args> --state-dir <stateDir> --json` as the adapter does, a file list after `--` last, and
 * answers its exit and parsed stdout.
 */
async function pass(stateDir, ...args) {
  const files = args.includes("--") ? args.splice(args.indexOf("--")) : [];
  const { exitCode, stdout, stderr } = await standInRunGenesis({
    sourceRoot: repo.root,
    args: ["pass", ...args, "--state-dir", stateDir, "--json", ...files],
    env: { GENESIS_PASS_COMMAND: COMMAND }
  });
  return { exitCode, answer: stdout.trim() ? JSON.parse(stdout) : null, stderr };
}
const ok = async (...args) => {
  const result = await pass(...args);
  assert.equal(result.exitCode, 0, `${args.slice(1).join(" ")}: ${JSON.stringify(result.answer)} ${result.stderr}`);
  return result.answer;
};
const refused = async (code, ...args) => {
  const { exitCode, answer } = await pass(...args);
  assert.equal(exitCode, 2, `${args.slice(1).join(" ")} should be refused`);
  assert.equal(answer.ok, false);
  assert.equal(answer.code, code);
  return answer;
};
const head = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo.root, encoding: "utf8" }).trim();

test("refusals exit 2 with their codes, name the host's command and change nothing", async () => {
  const state = repo.stateDir("refusals");
  await refused("PASS_UNKNOWN", state, "start", "no-such-pass", "--whole");
  await refused("PASS_NO_RECORD", state, "start", "review", "--since-last");
  await refused("PASS_NO_RUN", state, "tick", "--by", "host:vibe64", "--", "src/a.js");
  await writeFile(path.join(repo.root, "src/a.js"), "export const a = 9;\n");
  await refused("PASS_DIRTY", state, "start", "review", "--whole");
  await writeFile(path.join(repo.root, "src/a.js"), "export const a = 1;\n");
  assert.equal(existsSync(path.join(state, "review")), false, "a refused start makes no run");

  await ok(state, "start", "review", "--whole");
  const open = await refused("PASS_RUN_OPEN", state, "start", "review", "--whole");
  assert.match(open.message, new RegExp(`${COMMAND} status`, "u"));
  assert.match(open.message, new RegExp(`${COMMAND} abandon review`, "u"));
  await refused("PASS_NOT_IN_LEDGER", state, "tick", "--by", "host:vibe64", "--", "src/a.js", "nowhere.js");
  assert.equal((await ok(state, "status", "review")).ledger.ticked, 0, "a refused tick ticks none of its files");
  await refused("PASS_STEP_OUT_OF_ORDER", state, "step", "reviewed", "--through", head());
  const missing = await refused("PASS_STEPS_MISSING", state, "finish");
  assert.deepEqual(missing.missing, ["read", "fixed", "reviewed", "verified"]);

  const leftOut = await ok(state, "leave-out", "--reason", "generated", "--by", "agent", "--", "src/b.js");
  assert.deepEqual(leftOut, { leftOut: [], waiting: ["src/b.js"], already: [], unread: 1 });
  await ok(state, "tick", "--by", "host:vibe64", "--", "src/a.js");
  const waiting = await ok(state, "status");
  assert.deepEqual(waiting.ledger.waiting, [{ path: "src/b.js", reason: "generated" }]);
  assert.deepEqual(waiting.step, { n: 2, of: 6, name: "Read every file" }, "a waiting leave-out keeps step 2 open");
  assert.equal((await ok(state, "leave-out", "--reason", "generated", "--by", "agent", "--", "src/a.js")).already.length, 1,
    "a ticked file stays read");
  await ok(state, "leave-out", "--reason", "generated", "--by", "person", "--", "src/b.js");
  assert.deepEqual((await ok(state, "status")).step, { n: 3, of: 6, name: "Fix each finding" }, "the person's leave-out settles it");
  await refused("PASS_LEFT_OUT", state, "tick", "--by", "host:vibe64", "--", "src/b.js");

  // Add puts a left-out (or waiting) file back on the ledger unread; a file already on it to read stays as it is, and
  // only a file of the checkout goes on it.
  await refused("PASS_NOT_A_FILE", state, "add", "--by", "person", "--", "src/c.js");
  await writeFile(path.join(repo.root, "src/c.js"), "export const c = 3;\n");
  assert.deepEqual(await ok(state, "add", "--by", "person", "--", "src/a.js", "src/b.js", "src/c.js"),
    { added: ["src/b.js", "src/c.js"], already: ["src/a.js"], unread: 2 });
  await ok(state, "leave-out", "--reason", "vendored", "--by", "agent", "--", "src/c.js");
  assert.deepEqual((await ok(state, "add", "--by", "person", "--", "src/c.js")).added, ["src/c.js"], "Add settles a waiting file");
  const added = await ok(state, "status");
  assert.deepEqual([added.ledger.waiting, added.ledger.unread], [[], ["src/b.js", "src/c.js"]]);
  await ok(state, "abandon", "review", "--reason=-only refusals here");
  assert.deepEqual(await ok(state, "status"), { run: null, queue: null, command: COMMAND });
  await rm(path.join(repo.root, "src/c.js"));
});

test("a whole run walks from start through each step to its record commit", async () => {
  const state = repo.stateDir("whole");
  const started = await ok(state, "start", "review", "--whole", "--request", "Review the whole app.");
  assert.equal(started.run.schema, "genesis.pass.v1");
  assert.deepEqual(started.run.scope, { kind: "whole" });
  assert.equal(started.run.request, "Review the whole app.");
  const leftOutByRule = [{ path: "genesis/blueprint.md", reason: "genesis" }, { path: "package-lock.json", reason: "lockfile" }];
  assert.deepEqual(started.ledger, { total: 4, leftOut: leftOutByRule });
  const status = await ok(state, "status", "review");
  assert.deepEqual(status.step, { n: 2, of: 6, name: "Read every file" });
  assert.deepEqual([status.ledger.unread, status.ledger.unreadCount, status.ledger.leftOut], [["src/a.js", "src/b.js"], 2, leftOutByRule]);
  assert.deepEqual([status.head, status.command], [head(), COMMAND]);

  assert.deepEqual(await ok(state, "tick", "--by", "host:vibe64", "--", "src/a.js"), { ticked: ["src/a.js"], already: [], unread: 1 });
  assert.deepEqual(await ok(state, "tick", "--by", "host:vibe64", "--", "src/a.js", "src/b.js"),
    { ticked: ["src/b.js"], already: ["src/a.js"], unread: 0 });
  assert.deepEqual((await ok(state, "status")).steps.map(({ step }) => step), ["started", "read"], "the last tick writes read");

  assert.deepEqual(await ok(state, "fix", "add", "--test=tests/b.test.js", "--file", "src/b.js", "--", "-1 is off by one"), { n: 1 });
  await refused("PASS_STEP_UNPROVEN", state, "step", "fixed");
  await refused("PASS_FINDING_UNKNOWN", state, "fix", "dismiss", "2", "--reason", "none");
  await refused("PASS_COMMIT_INVALID", state, "fix", "check", "1", "--commit", head(), "--red-exit", "1", "--red-ref", "r",
    "--green-exit", "0", "--green-ref", "g", "--by", "host:vibe64");
  const fix = await repo.commit({ "tests/b.test.js": "// b is 2\n" }, "Fix b");
  const evidence = ["--commit", fix, "--red-ref", "chk-red", "--green-ref", "chk-green", "--by", "host:vibe64"];
  await refused("PASS_FIX_NOT_RED", state, "fix", "check", "1", "--red-exit", "0", "--green-exit", "0", ...evidence);
  await refused("PASS_FIX_NOT_GREEN", state, "fix", "check", "1", "--red-exit", "1", "--green-exit", "1", ...evidence);
  const finding = await ok(state, "fix", "check", "1", "--red-exit", "1", "--green-exit", "0", ...evidence);
  assert.deepEqual([finding.n, finding.summary, finding.state], [1, "-1 is off by one", "proven"]);
  assert.deepEqual(finding.proof, { commit: fix, red: { exit: 1, ref: "chk-red" }, green: { exit: 0, ref: "chk-green" }, by: "host:vibe64" });
  await refused("PASS_FINDING_PROVEN", state, "fix", "dismiss", "1", "--reason", "late");

  const fixed = await ok(state, "step", "fixed");
  assert.deepEqual([fixed.step.step, fixed.step.evidence, fixed.current],
    ["fixed", { findings: 1, proven: 1, dismissed: 0 }, { n: 4, of: 6, name: "Review and Deslop" }]);
  const parent = execFileSync("git", ["rev-parse", `${fix}^`], { cwd: repo.root, encoding: "utf8" }).trim();
  await refused("PASS_STEP_UNPROVEN", state, "step", "reviewed", "--through", parent);
  await ok(state, "step", "reviewed", "--through", "HEAD");
  const { tree } = await ok(state, "status");
  await refused("PASS_STEP_UNPROVEN", state, "step", "verified", "--head", head(), "--tree", "another", "--exit", "0", "--ref", "chk-all",
    "--by", "host:vibe64");
  await refused("PASS_STEP_UNPROVEN", state, "step", "verified", "--checkpoint");
  assert.equal((await pass(state, "step", "verified", "--checkpoint", "--head", head())).exitCode, 1, "a checkpoint takes no evidence");
  const verified = await ok(state, "step", "verified", "--head", head(), "--tree", tree, "--exit", "0", "--ref", "chk-all",
    "--by", "host:vibe64");
  assert.deepEqual([verified.current, verified.step.step, verified.step.by], [{ n: 6, of: 6, name: "Finish" }, "verified", "host:vibe64"]);

  const before = head();
  const finished = await ok(state, "finish", "--no-next");
  assert.deepEqual([finished.recordCommit, finished.recorded, finished.next], [head(), true, null]);
  const record = JSON.parse(execFileSync("git", ["show", "HEAD:genesis/passes-added.json"], { cwd: repo.root, encoding: "utf8" }));
  assert.deepEqual(record.review, { lastRun: finished.recordedAt }, "Review is recorded where Genesis records it");
  const message = execFileSync("git", ["log", "-1", "--format=%s"], { cwd: repo.root, encoding: "utf8" }).trim();
  assert.equal(message, `Pass finished: Review at ${before.slice(0, 7)}`);
  assert.equal(existsSync(path.join(state, "review", "run")), false);
  assert.equal((await readdir(path.join(state, "review", "done"))).length, 1, "the run moved to done/ whole");
});

test("since-last reads only what changed after the pass's record", async () => {
  const state = repo.stateDir("since");
  const recorded = head();
  await repo.commit({ "src/b.js": "export const b = 2;\nexport const c = 3;\n", "package-lock.json": "{ }\n" }, "Change b");
  const { run, ledger } = await ok(state, "start", "review", "--since-last");
  assert.deepEqual(run.scope, { kind: "since", since: recorded });
  assert.deepEqual(ledger, { total: 2, leftOut: [{ path: "package-lock.json", reason: "lockfile" }] });
  assert.deepEqual((await ok(state, "status")).ledger.unread, ["src/b.js"]);
  await ok(state, "abandon", "review", "--reason", "seen enough");
});

test("the queue runs in the Master pass's order, since-last falling back to whole without a record", async () => {
  const state = repo.stateDir("queue");
  assert.deepEqual(await ok(state, "queue", "next"), { next: null });
  const queue = await ok(state, "queue", "add", "data-pass", "security-pass", "--since-last", "--verify", "end");
  assert.equal(queue.schema, "genesis.pass-queue.v1");
  assert.deepEqual(queue.items.map(({ pass: id, state: itemState }) => [id, itemState]),
    [["security-pass", "queued"], ["data-pass", "queued"]]);
  const first = await ok(state, "queue", "next");
  assert.deepEqual([first.run.pass, first.run.scope, first.run.queueId], ["security-pass", { kind: "whole" }, queue.id]);
  await refused("PASS_RUN_OPEN", state, "queue", "next");
  await refused("PASS_RUN_OPEN", state, "queue", "clear");
  await refused("PASS_QUEUE_INVALID", state, "queue", "add", "review", "--whole");
  await ok(state, "abandon", "security-pass", "--reason", "stop");
  assert.equal((await ok(state, "queue", "next")).run.pass, "data-pass");
  await ok(state, "abandon", "data-pass", "--reason", "stop");
  assert.deepEqual(await ok(state, "queue", "next"), { next: null });
  assert.deepEqual((await ok(state, "queue")).queue.items.map((item) => item.state), ["abandoned", "abandoned"]);
  assert.deepEqual(await ok(state, "queue", "clear"), { cleared: true });
});
