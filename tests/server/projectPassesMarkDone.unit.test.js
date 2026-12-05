import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { initializeGenesisProject } from "../../packages/vibe64-genesis/src/server/index.js";
import { passesDoneInputValidator } from "../../packages/vibe64-terminals/src/server/inputSchemas.js";
import { COVERAGE_METADATA, rememberCoverage } from "../../packages/vibe64-terminals/src/server/planReviewCoverage.js";
import { createProjectPasses } from "../../packages/vibe64-terminals/src/server/projectPasses.js";
import { ACTION_MARK_PASSES_DONE, createTerminalActions } from "../../packages/vibe64-terminals/src/server/terminalActions.js";
import { GENESIS_MASTER_PASS, GENESIS_PASSES } from "../fixtures/genesisPasses.js";

// Mark done in Passes: Review and Deslop are recorded as completed, through Genesis's own `passes done`, only when a
// finished plan's Review and Deslop covered exactly the changes since their last recorded run, which Git proves
// (planReviewCoverage.unit.test.js covers the proof itself). A real Genesis project in a real Git repository; the pass
// list stands in for Genesis's, its since-last runs at the commits each test names.

async function project(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-mark-done-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "sessions", "active", "session-1", "source");
  await mkdir(source, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: source, encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Vibe64 Test");
  git("config", "user.email", "vibe64@example.test");
  await initializeGenesisProject({ projectRoot: source });
  git("add", "-A");
  git("commit", "--quiet", "-m", "A Genesis project");
  const metadata = { source_path: source, source_path_authority: "managed_session_source", source_kind: "session_clone" };
  const session = { sessionId: "session-1", metadata };
  const store = {
    readMetadataValue: async (_id, name) => metadata[name],
    writeMetadataValue: async (_id, name, value) => { metadata[name] = value; }
  };
  // Each pass's since-last run, by pass id: the commit Genesis would name for its last recorded run.
  const sinceLast = {};
  const runtime = { stateRoot: path.join(root, "state"), store };
  // The session's agent-write lock, as the service holds it: `busy` stands for a Save or Update holding it.
  const lock = { held: [], busy: null };
  const passes = createProjectPasses({
    sessionContext: async () => ({ runtime, session }),
    runSessionWrite: async (sessionId, operation) => {
      if (lock.busy) throw lock.busy;
      lock.held.push(sessionId);
      return operation({ runtime, session });
    },
    listPasses: async () => ({
      unavailable: null,
      passes: GENESIS_PASSES.map((pass) => ({ ...pass, lastRun: null,
        runs: [...pass.runs, ...(sinceLast[pass.id] ? [{ id: "since-last", commit: sinceLast[pass.id], request: `${pass.title} since.` }] : [])] })),
      master: GENESIS_MASTER_PASS
    }),
    countCommits: async () => 0
  });
  const records = async () => Object.assign({}, ...await Promise.all(["genesis/passes.json", "genesis/passes-added.json"]
    .map(async (file) => JSON.parse(await readFile(path.join(source, file), "utf8").catch(() => "{}")))));
  return { source, git, metadata, session, store, sinceLast, passes, records, lock };
}

/** The plan's work committed from `base`, and its Review and Deslop's end remembered with the source clean. */
async function finishedPlan(p, base) {
  await writeFile(path.join(p.source, "form.js"), "export const form = { validated: true };\n");
  p.git("add", "-A");
  p.git("commit", "--quiet", "-m", "The plan's work");
  await rememberCoverage(p.store, p.session, base);
}

const refusal = (result) => JSON.stringify(result);

test("the Passes list offers Mark done for Review and Deslop only once Git proves the plan's Review and Deslop covered them", async (t) => {
  const p = await project(t);
  assert.deepEqual((await p.passes.readSessionPasses("session-1")).markDone, { review: false, deslop: false },
    "no finished plan's Review and Deslop to record");
  const recorded = p.git("rev-parse", "HEAD");
  await finishedPlan(p, recorded);
  assert.deepEqual((await p.passes.readSessionPasses("session-1")).markDone, { review: false, deslop: false },
    "neither pass has a recorded run the plan continued from");
  p.sinceLast.review = recorded.slice(0, 7);
  assert.deepEqual((await p.passes.readSessionPasses("session-1")).markDone, { review: true, deslop: false });
  p.sinceLast.deslop = recorded.slice(0, 7);
  assert.deepEqual((await p.passes.readSessionPasses("session-1")).markDone, { review: true, deslop: true });
  await writeFile(path.join(p.source, "form.js"), "unreviewed\n");
  assert.deepEqual((await p.passes.readSessionPasses("session-1")).markDone, { review: false, deslop: false },
    "a change after the review ends the proof");
});

