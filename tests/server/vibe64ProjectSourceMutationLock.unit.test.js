import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import fsPromises, { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import {
  runProjectSessionPolicyExclusive,
  runProjectSourceExclusive
} from "../../packages/vibe64-project/src/server/projectSourceMutationLock.js";

const lockModuleUrl = pathToFileURL(path.resolve(
  "packages/vibe64-project/src/server/projectSourceMutationLock.js"
)).href;

// A contending child says each time its lock, found held, waits for its next try (the lock module's only timer), and
// when that fallback timer fires.
const REPORT_LOCK_WAITS = `
      const realSetTimeout = globalThis.setTimeout;
      let lockWaits = 0;
      globalThis.setTimeout = (callback, ms, ...rest) => {
        lockWaits += 1;
        process.stdout.write(\`WAITING \${lockWaits}\\n\`);
        return realSetTimeout((...args) => {
          process.stdout.write(\`FALLBACK \${Date.now()}\\n\`);
          return callback(...args);
        }, ms, ...rest);
      };
`;

// Across processes, a release wakes the contender through the folder watch, not the fallback check (1 s after it began
// to wait): the contender's own fallback timer must not fire at or after the holder's release. The in-process tests prove
// the fallback never fires; a duration between the two processes' clocks would only measure the machine's load.
function assertWokenByFolderWatch(contenderOutput, holderOutput) {
  const releasedAt = stampOf(holderOutput, "RELEASED");
  const late = [...contenderOutput.matchAll(/\bFALLBACK (\d+)\n/gu)].map((match) => Number(match[1])).filter((at) => at >= releasedAt);
  assert.deepEqual(late, [], `the release woke the wait through the folder watch, not the fallback timer: ${contenderOutput}`);
}

function stampOf(output, word) {
  const stamp = Number(new RegExp(`\\b${word} (\\d+)\\n`, "u").exec(output)?.[1]);
  assert.ok(Number.isSafeInteger(stamp), `${word} carries its time: ${output}`);
  return stamp;
}

/**
 * Starts `operation` and resolves `waited` once it has found the lock held and waits for its release: its first timer,
 * set only after it found the lock held twice (before and after it began watching the lock), is the lock's only timer.
 * `fallbackFired()` says whether that timer, the fallback for a release the folder watch missed, ever fired.
 */
function watchLockWaits(t, operation) {
  const scope = new AsyncLocalStorage();
  const waited = Promise.withResolvers();
  const realSetTimeout = globalThis.setTimeout;
  let waits = 0;
  let fired = false;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...rest) => {
    if (!scope.getStore()) return realSetTimeout(callback, ms, ...rest);
    if (++waits === 1) waited.resolve();
    return realSetTimeout((...args) => {
      fired = true;
      return callback(...args);
    }, ms, ...rest);
  });
  return { running: scope.run(true, operation), waited: waited.promise, fallbackFired: () => fired };
}

// A child that holds the named exclusive lock until told to release it, or one that acquires it.
function lockChild(root, mode, exclusive) {
  const source = mode === "hold"
    ? `
      import { ${exclusive} } from ${JSON.stringify(lockModuleUrl)};
      await ${exclusive}(process.argv[1], async () => {
        process.stdout.write("READY\\n");
        await new Promise((resolve) => process.stdin.once("data", resolve));
      }, { timeoutMs: 5000 });
      process.stdout.write(\`RELEASED \${Date.now()}\\n\`);
    `
    : `
      ${REPORT_LOCK_WAITS}
      import { ${exclusive} } from ${JSON.stringify(lockModuleUrl)};
      await ${exclusive}(process.argv[1], async () => {
        process.stdout.write(\`ACQUIRED \${Date.now()}\\n\`);
      }, { timeoutMs: 5000 });
    `;
  return spawn(process.execPath, ["--input-type=module", "--eval", source, root], {
    stdio: ["pipe", "pipe", "pipe"]
  });
}

function waitForOutput(child, expected) {
  return new Promise((resolve, reject) => {
    let output = "";
    let errors = "";
    const timer = setTimeout(() => reject(new Error(
      `Timed out waiting for ${expected}; stdout=${output}; stderr=${errors}`
    )), 5_000);
    child.stdout.on("data", (chunk) => {
      output += chunk.toString("utf8");
      if (output.includes(expected)) {
        clearTimeout(timer);
        resolve(output);
      }
    });
    child.stderr.on("data", (chunk) => {
      errors += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      if (!output.includes(expected)) {
        clearTimeout(timer);
        reject(new Error(`Child exited ${code}; stdout=${output}; stderr=${errors}`));
      }
    });
  });
}

