import vm from "node:vm";
import { agentControlIdentitySource } from "@local/vibe64-execution/server";
import { AGENT_COMMAND_LIMIT_MINUTES, PLAN_CHECK_ANSWER_MINUTES, PLAN_CHECK_ANSWER_MS, PLAN_CHECK_GOES_ON_EXIT_CODE } from "./planCheckRuns.js";
import { MANUAL_PROOF_FORM } from "../shared/assistantWorkPlan.js";
import { PAGE_LIMIT, PLAN_LIMIT } from "./assistantWorkPlanFiles.js";

// What a plan read's argument that is neither --input nor --all hears: its fields go in the --input JSON (23 Dec 2026:
// an agent's plan read --offset 16000 was refused only with the usage line).
const READ_ARGUMENTS = `plan read takes its fields as JSON on stdin with --input (echo '{"offset":${PAGE_LIMIT},"expectedRevision":"...",`
  + "\"expectedProgressRevision\":\"...\"}' | vibe64-helper plan read --input), or --all for the whole plan; it doesn't read the argument ";
// How many items of each list the printed answer names (current.step's, itemChecks, queue entries, a deep run's parts
// that still need reads); the rest are counted. A history names its first few, a deep run's part its first files.
const LIST_SHOWN = 10;
const HISTORY_SHOWN = 3;
const MISSING_FILES_SHOWN = 5;
// What a printed answer stays within: Claude shows 30,000 characters of a command's output, with room to spare.
const PRINTED_LIMIT = 28_000;
// read --all with --input: the whole read takes no fields.
const ALL_TAKES_NO_INPUT = "plan read --all takes no --input: it reads the whole Plan and Progress and needs no fields. "
  + "For a page, use read --input alone. Nothing was read.";

// How long the command waits for any plan command's answer but check's. Vibe64 goes on with a command its caller stopped
// waiting for (the plan route has no abort), so a change past it is judged from the plan itself (afterNoAnswer below).
const ANSWER_MS = 15_000;

/**
 * This client uses the existing session control socket and identity: the control environment variable's, else the
 * session control file's. Plan writes stay in the server owner, where the admitted model role is available.
 * @param {string} controlEnvironmentName
 * @param {string} controlFilePath
 * @param {{ answerMs?: number }} [options] answerMs: how long it waits for an answer; tests give a shorter one
 */
