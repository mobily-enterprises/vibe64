import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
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

// A contending child says each time its lock, found held, waits for its next try: the lock module's only timer.
const REPORT_LOCK_WAITS = `
      const realSetTimeout = globalThis.setTimeout;
      let lockWaits = 0;
      globalThis.setTimeout = (callback, ms, ...rest) => {
        lockWaits += 1;
        process.stdout.write(\`WAITING \${lockWaits}\\n\`);
        return realSetTimeout(callback, ms, ...rest);
      };
`;

/**
 * Starts `operation` and resolves `waited` once it has twice found the lock held and waited for its next try: the
 * timers it sets are the lock's waits between tries, its only timer.
 */
function watchLockWaits(t, operation) {
  const scope = new AsyncLocalStorage();
  const waited = Promise.withResolvers();
  const realSetTimeout = globalThis.setTimeout;
  let waits = 0;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...rest) => {
    if (scope.getStore() && ++waits === 2) waited.resolve();
    return realSetTimeout(callback, ms, ...rest);
  });
  return { running: scope.run(true, operation), waited: waited.promise };
}

function lockChild(root, mode) {
  const source = mode === "hold"
    ? `
      import { runProjectSourceExclusive } from ${JSON.stringify(lockModuleUrl)};
      await runProjectSourceExclusive(process.argv[1], async () => {
        process.stdout.write("READY\\n");
        await new Promise((resolve) => process.stdin.once("data", resolve));
      }, { timeoutMs: 5000 });
    `
    : `
      ${REPORT_LOCK_WAITS}
      import { runProjectSourceExclusive } from ${JSON.stringify(lockModuleUrl)};
      await runProjectSourceExclusive(process.argv[1], async () => {
        process.stdout.write("ACQUIRED\\n");
      }, { timeoutMs: 5000 });
    `;
  return spawn(process.execPath, ["--input-type=module", "--eval", source, root], {
    stdio: ["pipe", "pipe", "pipe"]
  });
}

function sessionPolicyLockChild(root, mode) {
  const source = mode === "hold"
    ? `
      import { runProjectSessionPolicyExclusive } from ${JSON.stringify(lockModuleUrl)};
      await runProjectSessionPolicyExclusive(process.argv[1], async () => {
        process.stdout.write("READY\\n");
        await new Promise((resolve) => process.stdin.once("data", resolve));
      }, { timeoutMs: 5000 });
    `
    : `
      ${REPORT_LOCK_WAITS}
      import { runProjectSessionPolicyExclusive } from ${JSON.stringify(lockModuleUrl)};
      await runProjectSessionPolicyExclusive(process.argv[1], async () => {
        process.stdout.write("ACQUIRED\\n");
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

test("project source operations serialize on one filesystem lock", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-project-lock-"));
  const order = [];
  let releaseFirst;
  const firstCanFinish = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  try {
    const first = runProjectSourceExclusive(root, async () => {
      order.push("first-start");
      await firstCanFinish;
      order.push("first-finish");
    });
    while (!order.length) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const { running: second, waited } = watchLockWaits(t, () => runProjectSourceExclusive(root, async () => {
      order.push("second");
    }));
    // The second operation has found the lock held, waited, tried again and still waits: it has not started.
    await Promise.race([waited, second]);
    assert.deepEqual(order, ["first-start"]);
    releaseFirst();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["first-start", "first-finish", "second"]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("separate processes contend on the same project source lock", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-project-lock-process-"));
  let holder;
  let contender;
  try {
    holder = lockChild(root, "hold");
    await waitForOutput(holder, "READY");
    contender = lockChild(root, "acquire");
    let contenderAcquired = false;
    const acquired = waitForOutput(contender, "ACQUIRED").then(() => {
      contenderAcquired = true;
    });
    // The contender has found the lock held, waited, tried again and still waits: it has not acquired it.
    await Promise.race([waitForOutput(contender, "WAITING 2"), acquired]);
    assert.equal(contenderAcquired, false);
    holder.stdin.end("release\n");
    await acquired;
    assert.equal(contenderAcquired, true);
  } finally {
    holder?.kill("SIGTERM");
    contender?.kill("SIGTERM");
    await rm(root, { force: true, recursive: true });
  }
});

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

test("session policy operations serialize in one process", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-session-policy-lock-"));
  const order = [];
  let releaseFirst;
  const firstCanFinish = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  try {
    const first = runProjectSessionPolicyExclusive(root, async () => {
      order.push("first-start");
      await firstCanFinish;
      order.push("first-finish");
    });
    while (!order.length) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const { running: second, waited } = watchLockWaits(t, () => runProjectSessionPolicyExclusive(root, async () => {
      order.push("second");
    }));
    // The second operation has found the lock held, waited, tried again and still waits: it has not started.
    await Promise.race([waited, second]);
    assert.deepEqual(order, ["first-start"]);
    releaseFirst();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["first-start", "first-finish", "second"]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("separate processes contend on the same project session policy lock", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-session-policy-lock-process-"));
  let holder;
  let contender;
  try {
    holder = sessionPolicyLockChild(root, "hold");
    await waitForOutput(holder, "READY");
    contender = sessionPolicyLockChild(root, "acquire");
    let contenderAcquired = false;
    const acquired = waitForOutput(contender, "ACQUIRED").then(() => {
      contenderAcquired = true;
    });
    // The contender has found the lock held, waited, tried again and still waits: it has not acquired it.
    await Promise.race([waitForOutput(contender, "WAITING 2"), acquired]);
    assert.equal(contenderAcquired, false);
    holder.stdin.end("release\n");
    await acquired;
    assert.equal(contenderAcquired, true);
  } finally {
    holder?.kill("SIGTERM");
    contender?.kill("SIGTERM");
    await rm(root, { force: true, recursive: true });
  }
});

test("a dead lock owner is reclaimed without a recursive repair", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-project-lock-"));
  try {
    assert.equal(await runProjectSourceExclusive(root, async () => "first"), "first");
    assert.equal(await runProjectSourceExclusive(root, async () => "second"), "second");
    assert.deepEqual(await readdir(path.join(root, "locks")), [], "each release removes its own lock file");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
