import assert from "node:assert/strict";
import test from "node:test";

import { commandFailure } from "../../packages/vibe64-project/src/server/connectedAdapters/commandOutput.js";
import { runStepCommand } from "../../packages/vibe64-project/src/server/connectedAdapters/runStepCommand.js";

// The runner of bin/vibe64-connected: a step command its time limit stopped is named as timed out.

const node = process.execPath;

test("a step command the time limit stopped is reported as timed out, and its refusal says so", async () => {
  const result = await runStepCommand({ command: node, args: ["-e", "process.stderr.write('Fetching gem metadata...\\n'); setTimeout(() => {}, 60000)"], cwd: process.cwd(), timeout: 500 });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.signal, "SIGTERM");
  assert.match(commandFailure("Preparing the bundle failed.", result), /timed out/u);
});

test("a step command that fails by itself or succeeds is not reported as timed out", async () => {
  const failed = await runStepCommand({ command: node, args: ["-e", "process.stderr.write('boom\\n'); process.exit(3)"], cwd: process.cwd(), timeout: 30000 });
  assert.equal(failed.ok, false);
  assert.equal(failed.exitCode, 3);
  assert.equal(failed.timedOut, undefined);
  assert.doesNotMatch(commandFailure("Failed.", failed), /timed out/u);
  const ok = await runStepCommand({ command: node, args: ["-e", "process.stdout.write('fine')"], cwd: process.cwd(), timeout: 30000 });
  assert.deepEqual({ ok: ok.ok, stdout: ok.stdout, timedOut: ok.timedOut }, { ok: true, stdout: "fine", timedOut: undefined });
});
