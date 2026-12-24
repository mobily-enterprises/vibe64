import assert from "node:assert/strict";
import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { linuxProcessStat, processEnded } from "../../packages/vibe64-execution/src/server/runtime/processEnded.js";
import {
  beginTerminalNamespaceOperation,
  closeTerminalSession,
  closeTerminalSessionsForNamespace,
  closeTerminalSessionsForNamespacePrefix,
  freezeTerminalNamespaceAdmission,
  killTerminalSessionsForNamespacePrefix,
  listTerminalSessions,
  readTerminalSession,
  resizeTerminalSession,
  startTerminalSession,
  stopTerminalSessionAndWait,
  subscribeTerminalSession,
  terminalKeyInput,
  terminalSessionContainsText,
  terminalSessionControlSnapshot,
  thawTerminalNamespaceAdmission,
  writeTerminalSession,
  writeTerminalSessionText
} from "@local/vibe64-execution/server/terminalSessions";

/** How many terminals run in the namespaces under a prefix, or in one namespace, optionally narrowed by a filter. */
function runningTerminalCount(scope, filter = () => true) {
  return listTerminalSessions({ ...scope, runningOnly: true }).filter(filter).length;
}

function longRunningNodeArgs() {
  return [
    "-e",
    "process.stdin.resume(); setInterval(() => {}, 1000);"
  ];
}

test("terminal session callbacks receive resolved env", async () => {
  const namespace = `terminal-env-test-${crypto.randomUUID()}`;
  const seen = {};
  const session = startTerminalSession({
    args: ({ env }) => {
      seen.argsEnv = env;
      return ["-e", ""];
    },
    command: process.execPath,
    commandPreview: ({ env }) => `node env=${env.EXAMPLE_VALUE}`,
    env: {
      EXAMPLE_VALUE: "available"
    },
    metadata: ({ env }) => ({
      exampleValue: env.EXAMPLE_VALUE
    }),
    namespace
  });

  try {
    assert.equal(session.ok, true);
    assert.equal(session.commandPreview, "node env=available");
    assert.equal(session.metadata.exampleValue, "available");
    assert.equal(seen.argsEnv.EXAMPLE_VALUE, "available");
  } finally {
    await closeTerminalSession(session.id, {
      namespace
    });
  }
});

test("terminal sessions retain only the latest 256 KiB of output", async () => {
  const namespace = `terminal-output-length-${crypto.randomUUID()}`;
  const session = startTerminalSession({
    args: [
      "-e",
      "process.stdout.write(`${\"a\".repeat(300 * 1024)}tail-marker`);"
    ],
    command: process.execPath,
    commandPreview: "node long line",
    namespace
  });

  try {
    await waitFor(() => readTerminalSession(session.id, {
      namespace
    }).status === "exited", { timeoutMs: 10000 });
    const output = readTerminalSession(session.id, {
      namespace
    }).output;

    assert.equal(output.length, 256 * 1024);
    assert.ok(output.endsWith("tail-marker"));
  } finally {
    await closeTerminalSession(session.id, {
      namespace
    });
  }
});

test("terminal sessions retain only the latest 300 output rows", async () => {
  const namespace = `terminal-output-rows-${crypto.randomUUID()}`;
  const lines = Array.from({
    length: 320
  }, (_value, index) => `line-${index + 1}`);
  const session = startTerminalSession({
    args: [
      "-e",
      `process.stdout.write(${JSON.stringify(lines.join("\n"))});`
    ],
    command: process.execPath,
    commandPreview: "node rows",
    namespace
  });

  try {
    await waitFor(() => readTerminalSession(session.id, {
      namespace
    }).status === "exited");
    const output = readTerminalSession(session.id, {
      namespace
    }).output;

    assert.doesNotMatch(output, /line-20\r?\n/u);
    assert.match(output, /line-21\r?\n/u);
    assert.match(output, /line-320/u);
    assert.ok(output.split(/\r?\n/u).length <= 300);
  } finally {
    await closeTerminalSession(session.id, {
      namespace
    });
  }
});

test("terminal sessions identify a missing server terminal structurally", () => {
  assert.deepEqual(readTerminalSession("missing", {
    namespace: `terminal-missing-${crypto.randomUUID()}`
  }), {
    code: "terminal_session_not_found",
    error: "Terminal session not found.",
    ok: false
  });
});

test("terminal session snapshots can opt into bounded output", async () => {
  const namespace = `terminal-output-limit-${crypto.randomUUID()}`;
  const session = startTerminalSession({
    args: [
      "-e",
      "process.stdout.write('abcdef'); process.stdin.resume(); setInterval(() => {}, 1000);"
    ],
    command: process.execPath,
    commandPreview: "node output",
    namespace
  });

  try {
    await waitFor(() => readTerminalSession(session.id, { namespace }).output.includes("abcdef"));

    const fullSnapshot = readTerminalSession(session.id, { namespace });
    assert.equal(fullSnapshot.output, "abcdef");
    assert.equal(fullSnapshot.outputTruncated, false);

    const limitedSnapshot = readTerminalSession(session.id, {
      namespace,
      outputLimit: 3
    });
    assert.equal(limitedSnapshot.output, "def");
    assert.equal(limitedSnapshot.outputTruncated, true);

    const subscription = subscribeTerminalSession(session.id, () => null, {
      namespace,
      outputLimit: 2
    });
    try {
      assert.equal(subscription.output, "ef");
      assert.equal(subscription.outputTruncated, true);
    } finally {
      subscription.unsubscribe();
    }
  } finally {
    await closeTerminalSession(session.id, {
      namespace
    });
  }
});

