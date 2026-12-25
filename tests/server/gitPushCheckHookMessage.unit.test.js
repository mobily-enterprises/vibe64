import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { PUSH_CHECK_ENV, PUSH_CHECK_HOOKS_DIR } from "../../packages/vibe64-terminals/src/server/gitPushCheck.js";

// The pre-push hook of a push of the AI's: started without the push check's environment, it says what to do rather
// than a shell parameter error.

const run = promisify(execFile);
const HOOK = path.join(PUSH_CHECK_HOOKS_DIR, "pre-push");

test("the pre-push hook without its check's environment says to push through the session's git command", async () => {
  const names = [PUSH_CHECK_ENV.node, PUSH_CHECK_ENV.script];
  assert.deepEqual(names.map((name) => typeof name), ["string", "string"]);
  const present = { [names[0]]: process.execPath, [names[1]]: "/nonexistent-check" };
  for (const missing of names) {
    const env = { PATH: process.env.PATH, ...present };
    delete env[missing];
    await assert.rejects(run("/bin/sh", [HOOK, "origin", "url"], { env }), (error) => {
      assert.notEqual(error.code, 0);
      assert.match(error.stderr, /Vibe64's push check is not set up for this push; run git push through the session's git command/u);
      return true;
    }, missing);
  }
});
