import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The Program's evidence is this repository's own tests: public builds, tests and explains itself without any host,
// so a test the Program names as proof is one a checkout of public has (23 Dec 2026 review: the voice Program cited a
// browser test that only a host's suite holds).
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TEST_FILE_NAME = /[\w.-]+\.(?:test\.js|vitest\.js|spec\.ts)\b/gu;

/** The files under `paths` in the tree, added to Git or not, but those Git ignores and those deleted from the tree. */
function treeFiles(root, env, ...paths) {
  return [...new Set(execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...paths],
    { cwd: root, encoding: "utf8", env }).split("\0").filter(Boolean))]
    .filter((file) => existsSync(path.join(root, file)));
}

/**
 * Each test file name a Program module under `root` names that no test file under `root/tests` is, as "file:line: name".
 * @param {string} root
 * @param {NodeJS.ProcessEnv} [env] Git's environment
 */
function missingProgramEvidence(root, env = process.env) {
  const tests = new Set(treeFiles(root, env, "tests").map((file) => path.posix.basename(file)));
  const programFiles = treeFiles(root, env, "genesis/program");
  assert.ok(programFiles.length > 0, "the Program is read");
  const missing = [];
  for (const file of programFiles) {
    readFileSync(path.join(root, file), "utf8").split("\n").forEach((line, index) => {
      for (const [name] of line.matchAll(TEST_FILE_NAME)) {
        if (!tests.has(name)) missing.push(`${file}:${index + 1}: ${name}`);
      }
    });
  }
  return missing;
}

test("every test file the Program names is one of this repository's tests", () => {
  assert.deepEqual(missingProgramEvidence(REPO_ROOT), []);
});

// 23 Dec 2026 review: the rule read Git's index alone, so a new test not added yet counted as missing, a new Program
// module not added yet was never read, and a test deleted from the tree still counted. It judges the tree it runs on,
// as every check does, the files Git ignores aside.
test("the rule judges the tree: tests and Program modules not added to Git count, deleted tests do not", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-program-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // The temporary repository's Git reads none of the account's or the machine's settings.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  execFileSync("git", ["init", "-q", root], { env });
  const write = async (file, text) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  };
  await write("tests/server/added.unit.test.js", "");
  await write("tests/server/gone.unit.test.js", "");
  await write("genesis/program/added.md", "Proof: `tests/server/added.unit.test.js`.\n");
  execFileSync("git", ["add", "--", "tests", "genesis"], { cwd: root, env });
  await rm(path.join(root, "tests/server/gone.unit.test.js"));
  await write("tests/server/new.unit.test.js", "");
  await write("genesis/program/new.md", "Proof: `tests/server/new.unit.test.js`.\n");
  await write("genesis/program/elsewhere.md", "Proof: `tests/server/hostOnly.unit.test.js` and `tests/server/gone.unit.test.js`.\n");
  await write("tests/server/ignored.unit.test.js", "");
  await write(".gitignore", "tests/server/ignored.unit.test.js\n");
  await write("genesis/program/ignoredProof.md", "Proof: `tests/server/ignored.unit.test.js`.\n");

  assert.deepEqual(missingProgramEvidence(root, env).sort(), [
    "genesis/program/elsewhere.md:1: gone.unit.test.js",
    "genesis/program/elsewhere.md:1: hostOnly.unit.test.js",
    "genesis/program/ignoredProof.md:1: ignored.unit.test.js"
  ]);
});
