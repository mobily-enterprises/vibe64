// A plan change with no answer within the helper's wait is judged from the plan itself (23 Dec 2026: a deep run's plan
// write took 26 s in Vibe64, `vibe64-helper plan write` gave up at 15.2 s saying only "Plan command timed out", the
// write landed all the same, and the AI wrote again from revisions that were no longer the plan's). Vibe64 goes on with
// a plan command whose caller stopped waiting, so the helper reads the plan once and says whether the change landed,
// has not landed yet, or can't land any more, with the revisions, and what to do next. A read keeps its message.
// The helper is made with a 0.2 s wait here, so no test waits 15 s.

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { planCommandSource } from "../../packages/vibe64-terminals/src/server/agentPlanCommand.js";
import { runCollecting, startPlanControl } from "./childInputTestHelpers.js";

const CONTROL_ENV = "VIBE64_TEST_PLAN_CONTROL";
const ANSWER_MS = 200;
// How the helper names its wait in what it says.
const WAITED = `${ANSWER_MS / 1000} s`;

const root = await mkdtemp(path.join(os.tmpdir(), "v64-plan-no-answer-"));
test.after(() => rm(root, { force: true, recursive: true }));
const helper = path.join(root, "vibe64-plan.mjs");
// An outcome waits longer than other changes, for the editor's own answer (F30): 1 s here.
const OUTCOME_MS = 1000;
await writeFile(helper, planCommandSource(CONTROL_ENV, "", { answerMs: ANSWER_MS, outcomeMs: OUTCOME_MS }));

const R1 = "1".repeat(64);
const R2 = "2".repeat(64);
const P1 = "a".repeat(64);
const P2 = "b".repeat(64);
const SENT = "# Ledger\n\n- [x] 1. Keep the totals\n- [ ] 2. Show them\n";
const BEFORE = { ok: true, available: true, revision: R1, progressRevision: P1, readThrough: "t1",
  text: "Status: active\n# Ledger\n\n- [ ] 1. Keep the totals\n- [ ] 2. Show them\n", progressText: "# Progress\n\n" };
// The plan as Vibe64 keeps the write: its own Status line, then the body sent.
const AFTER = { ...BEFORE, revision: R2, readThrough: "t2", text: "Status: active\n" + SENT.trim() + "\n" };

/** Never answers: a change Vibe64 is still working on, past any wait of the helper's. */
const never = () => new Promise(() => {});

async function runHelper(args, env, input = "") {
  const { code, stderr, stdout } = await runCollecting(process.execPath, [helper, ...args], { cwd: root, env: { PATH: process.env.PATH, ...env }, input });
  return { exitCode: code, stdout, stderr };
}

/** A session control whose `answer(fields)` answers each plan command, when it settles; it keeps each request. */
function control(t, answer) {
  return startPlanControl(t, { answer, directory: root, envName: CONTROL_ENV });
}

const write = { text: SENT, expectedRevision: R1, expectedProgressRevision: P1 };

test("a write that lands after the helper's wait is reported landed, with the revisions and readThrough the next change takes", async (t) => {
  // The write lands once the helper has given up waiting and asks to read the plan; that read waits for it as a read
  // waits for the plan's lock, and answers the plan as the write left it.
  const helperReads = Promise.withResolvers();
  const landed = helperReads.promise.then(() => ({ ok: true, revision: R2, progressRevision: P1, readThrough: "t2" }));
  const { env, requests } = await control(t, (fields) => {
    if (fields.operation === "write") return landed;
    helperReads.resolve();
    return landed.then(() => AFTER);
  });
  const result = await runHelper(["write"], env, JSON.stringify(write));
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    ok: true, landed: true, revision: R2, progressRevision: P1, readThrough: "t2",
    message: `plan write had no answer within ${WAITED}, but it landed: the plan holds what you sent. Don't run it again: your next change takes these revisions and readThrough.`
  });
  assert.deepEqual(requests.map(({ fields }) => [fields.operation, fields.all]), [["write", undefined], ["read", true]]);
});

test("a write not landed yet is reported so with the plan's current revisions, saying it can still land and what to do", async (t) => {
  const { env } = await control(t, (fields) => fields.operation === "write" ? never() : BEFORE);
  const result = await runHelper(["write"], env, JSON.stringify(write));
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.trim(), `plan write had no answer within ${WAITED}, and Vibe64 goes on with it, so it can still land: it has not landed yet, `
    + `and the plan is still at the revisions it expected (revision ${R1}, progressRevision ${P1}). Don't run it again now: wait a minute, then read the plan `
    + "(vibe64-helper plan read --all). If it holds your change, it landed; if it is still at these revisions, run it again with them.");
});

