// A pass request's admission (the owner, 26 Dec 2026: passes come out of plans): which pass or passes a message starts,
// the Genesis run it starts before its first prompt is sent (one pass's run, or Genesis's queue for a Master pass and
// ticked passes, verified at its end), and the person's message that carries an open pass on. Genesis owns the run;
// the request keeps only which run it drives (passRequests.js).
import { access } from "node:fs/promises";
import { assistantTaskPurpose, masterPassScope, uiPassRequest } from "@local/vibe64-runtime/shared/assistantExplicitTask";
import { requestIsOpen } from "@local/vibe64-runtime/shared/assistantRequestState";
import { failure, fromAnotherSession, notSent } from "./assistantRoutingRequests.js";
import { MASTER_PASS_TASK } from "./masterPassRecord.js";
import { listSessionPasses } from "./planPasses.js";
import { PASS_COMMAND, isPassRequest, passContinueLine, passMarkers, passRunFrom, passRunOf } from "./passRequests.js";

/**
 * The pass a message starts, as a refusal names it: its Genesis title, and its purpose as the
 * suffix of the refusal's codes, with the run it starts (passStart). A task Genesis does not list as a pass, or as its
 * Master pass, for the session's source is refused before it is sent, and so is a pass the Genesis serving the project
 * cannot run, with Genesis's reason: every pass request starts a Genesis run (the owner, 26 Dec 2026: passes come out
 * of plans), a typed Deslop or UI pass too.
 * @param {{ genesisTask?: string, message?: string, passRun?: string }} input
 * @param {string} task
 * @param {{ passes: object[], master: object }} listing Genesis's passes for the session (listSessionPasses)
 * @returns {{ name: string, code: string, start: PassStart } | null}
 */
function explicitPass(input, task, listing) {
  if (!task) return null;
  const { passes, master } = listing;
  const pass = [...passes, master].find((entry) => entry?.id === task);
  if (!pass) {
    throw Object.assign(
      failure("That pass is not available in this project. Open Passes to choose one.", "vibe64_assistant_routing_pass_unknown"),
      { delivery: "not-sent" }
    );
  }
  if (pass.unavailable) throw notSent(pass.unavailable, "vibe64_assistant_routing_pass_unavailable");
  const explicit = { name: pass.title, code: assistantTaskPurpose(task) };
  if (task !== MASTER_PASS_TASK) {
    // A typed UI pass names its scope as the request Genesis's ui-pass task receives; anything else goes word for word.
    const request = task === "ui-pass" && !input.genesisTask ? uiPassRequest(input.message) : String(input.message || "");
    return { ...explicit, start: { passes: [pass.id], scope: passScope(pass, input.passRun), request } };
  }
  // A typed Master pass is Genesis's own run request (since its last completed run when it has one); Passes and
  // Colleague send Genesis's request itself, which may name the passes it runs.
  const scope = Object.hasOwn(RUN_SCOPES, input.passRun) ? input.passRun : masterPassScope(input.message) ||
    pass.runs?.find((run) => run.request === input.message)?.id || "whole";
  const run = pass.runs?.find(({ id }) => id === scope) || pass.runs?.find(({ id }) => id === "whole");
  if (!run?.request) throw notSent(`${pass.title} has no run here.`, "vibe64_assistant_routing_pass_run_unavailable");
  const request = input.genesisTask ? String(input.message || "") : run.request;
  return { ...explicit, start: { passes: masterPasses(pass, passes, request), scope: run.id, request, master: true } };
}

/**
 * @typedef {{ start: Function, status: Function, queueAdd: Function, queueNext: Function }} PassRuns
 *   Genesis's pass runs (genesisPassRun.js); none in a routing that runs no pass
 * @typedef {{ passes: string[], scope: "whole" | "since-last", request: string, master?: boolean }} PassStart
 *   what a pass request starts: one pass's run, or Genesis's queue of several (a Master pass, ticked passes)
 */

// The runs a pass request takes, by Genesis's run id: the whole app, or the changes since the pass last completed.
const RUN_SCOPES = Object.freeze({ whole: "whole app", "since-last": "since last completed" });

