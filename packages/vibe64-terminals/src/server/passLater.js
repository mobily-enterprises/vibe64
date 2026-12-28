// What a pass leaves for later, told as it finishes (the owner, 28 Dec 2026: "The user must be told as soon as the pass
// is over and be given the chance to make a plan for it"). Genesis 1.12.2 keeps the later items in later.md in Git's own
// directory (`git rev-parse --git-path genesis/later.md`), one line each: `- <what> — deferred because <why> — <file:line>
// (<pass> pass, <YYYY-MM-DD>)`, and its `pass finish` answers this run's lines (`later`). The pass's finish lists them,
// with the "Decisions taken" of the pass's report, and asks one numbered question, which the chat's answer controls
// answer; "Make a plan for these" asks the AI for a plan naming each item, which the person reviews and starts like any
// plan. Nothing is stored: the items are read back from the finish's own words.
import { lstat } from "node:fs/promises";
import path from "node:path";
import { latestAssistantQuestionsAwaitingUserReply } from "@local/vibe64-runtime/shared/conversationQuestions";
import { sourceGit } from "./afterPlanBase.js";
import { regularFileText } from "./sourceHead.js";

// Genesis's later items, in Git's own directory, never the repository.
const LATER_GIT_PATH = "genesis/later.md";
const LATER_BYTES = 1024 * 1024;
const LATER_HEADING = "Left for later:";
const DECISIONS_HEADING = "Decisions taken:";
const LATER_QUESTION = "Make a plan for these later items?";
const MAKE_PLAN = "Make a plan for these";
const NOT_NOW = "Not now";

const listItem = (line) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/u, "").trim();

/**
 * The source's genesis/later.md in Git's own directory: read from the plain `.git` folder of a session's clone, with no
 * Git process (every Passes read asks it), else where Git's `rev-parse --git-path` names it. Read only as a regular
 * file (sourceHead.js regularFileText): the AI writes the source.
 * @param {string} sourceRoot
 * @returns {Promise<string>}
 */
async function laterText(sourceRoot) {
  const plain = await lstat(path.join(sourceRoot, ".git")).then((entry) => entry.isDirectory(), () => false) &&
    !await lstat(path.join(sourceRoot, ".git", "commondir")).then(() => true, () => false);
  let file = path.join(sourceRoot, ".git", LATER_GIT_PATH);
  if (!plain) {
    const where = await sourceGit(sourceRoot, ["rev-parse", "--git-path", LATER_GIT_PATH]).catch(() => null);
    if (!where?.ok) return "";
    file = path.resolve(sourceRoot, where.stdout.trim());
  }
  return (await regularFileText(file, LATER_BYTES).catch(() => null)) || "";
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
 * list items after that heading, up to the next heading or list name.
 * @param {string} report the AI's report, its reply
 * @returns {string[]}
 */
function decisionsTaken(report) {
  const lines = String(report || "").split("\n");
  const start = lines.findIndex((line) => /decisions taken/iu.test(line));
  if (start < 0) return [];
  const items = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(?:#|\*\*[^*]+\*\*\s*$|(?:\*\*)?later\b)/iu.test(line) || (items.length && !line.trim())) break;
    if (/^\s*(?:[-*+]|\d+[.)])\s+/u.test(line)) items.push(listItem(line));
  }
  return items;
}

/**
 * What the finish adds to its line: this run's later items as Genesis's finish answered them, word for word, the
 * decisions taken, and with later items the one numbered question; "" with neither.
 * @param {{ later: string[], decisions: string[] }} report
 */
function passFinishReport({ later, decisions }) {
  const items = later.map((line) => String(line).trim()).filter(Boolean).map((line) => (line.startsWith("- ") ? line : `- ${line}`));
  const parts = [];
  if (items.length) parts.push([LATER_HEADING, ...items].join("\n"));
  if (decisions.length) parts.push([DECISIONS_HEADING, ...decisions.map((item) => `- ${item}`)].join("\n"));
  if (items.length) parts.push(`[1] ${LATER_QUESTION}\nPossible answers:\n- ${MAKE_PLAN}\n- ${NOT_NOW}`);
  return parts.join("\n\n");
}

/**
 * The person's answer to a finished pass's question as the AI receives it: "Make a plan for these" asks for one plan
 * with an item for each later item, read back from the finish it answers (the open question's words), for the person
 * to review and start. Null for any other message, which goes as written.
 * @param {object} context the session's
 * @param {{ message?: string }} input the person's message
 * @returns {Promise<{ message: string, displayMessage: string } | null>}
 */
async function laterPlanFor(context, input) {
  const message = String(input?.message || "").trim();
  if (message !== `[1] ${MAKE_PLAN}`) return null;
  const tail = await context.runtime.store.readConversationTail(context.session.sessionId, { userLimit: 1 }).catch(() => []);
  const lines = latestAssistantQuestionsAwaitingUserReply(tail).split("\n");
  if (!lines.includes(`[1] ${LATER_QUESTION}`)) return null;
  const items = [];
  for (const line of lines.slice(lines.indexOf(LATER_HEADING) + 1)) {
    if (!line.startsWith("- ")) break;
    items.push(line);
  }
  if (!lines.includes(LATER_HEADING) || !items.length) return null;
  const note = "The person asked for a plan for the items the pass left for later. Make one plan with an item for each, " +
    "with vibe64-helper plan new, for them to review and start; build nothing yet.";
  return { message: `[Vibe64: ${note}]\n\n${items.join("\n")}\n\n${message}`, displayMessage: MAKE_PLAN };
}

export { decisionsTaken, laterPlanFor, openLaterItems, passFinishReport };
