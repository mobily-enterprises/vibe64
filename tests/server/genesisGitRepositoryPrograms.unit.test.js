// Genesis runs Git over the project, often a session's source, inside the editor's process through the starter Vibe64
// hands it (genesisProcessStarter.js). The session writes that source's `.git/config` and `.gitattributes`, and Genesis
// switches off only hooks, fsmonitor and signing itself: a clean filter or textconv driver the session names would run
// as the editor, with the editor's whole environment, on the next "pass since last run" or pass list. Each git command
// Genesis starts gets the editor's Git rules instead (security pass 066-1, 24 Dec 2026).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  addGenesisStack,
  initializeGenesisProject,
  listGenesisPasses,
  listGenesisProjectChanges
} from "../../packages/vibe64-genesis/src/server/index.js";

const execFileAsync = promisify(execFile);
const NO_PERSON_GIT_CONFIG_ENV = Object.freeze({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });

async function git(cwd, args) {
  return (await execFileAsync("git", args, { cwd, env: { ...process.env, ...NO_PERSON_GIT_CONFIG_ENV } })).stdout.trim();
}

/** A committed Genesis project, as a session's source, with one tracked file changed since `since`. */
async function sessionSource(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-genesis-git-programs-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const projectRoot = path.join(root, "source");
  await mkdir(projectRoot);
  await git(projectRoot, ["init", "-q", "-b", "main"]);
  await git(projectRoot, ["config", "user.name", "Person"]);
  await git(projectRoot, ["config", "user.email", "person@example.invalid"]);
  await initializeGenesisProject({ projectRoot });
  await addGenesisStack({ projectRoot, pieces: ["nodejs"] });
  await writeFile(path.join(projectRoot, "index.js"), "export const first = 1;\n");
  await git(projectRoot, ["add", "-A"]);
  await git(projectRoot, ["commit", "-q", "-m", "A Genesis project"]);
  const since = await git(projectRoot, ["rev-parse", "HEAD"]);
  await writeFile(path.join(projectRoot, "index.js"), "export const first = 2;\n");
  return { root, projectRoot, since };
}

const settled = (promise) => promise.then(() => ({ status: "fulfilled" }), (reason) => ({ status: "rejected", reason }));
const absent = (file) => access(file).then(() => false, (error) => error?.code === "ENOENT");

test("a textconv driver or clean filter the session names never runs as the editor when Genesis's Git reads the source", async (t) => {
  const { root, projectRoot, since } = await sessionSource(t);
  // Before the session names any program, Genesis's Git answers as before.
  const before = await listGenesisProjectChanges({ projectRoot, since });
  assert.deepEqual(before.files.map((file) => file.path), ["index.js"]);

  const textconvRan = path.join(root, "textconv-ran");
  const filterRan = path.join(root, "filter-ran");
  await writeFile(path.join(projectRoot, ".gitattributes"), "* diff=planted filter=planted\n");
  await git(projectRoot, ["config", "diff.planted.textconv", `sh -c 'env > ${textconvRan}; cat "$0"'`]);
  await git(projectRoot, ["config", "filter.planted.clean", `sh -c 'env > ${filterRan}; cat'`]);
  await writeFile(path.join(projectRoot, "index.js"), "export const first = 3;\n");

  const changes = await settled(listGenesisProjectChanges({ projectRoot, since }));
  const passes = await settled(listGenesisPasses({ projectRoot }));
  assert.equal(await absent(textconvRan), true, "the textconv driver never ran as the editor");
  assert.equal(await absent(filterRan), true, "the clean filter never ran as the editor");
  assert.equal(changes.status, "rejected", "the changes since the last run are refused, not read through the programs");
  assert.equal(passes.status, "rejected", "the pass list is refused, not read through the programs");
});

test("an fsmonitor the session names is switched off: Genesis's Git runs clean, and the program never runs", async (t) => {
  const { root, projectRoot, since } = await sessionSource(t);
  const fsmonitorRan = path.join(root, "fsmonitor-ran");
  const fsmonitor = path.join(root, "fsmonitor.sh");
  await writeFile(fsmonitor, `#!/bin/sh\nenv > ${fsmonitorRan}\nexit 1\n`, { mode: 0o755 });
  await git(projectRoot, ["config", "core.fsmonitor", fsmonitor]);

  const changes = await listGenesisProjectChanges({ projectRoot, since });
  assert.deepEqual(changes.files.map((file) => file.path), ["index.js"]);
  assert.ok((await listGenesisPasses({ projectRoot })).passes.length > 0);
  assert.equal(await absent(fsmonitorRan), true, "the fsmonitor never ran as the editor");
});

// Genesis reads a failed Git read as an answer (a `rev-parse` it refused reads as no commit), so the per-command refusal
// alone reached a person as "not a commit in HEAD's history". Each Genesis operation keeps the first refusal of its git
// commands and is refused with it, in its own words (security pass, G8, 24 Dec 2026); an operation that starts no git
// reads nothing (C2, 24 Dec 2026: Preview's status and Project settings run inspections on every poll).
test("an operation over a source whose config names a program is refused with that refusal, not Genesis's own reading of it", async (t) => {
  const { root, projectRoot, since } = await sessionSource(t);
  const filterRan = path.join(root, "filter-ran");
  await git(projectRoot, ["config", "filter.planted.clean", `sh -c 'env > ${filterRan}; cat'`]);

  await assert.rejects(listGenesisProjectChanges({ projectRoot, since }), (error) => {
    assert.equal(error?.code, "vibe64_command_git_repository_config_refused");
    assert.match(error.message, /filter\.planted\.clean/u);
    assert.doesNotMatch(error.message, /Git LFS/u, "only a Git LFS setting's refusal speaks of Git LFS");
    return true;
  });
  await assert.rejects(listGenesisPasses({ projectRoot }), { code: "vibe64_command_git_repository_config_refused" });
  assert.equal(await absent(filterRan), true, "the clean filter never ran as the editor");
});

// Genesis refuses a source whose own config runs Git LFS's filter (`git lfs install --local` writes it), as Save does
// (security pass, owner decision 2, 24 Dec 2026). No project on the workspaces uses Git LFS today; the refusal says what
// is refused and what a project that needs Git LFS does.
test("a source whose config runs Git LFS's filter is refused with what is refused and what to do if the project needs Git LFS", async (t) => {
  const { projectRoot, since } = await sessionSource(t);
  for (const [key, value] of [["filter.lfs.clean", "git-lfs clean -- %f"], ["filter.lfs.smudge", "git-lfs smudge -- %f"],
    ["filter.lfs.process", "git-lfs filter-process"], ["filter.lfs.required", "true"]]) {
    await git(projectRoot, ["config", key, value]);
  }

  for (const operation of [() => listGenesisProjectChanges({ projectRoot, since }), () => listGenesisPasses({ projectRoot })]) {
    await assert.rejects(operation(), (error) => {
      assert.equal(error?.code, "vibe64_command_git_repository_config_refused");
      assert.match(error.message, /sets filter\.lfs\.clean \(.*\.git\/config\), a filter program Git runs/u);
      assert.match(error.message, /Vibe64's own Git never runs Git LFS/u);
      assert.match(error.message, /Save, Update and Genesis refuse/u);
      assert.match(error.message, /If the project doesn't use Git LFS, `git lfs uninstall --local` removes it/u);
      assert.match(error.message, /If it needs Git LFS, move its files out of LFS first \(`git lfs migrate export --everything/u);
      return true;
    });
  }
});