test("terminal sessions reuse one running terminal per namespace and enforce a running cap", async () => {
  const prefix = `terminal-test-${crypto.randomUUID()}:`;
  const closedTerminalIds = [];

  function start(namespace) {
    return startTerminalSession({
      args: ({ id }) => {
        assert.ok(id);
        return longRunningNodeArgs();
      },
      command: process.execPath,
      commandPreview: ({ id }) => `node ${id}`,
      maxRunning: 3,
      metadata: {
        url: "http://127.0.0.1:4100/"
      },
      namespace,
      namespaceLimitPrefix: prefix,
      onClose: ({ id }) => {
        closedTerminalIds.push(id);
      },
      reuseRunning: true
    });
  }

  try {
    const first = start(`${prefix}one`);
    assert.equal(first.ok, true);
    assert.equal(first.metadata.url, "http://127.0.0.1:4100/");
    assert.equal(runningTerminalCount({ namespacePrefix: prefix }), 1);

    const reused = start(`${prefix}one`);
    assert.equal(reused.ok, true);
    assert.equal(reused.id, first.id);
    assert.equal(reused.metadata.url, first.metadata.url);
    assert.equal(runningTerminalCount({ namespacePrefix: prefix }), 1);

    const second = start(`${prefix}two`);
    const third = start(`${prefix}three`);
    assert.equal(second.ok, true);
    assert.equal(third.ok, true);
    assert.equal(runningTerminalCount({ namespacePrefix: prefix }), 3);

    const blocked = start(`${prefix}four`);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "terminal_limit");

    const closed = await closeTerminalSession(first.id, {
      namespace: `${prefix}one`
    });
    assert.equal(closed.closed, true);
    assert.deepEqual(closedTerminalIds, [first.id]);
    assert.equal(runningTerminalCount({ namespacePrefix: prefix }), 2);
  } finally {
    await closeTerminalSessionsForNamespacePrefix(prefix);
  }
});

test("terminal session running cap can be scoped by metadata", async () => {
  const namespace = `terminal-filtered-cap-test-${crypto.randomUUID()}`;

  function start(owner) {
    return startTerminalSession({
      args: longRunningNodeArgs(),
      command: process.execPath,
      commandPreview: "node long-running",
      maxRunning: 1,
      metadata: {
        owner
      },
      namespace,
      runningLimitFilter: (session) => session.metadata?.owner === owner
    });
  }

  try {
    const firstOwner = start("first");
    assert.equal(firstOwner.ok, true);
    assert.equal(runningTerminalCount({ namespacePrefix: namespace }, (session) => session.metadata.owner === "first"), 1);

    const secondOwner = start("second");
    assert.equal(secondOwner.ok, true);
    assert.equal(runningTerminalCount({ namespacePrefix: namespace }, (session) => session.metadata.owner === "second"), 1);

    const blockedFirstOwner = start("first");
    assert.equal(blockedFirstOwner.ok, false);
    assert.equal(blockedFirstOwner.code, "terminal_limit");
  } finally {
    await closeTerminalSessionsForNamespacePrefix(namespace);
  }
});

test("terminal session running cap defaults to the current namespace", async () => {
  const prefix = `terminal-namespace-cap-test-${crypto.randomUUID()}:`;
  const namespaceOne = `${prefix}one`;
  const namespaceTwo = `${prefix}two`;

  function start(namespace) {
    return startTerminalSession({
      args: longRunningNodeArgs(),
      command: process.execPath,
      commandPreview: "node long-running",
      maxRunning: 3,
      namespace
    });
  }

  try {
    assert.equal(start(namespaceOne).ok, true);
    assert.equal(start(namespaceOne).ok, true);
    assert.equal(start(namespaceOne).ok, true);
    assert.equal(runningTerminalCount({ namespacePrefix: namespaceOne }), 3);

    const blockedInSameNamespace = start(namespaceOne);
    assert.equal(blockedInSameNamespace.ok, false);
    assert.equal(blockedInSameNamespace.code, "terminal_limit");

    const allowedInAnotherNamespace = start(namespaceTwo);
    assert.equal(allowedInAnotherNamespace.ok, true);
    assert.equal(runningTerminalCount({ namespacePrefix: namespaceTwo }), 1);
  } finally {
    await closeTerminalSessionsForNamespacePrefix(prefix);
  }
});

test("terminal sessions stream PTY output to subscribers", async () => {
  const namespace = `terminal-stream-test-${crypto.randomUUID()}`;
  const session = startTerminalSession({
    args: [
      "-e",
      "process.stdin.on('data', (chunk) => process.stdout.write(`echo:${chunk}`)); process.stdin.resume();"
    ],
    command: process.execPath,
    commandPreview: "node echo",
    namespace
  });
  const messages = [];

  try {
    const subscription = subscribeTerminalSession(session.id, (message) => {
      messages.push(message);
    }, {
      namespace
    });
    assert.equal(subscription.ok, true);

    writeTerminalSession(session.id, "hello\n", {
      namespace
    });

    await assert.doesNotReject(waitFor(() => messages.some((message) =>
      message.type === "output" && String(message.chunk || "").includes("echo:hello")
    )));
    subscription.unsubscribe();
  } finally {
    await closeTerminalSessionsForNamespacePrefix(namespace);
  }
});

test("terminal namespace operations and renewal freeze are atomic", () => {
  const namespace = `terminal-operation-test-${crypto.randomUUID()}`;
  const owner = `renewal:${crypto.randomUUID()}`;
  const operation = beginTerminalNamespaceOperation(namespace);
  assert.equal(operation.ok, true);
  assert.deepEqual(freezeTerminalNamespaceAdmission(namespace, { owner }), {
    code: "terminal_admission_busy",
    error: "A terminal operation is still finishing.",
    ok: false
  });

  operation.release();
  operation.release();
  assert.equal(freezeTerminalNamespaceAdmission(namespace, { owner }).ok, true);
  assert.deepEqual(beginTerminalNamespaceOperation(namespace), {
    code: "terminal_admission_frozen",
    error: "Terminal input is temporarily unavailable.",
    ok: false
  });
  assert.equal(thawTerminalNamespaceAdmission(namespace, { owner }).ok, true);
});

