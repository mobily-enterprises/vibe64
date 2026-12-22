import assert from "node:assert/strict";
import test from "node:test";
import { assistantRoutingAutomation, assistantRoutingPreferences } from "@local/vibe64-runtime/shared/assistantRouting";
import {
  ASSISTANT_NO_FINISHING,
  PLAN_ITEMS_TOGETHER,
  WORK_IN_PARALLEL_LINE,
  withParallelWork
} from "@local/vibe64-runtime/shared/assistantFinishing";
import { worksInParallel } from "../../packages/vibe64-terminals/src/server/assistantRoutingRequests.js";
import { fixture } from "../fixtures/assistantRouting.js";
import { implement, request } from "../fixtures/assistantPlanFlow.js";

// Work in parallel (Chat settings): on unless a chat turns it off, every request the chat sends asks its AI to run
// independent work at the same time. Routing reads the chat's choice once, as each request goes out; the engine ends
// the new turn's prompt with the line, after Genesis renders its own.

test("Work in parallel is on unless a chat turns it off, and chats without the switch keep it on", () => {
  assert.equal(assistantRoutingAutomation({ mode: "senior" }).workInParallel, true);
  assert.equal(assistantRoutingPreferences({ mode: "senior" }).workInParallel, true);
  assert.equal(assistantRoutingPreferences({ mode: "auto", workInParallel: false }).workInParallel, false);
  assert.equal(assistantRoutingPreferences({ mode: "fix" }).workInParallel, true, "Fix it with AI has no switch: it stays on");
  assert.equal(ASSISTANT_NO_FINISHING.workInParallel, true, "temporary chats and lessons, which have no switch, keep it on");
  assert.throws(() => assistantRoutingPreferences({ mode: "senior", workInParallel: "yes" }),
    { code: "vibe64_assistant_work_in_parallel_invalid" });
  const metadata = (saved) => ({ assistant_routing: JSON.stringify({ mode: "senior", ...saved }) });
  assert.equal(worksInParallel(metadata({})), true, "a chat saved before the switch existed has it on");
  assert.equal(worksInParallel(metadata({ workInParallel: false })), false);
  assert.equal(worksInParallel({}), true, "a send without saved preferences keeps the default");
});

test("the line ends a new turn's prompt once, after the prompt Genesis rendered; a slash command goes as typed", () => {
  const genesis = "GENESIS deslop\n\nDeslop the whole app.";
  const prompt = withParallelWork(genesis, { workInParallel: true });
  assert.equal(prompt, `${genesis}\n\n${WORK_IN_PARALLEL_LINE}`);
  assert.equal(prompt.split(WORK_IN_PARALLEL_LINE).length - 1, 1);
  assert.equal(withParallelWork(genesis, { workInParallel: false }), genesis);
  assert.equal(withParallelWork(genesis, {}), genesis);
  assert.equal(withParallelWork("/goal Tests pass", { workInParallel: true }), "/goal Tests pass");
});

// What the line asks, of any request: split everything first, one helper or subagent per piece, and nothing given up
// for it. A plan's steps add the plan's own split, item by item, keeping the same words for what stays in turn.
test("the line splits everything into the smallest pieces, one subagent each, without giving up quality; plans split finely", () => {
  assert.match(WORK_IN_PARALLEL_LINE, /^Work in parallel without compromising quality\. Before starting, split everything there is to do into its smallest independent pieces: reading and research by area, each part of the change, each test file or suite, each review lens, each proof\./u);
  assert.match(WORK_IN_PARALLEL_LINE, / Give each piece its own helper or subagent, as many as there are pieces, all at once; you only split, join and check\./u);
  const sharedState = "Pieces that share files, a database or test database, or a Preview or browser target, or that need another piece's result, still run one after another, or each in its own worktree where the source allows.";
  // A helper still running when the turn ends is no longer the request's (whs2, 11 Dec 2026).
  const withinTurn = "Wait for every helper inside this turn: end your turn only once each one you started has finished and you have checked its work, since work still running when your turn ends is no longer this request's.";
  assert.ok(WORK_IN_PARALLEL_LINE.endsWith(` ${sharedState} Every required check still runs, and each test keeps its own data. Read and check each helper's work before it counts. ${withinTurn}`));
  // Each helper's brief carries the session guidance's rule for checks on test machines, where it has one (22 Dec 2026).
  const helperChecks = "Where your session guidance has its \"Checks on test machines:\" paragraph, put that paragraph in each helper's brief.";
  assert.equal(PLAN_ITEMS_TOGETHER, "Split the plan finely: its items are small and name their real dependencies, so as many as possible are ready together. " +
    `Work every ready item at the same time, each with its own helper or subagent, and inside each item split again into subagents. ${helperChecks} ${sharedState} ${withinTurn}`);
});

test("a plain message with no plan, a question or a fix, goes out with the split line too", async (t) => {
  const f = await fixture(t, { mode: "senior" });
  await f.service.send("session-1", { ...request, message: "Why does the signup page show a blank screen?" }, f.context);
  const [sent] = f.sends;
  assert.equal(sent.input.genesisTask, undefined, "a plain message, no pass");
  assert.equal(sent.input.workInParallel, true);
  const prompt = withParallelWork(sent.input.message, sent.input);
  assert.ok(prompt.endsWith(`\n\n${WORK_IN_PARALLEL_LINE}`));
  assert.match(prompt, /split everything there is to do into its smallest independent pieces/u);
});

test("with Work in parallel on, a person's request, a pass and the plan's Review and Deslop each go out asking for it; off, none does", async (t) => {
  for (const on of [true, false]) {
    const choice = on ? {} : { workInParallel: false };
    const plan = await fixture(t, { mode: "auto", ...choice }, { readyPlan: false, source: true });
    await implement(plan);
    const [person, review] = plan.sends;
    assert.equal(review.input.displayMessage, "Senior reviews and deslops the plan's changes.");
    const pass = await fixture(t, { mode: "senior", ...choice });
    const message = "Quality pass the whole app.";
    await pass.service.send("session-1", { ...request, genesisTask: "quality-pass", message }, pass.context);
    assert.equal(pass.sends[0].input.genesisTask, "quality-pass");
    assert.ok(pass.sends[0].input.message.endsWith(`\n\n${message}`), "Genesis's request stays the message's last paragraph");
    for (const [name, sent] of [["the person's request", person], ["the plan's Review and Deslop", review], ["the pass", pass.sends[0]]]) {
      assert.equal(sent.input.workInParallel, on, `${name}, switch ${on ? "on" : "off"}`);
      assert.doesNotMatch(sent.input.message, /Work in parallel without compromising quality/u, `${name}: the engine adds the line, never the request`);
    }
  }
});
