// What a pass leaves for later, told as it finishes (the owner, 28 Dec 2026: "The user must be told as soon as the pass
// is over and be given the chance to make a plan for it"). Genesis 1.12.2 keeps the later items in later.md in Git's own
// directory (`git rev-parse --git-path genesis/later.md`), one line each: `- <what> — deferred because <why> — <file:line>
// (<pass> pass, <YYYY-MM-DD>)`, and its `pass finish` answers this run's lines (`later`). The pass's finish lists them,
// with the "Decisions taken" of the pass's report, and asks one numbered question, which the chat's answer controls
// answer; "Make a plan for these" asks the AI for a plan naming each item, which the person reviews and starts like any
// plan, "Not now" makes no AI turn, and any other reply reaches the AI with the question and items it answers. A queue's
// passes (a Master pass) ask once: each pass's finish lists its own, and the queue's end lists every pass's and asks
// (masterPassNextPass.js), from what each finish kept in the editor's private pass folder (`pass-queue-later.json`).
// The answer reads the items back from the question's own words.
import { lstat, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { latestAssistantQuestionsAwaitingUserReply } from "@local/vibe64-runtime/shared/conversationQuestions";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { passLedgerDirectory } from "./assistantWorkPlan.js";
import { regularFileText } from "./sourceHead.js";

// Genesis's later items, in Git's own directory, never the repository.
const LATER_GIT_PATH = "genesis/later.md";
const LATER_BYTES = 1024 * 1024;
const LATER_HEADING = "Left for later:";
const DECISIONS_HEADING = "Decisions taken:";
const LATER_QUESTION = "Make a plan for these later items?";
const MAKE_PLAN = "Make a plan for these";
const NOT_NOW = "Not now";
// What a queue's finished passes left for later, until the queue's end asks about all of it.
const QUEUE_LATER = "pass-queue-later.json";

/**
 * The source's genesis/later.md in Git's own directory, read with no Git process (every Passes read asks it): a clone's
 * plain `.git` folder, or the git dir a worktree's `.git` file names on its `gitdir:` line. Read only as a regular file
 * (sourceHead.js regularFileText): the AI writes the source.
 * @param {string} sourceRoot
 * @returns {Promise<string>}
 */
async function laterText(sourceRoot) {
  const dotGit = path.join(sourceRoot, ".git");
  let gitDir = dotGit;
  if (!await lstat(dotGit).then((entry) => entry.isDirectory(), () => false)) {
    const named = /^gitdir:[ \t]*(.+?)\s*$/mu.exec(await regularFileText(dotGit, 4096).catch(() => null) || "")?.[1];
    if (!named) return "";
    gitDir = path.resolve(sourceRoot, named);
  }
  return (await regularFileText(path.join(gitDir, LATER_GIT_PATH), LATER_BYTES).catch(() => null)) || "";
}

/**
 * How many later items the source's genesis/later.md holds, as the Passes panel counts them: its item lines.
 * @param {string} sourceRoot
 */
async function openLaterItems(sourceRoot) {
  if (!sourceRoot) return 0;
  return (await laterText(sourceRoot)).split("\n").filter((line) => /^\s*-\s+\S/u.test(line)).length;
}

/**
 * The "Decisions taken" of a pass report (Genesis's pass report ends with two lists, "Decisions taken" and "Later"): the
 * `- ` items under a line that starts with "Decisions taken" (a markdown heading, bold or a plain line), up to the next
 * heading, "Later", or a blank line followed by anything but an item. "Decisions taken: none" names none.
 * @param {string} report the AI's report, its reply
 * @returns {string[]}
 */
function decisionsTaken(report) {
  const lines = String(report || "").split("\n");
  const start = lines.findIndex((line) => /^\s*(?:#{1,6}\s+)?(?:\*\*)?decisions taken\b/iu.test(line));
  if (start < 0 || /decisions taken\W*none\b/iu.test(lines[start])) return [];
  const items = [];
  let blank = false;
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) {
      blank = true;
      continue;
    }
    const item = /^\s*-\s+(\S.*)$/u.exec(line);
    if (!item) {
      if (blank || /^\s*(?:#|\*\*|later\b)/iu.test(line)) break;
      continue;
    }
    blank = false;
    items.push(item[1].trim());
  }
  return items;
}

/**
 * What a finish adds to its line: the later items as Genesis's finish answered them, word for word, the decisions taken,
 * and with later items the one numbered question, unless `ask` is false (a queue's pass: its queue's end asks); "" with
 * neither.
 * @param {{ later?: unknown, decisions?: string[], ask?: boolean }} report
 */
function passFinishReport({ later, decisions = [], ask = true }) {
  const items = (Array.isArray(later) ? later : []).map((line) => String(line).trim()).filter(Boolean)
    .map((line) => (line.startsWith("- ") ? line : `- ${line}`));
  const parts = [];
  if (items.length) parts.push([LATER_HEADING, ...items].join("\n"));
  if (decisions.length) parts.push([DECISIONS_HEADING, ...decisions.map((item) => `- ${item}`)].join("\n"));
  if (items.length && ask) parts.push(`[1] ${LATER_QUESTION}\nPossible answers:\n- ${MAKE_PLAN}\n- ${NOT_NOW}`);
  return parts.join("\n\n");
}

/** What a queue's finished passes kept for its end: `{ queueId, later, decisions }`, or one with nothing. */
async function readQueueLater(context, queueId) {
  const kept = await readFile(path.join(passLedgerDirectory(context), QUEUE_LATER), "utf8").then(JSON.parse, () => null);
  return kept?.queueId === queueId && Array.isArray(kept.later) && Array.isArray(kept.decisions) ? kept
    : { queueId, later: [], decisions: [] };
}

/**
 * A queue's pass finished: its later items, and its decisions under its title, join what the queue's end asks about.
 * Another queue's kept items are dropped.
 * @param {object} context
 * @param {{ queueId: string, title: string, later?: unknown, decisions?: string[] }} finished
 */
async function keepQueueLater(context, { queueId, title, later, decisions = [] }) {
  const kept = await readQueueLater(context, queueId);
  kept.later.push(...(Array.isArray(later) ? later.map(String) : []));
  kept.decisions.push(...decisions.map((item) => `${title}: ${item}`));
  const file = path.join(passLedgerDirectory(context), QUEUE_LATER);
  await writeFileAtomic(file, `${JSON.stringify(kept)}\n`, { directoryMode: 0o700, fileMode: 0o600 });
}

/**
 * The queue's end: what its passes left for later and decided, said once with the question (passFinishReport), and
 * removed. "" with nothing kept.
 * @param {object} context
 * @param {string} queueId
 */
async function takeQueueLater(context, queueId) {
  const kept = await readQueueLater(context, queueId);
  await rm(path.join(passLedgerDirectory(context), QUEUE_LATER), { force: true });
  return passFinishReport(kept);
}

/**
 * The person's message, when it answers a finished pass's question that is still open (the chat's newest question,
 * conversationQuestions.js): null when it answers none. Its first line decides: "[1] Make a plan for these" asks for
 * one plan with an item for each later item, read back from the question's words, for the person to review and start,
 * with whatever the person added after that line (Colleague's answer_questions adds `\n\n<context>`); "Not now", in
 * any form, is `notNow`, which Vibe64 records with no AI turn; any other reply reaches the AI with the question and its
 * items quoted, so the AI knows what it answers.
 * @param {object} context the session's
 * @param {{ message?: string }} input the person's message
 * @returns {Promise<{ notNow: true } | { message: string, displayMessage: string } | null>}
 */
async function laterAnswer(context, input) {
  const message = String(input?.message || "").trim();
  if (!message) return null;
  const tail = await context.runtime.store.readConversationTail(context.session.sessionId, { userLimit: 1 }).catch(() => []);
  const lines = latestAssistantQuestionsAwaitingUserReply(tail).split("\n");
  if (!lines.includes(`[1] ${LATER_QUESTION}`) || !lines.includes(LATER_HEADING)) return null;
  const items = [];
  for (const line of lines.slice(lines.indexOf(LATER_HEADING) + 1)) {
    if (!line.startsWith("- ")) break;
    items.push(line);
  }
  const displayMessage = String(input.displayMessage || input.message);
  const [first, ...rest] = message.split("\n");
  const answer = first.trim().replace(/^\[1\]\s*/u, "");
  if (/^not now\b/iu.test(answer)) return { notNow: true };
  if (!answer.startsWith(MAKE_PLAN)) {
    const note = `The person answers the finished pass's question "${LATER_QUESTION}" about these items it left for later.`;
    return { message: `[Vibe64: ${note}]\n\n${items.join("\n")}\n\n${message}`, displayMessage };
  }
  const added = rest.join("\n").trim();
  const note = "The person asked for a plan for the items the pass left for later. Make one plan with an item for each, " +
    "with vibe64-helper plan new, for them to review and start; build nothing yet." +
    (added ? " What they added follows the items." : "");
  return { message: `[Vibe64: ${note}]\n\n${items.join("\n")}${added ? `\n\n${added}` : ""}`, displayMessage };
}

export { decisionsTaken, keepQueueLater, laterAnswer, openLaterItems, passFinishReport, takeQueueLater };
