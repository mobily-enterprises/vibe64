// 28 Dec 2026, the owner's simplification: a run's exit status is its result, and its output never changes it.
import assert from "node:assert/strict";
import test from "node:test";

import { judgeRun } from "../../packages/vibe64-terminals/src/server/runVerdict.js";

const FAILING = "✖ a refuses a blank name (1ms)\n✖ failing tests:\n\ntest at tests/a.test.js:3:1\n✖ a refuses a blank name (1ms)\nℹ tests 1\nℹ fail 1\n";
const PASSING = "✔ a refuses a blank name (1ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0\n";
const part = (exit, output, runner = "node --test", file = "tests/a.test.js") =>
  ({ runner, files: [file], exit, output, command: `${runner} ${file}` });

test("a run's exit status is its verdict, whatever its output says", () => {
  for (const runner of ["node --test", "jskit test", "vitest", "the project's own runner", "pytest"]) {
    for (const output of ["", PASSING, FAILING, "no report at all"]) {
      assert.deepEqual(judgeRun(part(0, output, runner), "green"), { ok: true, proven: true }, `${runner}: ${output}`);
      assert.deepEqual(judgeRun(part(1, output, runner), "green"),
        { ok: false, proven: true, refusal: { code: "not_green", reason: `${runner} tests/a.test.js exited 1` } }, `${runner}: ${output}`);
      assert.deepEqual(judgeRun(part(1, output, runner), "red"), { ok: true, proven: true }, `${runner}: ${output}`);
    }
  }
});

test("a run of several parts is green only when every part exited 0", () => {
  const parts = [part(0, PASSING), part(2, PASSING, "vitest", "tests/client/b.vitest.js")];
  assert.deepEqual(judgeRun({ parts }, "green"),
    { ok: false, proven: true, refusal: { code: "not_green", reason: "vitest tests/client/b.vitest.js exited 2" } });
  assert.deepEqual(judgeRun({ parts: [part(0, FAILING), part(0, "")] }, "green"), { ok: true, proven: true });
});
