import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  inspectRepositoryHistory,
  repositoryVersionFileDiff,
  repositoryVersionFiles
} from "../../packages/vibe64-terminals/src/server/repositoryHistory.js";

// Git says "fatal: bad object <sha>" for a version its clone no longer holds; the person is told what to do instead.
const GIT_STDERR = "fatal: Needed a single revision /var/lib/secret/clone";
const SHA = "a".repeat(40);
const project = {
  repository: { defaultBranch: "main", mode: "local_source" },
  repositoryMode: "local_source",
  sourceRoot: path.join(os.tmpdir(), "vibe64-history-refusals-not-read")
};
const failingGit = async () => ({ ok: false, stderr: GIT_STDERR });

function refusedWith(code) {
  return (error) => {
    assert.equal(error.code, code);
    assert.doesNotMatch(error.message, /fatal|secret|revision/u, "Git's own words stay out of what the person reads");
    assert.ok(error.status >= 400 && error.status < 500);
    return true;
  };
}

test("a history branch that cannot be pinned is refused in plain words, not with Git's stderr", async () => {
  await assert.rejects(
    inspectRepositoryHistory({ project, runCommand: failingGit }),
    refusedWith("vibe64_repository_history_snapshot_unresolved")
  );
});

test("a version file list whose snapshot is missing from the clone is refused in plain words", async () => {
  await assert.rejects(
    repositoryVersionFiles({ commit: SHA, historySnapshotCommit: SHA, project, runCommand: failingGit }),
    refusedWith("vibe64_repository_history_snapshot_invalid")
  );
});

test("a version diff whose snapshot is missing from the clone is refused in plain words", async () => {
  await assert.rejects(
    repositoryVersionFileDiff({ commit: SHA, historySnapshotCommit: SHA, path: "a.txt", project, runCommand: failingGit }),
    refusedWith("vibe64_repository_history_snapshot_invalid")
  );
});

test("a version that no longer resolves in the clone is refused as not part of the history", async () => {
  const snapshot = "b".repeat(40);
  const runCommand = async (request) => {
    if (request.args.at(-1) === `${snapshot}^{commit}`) return { ok: true, stdout: `${snapshot}\n` };
    return { ok: false, stderr: GIT_STDERR };
  };
  await assert.rejects(
    repositoryVersionFiles({ commit: SHA, historySnapshotCommit: snapshot, project, runCommand }),
    refusedWith("vibe64_repository_history_commit_invalid")
  );
});