/**
 * A pass's run: the one asked for, or, with none asked, since it last ran wherever Genesis offers that run; a pass that
 * never completed (no since-last run) reads the whole app, so Genesis never refuses it for having no record. Since it
 * last ran is always Genesis's own since-last run, never a run since a commit Vibe64 names, which Genesis would
 * finish without recording the pass (the Genesis side's amendments, round 2).
 * @param {{ runs?: { id: string }[] }} pass Genesis's listing of it
 * @param {unknown} asked the run the person chose (Passes' Whole app or Since it last ran)
 * @returns {"whole" | "since-last"}
 */
function passScope(pass, asked) {
  const offersSince = Boolean(pass.runs?.some(({ id }) => id === "since-last"));
  return asked === "whole" || !offersSince ? "whole" : "since-last";
}

/**
 * The passes a Master pass request runs: those it names, in Genesis's words for its chosen passes (the run's
 * `selectedRequest`, its `{passes}` the titles, comma-separated), otherwise every pass the Master pass runs.
 * @param {{ passes: string[], onlyWhenNamed?: string[], runs?: { selectedRequest?: string }[] }} master
 * @param {{ id: string, title: string }[]} passes
 * @param {string} request
 */
function masterPasses(master, passes, request) {
  for (const { selectedRequest } of master.runs || []) {
    if (!selectedRequest?.includes("{passes}")) continue;
    const [before, after] = selectedRequest.split("{passes}");
    if (!request.startsWith(before) || !request.endsWith(after) || request.length <= before.length + after.length) continue;
    const titles = request.slice(before.length, request.length - after.length).split(", ");
    const named = titles.map((title) => passes.find((pass) => pass.title === title)?.id);
    if (named.every(Boolean)) return named;
  }
  return [...master.passes];
}

/**
 * What passes ticked together in Passes start: Genesis's queue of them, verified at its end, or one pass's own run.
 * Refused, unsent, for a pass Genesis doesn't list or can't run, and for a run Passes doesn't offer.
 * @param {{ passes: unknown, passRun: unknown, message?: string }} input the Passes list's fields
 * @param {{ passes: object[], master?: { passes?: string[] } }} listing
 * @returns {PassStart}
 */
function tickedPasses(input, listing) {
  if (!Array.isArray(input.passes) || !input.passes.length || input.passes.some((id) => typeof id !== "string")) {
    throw notSent("Tick the passes to run.", "vibe64_assistant_routing_passes_invalid");
  }
  if (!Object.hasOwn(RUN_SCOPES, input.passRun)) throw notSent("Choose Whole app or Since last completed.", "vibe64_assistant_routing_pass_run_invalid");
  // In Genesis's order (its Master pass order), as its queue keeps them.
  const order = listing.master?.passes || [];
  const passes = [...new Set(input.passes)].map((id) => {
    const pass = listing.passes.find((entry) => entry.id === id);
    if (!pass) throw notSent("That pass is not available in this project. Open Passes to choose one.", "vibe64_assistant_routing_pass_unknown");
    if (pass.unavailable) throw notSent(pass.unavailable, "vibe64_assistant_routing_pass_unavailable");
    return pass;
  }).sort((a, b) => (order.indexOf(a.id) + 1 || Infinity) - (order.indexOf(b.id) + 1 || Infinity));
  if (passes.length > 1) return { passes: passes.map(({ id }) => id), scope: input.passRun, request: String(input.message || ""), master: true };
  // One pass ticked is that pass's own run, with Genesis's request for it.
  const [pass] = passes;
  const scope = passScope(pass, input.passRun);
  const run = pass.runs?.find(({ id }) => id === scope);
  if (!run?.request) throw notSent(`${pass.title} has no ${RUN_SCOPES[scope]} run.`, "vibe64_assistant_routing_pass_run_unavailable");
  return { passes: [pass.id], scope, request: run.request };
}

