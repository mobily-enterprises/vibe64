import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runsWholeSuite } from "../../packages/vibe64-genesis/src/server/testFileRunners.js";
import { transcriptShellCommands } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverageReads.js";
import { createTurnShellRuns, wholeSuiteShellRun } from "../../packages/vibe64-terminals/src/server/wholeSuiteRuns.js";

// Tests run only at a plan's end: a turn that runs the whole suite in the shell during Implementation is found in its
// transcript, as the Stack's Verification command or a runner Vibe64 knows given no files of its own.

const VERIFY = { verification: [["npm", "run", "verify"]], scripts: { test: "vitest run", verify: "jskit verify" } };

test("a whole-suite run is the Stack's Verification command, or a known runner given no files", () => {
  const whole = [["npm", "run", "verify"], ["npm", "test"], ["npx", "vitest", "run"], ["vitest"], ["pytest"], ["python3", "-m", "pytest", "-q"],
    ["go", "test", "./..."], ["npx", "jest"], ["npx", "playwright", "test"], ["node", "--test"]];
  for (const argv of whole) assert.equal(runsWholeSuite(argv, VERIFY), true, argv.join(" "));
  const focused = [["npm", "test", "--", "tests/server/form.test.js"], ["npx", "vitest", "run", "tests/client/form.vitest.js"],
    ["pytest", "tests/test_threads.py"], ["node", "--test", "tests/a.test.js"], ["go", "test", "./threads"], ["git", "status"],
    ["npx", "eslint", "src"], ["npm", "run", "lint"]];
  for (const argv of focused) assert.equal(runsWholeSuite(argv, VERIFY), false, argv.join(" "));
});

test("a shell command line is read as the shell runs it: after cd, environment words and timeout, in any of its commands", () => {
  assert.equal(wholeSuiteShellRun("cd /work/shop && CI=1 timeout 600 npm run verify 2>&1 | tail -20", VERIFY), "npm run verify");
  assert.equal(wholeSuiteShellRun("npm test -- tests/server/form.test.js && npx eslint src", VERIFY), "");
  assert.equal(wholeSuiteShellRun("git status; npx vitest run", VERIFY), "npx vitest run");
  assert.equal(wholeSuiteShellRun("echo 'npm run verify'", VERIFY), "");
});

test("a whole-suite run is found behind timeout's options with their values, and inside a shell's -c script", () => {
  for (const line of ["timeout -s KILL 600 npm run verify", "timeout -k 5 600 npm run verify",
    "timeout --signal TERM --kill-after 5 --foreground 10m npm run verify", "timeout --kill-after=5 600 npm run verify"]) {
    assert.equal(wholeSuiteShellRun(line, VERIFY), "npm run verify", line);
  }
  assert.equal(wholeSuiteShellRun("timeout -k 5 600 npm test", VERIFY), "npm test");
  assert.equal(wholeSuiteShellRun("bash -lc 'npm run verify'", VERIFY), "npm run verify");
  assert.equal(wholeSuiteShellRun("cd /work/shop && sh -c \"CI=1 npx vitest run 2>&1 | tail\"", VERIFY), "npx vitest run");
  assert.equal(wholeSuiteShellRun("/bin/bash -o pipefail -c 'cd app && npm test'", VERIFY), "npm test");
  assert.equal(wholeSuiteShellRun("bash -lc 'npm test -- tests/server/form.test.js'", VERIFY), "", "a named file is an item's own check");
  assert.equal(wholeSuiteShellRun("bash scripts/run.sh -c 'npm test'", VERIFY), "", "-c after a script is the script's own");
});

test("a transcript's shell commands since a cursor: Claude Code's Bash calls and Codex's shell calls", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-whole-suite-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const claude = path.join(root, "claude.jsonl");
  const earlier = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Bash", input: { command: "npm run verify" } }] } });
  const later = JSON.stringify({ type: "assistant", cwd: "/work/shop", message: { content: [{ type: "tool_use", id: "b", name: "Bash", input: { command: "npx vitest run" } }] } });
  await writeFile(claude, `${earlier}\n${later}\n`);
  assert.deepEqual(await transcriptShellCommands(claude, Buffer.byteLength(earlier) + 1), [{ command: "npx vitest run", cwd: "/work/shop" }]);
  const codex = path.join(root, "codex.jsonl");
  await writeFile(codex, `${JSON.stringify({ payload: { type: "function_call", name: "exec_command", call_id: "c",
    arguments: JSON.stringify({ cmd: "pytest", workdir: "/work/shop" }) } })}\n`);
  assert.deepEqual(await transcriptShellCommands(codex, 0), [{ command: "pytest", cwd: "/work/shop" }]);
  assert.deepEqual(await transcriptShellCommands(path.join(root, "missing.jsonl"), 0), []);
});

// 26 Dec 2026, data pass: every plan outcome read each transcript's every shell command since the turn started again,
// from a copy kept in memory for up to 4096 transcripts (a Master pass's helpers' commands, megabytes each pass).
test("an outcome reads only the commands written since the last one, at 5 commands before it as at 500", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-whole-suite-outcomes-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const bash = (command) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "x", name: "Bash", input: { command } }] } }) + "\n";
  const evaluated = [];
  for (const before of [5, 500]) {
    const file = path.join(root, `helper-${before}.jsonl`);
    await writeFile(file, Array.from({ length: before }, (_, index) => bash(`npm test -- tests/server/item${index}.test.js`)).join(""));
    // Each command read against the Stack's Verification looks at this command's length once.
    let looks = 0;
    const argv = new Proxy(["npm", "run", "verify"], { get: (target, key) => {
      if (key === "length") looks += 1;
      return Reflect.get(target, key);
    } });
    const runs = createTurnShellRuns({}, {
      transcripts: async () => ({ main: [file], helpers: [] }),
      stack: async () => ({ verification: [{ argv }], scripts: {} })
    });
    const context = { session: { sessionId: "outcomes" } };
    assert.deepEqual(await runs.wholeSuiteRuns(context, {}), []);
    await appendFile(file, bash("npm run verify"));
    looks = 0;
    assert.deepEqual(await runs.wholeSuiteRuns(context, {}), ["npm run verify"]);
    evaluated.push(looks);
  }
  assert.equal(evaluated[0], evaluated[1], `commands read at the second outcome: ${evaluated.join(" → ")}`);
});