const EXCLUSIVE_LOCKS = [
  { exclusive: runProjectSourceExclusive, name: "project source operations", exportName: "runProjectSourceExclusive", where: "on one filesystem lock", process: "the same project source lock" },
  { exclusive: runProjectSessionPolicyExclusive, name: "session policy operations", exportName: "runProjectSessionPolicyExclusive", where: "in one process", process: "the same project session policy lock" }
];

for (const { exclusive, name, where } of EXCLUSIVE_LOCKS) {
  test(`${name} serialize ${where}`, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-project-lock-"));
    t.after(() => rm(root, { force: true, recursive: true }));
    const order = [];
    const started = Promise.withResolvers();
    const firstCanFinish = Promise.withResolvers();
    const first = exclusive(root, async () => {
      started.resolve();
      order.push("first-start");
      await firstCanFinish.promise;
      order.push("first-finish");
    });
    await started.promise;
    const { running: second, waited, fallbackFired } = watchLockWaits(t, () => exclusive(root, async () => {
      order.push("second");
    }));
    // The second operation has found the lock held, begun watching it, found it held again and waits: not started.
    await Promise.race([waited, second]);
    assert.deepEqual(order, ["first-start"]);
    firstCanFinish.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["first-start", "first-finish", "second"]);
    assert.equal(fallbackFired(), false, "the release woke the wait through the folder watch, not the fallback timer");
  });
}

for (const { exportName, process: lockName } of EXCLUSIVE_LOCKS) {
  test(`separate processes contend on ${lockName}`, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-project-lock-process-"));
    const holder = lockChild(root, "hold", exportName);
    let contender;
    t.after(async () => {
      holder.kill("SIGTERM");
      contender?.kill("SIGTERM");
      await rm(root, { force: true, recursive: true });
    });
    await waitForOutput(holder, "READY");
    contender = lockChild(root, "acquire", exportName);
    let contenderAcquired = false;
    let contenderOutput = "";
    const acquired = waitForOutput(contender, "ACQUIRED").then((output) => {
      contenderAcquired = true;
      contenderOutput = output;
    });
    // The contender has found the lock held, begun watching it, found it held again and waits: not acquired.
    await Promise.race([waitForOutput(contender, "WAITING 1"), acquired]);
    assert.equal(contenderAcquired, false);
    const released = waitForOutput(holder, "RELEASED");
    holder.stdin.end("release\n");
    const [holderOutput] = await Promise.all([released, acquired]);
    assert.equal(contenderAcquired, true);
    assertWokenByFolderWatch(contenderOutput, holderOutput);
  });
}

