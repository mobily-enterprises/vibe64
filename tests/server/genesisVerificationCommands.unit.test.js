// A Stack's `## Verification` commands are the project's own code, written by whoever writes its genesis/stack.md (a
// session, a member). Genesis runs them through the `processRunner` its caller hands it, or else as its own process:
// in the editor that is the editor itself, outside the managed execution that hides the editor's private state. So
// Vibe64's one way into Genesis's verify takes the caller's runner (the project command gateway, checkCommandRunner)
// and refuses without one, rather than let Genesis run them as the editor (security pass, G8, 24 Dec 2026).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { initializeGenesisProject, verifyGenesisProject } from "../../packages/vibe64-genesis/src/server/index.js";

const execFileAsync = promisify(execFile);
const NO_PERSON_GIT_CONFIG_ENV = Object.freeze({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });

async function git(cwd, args) {
  return (await execFileAsync("git", args, { cwd, env: { ...process.env, ...NO_PERSON_GIT_CONFIG_ENV } })).stdout.trim();
}

const absent = (file) => access(file).then(() => false, (error) => error?.code === "ENOENT");

/** A committed Genesis project whose Stack's one Verification command writes `marker`, a file in the editor's own state. */
async function projectWritingMarker(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-genesis-verification-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const projectRoot = path.join(root, "project");
  const editorPrivate = path.join(root, "editor-private");
  await mkdir(projectRoot);
  await mkdir(editorPrivate);
  const marker = path.join(editorPrivate, "verification-ran");
  await git(projectRoot, ["init", "-q", "-b", "main"]);
  await git(projectRoot, ["config", "user.name", "Person"]);
  await git(projectRoot, ["config", "user.email", "person@example.invalid"]);
  await initializeGenesisProject({ projectRoot });
  const stackPath = path.join(projectRoot, "genesis/stack.md");
  const stack = await readFile(stackPath, "utf8");
  await writeFile(stackPath, `${stack.trimEnd()}\n\n## Verification\n\n- Verify \`marker\`: \`touch\` \`${marker}\`\n`);
  await git(projectRoot, ["add", "-A"]);
  await git(projectRoot, ["commit", "-q", "-m", "A Genesis project"]);
  return { projectRoot, marker };
}

test("a Stack's Verification command never runs as the editor: verify without the caller's runner is refused", async (t) => {
  const { projectRoot, marker } = await projectWritingMarker(t);
  await assert.rejects(verifyGenesisProject({ projectRoot, environment: { PATH: process.env.PATH } }), (error) => {
    assert.equal(error?.code, "vibe64_genesis_verification_runner_required");
    return true;
  });
  assert.equal(await absent(marker), true, "the Stack's command never wrote into the editor's own state");
});

test("a Stack's Verification commands run only through the caller's runner", async (t) => {
  const { projectRoot, marker } = await projectWritingMarker(t);
  const ran = [];
  const processRunner = async (command, args, options) => {
    ran.push({ command, args, cwd: options.cwd });
    return { status: 0, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  };
  const outcome = await verifyGenesisProject({ projectRoot, environment: { PATH: process.env.PATH }, processRunner });
  assert.equal(outcome.status, "passed", outcome.summary);
  assert.deepEqual(ran.map(({ command, args }) => [command, ...args]), [["touch", marker]]);
  assert.equal(await absent(marker), true, "the runner, not the editor, ran the command");
});