/**
 * The run Genesis's status shows open in the session (`status` with no pass: the open run, the queue's running item
 * first), with that status, or null: none open. A status Genesis can't give (its Git timed out under load, say) is read
 * once more; still unreadable, the message is refused unsent, saying why, never taken for no run open (F30, 26 Dec
 * 2026: a status that failed under load made the person's message an ordinary request beside the open Data pass, whose
 * complete then never reached the pass). A routing with no pass runs refuses, as every call of it does.
 * @param {PassRuns} passRun
 * @param {object} context
 * @returns {Promise<{ run: object, queue?: object | null } | null>}
 */
async function openPassRun(passRun, context) {
  let failed = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const status = await passRun.status(context, {});
      return status?.run?.pass && status.run.runId ? status : null;
    } catch (error) {
      if (error?.code === "vibe64_pass_runs_unavailable") throw error;
      failed = error;
    }
  }
  const why = String(failed?.message || "Genesis failed").trim().replace(/\.$/u, "");
  throw notSent(`Vibe64 couldn't read the open pass run's state: ${why}; send again.`, "vibe64_assistant_routing_pass_status_unreadable");
}

/**
 * Whether the session keeps pass state, its pass-run folder (genesisPassRun.js stateDir): one that never ran a pass has
 * none, and Genesis needn't be asked about it for each message.
 * @param {PassRuns} passRun
 * @param {object} context
 */
async function passStateKept(passRun, context) {
  return Promise.resolve().then(() => passRun.stateDir(context)).then((dir) => access(dir)).then(() => true, () => false);
}

/** Whether an open run is an item of Genesis's queue that verifies at its end: a Master pass (passRunFrom's `master`). */
const queuedAtEnd = (status) => Boolean(status.run.queueId) && status.queue?.id === status.run.queueId && status.queue.verify !== "each";

/**
 * Whether the session's previous request started the open run and its first prompt never left: its delivery was refused
 * before the AI took it (no turn, nothing attempted, nothing uncertain), so no turn ever drove the run.
 * @param {object | null} previous the session's routed request as the message found it
 * @param {{ run: { runId: string } }} open
 */
function neverSent(previous, open) {
  return passRunOf(previous)?.runId === open.run.runId && !previous.turnId && !previous.attemptedMessageId &&
    !["accepted", "uncertain"].includes(previous.delivery);
}

/** The words an abandoned run whose first prompt never left records in Genesis. */
const NEVER_SENT = "Its first prompt never reached the AI; the person asked for the pass again.";

/**
 * Starts a pass request's Genesis run, before its first prompt is sent: one pass's `start`, or for a Master pass and
 * ticked passes Genesis's queue (`queue add` verified at its end, then `queue next`), whose first item the request
 * becomes. A run already open in the session for the same pass, or the same Master pass request's queue, is carried on
 * (`carried`), never refused for itself (F30, 26 Dec 2026: Passes' Data pass since it last ran was refused for Data
 * pass's own open run). Another pass's open run (Genesis keeps one per pass, so a second pass could start beside it)
 * refuses the request unsent, naming it and the ways that carry it on or end it (M5, 26 Dec 2026): the person's next
 * message, or Abandon in Passes. One whose first prompt never left (neverSent) is the request's own to take again: the
 * same pass is reused as it is; any other is abandoned in Genesis first, with why. A run Genesis refuses or can't start
 * refuses the request unsent, with Genesis's words, and so does a status Genesis can't give (openPassRun). Called under
 * the session's lock.
 * @param {PassRuns} passRun the pass-run adapter
 * @param {object} context
 * @param {PassStart} start
 * @param {string} name the pass request's name, as a refusal says it
 * @param {{ admitted?: object | null, previous?: object | null }} [requests] the request being admitted, which the
 *   pass-run pages name (assistantRouting.js followedPassRuns), and the session's request before it
 * @returns {Promise<{ passRun: object, task: string, input?: { message: string, genesisTask: string },
 *   carried?: { run: object, status: object } }>}
 */
