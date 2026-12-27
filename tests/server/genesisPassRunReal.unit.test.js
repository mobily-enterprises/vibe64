// Vibe64's pass adapter (genesisPassRun.js) against the real Genesis pass procedure, not its stand-in: the installed
// genesis-compiler, run as the adapter's default runner runs it on a managed host, in the editor's own process with its
// Git through the command spawner, in a tiny Genesis project of its own. A whole Deslop run walks every step to its
// record commit, with Vibe64's evidence (`host:vibe64`) for its ticks, its finding's red and green and its
// verification; then a queue of two passes verified at its end runs its first to a checkpoint and finishes it, which
// starts the second. Genesis's host mode (GENESIS_PASS_HOST) gives a pass prompt Vibe64 composes only the agent's own
// steps, and a run with nothing to read starts at its fixing step. One repository serves the file, its tests in order.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { genesisCommandShimDirectory, initializeGenesisProject, renderGenesisPrompt } from "@local/vibe64-genesis/server";
import { assertCommandSpawnerRuns, startCommandSpawner } from "../../packages/vibe64-execution/src/server/engines/commandSpawner.js";
import { createGenesisPassRun } from "../../packages/vibe64-terminals/src/server/genesisPassRun.js";
import { recordChildProcessStarts } from "./childProcessStarts.js";

const GENESIS = path.join(genesisCommandShimDirectory(), "genesis");
// A real Genesis call starts Node and runs Git a few times: the steps below are some 25 of them.
const TIMEOUT = { timeout: 120_000 };
let base;
let root;
let context;

// The adapter as the editor runs it: its default runner.
const passRun = createGenesisPassRun();
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const head = () => git("rev-parse", "HEAD");
async function commit(files, message) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  git("add", "-A");
  git("commit", "-q", "-m", message);
  return head();
}
/** The adapter's refusal: a 409 carrying Genesis's PASS_ code, its whole answer as details. */
const refusal = (code, check = () => true) => (error) => error.statusCode === 409 && error.code === code && check(error);
// Genesis names a run by its pass and the second it started (genesis-compiler pass-start.js runId), so a Deslop started in
// the second the one before it started would end in its done folder, already taken (ENOTEMPTY): a second Deslop starts
// once that second is over.
let deslopRun = null;
const genesisSecond = () => new Date().toISOString().replace(/\.\d+Z$/u, "Z").replace(/[-:]/gu, "");
async function pastSecondOf(runId) {
  while (runId && runId.endsWith(`-${genesisSecond()}`)) await delay(20);
}

before(async () => {
  // The editor's command spawner, as the editor starts it: Genesis's Git goes through it, never the editor itself.
  startCommandSpawner();
  await assertCommandSpawnerRuns();
  base = await mkdtemp(path.join(os.tmpdir(), "genesis-pass-real-"));
  root = path.join(base, "source");
  await mkdir(root);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Pass Real");
  git("config", "user.email", "pass-real@example.invalid");
  git("config", "commit.gpgsign", "false");
  await writeFile(path.join(root, "src.js"), "export const a = 1;\n");
  await initializeGenesisProject({ projectRoot: root });
  await commit({ "lib/b.js": "export const b = 2;\n", "genesis/blueprint.md": "# Blueprint\n\nA tiny library.\n" }, "Start");
  const trusted = path.join(base, "trusted");
  context = { runtime: { store: { paths: () => ({ trustedRecordsRoot: trusted }) } }, session: { sessionId: "session-1" }, sourceRoot: root };
}, TIMEOUT);
after(() => rm(base, { recursive: true, force: true }));

