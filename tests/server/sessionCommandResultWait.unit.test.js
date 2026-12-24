import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { watch } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCommandRun, waitForCommandResult } from "../../packages/vibe64-terminals/src/server/agentSessionCommandRun.js";

// The editor waits for each agent command's result while the command runs, often for many minutes and many commands
// at once. The wait must sleep until the runner writes the result, not keep reading the run folder. A wait that
// must not poll is given a fallback check of 5 s, so a pickup well under it (the bound, 2 s, leaves a loaded host's
// delays room) can only be the folder watch, the abort or the time limit, and the first test's read count shows it does
// not poll.
const PROMPT_PICKUP_MS = 2000;
async function withRunFolder(callback) {
  const base = await mkdtemp(path.join(tmpdir(), "vibe64-command-result-wait-"));
  try {
    return await callback(await createCommandRun(path.join(base, "wrappers"), "command-1", "true"));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

// The test's own watch of the run folder: next() resolves once an output write's notice arrives, so the wait's watch,
// on the same folder, has been sent that notice too.
function outputNotices(commandRun) {
  let notice = null;
  const watcher = watch(path.dirname(commandRun.outputPath), (event, changed) => {
    if (String(changed) === path.basename(commandRun.outputPath)) notice?.();
  });
  return {
    next: () => new Promise((resolve) => { notice = resolve; }),
    close: () => watcher.close()
  };
}

// A result reader that says when the wait has looked once and found nothing: the wait then sleeps on its watch.
function lookingReader(resultPath) {
  let looked = null;
  const lookedOnce = new Promise((resolve) => { looked = resolve; });
  const readResult = async () => {
    try {
      return (await readFile(resultPath, "utf8")).trim();
    } finally {
      looked();
    }
  };
  return { lookedOnce, readResult };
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
    // 25 rounds of output while the wait sleeps, each round's notices delivered before the next.
    const notices = outputNotices(commandRun);
    try {
      for (let round = 0; round < 25; round += 1) {
        const delivered = notices.next();
        for (let index = 0; index < 8; index += 1) await appendFile(commandRun.outputPath, `line ${round}.${index}\n`);
        await delivered;
      }
    } finally {
      notices.close();
    }
    // The runner's way: the exit code into a temporary file, then renamed over result.txt.
    await writeFile(`${commandRun.resultPath}.tmp`, "0\n");
    const renamedAt = Date.now();
    await rename(`${commandRun.resultPath}.tmp`, commandRun.resultPath);
    assert.equal(await waiting, "0");
    assert.ok(Date.now() - renamedAt < PROMPT_PICKUP_MS, `picked up ${Date.now() - renamedAt} ms after the rename`);
    assert.ok(reads >= 1 && reads <= 3, `read the result ${reads} times`);
  });
});

test("a cancelled command stops its wait at once", async () => {
  await withRunFolder(async (commandRun) => {
    const controller = new AbortController();
    const { lookedOnce, readResult } = lookingReader(commandRun.resultPath);
    const waiting = waitForCommandResult(commandRun.resultPath, {
      signal: controller.signal,
      timeoutMs: 5000,
      fallbackMs: 5000,
      readResult
    });
    await lookedOnce;
    const abortedAt = Date.now();
    controller.abort();
    await assert.rejects(waiting, (error) => {
      assert.equal(error.code, "vibe64_agent_session_command_cancelled");
      return true;
    });
    assert.ok(Date.now() - abortedAt < PROMPT_PICKUP_MS, `noticed ${Date.now() - abortedAt} ms after the abort`);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0, "the ended wait left its abort listener");
  });
});

test("a wait that cannot watch its run folder still finds the result on its fallback check", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "vibe64-command-result-wait-"));
  try {
    // The run folder does not exist yet, so the folder watch cannot be set up.
    const runFolder = path.join(base, "not-yet");
    const resultPath = path.join(runFolder, "result.txt");
    const { lookedOnce, readResult } = lookingReader(resultPath);
    const waiting = waitForCommandResult(resultPath, { timeoutMs: 5000, fallbackMs: 50, readResult });
    await lookedOnce;
    await mkdir(runFolder);
    await writeFile(resultPath, "0\n");
    const writtenAt = Date.now();
    assert.equal(await waiting, "0");
    assert.ok(Date.now() - writtenAt < PROMPT_PICKUP_MS, `found ${Date.now() - writtenAt} ms after the write`);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a command with no result ends its wait at its time limit", async () => {
  await withRunFolder(async (commandRun) => {
    const startedAt = Date.now();
    await assert.rejects(waitForCommandResult(commandRun.resultPath, { timeoutMs: 300, fallbackMs: 5000 }), (error) => {
      assert.equal(error.code, "vibe64_agent_session_command_timeout");
      return true;
    });
    // At the limit, not at the next fallback check.
    assert.ok(Date.now() - startedAt < PROMPT_PICKUP_MS, `timed out after ${Date.now() - startedAt} ms`);
  });
});