async function startPassRun(passRun, context, start, name, { admitted = null, previous = null } = {}) {
  const unavailable = () => notSent(`${name} can't run here: this editor has no Genesis pass runs.`, "vibe64_assistant_routing_pass_runs_unavailable");
  let answer;
  let carried = null;
  try {
    const open = await openPassRun(passRun, context);
    const same = Boolean(open) && (start.master ? queuedAtEnd(open) && open.queue.request === start.request
      : !open.run.queueId && open.run.pass === start.passes[0]);
    if (open && neverSent(previous, open)) {
      if (same) answer = open;
      else await passRun.abandon(context, { pass: open.run.pass, reason: NEVER_SENT }, admitted);
    } else if (same) {
      answer = open;
      carried = open;
    } else if (open) {
      const title = open.run.title || open.run.pass;
      throw notSent(`${title}'s run is still open, and ${name} would start beside it. Send a message to carry ${title} on, ` +
        `or Abandon it in Passes to start ${name}; ${PASS_COMMAND} status shows where it got.`, "vibe64_assistant_routing_pass_run_open");
    }
    if (answer) {
      // Reused as Genesis left it.
    } else if (start.master) {
      await passRun.queueAdd(context, { passes: start.passes, scope: start.scope, verify: "end", request: start.request }, admitted);
      answer = await passRun.queueNext(context, undefined, admitted);
    } else {
      answer = await passRun.start(context, { pass: start.passes[0], scope: { kind: start.scope }, request: start.request }, admitted);
    }
  } catch (error) {
    if (["vibe64_assistant_routing_pass_run_open", "vibe64_assistant_routing_pass_status_unreadable"].includes(error?.code)) throw error;
    // A routing with no pass runs (passRequests.js NO_PASS_RUNS) refuses every call.
    if (error?.code === "vibe64_pass_runs_unavailable") throw unavailable();
    if (error?.statusCode === 409 && typeof error.code === "string") {
      throw Object.assign(notSent(error.message, "vibe64_assistant_routing_pass_run_refused"), { genesisCode: error.code });
    }
    throw notSent(`Genesis couldn't start ${name}: ${error?.message || "it failed"}.`, "vibe64_assistant_routing_pass_run_failed");
  }
  if (carried) {
    // The run the request before drove, when it is this one, as that request kept it.
    const own = passRunOf(previous);
    const run = own?.runId === carried.run.runId ? own : passRunFrom(carried, { master: Boolean(start.master) });
    return { passRun: run, task: run.pass, carried: { run, status: carried } };
  }
  const run = passRunFrom(answer, { master: Boolean(start.master) });
  if (!run) throw notSent(`Genesis started no pass of ${name}: its queue has none left to run.`, "vibe64_assistant_routing_pass_queue_empty");
  return { passRun: run, task: run.pass, ...(start.master ? { input: { message: answer.run.request, genesisTask: run.pass } } : {}) };
}

// What the person's message that carries an open pass on tells its turn first (carriedPassRun), their Resume, and
// their request for the same pass again while its run is open (startPassRun's `carried`); Vibe64's own carry-on after
// the fix checks a turn waited for is checksEndedPassInput's.
const PERSONS_MESSAGE_FIRST_IN_PASS = "The person's message comes first: answer it or do what it asks, then carry on with the pass.";
const PERSON_RESUMED_PASS = "The person chose Resume: carry on with the pass.";
const askedAgain = (title) => `The person asked for ${title} again while its run is open: carry that run on, never start another.`;

/**
 * The pass the person's message carries on: Genesis's status shows a run open in the session (M5, 26 Dec 2026: whatever
 * the request before it was, so a run Stop left, a run whose request a message replaced while the host checked it, and a
 * run whose first prompt never left all go on), and no request of the chat is open, so their own message, or their
 * Resume, is that pass's next request, driving the same run: the previous request's run when it drove that one, else
 * the run as Genesis's status names it. Colleague's message carries it on too: it acts for the person (F30, 26 Dec 2026:
 * in six sessions every carry-on sent through Colleague's connector became an ordinary request beside the open run).
 * Null for another session's message (another session's AI writing to this chat, not its person directing its work,
 * whose request must never write the run's steps or start its review), Implement plan, Pause, and with no run open:
 * the message is then an ordinary request. A status Genesis can't give refuses the message unsent (openPassRun), never
 * making it an ordinary request beside a run that may be open (F30).
 * @param {PassRuns} passRun the pass-run adapter
 * @param {object} context
 * @param {object | null} previous the session's routed request as the message found it
 * @param {object} input the message as sent
 * @returns {Promise<{ run: object, status: object } | null>}
 */