/** The pass commands a prompt's text names through Vibe64's command, `fix add` and the like as one. */
function namedPassCommands(text) {
  return new Set([...text.replace(/\s+/gu, " ").matchAll(/`vibe64-helper pass ([a-z-]+)(?: ([a-z-]+))?/gu)]
    .map(([, command, operand]) => (command === "fix" ? `fix ${operand}` : command)));
}
/** A prompt's section, from its heading to the next section heading or the prompt's end. */
function promptSection(prompt, heading) {
  const start = prompt.indexOf(`\n${heading}\n`);
  assert.ok(start >= 0, `the prompt has ${heading}`);
  const rest = prompt.slice(start + heading.length + 2);
  const end = rest.search(/\n(?:PASS [A-Z]+|SCREENSHOTS|MASTER PASS)\n/u);
  return end < 0 ? rest : rest.slice(0, end);
}
const AGENT_PASS_COMMANDS = ["tick", "add", "leave-out", "fix add", "fix check", "fix dismiss"];
const HOST_PASS_COMMANDS = ["start", "step", "review", "verify", "finish", "abandon", "queue"];
/** A pass prompt composed for a host: its PASS LEDGER and PASS REPORT name only the agent's steps, and say the host's. */
function assertHostedPassPrompt(prompt) {
  const ledger = promptSection(prompt, "PASS LEDGER");
  const report = promptSection(prompt, "PASS REPORT");
  const named = namedPassCommands(`${ledger}\n${report}`);
  for (const command of AGENT_PASS_COMMANDS) assert.ok(named.has(command), `PASS LEDGER names \`vibe64-helper pass ${command}\``);
  assert.deepEqual([...named].filter((command) => !["status", ...AGENT_PASS_COMMANDS].includes(command)), [],
    "PASS LEDGER and PASS REPORT name only the agent's own pass commands");
  assert.deepEqual([...namedPassCommands(prompt)].filter((command) => HOST_PASS_COMMANDS.includes(command)), [],
    "nothing in the prompt tells the agent to run the host's steps");
  assert.doesNotMatch(prompt, /genesis pass /u, "the prompt names Vibe64's command, never Genesis's own");
  assert.match(ledger.replace(/\s+/gu, " "),
    /The host starts this run, records what was read, runs the checks, the review and the final check, and finishes it/u);
  assert.match(report.replace(/\s+/gu, " "), /recorded only by its last step, which the host runs/u);
}

test("a pass prompt Vibe64 composes names only the agent's steps, which Genesis without host mode does not", TIMEOUT, async () => {
  const request = "Security pass the whole app.";
  const hosted = await renderGenesisPrompt({ action: { genesisTask: "security-pass" }, environment: process.env,
    input: { automaticGenesisTask: true, request }, onGenesisUnavailable: (error) => { throw error; }, projectRoot: root });
  assert.equal(hosted.context.task, "security-pass");
  assertHostedPassPrompt(hosted.prompt);

  // The same Genesis, naming the same command but with no host, gives the agent every step: start to finish.
  const env = { ...process.env, GENESIS_PASS_COMMAND: "vibe64-helper pass" };
  delete env.GENESIS_PASS_HOST;
  const standalone = execFileSync(process.execPath, [GENESIS, "prompt", "--task", "security-pass", request], { cwd: root, env, encoding: "utf8" });
  assert.throws(() => assertHostedPassPrompt(standalone), assert.AssertionError);
  assert.ok(["start", "step", "review", "verify", "finish"].every((command) => namedPassCommands(standalone).has(command)));
});

test("a whole run walks every step with Vibe64's evidence and finishes with its record commit", TIMEOUT, async () => {
  const started = await passRun.start(context, { pass: "deslop", scope: { kind: "whole" } });
  deslopRun = started.run.runId;
  const schema = started.run.schema;
  assert.equal(schema, "genesis.pass.v1");
  assert.deepEqual([started.run.pass, started.run.scope, started.run.startCommit], ["deslop", { kind: "whole" }, head()]);
  assert.ok(started.ledger.leftOut.every(({ path: file, reason }) => file && reason), "start lists each file left out with its reason");
  await assert.rejects(passRun.start(context, { pass: "deslop", scope: { kind: "whole" } }), refusal("PASS_RUN_OPEN"));

  const status = await passRun.status(context, { pass: "deslop" });
  assert.equal(status.run.schema, schema);
  assert.deepEqual(status.step, { n: 2, of: 6, name: "Read every file" });
  assert.ok(Array.isArray(status.ledger.leftOut), "status lists the files left out, each with its reason");
  assert.equal(status.ledger.unreadCount, status.ledger.unread.length);
  assert.ok(status.ledger.unread.includes("src.js") && status.ledger.unread.includes("lib/b.js"));
  assert.equal(status.command, "vibe64-helper pass", "Genesis names the host's command");
  // A file off the ledger is refused, ticking none of the files named.
  await assert.rejects(passRun.tick(context, { files: ["src.js", "nowhere.js"], by: "host:vibe64" }),
    refusal("PASS_NOT_IN_LEDGER", (error) => error.details.paths.includes("nowhere.js")));

  // A leave-out Vibe64 sends for the AI waits for the person, whose own leave-out settles it; a reason may start with a dash.
  const waiting = await passRun.leaveOut(context, { files: ["lib/b.js"], reason: "- generated by the build", by: "host:vibe64" });
  assert.deepEqual([waiting.leftOut, waiting.waiting], [[], ["lib/b.js"]]);
  const unread = status.ledger.unread.filter((file) => file !== "lib/b.js");
  const ticked = await passRun.tick(context, { files: unread, by: "host:vibe64" });
  assert.deepEqual([ticked.ticked, ticked.already, ticked.unread], [unread, [], 0]);
  const held = await passRun.status(context);
  assert.deepEqual([held.step.n, held.ledger.waiting], [2, [{ path: "lib/b.js", reason: "- generated by the build" }]]);
  assert.deepEqual((await passRun.leaveOut(context, { files: ["lib/b.js"], reason: "generated", by: "person" })).leftOut, ["lib/b.js"]);
  const read = await passRun.status(context);
  assert.deepEqual(read.step, { n: 3, of: 6, name: "Fix each finding" });
  assert.deepEqual(read.steps.map(({ step, by }) => [step, by]), [["started", "agent"], ["read", "person"]]);

  // A finding, proven by Vibe64's red (1) and green (0) runs of its tests; a summary may start with a dash.
  assert.deepEqual(await passRun.fixAdd(context, { summary: "-0 is taken as a count", tests: ["src.test.js"], files: ["src.js"] }), { n: 1 });
  const fix = await commit({ "src.js": "export const a = 2;\n", "src.test.js": "// a is 2\n" }, "Fix a");
  await assert.rejects(passRun.step(context, { step: "fixed" }), refusal("PASS_STEP_UNPROVEN"));
  await assert.rejects(passRun.fixCheck(context, { n: 1, commit: fix, red: { exit: 0, ref: "chk-red" }, green: { exit: 0, ref: "chk-green" } }),
    refusal("PASS_FIX_NOT_RED"));
  const proven = await passRun.fixCheck(context, { n: 1, commit: fix, red: { exit: 1, ref: "chk-red" }, green: { exit: 0, ref: "chk-green" } });
  assert.deepEqual([proven.n, proven.summary, proven.state], [1, "-0 is taken as a count", "proven"]);
  assert.deepEqual(proven.proof, { commit: fix, red: { exit: 1, ref: "chk-red" }, green: { exit: 0, ref: "chk-green" }, by: "host:vibe64" });

  // A coverage finding (the contract's addendum 1, F69): Genesis keeps its break and records its digest, which a host's
  // proof names with its runs' per-test results; Genesis judges them, red that didn't fail refused as not red.
  const breakPatch = path.join(base, "coverage-break.patch");
  await writeFile(breakPatch, "diff --git a/src.js b/src.js\n--- a/src.js\n+++ b/src.js\n@@ -1 +1 @@\n-export const a = 2;\n+export const a = 3;\n");
  const covered = await passRun.fixAdd(context, { summary: "a's value is untested", tests: ["src.test.js"], files: ["src.js"], kind: "coverage", breakPatch });
  const recorded = (await passRun.status(context)).findings.find(({ n }) => n === covered.n).break;
  assert.match(recorded.sha256, /^sha256:[0-9a-f]{64}$/u);
  const side = (passed, failed) => ({ runner: "node --test", passed, failed, skipped: 0, failing: failed ? ["src.test.js > a is 2"] : [] });
  const broke = { exit: 1, ref: "chk-broken" };
  const whole = { exit: 0, ref: "chk-head" };
  const coverage = (results) => passRun.fixCheck(context, { n: covered.n, commit: fix, red: broke, green: whole, results });
  await assert.rejects(coverage(undefined), refusal("PASS_FIX_RESULTS_REQUIRED"));
  await assert.rejects(coverage({ red: side(0, 1), green: side(1, 0), break: `sha256:${"0".repeat(64)}` }), refusal("PASS_FIX_BREAK_MISMATCH"));
  await assert.rejects(coverage({ red: side(1, 0), green: side(1, 0), break: recorded.sha256 }), refusal("PASS_FIX_NOT_RED"));
  const coveredProof = await coverage({ red: side(0, 1), green: side(1, 0), break: recorded.sha256 });
  assert.equal(coveredProof.state, "proven");
  assert.deepEqual(coveredProof.proof, {
    commit: fix,
    break: recorded,
    red: { ...broke, ...side(0, 1) },
    green: { ...whole, ...side(1, 0) },
    by: "host:vibe64"
  });

  // A harness finding: its runs before and after the fix both green, the same test names, each with its time.
  const harness = await passRun.fixAdd(context, { summary: "the suite waits a second", tests: ["src.test.js"], kind: "harness" });
  const ran = (tests, durationMs) => ({ runner: "node --test", passed: tests.length, failed: 0, skipped: 0, failing: [], tests, durationMs });
  const was = { exit: 0, ref: "chk-before" };
  const now = { exit: 0, ref: "chk-after" };
  const timed = (before, after) => passRun.fixCheck(context, { n: harness.n, commit: fix, red: was, green: now, results: { before, after } });
  await assert.rejects(timed(ran(["src.test.js > a is 2"], 1200), ran(["src.test.js > a"], 40)), refusal("PASS_FIX_TESTS_CHANGED"));
  const timedProof = await timed(ran(["src.test.js > a is 2"], 1200), ran(["src.test.js > a is 2"], 40));
  assert.equal(timedProof.state, "proven");
  assert.deepEqual(timedProof.proof, {
    commit: fix,
    before: { ...was, ...ran(["src.test.js > a is 2"], 1200) },
    after: { ...now, ...ran(["src.test.js > a is 2"], 40) },
    by: "host:vibe64"
  });
  const kinds = (await passRun.status(context)).findings.map(({ n, kind, state }) => [n, kind ?? "behaviour", state]);
  assert.deepEqual(kinds, [[1, "behaviour", "proven"], [covered.n, "coverage", "proven"], [harness.n, "harness", "proven"]]);

  const fixed = await passRun.step(context, { step: "fixed" });
  assert.deepEqual([fixed.step.step, fixed.current], ["fixed", { n: 4, of: 6, name: "Review and Deslop" }]);
  await assert.rejects(passRun.step(context, { step: "reviewed" }), { statusCode: 400, code: "vibe64_genesis_pass_input_invalid" });
  const reviewed = await passRun.step(context, { step: "reviewed", through: "HEAD" });
  assert.deepEqual([reviewed.step.evidence.through, reviewed.current.n], [fix, 5]);

  // Finish is refused until the verification holds, changing nothing.
  await assert.rejects(passRun.finish(context, { next: false }),
    refusal("PASS_STEPS_MISSING", (error) => JSON.stringify(error.details.missing) === JSON.stringify(["verified"])));
  const { tree } = await passRun.status(context);
  await assert.rejects(passRun.step(context, { step: "verified", head: fix, tree, exit: 1, ref: "chk-all" }), refusal("PASS_STEP_UNPROVEN"));
  const verified = await passRun.step(context, { step: "verified", head: fix, tree, exit: 0, ref: "chk-all" });
  assert.deepEqual(verified.step.evidence, { head: fix, tree, exit: 0, ref: "chk-all" });
  assert.equal(verified.step.by, "host:vibe64");
  assert.deepEqual(verified.current, { n: 6, of: 6, name: "Finish" });

  const finished = await passRun.finish(context, { next: false });
  assert.deepEqual([finished.recorded, finished.recordCommit, finished.next], [true, head(), null]);
  assert.notEqual(finished.recordCommit, fix);
  assert.equal(git("show", "--name-only", "--format=%s", finished.recordCommit), `Pass finished: Deslop at ${fix.slice(0, 7)}\n\ngenesis/passes.json`);
  assert.equal(JSON.parse(await readFile(path.join(root, "genesis", "passes.json"), "utf8")).deslop.lastRun, finished.recordedAt);
  const closed = await passRun.status(context);
  assert.deepEqual([closed.run, closed.queue], [null, null]);
});

test("a run with nothing to read since the pass's last record is read at its start, at its fixing step", TIMEOUT, async () => {
  await pastSecondOf(deslopRun);
  const started = await passRun.start(context, { pass: "deslop", scope: { kind: "since-last" } });
  deslopRun = started.run.runId;
  assert.equal(started.run.scope.kind, "since");
  const status = await passRun.status(context, { pass: "deslop" });
  assert.equal(status.ledger.unreadCount, 0);
  assert.deepEqual(status.step, { n: 3, of: 6, name: "Fix each finding" });
  assert.deepEqual(status.steps.map(({ step, by, evidence }) => [step, by, evidence]),
    [["started", "agent", { files: started.ledger.total }], ["read", "agent", { files: started.ledger.total }]]);
  await passRun.abandon(context, { pass: "deslop", reason: "nothing to read" });
  assert.equal((await passRun.status(context)).run, null);
});

// 27 Dec 2026, live: `vibe64-helper pass fix add … --kind harness` failed with "genesis pass fix add failed (exit 1):
// {"code":"ERR_PARSE_ARGS_UNKNOWN_OPTION","message":"Unknown option '--kind'…"}": the in-process command line took no
// --kind or --break, though Genesis 1.11.2's own `fix add` does (the pass contract's addendum 1).
test("a finding of each kind reaches Genesis's state: harness, coverage with its break, and behaviour", TIMEOUT, async () => {
  await passRun.start(context, { pass: "security-pass", scope: { kind: "whole" } });
  const patch = "diff --git a/src.js b/src.js\n--- a/src.js\n+++ b/src.js\n@@ -1 +1 @@\n-export const a = 2;\n+export const a = 3;\n";
  const breakPatch = path.join(base, "break.patch");
  await writeFile(breakPatch, patch);
  assert.deepEqual(await passRun.fixAdd(context, { summary: "the suite waits", tests: ["src.test.js"], kind: "harness" }), { n: 1 });
  assert.deepEqual(await passRun.fixAdd(context, { summary: "a is untested", tests: ["src.test.js"], files: ["src.js"],
    kind: "coverage", breakPatch }), { n: 2 });
  assert.deepEqual(await passRun.fixAdd(context, { summary: "a is wrong", tests: ["src.test.js"] }), { n: 3 });
  const { findings } = await passRun.status(context, { pass: "security-pass" });
  assert.deepEqual(findings.map(({ n, kind, state }) => [n, kind, state]),
    [[1, "harness", "open"], [2, "coverage", "open"], [3, "behaviour", "open"]]);
  assert.deepEqual(findings[1].break, { sha256: `sha256:${createHash("sha256").update(patch).digest("hex")}`, files: ["src.js"] });
  assert.ok(!("break" in findings[0]) && !("break" in findings[2]), "only a coverage finding records a break");
  await passRun.abandon(context, { pass: "security-pass", reason: "kinds recorded" });
});

test("a queue verified at its end takes a checkpoint for its first pass, whose finish starts the next", TIMEOUT, async () => {
  assert.deepEqual(await passRun.queueNext(context), { next: null });
  const queue = await passRun.queueAdd(context, { passes: ["deslop", "quality-pass"], scope: "whole", verify: "end", request: "Master pass the whole app." });
  assert.equal(queue.schema, "genesis.pass-queue.v1");
  assert.deepEqual(queue.items.map(({ pass, state }) => [pass, state]), [["quality-pass", "queued"], ["deslop", "queued"]]);
  assert.deepEqual((await passRun.queue(context)).queue, queue);

  const first = await passRun.queueNext(context);
  assert.deepEqual([first.run.pass, first.run.scope, first.run.queueId], ["quality-pass", { kind: "whole" }, queue.id]);
  await assert.rejects(passRun.queueNext(context), refusal("PASS_RUN_OPEN"));
  const { ledger } = await passRun.status(context);
  await passRun.tick(context, { files: ledger.unread, by: "host:vibe64" });
  await passRun.step(context, { step: "fixed" });
  await passRun.step(context, { step: "reviewed", through: head() });
  const checkpoint = await passRun.step(context, { step: "verified", checkpoint: true });
  assert.deepEqual(checkpoint.step.evidence, { checkpoint: true, head: head() });

  await pastSecondOf(deslopRun);
  const finished = await passRun.finish(context);
  assert.equal(finished.recorded, true);
  assert.equal(finished.next.pass, "deslop");
  const next = await passRun.status(context);
  assert.deepEqual([next.run.pass, next.run.queueId, next.step.n], ["deslop", queue.id, 2]);
  assert.deepEqual(next.queue.items.map(({ pass, state }) => [pass, state]), [["quality-pass", "finished"], ["deslop", "running"]]);
  // The last pass of a queue verified at its end takes a real verification.
  await passRun.tick(context, { files: next.ledger.unread, by: "host:vibe64" });
  await passRun.step(context, { step: "fixed" });
  await passRun.step(context, { step: "reviewed", through: head() });
  await assert.rejects(passRun.step(context, { step: "verified", checkpoint: true }), refusal("PASS_STEP_UNPROVEN"));
});

// The first pass queue started on a managed host, 26 Dec 2026: "genesis pass queue add failed (exit 1):
// {"code":"EACCES",...open '.../editor-private/.../plans/passes/queue.json'"}". The adapter ran the `genesis` command
// through the execution gateway, which on a managed host is the execution helper, as the daemon, and that account
// cannot open the editor's private state. A pass command runs in the editor's own process instead, through Genesis's
// library: the adapter runs no command at all, and starts none in the editor, as Genesis's inspections start none.
test("a pass command runs in the editor's own process: no genesis command, and its Git through the spawner", TIMEOUT, async () => {
  const adapter = await readFile(new URL("../../packages/vibe64-terminals/src/server/genesisPassRun.js", import.meta.url), "utf8");
  assert.doesNotMatch(adapter, /runVibe64Command|vibe64-execution/u, "the adapter runs Genesis through no command gateway");
  const recorded = recordChildProcessStarts();
  let status;
  try {
    status = await passRun.status(context, {});
  } finally {
    recorded.stop();
  }
  assert.deepEqual(recorded.starts, []);
  assert.ok(status && typeof status === "object" && "queue" in status, JSON.stringify(status));
});
