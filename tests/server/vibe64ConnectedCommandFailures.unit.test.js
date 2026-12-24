import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  commandFailure,
  commandFailureReason,
  lastLinesSaid
} from "../../packages/vibe64-project/src/server/connectedAdapters/commandOutput.js";

// 23 Dec 2026: a connected adapter's toolchain command stopped by its time limit was reported with only what it had
// printed by then (`result.stderr || result.error`), which read as the toolchain's own reason. Every adapter read the
// result that way. commandOutput.js now owns reading a failed command's result, and names a timeout or a signal.
const ADAPTERS = fileURLToPath(new URL("../../packages/vibe64-project/src/server/connectedAdapters/", import.meta.url));
const OWNER = "commandOutput.js";
// A command result's runner error read, or its stderr quoted with something else as the fallback.
const RESULT_READS = [/\.error\b/u, /\.stderr\s*\|\|\s*[^\s"'`]/u];

// The same reading stayed at three more capture sites with a time limit (23 Dec 2026 review): the Vibe64 repository's
// branch Git, the recovery checkpoint's job and Git, and the source search. Each now names how its command ended,
// through commandFailureMessage, or commandFailureStatus where the package comes before that owner; their own tests
// prove it (repositoryBranchReads, gitTurnCheckpoint, sourceEditorFileListing), and this refuses their stderr read
// first again.
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CAPTURE_SITES = Object.freeze([
  "packages/vibe64-execution/src/server/gitTurnCheckpoint.js",
  "packages/vibe64-project/src/server/repositoryBranches.js",
  "packages/vibe64-source-editor/src/server/sourceFiles.js"
]);
const STDERR_FIRST = RESULT_READS[1];

// A capture stopped by its time limit, as Vibe64's runner returns it: the command had printed a line first.
const TIMED_OUT = Object.freeze({
  ok: false,
  exitCode: 1,
  signal: "SIGTERM",
  timedOut: true,
  stdout: "",
  stderr: "Resolving dependencies\n",
  error: "Command timed out after 900000 milliseconds: tool install"
});

test("only commandOutput.js reads a connected adapter command's failure", async () => {
  const files = (await readdir(ADAPTERS)).filter(name => name.endsWith(".js") && name !== OWNER);
  assert.ok(files.length >= 10, `read ${files.length} adapter files`);
  const problems = [];
  for (const file of files) {
    const lines = (await readFile(path.join(ADAPTERS, file), "utf8")).split("\n");
    lines.forEach((line, index) => {
      if (RESULT_READS.some(pattern => pattern.test(line))) problems.push(`${file}:${index + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(problems, [], "read a failed command through commandOutput.js's commandFailure or commandFailureReason");
});

test("the branch, checkpoint and source search captures read a failed command through its owner", async () => {
  const problems = [];
  for (const file of CAPTURE_SITES) {
    (await readFile(path.join(REPO_ROOT, file), "utf8")).split("\n").forEach((line, index) => {
      if (STDERR_FIRST.test(line)) problems.push(`${file}:${index + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(problems, [], "name how the command ended through commandFailureMessage or commandFailureStatus");
});

test("a failed adapter command's refusal names how it ended before what it said", () => {
  assert.equal(commandFailure("composer update failed.", TIMED_OUT), "composer update failed (timed out): Resolving dependencies");
  assert.equal(commandFailure("cargo failed.", { ok: false, exitCode: 1, signal: "SIGKILL", stderr: "Compiling\n" }),
    "cargo failed (ended by SIGKILL): Compiling");
  assert.equal(commandFailure("npm failed.", { ok: false, exitCode: 2, stderr: "a\nb\nc\n" }, lastLinesSaid(2)), "npm failed (exit status 2): b\nc");
  // A command that could not start printed nothing: its runner's error says why.
  assert.equal(commandFailure("go failed.", { ok: false, exitCode: 1, stderr: "", error: "Command failed with ENOENT: go env" }),
    "go failed (exit status 1): Command failed with ENOENT: go env");
  // One that succeeded with an answer the adapter cannot use has no ending to name.
  assert.equal(commandFailure("cargo --version failed.", { ok: true, exitCode: 0, stdout: "nonsense", stderr: "" }), "cargo --version failed.");
});

test("a failed adapter command's reason names a timeout or a signal, and otherwise is what it said", () => {
  assert.equal(commandFailureReason(TIMED_OUT), "timed out: Resolving dependencies");
  assert.equal(commandFailureReason({ ok: false, exitCode: 1, signal: "SIGKILL", stderr: "" }), "ended by SIGKILL");
  assert.equal(commandFailureReason({ ok: false, exitCode: 1, stderr: "E404 not found\n" }), "E404 not found");
  assert.equal(commandFailureReason(null), "");
});