test("a frozen terminal namespace rejects input and close awaits process exit", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-terminal-freeze-"));
  const sentinelPath = path.join(root, "sentinel.txt");
  const namespace = `terminal-freeze-test-${crypto.randomUUID()}`;
  const owner = `renewal:${crypto.randomUUID()}`;
  const session = startTerminalSession({
    args: [
      "-e",
      [
        "const fs = require('node:fs');",
        "const sentinel = process.argv[1];",
        "console.log(`READY:${process.pid}`);",
        "process.stdin.on('data', (chunk) => fs.appendFileSync(sentinel, chunk));",
        "process.stdin.resume();",
        "setInterval(() => {}, 1000);"
      ].join(" "),
      sentinelPath
    ],
    command: process.execPath,
    commandPreview: "node terminal freeze sentinel",
    namespace
  });

  try {
    await waitFor(() => /READY:\d+/u.test(readTerminalSession(session.id, { namespace }).output));
    const pid = Number(/READY:(\d+)/u.exec(
      readTerminalSession(session.id, { namespace }).output
    )?.[1]);
    assert.ok(Number.isSafeInteger(pid) && pid > 1);

    assert.equal(writeTerminalSession(session.id, "before\n", { namespace }).ok, true);
    await waitFor(() => existsSync(sentinelPath) && readFileSync(sentinelPath, "utf8") === "before\n");

    assert.deepEqual(freezeTerminalNamespaceAdmission(namespace, {
      code: "vibe64_session_renewal_quiesced",
      error: "Session renewal has frozen terminal input.",
      owner
    }), {
      frozen: true,
      namespace,
      ok: true,
      owner
    });
    assert.deepEqual(writeTerminalSession(session.id, "after\n", { namespace }), {
      code: "vibe64_session_renewal_quiesced",
      error: "Session renewal has frozen terminal input.",
      ok: false
    });
    assert.deepEqual(startTerminalSession({
      args: longRunningNodeArgs(),
      command: process.execPath,
      commandPreview: "node rejected after freeze",
      namespace
    }), {
      code: "vibe64_session_renewal_quiesced",
      error: "Session renewal has frozen terminal input.",
      ok: false
    });

    assert.deepEqual(await closeTerminalSessionsForNamespace(namespace), {
      closed: 1,
      ok: true
    });
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(readFileSync(sentinelPath, "utf8"), "before\n");
  } finally {
    thawTerminalNamespaceAdmission(namespace, { owner });
    await closeTerminalSessionsForNamespacePrefix(namespace);
    await rm(root, { force: true, recursive: true });
  }
});

test("bulk shutdown stops terminals across namespaces concurrently and idempotently", async () => {
  const namespacePrefix = `terminal-concurrent-close-${crypto.randomUUID()}`;
  const stopStarts = [];
  let releaseHeldStop = () => null;
  const heldStop = new Promise((resolve) => {
    releaseHeldStop = resolve;
  });
  const specifications = [{
    label: "held",
    namespace: `${namespacePrefix}:one`
  }, {
    label: "same-namespace",
    namespace: `${namespacePrefix}:one`
  }, {
    label: "other-namespace",
    namespace: `${namespacePrefix}:two`
  }];
  const sessions = specifications.map(({ label, namespace }) => startTerminalSession({
    args: [
      "-e",
      `console.log('PID:${label}:' + process.pid); process.stdin.resume(); setInterval(() => {}, 1000);`
    ],
    command: process.execPath,
    commandPreview: `node concurrent close ${label}`,
    namespace,
    async onStop() {
      stopStarts.push(label);
      if (label === "held") {
        await heldStop;
      }
    }
  }));
  const closing = [];

  try {
    await Promise.all(sessions.map(async (session, index) => {
      const { label, namespace } = specifications[index];
      await waitFor(() => readTerminalSession(session.id, { namespace }).output.includes(
        `PID:${label}:`
      ));
    }));
    const pids = sessions.map((session, index) => {
      const { label, namespace } = specifications[index];
      return Number(new RegExp(`PID:${label}:(\\d+)`, "u").exec(
        readTerminalSession(session.id, { namespace }).output
      )?.[1]);
    });
    assert.equal(pids.every((pid) => Number.isSafeInteger(pid) && pid > 1), true);

    let bulkCloseSettled = false;
    closing.push(closeTerminalSessionsForNamespacePrefix(namespacePrefix).finally(() => {
      bulkCloseSettled = true;
    }));
    closing.push(closeTerminalSessionsForNamespacePrefix(namespacePrefix));
    await waitFor(() => stopStarts.length === specifications.length);

    assert.deepEqual([...stopStarts].sort(), specifications.map(({ label }) => label).sort());
    await waitFor(() => pids.every((pid) => !processIsAlive(pid)), {
      timeoutMs: 2500
    });
    assert.equal(bulkCloseSettled, false);

    releaseHeldStop();
    const results = await Promise.all(closing);
    assert.deepEqual(results, [{
      closed: 3,
      ok: true
    }, {
      closed: 3,
      ok: true
    }]);
    assert.equal(pids.every((pid) => !processIsAlive(pid)), true);
    assert.equal(sessions.every((session, index) => readTerminalSession(
      session.id,
      { namespace: specifications[index].namespace }
    ).ok === false), true);
  } finally {
    releaseHeldStop();
    await Promise.allSettled(closing);
    await closeTerminalSessionsForNamespacePrefix(namespacePrefix);
  }
});

