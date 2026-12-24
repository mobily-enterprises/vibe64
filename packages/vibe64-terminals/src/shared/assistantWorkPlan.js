import { PLAN_ITEMS_TOGETHER } from "@local/vibe64-runtime/shared/assistantFinishing";
import { assistantRoutingRequestForDisplay } from "@local/vibe64-runtime/shared/assistantRouting";
import { planWaitingLine, workPlanState } from "./planState.js";

/**
 * Keep checklist recognition identical in stored progress and the plan viewer.
 * A checklist item carries one of three marks: `[ ]` not done yet, `[~]` built
 * (implemented) and `[x]` proven: its check Vibe64 recorded passed, or its Checked
 * line by hand names the fixer's red-then-green run or how it was proven
 * (workPlanItems, MANUAL_PROOF_FORM). `built` is true for a built or proven item,
 * `checked` only for a proven one.
 */
function parseWorkPlanLines(text, options = {}) {
  const { markTechnicalDetails = false } = options;
  return markdownLines(text).map(({ line, fenced }) => {
    const item = !fenced && /^\s*(?:[-*+]|\d+[.)]) \[([ xX~])\] (.+)$/u.exec(line);
    return item ? { text: item[2], checked: item[1] === "x" || item[1] === "X", built: item[1] !== " " } : {
      text: line,
      ...(markTechnicalDetails && !fenced && /^## Technical details\s*$/iu.test(line) ? { technicalDetails: true } : {})
    };
  });
}

/** Each line of Markdown text and whether it is fenced code (``` or ~~~), the fence's own marker lines included. */
function markdownLines(text) {
  let fence = "";
  return String(text).split("\n").map((line) => {
    const marker = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
    if (!marker) return { line, fenced: Boolean(fence) };
    if (!fence) fence = marker;
    else if (marker[0] === fence[0] && marker.length >= fence.length) fence = "";
    return { line, fenced: true };
  });
}

// An item's own lines, indented under it: the items it needs built first and the test files that prove it (Senior's),
// and what the implementing turn records as it goes: its state while it is not built and, for an item proven by hand,
// how (a Checked line; plans before Vibe64 ran item checks may hold others).
// Its mark says whether it is built or proven.
const DEPENDS_LINE = /^\s+Depends on:\s*(.*?)\s*$/iu;
const TESTS_LINE = /^\s+Tests:\s*(.*?)\s*$/iu;
const STATE_LINE = /^\s+State:\s*(.*?)\s*$/iu;
const CHECKED_LINE = /^\s+Checked:\s*(.*?)\s*$/iu;
// The one Checked line an agent writes: an item proven by hand (the owner, 9 Dec 2026: only proven, or not provable /
// otherwise proved, things go to Review and Deslop). It names the fixer's own recorded red-then-green run (the owner's
// decision, 24 Dec 2026: that run is the item's proof) or, where no automated check can cover the item, why and how it
// was proven, after "by hand" and a dash or colon (stored lines keep that prefix); the plan view shows it on the item.
const MANUAL_PROOF_FORM = "Checked: by hand — <the fixer's red-then-green check ids and counts, or why no automated check can cover it and how it was proven>";
const MANUAL_PROOF = /^by hand\s*[—–:-]+\s*(\S.*)$/iu;
/** What a Checked line says of an item proven by hand (MANUAL_PROOF_FORM), or "" for any other line. */
const manualProof = (checkedBy) => MANUAL_PROOF.exec(String(checkedBy || ""))?.[1] || "";

// What each item's status reads as, in the plan's view, its legend and its lines: not built yet (ready to start, or
// waiting for an item it depends on), worked on now, blocked on the person, built (the code is written), built with
// its tests passing (only from a test run Vibe64 records, never from the plan's text), proven (- [x]), or proven by
// hand (- [x] with a Checked line naming the run or proof).
const WORK_PLAN_ITEM_STATUS = Object.freeze({
  ready: "Not started",
  waiting: "Waiting",
  working: "Working on",
  blocked: "Needs you",
  built: "Built",
  tested: "Built, tests pass",
  proven: "Proven",
  byHand: "Proven by hand"
});

