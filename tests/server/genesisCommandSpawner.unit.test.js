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
  assert.ok(answers.passes.passes[0].runs.some(({ files }) => files > 0), "the deep run is sized from Git's file list");
  assert.deepEqual(answers.environment.components, ["nodejs"]);
  assert.equal(answers.format.status, "current");
  assert.ok(answers.pieces.some(({ id }) => id === "nodejs"));
});