test("a write whose plan moved to other revisions without its text is reported refused, with the new revisions", async (t) => {
  const other = { ...BEFORE, revision: R2, text: "Status: active\n# Ledger\n\n- [ ] 1. Something else\n" };
  const { env } = await control(t, (fields) => fields.operation === "write" ? never() : other);
  const result = await runHelper(["write"], env, JSON.stringify(write));
  assert.equal(result.exitCode, 1);
  assert.equal(result.stderr.trim(), `plan write had no answer within ${WAITED}, and the plan is no longer at the revisions it expected: now (revision ${R2}, `
    + `progressRevision ${P1}), and it doesn't hold what you sent: another change came first, so yours was refused, and it can't land later. `
    + "Read the plan (vibe64-helper plan read --all) and make your change again from it, with its revisions.");
});

test("a progress-write that landed is told by its Progress", async (t) => {
  const progressText = "# Progress\n\n## Done\n\nItem 1.\n";
  const { env } = await control(t, (fields) => fields.operation === "progress-write" ? never()
    : { ...BEFORE, progressRevision: P2, readThrough: "t3", progressText });
  const result = await runHelper(["progress-write"], env, JSON.stringify({ progressText, expectedRevision: R1, expectedProgressRevision: P1 }));
  assert.equal(result.exitCode, 0, result.stderr);
  const printed = JSON.parse(result.stdout);
  assert.deepEqual([printed.landed, printed.revision, printed.progressRevision, printed.readThrough], [true, R1, P2, "t3"]);
});

test("a change whose plan can't be read either says it can't be told, and not to run it again yet", async (t) => {
  const { env, requests } = await control(t, never);
  const result = await runHelper(["complete"], env, JSON.stringify({ expectedRevision: R1, expectedProgressRevision: P1 }));
  assert.equal(result.exitCode, 1);
  assert.equal(result.stderr.trim(), `plan complete had no answer within ${WAITED}, and Vibe64 goes on with it, so it can still land, and reading the plan `
    + `to tell whether it has failed too: No answer within ${WAITED}. Don't run it again now: wait a minute, then read the plan (vibe64-helper plan read --all), `
    + "and run it again only if the plan does not hold your change, with the revisions that read gives.");
  assert.deepEqual(requests.map(({ fields }) => fields.operation), ["complete", "read"]);
});

test("a queue with no answer reads nothing and says the plan's revisions can't tell whether it landed", async (t) => {
  const { env, requests } = await control(t, never);
  const result = await runHelper(["queue"], env, JSON.stringify({ text: SENT }));
  assert.equal(result.exitCode, 1);
  assert.ok(result.stderr.startsWith(`plan queue had no answer within ${WAITED}, and Vibe64 goes on with it, so it can still land. The plan's revisions don't show it`), result.stderr);
  assert.match(result.stderr, /run it again only if that read shows it did not happen\.$/mu);
  assert.deepEqual(requests.map(({ fields }) => fields.operation), ["queue"]);
});

test("a read with no answer keeps its message and asks nothing more", async (t) => {
  const { env, requests } = await control(t, never);
  const result = await runHelper(["read", "--all"], env);
  assert.equal(result.exitCode, 1);
  assert.equal(result.stderr.trim(), "Plan command timed out. Read the current plan before retrying.");
  assert.deepEqual(requests.map(({ fields }) => fields.operation), ["read"]);
});

test("plan's help says a change with no answer goes on, and that the command reads the plan to say whether it landed", async () => {
  const result = await runHelper(["--help"], {});
  assert.equal(result.exitCode, 0, result.stderr);
  assert.ok(result.stdout.includes(`A change with no answer within ${WAITED} goes on in Vibe64 and can still land: the command then reads the plan and says whether it landed (landed: true, with the revisions the next change takes), has not landed yet, or can't be told`), result.stdout);
});

// F30 (live, 26 Dec 2026): a pass's outcome took 17.8 s, then 26 s, in the editor, the command gave up at 15 s, and the
// AI, told only that it might still land, never saw its refusal (uncommitted changes to two tracked files). An outcome
// waits for the editor's answer, past the wait of other changes, so its refusal reaches the AI with its reason.
test("an outcome waits past other changes' wait for the editor's answer, and its refusal reaches the AI with its reason", async (t) => {
  const refusal = "The session source holds uncommitted changes to 2 tracked files: .claude/settings.json, .codex/hooks.json.";
  const { env, requests } = await control(t, (fields) => fields.operation === "outcome"
    ? new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: refusal }), ANSWER_MS * 3)) : BEFORE);
  const result = await runHelper(["outcome"], env, JSON.stringify({ messageId: "m", turnId: "t", stage: "implementation",
    decision: "complete", explanation: "Done.", progress: true }));
  assert.equal(result.exitCode, 1);
  assert.equal(result.stderr.trim(), refusal);
  assert.deepEqual(requests.map(({ fields }) => fields.operation), ["outcome"]);
});

test("an outcome with no answer within its own wait says so, naming that wait", async (t) => {
  const { env } = await control(t, never);
  const result = await runHelper(["outcome"], env, JSON.stringify({ messageId: "m", turnId: "t", stage: "implementation",
    decision: "complete", explanation: "Done.", progress: true }));
  assert.equal(result.exitCode, 1);
  assert.ok(result.stderr.startsWith(`plan outcome had no answer within ${OUTCOME_MS / 1000} s, and Vibe64 goes on with it`), result.stderr);
});