// Each of these holds a close open past the former five-second deadline, a wait of real time that none of them can
// shorten (see their fixed-wait notes): the suite starts the three together, so the file pays the window once.
describe("a held close stays pending past the former five-second deadline", { concurrency: true }, () => {
  test("terminal close stops its process tree but stays pending until stop cleanup completes", async () => {
    const namespace = `terminal-stop-cleanup-${crypto.randomUUID()}`;
    let releaseStopHook = () => null;
    const heldStopHook = new Promise((resolve) => {
      releaseStopHook = resolve;
    });
    const session = startTerminalSession({
      args: [
        "-lc",
        `"${process.execPath}" -e 'process.stdin.resume(); setInterval(() => {}, 1000);' & ` +
          "child=$!; printf 'SHELL:%s CHILD:%s\\n' \"$$\" \"$child\"; wait \"$child\""
      ],
      command: "bash",
      commandPreview: "bash with held stop hook",
      namespace,
      async onStop() {
        await heldStopHook;
      }
    });

    try {
      await waitFor(() => /SHELL:\d+ CHILD:\d+/u.test(
        readTerminalSession(session.id, { namespace }).output
      ), { describe: () => JSON.stringify(readTerminalSession(session.id, { namespace })) });
      const processIds = /SHELL:(\d+) CHILD:(\d+)/u.exec(
        readTerminalSession(session.id, { namespace }).output
      ).slice(1).map(Number);
      let settled = false;
      const closing = closeTerminalSession(session.id, { namespace }).finally(() => { settled = true; });
      const concurrentClose = closeTerminalSession(session.id, { namespace });
      await waitFor(() => processIds.every((pid) => !processIsAlive(pid)));
      // Exceed the former five-second deadline while required cleanup is held.
      // jskit-test: fixed-wait - the window, past the former five-second close deadline, in which the held close must stay pending: the close's process-group drain (terminalSessionLifecycle.js beginTerminalScopeDrain, whose waitForProcessGroupEmpty in detached.js polls the real group every 25 ms) has no event or state saying it has ended and the close now waits only for its hook, and mock timers enabled before then would stall that drain; exposed (session.scopeDrainCompletion, read through readTerminalSession or an event), a test could move a mock clock past five seconds instead of waiting them
      await new Promise((resolve) => setTimeout(resolve, 5200));
      assert.equal(settled, false);
      const pending = readTerminalSession(session.id, { namespace });
      assert.equal(pending.status, "closing");
      assert.equal(pending.closeError, "");
      assert.equal(runningTerminalCount({ namespace }), 1);

      releaseStopHook();
      assert.deepEqual(await closing, { closed: true, ok: true });
      assert.deepEqual(await concurrentClose, { closed: true, ok: true });
    } finally {
      releaseStopHook();
      await closeTerminalSessionsForNamespacePrefix(namespace).catch(() => null);
    }
  });

  test("terminal close stays pending until finalization completes, with no elapsed-time failure", async () => {
    const namespace = `terminal-close-cleanup-${crypto.randomUUID()}`;
    let releaseCloseHook = () => null;
    const heldCloseHook = new Promise((resolve) => {
      releaseCloseHook = resolve;
    });
    const session = startTerminalSession({
      args: [
        "-e",
        "console.log(`PID:${process.pid}`); process.stdin.resume(); setInterval(() => {}, 1000);"
      ],
      command: process.execPath,
      commandPreview: "node held close hook",
      namespace,
      async onClose() {
        await heldCloseHook;
      }
    });

    try {
      await waitFor(() => /PID:\d+/u.test(readTerminalSession(session.id, { namespace }).output));
      const pid = Number(/PID:(\d+)/u.exec(readTerminalSession(session.id, { namespace }).output)?.[1]);

      let settled = false;
      const closing = closeTerminalSession(session.id, { namespace }).finally(() => { settled = true; });
      await waitFor(() => !processIsAlive(pid));
      // jskit-test: fixed-wait - the window, past the former five-second close deadline, in which the held close must stay pending: the close's process-group drain (terminalSessionLifecycle.js beginTerminalScopeDrain, whose waitForProcessGroupEmpty in detached.js polls the real group every 25 ms) has no event or state saying it has ended and the close now waits only for its hook, and mock timers enabled before then would stall that drain; exposed (session.scopeDrainCompletion, read through readTerminalSession or an event), a test could move a mock clock past five seconds instead of waiting them
      await new Promise((resolve) => setTimeout(resolve, 5200));
      assert.equal(settled, false);
      const pending = readTerminalSession(session.id, { namespace });
      assert.equal(pending.status, "closing");
      assert.equal(pending.closeError, "");
      assert.equal(runningTerminalCount({ namespace }), 1);

      releaseCloseHook();
      assert.deepEqual(await closing, { closed: true, ok: true });
    } finally {
      releaseCloseHook();
      await closeTerminalSessionsForNamespacePrefix(namespace).catch(() => null);
    }
  });

  test("terminal sessions report exited after close hooks finish", async () => {
    const namespace = `terminal-close-hook-test-${crypto.randomUUID()}`;
    let finishCloseHook;
    const closeHookFinished = new Promise((resolve) => {
      finishCloseHook = resolve;
    });
    const messages = [];

    const session = startTerminalSession({
      args: [
        "-e",
        "setTimeout(() => process.exit(0), 50);"
      ],
      command: process.execPath,
      commandPreview: "node delayed exit",
      namespace,
      onClose: async () => {
        await closeHookFinished;
      }
    });

    try {
      const subscription = subscribeTerminalSession(session.id, (message) => {
        messages.push(message);
      }, {
        namespace
      });
      assert.equal(subscription.ok, true);

      await waitFor(() => messages.some((message) =>
        message.type === "status" && message.status === "closing"
      ));
      assert.equal(readTerminalSession(session.id, { namespace }).status, "closing");
      assert.equal(messages.some((message) => message.type === "status" && message.status === "exited"), false);

      // jskit-test: fixed-wait - the window, past the former five-second close deadline, in which the held close hook must report no exit or error: the close's process-group drain (terminalSessionLifecycle.js beginTerminalScopeDrain, whose waitForProcessGroupEmpty in detached.js polls the real group every 25 ms) has no event or state saying it has ended and the close now waits only for its hook, and mock timers enabled before then would stall that drain; exposed (session.scopeDrainCompletion, read through readTerminalSession or an event), a test could move a mock clock past five seconds instead of waiting them
      await new Promise((resolve) => setTimeout(resolve, 5200));
      assert.equal(readTerminalSession(session.id, { namespace }).status, "closing");
      assert.equal(messages.some((message) => message.type === "error" || message.status === "exited"), false);
      finishCloseHook();

      await waitFor(() => messages.some((message) =>
        message.type === "status" && message.status === "exited"
      ));
      assert.equal(readTerminalSession(session.id, { namespace }).status, "exited");
      subscription.unsubscribe();
    } finally {
      finishCloseHook();
      await closeTerminalSessionsForNamespacePrefix(namespace);
    }
  });
});