async function carriedPassRun(passRun, context, previous, input) {
  const persons = !input.planRevision && [undefined, "resume"].includes(input.planAction) && !fromAnotherSession(input);
  if (!persons || (previous && requestIsOpen(previous) && !previous.stopped)) return null;
  // Genesis is asked only where a run may be open: the request before drove one, or the session keeps pass state.
  if (!passRunOf(previous) && !await passStateKept(passRun, context)) return null;
  const status = await openPassRun(passRun, context);
  if (!status) return null;
  const own = passRunOf(previous);
  const run = own?.runId === status.run.runId ? own : passRunFrom(status, { master: queuedAtEnd(status) });
  return run ? { run, status } : null;
}

/**
 * Whether the person's Resume carries an open pass run on: no plan of the chat is there to resume, and Genesis's status
 * shows a run open (controlPlan's Resume then goes on as their message, carriedPassRun). A status Genesis can't give
 * refuses the Resume unsent, saying why (openPassRun), never "nothing to resume".
 * @param {PassRuns} passRun
 * @param {object} context
 */
async function resumesPassRun(passRun, context) {
  return Boolean(await openPassRun(passRun, context));
}

/**
 * The open run an ordinary request of the person's own was in fact carrying on, as its AI reports it complete: Genesis's
 * status shows a run open, read and fixed-pending (step 3: `read` holds, `fixed` not yet), so the request's complete is
 * that run's report, which Vibe64 checks and drives as a pass request's (F30, 26 Dec 2026: a request admitted beside
 * the open Data pass reported complete with every finding closed, took the plain path, and the run never got `fixed`
 * or its Review and Deslop). Colleague's request counts as the person's, as it carries a run on (carriedPassRun). Null
 * for a pass request, a task's, a plan's, the full test suite's, another session's request, a session that keeps no
 * pass state, a run at any other step, and a status Genesis can't give: the request then ends as its own.
 * @param {PassRuns} passRun
 * @param {object} context
 * @param {object} state the request whose AI reports complete
 * @returns {Promise<object | null>} the run, as a pass request keeps it (passRunFrom)
 */
async function strayPassRun(passRun, context, state) {
  if (isPassRequest(state) || state.task || state.planInvolved || state.input?.fullTestSuite || state.input?.planRevision ||
      fromAnotherSession(state.input)) return null;
  if (!await passStateKept(passRun, context)) return null;
  const status = await passRun.status(context, {}).catch(() => null);
  if (!status?.run?.pass || !status.run.runId) return null;
  const markers = passMarkers(status);
  if (!markers.has("read") || markers.has("fixed")) return null;
  return passRunFrom(status, { master: queuedAtEnd(status) });
}

/**
 * The pass request a message is, as a refusal names it, with the run it starts: passes ticked together in Passes
 * (tickedPasses), or the pass its task names (explicitPass); null for a message that starts no pass.
 * @param {object} input the message as sent
 * @param {string} task the pass it names (assistantExplicitTask)
 * @param {object} context
 * @param {typeof import("@local/vibe64-genesis/server").listGenesisPasses} listPasses
 * @returns {Promise<{ name: string, code: string, start: PassStart } | null>}
 */
async function requestedPasses(input, task, context, listPasses) {
  if (input.passes === undefined && !task) return null;
  const listing = await listSessionPasses(listPasses, context.session);
  if (input.passes === undefined) return explicitPass(input, task, listing);
  return { name: "The passes", code: "pass", start: tickedPasses(input, listing) };
}

