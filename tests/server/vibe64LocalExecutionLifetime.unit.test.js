import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  createVibe64ConversationExecution,
  endVibe64Execution,
  inspectVibe64Service,
  processGroupHasLiveMember,
  runVibe64Command,
  stopVibe64Execution,
  stopVibe64RestoredService
} from "@local/vibe64-execution/server";
import { processGroupExists } from "../fixtures/processGroupMembers.js";

const executionIndex = fileURLToPath(new URL("../../packages/vibe64-execution/src/server/index.js", import.meta.url));
const reaperPath = fileURLToPath(new URL("../../packages/vibe64-execution/src/server/engines/detachedReaper.js", import.meta.url));
const posix = process.platform !== "win32";

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await delay(50);
  }
  return predicate();
}

// This server's reapers: its children running the reaper. Test files run side
// by side, and every one that starts a detached execution has its own.
async function reaperProcesses() {
  if (process.platform !== "linux") return [];
  const found = [];
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/u.test(entry)) continue;
    const [commandLine, stat] = await Promise.all([
      readFile(`/proc/${entry}/cmdline`, "utf8").catch(() => ""),
      readFile(`/proc/${entry}/stat`, "utf8").catch(() => "")
    ]);
    // stat is "pid (name) state ppid ...", and the name may hold spaces.
    const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    if (parent === process.pid && commandLine.split("\0").includes(reaperPath)) found.push(Number(entry));
  }
  return found;
}

// A separate server process starts one detached service and then ends the way
// a crash, kill -9 or the forced shutdown ends it: without any cleanup.
async function startServiceInAnotherServer(root, { ignoreTerm = true } = {}) {
  const serverPath = path.join(root, "server-a.mjs");
  const service = `${ignoreTerm ? "process.on('SIGTERM', () => {});" : ""} setInterval(() => {}, 1000);`;
  await writeFile(serverPath, `
    import { runVibe64Command } from ${JSON.stringify(pathToFileURL(executionIndex).href)};
    const result = await runVibe64Command({
      command: process.execPath, args: ["-e", ${JSON.stringify(service)}],
      cwd: ${JSON.stringify(root)}, mode: "detached", purpose: "codex",
      execution: { ownerId: "lifetime-test" }, logPath: ${JSON.stringify(path.join(root, "service.log"))}
    });
    process.stdout.write(JSON.stringify({ ok: result.ok, pid: result.pid, executionId: result.execution?.id }) + "\\n");
    setTimeout(() => process.kill(process.pid, "SIGKILL"), 200);
  `);
  const server = spawn(process.execPath, [serverPath], { stdio: ["ignore", "pipe", "inherit"] });
  let output = "";
  server.stdout.on("data", (chunk) => { output += chunk; });
  await new Promise((resolve) => server.once("exit", resolve));
  return JSON.parse(output.trim());
}

test("a local detached service ends with the server that started it, even when it ignores SIGTERM", { skip: !posix }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-lifetime-"));
  let started;
  try {
    started = await startServiceInAnotherServer(root);
    assert.equal(started.ok, true);
    assert.equal(Number.isSafeInteger(started.pid), true);
    // The reaper sends SIGTERM, waits 3 s for the group and then sends SIGKILL; the wait is 6 s, so that with the server's
    // start it ends inside the test's own 10 s and its message, not an anonymous timeout, reports a hang.
    // A member that has ended counts for nothing though nobody has reaped it: the earlier server's service is an orphan,
    // which waits for its init, and a host's may never reap one (12 Dec 2026: the group stayed listed there).
    assert.equal(await waitFor(async () => !await processGroupHasLiveMember(started.pid), 6_000), true,
      "the earlier server's service is still running after that server ended");

    // A restarted server never saw this ID. A restored service stop proves it
    // ended, so a saved Claude or helper execution ID no longer blocks its chat.
    const restored = await stopVibe64RestoredService(started.executionId);
    assert.deepEqual(restored, { executionId: started.executionId, ok: true, scopeEmpty: true, stopped: false });
    const conversation = createVibe64ConversationExecution({});
    assert.equal((await conversation.stop(started.executionId)).scopeEmpty, true);
  } finally {
    if (started?.pid && processGroupExists(started.pid)) process.kill(-started.pid, "SIGKILL");
    await rm(root, { force: true, recursive: true });
  }
});

test("an execution ID unknown to this server is proven ended only by a restored service stop", async () => {
  const unknown = randomUUID();
  // An owner that keeps the process identity (Codex) still gets not found, so
  // its own identity proof runs instead of trusting the earlier server's end.
  const identityOwned = await stopVibe64Execution(unknown);
  assert.equal(identityOwned.code, "vibe64_execution_not_found");
  assert.equal(identityOwned.scopeEmpty, false);
  const restored = await stopVibe64RestoredService(unknown);
  assert.equal(restored.scopeEmpty, posix);
});

test("the server's detached reaper exists only while a detached execution runs", { skip: process.platform !== "linux" }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-reaper-"));
  let result;
  try {
    assert.deepEqual(await reaperProcesses(), []);
    result = await runVibe64Command({
      command: "sleep", args: ["30"], cwd: root, mode: "detached", purpose: "codex",
      execution: { ownerId: "reaper-test" }
    });
    assert.equal(result.ok, true, result.output);
    assert.equal(await waitFor(async () => (await reaperProcesses()).length === 1, 2_000), true,
      "a running detached execution has one reaper");
    const stopped = await stopVibe64Execution(result.execution.id);
    assert.equal(stopped.scopeEmpty, true);
    assert.equal(await waitFor(async () => (await reaperProcesses()).length === 0, 2_000), true,
      "the reaper ends once no detached execution remains");
  } finally {
    // A failed assertion must not leave the command running.
    if (result?.execution?.id) await stopVibe64Execution(result.execution.id);
    await rm(root, { force: true, recursive: true });
  }
});

// Without a provider this server keeps a record of each detached execution it started, and an agent session command,
// of which a Review pass runs 12-20 a minute, ends through endVibe64Execution, never a stop: every one of them stayed
// in memory, with its ChildProcess, until its session closed. One its caller saw end leaves none, whether its process
// had already exited or exits later.
test("a detached execution its caller saw end leaves no record behind, whether its command had exited or not", { skip: !posix }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-ended-"));
  const started = [];
  try {
    for (const endsBeforeItsCaller of [true, false]) {
      const result = await runVibe64Command({
        command: process.execPath, args: ["-e", endsBeforeItsCaller ? "" : "setTimeout(() => {}, 300);"], cwd: root,
        mode: "detached", purpose: "codex", execution: { ownerId: "ended-test" }
      });
      assert.equal(result.ok, true, result.output);
      started.push(result);
      const exited = async () => !processGroupExists(result.pid) && (await inspectVibe64Service(result.execution.id)).running === false;
      if (endsBeforeItsCaller) assert.equal(await waitFor(exited, 5_000), true, "the command did not exit");
      assert.deepEqual(await endVibe64Execution(result.execution.id, { exitCode: 0 }), { ok: true, closed: false });
      assert.equal(await waitFor(exited, 5_000), true, "the command did not exit");
      const stopped = await stopVibe64Execution(result.execution.id);
      assert.equal(stopped.code, "vibe64_execution_not_found",
        `the ended execution's record stayed (${endsBeforeItsCaller ? "it exited before" : "it exited after"} its caller saw it end)`);
    }
  } finally {
    for (const result of started) if (processGroupExists(result.pid)) process.kill(-result.pid, "SIGKILL");
    await rm(root, { force: true, recursive: true });
  }
});
