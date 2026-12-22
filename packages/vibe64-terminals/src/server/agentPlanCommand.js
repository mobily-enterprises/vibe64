import { agentControlIdentitySource } from "@local/vibe64-execution/server";
import { AGENT_COMMAND_LIMIT_MINUTES, PLAN_CHECK_ANSWER_MINUTES, PLAN_CHECK_ANSWER_MS, PLAN_CHECK_GOES_ON_EXIT_CODE } from "./planCheckRuns.js";
import { MANUAL_PROOF_FORM } from "../shared/assistantWorkPlan.js";

/**
 * This client uses the existing session control socket and identity: the control environment variable's, else the
 * session control file's. Plan writes stay in the server owner, where the admitted model role is available.
 * @param {string} controlEnvironmentName
 * @param {string} controlFilePath
 */
function planCommandSource(controlEnvironmentName, controlFilePath) {
  return `#!/usr/bin/env -S node --
import { readFileSync } from "node:fs";
import http from "node:http";

${agentControlIdentitySource(controlFilePath)}
const [operation, ...extra] = process.argv.slice(2);
if (!operation || ["--help", "-h"].includes(operation)) {
  console.log('Usage: vibe64-helper plan <read|history|new|write|progress-write|complete|archive|reopen|outcome|handoff|act|start|queue>\\n'
    + '       vibe64-helper plan check --item <N>\\n'
    + 'check --item N: Vibe64 runs the test files item N names on its Tests line, with the runner the Stack declares for them, and records the run: an item\\'s check runs its tests twice (before and after the change), on the session\\'s tree, where they must pass, then on the commit the plan\\'s changes start from, where they must fail. A session\\'s checks run one at a time, so starting several at once saves nothing: check one item, then the next. plan check answers within ${PLAN_CHECK_ANSWER_MINUTES} minutes, under an agent command\\'s ${AGENT_COMMAND_LIMIT_MINUTES}-minute limit: when the item\\'s check is still going, it prints the ids of the checks it runs and exits ${PLAN_CHECK_GOES_ON_EXIT_CODE}: the item\\'s check goes on, and running vibe64-helper plan check --item N again waits for it and gives its result, never starting a second one. Only the check\\'s record makes the item Built, tests pass, and lets a turn full-tick it (- [x]). The one Checked line you write is for an item no automated check can cover (Tests: refactor, a real phone, a suite only CI runs): ${MANUAL_PROOF_FORM}, saying why no check covers it and how you proved it; it lets you full-tick that item, and the plan view shows it. Tests: refactor needs no run; a runner Vibe64 doesn\\'t know leaves the item Built with the reason and the fix; a check that passed on the same tree returns its record without running again.\\n'
    + 'Mutations take JSON input on stdin. new/write require text (Markdown title and checklists: - [ ] not done yet, - [~] built, - [x] proven). A full tick (- [x]) needs proof: a passed check --item N, or a Checked line by hand; Vibe64 refuses it without either, naming the item and the fix, and changes nothing. progress-write requires progressText: the whole new Progress, under the name read returns it. A field an operation does not read, or a missing one it needs, is refused, never ignored, and changes nothing: the refusal names the fields the operation takes. The operation is the argument, never a field.\\n'
    + 'write and progress-write replace the whole Plan or Progress, so they also require readThrough: the last page of a read (hasMore false) returns it, and so does the answer of each write.\\n'
    + 'For read pagination or archive selection, use read --input with JSON on stdin. Bare read/history never wait for stdin.\\n'
    + 'Mutations require expectedRevision and expectedProgressRevision from the current paired read, unless no current plan exists.\\n'
    + 'Read returns BOTH text (Plan) and progressText (Progress). Read every page using offset/limit/expectedRevision/expectedProgressRevision; follow nextOffset while hasMore before working or reviewing.\\n'
    + 'Read/reopen may select an archiveId from history. Read also returns queue, the plans queued after the current one in order, without their text; read with only a queueId from it returns that queued plan, its text included.\\n'
    + 'If a current plan exists that is not building, checking or waiting, ask whether to update it or archive and replace it unless the user already chose; a plan asked for while it is building, checking or waiting goes in the queue with queue instead, never replacing it. Explain that the archive remains accessible; pass archiveCurrent:true only after replacement is authorized.\\n'
    + 'Auto read also returns workflow identity. outcome takes {messageId,turnId,stage,decision,explanation,progress} and paired revisions when this plan is involved; a wait also takes waitsFor, one line naming what it waits for. Decisions: continue, handoff, wait, complete. wait is only for something outside the person (another session\\'s commit, a deploy finishing, a test machine, a release, or a pause the person asked for); anything you need from the person (an answer, an OK, a choice) must be a numbered question in your final reply. Only Senior can report complete.\\n'
    + 'Only Senior can create, reopen or archive; only the plan\\'s Review and Deslop completes a plan, once every checklist item is - [x]. Junior can update Progress with progress-write and existing checklist ticks with write; all other Plan content stays unchanged. A turn that finished a plan reports handoff with its revisions once every item is proven (- [x]); Vibe64 refuses the report before, naming the items to build or prove, and only then runs the plan\\'s Review and Deslop.\\n'
    + 'Each turn acts as its role (in Auto, the one Router gave it), also a turn that only answers a question, so Senior\\'s and Junior\\'s ticks and Progress go through. Every turn saves ticks, State lines and Progress; a pass the person started on its own outside the plan, a Custom or repair chat and a turn with no running request cannot make, reopen or archive a plan or change its scope: the refusal says which turn it is and how the person gets the change; do not retry it.\\n'
    + 'In Auto, a turn asked to make, change, reopen or archive a plan that its role may not (Junior), or that Router took for conversation, writes nothing and runs handoff (no input): Senior makes the plan from the request and the conversation in its own turn right after yours. A plan change refused to such a turn is handed over the same way, without its text.\\n'
    + 'A deep run\\'s plan starts with a line Deep run: <its request, word for word>, and each part is a checklist item with an indented Files: line of backticked paths covering the run\\'s inventory exactly. A part\\'s tick is refused until Vibe64 proves from the recorded tool calls that every one of its files was read in full (Read to the last line, or cat, nl -ba or sed -n ranges that join up); read returns each part\\'s counts as deepRun. A part too big to read is split, never searched; only the person accepts a part as it is.\\n'
    + 'act (no input): a turn that may only answer (one Router took for conversation) or only plan, asked to act (the person accepts your own offer or recommendation to act, or authorises or asks for an action), does nothing itself and runs act; it never refuses the action or tells the person to do it themselves. Vibe64 continues the same request in a turn that may act, right after yours, without the person asking again. A turn that may act does it itself.\\n'
    + 'start (no input): the person asked in chat to build the plan (not with Implement plan): run it before any work on the plan, and the plan is Building, as Implement plan makes it. A plan already running, or waiting for the person, stays as it is (the person\\'s message carries a waiting plan on); a paused plan is refused, since only the person\\'s Resume turns it back on, so tell them so; a turn that may only answer or only plan runs act instead.\\n'
    + 'queue takes {text} and optionally session, text a whole plan as new takes it: the person asks for a plan while another is building, checking or waiting, so it goes in this session\\'s queue instead of replacing that plan, and starts by itself once the plan ahead of it is completed and saved; with no plan current or building it starts now, its first turn once yours ends. With session (another session\\'s ID or name, in this project; never your own), the plan goes in that session\\'s queue instead, and starts there by itself as one queued there would: only the person who may start work in that session\\'s main chat queues one there, its AI gets no message, and both chats get Vibe64\\'s line. Only Senior or a planning turn queues a plan, for the person\\'s own request (never another session\\'s message or Colleague\\'s); in Auto, a turn that may not runs handoff instead. The answer\\'s line is what Vibe64 wrote in the chat about it: say only that about the queue.');
  process.exit(0);
}
try {
  const checking = operation === 'check';
  if (checking ? extra.length !== 2 || extra[0] !== '--item' || !/^[1-9][0-9]*$/.test(extra[1] || '')
    : extra.some(arg => arg !== '--input') || !['read', 'history', 'new', 'write', 'progress-write', 'complete', 'archive', 'reopen', 'outcome', 'handoff', 'act', 'start', 'queue'].includes(operation)) throw new Error('Use vibe64-helper plan --help.');
  let text = checking ? JSON.stringify({ item: Number(extra[1]) }) : '';
  if (!checking && (!['read', 'history', 'handoff', 'act', 'start'].includes(operation) || extra.includes('--input')) && !process.stdin.isTTY) for await (const chunk of process.stdin) {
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
  const body = JSON.stringify({ ...input, operation, token: control.token, sessionId: control.sessionId, generationId: control.generationId });
  const result = await new Promise((resolve, reject) => {
    const request = http.request({ socketPath: control.socketPath, method: 'POST', path: '/agent-session-command/plan', timeout: checking ? ${PLAN_CHECK_ANSWER_MS + 60_000} : 15000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, response => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { data += chunk; });
      response.on('error', reject);
      response.on('end', () => { try { resolve(JSON.parse(data)); } catch (error) { reject(error); } });
    });
    request.on('error', reject);
    // A check's answer comes by its answer time: past that the item's check still goes on (planCheckRuns.js).
    request.on('timeout', () => request.destroy(checking ? Object.assign(new Error('Item ' + extra[1] + '\\'s check goes on. Run vibe64-helper plan check --item ' + extra[1]
      + ' again: it waits for that check and gives its result, and starts no second one.'), { goesOn: true })
      : new Error('Plan command timed out. Read the current plan before retrying.')));
    request.end(body);
  });
  if (result.ok !== true) throw new Error(result.error || 'The plan command failed.');
  console.log(JSON.stringify(result));
  // The item's check goes on past this command: the exit a host's check gives when its check outlives its call.
  if (checking && result.running === true) process.exitCode = ${PLAN_CHECK_GOES_ON_EXIT_CODE};
} catch (error) { console.error(error.message); process.exitCode = error.goesOn ? ${PLAN_CHECK_GOES_ON_EXIT_CODE} : 1; }
`;
}

export { planCommandSource };
