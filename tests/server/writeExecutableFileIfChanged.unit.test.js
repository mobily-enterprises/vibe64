// The session's commands (its wrappers, helper clients and native git) are written by writeExecutableFileIfChanged:
// new content replaces the file whole through the atomic writer, never in place, so a running program or a shell
// reading a script keeps the copy it has. Creating, leaving an unchanged file alone and repairing a mode alone are
// covered by codexGitCommandWrapper.unit.test.js, and a script replaced by the native program by
// codexGitCommandNativeClient.unit.test.js.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, constants, lstat, mkdtemp, open, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { writeExecutableFileIfChanged } from "../../packages/vibe64-terminals/src/server/writeExecutableFileIfChanged.js";

async function temporaryRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-executable-file-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

/** A small program of this machine's: sleep, which a test can start and leave running (under its own name: a
 * multi-call build such as uutils' picks its command by that name). */
async function sleepProgram() {
  for (const candidate of ["/bin/sleep", "/usr/bin/sleep"]) {
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return readFile(candidate);
  }
  assert.fail("these tests run a copy of sleep: put one at /bin/sleep or /usr/bin/sleep");
}

test("a running program is replaced, never rewritten, and its running copy keeps the old one", async (t) => {
  const root = await temporaryRoot(t);
  const programPath = path.join(root, "bin", "sleep");
  const program = await sleepProgram();
  assert.deepEqual(await writeExecutableFileIfChanged(programPath, program), { changed: true, reason: "created" });
  const running = spawn(programPath, ["30"], { stdio: "ignore" });
  const ended = once(running, "exit");
  t.after(async () => {
    running.kill("SIGKILL");
    await ended;
  });
  await once(running, "spawn");
  const next = Buffer.concat([program, Buffer.from("next")]);
  assert.deepEqual(await writeExecutableFileIfChanged(programPath, next), { changed: true, reason: "content" });
  assert.deepEqual(await readFile(programPath), next);
  assert.equal((await stat(programPath)).mode & 0o777, 0o755);
  assert.equal(running.exitCode, null, "the running copy still runs");
  assert.deepEqual(await readdir(path.dirname(programPath)), ["sleep"], "no temporary file is left");
});

test("a changed script replaces the file whole: a reader holding the old one keeps reading it", async (t) => {
  const root = await temporaryRoot(t);
  const scriptPath = path.join(root, "script");
  const before = "#!/bin/sh\necho before\n";
  const after = "#!/bin/sh\necho after\n";
  await writeExecutableFileIfChanged(scriptPath, before);
  const reader = await open(scriptPath, "r");
  try {
    assert.deepEqual(await writeExecutableFileIfChanged(scriptPath, after), { changed: true, reason: "content" });
    assert.equal(await reader.readFile("utf8"), before, "the open copy is the old script");
  } finally {
    await reader.close();
  }
  assert.equal(await readFile(scriptPath, "utf8"), after);
  assert.equal((await stat(scriptPath)).mode & 0o777, 0o755);
});

test("a link in the command's place is replaced by the command, never written through", async (t) => {
  const root = await temporaryRoot(t);
  const elsewhere = path.join(root, "elsewhere");
  await writeFile(elsewhere, "#!/bin/sh\necho elsewhere\n", { mode: 0o644 });
  const commandPath = path.join(root, "command");
  await symlink(elsewhere, commandPath);
  const source = "#!/bin/sh\necho command\n";
  assert.deepEqual(await writeExecutableFileIfChanged(commandPath, source), { changed: true, reason: "content" });
  assert.equal(await readFile(elsewhere, "utf8"), "#!/bin/sh\necho elsewhere\n");
  assert.equal((await lstat(commandPath)).isFile(), true);
  assert.equal(await readFile(commandPath, "utf8"), source);
});
