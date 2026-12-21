import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCommandRun, waitForCommandResult } from "../../packages/vibe64-terminals/src/server/agentSessionCommandRun.js";

// The editor waits for each agent command's result while the command runs, often for many minutes and many commands
// at once. The wait must sleep until the runner writes the result, not keep reading the run folder.
async function withRunFolder(callback) {
  const base = await mkdtemp(path.join(tmpdir(), "vibe64-command-result-wait-"));
  try {
    return await callback(await createCommandRun(path.join(base, "wrappers"), "command-1", "true"));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("the wait reads the result once the runner renames it into place, not on every output write", async () => {
  await withRunFolder(async (commandRun) => {
    let reads = 0;
    const readResult = async () => {
      reads += 1;
      return (await readFile(commandRun.resultPath, "utf8")).trim();
    };
    // A long fallback: only the folder watch can explain a prompt pickup.
    const waiting = waitForCommandResult(commandRun.resultPath, { timeoutMs: 5000, fallbackMs: 5000, readResult });
    for (let index = 0; index < 200; index += 1) {
      await appendFile(commandRun.outputPath, `line ${index}\n`);
      if (index % 8 === 0) await pause(20);
    }
    // The runner's way: the exit code into a temporary file, then renamed over result.txt.
    await writeFile(`${commandRun.resultPath}.tmp`, "0\n");
    const renamedAt = Date.now();
    await rename(`${commandRun.resultPath}.tmp`, commandRun.resultPath);
    assert.equal(await waiting, "0");
    assert.ok(Date.now() - renamedAt < 200, `picked up ${Date.now() - renamedAt} ms after the rename`);
    assert.ok(reads >= 1 && reads <= 3, `read the result ${reads} times`);
  });
});

test("a cancelled command stops its wait at once", async () => {
  await withRunFolder(async (commandRun) => {
    const controller = new AbortController();
    const waiting = waitForCommandResult(commandRun.resultPath, {
      signal: controller.signal,
      timeoutMs: 5000,
      fallbackMs: 5000
    });
    await pause(20);
    const abortedAt = Date.now();
    controller.abort();
    await assert.rejects(waiting, (error) => {
      assert.equal(error.code, "vibe64_agent_session_command_cancelled");
      return true;
    });
    assert.ok(Date.now() - abortedAt < 100, `noticed ${Date.now() - abortedAt} ms after the abort`);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0, "the ended wait left its abort listener");
  });
});

test("a wait that cannot watch its run folder still finds the result on its fallback check", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "vibe64-command-result-wait-"));
  try {
    // The run folder does not exist yet, so the folder watch cannot be set up.
    const runFolder = path.join(base, "not-yet");
    const resultPath = path.join(runFolder, "result.txt");
    const readResult = async () => (await readFile(resultPath, "utf8")).trim();
    const waiting = waitForCommandResult(resultPath, { timeoutMs: 5000, fallbackMs: 50, readResult });
    await pause(20);
    await mkdir(runFolder);
    await writeFile(resultPath, "0\n");
    const writtenAt = Date.now();
    assert.equal(await waiting, "0");
    assert.ok(Date.now() - writtenAt < 500, `found ${Date.now() - writtenAt} ms after the write`);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a command with no result ends its wait at its time limit", async () => {
  await withRunFolder(async (commandRun) => {
    const startedAt = Date.now();
    await assert.rejects(waitForCommandResult(commandRun.resultPath, { timeoutMs: 300 }), (error) => {
      assert.equal(error.code, "vibe64_agent_session_command_timeout");
      return true;
    });
    // At the limit, not at the next fallback check.
    assert.ok(Date.now() - startedAt < 900, `timed out after ${Date.now() - startedAt} ms`);
  });
});
