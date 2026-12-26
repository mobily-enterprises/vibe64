// A release ships Genesis's server as a runtime entry of its own (runtime-package.mjs's GENESIS_BOUNDARY), bundled
// apart from the editor's server bundle, so each bundle holds its own copy of commandSpawner.js. The editor starts its
// spawner at boot in the server bundle's copy; Genesis's process starter (genesisProcessStarter.js) runs in the Genesis
// bundle's copy. 26 Dec 2026 (F19): that copy had never started a spawner, so every Git command of every Genesis
// operation the editor ran (a Passes poll, a pass run's page, its driver) was forked from the editor's own main thread
// (spawn self 14.2% of a live editor's profile, 9 passes at once). Every copy of the module in one process sends its
// commands to that process's one spawner.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  assertCommandSpawnerRuns,
  execFileCommand,
  startCommandSpawner
} from "../../packages/vibe64-execution/src/server/engines/commandSpawner.js";
import { RUNTIME_ENTRIES } from "../../tooling/release/runtime-package.mjs";
import { buildNodeBundle, SERVER_BUNDLE_EXTERNALS } from "../../tooling/release/server-build.mjs";
import { recordChildProcessStarts } from "./childProcessStarts.js";

const sourceRoot = fileURLToPath(new URL("../../", import.meta.url));
const GENESIS_SERVER_ENTRY = "node_modules/@local/vibe64-genesis/src/server/index.js";

test("in an editor that has started its spawner, the release's own Genesis bundle starts none of its Git commands in the editor", { skip: process.platform === "win32" }, async (t) => {
  assert.ok(RUNTIME_ENTRIES.includes(GENESIS_SERVER_ENTRY), "Genesis's server ships as a runtime entry of its own");
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-genesis-bundle-spawner-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  // The bundle's bare imports (genesis-compiler, the Genesis boundary) resolve as the release's do, from node_modules.
  await symlink(path.join(sourceRoot, "node_modules"), path.join(root, "node_modules"));
  const outfile = path.join(root, "release/genesis-server.mjs");
  await buildNodeBundle({
    appRoot: sourceRoot,
    entryPoint: path.join(sourceRoot, GENESIS_SERVER_ENTRY),
    outfile,
    external: [...SERVER_BUNDLE_EXTERNALS, "@local/vibe64-genesis/server"]
  });

  // The editor's boot, in its own copy of the module (the server bundle's).
  startCommandSpawner();
  await assertCommandSpawnerRuns();
  const genesis = await import(pathToFileURL(outfile).href);

  const projectRoot = path.join(root, "project");
  await mkdir(projectRoot);
  const git = (args) => execFileCommand("git", args, { cwd: projectRoot, env: process.env });
  await git(["init", "--quiet", "--initial-branch=main"]);
  await genesis.initializeGenesisProject({ projectRoot });
  await git(["add", "-A"]);
  await git(["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--quiet", "-m", "A Genesis project"]);

  const recorded = recordChildProcessStarts();
  let project;
  let passes;
  try {
    project = await genesis.inspectGenesisProject({ projectRoot });
    passes = await genesis.listGenesisPasses({ projectRoot });
  } finally {
    recorded.stop();
  }
  assert.deepEqual(recorded.starts, []);
  // Each answer is Genesis's own, read through the Git commands the spawner started.
  assert.ok(project && typeof project === "object");
  assert.ok(passes.passes.length > 0);
});