test("terminal close escalates signals when the child ignores graceful termination", async () => {
  const namespace = `terminal-resistant-child-${crypto.randomUUID()}`;
  const session = startTerminalSession({
    args: ["-e", "process.on('SIGHUP', () => {}); process.on('SIGTERM', () => {}); console.log(`PID:${process.pid}`); setInterval(() => {}, 1000);"],
    command: process.execPath,
    namespace
  });
  try {
    await waitFor(() => /PID:\d+/u.test(readTerminalSession(session.id, { namespace }).output));
    const pid = Number(/PID:(\d+)/u.exec(readTerminalSession(session.id, { namespace }).output)[1]);
    assert.deepEqual(await closeTerminalSession(session.id, { namespace }), { closed: true, ok: true });
    assert.equal(processIsAlive(pid), false);
    assert.equal(readTerminalSession(session.id, { namespace }).ok, false);
  } finally {
    await closeTerminalSessionsForNamespacePrefix(namespace);
  }
});

test("a stop's drain SIGKILLs at once the terminals still running, and leaves an exited terminal's process group alone", async () => {
  const prefix = `terminal-drain-kill-${crypto.randomUUID()}`;
  const stubborn = startTerminalSession({
    args: ["-e", "process.on('SIGHUP', () => {}); process.on('SIGTERM', () => {}); console.log(`PID:${process.pid}`); setInterval(() => {}, 1000);"],
    command: process.execPath,
    namespace: `${prefix}-stubborn`
  });
  // An exited terminal's group id may belong to another process group by now: it must never be signalled.
  const exited = startTerminalSession({ args: ["-e", "console.log('done')"], command: process.execPath, namespace: `${prefix}-exited` });
  try {
    await waitFor(() => /PID:\d+/u.test(readTerminalSession(stubborn.id, { namespace: `${prefix}-stubborn` }).output));
    await waitFor(() => readTerminalSession(exited.id, { namespace: `${prefix}-exited` }).status === "exited");
    const pid = Number(/PID:(\d+)/u.exec(readTerminalSession(stubborn.id, { namespace: `${prefix}-stubborn` }).output)[1]);
    assert.equal(killTerminalSessionsForNamespacePrefix(prefix), 1, "only the running terminal is signalled");
    await waitFor(() => !processIsAlive(pid));
  } finally {
    await closeTerminalSessionsForNamespacePrefix(prefix);
  }
});

test("terminal close kills the child and reports a rejected stop hook", async () => {
  const namespace = `terminal-stop-rejection-${crypto.randomUUID()}`;
  const session = startTerminalSession({
    args: [
      "-e",
      "console.log(`PID:${process.pid}`); process.stdin.resume(); setInterval(() => {}, 1000);"
    ],
    command: process.execPath,
    commandPreview: "node rejected stop hook",
    namespace,
    async onStop() {
      throw new Error("stop cleanup rejected");
    }
  });

  try {
    await waitFor(() => /PID:\d+/u.test(readTerminalSession(session.id, { namespace }).output));
    const pid = Number(/PID:(\d+)/u.exec(readTerminalSession(session.id, { namespace }).output)?.[1]);

    assert.deepEqual(await closeTerminalSession(session.id, {
      namespace
    }), {
      closed: true,
      cleanupErrors: ["stop cleanup rejected"],
      ok: true
    });
    assert.equal(processIsAlive(pid), false);
  } finally {
    await closeTerminalSessionsForNamespacePrefix(namespace).catch(() => null);
  }
});

test("terminal sessions record input and output byte activity", async () => {
  const namespace = `terminal-activity-test-${crypto.randomUUID()}`;
  const session = startTerminalSession({
    args: [
      "-e",
      "process.stdin.on('data', (chunk) => process.stdout.write(`echo:${chunk}`)); process.stdin.resume();"
    ],
    command: process.execPath,
    commandPreview: "node echo",
    namespace
  });
  const messages = [];

  try {
    assert.equal(session.inputVersion, 0);
    assert.equal(session.outputVersion, 0);
    assert.equal(session.lastInputAt, "");
    assert.equal(session.lastOutputAt, "");

    const subscription = subscribeTerminalSession(session.id, (message) => {
      messages.push(message);
    }, {
      namespace
    });
    assert.equal(subscription.ok, true);

    const written = writeTerminalSession(session.id, "hello\n", {
      namespace
    });
    assert.equal(written.inputVersion, 1);
    assert.ok(Date.parse(written.lastInputAt));
    assert.equal(written.lastInputBytes, Buffer.byteLength("hello\n"));

    await waitFor(() => readTerminalSession(session.id, { namespace }).output.includes("echo:hello"));
    const snapshot = readTerminalSession(session.id, { namespace });
    assert.ok(Date.parse(snapshot.lastOutputAt));
    assert.ok(snapshot.lastOutputBytes > 0);
    assert.ok(snapshot.outputVersion > 0);
    assert.equal(messages.some((message) => message.type === "input"), false);
    assert.ok(messages.some((message) =>
      message.type === "output" &&
      message.outputVersion > 0 &&
      Date.parse(message.lastOutputAt)
    ));
    subscription.unsubscribe();
  } finally {
    await closeTerminalSessionsForNamespacePrefix(namespace);
  }
});

test("terminal sessions close detached terminals after the idle threshold", async () => {
  const namespace = `terminal-detached-cleanup-test-${crypto.randomUUID()}`;
  const startedAt = Date.now();
  const session = startTerminalSession({
    args: longRunningNodeArgs(),
    command: process.execPath,
    commandPreview: "node detached",
    detachedIdleTimeoutMs: 400,
    namespace
  });

  try {
    assert.equal(readTerminalSession(session.id, { namespace }).ok, true);

    await waitFor(() => readTerminalSession(session.id, { namespace }).ok === false);
    // Its idle time counts from its start, so it closed no sooner than its 400 ms threshold after that.
    const closedAfterMs = Date.now() - startedAt;
    assert.ok(closedAfterMs >= 400, `the detached terminal closed ${closedAfterMs} ms after it started`);
  } finally {
    await closeTerminalSessionsForNamespacePrefix(namespace);
  }
});

