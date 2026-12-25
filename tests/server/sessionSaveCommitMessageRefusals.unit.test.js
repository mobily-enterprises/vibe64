import assert from "node:assert/strict";
import test from "node:test";

import { sessionSaveStory } from "../../packages/vibe64-terminals/src/server/sessionSaveCommitMessage.js";

// The AI that recorded a refused body, and the person told why its message was set aside, read the one fault found:
// a tab in the body is no "blank line" problem.
test("a refused commit message body names its own fault", () => {
  const cases = [
    ["Fix the PATH\nSymptom: no blank line.", /blank line/u, /control|characters; at most/u],
    [`Fix the PATH\n\n${"x".repeat(6001)}`, /6001 characters; at most 6000/u, /control/u],
    ["Fix the PATH\n\nSymptom:\ta tab-indented snippet.", /control characters, such as tabs/u, /6000|blank line/u]
  ];
  for (const [message, expected, notExpected] of cases) {
    assert.throws(() => sessionSaveStory(message), (error) => {
      assert.equal(error.code, "vibe64_session_save_message_body_invalid");
      assert.match(error.fault, expected, `fault of ${JSON.stringify(message).slice(0, 60)}`);
      assert.match(error.message, expected, `message of ${JSON.stringify(message).slice(0, 60)}`);
      assert.doesNotMatch(error.fault, notExpected);
      return true;
    });
  }
});
