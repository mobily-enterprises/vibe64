import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readSessionWorkOperationInput } from "../../packages/vibe64-terminals/src/server/sessionWorkOperations.js";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const child = path.join(repository, "packages/vibe64-terminals/src/server/sessionWorkOperationCommand.js");

// The files the session work child loads, as a loader hook reports them, for one request it refuses. Both module tests
// read the same list, so the child starts once for the file (its hooks folder is removed as soon as it ends).
let childModulesRun = null;
function childModules() {
  childModulesRun ??= startChildModules();
  return childModulesRun;
}

async function startChildModules() {
  const hooks = await mkdtemp(path.join(os.tmpdir(), "vibe64-child-modules-"));
  try {
    await writeFile(path.join(hooks, "hook.mjs"), `import { writeSync } from "node:fs";
export async function load(url, context, next) {
  if (url.startsWith("file:")) writeSync(2, "LOADED " + url + "\\n");
  return next(url, context);
}
`);
    await writeFile(path.join(hooks, "register.mjs"), `import { register } from "node:module";
register(${JSON.stringify(pathToFileURL(path.join(hooks, "hook.mjs")).href)});
`);
    const { code, stderr, stdout } = await new Promise((resolve, reject) => {
      const started = spawn(process.execPath, ["--import", path.join(hooks, "register.mjs"), child], {
        cwd: repository,
        stdio: ["pipe", "pipe", "pipe"]
      });
      let errors = "";
      let output = "";
      started.stderr.setEncoding("utf8").on("data", (chunk) => { errors += chunk; });
      started.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
      started.once("error", reject);
      started.once("close", (exitCode) => resolve({ code: exitCode, stderr: errors, stdout: output }));
      started.stdin.end(JSON.stringify({ operation: "no-such-operation" }));
    });
    assert.equal(code, 1);
    assert.equal(JSON.parse(stdout).error.code, "vibe64_session_work_operation_unsupported");
    return stderr.split("\n").filter((line) => line.startsWith("LOADED ")).map((line) => fileURLToPath(line.slice(7)));
  } finally {
    await rm(hooks, { force: true, recursive: true });
  }
}

test("the session work child loads the execution pieces its operations use, never the command gateway they do not call", async () => {
  const execution = (await childModules())
    .filter((file) => file.includes(`${path.sep}vibe64-execution${path.sep}`))
    .map((file) => path.relative(path.join(repository, "packages", "vibe64-execution", "src", "server"), file));
  assert.ok(execution.includes("gitTurnCheckpoint.js"), "the child loads the pieces it uses");
  assert.deepEqual(
    execution.filter((file) => file === "index.js" || file === "runVibe64Command.js"),
    [],
    `the child loaded ${execution.length} execution modules`
  );
});

// Every work read, update check and Save starts this child, and its imports are most of its start: measured on a test
// host, 72 ms of imports in a 106 ms start before its first Git command. A logger it never writes to (pino, through
// the Git invocation parser's module) and the kernel's whole server runtime (Bootstrap, events, action schemas, for the
// one error class it throws) are about half of them.
test("the session work child loads neither a logger nor the kernel's server runtime, only the kernel's errors", async () => {
  const modules = await childModules();
  const packageOf = (file) => /node_modules\/((?:@[^/]+\/)?[^/]+)/u.exec(file.split(path.sep).join("/"))?.[1] || "";
  const packages = new Set(modules.map(packageOf).filter(Boolean));
  for (const unused of ["pino", "thread-stream", "sonic-boom", "json-rest-schema"]) {
    assert.equal(packages.has(unused), false, `the child loads ${unused}`);
  }
  const kernel = modules.filter((file) => packageOf(file) === "@jskit-ai/kernel")
    .map((file) => file.split(`${path.sep}@jskit-ai${path.sep}kernel${path.sep}`)[1].split(path.sep).join("/"));
  assert.deepEqual(kernel.filter((file) => file !== "server/runtime/errors.js" && !file.startsWith("shared/")), [],
    "the child loads only the kernel's errors and shared helpers");
});

// The child's request arrives in pipe reads of up to 64 KiB, whose edges fall anywhere: a commit message, a path list or
// a file name with a character of several bytes split between two reads reaches its operation as it was sent. Each read
// was once decoded on its own, so the split character became two replacement characters.
test("the session work child reads its request whole, so a character split between two reads arrives intact", async () => {
  const message = `Rename caf\u00e9.txt to \u20ac-r\u00e9sum\u00e9.txt ${"\u{1F600}".repeat(3)}`;
  const bytes = Buffer.from(JSON.stringify({ input: { message }, operation: "save" }), "utf8");
  const split = bytes.indexOf(Buffer.from("\u20ac", "utf8")) + 1;
  const reads = Readable.from([bytes.subarray(0, split), bytes.subarray(split, split + 1), bytes.subarray(split + 1)]);
  assert.deepEqual(await readSessionWorkOperationInput(reads), { input: { message }, operation: "save" });
  await assert.rejects(readSessionWorkOperationInput(Readable.from([Buffer.alloc(1024 * 1024 + 1, 0x20)])),
    /Session repository operation input is too large\./u);
});