test("terminal sessions do not close subscribed terminals during detached cleanup", async () => {
  const namespace = `terminal-detached-subscribed-test-${crypto.randomUUID()}`;
  const session = startTerminalSession({
    args: longRunningNodeArgs(),
    command: process.execPath,
    commandPreview: "node subscribed",
    detachedIdleTimeoutMs: 25,
    namespace
  });

  try {
    const subscription = subscribeTerminalSession(session.id, () => null, {
      namespace
    });
    assert.equal(subscription.ok, true);

    // An unsubscribed terminal beside it, idle past its threshold as well: the cleanup that closes it goes through
    // every detached terminal of the namespace, the subscribed one included.
    const sentinel = startTerminalSession({
      args: longRunningNodeArgs(),
      command: process.execPath,
      commandPreview: "node unsubscribed",
      detachedIdleTimeoutMs: 25,
      namespace
    });
    await waitFor(() => readTerminalSession(sentinel.id, { namespace }).ok === false);
    const subscribed = readTerminalSession(session.id, { namespace });
    assert.equal(subscribed.ok, true);
    assert.equal(subscribed.status, "running");
    subscription.unsubscribe();
    await waitFor(() => readTerminalSession(session.id, { namespace }).ok === false);
  } finally {
    await closeTerminalSessionsForNamespacePrefix(namespace);
  }
});

// A terminal started without detachedIdleTimeoutMs (a Preview's or a service's) never opted in: the idle cleanup that
// closes an opted-in terminal beside it, going through every detached terminal of the namespace, leaves it running.
test("terminal sessions schedule detached idle cleanup only for opted-in terminals", async () => {
  const namespace = `terminal-detached-scheduled-test-${crypto.randomUUID()}`;
  const optedOut = startTerminalSession({
    args: longRunningNodeArgs(),
    command: process.execPath,
    commandPreview: "node without idle cleanup",
    namespace
  });
  const session = startTerminalSession({
    args: longRunningNodeArgs(),
    command: process.execPath,
    commandPreview: "node scheduled cleanup",
    detachedIdleTimeoutMs: 25,
    namespace
  });

  try {
    await waitFor(() => readTerminalSession(session.id, { namespace }).ok === false);
    const kept = readTerminalSession(optedOut.id, { namespace });
    assert.equal(kept.ok, true);
    assert.equal(kept.status, "running");
  } finally {
    await closeTerminalSessionsForNamespacePrefix(namespace);
  }
});

test("terminal sessions prune exited records after detached idle cleanup", async () => {
  const namespace = `terminal-detached-exited-test-${crypto.randomUUID()}`;
  let markExited = () => null;
  const exited = new Promise((resolve) => {
    markExited = resolve;
  });
  const session = startTerminalSession({
    args: ["-e", ""],
    command: process.execPath,
    commandPreview: "node exits",
    detachedIdleTimeoutMs: 100,
    namespace
  });
  const subscription = subscribeTerminalSession(session.id, (message) => {
    if (message.type === "status" && message.status === "exited") {
      markExited();
    }
  }, {
    namespace
  });
  let unsubscribe = subscription.unsubscribe;

  try {
    assert.equal(subscription.ok, true);
    await exited;
    assert.equal(readTerminalSession(session.id, { namespace }).status, "exited");

    unsubscribe();
    unsubscribe = () => null;
    await waitFor(() => readTerminalSession(session.id, { namespace }).ok === false);
  } finally {
    unsubscribe();
    await closeTerminalSessionsForNamespacePrefix(namespace);
  }
});

// node-pty as the terminal engine loads it, so a test can hand one terminal a kill that fails, as a real one's can.
const nodePty = createRequire(new URL("../../packages/vibe64-execution/src/server/engines/terminalSessions.js",
  import.meta.url))("node-pty");

// Idle cleanup runs from a timer, with nobody to catch what it throws: a close that failed there was an unhandled
// rejection, which ends the editor, and the namespace's later idle terminals stayed open.
test("a detached terminal whose idle close fails reports it, and the cleanup still closes the namespace's other idle terminals", async () => {
  const namespace = `terminal-detached-close-failure-${crypto.randomUUID()}`;
  const unhandled = [];
  let sawUnhandled = () => null;
  const unhandledSeen = new Promise((resolve) => {
    sawUnhandled = resolve;
  });
  const onUnhandled = (reason) => {
    unhandled.push(String(reason?.message || reason));
    sawUnhandled();
  };
  let secondEnded = () => null;
  const secondExited = new Promise((resolve) => {
    secondEnded = resolve;
  });
  const spawnTerminal = nodePty.spawn;
  let refusing = null;
  process.on("unhandledRejection", onUnhandled);
  nodePty.spawn = (...spawnArgs) => {
    refusing = spawnTerminal(...spawnArgs);
    refusing.kill = () => {
      throw Object.assign(new Error("this terminal refused its kill"), { code: "EPERM" });
    };
    return refusing;
  };
  let first;
  try {
    first = startTerminalSession({
      args: longRunningNodeArgs(),
      command: process.execPath,
      commandPreview: "node refuses its kill",
      detachedIdleTimeoutMs: 50,
      namespace
    });
  } finally {
    nodePty.spawn = spawnTerminal;
  }
  const second = startTerminalSession({
    args: longRunningNodeArgs(),
    command: process.execPath,
    commandPreview: "node closes",
    detachedIdleTimeoutMs: 50,
    namespace,
    onClose: () => secondEnded()
  });

  try {
    await Promise.race([secondExited, unhandledSeen]);
    assert.deepEqual(unhandled, [], "a failed idle close rejected with nothing to catch it");
    await waitFor(() => readTerminalSession(second.id, { namespace }).ok === false);
    const failed = readTerminalSession(first.id, { namespace });
    assert.equal(failed.ok, true, "the terminal that did not close cleanly stays listed");
    assert.match(failed.closeError, /this terminal refused its kill/u);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    if (refusing) delete refusing.kill;
    await closeTerminalSessionsForNamespacePrefix(namespace);
  }
});