test("Mark done records the covered passes through Genesis and uses up the proof; anything else is refused and records nothing", async (t) => {
  const p = await project(t);
  const recorded = p.git("rev-parse", "HEAD");
  await finishedPlan(p, recorded);
  p.sinceLast.review = recorded;
  const before = await p.records();
  const proof = p.metadata[COVERAGE_METADATA];

  // Deslop has no recorded run the plan continued from; an unknown pass and no pass are refused before anything else.
  for (const [passIds, code] of [[["review", "deslop"], "vibe64_plan_review_not_covered"], [["deslop"], "vibe64_plan_review_not_covered"],
    [["review", "security-pass"], "vibe64_plan_review_pass_unknown"], [[], "vibe64_plan_review_pass_unknown"]]) {
    const result = await p.passes.markPassesDone("session-1", { passIds });
    assert.equal(result.ok, false, JSON.stringify(passIds));
    assert.match(refusal(result), new RegExp(code, "u"), JSON.stringify(passIds));
  }
  assert.deepEqual(await p.records(), before, "nothing was recorded");
  assert.equal(p.git("status", "--porcelain"), "", "nothing changed in the source");
  assert.equal(p.metadata[COVERAGE_METADATA], proof, "the proof is kept");

  p.sinceLast.deslop = recorded;
  const done = await p.passes.markPassesDone("session-1", { passIds: ["deslop", "review"] });
  assert.equal(done.ok, true, refusal(done));
  const after = await p.records();
  assert.ok(Date.parse(after.review) && Date.parse(after.deslop), JSON.stringify(after));
  assert.equal(p.metadata[COVERAGE_METADATA], "", "the proof is used up");
  assert.deepEqual(done.markDone, { review: false, deslop: false }, "the list it answers with offers Mark done no more");
  assert.ok(p.git("status", "--porcelain").split("\n").every((line) => /genesis\/passes(-added)?\.json$/u.test(line)),
    "only Genesis's pass record changed, for the project's Save to commit");
  assert.match(refusal(await p.passes.markPassesDone("session-1", { passIds: ["review"] })), /vibe64_plan_review_not_covered/u,
    "a used-up proof marks nothing done again");
});

test("Mark done on one pass's row leaves the other's Mark done offered until it is recorded too", async (t) => {
  const p = await project(t);
  const recorded = p.git("rev-parse", "HEAD");
  await finishedPlan(p, recorded);
  Object.assign(p.sinceLast, { review: recorded, deslop: recorded });
  const review = await p.passes.markPassesDone("session-1", { passIds: ["review"] });
  assert.equal(review.ok, true, refusal(review));
  assert.deepEqual(review.markDone, { review: false, deslop: true }, "Deslop's Mark done stays");
  const deslop = await p.passes.markPassesDone("session-1", { passIds: ["deslop"] });
  assert.equal(deslop.ok, true, refusal(deslop));
  assert.deepEqual(deslop.markDone, { review: false, deslop: false });
  const after = await p.records();
  assert.ok(Date.parse(after.review) && Date.parse(after.deslop), JSON.stringify(after));
  assert.equal(p.metadata[COVERAGE_METADATA], "", "the proof is used up");
});

test("Mark done records only inside the session's agent-write lock, never while a Save or Update holds it or the AI is at work", async (t) => {
  const p = await project(t);
  const recorded = p.git("rev-parse", "HEAD");
  await finishedPlan(p, recorded);
  Object.assign(p.sinceLast, { review: recorded, deslop: recorded });
  const before = await p.records();

  // A Save or Update holds the lock: Mark done waits for nothing and records nothing.
  p.lock.busy = Object.assign(new Error("This session is being updated. Try again when Update finishes."),
    { code: "vibe64_agent_write_mode_busy", status: 409 });
  const busy = await p.passes.markPassesDone("session-1", { passIds: ["review"] });
  assert.equal(busy.ok, false);
  assert.match(refusal(busy), /vibe64_agent_write_mode_busy/u);
  p.lock.busy = null;

  // A turn at work may still change the source the proof was just read from.
  p.session.agentRuns = [{ active: true }];
  const working = await p.passes.markPassesDone("session-1", { passIds: ["review"] });
  assert.equal(working.ok, false);
  assert.match(refusal(working), /vibe64_plan_review_assistant_working/u);
  assert.deepEqual(await p.records(), before, "nothing was recorded");
  assert.notEqual(p.metadata[COVERAGE_METADATA], "", "the proof is kept");
  delete p.session.agentRuns;

  const done = await p.passes.markPassesDone("session-1", { passIds: ["review"] });
  assert.equal(done.ok, true, refusal(done));
  assert.ok(Date.parse((await p.records()).review));
  assert.deepEqual(p.lock.held, ["session-1", "session-1"], "each Mark done that reached the session held its lock");
});

test("POST /sessions/:sessionId/passes/done takes a list of pass ids and nothing else, and runs Mark done for the session", async () => {
  const fields = { sessionId: "session-1", passIds: ["review", "deslop"] };
  assert.deepEqual(passesDoneInputValidator.schema.create(fields).errors, {});
  assert.equal(passesDoneInputValidator.schema.create({ sessionId: "session-1" }).errors.passIds.code, "REQUIRED");
  assert.equal(passesDoneInputValidator.schema.create({ ...fields, force: true }).errors.force.code, "FIELD_NOT_ALLOWED");
  // An empty list passes the schema, and Mark done refuses it (vibe64_plan_review_pass_unknown, above); a single id
  // is read as a list of one.
  assert.deepEqual(passesDoneInputValidator.schema.create({ ...fields, passIds: [] }).errors, {});
  assert.deepEqual(passesDoneInputValidator.schema.create({ ...fields, passIds: "review" }).validatedObject.passIds, ["review"]);

  const calls = [];
  const action = createTerminalActions({ terminals: { markPassesDone: async (...args) => { calls.push(args); return { ok: true }; } } })
    .find(({ id }) => id === ACTION_MARK_PASSES_DONE);
  assert.equal(action.input, passesDoneInputValidator);
  assert.deepEqual(await action.execute(fields), { ok: true });
  assert.deepEqual(calls, [["session-1", fields]]);
});
