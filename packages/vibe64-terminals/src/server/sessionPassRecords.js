// A finished pass's record in a session's history: the commit Genesis makes as a pass run finishes (`pass finish`, since
// passes came out of plans, 26 Dec 2026), whose message ends with Genesis's "Pass finished: …" line. Genesis marks the
// pass at the saved commit that carries its record, so Save and Update keep each record's boundary: the pass's work,
// and only it, comes before the record.
import { gitOutput } from "./sessionWorkGit.js";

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

export { keptSessionCommits };