/**
 * Starts the admitted pass request's run (startPassRun) and records it on the request: a Master pass or ticked passes
 * become their queue's first pass, with Genesis's request for it, the chat showing the person's words. Changes the
 * request in place; its caller saves it, once every check of its admission has passed.
 * @param {PassRuns} passRun the pass-run adapter
 * @param {object} context
 * @param {object} state the request being admitted
 * @param {{ name: string, start: PassStart }} explicit what it starts (requestedPasses)
 * @param {{ message: string, displayMessage?: string }} input the message as sent
 * @param {object | null} [previous] the session's request before it (startPassRun)
 */
async function startPassRequest(passRun, context, state, explicit, input, previous = null) {
  const started = await startPassRun(passRun, context, explicit.start, explicit.name, { admitted: state, previous });
  Object.assign(state, { task: started.task, passRun: started.passRun });
  if (started.input) Object.assign(state.input, { ...started.input, displayMessage: input.displayMessage || input.message });
  if (started.carried) {
    // The same pass asked again carries its open run on, as the person's message does: where it got, their words shown.
    const { run, status } = started.carried;
    delete state.input.genesisTask;
    Object.assign(state.input, {
      message: `[Vibe64: ${askedAgain(run.title)} ${passContinueLine(status, run)}]`,
      displayMessage: input.displayMessage || input.message
    });
  }
}

/**
 * What the person's message that carries their open pass on sends: where the pass got first, then their words, which
 * the chat shows as theirs. Their Resume has no words: it sends where the pass got alone.
 * @param {{ run: object, status: object }} carried the pass it carries on (carriedPassRun)
 * @param {{ message: string, displayMessage?: string, planAction?: string }} input the person's message
 */
function carriedPassInput({ run, status }, input) {
  const display = input.displayMessage || input.message;
  if (input.planAction === "resume") return { message: `[Vibe64: ${PERSON_RESUMED_PASS} ${passContinueLine(status, run)}]`, displayMessage: display };
  const note = `${PERSONS_MESSAGE_FIRST_IN_PASS} ${passContinueLine(status, run)}`;
  return { message: `[Vibe64: ${note}]\n\n${input.message}`, displayMessage: display };
}

/**
 * What Vibe64's own carry-on sends once the fix checks a pass's turn waited for have ended (passCheckWake.js): each
 * finding's result first, then where the pass got, as the person's Resume says it; the chat shows that it is Vibe64's.
 * @param {{ run: object, status: object }} carried the pass it carries on (carriedPassRun)
 * @param {string[]} results one line per check it waited for
 */
function checksEndedPassInput({ run, status }, results) {
  const note = `The fix checks your last turn waited for have finished, so Vibe64 carries the pass on. ${results.join(" ")} ` +
    passContinueLine(status, run);
  return { message: `[Vibe64: ${note}]`, displayMessage: `Carry on: the fix checks ${run.title || run.pass} waited for have finished.` };
}

/**
 * What Vibe64's own carry-on sends when the pass's final check went stale (the code changed while it ran) and Vibe64
 * couldn't run it again by itself (passCheckWake.js): why, then where the pass got, as the person's Resume says it; the
 * chat shows that it is Vibe64's.
 * @param {{ run: object, status: object }} carried the pass it carries on (carriedPassRun)
 * @param {string} reason why the check couldn't run again
 */
function staleCheckPassInput({ run, status }, reason) {
  const why = String(reason || "").trim().replace(/\.+$/u, "");
  const note = "The code changed while the pass's final check ran, and Vibe64 couldn't run the check again by itself: " +
    `${why}. Carry the pass on so its final check can run on the new code. ${passContinueLine(status, run)}`;
  return { message: `[Vibe64: ${note}]`, displayMessage: `Carry on: the final check of ${run.title || run.pass} couldn't run again by itself.` };
}

export {
  carriedPassInput, carriedPassRun, checksEndedPassInput, requestedPasses, resumesPassRun, staleCheckPassInput, startPassRequest,
  strayPassRun
};
