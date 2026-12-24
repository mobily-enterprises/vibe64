import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { sourceEditorFilePolicy } from "../../packages/vibe64-source-editor/src/server/filePolicy.js";
import { __testables, sourceEditorFilePaths } from "../../packages/vibe64-source-editor/src/server/sourceFiles.js";

const { ripgrepListingFailure } = __testables;

// 23 Dec 2026 review: the file finder's rg listing failed with a 500 when rg exited 2 (a path it could not read) and
// listed nothing, and read rg's own line for a file removed mid-walk ("No such file or directory") as a missing rg;
// a run that never started (rg missing) or that a signal stopped exits 1, which read as a source with no files.
// The results below are as Vibe64's runner returns them.
const RAN = Object.freeze({ code: "", error: "", ok: false, signal: "", stderr: "", stdout: "", timedOut: false });
const exited = (exitCode, fields = {}) => ({
  ...RAN,
  error: `Command failed with exit code ${exitCode}: rg --files --hidden --no-ignore --no-messages`,
  exitCode,
  ...fields
});

test("rg's listing is the answer when nothing matched or some path could not be read, listed or not", () => {
  assert.equal(ripgrepListingFailure({ ...RAN, exitCode: 0, ok: true, stdout: "src/app.js\n" }), null);
  assert.equal(ripgrepListingFailure(exited(1)), null);
  // --no-messages keeps rg's lines for unreadable paths off stderr; without it they are its only lines.
  assert.equal(ripgrepListingFailure(exited(2)), null);
  assert.equal(ripgrepListingFailure(exited(2, { stderr: "rg: ./gone.js: No such file or directory (os error 2)\n" })), null);
  assert.equal(ripgrepListingFailure(exited(2, { stderr: "rg: ./volume: Permission denied (os error 13)\n" })), null);
  assert.equal(ripgrepListingFailure(exited(2, { stdout: "tests/ENOENT.test.js\n" })), null);
  assert.equal(ripgrepListingFailure({ ...exited(1), signal: "SIGTERM", timedOut: true }), null);
});

test("a missing rg is told only from its start failing, here or in a managed runner", () => {
  const missing = [
    { ...RAN, code: "vibe64_command_capture_failed", error: "Command failed with ENOENT: rg --files\nspawn rg ENOENT", exitCode: 1 },
    exited(1, { stderr: "node:internal/child_process:420\nError: spawn /opt/runtime/ripgrep/bin/rg ENOENT\n" })
  ];
  for (const result of missing) {
    assert.equal(ripgrepListingFailure(result)?.code, "vibe64_source_editor_rg_missing", JSON.stringify(result));
  }
  const gone = exited(2, { stderr: "rg: ./gone.js: No such file or directory (os error 2)\n" });
  assert.notEqual(ripgrepListingFailure(gone)?.code, "vibe64_source_editor_rg_missing");
});

test("a listing a signal stopped, that never ran or that rg refused fails, saying how, and never quotes the listing", () => {
  const killed = ripgrepListingFailure({ ...RAN, exitCode: 1, signal: "SIGKILL", stdout: "src/secret-plan.md\n" });
  assert.deepEqual([killed?.code, killed?.statusCode], ["vibe64_source_editor_rg_failed", 500]);
  assert.equal(killed.message, "Source search failed (ended by SIGKILL).");

  const cancelled = ripgrepListingFailure({ ...RAN, code: "vibe64_command_cancelled", error: "Command cancelled.", exitCode: 1,
    stderr: "Command cancelled." });
  assert.equal(cancelled?.message, "Source search failed (exit status 1): Command cancelled.");

  const refused = ripgrepListingFailure(exited(2, { stderr: "rg: error parsing glob '!a[': unclosed character class; missing ']'\n" }));
  assert.equal(refused?.message, "Source search failed (exit status 2): rg: error parsing glob '!a[': unclosed character class; missing ']'");
});

test("the file finder lists nothing, without failing, for a source whose only folder it cannot read", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root reads a folder whatever its permissions");
  assert.equal(spawnSync("rg", ["--version"], { stdio: "ignore" }).status, 0, "this test needs ripgrep (rg) on PATH");
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-file-listing-"));
  const locked = path.join(root, "volume");
  await mkdir(locked);
  await writeFile(path.join(locked, "data.txt"), "x");
  await chmod(locked, 0o000);
  t.after(async () => {
    await chmod(locked, 0o755);
    await rm(root, { force: true, recursive: true });
  });
  assert.deepEqual(await sourceEditorFilePaths({ policy: sourceEditorFilePolicy(), sourceRoot: root }), { paths: [], truncated: false });
});
