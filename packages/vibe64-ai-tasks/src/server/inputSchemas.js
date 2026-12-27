import { createSchema } from "json-rest-schema";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";

function validator(fields) {
  return deepFreeze({
    mode: "create",
    schema: createSchema({
      vibe64User: { additionalProperties: true, required: false, type: "object" },
      sessionId: { type: "string", noTrim: false, required: true, minLength: 1, maxLength: 200 },
      ...fields
    })
  });
}

// A task's id names its conversation, so it is one the conversation store keeps (sessionRecordFiles.js).
const taskId = { type: "string", noTrim: false, required: true, minLength: 1, maxLength: 128, pattern: "^[a-zA-Z0-9_-]+$" };

const aiTaskSessionInput = validator({});
const aiTaskStartInput = validator({
  kind: { type: "string", noTrim: false, required: true, minLength: 1, maxLength: 64 },
  input: { type: "object", required: false, additionalProperties: true },
  taskId: { ...taskId, required: false },
  // The press of an ended task's own button (See result): that task answers unless its kind has a newer problem.
  showEnded: { type: "boolean", required: false }
});
const aiTaskInput = validator({ taskId });
const aiTaskCheckInput = validator({
  taskId,
  reviewedConflictId: { type: "string", noTrim: false, required: false, maxLength: 200 },
  // Run a check that waits for the main chat's AI now, as the person chose.
  whileAiWorks: { type: "boolean", required: false }
});

export {
  aiTaskCheckInput,
  aiTaskInput,
  aiTaskSessionInput,
  aiTaskStartInput
};
