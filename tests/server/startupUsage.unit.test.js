import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

import { launcherArgumentsProblem } from "../../bin/run.js";

const PUBLIC_ROOT = path.resolve(import.meta.dirname, "../..");

function runBin(script, ...args) {
  return spawnSync(process.execPath, [path.join(PUBLIC_ROOT, "bin", script), ...args], {
    cwd: PUBLIC_ROOT,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME || "/tmp", NO_COLOR: "1" },
    timeout: 20_000
  });
}

test("vibe64 --help prints what it accepts and opens nothing", () => {
  for (const flag of ["--help", "-h"]) {
    const result = runBin("run.js", flag);
    assert.equal(result.status, 0, flag);
    assert.match(result.stdout, /^Usage:/u);
    assert.match(result.stdout, /--project <project folder>/u);
    assert.match(result.stdout, /spec \| timeline \| training/u);
    assert.doesNotMatch(result.stdout, /starting in a new terminal/u);
    assert.equal(result.stderr, "");
  }
});

test("a mistyped argument is refused in the person's own terminal with the usage, before any window opens", () => {
  const result = runBin("run.js", "--projet", "/tmp/app");
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "", "no terminal window was announced");
  assert.match(result.stderr, /^Unsupported Vibe64 startup argument: --projet\n\nUsage:/u);
  assert.doesNotMatch(result.stderr, /\n\s+at /u, "no stack");

  assert.equal(launcherArgumentsProblem(["/tmp/app", "--no-open"]), "");
  assert.equal(launcherArgumentsProblem([]), "");
  assert.match(launcherArgumentsProblem(["one", "two"]), /^Unsupported Vibe64 startup argument: two\n\nUsage:/u);
});

test("the server itself, given a mistyped argument, says which one and what is accepted, not a stack", () => {
  const result = runBin("server.js", "--projet");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^Unsupported Vibe64 startup argument: --projet\n\nUsage:/u);
  assert.doesNotMatch(result.stderr, /Failed to start Vibe64 server/u);
  assert.doesNotMatch(result.stderr, /\n\s+at /u, "no stack");
});
