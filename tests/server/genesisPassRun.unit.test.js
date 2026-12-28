import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  GENESIS_PASS_WORDS, createGenesisPassRun
} from "../../packages/vibe64-terminals/src/server/genesisPassRun.js";

// Vibe64 reaches a pass's state only through Genesis's own pass commands (the pass contract of 26 Dec 2026): each call
// is one `genesis pass …` run in the session's source, with the editor-private state folder and `--json`, its answer
// Genesis's JSON; a refusal (exit 2) is a 409 carrying Genesis's code, any other exit a failure with Genesis's stderr.
const TRUSTED = "/editor/trusted/session-1";
const context = {
  runtime: { store: { paths: () => ({ trustedRecordsRoot: TRUSTED }) } },
  session: { sessionId: "session-1" },
  sourceRoot: "/sessions/session-1/source"
};

/** An adapter over a runGenesis that records each run and answers the next of `answers` (default: `{ ok: true }`). */
function recorded(answers = []) {
  const runs = [];
  const passRun = createGenesisPassRun({
    runGenesis: async (run) => {
      runs.push(run);
      return answers.shift() || { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
    }
  });
  return { passRun, runs };
}

const stateArgs = (dir) => ["--state-dir", dir, "--json"];

test("the state folder is the session's editor-private pass folder, never in its source", () => {
  const { passRun } = recorded();
  const dir = passRun.stateDir(context);
  assert.equal(dir, path.join(TRUSTED, "plans", "passes"));
  assert.ok(!dir.startsWith(context.sourceRoot));
});

test("every command runs Genesis's pass words in the source with the state folder, --json and the host's variables", async () => {
  const { passRun, runs } = recorded();
  const dir = passRun.stateDir(context);
  await passRun.status(context);
  assert.deepEqual(runs[0], {
    sourceRoot: context.sourceRoot,
    args: [...GENESIS_PASS_WORDS, "status", ...stateArgs(dir)],
    env: { GENESIS_PASS_COMMAND: "vibe64-helper pass", GENESIS_PASS_HOST: "vibe64" },
    stateDir: dir,
    commits: false
  });
  assert.deepEqual(GENESIS_PASS_WORDS, ["pass"]);
});

test("each method sends the contract's flags", async () => {
  const { passRun, runs } = recorded();
  const dir = passRun.stateDir(context);
  await passRun.start(context, { pass: "security-pass", scope: { kind: "whole" }, request: "Security pass" });
  await passRun.start(context, { pass: "data-pass", scope: { kind: "since-last" } });
  await passRun.start(context, { pass: "data-pass", scope: { kind: "since", since: "abc1234" } });
  await passRun.status(context, { pass: "data-pass" });
  await passRun.tick(context, { files: ["a.js", "b.js"], by: "host:vibe64" });
  await passRun.add(context, { files: ["c.js"], by: "person" });
  await passRun.leaveOut(context, { files: ["d.js"], reason: "vendored", by: "host:vibe64" });
  await passRun.fixAdd(context, { summary: "Refuse others' orders", tests: ["tests/a.test.js"], files: ["src/a.js"] });
  await passRun.fixCheck(context, { n: 1, commit: "f00", red: { exit: 1, ref: "c-1" }, green: { exit: 0, ref: "c-2" } });
  await passRun.fixDismiss(context, { n: 2, reason: "not a defect" });
  await passRun.step(context, { step: "fixed" });
  await passRun.step(context, { step: "reviewed", through: "e1" });
  await passRun.step(context, { step: "verified", head: "e2", tree: "h1", exit: 0, ref: "c-3" });
  await passRun.step(context, { step: "verified", checkpoint: true });
  await passRun.finish(context, { next: false });
  await passRun.finish(context);
  await passRun.abandon(context, { pass: "data-pass", reason: "the person stopped it" });
  await passRun.queueAdd(context, { passes: ["data-pass", "security-pass"], scope: "since-last", verify: "end", request: "Master pass" });
  await passRun.queueNext(context);
  await passRun.queue(context);
  const tail = stateArgs(dir);
  assert.deepEqual(runs.map((run) => run.args), [
    ["pass", "start", "security-pass", "--whole", "--request=Security pass", ...tail],
    ["pass", "start", "data-pass", "--since-last", ...tail],
    ["pass", "start", "data-pass", "--since", "abc1234", ...tail],
    ["pass", "status", "data-pass", ...tail],
    ["pass", "tick", "--by", "host:vibe64", ...tail, "--", "a.js", "b.js"],
    ["pass", "add", "--by", "person", ...tail, "--", "c.js"],
    ["pass", "leave-out", "--reason=vendored", "--by", "host:vibe64", ...tail, "--", "d.js"],
    ["pass", "fix", "add", "--test=tests/a.test.js", "--file=src/a.js", ...tail, "--", "Refuse others' orders"],
    ["pass", "fix", "check", "1", "--commit", "f00", "--red-exit", "1", "--red-ref", "c-1", "--green-exit", "0",
      "--green-ref", "c-2", "--by", "host:vibe64", ...tail],
    ["pass", "fix", "dismiss", "2", "--reason=not a defect", ...tail],
    ["pass", "step", "fixed", ...tail],
    ["pass", "step", "reviewed", "--through", "e1", ...tail],
    ["pass", "step", "verified", "--head", "e2", "--tree", "h1", "--exit", "0", "--ref", "c-3", "--by", "host:vibe64", ...tail],
    // A checkpoint carries none of a verification's evidence: Genesis refuses them beside it.
    ["pass", "step", "verified", "--checkpoint", ...tail],
    ["pass", "finish", "--no-next", ...tail],
    ["pass", "finish", ...tail],
    ["pass", "abandon", "data-pass", "--reason=the person stopped it", ...tail],
    ["pass", "queue", "add", "data-pass", "security-pass", "--since-last", "--verify", "end", "--request=Master pass", ...tail],
    ["pass", "queue", "next", ...tail],
    ["pass", "queue", ...tail]
  ]);
  // Only a finish commits (its record), so only a finish runs with the session's commit identity.
  assert.deepEqual(runs.filter((run) => run.commits).map((run) => run.args.slice(0, 2)), [["pass", "finish"], ["pass", "finish"]]);
});

// Genesis's option parser refuses `--reason -x` as ambiguous and reads a dash-led operand as an option
// (genesisPassRunReal.unit.test.js runs both against the real CLI).
test("files and a finding's summary go last, after --, and a written text goes as --name=value, so neither is read as an option", async () => {
  const { passRun, runs } = recorded();
  await passRun.tick(context, { files: ["--by", "person"], by: "host:vibe64" });
  await passRun.leaveOut(context, { files: ["x"], reason: "--by person", by: "host:vibe64" });
  await passRun.fixAdd(context, { summary: "-0 is taken as a count", tests: ["-t.js"] });
  assert.deepEqual(runs[0].args.slice(0, 4), ["pass", "tick", "--by", "host:vibe64"]);
  assert.deepEqual(runs[0].args.slice(-3), ["--", "--by", "person"]);
  assert.deepEqual(runs[1].args.slice(1, 4), ["leave-out", "--reason=--by person", "--by"]);
  assert.deepEqual([runs[2].args[3], ...runs[2].args.slice(-2)], ["--test=-t.js", "--", "-0 is taken as a count"]);
});

// A pass and a finding's number go before `--`, so one that starts with a dash would be Genesis's option: `pass status
// -- --root-mode=directory --project-root=/` pointed Genesis at another root (security pass, 26 Dec 2026).
test("a pass is named as Genesis names one and a finding by its number, so no operand before -- is ever an option", async () => {
  const { passRun, runs } = recorded();
  for (const pass of ["--root-mode=directory", "--project-root=/", "-x", "Security-pass", "a b", "../x", "x".repeat(42), ""]) {
    await assert.rejects(passRun.start(context, { pass, scope: { kind: "whole" } }), { statusCode: 400, code: "vibe64_genesis_pass_input_invalid" }, pass);
    await assert.rejects(passRun.abandon(context, { pass, reason: "stop" }), { code: "vibe64_genesis_pass_input_invalid" }, pass);
    await assert.rejects(passRun.queueAdd(context, { passes: ["data-pass", pass], scope: "whole" }), { code: "vibe64_genesis_pass_input_invalid" }, pass);
  }
  for (const pass of ["--project-root=/", "-x", "Data-pass"]) {
    await assert.rejects(passRun.status(context, { pass }), { code: "vibe64_genesis_pass_input_invalid" }, pass);
  }
  for (const n of ["--project-root=/", "-1", 0, 1.5, "one", null]) {
    await assert.rejects(passRun.fixCheck(context, { n, commit: "f00", red: { exit: 1, ref: "r" }, green: { exit: 0, ref: "g" } }),
      { code: "vibe64_genesis_pass_input_invalid" }, String(n));
    await assert.rejects(passRun.fixDismiss(context, { n, reason: "no" }), { code: "vibe64_genesis_pass_input_invalid" }, String(n));
  }
  assert.equal(runs.length, 0, "Genesis never ran");
  await passRun.status(context, { pass: "ui-masterclass-pass" });
  await passRun.fixDismiss(context, { n: "3", reason: "no" });
  assert.deepEqual(runs.map(({ args }) => args.slice(1, 4)), [["status", "ui-masterclass-pass", "--state-dir"], ["fix", "dismiss", "3"]]);
});

// The pass contract's addendum 1 (Genesis 1.11.2): fix add takes a kind, and a coverage fix its break, a patch Genesis
// keeps with the run. A fix of no kind named goes as before, which Genesis reads as behaviour.
test("fix add sends a fix's kind, and a coverage fix's break, as Genesis's own options, and refuses a break of any other kind", async () => {
  const { passRun, runs } = recorded();
  const tail = stateArgs(passRun.stateDir(context));
  const fix = { summary: "Totals are checked", tests: ["tests/total.test.js"] };
  await passRun.fixAdd(context, fix);
  await passRun.fixAdd(context, { ...fix, kind: "behaviour" });
  await passRun.fixAdd(context, { ...fix, kind: "harness" });
  await passRun.fixAdd(context, { ...fix, kind: "coverage", breakPatch: "/editor/tmp/break.patch" });
  assert.deepEqual(runs.map((run) => run.args), [
    ["pass", "fix", "add", "--test=tests/total.test.js", ...tail, "--", "Totals are checked"],
    ["pass", "fix", "add", "--test=tests/total.test.js", "--kind=behaviour", ...tail, "--", "Totals are checked"],
    ["pass", "fix", "add", "--test=tests/total.test.js", "--kind=harness", ...tail, "--", "Totals are checked"],
    ["pass", "fix", "add", "--test=tests/total.test.js", "--kind=coverage", "--break=/editor/tmp/break.patch", ...tail, "--", "Totals are checked"]
  ]);
  for (const input of [
    { kind: "coverage" }, { kind: "harness", breakPatch: "/editor/tmp/break.patch" }, { breakPatch: "/editor/tmp/break.patch" },
    { kind: "coverage", breakPatch: "break.patch" }, { kind: "--project-root=/" }, { kind: "Behaviour" }
  ]) {
    await assert.rejects(passRun.fixAdd(context, { ...fix, ...input }), { statusCode: 400, code: "vibe64_genesis_pass_input_invalid" }, JSON.stringify(input));
  }
  assert.equal(runs.length, 4, "Genesis never ran for a refused kind or break");
});

// A coverage or harness fix's check gives Genesis its runs' per-test results (`--results`, the addendum's JSON), one
// value after `=` (F69); a check with none sends none, as before.
test("fix check sends the runs' per-test results as --results, one JSON value", async () => {
  const { passRun, runs } = recorded();
  const tail = stateArgs(passRun.stateDir(context));
  const results = {
    red: { runner: "node --test", passed: 0, failed: 1, skipped: 0, failing: ["a > b"] },
    green: { runner: "node --test", passed: 1, failed: 0, skipped: 0, failing: [] },
    break: `sha256:${"a".repeat(64)}`
  };
  await passRun.fixCheck(context, { n: 2, commit: "f00", red: { exit: 1, ref: "c-1" }, green: { exit: 0, ref: "c-2" }, results });
  assert.deepEqual(runs[0].args, ["pass", "fix", "check", "2", "--commit", "f00", "--red-exit", "1", "--red-ref", "c-1", "--green-exit", "0",
    "--green-ref", "c-2", "--by", "host:vibe64", `--results=${JSON.stringify(results)}`, ...tail]);
});

test("the answer is Genesis's JSON, unchanged", async () => {
  const answer = { run: { pass: "data-pass", schema: "genesis.pass.v1" }, step: { n: 2, of: 6, name: "read" } };
  const { passRun } = recorded([{ exitCode: 0, stdout: `${JSON.stringify(answer)}\n`, stderr: "" }]);
  assert.deepEqual(await passRun.status(context), answer);
});

test("exit 2 is a refusal: a 409 with Genesis's code, message and whole answer as its details", async () => {
  const body = { ok: false, code: "PASS_STEPS_MISSING", message: "Run vibe64-helper pass status.", missing: ["read"] };
  const { passRun } = recorded([{ exitCode: 2, stdout: JSON.stringify(body), stderr: "" }]);
  await assert.rejects(passRun.finish(context, { next: false }), (error) => {
    assert.equal(error.code, "PASS_STEPS_MISSING");
    assert.equal(error.message, body.message);
    assert.equal(error.statusCode, 409);
    assert.deepEqual(error.details, body);
    return true;
  });
});

test("any other exit, or an answer that is no JSON object, is a failure carrying Genesis's stderr", async () => {
  const { passRun } = recorded([
    { exitCode: 1, stdout: "", stderr: "fatal: not a git repository" },
    { exitCode: 0, stdout: "not json", stderr: "" },
    { exitCode: 2, stdout: "", stderr: "boom" }
  ]);
  for (const subcommand of ["status", "status", "status"]) {
    await assert.rejects(passRun[subcommand](context), (error) => {
      assert.equal(error.code, "vibe64_genesis_pass_failed");
      assert.equal(error.statusCode, undefined, "a failure is no refusal: the route answers it as a 500");
      assert.match(error.message, /genesis pass status/u);
      return true;
    });
  }
  await assert.rejects(recorded([{ exitCode: 1, stdout: "", stderr: "fatal: not a git repository" }]).passRun.status(context),
    (error) => error.stderr === "fatal: not a git repository" && /not a git repository/u.test(error.message));
});

test("inputs the contract does not take are refused before Genesis runs", async () => {
  const { passRun, runs } = recorded();
  await assert.rejects(passRun.start(context, { pass: "data-pass", scope: { kind: "everything" } }), /whole, since or since-last/u);
  await assert.rejects(passRun.step(context, { step: "finished" }), /fixed, reviewed or verified/u);
  await assert.rejects(passRun.step(context, { step: "reviewed" }), { statusCode: 400, code: "vibe64_genesis_pass_input_invalid" });
  await assert.rejects(passRun.tick(context, { files: [], by: "host:vibe64" }), /files/u);
  await assert.rejects(passRun.tick(context, { files: ["a.js"], by: "agent" }), /host:vibe64 or person/u);
  await assert.rejects(passRun.status({ ...context, sourceRoot: "relative" }), /absolute/u);
  assert.equal(runs.length, 0);
});

test("the adapter is frozen", () => {
  assert.ok(Object.isFrozen(recorded().passRun));
});

// The owner, 28 Dec 2026: a pass finishes on its focused tests, its `verified` reported by host:focused-tests-only.
test("a verification is reported by host:vibe64 or host:focused-tests-only, never another", async () => {
  const { passRun, runs } = recorded([{ exitCode: 0, stdout: "{}", stderr: "" }]);
  const dir = passRun.stateDir(context);
  const ref = "focused tests only, no full run; none recorded";
  await passRun.step(context, { step: "verified", head: "e2", tree: "h1", exit: 0, ref, by: "host:focused-tests-only" });
  assert.deepEqual(runs[0].args, ["pass", "step", "verified", "--head", "e2", "--tree", "h1", "--exit", "0", "--ref", ref,
    "--by", "host:focused-tests-only", ...stateArgs(dir)]);
  await assert.rejects(passRun.step(context, { step: "verified", head: "e2", tree: "h1", exit: 0, ref, by: "host:other" }),
    { statusCode: 400, code: "vibe64_genesis_pass_input_invalid" });
  assert.equal(runs.length, 1);
});
