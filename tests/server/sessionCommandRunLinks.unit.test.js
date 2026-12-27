import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import {
  commandRunnerSource,
  createCommandRun,
  readBoundedFile,
  waitForCommandResult
} from "../../packages/vibe64-terminals/src/server/agentSessionCommandRun.js";

const run = promisify(execFile);

// An agent's session command runs as the session and writes its output into its
// run folder, which the editor then reads and hands back to the agent as the
// command's answer. The command can put a link in its output's place; the
// editor must not read the file that link names (the editor-private state, or
// another project) into the agent's answer.
async function withCommandRun(command, callback) {
  const base = await mkdtemp(path.join(tmpdir(), "vibe64-command-run-"));
  try {
    const outside = path.join(base, "editor-private");
    await mkdir(outside);
    await writeFile(path.join(outside, "editor.key"), "SECRET editor key\n");
    const runner = path.join(base, "runner.sh");
    await writeFile(runner, commandRunnerSource(), { mode: 0o700 });
    const secret = path.join(outside, "editor.key");
    const commandRun = await createCommandRun(path.join(base, "wrappers"), "command-1", command(secret));
    // The runner exits with its command's code, which the result records.
    await run("bash", [runner], { env: { ...process.env, ...commandRun.env } }).catch((error) => {
      if (typeof error?.code !== "number") throw error;
    });
    return await callback(commandRun, secret);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("a command that puts a link in its output's place does not get the linked file back as its answer", async () => {
  await withCommandRun((secret) => `echo started; rm -f "$output_path"; ln -s ${JSON.stringify(secret)} "$output_path"`, async (commandRun) => {
    const answer = readBoundedFile(commandRun.outputPath);
    await assert.rejects(answer.then((output) => assert.fail(`answered ${JSON.stringify(output)}`)), (error) => {
      assert.doesNotMatch(String(error.message), /SECRET/u);
      assert.equal(error.code, "vibe64_path_link");
      return true;
    });
  });
});

test("a command that puts a link in its result's place does not get the editor to read the linked file", async () => {
  await withCommandRun(() => "true", async (commandRun, secret) => {
    // A process the command left running replaces the result the runner wrote.
    await rm(commandRun.resultPath);
    await symlink(secret, commandRun.resultPath);
    const result = waitForCommandResult(commandRun.resultPath, { timeoutMs: 2000 });
    await assert.rejects(result.then((text) => assert.fail(`read ${JSON.stringify(text)}`)), (error) => {
      assert.doesNotMatch(String(error.message), /SECRET/u);
      assert.equal(error.code, "vibe64_path_link");
      return true;
    });
  });
});

test("an ordinary command's output and result still read", async () => {
  await withCommandRun(() => "echo hello; exit 3", async (commandRun) => {
    assert.equal(await readBoundedFile(commandRun.outputPath), "hello\n");
    assert.equal(await waitForCommandResult(commandRun.resultPath, { timeoutMs: 2000 }), "3");
  });
});

// A command that replaces its shell (exec) would end the runner's shell before its exit trap could write the result,
// and its caller would wait out the command's whole time limit.
test("a command that replaces its shell with exec still answers its exit status", async () => {
  await withCommandRun(() => "echo before; exec sh -c 'echo after; exit 5'", async (commandRun) => {
    assert.equal(await waitForCommandResult(commandRun.resultPath, { timeoutMs: 2000 }), "5");
    assert.equal(await readBoundedFile(commandRun.outputPath), "before\nafter\n");
  });
});

// A command's output past the limit keeps its end, where a run's failures and last error are, and says what it left
// out: the answer is never the output's start passed off as all of it.
test("a command's output over the limit keeps its start and its end, and says how much it left out", async () => {
  await withCommandRun(
    () => "echo FIRST LINE; i=0; while [ $i -lt 400 ]; do echo filler line $i of a long run; i=$((i+1)); done; echo LAST: 3 tests failed",
    async (commandRun) => {
      const output = await readBoundedFile(commandRun.outputPath, 1024);
      assert.match(output, /^FIRST LINE\n/u);
      assert.match(output, /LAST: 3 tests failed\n$/u);
      const omitted = /\[(\d+) bytes of output left out here\]/u.exec(output);
      assert.ok(omitted, output);
      assert.ok(Number(omitted[1]) > 0);
      assert.ok(Buffer.byteLength(output) < 1024 + 200, `answered ${Buffer.byteLength(output)} bytes`);
    }
  );
});
