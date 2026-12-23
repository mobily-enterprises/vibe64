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
import { readHelperConcurrency } from "../../packages/vibe64-terminals/src/server/sessionGuidanceInput.js";
import { createRequestDispatch } from "../../packages/vibe64-terminals/src/server/assistantRouting.js";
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

// A host that knows how many helpers its machine runs at once (from its task and CPU limits) gives that number
// through its check runner's helperConcurrency(); the line then asks for up to that many at once, the rest as earlier
// ones finish. Without an answer the line stays as it is.
test("with the host's helper limit, the line asks for up to that many at once; without it, the line is unchanged", () => {
  const genesis = "GENESIS deslop\n\nDeslop the whole app.";
  const limited = withParallelWork(genesis, { workInParallel: true, helpersAtOnce: 3 });
  assert.match(limited, / Give each piece its own helper or subagent, as many as there are pieces, up to 3 at once \(this machine's limit\), the rest as earlier ones finish; you only split, join and check\./u);
  assert.doesNotMatch(limited, /all at once/u);
  assert.equal(limited.replace("up to 3 at once (this machine's limit), the rest as earlier ones finish", "all at once"),
    `${genesis}\n\n${WORK_IN_PARALLEL_LINE}`, "only the number of helpers at once changes");
  assert.equal(withParallelWork(genesis, { workInParallel: true }), `${genesis}\n\n${WORK_IN_PARALLEL_LINE}`);
  assert.equal(withParallelWork(genesis, { workInParallel: false, helpersAtOnce: 3 }), genesis);
});

test("routing asks the host's check runner for its helper limit as each request goes out, and sends none it cannot read", async (t) => {
  const send = async (checkRunner) => {
    const f = await fixture(t, { mode: "senior" }, { checkRunner });
    await f.service.send("session-1", { ...request, message: "Why does the signup page show a blank screen?" }, f.context);
    return f.sends[0].input;
  };
  const runner = (helperConcurrency) => ({ runWhole: async () => ({}), runNamedFiles: async () => ({}), helperConcurrency });
  assert.equal((await send(runner(async () => ({ atOnce: 3 })))).helpersAtOnce, 3);
  for (const [name, answer] of [["no method", undefined], ["throws", async () => { throw new Error("down"); }],
    ["nothing", async () => null], ["zero", async () => ({ atOnce: 0 })], ["not a number", async () => ({ atOnce: "4" })]]) {
    assert.equal(Object.hasOwn(await send(runner(answer)), "helpersAtOnce"), false, name);
  }
  const off = await fixture(t, { mode: "senior", workInParallel: false }, { checkRunner: runner(async () => ({ atOnce: 3 })) });
  await off.service.send("session-1", { ...request, message: "Why?" }, off.context);
  assert.equal(Object.hasOwn(off.sends[0].input, "helpersAtOnce"), false, "Work in parallel off: the host is not asked");
});

// A steer joins the running turn, which keeps the line it started with, so it never waits on the host's helper limit
// (a late host held every steer up to the wait); and requests go out in the order they came, whatever each waits on.
test("a steer goes out at once without asking the host's helper limit", async (t) => {
  const asked = [];
  const answers = [];
  const helperConcurrency = () => {
    const answer = Promise.withResolvers();
    asked.push(answer);
    return answers.length ? answers.shift() : answer.promise;
  };
  const f = await fixture(t, { mode: "senior" }, { checkRunner: { runWhole: async () => ({}), runNamedFiles: async () => ({}), helperConcurrency } });
  answers.push(Promise.resolve({ atOnce: 3 }));
  await f.service.send("session-1", { ...request, message: "Why does the signup page show a blank screen?" }, f.context);
  assert.equal(f.sends[0].input.helpersAtOnce, 3);
  f.turnRuns();
  // The host never answers from here on: a steer goes out at once, not after the wait.
  const steer = { messageId: "steer-1", message: "Look at the router too.", submissionKind: "steer" };
  await f.service.send("session-1", steer, f.context);
  assert.equal(asked.length, 1, "a steer does not ask the host's helper limit");
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends[1].input.messageId, "steer-1");
  assert.equal(Object.hasOwn(f.sends[1].input, "helpersAtOnce"), false);
  assert.equal(f.sends[1].input.workInParallel, true, "the chat's choice still goes with it");
});

// Two steers sent while a Save holds the lock go to the running turn without it, in the order they came.
test("requests go out in the order they came: a later steer never overtakes an earlier one", async (t) => {
  const held = Promise.withResolvers();
  let asked = 0;
  const helperConcurrency = () => {
    asked += 1;
    return asked === 2 ? held.promise : Promise.resolve({ atOnce: 2 });
  };
  const f = await fixture(t, { mode: "senior" }, { checkRunner: { runWhole: async () => ({}), runNamedFiles: async () => ({}), helperConcurrency } });
  await f.service.send("session-1", { ...request, message: "Why does the signup page show a blank screen?" }, f.context);
  f.turnRuns();
  const lock = f.holdLock({ whileAssistantWorks: true });
  await lock.started;
  try {
    const steer = (messageId) => f.service.send("session-1", { messageId, message: `Steer ${messageId}`, submissionKind: "steer" }, f.context);
    const first = steer("steer-1");
    const second = steer("steer-2");
    // Let the second steer go as far as it can before the host answers the first one's question, if it was asked.
    for (let turn = 0; turn < 50 && f.sends.length < 3; turn += 1) await new Promise(setImmediate);
    held.resolve({ atOnce: 2 });
    await Promise.all([first, second]);
  } finally {
    lock.release();
    await lock.ended;
  }
  assert.deepEqual(f.sends.map(({ input }) => input.messageId), ["request-1", "steer-1", "steer-2"]);
});

// Two requests that each ask the host's helper limit go out in the order they came, though the first one's answer comes
// after the second one's: each takes its place in its chat's order before it waits (createRequestDispatch).
test("two requests that wait on the host's helper limit go out in the order they came, whichever answer comes first", async () => {
  const answers = [Promise.withResolvers(), Promise.withResolvers()];
  let asked = 0;
  const sent = [];
  const dispatchRequest = createRequestDispatch({
    dispatch: async (_sessionId, input) => { sent.push([input.messageId, input.helpersAtOnce]); return { delivered: true }; },
    keyFor: (sessionId) => sessionId,
    checkRunner: { helperConcurrency: () => answers[asked++].promise }
  });
  const context = { session: { metadata: {} } };
  const first = dispatchRequest("session-1", { messageId: "request-1", message: "Fix the signup page.", submissionKind: "send" }, context);
  const second = dispatchRequest("session-1", { messageId: "request-2", message: "Then the login page.", submissionKind: "send" }, context);
  for (let turn = 0; turn < 20 && asked < 2; turn += 1) await new Promise(setImmediate);
  assert.equal(asked, 2, "both asked the host at once");
  answers[1].resolve({ atOnce: 4 });
  for (let turn = 0; turn < 20; turn += 1) await new Promise(setImmediate);
  assert.deepEqual(sent, [], "the second waits for the first, whose answer has not come");
  answers[0].resolve({ atOnce: 3 });
  await Promise.all([first, second]);
  assert.deepEqual(sent, [["request-1", 3], ["request-2", 4]]);
});

test("a host that answers later than its wait gives no helper limit", async () => {
  assert.equal(await readHelperConcurrency({ helperConcurrency: () => new Promise(() => {}) }, 5), undefined);
  assert.equal(await readHelperConcurrency({ helperConcurrency: async () => ({ atOnce: 2.5 }) }), undefined);
  assert.equal(await readHelperConcurrency({ helperConcurrency: async () => ({ atOnce: 2 }) }), 2);
  assert.equal(await readHelperConcurrency(null), undefined);
});

// A turn waited on a notification from a helper it never started, saying nothing for an hour (23 Dec 2026): the line
// says never to wait on what this turn has not started, and that a wait names what it waits for and until when.
test("the line forbids waiting on a notification from something not started, and asks each wait to say for what and until when", () => {
  const rule = " Never wait on a notification from something you haven't started; when you wait, say for what and until when. ";
  const genesis = "GENESIS deslop\n\nDeslop the whole app.";
  for (const input of [{ workInParallel: true }, { workInParallel: true, helpersAtOnce: 3 }]) {
    const prompt = withParallelWork(genesis, input);
    assert.equal(prompt.split(rule).length - 1, 1, `the rule once, ${input.helpersAtOnce ? "with" : "without"} a host limit`);
  }
  assert.ok(WORK_IN_PARALLEL_LINE.includes(rule));
});
