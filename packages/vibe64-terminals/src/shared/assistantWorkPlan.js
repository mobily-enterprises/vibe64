/**
 * Keep checklist recognition identical in stored progress and the plan viewer.
 * A checklist item carries one of three marks: `[ ]` not done yet, `[~]` built
 * (implemented, and its own focused checks pass) and `[x]` proven by the
 * plan's Review and Deslop. `built` is true for a built or proven item,
 * `checked` only for a proven one.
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

/**
 * Compare the agreed content while allowing checklist progress and completion.
 * @param {string} text
 */
function workPlanScope(text) {
  const lines = text.replace(/^Status: completed\r?$/mu, "Status: active").split("\n");
  return parseWorkPlanLines(lines.join("\n")).map((item, index) =>
    item.checked === undefined ? lines[index] : lines[index].replace(/^(\s*(?:[-*+]|\d+[.)]) \[)[ xX~]/u, "$1 ")).join("\n");
}

/**
 * Where a plan is, read from the plan itself: implementing its first item not built yet (- [ ]), its Review and Deslop
 * once every item is built, or completed. Null for a plan with no checklist items. Only the plan's Review and Deslop
 * moves it on from its review: the step a plan shows never starts anything by itself.
 * @param {{ status?: string, text?: string } | null} plan
 * @returns {{ step: "implementation", item: number, items: number, title: string } | { step: "review" } |
 *   { step: "completed" } | null}
 */
function workPlanStep(plan) {
  if (!plan || typeof plan.text !== "string") return null;
  if (plan.status === "completed") return { step: "completed" };
  const items = parseWorkPlanLines(plan.text).filter((entry) => entry.checked !== undefined);
  if (!items.length) return null;
  const open = items.findIndex((entry) => !entry.built);
  if (open >= 0) return { step: "implementation", item: open + 1, items: items.length, title: items[open].text };
  return { step: "review" };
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
 * A plan's or item's title where words follow it: without the full stop, or spaces, its
 * author may have ended it with, so what follows keeps one stop ("… on the test machine. Continue …", never
 * "machine.. Continue").
 * @param {string} title
 */
function workPlanTitleInText(title) {
  return String(title || "").replace(/[.\s]+$/u, "");
}

// The plan's last step, as the person reads it.
const REVIEW_NAME = "Review and Deslop";

/**
 * What a plan's step does, in words: the plan's change while a request changes it, the item, or its Review and Deslop.
 * @param {ReturnType<typeof workPlanStep>} step
 * @param {{ stage?: string | null } | null} [request]
 */
function workPlanWork(step, request = null) {
  if (request?.stage === "planning") return "changing the plan";
  if (step.step === "review") return REVIEW_NAME;
  return `item ${step.item} of ${step.items}, ${workPlanTitleInText(step.title)}`;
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
    return `Plan ready: approve it to start item ${step.item} of ${step.items}, ${workPlanTitleInText(step.title)}`;
  }
  // The person's Stop paused the plan: only its Continue goes on, never a message, which is answered as its own turn.
  const paused = workPlanPausedStep(request);
  if (workPlanPausedAt(step, paused)) {
    const held = `Paused: ${workPlanWork(step)}`;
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
  // The plan's Review and Deslop starts once its implementing turn reports it finished; otherwise the next step's
  // Continue starts it (assistantNextStep).
  if (step.step === "review") return request?.status === "working" ? `Plan: ${REVIEW_NAME}` : `Plan: built, ready for ${REVIEW_NAME}`;
  return `Plan: implementing item ${step.item} of ${step.items}, ${workPlanTitleInText(step.title)}`;
}

export {
  parseWorkPlanLines,
  workPlanAwaitsApproval,
  workPlanFreshness,
  workPlanPausedAt,
  workPlanPausedStep,
  workPlanStatusLine,
  workPlanStep,
  workPlanTitleInText,
  workPlanWork,
  workPlanScope
};
