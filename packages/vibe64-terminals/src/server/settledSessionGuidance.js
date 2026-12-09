// The Genesis guidance a Claude or Codex conversation's instructions carry, rendered again only when the session's
// source changed. Every idle admission compares this guidance with the installed one before the message goes, and a
// render reads the whole project (every Program module, whether each source it cites exists, the installed skills and
// Stack pieces: some 2,600 file reads in this repository). On a busy server each of those reads waits its turn on the
// event loop: a render of a fifth of a second alone took over three seconds where other work held it 5 ms a turn,
// before every message. An answer is kept with the source it was read from, the project's HEAD and each changed or
// untracked file with its modification time and size (planSourceChanges' repository state, one `git status`), read
// before and after the render: the same folder, guidance input and source take the kept answer. A render reads no
// ignored file of the project, and the Genesis it runs is this server's own, fixed while it runs. An answer Genesis
// failed to give is never kept. A finished turn renders again what the next idle admission will ask for, while the
// person reads its answer.
import { vibe64ConversationInstructions } from "@local/vibe64-genesis/server";
import { repositoryState } from "./planSourceChanges.js";

// The latest answer for each project folder and guidance input; past this many the oldest goes.
const KEPT_ANSWERS = 64;
// readable-check: allow no-process-state - per-process: rendered Genesis guidance, kept while the session source it was read from is the same
const kept = new Map();
// readable-check: allow no-process-state - per-process: the guidance renders in flight, which reads for the same folder and input wait for
const rendering = new Map();

/**
 * The session source a render reads, or "" when it cannot all be read (no Git answer, too many changed files to
 * record, a changed file that cannot be examined): such a render is not kept, and nothing refuses the message.
 */
async function sourceState(workdir) {
  const state = await repositoryState({ name: "", root: workdir }).catch(() => null);
  return state && !state.unreadable && !state.cut ? JSON.stringify(state) : "";
}

async function render(key, request, options) {
  const { onGenesisUnavailable = () => undefined, onHostGuidanceCut = () => undefined } = options;
  const source = await sourceState(request.workdir);
  const answer = kept.get(key);
  if (source && answer?.source === source) {
    answer.cuts.forEach((warning) => onHostGuidanceCut(warning));
    return answer.guidance;
  }
  let failed = false;
  const cuts = [];
  const guidance = await vibe64ConversationInstructions(request, {
    ...options,
    onGenesisUnavailable(error) {
      failed = true;
      onGenesisUnavailable(error);
    },
    onHostGuidanceCut(warning) {
      cuts.push(warning);
      onHostGuidanceCut(warning);
    }
  });
  // Kept only when nothing changed while Genesis read the project.
  if (!failed && source && await sourceState(request.workdir) === source) {
    kept.delete(key);
    kept.set(key, { request: { workdir: request.workdir, promptContext: request.promptContext }, source, guidance, cuts });
    while (kept.size > KEPT_ANSWERS) kept.delete(kept.keys().next().value);
  }
  return guidance;
}

/**
 * vibe64ConversationInstructions's answer for this project folder and guidance input, rendered only when the session's
 * source changed since the kept one was. A read while another for the same folder and input renders waits for it.
 * @param {{ workdir: string, promptContext: object }} request
 * @param {Parameters<typeof vibe64ConversationInstructions>[1]} [options]
 * @returns {Promise<string>}
 */
async function settledSessionGuidance(request, options = {}) {
  const key = `${request.workdir}\0${JSON.stringify(request.promptContext)}`;
  const running = rendering.get(key);
  if (running) await running.catch(() => undefined);
  const read = render(key, request, options);
  rendering.set(key, read);
  try {
    return await read;
  } finally {
    if (rendering.get(key) === read) rendering.delete(key);
  }
}

/**
 * Renders again, after a turn, each guidance kept for this source folder whose source changed, so the next idle
 * admission takes it: only what an admission already asked for, with the input it gave. A host-guidance cut is kept
 * for that admission to report, and a failed render keeps nothing, so the admission renders it again and says why.
 * @param {string} workdir
 */
async function refreshSessionGuidance(workdir) {
  const requests = [...kept.values()].filter(({ request }) => request.workdir === workdir).map(({ request }) => request);
  await Promise.all(requests.map((request) => settledSessionGuidance(request)));
}

export { refreshSessionGuidance, settledSessionGuidance };
