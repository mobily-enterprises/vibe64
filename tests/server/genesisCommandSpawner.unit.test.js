// The editor sends every command to its spawner from its boot (editorServerCommandSpawner.unit.test.js), Genesis's
// too: a session page's Genesis inspections start Git several times each, and a command started by forking the editor
// holds its main thread for a copy of its whole heap (commandSpawner.js). This process has started its spawner, as the
// editor has, so none of those commands may start in it.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  assertCommandSpawnerRuns,
  execFileCommand,
  startCommandSpawner
} from "../../packages/vibe64-execution/src/server/engines/commandSpawner.js";
import {
  addGenesisStack,
  initializeGenesisProject,
  inspectGenesisCollaboration,
  inspectGenesisEnvironment,
  inspectGenesisProject,
  inspectGenesisProjectFormat,
  inspectGenesisSubsystems,
  listGenesisPasses,
  listGenesisStackPieces
} from "../../packages/vibe64-genesis/src/server/index.js";
import { recordPassDone } from "genesis-compiler";
import { recordChildProcessStarts } from "./childProcessStarts.js";

test("in an editor that has started its spawner, a session page's Genesis inspections start none of their commands in the editor", { skip: process.platform === "win32" }, async (t) => {
  startCommandSpawner();
  await assertCommandSpawnerRuns();
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), "v64-genesis-spawner-"));
  t.after(() => rm(projectRoot, { force: true, recursive: true }));
  const git = (args) => execFileCommand("git", args, { cwd: projectRoot, env: process.env });
  await git(["init", "--quiet", "--initial-branch=main"]);
  await initializeGenesisProject({ projectRoot });
  await addGenesisStack({ projectRoot, pieces: ["nodejs"] });
  await git(["add", "-A"]);
  await git(["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--quiet", "-m", "A Genesis project"]);
  // A recorded Quality pass, committed alone, so its since-last run is read from Git's history.
  await git(["config", "user.name", "Test"]);
  await git(["config", "user.email", "test@example.test"]);
  // Genesis's own record of a finished Quality pass, in a commit of its own, as a pass run's finish writes it. From
  // Genesis 1.12.0 the entry names the commit the pass finished at (HEAD when it is recorded), and the record's own
  // commit follows it.
  const { commit, committed } = await recordPassDone({ projectRoot, passes: ["quality-pass"], commitRecord: true });
  assert.notEqual(committed, commit, "the record is a commit of its own after the finished one");

  const recorded = recordChildProcessStarts();
  const answers = {};
  try {
    answers.project = await inspectGenesisProject({ projectRoot });
    answers.passes = await listGenesisPasses({ projectRoot });
    answers.collaboration = await inspectGenesisCollaboration({ projectRoot });
    answers.environment = await inspectGenesisEnvironment({ projectRoot, environment: {} });
    answers.subsystems = await inspectGenesisSubsystems({ projectRoot });
    answers.format = await inspectGenesisProjectFormat({ projectRoot });
    answers.pieces = await listGenesisStackPieces({ projectRoot });
  } finally {
    recorded.stop();
  }
  assert.deepEqual(recorded.starts, []);
  // Each answer is Genesis's own, read through the Git commands the spawner started.
  assert.ok(answers.passes.passes.length > 0);
  // From Genesis 1.11.0 a whole run is unsized; the since-last run's commit and count come from Git's history.
  const since = answers.passes.passes.find(({ id }) => id === "quality-pass").runs.find(({ id }) => id === "since-last");
  // The since-last run starts at the finished commit, and the record's commit is the one commit since it.
  assert.ok(since && commit.startsWith(since.commit) && since.commitsSince === 1, "the since-last run is read from Git's history");
  assert.deepEqual(answers.environment.components, ["nodejs"]);
  assert.equal(answers.format.status, "current");
  assert.ok(answers.pieces.some(({ id }) => id === "nodejs"));
});