test("terminal session control helpers send exact text, narrow keys, and expose quiet state", async () => {
  const namespace = `terminal-control-test-${crypto.randomUUID()}`;
  const session = startTerminalSession({
    args: [
      "-e",
      "process.stdin.on('data', (chunk) => process.stdout.write(`echo:${chunk}`)); process.stdin.resume();"
    ],
    command: process.execPath,
    commandPreview: "node echo",
    namespace
  });

  try {
    assert.equal(terminalKeyInput("escape"), "\u001b");
    assert.equal(terminalKeyInput("ctrl_c"), "\u0003");
    assert.equal(terminalKeyInput("delete"), "");

    const written = await writeTerminalSessionText(session.id, "hello\n", {
      namespace
    });
    assert.equal(written.ok, true);
    assert.equal(written.inputVersion, 1);

    await waitFor(() => readTerminalSession(session.id, { namespace }).output.includes("echo:hello"));
    const snapshot = terminalSessionControlSnapshot(readTerminalSession(session.id, {
      namespace
    }));
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.lastMovementDirection, "output");
    assert.equal(terminalSessionContainsText(snapshot, "echo:hello").containsText, true);
    assert.equal(terminalSessionContainsText(snapshot, "missing").containsText, false);

    const keyWritten = writeTerminalSession(session.id, terminalKeyInput("enter"), {
      namespace
    });
    assert.equal(keyWritten.ok, true);
    assert.equal(keyWritten.inputVersion, 2);
  } finally {
    await closeTerminalSessionsForNamespacePrefix(namespace);
  }
});

test("terminal session text helper writes long text in one input write", async () => {
  const namespace = `terminal-single-write-test-${crypto.randomUUID()}`;
  const session = startTerminalSession({
    args: [
      "-e",
      [
        "process.stdin.setRawMode(true);",
        "let received = '';",
        "process.stdin.on('data', (chunk) => {",
        "  received += chunk.toString('utf8');",
        "  if (received.includes('\\n')) {",
        "    process.stdout.write(`received:${Buffer.byteLength(received, 'utf8')}`);",
        "  }",
        "});",
        "process.stdin.resume();"
      ].join(" ")
    ],
    command: process.execPath,
    commandPreview: "node raw echo",
    namespace
  });

  try {
    const text = `${"a".repeat(201)}\n`;
    const written = await writeTerminalSessionText(session.id, text, {
      namespace
    });
    assert.equal(written.ok, true);
    assert.equal(written.inputVersion, 1);

    await waitFor(() => readTerminalSession(session.id, {
      namespace
    }).output.includes("received:202"));
  } finally {
    await closeTerminalSessionsForNamespacePrefix(namespace);
  }
});

test("terminal movement state treats input and output as activity for quiet checks", () => {
  const now = Date.now();
  const oldTimestamp = new Date(now - 4000).toISOString();
  const freshTimestamp = new Date(now - 500).toISOString();

  const {
    idleForMs,
    lastMovementAt,
    lastMovementDirection,
    quiet,
    quietThresholdMs
  } = terminalSessionControlSnapshot({
    createdAt: oldTimestamp,
    lastInputAt: "",
    lastOutputAt: ""
  }, {
    now,
    quietThresholdMs: 3000
  });
  assert.deepEqual({
    idleForMs,
    lastMovementAt,
    lastMovementDirection,
    quiet,
    quietThresholdMs
  }, {
    idleForMs: 4000,
    lastMovementAt: oldTimestamp,
    lastMovementDirection: "created",
    quiet: true,
    quietThresholdMs: 3000
  });

  const activeState = terminalSessionControlSnapshot({
    createdAt: oldTimestamp,
    lastInputAt: freshTimestamp,
    lastOutputAt: oldTimestamp
  }, {
    now,
    quietThresholdMs: 3000
  });
  assert.equal(activeState.quiet, false);
  assert.equal(activeState.lastMovementDirection, "input");
});

test("terminal sessions resize the running PTY", async () => {
  const namespace = `terminal-resize-test-${crypto.randomUUID()}`;
  const session = startTerminalSession({
    args: [
      "-lc",
      "stty size; IFS= read -r _; stty size; sleep 1"
    ],
    command: "bash",
    commandPreview: "bash stty size",
    namespace
  });

  try {
    assert.equal(session.ok, true);
    await waitFor(() => /28\s+100/u.test(readTerminalSession(session.id, { namespace }).output));

    const resized = resizeTerminalSession(session.id, {
      cols: 123,
      rows: 41
    }, {
      namespace
    });
    assert.equal(resized.ok, true);
    assert.equal(resized.cols, 123);
    assert.equal(resized.rows, 41);

    writeTerminalSession(session.id, "\n", {
      namespace
    });

    await waitFor(() => /41\s+123/u.test(readTerminalSession(session.id, { namespace }).output));
  } finally {
    await closeTerminalSessionsForNamespacePrefix(namespace);
  }
});

test("terminal sessions can update metadata from output hooks", async () => {
  const namespace = `terminal-metadata-test-${crypto.randomUUID()}`;
  const messages = [];

  const session = startTerminalSession({
    args: [
      "-e",
      "setTimeout(() => { console.log('READY_MARKER'); setInterval(() => {}, 1000); }, 25);"
    ],
    command: process.execPath,
    commandPreview: "node ready marker",
    namespace,
    onOutput({ output, updateMetadata }) {
      if (String(output || "").includes("READY_MARKER")) {
        updateMetadata({
          ready: true
        });
      }
    }
  });

  try {
    const subscription = subscribeTerminalSession(session.id, (message) => {
      messages.push(message);
    }, {
      namespace
    });
    assert.equal(subscription.ok, true);

    await waitFor(() => messages.some((message) =>
      message.type === "metadata" && message.metadata?.ready === true
    ));
    assert.equal(readTerminalSession(session.id, { namespace }).metadata.ready, true);
    subscription.unsubscribe();
  } finally {
    await closeTerminalSessionsForNamespacePrefix(namespace);
  }
});

