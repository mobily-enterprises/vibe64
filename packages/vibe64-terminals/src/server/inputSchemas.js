import { createSchema } from "json-rest-schema";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";
import { assistantConversationGoalBodyValidator } from "@jskit-ai/assistant-runtime/server";
import { VIBE64_ASSISTANT_ENGINE_IDS, VIBE64_PROMPT_HINT_DRAFT_MAX_CHARACTERS } from "@local/vibe64-runtime/shared";
import { ASSISTANT_MODES } from "@local/vibe64-runtime/shared/assistantRouting";
import { PLAN_LIMIT } from "./assistantWorkPlanFiles.js";

const optionalText = {
  type: "string",
  noTrim: false,
  required: false
};

const requiredText = {
  ...optionalText,
  minLength: 1,
  required: true
};

const attachmentIdsField = {
  type: "array",
  items: {
    type: "string",
    noTrim: false
  },
  required: false
};

const sessionIdField = requiredText;
const vibe64UserField = {
  type: "object",
  additionalProperties: true,
  required: false
};

const agentAttachmentFields = {
  contentType: optionalText,
  fileName: requiredText,
  stream: {
    type: "none",
    required: true
  }
};

const outputTargetFields = {
  automatic: { type: "boolean", required: false },
  outputParameters: { type: "object", additionalProperties: true, required: false },
  forceRestart: {
    type: "boolean",
    required: false
  },
  outputTargetId: requiredText,
  originId: optionalText,
  // The run the start's view showed ("" for none): another one running is returned, not replaced.
  replacesTerminalSessionId: { ...optionalText, maxLength: 200 },
  // The page's name for this start: it answers within two seconds and the outputs read reports it (launchStarts).
  startId: { type: "string", maxLength: 100, pattern: /^[A-Za-z0-9_-]{8,100}$/u, required: false },
  vibe64User: {
    type: "object",
    additionalProperties: true,
    required: false
  }
};

function validator(fields) {
  return deepFreeze({
    schema: createSchema(fields),
    mode: "create"
  });
}