test("session policy operations use a distinct lock from source mutations", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-project-lock-distinct-"));
  try {
    const held = await runProjectSourceExclusive(root, () => runProjectSessionPolicyExclusive(root, () => readdir(path.join(root, "locks")), {
      timeoutMs: 500
    }));
    assert.deepEqual(held.sort(), ["session-policy.lock", "source-mutation.lock"]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// A pid above every kernel's pid_max: it names no process.
const GONE_PID = 2_147_483_646;

test("of two contenders that judged the same gone owner's lock, the slower never removes the lock the other took", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-project-lock-reclaim-"));
  const lockPath = path.join(root, "locks", "source-mutation.lock");
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(path.dirname(lockPath), { recursive: true });
  await writeFile(lockPath, `${JSON.stringify({ operation: "crashed", pid: GONE_PID, token: "gone" })}\n`);

  // The slow contender reads the gone owner's lock, then looks at the file only once the other has taken the lock over
  // and holds it: the interleaving two waiters at a machine restart can take.
  const slow = new AsyncLocalStorage();
  const slowRead = Promise.withResolvers();
  const fastEntered = Promise.withResolvers();
  const realReadFile = fsPromises.readFile;
  const realStat = fsPromises.stat;
  let readHeld = false;
  let statHeld = false;
  t.mock.method(fsPromises, "readFile", async (file, ...rest) => {
    const text = await realReadFile(file, ...rest);
    if (slow.getStore() && file === lockPath && !readHeld) {
      readHeld = true;
      slowRead.resolve();
    }
    return text;
  });
  t.mock.method(fsPromises, "stat", async (file, ...rest) => {
    if (slow.getStore() && file === lockPath && !statHeld) {
      statHeld = true;
      await fastEntered.promise;
    }
    return realStat(file, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  let inside = 0;
  let mostInside = 0;
  const work = async (enter) => {
    inside += 1;
    mostInside = Math.max(mostInside, inside);
    await enter();
    inside -= 1;
  };
  const slowEntered = Promise.withResolvers();
  const { running: slowRun, waited: slowWaits } = watchLockWaits(t, () => slow.run(true, () => runProjectSourceExclusive(root,
    () => work(async () => slowEntered.resolve()))));
  await slowRead.promise;
  const fastRun = runProjectSourceExclusive(root, () => work(async () => {
    fastEntered.resolve();
    // The fast holder keeps the lock until the slow contender either got in beside it or waits for it.
    await Promise.race([slowEntered.promise, slowWaits]);
  }));
  await Promise.all([slowRun, fastRun]);
  assert.equal(mostInside, 1, "the slow contender removed the lock the fast one held and ran beside it");
  assert.deepEqual(await readdir(path.join(root, "locks")), [], "nothing is left beside the lock");
});

test("a lock whose pid now names another process, or a process of another boot, is taken over", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-project-lock-reused-"));
  const lockPath = path.join(root, "locks", "source-mutation.lock");
  const plant = (owner) => writeFile(lockPath, `${JSON.stringify({ operation: "crashed", ...owner })}\n`);
  try {
    // What this live process writes when it holds the lock.
    const own = await runProjectSourceExclusive(root, async () => JSON.parse(await readFile(lockPath, "utf8")));
    assert.equal(own.pid, process.pid);

    await plant({ ...own, token: "held" });
    await assert.rejects(runProjectSourceExclusive(root, async () => "taken", { timeoutMs: 200 }),
      { code: "vibe64_project_source_lock_timeout" }, "a lock of a process that still runs is never taken over");

    // A machine restart: the editor got the same pid, but it is not the process that took the lock.
    await plant({ ...own, token: "earlier-process", startTimeTicks: "1" });
    assert.equal(await runProjectSourceExclusive(root, async () => "reused pid", { timeoutMs: 2000 }), "reused pid");
    await plant({ ...own, token: "earlier-boot", bootId: "another-boot" });
    assert.equal(await runProjectSourceExclusive(root, async () => "another boot", { timeoutMs: 2000 }), "another boot");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a lock whose owner's pid names no process is taken over, and each release removes its own lock file", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-project-lock-"));
  const lockPath = path.join(root, "locks", "source-mutation.lock");
  try {
    // The lock a process left when it ended without releasing it: only its pid, which names no process now.
    await mkdir(path.dirname(lockPath), { recursive: true });
    await writeFile(lockPath, `${JSON.stringify({ operation: "crashed", pid: GONE_PID, token: "gone" })}\n`);
    assert.equal(await runProjectSourceExclusive(root, async () => {
      assert.notEqual(JSON.parse(await readFile(lockPath, "utf8")).token, "gone", "the gone owner's lock was replaced");
      return "first";
    }, { timeoutMs: 2000 }), "first");
    assert.deepEqual(await readdir(path.join(root, "locks")), [], "the release removed the lock it took");
    assert.equal(await runProjectSourceExclusive(root, async () => "second"), "second");
    assert.deepEqual(await readdir(path.join(root, "locks")), [], "each release removes its own lock file");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// A process that dies between taking `<lock>.reclaim` and removing it leaves the file behind: an old one is cleared
// (else every later contender would wait out its time limit), a fresh one is a contender still at work.
test("an abandoned reclaim file of a gone owner's lock is cleared, and a fresh one is left to its contender", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-project-lock-abandoned-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const lockPath = path.join(root, "locks", "source-mutation.lock");
  const reclaimPath = `${lockPath}.reclaim`;
  await mkdir(path.dirname(lockPath), { recursive: true });
  const plant = async (reclaimAgeMs) => {
    await writeFile(lockPath, `${JSON.stringify({ operation: "crashed", pid: GONE_PID, token: "gone" })}\n`);
    await writeFile(reclaimPath, "");
    const at = new Date(Date.now() - reclaimAgeMs);
    await utimes(reclaimPath, at, at);
  };

  await plant(60_000);
  assert.equal(await runProjectSourceExclusive(root, async () => "ran", { timeoutMs: 5000 }), "ran");
  assert.deepEqual(await readdir(path.join(root, "locks")), [], "the abandoned claim and the gone owner's lock are both removed");

  await plant(0);
  await assert.rejects(
    runProjectSourceExclusive(root, async () => "must not run", { timeoutMs: 300 }),
    { code: "vibe64_project_source_lock_timeout" }
  );
  assert.deepEqual((await readdir(path.join(root, "locks"))).sort(), ["source-mutation.lock", "source-mutation.lock.reclaim"],
    "a contender's fresh claim is not taken from it");
});