test("terminal sessions can stop a process without deleting its log", async () => {
  const namespace = `terminal-stop-test-${crypto.randomUUID()}`;
  const closeReasons = [];
  const messages = [];
  const stopReasons = [];

  const session = startTerminalSession({
    args: [
      "-e",
      "console.log('terminal log kept'); process.stdin.resume(); setInterval(() => {}, 1000);"
    ],
    command: process.execPath,
    commandPreview: "node stoppable",
    namespace,
    onClose: async ({ reason }) => {
      closeReasons.push(reason);
    },
    onStop: async ({ reason }) => {
      stopReasons.push(reason);
    }
  });

  try {
    const subscription = subscribeTerminalSession(session.id, (message) => {
      messages.push(message);
    }, {
      namespace
    });
    assert.equal(subscription.ok, true);

    await waitFor(() => readTerminalSession(session.id, { namespace }).output.includes("terminal log kept"));

    const stopping = stopTerminalSessionAndWait(session.id, { namespace });
    assert.equal(readTerminalSession(session.id, { namespace }).status, "closing");
    assert.equal(listTerminalSessions({ namespace }).some((item) => item.id === session.id), true);
    const stopped = await stopping;
    assert.equal(stopped.ok, true);

    await waitFor(() => stopReasons.includes("stop"));
    await waitFor(() => messages.some((message) =>
      message.type === "status" && message.status === "exited"
    ));
    assert.deepEqual(closeReasons, ["stop"]);

    const snapshot = readTerminalSession(session.id, { namespace });
    assert.equal(snapshot.status, "exited");
    assert.match(snapshot.output, /terminal log kept/u);
    subscription.unsubscribe();

    const closed = await closeTerminalSession(session.id, { namespace });
    assert.equal(closed.closed, true);
    assert.equal(readTerminalSession(session.id, { namespace }).ok, false);
  } finally {
    await closeTerminalSessionsForNamespacePrefix(namespace);
  }
});

test("awaited terminal stop proves exit and keeps the run log", async () => {
  const namespace = `terminal-awaited-stop-${crypto.randomUUID()}`;
  const session = startTerminalSession({
    args: ["-e", "console.log('awaited stop log'); process.stdin.resume(); setInterval(() => {}, 1000);"],
    command: process.execPath,
    commandPreview: "node awaited stop",
    namespace
  });
  try {
    await waitFor(() => readTerminalSession(session.id, { namespace }).output.includes("awaited stop log"));
    const stopped = await stopTerminalSessionAndWait(session.id, { namespace });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.status, "exited");
    assert.match(readTerminalSession(session.id, { namespace }).output, /awaited stop log/u);
  } finally {
    await closeTerminalSessionsForNamespacePrefix(namespace);
  }
});

test("awaited terminal stop returns only once the run's close hook has finished", async () => {
  const namespace = `terminal-awaited-stop-hook-${crypto.randomUUID()}`;
  let finishClose;
  let closeHookFinished = false;
  const closeHook = new Promise((resolve) => {
    finishClose = () => {
      closeHookFinished = true;
      resolve();
    };
  });
  const session = startTerminalSession({
    args: ["-e", "process.stdin.resume(); setInterval(() => {}, 1000);"],
    command: process.execPath,
    commandPreview: "node awaited stop with a slow close hook",
    namespace,
    onClose: () => closeHook
  });
  try {
    // Whether the close hook had finished when the stop returned: null until it returns.
    let returnedAfterCloseHook = null;
    const stopping = stopTerminalSessionAndWait(session.id, { namespace }).then((result) => {
      returnedAfterCloseHook = closeHookFinished;
      return result;
    });
    // The process exits and its group drains while the close hook still runs: the run is closing, the stop waits.
    await waitFor(() => {
      const current = readTerminalSession(session.id, { namespace });
      return current.exitCode !== null && current.exitCode !== undefined && current.status === "closing";
    });
    assert.equal(readTerminalSession(session.id, { namespace }).status, "closing");
    assert.equal(returnedAfterCloseHook, null);
    finishClose();
    const stopped = await stopping;
    assert.equal(returnedAfterCloseHook, true, "the stop returned only once its close hook had finished");
    assert.equal(stopped.ok, true);
    assert.equal(stopped.status, "exited");
  } finally {
    finishClose();
    await closeTerminalSessionsForNamespacePrefix(namespace);
  }
});

test("terminal sessions surface close hook failures", async () => {
  const namespace = `terminal-close-hook-failure-test-${crypto.randomUUID()}`;
  const messages = [];

  const session = startTerminalSession({
    args: [
      "-e",
      "setTimeout(() => process.exit(0), 50);"
    ],
    command: process.execPath,
    commandPreview: "node failed finalizer",
    namespace,
    onClose: async () => {
      throw new Error("adoption failed");
    }
  });

  try {
    const subscription = subscribeTerminalSession(session.id, (message) => {
      messages.push(message);
    }, {
      namespace
    });
    assert.equal(subscription.ok, true);

    await waitFor(() => messages.some((message) =>
      message.type === "error" && String(message.error || "").includes("adoption failed")
    ));
    await waitFor(() => messages.some((message) =>
      message.type === "status" &&
      message.status === "exited" &&
      String(message.closeError || "").includes("adoption failed")
    ));

    const snapshot = readTerminalSession(session.id, { namespace });
    assert.equal(snapshot.status, "exited");
    assert.match(snapshot.closeError, /adoption failed/);
    assert.match(snapshot.output, /Terminal finalization failed: adoption failed/);
    subscription.unsubscribe();
  } finally {
    await closeTerminalSessionsForNamespacePrefix(namespace);
  }
});

// describe(): what the timeout's error adds, so a run that times out says what it found instead.
function waitFor(predicate, { timeoutMs = 2000, intervalMs = 25, describe = () => "" } = {}) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer);
        const found = describe();
        reject(new Error(`Timed out waiting for terminal output.${found ? ` ${found}` : ""}`));
      }
    }, intervalMs);
  });
}

// A killed process nobody has reaped yet is a zombie, and has ended all the same (processEnded): an orphan waits for
// its init, and a host's may never reap one (12 Dec 2026: a host ran the tests under an init that reaps none, and a
// terminal's ended child stayed listed).
function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error?.code === "ESRCH") {
      return false;
    }
    throw error;
  }
  if (process.platform !== "linux") return true;
  try {
    return !processEnded(linuxProcessStat(readFileSync(`/proc/${pid}/stat`, "utf8")));
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}
