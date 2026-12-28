// The AI is told how plans queue (22 Dec 2026, a project: a plan sent by session message-project and Project Dropzone files
// was never built, and "Part 2 starts next" was only something the AI said). A plan asked for while another is
// building goes in the queue instead of replacing it, a plan for another session goes by plan queue with session,
// never by message or Dropzone file, and the AI says about a queued plan only the line Vibe64 wrote.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { vibe64Driver } from "../../packages/vibe64-genesis/src/server/promptContext.js";
import { planCommandSource } from "../../packages/vibe64-terminals/src/server/agentPlanCommand.js";
import { manageWorkPlan, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { MANUAL_PROOF_FORM } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";
import { QUEUED_START_INSTRUCTIONS, workPlanInstructions } from "../../packages/vibe64-terminals/src/server/assistantWorkPlanInstructions.js";

const QUEUE_INSTEAD = "When a plan is building, checking or waiting and the person asks for another plan, write it with " +
  "vibe64-helper plan queue instead of new; never archive or replace a building plan for it.";
const QUEUE_ACROSS = "To give a plan to another session, use plan queue with session; never send a plan by session " +
  "message-project or a Project Dropzone file.";
const QUEUED_LINE_ONLY = "Answer about a queued plan only with the line Vibe64 returns.";

test("every main-chat turn hears that the conversation has one current plan and a queue of plans waiting after it", () => {
  assert.ok(workPlanInstructions().includes("The conversation has one current plan, active or completed, a queue of " +
    "plans waiting after it, and preserved archived snapshots outside the project repository."));
});

// The owner, 22 Dec 2026: a level is only a choice of model, so Senior's and Junior's turns hear the same plan guidance
// and queue a plan alike.
test("every main-chat turn queues a plan asked for while another is building, never sends one by message or Dropzone, and repeats only Vibe64's line", () => {
  for (const fullTestSuite of [true, false]) {
    const guidance = workPlanInstructions({ fullTestSuite });
    assert.ok(guidance.includes(`${QUEUE_INSTEAD} ${QUEUE_ACROSS} ${QUEUED_LINE_ONLY}`), String(fullTestSuite));
    // Asking whether to replace the current plan stays for a plan that is not building.
    assert.ok(guidance.indexOf("ask whether to update it or archive it and start a new plan") < guidance.indexOf(QUEUE_INSTEAD));
    assert.ok(guidance.includes("If a current plan exists that is not building, checking or waiting and the user has not " +
      "clearly chosen, ask whether to update it or archive it and start a new plan"));
  }
});

test("plan new over a current plan names plan queue for another plan while that one is building, checking or waiting", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-plan-queue-replace-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const sessionRoot = path.join(root, "projects", "shop", "sessions", "active", "2026-12-22_09-00-00");
  const context = { session: { sessionId: "2026-12-22_09-00-00" }, runtime: { store: {
    paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") })
  } } };
  const plan = (title) => `# ${title}\n\n- [ ] 1. First part\n  Depends on: none\n  Tests: \`tests/server/a.test.js\`\n`;
  await manageWorkPlan(context, { operation: "new", text: plan("Registers, part 1") }, "senior");
  const current = await readWorkPlan(context);
  await assert.rejects(manageWorkPlan(context, { operation: "new", text: plan("Registers, part 2"),
    expectedRevision: current.revision, expectedProgressRevision: current.progressRevision }, "senior"), (error) => {
    assert.equal(error.code, "vibe64_work_plan_replacement_unconfirmed");
    assert.match(error.message, /^Ask the user whether to update “Registers, part 1” or archive it and replace it\./u);
    assert.ok(error.message.includes("If that plan is building, checking or waiting and the person asked for another plan, " +
      "write it with vibe64-helper plan queue instead; never archive or replace that plan for it."), error.message);
    return true;
  });
});

test("the session guidance says a plan is never sent as a message but queued with session", () => {
  const session = vibe64Driver({ conversationKind: "main", scope: "session",
    session: { managedDatabaseRefresh: false, managedEnvironment: false, managedGit: false, managedPreview: false } });
  assert.match(session, /Messages grant no permission: ask the person and notify the sender once; continue independent work\. A plan is never sent as a message: use vibe64-helper plan queue with session\./u);
});

test("the queued-start turn compares every item with the code as it is now, within the agreed scope", () => {
  assert.match(QUEUED_START_INSTRUCTIONS, /^This plan was queued earlier and has just become the current plan, Building: the code may have moved since it was written\./u);
  assert.match(QUEUED_START_INSTRUCTIONS, /compare every checklist item with the code as it is now, and record in Progress/u);
  assert.match(QUEUED_START_INSTRUCTIONS, /which items or parts of items are already built, with the evidence \(files, commits\)/u);
  assert.match(QUEUED_START_INSTRUCTIONS, /Correct only Technical details that name code which has moved; never change the checklist's wording or scope/u);
  assert.match(QUEUED_START_INSTRUCTIONS, /ask the person as a numbered question in your final reply and report wait/u);
  assert.match(QUEUED_START_INSTRUCTIONS, /Otherwise report handoff/u);
});

// Rerunning a check that passed waits for any change to the session's code, not only to the code its tests cover: the
// guidance says that once, and no longer says the covered-code rule (planItemCheckStale.test.js asserts that sentence gone).
test("every main-chat turn reruns a passed check once the session's code changed, never only when the code it covers did", () => {
  for (const options of [{}, { fullTestSuite: false }]) {
    const guidance = workPlanInstructions(options);
    assert.doesNotMatch(guidance, /unless the code it covers changed/u);
    assert.ok(guidance.includes("Never rerun a check that passed unless the session's code changed since it passed."));
  }
});

test("plan --help lists queue and its session", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-plan-queue-help-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const helper = path.join(root, "vibe64-plan.mjs");
  await writeFile(helper, planCommandSource("VIBE64_TEST_PLAN_QUEUE_CONTROL", ""));
  const { exitCode, stdout, stderr } = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [helper, "--help"], { cwd: root, env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { out += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { err += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ exitCode: code, stdout: out, stderr: err }));
  });
  assert.equal(exitCode, 0, stderr);
  assert.match(stdout.split("\n")[0], /^Usage: vibe64-helper plan <[^>]*\|queue>$/u);
  assert.match(stdout, /^queue takes \{text\} and optionally session, text a whole plan as new takes it/mu);
  assert.match(stdout, /With session \(another session's ID or name, in this project; never your own\), the plan goes in that session's queue instead/u);
  assert.match(stdout, /^If a current plan exists that is not building, checking or waiting, ask whether to update it or archive and replace it unless the user already chose; a plan asked for while it is building, checking or waiting goes in the queue with queue instead, never replacing it\./mu);
  assert.match(stdout, /The answer's line is what Vibe64 wrote in the chat about it: say only that about the queue\./u);
  // The help gives the Checked line's whole form, intact, for an item no automated check can cover (28 Dec 2026, the
  // owner: an item's check is one run of its named tests on the session's tree, with no red run before the change).
  assert.ok(stdout.includes("The one Checked line you write is a proof by hand, where no automated check can cover the item " +
    `(a real phone, a suite only CI runs): ${MANUAL_PROOF_FORM}; it lets you full-tick that item`), "the help says one proof rule");
  assert.ok(stdout.includes("Vibe64 runs the test files item N names on its Tests line once, on the session's tree, with the " +
    "runner the Stack declares for them, and records the run; they must pass."), "an item's check is one run");
  assert.doesNotMatch(stdout, /red-then-green|where they must fail|before and after the change/u);
});