const agentAttachmentActionInputValidator = validator({
  ...agentAttachmentFields,
  sessionId: sessionIdField
});
// Each id, and at most 32 of them, is checked by the renewal itself (sessionAttachments.js renewalIds).
const agentAttachmentRenewActionInputValidator = validator({
  attachmentIds: { ...attachmentIdsField, required: true },
  sessionId: sessionIdField
});
const agentAttachmentDeleteActionInputValidator = validator({
  attachmentId: requiredText,
  sessionId: sessionIdField
});
const temporaryConversationListInputValidator = validator({ sessionId: sessionIdField });
const temporaryConversationPresentationField = { type: "object", additionalProperties: true, required: false };
const temporaryConversationRoutingField = {
  type: "object",
  required: false,
  schema: createSchema({
    mode: { type: "string", enum: [...ASSISTANT_MODES.filter(({ id }) => id !== "auto").map(({ id }) => id), "fix"], required: true },
    override: {
      type: "object",
      required: false,
      schema: createSchema({
        engineId: { type: "string", enum: Object.values(VIBE64_ASSISTANT_ENGINE_IDS), required: false },
        ...Object.fromEntries(["schema", "agentId", "modelProviderId", "modelId", "variantId", "catalogRevision"]
          .map((key) => [key, optionalText]))
      })
    }
  })
};
const temporaryConversationUpdateInputValidator = validator({
  conversationId: requiredText,
  sessionId: sessionIdField,
  assistantRouting: temporaryConversationRoutingField,
  agentSettings: { type: "object", additionalProperties: true, required: false },
  presentation: temporaryConversationPresentationField,
  attachmentIds: attachmentIdsField
});
const temporaryConversationCreateActionInputValidator = validator({
  includeRecentChatContext: { type: "boolean", required: false },
  assistantRouting: temporaryConversationRoutingField,
  conversationId: optionalText,
  presentation: temporaryConversationPresentationField,
  sessionId: sessionIdField,
  vibe64User: vibe64UserField
});
const temporaryConversationInputValidator = validator({
  conversationId: requiredText,
  sessionId: sessionIdField
});
const temporaryConversationReadInputValidator = validator({
  ...temporaryConversationInputValidator.schema.getFieldDefinitions(),
  beforeMessageId: optionalText,
  messageLimit: { type: "integer", min: 1, max: 12, required: false }
});
const temporaryConversationTurnActionInputValidator = validator({
  planRevision: optionalText,
  reviewAction: { type: "string", enum: ["retry"], required: false },
  submissionKind: { type: "string", enum: ["send", "steer"], required: false },
  agentSettings: {
    type: "object",
    additionalProperties: true,
    required: false
  },
  attachmentIds: attachmentIdsField,
  conversationId: requiredText,
  messageId: requiredText,
  displayMessage: optionalText,
  presentation: temporaryConversationPresentationField,
  message: requiredText,
  outputSchema: { type: "object", additionalProperties: true, required: false },
  promptLabel: optionalText,
  sessionId: sessionIdField,
  vibe64User: vibe64UserField
});
const temporaryConversationStopActionInputValidator = validator({
  conversationId: requiredText,
  runId: optionalText,
  sessionId: sessionIdField
});
const sessionPromptHintsActionInputValidator = validator({
  draft: {
    ...optionalText,
    // Schema lengths use UTF-16 units; normalization bounds Unicode characters.
    maxLength: VIBE64_PROMPT_HINT_DRAFT_MAX_CHARACTERS * 2
  },
  operationId: {
    type: "string",
    maxLength: 128,
    noTrim: false,
    pattern: /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u,
    required: true
  },
  originId: {
    type: "string",
    maxLength: 128,
    noTrim: false,
    required: false
  },
  sessionId: sessionIdField,
  vibe64User: vibe64UserField
});
const outputTargetInputValidator = validator(outputTargetFields);
const outputTargetActionInputValidator = validator({
  ...outputTargetFields,
  sessionId: sessionIdField
});
const openOutputTargetActionInputValidator = validator({
  sessionId: sessionIdField
});
const previewDiagnosticFields = {
  enabled: { type: "boolean", required: true },
  event: {
    ...requiredText,
    enum: ["resource.failed", "resource.retry", "resource.retry.skipped",
      "resource.retry.unavailable", "frame.requested", "iframe.loaded", "iframe.ready", "frame.left-preview"]
  },
  timestamp: { ...optionalText, maxLength: 40 },
  resourceUrl: { ...optionalText, maxLength: 2048 },
  frameUrl: { ...optionalText, maxLength: 2048 },
  referrer: { ...optionalText, maxLength: 2048 },
  navigationType: { ...optionalText, maxLength: 20 },
  resourceKind: { ...optionalText, maxLength: 20 },
  frameRequestId: { type: "number", required: false },
  retryCount: { type: "number", required: false },
  willRetry: { type: "boolean", required: false }
};
const previewDiagnosticInputValidator = validator(previewDiagnosticFields);
const previewDiagnosticActionInputValidator = validator({ ...previewDiagnosticFields, sessionId: sessionIdField });

const previewIdentityInputValidator = validator({
  identityName: optionalText,
  mode: {
    type: "string",
    enum: ["identity", "guest"],
    noTrim: false,
    required: true
  }
});
const previewIdentityActionInputValidator = validator({
  identityName: optionalText,
  mode: {
    type: "string",
    enum: ["identity", "guest"],
    noTrim: false,
    required: true
  },
  publicHost: optionalText,
  publicProtocol: optionalText,
  sessionId: sessionIdField
});
const terminalControlTextInputValidator = validator({
  attachmentIds: attachmentIdsField,
  originId: optionalText,
  text: {
    type: "string",
    noTrim: true,
    required: true
  }
});
const terminalControlKeyInputValidator = validator({
  attachmentIds: attachmentIdsField,
  key: {
    type: "string",
    enum: ["ctrl-c", "enter", "escape", "tab"],
    noTrim: false,
    required: true
  },
  originId: optionalText
});

