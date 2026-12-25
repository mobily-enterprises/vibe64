import assert from "node:assert/strict";
import test from "node:test";
import { createRequestKinds } from "../../packages/vibe64-ai-tasks/src/server/kinds/request.js";

const [colleague] = createRequestKinds();

test("a Colleague request longer than 24,000 characters is refused with a reason, never cut short", async () => {
  await assert.rejects(
    colleague.problem({}, { message: `${"a".repeat(24_000)}b` }),
    error => error.status === 400 && error.code === "vibe64_ai_task_message_too_long" &&
      error.message === "The request is longer than 24,000 characters: shorten it or send the rest in the task's chat."
  );
});

test("a request of exactly 24,000 characters reaches the AI whole", async () => {
  const message = "a".repeat(24_000);
  const problem = await colleague.problem({}, { message: `  ${message}\n` });
  assert.equal(problem.facts.message, message);
  assert.equal(problem.opening, message);
});