/**
 * An item's status, from its mark, its own lines and the item checks Vibe64 recorded (`passed`, the items whose named
 * tests a recorded run passed, red before the change and green after): proven by hand (- [x] with a manual Checked
 * line and no passed check), proven (- [x]), built with its tests passing (- [~] and a passed check), built (- [~]),
 * and, while not built, blocked or working (its State line), ready (every item it depends on is built) or waiting.
 * Nothing in the plan's text makes an item "Built, tests pass": a Checked line is the agent's word, not a run Vibe64
 * recorded.
 */
function itemStatus(entry, items, passed) {
  if (entry.checked) return entry.byHand && !passed.has(entry.item) ? "byHand" : "proven";
  if (entry.built) return passed.has(entry.item) ? "tested" : "built";
  if (entry.state) return entry.state;
  return entry.dependsOn.every((number) => items[number - 1].built) ? "ready" : "waiting";
}

/**
 * A plan's checklist items, numbered from 1 as Depends on lines name them, each with the items it depends on, its
 * State and Checked lines, how it was proven by hand (`byHand`, manualProof: "" for none) and its status
 * (WORK_PLAN_ITEM_STATUS). An item without a Depends on line depends on every
 * earlier item, so a plan written before the line keeps its order; "Depends on: none" depends on nothing. A number
 * that names no other item holds nothing back. An item's own lines follow it, indented, until a line that is not (a
 * blank line ends nothing). `progressLines` are the indexes of the items' State and Checked lines, which a turn that only
 * ticks may change as it changes marks (workPlanScope). An item's Tests line names the test files that prove it
 * (`Tests: \`file\`, \`file\``), or says it changes no behaviour (`Tests: refactor`): `tests` is null without one.
 * @param {string} text
 * @param {{ passed?: Iterable<number> }} [checks] the items whose recorded check passed (planItemChecks.js)
 * @returns {{ items: { item: number, title: string, built: boolean, checked: boolean, dependsOn: number[],
 *   state: "" | "working" | "blocked", reason: string, checkedBy: string, byHand: string,
 *   tests: { refactor: boolean, files: string[] } | null,
 *   status: keyof typeof WORK_PLAN_ITEM_STATUS }[], progressLines: Set<number> }}
 */
