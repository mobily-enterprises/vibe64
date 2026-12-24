import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const PROBE = fileURLToPath(new URL("fixtures/editorInheritedDescriptorProbe.mjs", import.meta.url));
// Node marks close-on-exec, as it starts, only descriptors 0 to 15 and those after them up to the first one not open,
// so a descriptor a launcher leaves the editor above a gap stays open across exec in it, as a CI runner's did.
const INHERITED = 40;

test("an editor's boot closes each descriptor it inherited open across exec, so no child it starts itself gets one, and its Node children close an open terminal's pty master as they start", {
  skip: process.platform !== "linux",
  // Measured 7.8 s on a test machine (2 CPUs); below the 30 s at which the file itself is stopped, so a hang fails under this test's name.
  timeout: 25_000
}, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-inherited-descriptors-"));
  const stdio = Array.from({ length: INHERITED + 1 }, () => "ignore");
  stdio[2] = "pipe";
  // Where a launcher such as fork() puts it.
  stdio[3] = "ipc";
  stdio[INHERITED] = "pipe";
  const editor = spawn(process.execPath, [PROBE, root], {
    env: { ...process.env, VIBE64_RUNTIME_NAMESPACE: `inherited-descriptors-${process.pid}` },
    stdio
  });
  try {
    let stderr = "";
    let result = null;
    editor.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    editor.on("message", (message) => {
      result = message;
    });
    // Its messages all arrive before its channel's end.
    await Promise.all([once(editor, "exit"), once(editor, "disconnect")]);
    assert.deepEqual(result, {
      inheritedOpenAcrossExec: true,
      editorStillHoldsIt: false,
      terminal: [],
      detachedService: [],
      gitIdentityRead: [],
      editorHoldsPtyMasterOpenAcrossExec: true,
      nodeChildGivenMasterAtFd5Holds: [],
      reaperHolds: [],
      sqliteWorkerHolds: []
    }, stderr);
  } finally {
    editor.kill("SIGKILL");
    editor.stdio[INHERITED].destroy();
    await rm(root, { force: true, recursive: true });
  }
});
