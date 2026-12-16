import assert from "node:assert/strict";
import { execFile } from "node:child_process";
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