function workPlanItems(text, { passed = [] } = {}) {
  const lines = text.split("\n");
  const items = [];
  const progressLines = new Set();
  let current = null;
  parseWorkPlanLines(text).forEach((entry, index) => {
    const line = lines[index];
    if (entry.checked !== undefined) {
      current = {
        item: items.length + 1,
        title: entry.text,
        built: entry.built,
        checked: entry.checked,
        dependsOn: null,
        state: "",
        reason: "",
        checkedBy: "",
        byHand: "",
        tests: null
      };
      items.push(current);
      return;
    }
    if (!current || !line.trim()) return;
    if (!/^\s/u.test(line)) {
      current = null;
      return;
    }
    const depends = DEPENDS_LINE.exec(line);
    if (depends) {
      current.dependsOn = /^none\b/iu.test(depends[1]) ? [] : [...depends[1].matchAll(/\d+/gu)].map((number) => Number(number[0]));
      return;
    }
    const tests = TESTS_LINE.exec(line);
    if (tests) {
      current.tests = { refactor: /^refactor\b/iu.test(tests[1]), files: [...tests[1].matchAll(/`([^`]+)`/gu)].map((file) => file[1].trim()) };
      return;
    }
    const checked = CHECKED_LINE.exec(line);
    if (checked) {
      progressLines.add(index);
      current.checkedBy = checked[1];
      current.byHand = manualProof(checked[1]);
      return;
    }
    const state = STATE_LINE.exec(line);
    if (!state) return;
    progressLines.add(index);
    const blocked = /^blocked\b[\s:,—-]*(.*)$/iu.exec(state[1]);
    if (blocked) Object.assign(current, { state: "blocked", reason: blocked[1].trim() });
    else if (/^working\b/iu.test(state[1])) current.state = "working";
  });
  for (const entry of items) {
    entry.dependsOn = entry.dependsOn === null
      ? items.slice(0, entry.item - 1).map((earlier) => earlier.item)
      : entry.dependsOn.filter((number) => number !== entry.item && number >= 1 && number <= items.length);
  }
  const recorded = new Set(passed);
  for (const entry of items) entry.status = itemStatus(entry, items, recorded);
  return { items, progressLines };
}

/**
 * What the implementing turn has recorded of each item: its mark, State and Checked lines. Two plans with the same
 * key have moved no item; anything else in the plan (its wording, Progress) is not part of it.
 * @param {string} text
 */
function workPlanItemsKey(text) {
  return JSON.stringify(workPlanItems(String(text || "")).items.map((entry) =>
    [entry.built, entry.checked, entry.state, entry.reason, entry.checkedBy]));
}

/**
 * Compare the agreed content while allowing checklist progress and completion: the marks, each item's State and
 * Checked lines and the plan's completion are the implementing turn's; every other line, Depends on included, is
 * Senior's.
 * @param {string} text
 */
function workPlanScope(text) {
  return workPlanScopeLines(text).filter((line) => line !== null).join("\n");
}

/**
 * Each line of a plan as workPlanScope compares it, at its own index: an item's mark blanked, and null for an item's
 * State or Checked line, which are the implementing turn's.
 * @param {string} text
 * @returns {(string | null)[]}
 */
function workPlanScopeLines(text) {
  const lines = text.replace(/^Status: completed\r?$/mu, "Status: active").split("\n");
  const { progressLines } = workPlanItems(lines.join("\n"));
  return parseWorkPlanLines(lines.join("\n")).map((item, index) => {
    if (progressLines.has(index)) return null;
    return item.checked === undefined ? lines[index] : lines[index].replace(/^(\s*(?:[-*+]|\d+[.)]) \[)[ xX~]/u, "$1 ");
  });
}

/**
 * A title as plain words: its Markdown (emphasis, code, links and images) gone, so a line that shows it never shows
 * `**`, backticks or a link's address.
 * @param {string} title
 */
function plainTitle(title) {
  return String(title || "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/<(https?:[^>\s]+)>/gu, "$1")
    .replace(/(\*\*|__|~~)(.+?)\1/gu, "$2")
    .replace(/(^|[^\w*])[*_]([^*_\s](?:[^*_]*[^*_\s])?)[*_](?=$|[^\w*])/gu, "$1$2")
    .replace(/`+([^`]*)`+/gu, "$1")
    .replace(/\*\*|`/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Where a plan is, read from the plan itself: implementing, until every item is proven (- [x]), then its Review and
 * Deslop, or completed. Only proven items go to Review and Deslop (the owner, 9 Dec 2026): an item built but not proven
 * keeps the plan implementing until its implementing turn proves it. Null for a plan with no checklist items. While it
 * is implemented it counts its items built and those whose tests a run Vibe64 recorded passed, lists its items not
 * built by status (workPlanItems): working, blocked on the person, ready or waiting, and its items built but not yet
 * proven (`unproven`). Every ready item starts together (workPlanStartNote), and a blocked item holds back only the
 * items that depend on it. Titles are plain words. Only the plan's Review and Deslop moves it on from its review: the
 * step a plan shows never starts anything by itself.
 * @param {{ status?: string, text?: string } | null} plan
 * @param {{ passed?: Iterable<number> }} [checks] the items whose recorded check passed (workPlanItems)
 * @returns {{ step: "implementation", items: number, built: number, tested: number,
 *   working: { item: number, title: string }[], ready: { item: number, title: string }[],
 *   blocked: { item: number, title: string, reason: string }[], waiting: { item: number, title: string }[],
 *   unproven: { item: number, title: string }[] } |
 *   { step: "review", items: number } | { step: "completed" } | null}
 */
function workPlanStep(plan, checks = {}) {
  if (!plan || typeof plan.text !== "string") return null;
  if (plan.status === "completed") return { step: "completed" };
  const { items } = workPlanItems(plan.text, checks);
  if (!items.length) return null;
  if (items.every((entry) => entry.checked)) return { step: "review", items: items.length };
  const passed = new Set(checks.passed || []);
  const step = {
    step: "implementation",
    items: items.length,
    built: items.filter((entry) => entry.built).length,
    // Built items whose recorded check passed, a proven one (- [x]) as much as one built (- [~]).
    tested: items.filter((entry) => entry.built && passed.has(entry.item)).length,
    working: [],
    ready: [],
    blocked: [],
    waiting: [],
    unproven: []
  };
  for (const entry of items.filter((open) => !open.checked)) {
    const named = { item: entry.item, title: plainTitle(entry.title) };
    if (entry.built) step.unproven.push(named);
    else step[entry.status].push(entry.status === "blocked" ? { ...named, reason: entry.reason } : named);
  }
  return step;
}

/**
 * Titles joined as words read them: "A", "A and B", "A, B and C".
 * @param {string[]} titles
 */
function joinedTitles(titles) {
  return titles.length < 2 ? titles.join("") : `${titles.slice(0, -1).join(", ")} and ${titles.at(-1)}`;
}

/**
 * The items an implemented plan is on: those its State lines mark working, otherwise the ready ones its
 * implementing turn starts together.
 * @param {{ working: { title: string }[], ready: { title: string }[] }} step
 */
const workPlanCurrent = (step) => (step.working.length ? step.working : step.ready);

/**
 * How the implementing turn proves an item before the plan's Review and Deslop: its recorded check, or a Checked line
 * by hand (MANUAL_PROOF_FORM: the fixer's red-then-green run, or a proof no automated check can give). The plan
 * command's refusal of a tick and the turn's own message say it alike.
 */
const PLAN_PROOF_HOW = "run vibe64-helper plan check --item N and full-tick it (- [x]) once its check passes, or write " +
  `under it "  ${MANUAL_PROOF_FORM}" and full-tick it.`;

/**
 * A plan's items as a message names them: “item 2, “Storage bucket”, and item 4, “Upload avatars””.
 * @param {{ item: number, title: string }[]} entries
 */
function workPlanItemList(entries) {
  const named = entries.map((entry) => `item ${entry.item}, “${entry.title}”`);
  return named.length < 2 ? named.join("") : `${named.slice(0, -1).join(", ")}, and ${named.at(-1)}`;
}

/**
 * What the implementing turn does now, told in its message: every ready item together, split as PLAN_ITEMS_TOGETHER
 * says, and never held back by a blocked one; once every item is built, the items still to prove, and why: the plan's
 * Review and Deslop starts only once every item is proven (a plan an earlier editor sent to its review with items only
 * built comes back here). Empty when no item is ready and none waits for its proof.
 * @param {ReturnType<typeof workPlanStep>} step
 */
function workPlanStartNote(step) {
  if (step?.step === "implementation" && step.built === step.items && step.unproven?.length) {
    return `Every item is built, but the plan's Review and Deslop starts only once every item is proven (- [x]). Prove these ` +
      `now: ${workPlanItemList(step.unproven)}. For each, ${PLAN_PROOF_HOW} Then report the plan finished (handoff).`;
  }
  if (step?.step !== "implementation" || !step.ready.length) return "";
  const list = workPlanItemList(step.ready);
  const blocked = step.blocked.map((entry) =>
    ` Item ${entry.item}, “${entry.title}”, is blocked on the person${entry.reason ? ` (${entry.reason})` : ""}: it holds back only the items that depend on it.`);
  return `Start these plan items now, together: ${list}. Every item they depend on is built. ${PLAN_ITEMS_TOGETHER} ` +
    "Mark each one State: working with vibe64-helper plan write as you start it, " +
    `and as items are built start the items they make ready in this same turn.${blocked.join("")}`;
}

/** "just now", "47 min ago", "3 h ago", "2 days ago". */
function timeAgo(milliseconds) {
  const minutes = Math.floor(Math.max(0, milliseconds) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}

/**
 * How current an active plan is, from its summary's facts: when the AI last updated its marks or Progress, or checked
 * it (otherwise when it was last saved), and how many of the session's files changed since. `behind` is true when
 * files changed since. Null for a plan that is not active or has no update time.
 * @param {{ status?: string, updatedAt?: string, updatedHow?: string,
 *   changedSince?: { files: number, more?: boolean } | null } | null | undefined} current
 * @param {number} [now]
 * @returns {{ text: string, updated: string, changed: string, behind: boolean } | null}
 */
function workPlanFreshness(current, now = Date.now()) {
  const at = Date.parse(current?.updatedAt || "");
  if (current?.status !== "active" || !Number.isFinite(at)) return null;
  const updated = `${current.updatedHow === "checked" ? "Checked" : "Updated"} ${timeAgo(now - at)}`;
  const since = current.changedSince;
  const files = since ? Math.max(Number(since.files) || 0, since.more ? 1 : 0) : 0;
  let changed = "";
  if (since && files) changed = `${files}${since.more ? "+" : ""} ${files === 1 && !since.more ? "file" : "files"} changed since`;
  else if (since) changed = "no files changed since";
  return { text: [updated, changed].filter(Boolean).join(" · "), updated, changed, behind: files > 0 };
}

/**
 * One line saying where an open plan is, from its state (shared/planState.js): "Plan ready: …" until it runs, then
 * "Plan: working · N of M built", "Plan: waiting on background commands · the full test suite" (with the part the host
 * runs, when it says), "Waiting for you: <why>" (planWaitingLine), "Paused · N of M built", or "Plan done". It
 * never names an action: the chat's next step (assistantNextStep) shows the one that goes on. A plan behind its work
 * says so: how many files changed since its last update. The chat's next step and the problem report read it.
 * With `next`, the first plan in the session's queue, the line ends "Next: <title>", and "Next: <title> (paused)" while
 * the queue is paused. With no step it is alone, and an unpaused queue's says "Next: <title> · Resume queue starts it":
 * with no plan current, nothing starts it by itself.
 * @param {ReturnType<typeof workPlanStep> & { planState?: object }} step the plan's step, with its state record
 * @param {{ request?: object | null, freshness?: ReturnType<typeof workPlanFreshness>, running?: boolean,
 *   next?: { title: string, paused: boolean } | null }} [state] the saved request (an earlier editor's says how far its
 *   plan got), the plan's freshness, and the next queued plan with whether the queue is paused
 */
function workPlanStatusLine(step, { request = null, freshness = null, running = false, next = null } = {}) {
  const line = workPlanStepLine(step, request, running);
  const waits = next?.paused ? " (paused)" : line ? "" : " · Resume queue starts it";
  const queued = next ? `Next: ${workPlanTitleInText(next.title)}${waits}` : "";
  // No minutes here: the line is a live status, read out again whenever it changes.
  const behind = line && line !== PLAN_DONE && freshness?.behind
    ? ` · ${freshness.changed.replace(/ since$/u, " since the plan's last update")}` : "";
  return [line && line + behind, queued].filter(Boolean).join(" · ");
}

/**
 * A queued plan's row in the plan view's Queued tab, in words: who queued it and how long ago, and the session it came
 * from ("" for this session's own).
 * @param {{ queuedAt: string, queuedBy: { name: string }, from: { sessionName?: string, sessionId: string } | null }} entry
 * @param {number} [now]
 */
function workPlanQueuedLines(entry, now = Date.now()) {
  const at = Date.parse(entry.queuedAt);
  return {
    queuedBy: `queued by ${entry.queuedBy.name}${Number.isFinite(at) ? ` ${timeAgo(now - at)}` : ""}`,
    from: entry.from ? `from ${entry.from.sessionName || entry.from.sessionId}` : ""
  };
}

/**
 * A plan's or item's title where words follow it: plain words (plainTitle), without the full stop, or spaces, its
 * author may have ended it with, so what follows keeps one stop ("… on the test machine. Continue …", never
 * "machine.. Continue").
 * @param {string} title
 */
function workPlanTitleInText(title) {
  return plainTitle(title).replace(/[.\s]+$/u, "");
}

/**
 * Titles of a plan's items, in words: "A", "A and B" or "A, B and C".
 * @param {{ title: string }[]} entries
 */
const workPlanTitles = (entries) => joinedTitles(entries.map((entry) => workPlanTitleInText(entry.title)));

/**
 * An implemented plan's progress and the items it is on, as the person reads them: how many items are built and how
 * many of those a test run Vibe64 recorded passed, those
 * being worked on (labelled `working on:` where the line says what runs), and those blocked on the person.
 * @param {Extract<ReturnType<typeof workPlanStep>, { step: "implementation" }>} step
 * @param {string} [label] what the items worked on are called
 * @param {string} [blockedLabel] what the items blocked on the person are called
 */
function workPlanProgress(step, label = "", blockedLabel = "blocked: ") {
  const current = workPlanTitles(workPlanCurrent(step));
  const blocked = workPlanTitles(step.blocked);
  return [`${step.built} of ${step.items} built, ${step.tested} tested`, current && `${label}${current}`, blocked && `${blockedLabel}${blocked}`]
    .filter(Boolean).join(" · ");
}

// The plan's last step before its final check, as the person reads it.
const REVIEW_NAME = "Review and Deslop";
// A finished plan's line.
const PLAN_DONE = "Plan done";

/**
 * What a plan's step does, in words: its progress and the items it is on (workPlanProgress), or its Review and Deslop.
 * @param {ReturnType<typeof workPlanStep>} step
 */
function workPlanWork(step) {
  if (step.step === "review") return REVIEW_NAME;
  return workPlanProgress(step);
}

/**
 * What an implemented plan waits on the person for, as its progress line reads with each item blocked on them named
 * ("11 of 12 built, 9 tested · waits for you on: Staging has a shared files bucket"), the shape of the plan's own
 * line; "" when no item waits on them.
 * @param {ReturnType<typeof workPlanStep>} step
 */
function workPlanWaitingWork(step) {
  if (step?.step !== "implementation" || !Array.isArray(step.blocked) || step.blocked.length === 0) return "";
  return workPlanProgress(step, "working on: ", "waits for you on: ");
}

/**
 * The one wording for any work a session waits on in the background: the AI's own background commands, or the plan's
 * full test suite (the owner, 8 Dec 2026: "that should be used for ANY command run in the background and for which you
 * are waiting the result"). Short, for tight places (a tab's tooltip, the plan view's chip); the chat's working line
 * (src/lib/vibe64BackgroundWorkLabel.js) and the plan's line read it in lower case. It lives here, in shared code, so
 * the server's texts and the client's read the same words.
 */
const BACKGROUND_WORK_SHORT = "Waiting on background commands";
const BACKGROUND_WORK_WORDS = BACKGROUND_WORK_SHORT.toLowerCase();
// What a Checking plan waits on.
const PLAN_SUITE = "the full test suite";

/**
 * What a plan waits on in the background, as the chat's working line names it: "the full test suite, part 2 of 9" (its
 * part once the host runs one), or "" when its full test suite isn't running. It runs while the record is in its final
 * check and waits for no one, paused or not: Pause lets a running check finish (the server's planChecking reads it so).
 * @param {object | null} step the plan's step, with its planState
 */
function workPlanBackgroundWork(step) {
  const record = step?.planState;
  if (record?.phase !== "checking" || record.waiting) return "";
  return record.part ? `${PLAN_SUITE}, part ${record.part.index} of ${record.part.count}` : PLAN_SUITE;
}

// The plan's states in a word each, as the plan panel shows the current plan.
const PLAN_STATE_WORDS = Object.freeze({
  working: "Working", checking: "Checking", waiting: "Waiting for you", paused: "Paused", done: "Done"
});

/**
 * The current plan's state in a word, as the plan panel shows it: Working, Checking (with the part that runs, never its
 * label, so the chip doesn't wrap), Waiting for you, Paused or Done. A plan its Review and Deslop completed reads as
 * Checking while its full test suite runs, never Completed (E79, 8 Dec 2026: Katie's panel said "Completed" while the
 * bar said "final check · part 2 of 9"). "" before the plan has a record (one not started).
 * @param {object | null} step the plan's step, with its planState
 */
function workPlanStateWord(step) {
  const current = step?.planState ? workPlanState(step) : null;
  if (current?.state === "checking" && current.part) {
    return `${PLAN_STATE_WORDS.checking} · part ${current.part.index} of ${current.part.count}`;
  }
  return PLAN_STATE_WORDS[current?.state] || "";
}

/**
 * A plan waiting for the person as the plan panel shows it: its line ("Waiting for you: <why>", or "Waiting for:
 * <what>" for the AI's wait for something outside the chat, planWaitingLine). Null when the plan isn't waiting (a paused
 * plan shows Paused, its wait again on Resume).
 * @param {object | null} step the plan's step, with its planState
 * @returns {{ line: string } | null}
 */
function workPlanWaiting(step) {
  const current = step?.planState ? workPlanState(step) : null;
  if (current?.state !== "waiting") return null;
  return { line: planWaitingLine(current.waiting) };
}

/**
 * Whether a session waits for the person, and on what, as every place that shows a session reads it (its tab,
 * sessions.inspect and the session list for Colleague's tools, its watches and the MCP list): its plan is on and
 * waiting for them (shared/planState.js), or its chat's request ended asking them something, or its step's delivery
 * waits for Check delivery. A paused plan never needs them: only their Resume turns it back on. `waitsFor` is the
 * waiting plan's line (planWaitingLine), "" otherwise: a request's question the chat shows. An archived session waits
 * for no one, and nor does one whose AI's turn runs: whether it runs is its engine's (`agentSession.turn.active`, or the
 * session list's `agentThinking`), never the request's state (shared assistantRequestState.js).
 * @param {{ status?: string, metadata?: object, planWaiting?: { kind: string, why: string }, planPaused?: boolean,
 *   agentSession?: { turn?: { active?: boolean } }, agentThinking?: boolean } | null} session a session as the session
 *   list and sessions.inspect give it: its metadata, its engine's turn, and, while its plan waits, why (`planWaiting`),
 *   and whether its plan is paused (`planPaused`)
 * @returns {{ needsPerson: boolean, waitsFor: string }}
 */
function sessionWaitsForPerson(session) {
  if (!session || session.status === "archived") return { needsPerson: false, waitsFor: "" };
  const waiting = session.planPaused === true ? null : session.planWaiting || null;
  const waitsFor = waiting ? planWaitingLine(waiting) : "";
  // A request never waits (10 Dec 2026): it needs the person only where its AI asked them something, or its next step's
  // delivery waits for Check delivery.
  const request = assistantRoutingRequestForDisplay(session.metadata);
  // A turn that still runs beside a waiting plan, or after the AI's question (its engine started it again), is work, not
  // the person's to answer, until it ends (21 Dec 2026); its engine says so (one truth, 22 Dec 2026).
  const turnRuns = session.agentSession?.turn?.active === true || session.agentThinking === true;
  const asked = Boolean(waiting) || request?.awaitingAnswer === true;
  return { needsPerson: asked && !turnRuns || request?.delivery === "uncertain", waitsFor: turnRuns ? "" : waitsFor };
}

function workPlanStepLine(step, request, running = false) {
  if (!step) return "";
  const current = workPlanState(step);
  if (current.state === "done") return PLAN_DONE;
  if (current.state === "waiting") return planWaitingLine(current.waiting);
  if (current.state === "checking") {
    return `Plan: ${BACKGROUND_WORK_WORDS} · ${workPlanBackgroundWork(step)}${current.part ? ` (${current.part.label})` : ""}`;
  }
  const built = step.step === "review" ? step.items : step.built;
  // Every item built, some not proven yet: the implementing turn proves them before the plan's Review and Deslop.
  const proven = step.step === "implementation" && built === step.items && step.unproven?.length
    ? `, ${built - step.unproven.length} proven` : "";
  // A plan paused once complete, before its final check passed, has no count left to show.
  if (current.state === "paused" && step.step === "completed") return "Paused · every item built";
  if (current.state === "paused") return `Paused · ${built} of ${step.items} built${proven}`;
  // Every item proven: its Review and Deslop runs (and may have completed the plan while its turn still runs).
  if (current.state === "working" && ["review", "completed"].includes(step.step)) return `Plan: working · ${REVIEW_NAME}`;
  if (current.state === "working") return `Plan: working · ${built} of ${step.items} built${proven}`;
  // Not running: it starts once the person approves it (Implement plan, or asking in chat).
  const ready = step.step === "implementation" ? workPlanTitles(workPlanCurrent(step)) : "";
  // While a turn runs beside it (Senior still writing it, say), the bar's ▶ and Stop are that turn's: no approval asked.
  if (step.step === "implementation" && !step.built && running) return ready ? `Plan not started yet: ${ready}` : "Plan not started yet";
  if (step.step === "implementation" && !step.built) return ready ? `Plan ready: approve it to start ${ready}` : "Plan ready: approve it to start it";
  return `Plan ready: ${built} of ${step.items} built${proven}`;
}

export {
  BACKGROUND_WORK_SHORT,
  MANUAL_PROOF_FORM,
  PLAN_PROOF_HOW,
  WORK_PLAN_ITEM_STATUS,
  workPlanItemList,
  workPlanBackgroundWork,
  markdownLines,
  parseWorkPlanLines,
  sessionWaitsForPerson,
  workPlanItemsKey,
  workPlanCurrent,
  workPlanItems,
  workPlanStartNote,
  workPlanTitles,
  workPlanFreshness,
  workPlanQueuedLines,
  workPlanStateWord,
  workPlanStatusLine,
  workPlanStep,
  workPlanWaiting,
  workPlanTitleInText,
  workPlanWaitingWork,
  workPlanWork,
  workPlanScope,
  workPlanScopeLines
};
