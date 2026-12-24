import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("every workspace package declares what it imports and keeps its package contract", async () => {
  const result = await execFileAsync(process.execPath, ["tooling/verify-package-boundaries.mjs"], {
    cwd: ROOT_DIR
  }).catch((error) => error);

  assert.equal(result.code ?? 0, 0, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /^Verified \d+ workspace package contracts\.$/mu);
});

// A package ships more than src/: its bin/ commands (Node scripts without an extension too) and folders such as
// runtime/ are release entries, so an undeclared import there, or one that reaches into another package by a relative
// path, fails the check as it does in src/. A file that is not JavaScript (a shell script) is not read as one.
test("the package check reads every module a package ships, its bin commands and runtime folders included", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-package-boundaries-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const write = async (name, content, mode) => {
    const file = path.join(root, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
    if (mode) await chmod(file, mode);
  };
  await mkdir(path.join(root, "tooling"));
  await copyFile(path.join(ROOT_DIR, "tooling/verify-package-boundaries.mjs"), path.join(root, "tooling/verify-package-boundaries.mjs"));
  await write("package.json", JSON.stringify({ name: "fixture", workspaces: ["packages/*"], dependencies: { "@local/tool": "0.1.0" } }));
  await write("packages/tool/package.json", JSON.stringify({ name: "@local/tool", version: "0.1.0", private: true,
    description: "A fixture package.", jskit: {}, dependencies: { "declared-dep": "1.0.0" } }));
  await write("packages/tool/src/index.js", "import { value } from \"declared-dep\";\nexport { value };\n");
  await write("packages/tool/bin/tool", "#!/usr/bin/env node\nimport { run } from \"undeclared-bin-dep\";\nrun();\n", 0o755);
  await write("packages/tool/bin/setup", "#!/bin/sh\n# import config from \"shell-word\"\nexit 0\n", 0o755);
  await write("packages/tool/runtime/preload.mjs",
    "import { parse } from \"undeclared-runtime-dep\";\nimport { other } from \"../../other/index.js\";\nexport { other, parse };\n");

  const result = await execFileAsync(process.execPath, ["tooling/verify-package-boundaries.mjs"], { cwd: root }).catch((error) => error);

  assert.equal(result.code, 1, `${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /@local\/tool imports undeclared-bin-dep from packages\/tool\/bin\/tool but does not declare it/u);
  assert.match(result.stderr, /@local\/tool imports undeclared-runtime-dep from packages\/tool\/runtime\/preload\.mjs but does not declare it/u);
  assert.match(result.stderr, /packages\/tool\/runtime\/preload\.mjs imports \.\.\/\.\.\/other\/index\.js, outside @local\/tool/u);
  assert.doesNotMatch(result.stderr, /imports declared-dep |shell-word/u);
});