function planCommandSource(controlEnvironmentName, controlFilePath, { answerMs = ANSWER_MS } = {}) {
  return `#!/usr/bin/env -S node --
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

${agentControlIdentitySource(controlFilePath)}
const [operation, ...extra] = process.argv.slice(2);
if (!operation || ["--help", "-h"].includes(operation)) {
  console.log('Usage: vibe64-helper plan <read|history|new|write|progress-write|complete|archive|reopen|outcome|start|queue>\\n'
    + '       vibe64-helper plan check --item <N>\\n'
    + 'check --item N: Vibe64 runs the test files item N names on its Tests line, with the runner the Stack declares for them, and records the run: an item\\'s check runs its tests twice (before and after the change), on the session\\'s tree, where they must pass, then on the commit the plan\\'s changes start from, where they must fail. Checks of different items run at once, each on a free place the host\\'s check runner gives it (a test-machine slot), so check every built item together rather than one after another. plan check answers within ${PLAN_CHECK_ANSWER_MINUTES} minutes, under an agent command\\'s ${AGENT_COMMAND_LIMIT_MINUTES}-minute limit: when the item\\'s check is still going, it prints the ids of the checks it runs and exits ${PLAN_CHECK_GOES_ON_EXIT_CODE}: the item\\'s check goes on, and running vibe64-helper plan check --item N again waits for it and gives its result, never starting a second one. Only the check\\'s record makes the item Built, tests pass, and lets a turn full-tick it (- [x]). The one Checked line you write is for an item no automated check can cover (Tests: refactor, a real phone, a suite only CI runs): ${MANUAL_PROOF_FORM}, saying why no check covers it and how you proved it; it lets you full-tick that item, and the plan view shows it. Tests: refactor needs no run; a runner Vibe64 doesn\\'t know leaves the item Built with the reason and the fix; a check that passed on the same tree returns its record without running again.\\n'
    + 'Mutations take JSON input on stdin. new/write require text (Markdown title and checklists: - [ ] not done yet, - [~] built, - [x] proven). A full tick (- [x]) needs proof: a passed check --item N, or a Checked line by hand; Vibe64 refuses it without either, naming the item and the fix, and changes nothing. progress-write requires progressText: the whole new Progress, under the name read returns it. A field an operation does not read, or a missing one it needs, is refused, never ignored, and changes nothing: the refusal names the fields the operation takes. The operation is the argument, never a field. A change with no answer within ${answerMs / 1000} s goes on in Vibe64 and can still land: the command then reads the plan and says whether it landed (landed: true, with the revisions the next change takes), has not landed yet, or can\\'t be told, and what to do next; never run it again before that read says so.\\n'
    + 'write and progress-write replace the whole Plan or Progress, built from all of it; they need only expectedRevision and expectedProgressRevision. readThrough is optional: the last page of a read (hasMore false), read --all and the answer of each write return it, and one that is given must be the current one. A progress-write without readThrough whose new Progress drops a ## heading the current Progress has is refused, naming it: read the whole pair with read --all and write from it. So is a write or progress-write without readThrough that drops a line past what a read\\'s first page printed (at most ${PAGE_LIMIT} characters, fewer where the page ended sooner), naming it. A write\\'s answer gives its revisions and readThrough, never the text.\\n'
    + 'read --all writes the whole Plan and Progress to two Markdown files of its own in this process\\'s TMPDIR and answers their paths as planFile and progressFile first, with the revisions and readThrough: Read both files in full. An engine that shows less than 30,000 characters of an answer (Codex shows 10 KiB) reads planFile and progressFile in line ranges, to the last line. For read pages (offset, limit up to ${PLAN_LIMIT}; a page is ${PAGE_LIMIT} characters by default) or archive selection, use read --input with JSON on stdin; read takes no other argument, and --all takes no --input. An answer gives its revisions, paging, readThrough and deepRun before its text; its current.step names the first ${LIST_SHOWN} items of each list (ready, waiting, working, blocked, unproven) and counts the rest as readyMore, waitingMore and so on: the checklist has them all. So do itemChecks, queue.entries (first ${LIST_SHOWN}), history (first ${HISTORY_SHOWN}) and deepRun.parts (the first ${LIST_SHOWN} parts that still need reads, each with its first ${MISSING_FILES_SHOWN} missingFiles and missingMore; partCount and partsNeedingReads count them all). A page that would print past ${PRINTED_LIMIT} characters ends sooner: follow its nextOffset. Bare read, read --all and history never wait for stdin.\\n'
    + 'Mutations require expectedRevision and expectedProgressRevision from the current paired read, unless no current plan exists.\\n'
    + 'Read returns BOTH text (Plan) and progressText (Progress). Before working or reviewing, read it all: read --all and both its files, or every page using offset/limit/expectedRevision/expectedProgressRevision, following nextOffset while hasMore.\\n'
    + 'Read/reopen may select an archiveId from history. Read also returns queue, the plans queued after the current one in order, without their text; read with only a queueId from it returns that queued plan, its text included.\\n'
    + 'If a current plan exists that is not building, checking or waiting, ask whether to update it or archive and replace it unless the user already chose; a plan asked for while it is building, checking or waiting goes in the queue with queue instead, never replacing it. Explain that the archive remains accessible; pass archiveCurrent:true only after replacement is authorized.\\n'
    + 'Read also returns workflow identity. outcome takes {messageId,turnId,stage,decision,explanation,progress} and paired revisions when this plan is involved; a wait also takes waitsFor, one line naming what it waits for. Decisions: continue, handoff, wait, complete. wait is only for something outside the person (another session\\'s commit, a deploy finishing, a test machine, a release, or a pause the person asked for); anything you need from the person (an answer, an OK, a choice) must be a numbered question in your final reply.\\n'
    + 'A Senior or Junior turn (in Auto, whichever Router chose), also one that only answers a question, creates, changes, reopens and archives a plan alike; only the plan\\'s Review and Deslop completes a plan, once every checklist item is - [x]. A turn that finished a plan reports handoff with its revisions once every item is proven (- [x]); Vibe64 refuses the report before, naming the items to build or prove, and only then runs the plan\\'s Review and Deslop.\\n'
    + 'Every turn saves ticks, State lines and Progress; Deslop or the UI pass the person started on its own outside the plan, a repair chat and a turn with no running request cannot make, reopen or archive a plan or change its scope: the refusal says which turn it is and how the person gets the change; do not retry it.\\n'
    + 'A pass\\'s plan holds only the work (its readers\\' batches, its findings and their fixes): no Deep run: line, no parts and no Files: lines. Vibe64 keeps the pass\\'s files in its ledger beside the plan (vibe64-helper pass --help): run vibe64-helper pass start --pass <id> --request <the pass\\'s request, word for word> first and tell the person at once what it lists and leaves out; after each batch of reads, vibe64-helper pass tick <its files> ticks each file an agent of this session received whole, never on anyone\\'s word, and a tick is never undone. A helper\\'s brief says only what to read and what to report, with no run line. Each finding is a fix item with its test, and a fix never sends a file back to be read. The pass is done when vibe64-helper pass status shows nothing unread and every fix is proven.\\n'
    + 'start (no input): the person asked in chat to build the plan (not with Implement plan): run it before any work on the plan, and the plan is Building, as Implement plan makes it. A plan already running, or waiting for the person, stays as it is (the person\\'s message carries a waiting plan on); a paused plan is refused, since only the person\\'s Resume turns it back on, so tell them so.\\n'
    + 'queue takes {text} and optionally session, text a whole plan as new takes it: the person asks for a plan while another is building, checking or waiting, so it goes in this session\\'s queue instead of replacing that plan, and starts by itself once the plan ahead of it is completed and saved; with no plan current or building it starts now, its first turn once yours ends. With session (another session\\'s ID or name, in this project; never your own), the plan goes in that session\\'s queue instead, and starts there by itself as one queued there would: only the person who may start work in that session\\'s main chat queues one there, its AI gets no message, and both chats get Vibe64\\'s line. A Senior or Junior turn queues a plan, for the person\\'s own request only (never another session\\'s message or Colleague\\'s). The answer\\'s line is what Vibe64 wrote in the chat about it: say only that about the queue.');
  process.exit(0);
}
${PRINTED_ANSWER_SOURCE}
try {
  const checking = operation === 'check';
  const whole = operation === 'read' && extra.length === 1 && extra[0] === '--all';
  if (operation === 'read' && extra.includes('--all') && extra.includes('--input')) throw new Error(${JSON.stringify(ALL_TAKES_NO_INPUT)});
  const stray = operation === 'read' && !whole ? extra.filter(arg => arg !== '--input') : [];
  if (stray.length) throw new Error(${JSON.stringify(READ_ARGUMENTS)} + stray.join(' ') + '. Nothing was read.');
  if (checking ? extra.length !== 2 || extra[0] !== '--item' || !/^[1-9][0-9]*$/.test(extra[1] || '')
    : !whole && extra.some(arg => arg !== '--input') || !['read', 'history', 'new', 'write', 'progress-write', 'complete', 'archive', 'reopen', 'outcome', 'start', 'queue'].includes(operation)) throw new Error('Use vibe64-helper plan --help.');
  let text = checking ? JSON.stringify({ item: Number(extra[1]) }) : whole ? JSON.stringify({ all: true }) : '';
  if (!checking && !whole && (!['read', 'history', 'start'].includes(operation) || extra.includes('--input')) && !process.stdin.isTTY) for await (const chunk of process.stdin) {
    text += chunk;
    if (Buffer.byteLength(text) > 512 * 1024) throw new Error('Plan input is too large.');
  }
  const input = text.trim() ? JSON.parse(text) : {};
  // The input is the agent's own fields: the operation is the argument of the command and Vibe64 adds the session identity,
  // so neither is taken from it, never silently replaced.
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('plan ' + operation + ' takes a JSON object on stdin: nothing changed. Use vibe64-helper plan --help.');
  const reserved = ['operation', 'token', 'sessionId', 'generationId'].filter(name => Object.hasOwn(input, name));
  if (reserved.length) throw new Error('plan ' + operation + ' does not read ' + reserved.join(', ') + ': nothing changed. The operation is the argument of the command, and Vibe64 adds the session identity itself.');
  const control = sessionControlIdentity(JSON.parse(process.env[${JSON.stringify(controlEnvironmentName)}] || 'null') || {});
  if (!control?.socketPath || !control.token || !control.sessionId || !control.generationId) throw new Error('Plan controls are unavailable. Reconnect the assistant.');
  const ask = (fields, timeout) => new Promise((resolve, reject) => {
    const body = JSON.stringify({ ...fields, token: control.token, sessionId: control.sessionId, generationId: control.generationId });
    const request = http.request({ socketPath: control.socketPath, method: 'POST', path: '/agent-session-command/plan', timeout,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, response => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { data += chunk; });
      response.on('error', reject);
      response.on('end', () => { try { resolve(JSON.parse(data)); } catch (error) { reject(error); } });
    });
    request.on('error', reject);
    request.on('timeout', () => request.destroy(Object.assign(new Error('No answer within ' + timeout / 1000 + ' s.'), { noAnswer: true })));
    request.end(body);
  });
  // A change with no answer in time, judged from the plan as it is now (23 Dec 2026: a deep run's plan write took 26 s
  // in Vibe64, this command gave up at 15.2 s saying only "timed out", the write landed all the same, and the AI wrote
  // again from revisions that were no longer the plan's). One read --all, under its own wait: the plan holds what the
  // change sent (landed), is still at the revisions it expected (not yet: a change still running can land after this
  // read), or is at others (another change came first, and Vibe64 changes a plan only at the revisions a change
  // expected, so it can no longer land). outcome, start and queue change nothing those revisions show.
  async function afterNoAnswer() {
    const waited = 'plan ' + operation + ' had no answer within ${answerMs / 1000} s';
    const goesOn = waited + ', and Vibe64 goes on with it, so it can still land';
    const later = 'wait a minute, then read the plan (vibe64-helper plan read --all)';
    if (['outcome', 'start', 'queue'].includes(operation)) throw new Error(goesOn + ". The plan's revisions don't show it, so this command can't tell whether it landed. "
      + "Don't run it again now: " + later + ': its status, workflow and queue, and run it again only if that read shows it did not happen.');
    const now = await ask({ operation: 'read', all: true }, ${answerMs}).catch(error => ({ ok: false, error: error.message }));
    if (now?.ok !== true) throw new Error(goesOn + ', and reading the plan to tell whether it has failed too: ' + (now?.error || 'no answer') + " Don't run it again now: "
      + later + ', and run it again only if the plan does not hold your change, with the revisions that read gives.');
    const revisions = { revision: now.revision || '', progressRevision: now.progressRevision || '' };
    const at = '(revision ' + (revisions.revision || 'none') + ', progressRevision ' + (revisions.progressRevision || 'none') + ')';
    // The plan's Markdown as Vibe64 keeps it: its Status lines are Vibe64's own (planBody in assistantWorkPlanFiles.js).
    const planBody = (value) => String(value).replace(/^Status: .*\\r?\\n?/gmu, '').trim();
    const texts = ['new', 'write', 'progress-write'].includes(operation);
    const holdsSent = operation === 'progress-write' ? now.progressText === input.progressText
      : texts && typeof now.text === 'string' && planBody(now.text) === planBody(input.text);
    if (holdsSent) return { ok: true, landed: true, ...revisions, ...(now.readThrough === undefined ? {} : { readThrough: now.readThrough }),
      message: waited + ', but it landed: the plan holds what you sent. Don\\'t run it again: your next change takes these revisions'
        + (now.readThrough === undefined ? '.' : ' and readThrough.') };
    if (revisions.revision === (input.expectedRevision || '') && revisions.progressRevision === (input.expectedProgressRevision || '')) {
      throw new Error(goesOn + ': it has not landed yet, and the plan is still at the revisions it expected ' + at + ". Don't run it again now: " + later
        + '. If it holds your change, it landed; if it is still at these revisions, run it again with them.');
    }
    throw new Error(waited + ', and the plan is no longer at the revisions it expected: now ' + at + (texts
      ? ", and it doesn't hold what you sent: another change came first, so yours was refused, and it can't land later. Read the plan (vibe64-helper plan read --all) and make your change again from it, with its revisions."
      : ": it landed, or another change came first and refused it. Don't run it again: read the plan (vibe64-helper plan read --all) and see whether it holds your change."));
  }
  const result = await ask({ ...input, operation }, checking ? ${PLAN_CHECK_ANSWER_MS + 60_000} : ${answerMs}).catch(error => {
    if (!error.noAnswer) throw error;
    // A check's answer comes by its answer time: past that the item's check still goes on (planCheckRuns.js).
    if (checking) throw Object.assign(new Error('Item ' + extra[1] + '\\'s check goes on. Run vibe64-helper plan check --item ' + extra[1]
      + ' again: it waits for that check and gives its result, and starts no second one.'), { goesOn: true });
    if (['read', 'history'].includes(operation)) throw new Error('Plan command timed out. Read the current plan before retrying.');
    return afterNoAnswer();
  });
  if (result.ok !== true) throw new Error(result.error || 'The plan command failed.');
  // The documents come last, after the revisions, paging and counts, so an engine that shows only an answer's start
  // still has them; read --all puts them in files of their own, which the agent reads in lines, never as one line. A
  // write's answer gives no text at all: its revisions and readThrough are what the next write needs.
  const { text: planText, progressText, ...answer } = result;
  const bounded = shownAnswer(answer, operation === 'history');
  // --all sends all: true, and all: true in --input reads as --all does: a whole pair never prints as one line.
  if (operation === 'read' && input.all === true && typeof planText === 'string') {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'vibe64-plan-read-'));
    const file = (kind, revision, content) => {
      const name = path.join(directory, kind + '-' + String(revision || 'none').slice(0, 12) + '.md');
      writeFileSync(name, content || '');
      return name;
    };
    const { revision, progressRevision, readThrough, ...rest } = bounded;
    console.log(JSON.stringify({ planFile: file('plan', revision, planText), progressFile: file('progress', progressRevision, progressText),
      revision, progressRevision, ...(readThrough === undefined ? {} : { readThrough }), ...rest }));
  } else if (operation === 'read' && (planText !== undefined || progressText !== undefined)) {
    console.log(shownPage(bounded, planText || '', progressText || '').printed);
  } else {
    console.log(JSON.stringify(bounded));
  }
  // The item's check goes on past this command: the exit a host's check gives when its check outlives its call.
  if (checking && result.running === true) process.exitCode = ${PLAN_CHECK_GOES_ON_EXIT_CODE};
} catch (error) { console.error(error.message); process.exitCode = error.goesOn ? ${PLAN_CHECK_GOES_ON_EXIT_CODE} : 1; }
`;
}

