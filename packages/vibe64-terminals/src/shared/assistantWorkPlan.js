import { PLAN_ITEMS_TOGETHER } from "@local/vibe64-runtime/shared/assistantFinishing";

/**
 * Keep checklist recognition identical in stored progress and the plan viewer.
 * A checklist item carries one of three marks: `[ ]` not done yet, `[~]` built
 * (implemented; an indented `Checked:` line under it records the focused check
 * that passed, workPlanItems) and `[x]` proven by the plan's Review and Deslop.
 * `built` is true for a built or proven item, `checked` only for a proven one.
 */
function parseWorkPlanLines(text, options = {}) {
  const { markTechnicalDetails = false } = options;
  let fence = "";
  return text.split("\n").map((line) => {
    const marker = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = "";
      return { text: line };
    }
    const item = !fence && /^\s*(?:[-*+]|\d+[.)]) \[([ xX~])\] (.+)$/u.exec(line);
    return item ? { text: item[2], checked: item[1] === "x" || item[1] === "X", built: item[1] !== " " } : {
      text: line,
      ...(markTechnicalDetails && !fence && /^## Technical details\s*$/iu.test(line) ? { technicalDetails: true } : {})
    };
  });
}

// An item's own lines, indented under it: the items it needs built first and the test files that prove it (Senior's),
// and what the implementing turn records as it goes: its state while it is not built (and, from plans before Vibe64
// ran item checks, a Checked line). Its mark says whether it is built.
const DEPENDS_LINE = /^\s+Depends on:\s*(.*?)\s*$/iu;
const TESTS_LINE = /^\s+Tests:\s*(.*?)\s*$/iu;
const STATE_LINE = /^\s+State:\s*(.*?)\s*$/iu;
const CHECKED_LINE = /^\s+Checked:\s*(.*?)\s*$/iu;

// What each item's status reads as, in the plan's view, its legend and its lines: not built yet (ready to start, or
// waiting for an item it depends on), worked on now, blocked on the person, built (the code is written), built with
// its tests passing (only from a test run Vibe64 records, never from the plan's text), or proven by the plan's Review
// and Deslop (- [x]).
const WORK_PLAN_ITEM_STATUS = Object.freeze({
  ready: "Not started",
  waiting: "Waiting",
  working: "Working on",
  blocked: "Needs you",
  built: "Built",
  tested: "Built, tests pass",
  proven: "Proven by review"
});

/**
 * An item's status, from its mark, its own lines and the item checks Vibe64 recorded (`passed`, the items whose named
 * tests a recorded run passed, red before the change and green after): proven (- [x]), built with its tests passing
 * (- [~] and a passed check), built (- [~]), and, while not built, blocked or working (its State line), ready (every
 * item it depends on is built) or waiting. Nothing in the plan's text makes an item "Built, tests pass": a Checked line
 * is the agent's word, not a run Vibe64 recorded.
 */
function itemStatus(entry, items, passed) {
  if (entry.checked) return "proven";
  if (entry.built) return passed.has(entry.item) ? "tested" : "built";
  if (entry.state) return entry.state;
  return entry.dependsOn.every((number) => items[number - 1].built) ? "ready" : "waiting";
}

/**
 * A plan's checklist items, numbered from 1 as Depends on lines name them, each with the items it depends on, its
 * State and Checked lines and its status (WORK_PLAN_ITEM_STATUS). An item without a Depends on line depends on every
 * earlier item, so a plan written before the line keeps its order; "Depends on: none" depends on nothing. A number
 * that names no other item holds nothing back. An item's own lines follow it, indented, until a line that is not (a
 * blank line ends nothing). `progressLines` are the indexes of the items' State and Checked lines, which Junior may
 * change as it changes marks (workPlanScope). An item's Tests line names the test files that prove it
 * (`Tests: \`file\`, \`file\``), or says it changes no behaviour (`Tests: refactor`): `tests` is null without one.
 * @param {string} text
 * @param {{ passed?: Iterable<number> }} [checks] the items whose recorded check passed (planItemChecks.js)
 * @returns {{ items: { item: number, title: string, built: boolean, checked: boolean, dependsOn: number[],
 *   state: "" | "working" | "blocked", reason: string, checkedBy: string,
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
  const lines = text.replace(/^Status: completed\r?$/mu, "Status: active").split("\n");
  const { progressLines } = workPlanItems(lines.join("\n"));
  return parseWorkPlanLines(lines.join("\n")).flatMap((item, index) => {
    if (progressLines.has(index)) return [];
    return [item.checked === undefined ? lines[index] : lines[index].replace(/^(\s*(?:[-*+]|\d+[.)]) \[)[ xX~]/u, "$1 ")];
  }).join("\n");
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
 * Where a plan is, read from the plan itself: implementing, until every item is built, then its Review and Deslop, or
 * completed. Null for a plan with no checklist items. While it is implemented it counts its items built and those
 * whose tests a run Vibe64 recorded passed, and lists its items not built by status (workPlanItems): working, blocked on
 * the person, ready or waiting. Every ready item starts together (workPlanStartNote), and a blocked item holds back
 * only the items that depend on it. Titles are plain words. Only the plan's Review and Deslop moves it on from its
 * review: the step a plan shows never starts anything by itself.
 * @param {{ status?: string, text?: string } | null} plan
 * @param {{ passed?: Iterable<number> }} [checks] the items whose recorded check passed (workPlanItems)
 * @returns {{ step: "implementation", items: number, built: number, tested: number,
 *   working: { item: number, title: string }[], ready: { item: number, title: string }[],
 *   blocked: { item: number, title: string, reason: string }[], waiting: { item: number, title: string }[] } |
 *   { step: "review" } | { step: "completed" } | null}
 */