const emptyInputValidator = validator({});
const projectRuntimeInputValidator = validator({ reason: optionalText });
const sessionInputValidator = validator({ sessionId: sessionIdField });
// The page says whether the session is the one it has on screen, which goes first among those a restart left at work.
const agentSessionPrepareInputValidator = validator({ sessionId: sessionIdField, onScreen: { type: "boolean", required: false } });
const workPlanProgressRevision = { type: "string", pattern: "^(?:[a-f0-9]{64})?$", maxLength: 64, noTrim: true };
// A queued plan's identity, as the queue names it (workPlanQueue.js).
const QUEUE_ENTRY_ID = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const queueEntryIdField = { ...requiredText, pattern: QUEUE_ENTRY_ID, maxLength: 36 };
const workPlanReadInputValidator = validator({
  sessionId: sessionIdField,
  archiveId: { ...optionalText, minLength: 64, maxLength: 64 },
  offset: { type: "integer", min: 0, required: false },
  limit: { type: "integer", min: 1, max: PLAN_LIMIT, required: false },
  // The whole Plan and Progress in one answer, without offset or limit: the person's plan view reads it so.
  all: { type: "boolean", required: false },
  expectedRevision: { ...optionalText, minLength: 64, maxLength: 64 },
  expectedProgressRevision: { ...workPlanProgressRevision, required: false },
  // Only whether there is a current plan, its status and the history list:
  // what the plan button needs, without the plan's text.
  summary: { type: "boolean", required: false },
  // One queued plan, with its text: the queue's list in a read leaves each plan's text out.
  queueId: { ...optionalText, pattern: QUEUE_ENTRY_ID, maxLength: 36 }
});
// The queue as a tool reads it: its list, or one queued plan with its text.
const workPlanQueueReadInputValidator = validator({
  sessionId: sessionIdField,
  queueId: { ...optionalText, pattern: QUEUE_ENTRY_ID, maxLength: 36 }
});
// The person's Move up or Move down of a queued plan.
const workPlanQueueMoveInputValidator = validator({
  sessionId: sessionIdField,
  entryId: queueEntryIdField,
  direction: { type: "string", enum: ["up", "down"], required: true }
});
// The person's Remove of a queued plan.
const workPlanQueueRemoveInputValidator = validator({
  sessionId: sessionIdField,
  entryId: queueEntryIdField
});
const workPlanArchiveInputValidator = validator({
  sessionId: sessionIdField,
  expectedRevision: { ...requiredText, minLength: 64, maxLength: 64 },
  expectedProgressRevision: { ...workPlanProgressRevision, required: true }
});
const workPlanRestoreInputValidator = validator({
  sessionId: sessionIdField,
  archiveId: { ...requiredText, minLength: 64, maxLength: 64 }
});
// A read-coverage query from the editor: its files (paths or globs, one per line), the commit to judge at (the working
// tree without one), and at most one window.
const readCoverageInputValidator = validator({
  sessionId: sessionIdField,
  files: { ...requiredText, maxLength: 64 * 1024 },
  at: { type: "string", maxLength: 256, required: false },
  sinceMarker: { type: "string", maxLength: 1024 * 1024, required: false },
  sinceTime: { type: "string", maxLength: 64, required: false },
  sinceTurn: { type: "string", maxLength: 256, required: false }
});
// A pass suggestion's Later (snooze) or Dismiss.
const passRecommendationInputValidator = validator({
  sessionId: sessionIdField,
  passId: { ...requiredText, pattern: /^[a-z][a-z0-9-]{0,63}$/u },
  action: { type: "string", enum: ["snooze", "dismiss"], required: true }
});
// The person's Leave out or Add in Passes: the running pass's id (passLedger.js), and the files, checked by the decision.
const passFilesDecisionInputValidator = validator({
  sessionId: sessionIdField,
  pass: { ...requiredText, pattern: /^[a-z0-9][a-z0-9_-]{0,63}$/u },
  decision: { type: "string", enum: ["leave-out", "add"], required: true },
  files: { ...attachmentIdsField, required: true }
});
// The person's Abandon in Passes: the running pass's id, as Genesis names its passes (genesisPassRun.js).
const passRunAbandonInputValidator = validator({
  sessionId: sessionIdField,
  pass: { ...requiredText, pattern: /^[a-z][a-z0-9-]{0,40}$/u }
});
const outputStatusInputValidator = validator({
  sessionId: sessionIdField,
  editorOrigin: optionalText,
  publicHost: { ...optionalText, defaultTo: "" },
  publicProtocol: { ...optionalText, defaultTo: "" },
  outputTargetId: { ...optionalText, minLength: 1 },
  targetOffset: { type: "integer", min: 0, required: false },
  runOffset: { type: "integer", min: 0, required: false }
});
const outputResultInputValidator = validator({ sessionId: sessionIdField, resultId: requiredText });
const agentGoalInputValidator = validator({
  sessionId: sessionIdField,
  action: { type: "string", enum: ["set", "pause", "resume", "cancel"], required: true },
  threadId: optionalText,
  // Claude preserves fractional epoch seconds; the provider compares this
  // revision exactly when pausing, resuming or cancelling a goal.
  createdAt: { type: "number", min: 0, required: false },
  objective: { ...optionalText, noTrim: true },
  tokenBudget: { type: "integer", min: 1, max: Number.MAX_SAFE_INTEGER, required: false }
});
const canonicalAgentGoalInputValidator = validator({
  ...assistantConversationGoalBodyValidator.schema.getFieldDefinitions(),
  sessionId: sessionIdField
});
const agentTerminalStartInputValidator = validator({
  sessionId: sessionIdField,
  originId: optionalText,
  size: {
    type: "object",
    required: false,
    schema: createSchema({
      cols: { type: "integer", min: 1, required: false },
      rows: { type: "integer", min: 1, required: false }
    })
  }
});
const terminalInputValidator = validator({ sessionId: sessionIdField, terminalSessionId: requiredText });
const globalTerminalInputValidator = validator({ terminalSessionId: requiredText });
function terminalControlActionInputValidator(global, control) {
  return validator({
    ...(global ? globalTerminalInputValidator : terminalInputValidator).schema.getFieldDefinitions(),
    ...(control === "key" ? terminalControlKeyInputValidator : terminalControlTextInputValidator).schema.getFieldDefinitions()
  });
}