// The printed answer's own bounds, as source: the plan command runs this text, and Vibe64 runs the same text to
// know where a printed first page ends (printedPageEnd), so both cut a page at the same character. It stays source
// rather than functions of this module, whose names the release's minified bundle changes.
const PRINTED_ANSWER_SOURCE = `
// The printed answer's own bounds (the API and the person's view keep everything): each list's first few, the rest
// counted as <name>More, and a page's text cut where the whole answer would print past PRINTED_LIMIT.
const shownList = (value, shown) => Array.isArray(value) && value.length > shown ? [value.slice(0, shown), value.length - shown] : [value, 0];
const shownLists = (object, limits) => Object.fromEntries(Object.entries(object).flatMap(([name, value]) => {
  const [list, more] = shownList(value, limits[name] ?? Infinity);
  return more ? [[name, list], [name + 'More', more]] : [[name, list]];
}));
function shownDeepRun(deepRun) {
  if (!deepRun || typeof deepRun !== 'object' || !Array.isArray(deepRun.parts)) return deepRun;
  const needing = deepRun.parts.filter(part => part?.missing !== 0 && !part?.accepted);
  const [parts, partsMore] = shownList(needing, ${LIST_SHOWN});
  return { ...deepRun, partCount: deepRun.parts.length, partsNeedingReads: needing.length,
    parts: parts.map(part => {
      const [missingFiles, missingMore] = shownList(part?.missingFiles, ${MISSING_FILES_SHOWN});
      return missingMore ? { ...part, missingFiles, missingMore } : part;
    }), ...(partsMore ? { partsMore } : {}) };
}
// plan history prints its history whole: it is where an agent finds an archiveId.
function shownAnswer(answer, listing) {
  const shown = shownLists(answer, { history: listing ? Infinity : ${HISTORY_SHOWN}, itemChecks: ${LIST_SHOWN}, planFileProblems: ${LIST_SHOWN} });
  const step = shown.current?.step;
  if (step && typeof step === 'object') shown.current = { ...shown.current, step: shownLists(step, Object.fromEntries(Object.keys(step).map(name => [name, ${LIST_SHOWN}]))) };
  if (Array.isArray(shown.queue?.entries)) shown.queue = shownLists(shown.queue, { entries: ${LIST_SHOWN} });
  if (shown.deepRun) shown.deepRun = shownDeepRun(shown.deepRun);
  return shown;
}
// A page as printed: its text and progressText after everything else, cut (in characters, as offsets count them) so
// the whole answer prints within PRINTED_LIMIT; a cut page has more, starts its next page where it ends, and is not
// read through. kept: how many of the page's characters it printed.
function shownPage(answer, planText, progressText) {
  const plan = Array.from(planText);
  const progress = Array.from(progressText);
  const printed = (kept) => {
    const cut = kept < plan.length + progress.length;
    const { readThrough, ...rest } = answer;
    return JSON.stringify({ ...rest, ...(cut ? { nextOffset: (answer.offset || 0) + kept, hasMore: true } : readThrough === undefined ? {} : { readThrough }),
      text: plan.slice(0, kept).join(''), progressText: progress.slice(0, Math.max(0, kept - plan.length)).join('') });
  };
  // The whole page when it fits, else the most characters that do (the loop ends with low and high equal).
  let [low, high] = [0, plan.length + progress.length];
  if (printed(high).length > ${PRINTED_LIMIT}) {
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (printed(middle).length <= ${PRINTED_LIMIT}) low = middle; else high = middle - 1;
    }
  }
  return { kept: high, printed: printed(high) };
}
`;

// The printed answer's functions in Vibe64's own process, compiled once from the command's text, in a scope of their own.
const printedAnswer = new vm.Script(`(() => {\n${PRINTED_ANSWER_SOURCE}\nreturn { shownAnswer, shownPage };\n})()`, {
  filename: "plan-printed-answer.js"
}).runInThisContext();

/**
 * Where the plan command's printed page of this read answer ends, as an offset of the pair (Plan first): the answer's
 * own nextOffset, or sooner where the command cuts it to print within PRINTED_LIMIT. Vibe64 records it for a first
 * page, the only part of the pair a write without readThrough may have been built from (refuseUnreadLinesDropped).
 * @param {object} answer the read's answer as the plan route sends it
 */
function printedPageEnd(answer) {
  // As the command gets it: parsed from the route's JSON, its documents apart.
  const { text: planText, progressText, ...rest } = JSON.parse(JSON.stringify(answer));
  const page = printedAnswer.shownPage(printedAnswer.shownAnswer(rest, false), planText || "", progressText || "");
  return (rest.offset || 0) + page.kept;
}

export { planCommandSource, printedPageEnd };
