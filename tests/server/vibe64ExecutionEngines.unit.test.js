import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  endVibe64Execution,
  inspectVibe64Service,
  runVibe64Command,
  stopVibe64Execution
} from "@local/vibe64-execution/server";
import {
  closeTerminalSession,
  closeTerminalSessionsForCwdRoot,
  readTerminalSession
} from "../../packages/vibe64-execution/src/server/engines/terminalSessions.js";
import { processGroupExists } from "../fixtures/processGroupMembers.js";

const posix = process.platform !== "win32";
const HOLD = "setInterval(() => {}, 1000);";

async function temporaryRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-engines-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

// A terminal that runs until it is closed, in `cwd`; closed when the test ends, whatever it asserted.
async function holdingTerminal(t, { cwd, namespace }) {
  const result = await runVibe64Command({
    args: ["-e", HOLD], command: process.execPath, cwd, mode: "pty", runtimes: [], terminal: { namespace }
  });
  assert.equal(result.ok, true, result.output || result.error);
  t.after(() => closeTerminalSession(result.id, { namespace }).catch(() => {}));
  return result;
}

async function waitForCondition(what, predicate) {
  const deadline = Date.now() + 10_000;
  while (!await predicate()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}.`);
    await delay(20);
  }
}

test("stopping a terminal execution by its id closes the terminal, once; a second stop finds nothing", { skip: !posix }, async (t) => {
  const namespace = `engines-stop-${process.pid}-${Date.now()}`;
  const terminal = await holdingTerminal(t, { cwd: await temporaryRoot(t), namespace });
  const executionId = terminal.execution.id;
  assert.equal(readTerminalSession(terminal.id, { namespace }).ok, true);

  assert.deepEqual(await stopVibe64Execution(executionId), { executionId, ok: true, scopeEmpty: true, stopped: true });
  assert.equal(readTerminalSession(terminal.id, { namespace }).ok, false, "the terminal is gone");
  const again = await stopVibe64Execution(executionId);
  assert.deepEqual([again.ok, again.code, again.scopeEmpty, again.stopped], [false, "vibe64_execution_not_found", false, false]);
});

test("stopping a terminal execution whose terminal was already closed reports its scope empty without stopping anything", { skip: !posix }, async (t) => {
  const namespace = `engines-closed-${process.pid}-${Date.now()}`;
  const terminal = await holdingTerminal(t, { cwd: await temporaryRoot(t), namespace });
  const executionId = terminal.execution.id;
  assert.equal((await closeTerminalSession(terminal.id, { namespace })).closed, true);
  assert.deepEqual(await stopVibe64Execution(executionId), { executionId, ok: true, scopeEmpty: true, stopped: false });
  assert.equal((await stopVibe64Execution(executionId)).code, "vibe64_execution_not_found", "the record went with the answer");
});

test("closing terminals for a folder closes the running ones inside it and beside it never, naming the namespaces", { skip: !posix }, async (t) => {
  const root = await temporaryRoot(t);
  const project = path.join(root, "project");
  const sibling = path.join(root, "project2");
  const inside = path.join(project, "packages", "app");
  await Promise.all([mkdir(inside, { recursive: true }), mkdir(sibling)]);
  const stamp = `${process.pid}-${Date.now()}`;
  const namespaces = { deeper: `engines-cwd-b-${stamp}`, inside: `engines-cwd-a-${stamp}`, sibling: `engines-cwd-c-${stamp}` };
  const atRoot = await holdingTerminal(t, { cwd: project, namespace: namespaces.inside });
  const deeper = await holdingTerminal(t, { cwd: inside, namespace: namespaces.deeper });
  const beside = await holdingTerminal(t, { cwd: sibling, namespace: namespaces.sibling });

  // A folder named like the root with more after it is not inside it, and an empty root closes nothing.
  assert.deepEqual(await closeTerminalSessionsForCwdRoot(""), { closed: 0, cwdRoot: "", namespaceCount: 0, namespaces: [], ok: true });
  assert.deepEqual(await closeTerminalSessionsForCwdRoot("   "), { closed: 0, cwdRoot: "", namespaceCount: 0, namespaces: [], ok: true });
  assert.equal(readTerminalSession(beside.id, { namespace: namespaces.sibling }).ok, true);

  const closed = await closeTerminalSessionsForCwdRoot(project);
  assert.deepEqual(closed, {
    closed: 2,
    cwdRoot: project,
    namespaceCount: 2,
    namespaces: [namespaces.deeper, namespaces.inside].sort(),
    ok: true
  });
  assert.equal(readTerminalSession(atRoot.id, { namespace: namespaces.inside }).ok, false);
  assert.equal(readTerminalSession(deeper.id, { namespace: namespaces.deeper }).ok, false);
  assert.equal(readTerminalSession(beside.id, { namespace: namespaces.sibling }).ok, true, "a sibling folder's terminal runs on");

  // Nothing running is left in the root: a second call closes none.
  assert.equal((await closeTerminalSessionsForCwdRoot(project)).closed, 0);
});

// A detached execution whose caller saw it end keeps its record only while something of its group still runs: a stop
// after that still drains the group, and a stop after the group is gone finds nothing.
test("a detached execution its caller saw end while a child of its group runs is still stopped, and the group drained", { skip: !posix }, async (t) => {
  const root = await temporaryRoot(t);
  // The command ends at once, leaving a child in its process group.
  const script = "require('node:child_process').spawn('sleep', ['300'], { stdio: 'ignore' }).unref();";
  const result = await runVibe64Command({
    args: ["-e", script], command: process.execPath, cwd: root, execution: { ownerId: "engines-ended-test" },
    mode: "detached", purpose: "codex"
  });
  assert.equal(result.ok, true, result.output);
  t.after(() => {
    if (processGroupExists(result.pid)) process.kill(-result.pid, "SIGKILL");
  });
  await waitForCondition("the command to exit while its child runs", async () =>
    (await inspectVibe64Service(result.execution.id)).running === false && processGroupExists(result.pid));

  assert.deepEqual(await endVibe64Execution(result.execution.id, { exitCode: 0 }), { ok: true, closed: false });
  assert.equal(processGroupExists(result.pid), true, "ending the record does not stop the group");
  const stopped = await stopVibe64Execution(result.execution.id);
  assert.deepEqual([stopped.ok, stopped.scopeEmpty, stopped.stopped], [true, true, true]);
  await waitForCondition("the group to end", () => !processGroupExists(result.pid));
  assert.equal((await stopVibe64Execution(result.execution.id)).code, "vibe64_execution_not_found");
});