export {
  passRecommendationInputValidator,
  passFilesDecisionInputValidator,
  passRunAbandonInputValidator,
  previewDiagnosticInputValidator,
  previewDiagnosticActionInputValidator,
  workPlanReadInputValidator,
  workPlanArchiveInputValidator,
  workPlanRestoreInputValidator,
  workPlanQueueReadInputValidator,
  workPlanQueueMoveInputValidator,
  workPlanQueueRemoveInputValidator,
  readCoverageInputValidator,
  emptyInputValidator,
  projectRuntimeInputValidator,
  sessionInputValidator,
  agentSessionPrepareInputValidator,
  outputStatusInputValidator,
  outputResultInputValidator,
  agentGoalInputValidator,
  canonicalAgentGoalInputValidator,
  agentTerminalStartInputValidator,
  terminalInputValidator,
  globalTerminalInputValidator,
  terminalControlActionInputValidator,
  agentAttachmentActionInputValidator,
  agentAttachmentDeleteActionInputValidator,
  agentAttachmentRenewActionInputValidator,
  openOutputTargetActionInputValidator,
  outputTargetActionInputValidator,
  outputTargetInputValidator,
  previewIdentityActionInputValidator,
  previewIdentityInputValidator,
  sessionPromptHintsActionInputValidator,
  terminalControlKeyInputValidator,
  terminalControlTextInputValidator,
  temporaryConversationListInputValidator,
  temporaryConversationUpdateInputValidator,
  temporaryConversationCreateActionInputValidator,
  temporaryConversationInputValidator,
  temporaryConversationReadInputValidator,
  temporaryConversationStopActionInputValidator,
  temporaryConversationTurnActionInputValidator
};

export const mainGoalBlockInputValidator = validator({ reason: { ...requiredText, maxLength: 1000 } });
