// A finished pass's record in a session's history: the commit Genesis makes when Vibe64 archives the pass's completed
// plan (`passes done <pass> --commit` for a pass with a ledger, `passes done --request <request> --commit` otherwise),
// whose message ends with Genesis's "Pass finished: …" line. Genesis marks the pass at the saved commit that carries
// its record, so Save and Update keep each record's boundary: the pass's work, and only it, comes before the record.
import { createVirtualCommit, gitOutput, repositoryContext } from "./sessionWorkGit.js";

// The line Genesis's record commit names the pass with: "Pass finished: <titles> at <commit>".
const PASS_FINISHED_LINE = "Pass finished: ";

/** Whether a commit message is a pass record's: its last paragraph is Genesis's "Pass finished: …" line. */
function passRecordMessage(message) {
  return String(message || "").trim().split(/\n[ \t]*\n/u).at(-1).trim().startsWith(PASS_FINISHED_LINE);
}

/**
 * The session's own commits in `range` (Git's `<from>..<to>`) that Save and Update keep as commits of their own,
 * oldest first along the first parents: pass records, and merge commits (a branch brought into the session,
 * sessionWorkUpdate.js's bring-in), each with its tree, whole message and the parents after its first
 * (`extraParents`: a merge's other branch; none for a record), read in one Git call.
 * @returns {Promise<{ commit: string, extraParents: string[], tree: string, message: string }[]>}
 */
async function keptSessionCommits(runCommand, context, range, options) {
  const listed = await gitOutput(runCommand, context, ["log", "--first-parent", "--reverse", "-z", "--format=%H%n%P%n%T%n%B", range], options);
  return listed.split("\0").filter(Boolean).map((entry) => {
    const [commit, parents, tree, ...message] = entry.split("\n");
    return {
      commit: commit.trim(),
      extraParents: parents.trim().split(/\s+/u).filter(Boolean).slice(1),
      tree,
      message: message.join("\n").trim()
    };
  }).filter((record) => record.extraParents.length > 0 || passRecordMessage(record.message));
}

/**
 * The session work child's `pass-finished` operation: Genesis records the pass a completed plan ran, in a commit of its
 * own in the session's source, as the session's own Git identity: its ledger's pass by id (`pass`), or the pass its
 * `request` ran, if it ran one. With `message`, the
 * commit message the session's AI recorded for that work, the record commit then says what the work was: that message,
 * with Genesis's "Pass finished: …" line as its last paragraph (only the message changes, through HEAD's own ref).
 * @param {{ commandOptions?: object, message?: string, pass?: string, project: object, request?: string,
 *   runCommand: Function, session: object }} input
 * @param {(options: { projectRoot: string, pass?: string, request?: string }) =>
 *   Promise<{ recorded: string[], commit: string | null }>} recordPassFinished Genesis's own
 */
async function recordSessionPassFinishedDirect({
  commandOptions = {}, message = "", pass = "", project, request = "", runCommand, session
}, recordPassFinished) {
  const context = repositoryContext(session, project);
  const finished = await recordPassFinished({ projectRoot: context.worktreePath, ...(pass ? { pass } : { request }) });
  if (!finished.commit || !message) return finished;
  const options = { commandOptions, project };
  const [tree, parent, record] = await Promise.all([
    gitOutput(runCommand, context, ["rev-parse", "--verify", `${finished.commit}^{tree}`], options),
    gitOutput(runCommand, context, ["rev-parse", "--verify", `${finished.commit}^`], options),
    gitOutput(runCommand, context, ["log", "-1", "--format=%B", finished.commit], options)
  ]);
  const described = await createVirtualCommit(runCommand, context, {
    baseCommit: parent, commandOptions, message: `${message}\n\n${record}`, project, tree
  });
  await gitOutput(runCommand, context, ["update-ref", "HEAD", described, finished.commit], options);
  return { ...finished, commit: described };
}

export { keptSessionCommits, recordSessionPassFinishedDirect };
