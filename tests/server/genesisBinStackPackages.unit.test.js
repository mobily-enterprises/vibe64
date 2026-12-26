import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const WRAPPER = fileURLToPath(new URL("../../packages/vibe64-genesis/bin/genesis", import.meta.url));

// The release build's "Preparing and verifying every Genesis language parser", 26 Dec 2026: Genesis 1.11 refuses
// --stack-package (and --root-mode) for `parsers` and `codex`, which work on no project, with
// "CLI_OPTION_NOT_APPLICABLE: Option --stack-package is not applicable to parsers", and Vibe64's wrapper added
// --stack-package genesis-stack to every command. It adds it only to commands that take it.
async function genesis(args, { cwd, env = {} }) {
  try {
    const { stdout, stderr } = await run(process.execPath, [WRAPPER, ...args], {
      cwd, env: { ...process.env, ...env }, timeout: 60_000, maxBuffer: 8 * 1024 * 1024
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: String(error.stdout || ""), stderr: String(error.stderr || "") };
  }
}

test("the genesis wrapper adds its Stack package only to commands that take one: parsers and codex run without it", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-genesis-bin-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const parsers = await genesis(["parsers", "list", "--directory", path.join(root, "parsers"), "--json"], { cwd: root });
  assert.doesNotMatch(parsers.stdout + parsers.stderr, /CLI_OPTION_NOT_APPLICABLE/u, parsers.stderr);
  assert.equal(parsers.code, 0, parsers.stderr);
  assert.ok(Array.isArray(JSON.parse(parsers.stdout).parsers ?? JSON.parse(parsers.stdout).languages ?? []), parsers.stdout);
  // `codex` installs Genesis's Codex plugin through the codex CLI, which this test machine needn't have: whatever it
  // answers, it is never the option refusal.
  const codex = await genesis(["codex", "--json"], { cwd: root, env: { PATH: path.dirname(process.execPath) } });
  assert.doesNotMatch(codex.stdout + codex.stderr, /CLI_OPTION_NOT_APPLICABLE/u, codex.stderr);
});
