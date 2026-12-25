// The connected-development examples say why they stop: a proof's FAIL line goes to stderr, the adapter names an
// unreadable sources file, and the CMake script keeps the build's output and refuses a missing compilation database.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

const examples = fileURLToPath(new URL("../../examples/connected-development/", import.meta.url));

test("every proof script writes its FAIL lines (and the output that follows them) to stderr", async () => {
  const stdout = [];
  for (const type of ["bundler", "composer", "npm", "pip"]) {
    const lines = (await readFile(path.join(examples, type, "prove.sh"), "utf8")).split("\n");
    lines.forEach((line, index) => {
      if (/\becho "FAIL:[^"]*"(?! >&2)/u.test(line)) stdout.push(`${type}/prove.sh:${index + 1}`);
      if (/echo "FAIL:[^"]*" >&2; (?:printf|cat|git status)\b[^;}]*(?<! >&2) ?;/u.test(line)) stdout.push(`${type}/prove.sh:${index + 1} (follow-on output)`);
    });
  }
  assert.deepEqual(stdout, []);
});

test("the adapter names the sources file it cannot read and exits 2, with no stack", async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "vibe64-adapter-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await assert.rejects(
    promisify(execFile)("node", [path.join(examples, "vibe64-adapter.mjs"), "locked", ".development/connected.json"], { cwd }),
    error => {
      assert.equal(error.code, 2);
      assert.match(error.stderr, /^connected locked: cannot read .*connected\.json: no such file; run this from the consuming checkout\n$/u);
      assert.doesNotMatch(error.stderr, /\n\s+at /u);
      return true;
    }
  );
});

test("the CMake verify phase keeps the build's output and refuses a missing compilation database in a sentence", async () => {
  const script = await readFile(path.join(examples, "custom-cmake/app/tooling/connected-cmake.sh"), "utf8");
  assert.doesNotMatch(script, /cmake --build [^\n]*>\s*\/dev\/null/u);
  assert.match(script, /\[\[ -f "\$build_dir\/compile_commands\.json" \]\] \|\| die "no compile_commands\.json in \$build_dir/u);
  assert.ok(script.indexOf("compile_commands.json\" ]] || die") < script.indexOf("python3 -I"));
});