function workPlanStep(plan, checks = {}) {
  if (!plan || typeof plan.text !== "string") return null;
  if (plan.status === "completed") return { step: "completed" };
  const { items } = workPlanItems(plan.text, checks);
  if (!items.length) return null;
  if (items.every((entry) => entry.built)) return { step: "review" };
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
    waiting: []
  };
  for (const entry of items.filter((open) => !open.built)) {
    const named = { item: entry.item, title: plainTitle(entry.title) };
    step[entry.status].push(entry.status === "blocked" ? { ...named, reason: entry.reason } : named);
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
 * What the implementing turn starts now, told in its message: every ready item together, split as PLAN_ITEMS_TOGETHER
 * says, and never held back by a blocked one. Empty when no item is ready.
 * @param {ReturnType<typeof workPlanStep>} step
 */
function workPlanStartNote(step) {
  if (step?.step !== "implementation" || !step.ready.length) return "";
  const named = step.ready.map((entry) => `item ${entry.item}, “${entry.title}”`);
  const list = named.length < 2 ? named[0] : `${named.slice(0, -1).join(", ")}, and ${named.at(-1)}`;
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
 * One line saying where an open plan is: its step, unless the chat's request is waiting: for the person's answer (or
 * questions the chat shows), for another turn to end before its next step starts by itself, or to go on. A stopped
 * request (the person's Stop) pauses the plan ("Paused: …"); one that waits for any other reason says "Waiting: …".
 * Either says what waits (the item, or the plan's Review and Deslop). The person's Stop at the plan's Review and
 * Deslop or at an item keeps it paused through their later messages, until
 * the plan's Continue (workPlanPausedStep): its line says so ("Choose Continue to go on"). Otherwise the action that
 * continues it is never named here: the chat's next step (assistantNextStep) shows the one that does,
 * and a waiting request it offers none for goes on with a message. It never says whose turn runs meanwhile: a message
 * the person sends replaces a waiting request, or joins the running turn as a steer, so the turn running beside one
 * is not a request of theirs. A plan behind its work says so: how many files changed since its last update. The chat's
 * next step and the problem report read it.
 * @param {ReturnType<typeof workPlanStep>} step
 * @param {{ questions?: number, request?: { status?: string, stage?: string | null, awaitingAnswer?: boolean,
 *   stopped?: boolean, followup?: { owed?: boolean } } | null,
 *   freshness?: ReturnType<typeof workPlanFreshness> }} [state]
 *   questions: the questions the chat offers answers for; freshness: the plan's
 */
function workPlanStatusLine(step, { questions = 0, request = null, freshness = null } = {}) {
  const line = workPlanStepLine(step, { questions, request });
  if (!line || step.step === "completed" || !freshness?.behind) return line;
  // No minutes here: the line is a live status, read out again whenever it changes.
  return `${line} · ${freshness.changed.replace(/ since$/u, " since the plan's last update")}`;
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

// The plan's last step, as the person reads it.
const REVIEW_NAME = "Review and Deslop";
// Every item built, but the plan's Verification failed: its implementation fixes what failed before the Review.
const FIXING_NAME = "fixing what its Verification found";

/**
 * What a plan's step does, in words: the plan's change while a request changes it, its progress and the items it is
 * on (workPlanProgress), or its Review and Deslop.
 * @param {ReturnType<typeof workPlanStep>} step
 * @param {{ stage?: string | null } | null} [request]
 */
function workPlanWork(step, request = null) {
  if (request?.stage === "planning") return "changing the plan";
  if (step.step === "review") return request?.planVerification?.status === "failed" ? FIXING_NAME : REVIEW_NAME;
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
 * The plan step the person stopped and has not continued since: their Stop at the plan's Review and Deslop, or at an
 * item of its implementation (any implementation turn: the plan's step is read against
 * the plan where it is used, workPlanPausedAt), which every request that replaces the stopped one keeps (`planPaused`,
 * assistantRoutingAdmission) until the person presses the plan's own Continue (or Implement plan). Meanwhile nothing
 * Vibe64 does by itself moves the plan on: a message is
 * answered as its own turn, and its report never involves the plan.
 * @param {{ planPaused?: { stage: string, title?: string, item?: string }, stopped?: boolean, stage?: string | null,
 *   planInvolved?: boolean } | null | undefined} request the saved request
 * @returns {{ stage: "review" | "implementation", title?: string, item?: string } | null}
 */
function workPlanPausedStep(request) {
  // A plan the person hasn't approved has not started: a Stop pauses nothing of it (workPlanAwaitsApproval).
  if (request?.planAwaitsApproval) return null;
  if (request?.planPaused) return request.planPaused;
  if (request?.stopped !== true) return null;
  // Who stopped it, and when, stays with the pause for the card that says so (assistantNextStep).
  const by = request.stoppedBy ? { stoppedBy: request.stoppedBy } : {};
  if (request.stage === "implementation") return { stage: "implementation", ...by };
  return request.stage === "review" && request.planInvolved === true ? { stage: "review", ...by } : null;
}

/**
 * Whether the request holds a plan the person hasn't approved: Auto's planning request that saved it and waits for their
 * Implement plan, or a request that replaced one of those before they approved it (`planAwaitsApproval`, which
 * assistantRoutingAdmission carries from request to request with the plan's revision). They approve it with Implement
 * plan, or by asking in chat, once that message's turn works the plan (its report involves it, assistantRoutingOutcomes).
 * Until then nothing implements it: a Stop pauses nothing of it, the plan's Continue refuses, and the chat's next step
 * offers Implement plan.
 * @param {object | null | undefined} request the saved routing request
 */
function workPlanAwaitsApproval(request) {
  if (!request || request.helper) return false;
  return Boolean(request.planAwaitsApproval) || request.mode === "auto" && request.stage === "planning" && request.status === "waiting" &&
    ["pending", "accepted"].includes(request.delivery) && request.workPlan?.status === "active" && Boolean(request.workPlan.revision);
}

/**
 * Whether the plan's step is the one the person paused (workPlanPausedStep): its Review and Deslop, or its
 * implementation, with the Review and Deslop that follows it.
 * @param {ReturnType<typeof workPlanStep>} step
 * @param {ReturnType<typeof workPlanPausedStep>} paused
 */
function workPlanPausedAt(step, paused) {
  if (!paused || !step) return false;
  return paused.stage === "implementation" ? ["implementation", "review"].includes(step.step) : step.step === "review";
}

function workPlanStepLine(step, { questions, request }) {
  if (!step) return "";
  if (step.step === "completed") return "Plan: completed";
  const waiting = request?.status === "waiting";
  if (waiting && request.awaitingAnswer || questions > 0) {
    return `Plan: needs you${questions > 0 ? ` (${questions} ${questions === 1 ? "question" : "questions"})` : ""}`;
  }
  // A plan the person hasn't approved, with nothing running: it starts once they approve it (workPlanAwaitsApproval).
  if (request?.planAwaitsApproval && request.status !== "working" && step.step === "implementation") {
    const ready = workPlanTitles(workPlanCurrent(step));
    return ready ? `Plan ready: approve it to start ${ready}` : "Plan ready: approve it to start it";
  }
  // The person's Stop paused the plan: only its Continue goes on, never a message, which is answered as its own turn.
  const paused = workPlanPausedStep(request);
  if (workPlanPausedAt(step, paused)) {
    const held = `Paused: ${workPlanWork(step, { planVerification: request?.planVerification })}`;
    return `${held}${/[!?…]$/u.test(held) ? "" : "."} Choose Continue to go on`;
  }
  // A step a planned restart paused is owed: it starts by itself once the restart window ends (assistantRoutingOwedSteps.js).
  // An item's title is set off by a comma, so the line never reads as part of the title.
  if (waiting && request.followup?.owed && !request.stopped) {
    const work = workPlanWork(step, request);
    return `Plan: ${work}${step.step === "implementation" && request.stage !== "planning" ? "," : ""} starts after the restart`;
  }
  if (waiting) {
    // A stopped request (the person's Stop) is paused; any other waits.
    const held = `${request.stopped ? "Paused" : "Waiting"}: ${workPlanWork(step, request)}`;
    // A title that ends with its own question or exclamation mark is a sentence already.
    return `${held}${/[!?…]$/u.test(held) ? "" : "."} Send a message to go on`;
  }
  // Every item built: the plan's one Verification runs first (on the host's check runner, or in an AI turn), then its
  // Review and Deslop starts once its implementing turn reports it finished; otherwise the next step's Continue starts it
  // (assistantNextStep).
  if (step.step === "review" && request?.status === "working" && ["running", "ai"].includes(request.planVerification?.status)) {
    return "Plan: running its Verification";
  }
  if (step.step === "review" && request?.planVerification?.status === "failed") return `Plan: ${FIXING_NAME}`;
  if (step.step === "review") return request?.status === "working" ? `Plan: ${REVIEW_NAME}` : `Plan: built, ready for ${REVIEW_NAME}`;
  return `Plan: ${workPlanProgress(step, "working on: ")}`;
}

export {
  WORK_PLAN_ITEM_STATUS,
  parseWorkPlanLines,
  workPlanItemsKey,
  workPlanCurrent,
  workPlanItems,
  workPlanStartNote,
  workPlanTitles,
  workPlanAwaitsApproval,
  workPlanFreshness,
  workPlanPausedAt,
  workPlanPausedStep,
  workPlanStatusLine,
  workPlanStep,
  workPlanTitleInText,
  workPlanWaitingWork,
  workPlanWork,
  workPlanScope
};
