import { createSchema } from "@jskit-ai/kernel/shared/validators";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";
import { ASSISTANT_MODES } from "@local/vibe64-runtime/shared/assistantRouting";
import { VIBE64_ASSISTANT_ENGINE_IDS } from "@local/vibe64-runtime/shared";

import { SESSION_RENEWAL_MAX_HANDOVER_CHARACTERS } from "@local/vibe64-terminals/server/sessionRenewalHandover";
import { BROWSER_KEY_PATTERN } from "./inputPatterns.js";

// Every action names its session the same way; an optional one may be empty.
const sessionIdField = { type: "string", noTrim: false, minLength: 1, maxLength: 256, required: true };
const optionalSessionIdField = { type: "string", noTrim: false, maxLength: 256, required: false };
const withSessionId = (fields) => ({ ...fields, sessionId: sessionIdField });

const optionalOrigin = {
  originId: {
    type: "string",
    noTrim: false,
    required: false
  }
};

const renewalOperationFields = {
  ...optionalOrigin,
  operationKey: {
    type: "string",
    noTrim: false,
    minLength: 1,
    maxLength: 128,
    pattern: BROWSER_KEY_PATTERN,
    required: true
  }
};

const renewalDraftGuardFields = {
  ...renewalOperationFields,
  expectedHash: {
    type: "string",
    noTrim: false,
    minLength: 64,
    maxLength: 64,
    pattern: /^[a-f0-9]{64}$/u,
    required: true
  },
  expectedRevision: {
    type: "integer",
    min: 1,
    required: true
  }
};

// A failed renewal has no handover under review, so only a review's cancel
// names the draft it saw.
const renewalCancelFields = {
  ...renewalOperationFields,
  expectedHash: { ...renewalDraftGuardFields.expectedHash, required: false },
  expectedRevision: { ...renewalDraftGuardFields.expectedRevision, required: false }
};

const renewalDraftFields = {
  ...renewalDraftGuardFields,
  draft: {
    // json-rest-schema counts UTF-16 code units while the domain contract
    // counts Unicode code points. Two code units per allowed code point keeps
    // transport input bounded without rejecting 20,000 astral characters;
    // sessionRenewalState performs the exact domain check.
    maxLength: SESSION_RENEWAL_MAX_HANDOVER_CHARACTERS * 2,
    type: "string",
    noTrim: true,
    required: true
  }
};

const renewalConfirmationFields = {
  ...renewalDraftGuardFields,
  assistantSelection: {
    type: "object",
    additionalProperties: true,
    required: false
  }
};

/**
 * Route bodies choose their mode: a patch accepts any subset of its fields.
 */
function patchSchema(fields) {
  return deepFreeze({
    schema: createSchema(fields),
    mode: "patch"
  });
}

function requiredInputSchema(fields) {
  return deepFreeze({
    schema: createSchema(fields),
    mode: "create"
  });
}

/**
 * An action always validates its complete input; action() supplies the mode.
 */
function actionInput(fields) {
  return deepFreeze({ schema: createSchema(fields) });
}

const sessionRenameFields = {
  name: { type: "string", noTrim: false, minLength: 1, maxLength: 120, required: true },
  ...optionalOrigin
};
const sessionRenameInputValidator = requiredInputSchema(sessionRenameFields);
const sessionRenameActionInputValidator = actionInput(withSessionId(sessionRenameFields));

const agentMessageFields = {
  clientId: { type: "string", noTrim: false, minLength: 1, maxLength: 128, required: false },
  planRevision: { type: "string", maxLength: 64, required: false },
  // retry: Continue the saved request.
  reviewAction: { type: "string", enum: ["retry"], required: false },
  submissionKind: { type: "string", enum: ["send", "steer"], required: false },
  // lesson: a lesson beat's Do it for me sent it (stored on the message turn).
  messageSource: { type: "string", enum: ["lesson"], required: false },
  agentSettings: {
    type: "object",
    additionalProperties: true,
    required: false
  },
  attachmentIds: {
    type: "array",
    items: {
      type: "string",
      noTrim: false
    },
    required: false
  },
  displayMessage: {
    type: "string",
    noTrim: false,
    required: false
  },
  displayAttachments: {
    type: "array",
    items: {
      type: "object",
      additionalProperties: true
    },
    required: false
  },
  // A pass to run: the Genesis task's id. Admission accepts only a pass Genesis lists, and runs it as a
  // request of its own, with its run (passRun); passes names several, one run for all: the whole app or
  // the changes since each last completed.
  genesisTask: {
    type: "string",
    pattern: /^[a-z][a-z0-9-]{0,63}$/u,
    noTrim: false,
    required: false
  },
  passes: {
    type: "array",
    items: { type: "string", pattern: /^[a-z][a-z0-9-]{0,63}$/u, noTrim: false },
    required: false
  },
  passRun: { type: "string", enum: ["whole", "since-last"], required: false },
  // Run the full test suite (the reminder's Run): one Senior request of its own that runs the project's whole
  // Verification once and reports it; refused while a plan's suite runs or its rules refuse a whole run.
  fullTestSuite: { type: "boolean", required: false },
  // Run this pass again (passId) and Restart from the first pass.
  passAction: { type: "string", enum: ["again", "restart"], required: false },
  // The person's Pause and Resume of the chat's plan (15 Dec 2026): they turn it off and on, and write no message.
  planAction: { type: "string", enum: ["pause", "resume"], required: false },
  passId: { type: "string", pattern: /^[a-z][a-z0-9-]{0,63}$/u, noTrim: false, required: false },
  message: {
    type: "string",
    noTrim: false,
    required: true
  },
  ...optionalOrigin,
  messageId: {
    type: "string",
    noTrim: false,
    required: false
  }
};

const agentMessageInputValidator = patchSchema(agentMessageFields);
const agentMessageActionInputValidator = actionInput(withSessionId(agentMessageFields));

const mainChatApprovalFields = {
  expectedRevision: { type: "integer", min: 1, required: true },
  text: { ...agentMessageFields.message, required: false },
  note: { type: "string", noTrim: false, maxLength: 500, required: false }
};
const mainChatApprovalInputValidator = patchSchema(mainChatApprovalFields);
const mainChatApprovalActionInputValidator = actionInput({
  ...mainChatApprovalFields,
  sessionId: sessionIdField,
  approvalId: { type: "string", noTrim: false, minLength: 8, maxLength: 128, pattern: /^[A-Za-z0-9_-]+$/u, required: true }
});

const assistantAccessActionInputValidator = actionInput(withSessionId({}));

const agentTurnInterruptFields = {
  ...optionalOrigin,
  reason: {
    type: "string",
    noTrim: false,
    required: false
  }
};

const agentTurnInterruptInputValidator = patchSchema(agentTurnInterruptFields);
const agentTurnInterruptActionInputValidator = actionInput(withSessionId(agentTurnInterruptFields));

// One background item of Main's turn, by the id its engine gave it (the turn snapshot's backgroundItems[].id).
const agentBackgroundItemStopFields = {
  ...optionalOrigin,
  itemId: { type: "string", noTrim: false, minLength: 1, maxLength: 256, required: true }
};

const agentBackgroundItemStopInputValidator = requiredInputSchema(agentBackgroundItemStopFields);
const agentBackgroundItemStopActionInputValidator = actionInput(withSessionId(agentBackgroundItemStopFields));

// The page an editor's Preview shows, and its answer to a request to open a
// page there (`vibe64-helper preview open`): whether it opened, else why not.
// An answer may come from an editor that shows no page yet.
const sessionPreviewStateInputValidator = actionInput({
  ...optionalOrigin,
  openError: {
    type: "string",
    noTrim: false,
    maxLength: 300,
    required: false
  },
  opened: {
    type: "boolean",
    required: false
  },
  openRequestId: {
    type: "string",
    noTrim: false,
    maxLength: 64,
    required: false
  },
  projectSlug: {
    type: "string",
    noTrim: false,
    required: true
  },
  route: {
    type: "string",
    noTrim: false,
    required: false
  },
  sessionId: sessionIdField,
  title: {
    type: "string",
    noTrim: false,
    required: false
  }
});

const sessionPresenceFields = {
  conversationId: {
    type: "string",
    noTrim: false,
    minLength: 1,
    maxLength: 128,
    pattern: /^[A-Za-z0-9_-]{1,128}$/u,
    required: false
  },
  originId: {
    type: "string",
    noTrim: false,
    minLength: 1,
    maxLength: 128,
    pattern: BROWSER_KEY_PATTERN,
    required: true
  },
  sequence: {
    type: "integer",
    min: 1,
    required: true
  },
  typing: {
    type: "boolean",
    required: true
  }
};

const sessionPresenceInputValidator = requiredInputSchema(sessionPresenceFields);
const sessionPresenceActionInputValidator = actionInput(withSessionId(sessionPresenceFields));

const sessionListInputValidator = actionInput({
  sessionOffset: { type: "integer", min: 0, required: false }
});
// The archive grows with every session ever archived, so its list reads one
// page at a time when asked to. History asks for its newest sessions and
// lengthens the page by thirty for each Show more.
const archivedSessionListInputValidator = actionInput({
  sessionOffset: { type: "integer", min: 0, required: false },
  sessionLimit: { type: "integer", min: 1, max: 1000, required: false }
});
// The project comes from the action's project scope; a session watch names
// one of its sessions.
const projectWatchInputValidator = actionInput({ sessionId: optionalSessionIdField });

const sessionRepositoryReviewSchema = createSchema({
  sessionId: sessionIdField,
  mode: { type: "string", enum: ["github", "managed_git", "local_source"], required: true },
  repository: { type: "string", minLength: 1, maxLength: 4096, required: true, noTrim: true },
  branch: { type: "string", minLength: 1, maxLength: 4096, required: true, noTrim: true }
});
const sessionHistoryReviewSchema = createSchema({
  ...Object.fromEntries(["baseCommit", "canonicalCommit", "sessionHead", "worktreeTree"].map((key) =>
    [key, { type: "string", minLength: 1, maxLength: 128, required: true }])),
  changedPaths: { type: "array", items: { type: "string", noTrim: true }, required: false }
});

const sessionPullRequestFields = {
  destinationReview: { type: "object", schema: sessionRepositoryReviewSchema, required: true },
  sessionId: sessionIdField,
  title: { type: "string", required: true, minLength: 1, maxLength: 256 },
  body: { type: "string", required: false, maxLength: 65536, noTrim: true },
  draft: { type: "boolean", required: false },
  ...optionalOrigin
};
const sessionPullRequestInputValidator = actionInput(sessionPullRequestFields);
// The dialog's create names its request, so its repeat after a held or lost answer joins it.
const sessionPullRequestStartInputValidator = actionInput({
  ...sessionPullRequestFields,
  requestId: { type: "string", pattern: /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u, required: false },
  // The dialog's repeat of a create it sent: it never starts one.
  repeat: { type: "boolean", required: false }
});

const sessionCreateFields = {
  repositoryBranch: {
    type: "object",
    required: false,
    schema: createSchema({
      name: { type: "string", minLength: 1, maxLength: 255, noTrim: true, required: true },
      fromBranch: { type: "string", minLength: 1, maxLength: 255, noTrim: true, required: false },
      expectedCommit: { type: "string", pattern: /^[a-f0-9]{40,64}$/u, required: true }
    })
  },
  pullRequestNumber: { type: "integer", min: 1, required: false },
  assistantSelection: {
    type: "object",
    additionalProperties: true,
    required: false
  },
  ...optionalOrigin
};
const sessionCreateInputValidator = actionInput(sessionCreateFields);
// The page's create names its request, so its repeat after a held or lost answer joins it and never creates again.
const sessionCreateStartInputValidator = actionInput({
  ...sessionCreateFields,
  requestId: { type: "string", pattern: /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u, required: false },
  repeat: { type: "boolean", required: false }
});

const assistantCapabilitiesInputValidator = actionInput({
  allConnectedModels: { type: "string", required: false },
  configuredOnly: {
    type: "string",
    noTrim: false,
    required: false
  },
  connectedOnly: {
    type: "string",
    noTrim: false,
    required: false
  },
  cursor: {
    type: "string",
    noTrim: false,
    required: false
  },
  engineId: {
    type: "string",
    noTrim: false,
    required: false
  },
  limit: {
    type: "string",
    noTrim: false,
    required: false
  },
  modelProviderId: {
    type: "string",
    noTrim: false,
    required: false
  },
  search: {
    type: "string",
    noTrim: false,
    required: false
  }
});

const assistantModelAccessFields = {
  engineId: {
    type: "string",
    enum: ["opencode"],
    noTrim: false,
    required: true
  },
  modelProviderId: {
    type: "string",
    noTrim: false,
    required: true
  },
  unlocked: {
    type: "boolean",
    required: true
  }
};

const assistantModelAccessUpdateInputValidator = patchSchema(assistantModelAccessFields);
const assistantModelAccessUpdateActionInputValidator = actionInput(assistantModelAccessFields);

const assistantSelectionField = {
  type: "object",
  required: false,
  schema: createSchema({
    engineId: { type: "string", enum: Object.values(VIBE64_ASSISTANT_ENGINE_IDS), required: false },
    ...Object.fromEntries(["schema", "agentId", "modelProviderId", "modelId", "variantId", "catalogRevision"]
      .map((key) => [key, { type: "string", required: false }]))
  })
};
const assistantRoutingField = {
  type: "object",
  required: false,
  schema: createSchema({
    mode: { type: "string", enum: ASSISTANT_MODES.map(({ id }) => id), required: true },
    autoSave: { type: "boolean", required: false },
    workInParallel: { type: "boolean", required: false },
    fullTestSuite: { type: "boolean", required: false },
    override: assistantSelectionField
  })
};

const assistantSelectionUpdateInputValidator = patchSchema({
  assistantRouting: assistantRoutingField,
  assistantSelection: assistantSelectionField,
  ...optionalOrigin
});

const assistantSelectionUpdateActionInputValidator = actionInput({
  assistantRouting: assistantRoutingField,
  assistantSelection: assistantSelectionField,
  ...optionalOrigin,
  sessionId: sessionIdField
});

const sessionPinFields = { ...optionalOrigin, pinned: { type: "boolean", required: true } };
const sessionPinInputValidator = requiredInputSchema(sessionPinFields);
const sessionPinActionInputValidator = actionInput(withSessionId(sessionPinFields));

const currentSessionInputValidator = actionInput({
  sessionId: optionalSessionIdField
});

const sessionIdInputValidator = actionInput(withSessionId(optionalOrigin));
// The page's archive names its request, so its repeat after a held or lost answer joins it and never archives again.
const sessionArchiveStartInputValidator = actionInput(withSessionId({
  ...optionalOrigin,
  requestId: { type: "string", pattern: /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u, required: false },
  repeat: { type: "boolean", required: false }
}));

const sessionSaveInputValidator = actionInput({
  destinationReview: { type: "object", schema: sessionRepositoryReviewSchema, required: true },
  ...optionalOrigin,
  sessionId: sessionIdField
});

const sessionUpdateInputValidator = actionInput({
  historyReview: { type: "object", schema: sessionHistoryReviewSchema, required: false },
  requestId: { type: "string", pattern: /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u, required: false },
  ...optionalOrigin,
  reviewedConflictId: {
    type: "string",
    required: false
  },
  force: {
    type: "boolean",
    required: false
  },
  // Bring in a branch: the project's branch to merge into the session.
  fromBranch: {
    type: "string",
    required: false,
    maxLength: 255
  },
  sessionId: sessionIdField
});

const sessionInspectInputValidator = actionInput(withSessionId({}));

const sessionRenewalInspectActionInputValidator = actionInput(withSessionId({}));

const sessionRenewalDraftRequestInputValidator = requiredInputSchema(renewalOperationFields);
const sessionRenewalDraftRequestActionInputValidator = actionInput(withSessionId(renewalOperationFields));

const sessionRenewalDraftUpdateInputValidator = requiredInputSchema(renewalDraftFields);
const sessionRenewalDraftUpdateActionInputValidator = actionInput(withSessionId(renewalDraftFields));

const sessionRenewalCancelInputValidator = requiredInputSchema(renewalCancelFields);
const sessionRenewalCancelActionInputValidator = actionInput(withSessionId(renewalCancelFields));

const sessionRenewalConfirmationInputValidator = requiredInputSchema(
  renewalConfirmationFields
);
const sessionRenewalConfirmationActionInputValidator = actionInput(withSessionId(renewalConfirmationFields));

const sessionRenewalRetryInputValidator = requiredInputSchema(renewalOperationFields);
const sessionRenewalRetryActionInputValidator = actionInput(withSessionId(renewalOperationFields));

// Zap context names its operation, so a retry finishes or returns the same zap (vibe64-terminals checks it again).
const conversationZapFields = {
  ...optionalOrigin,
  operationId: { type: "string", noTrim: false, minLength: 1, maxLength: 200, required: true }
};
const sessionConversationZapInputValidator = requiredInputSchema(conversationZapFields);
const sessionConversationZapActionInputValidator = actionInput(withSessionId(conversationZapFields));

const sessionChangesInputValidator = actionInput({
  limit: {
    type: "string",
    noTrim: false,
    required: false
  },
  offset: {
    type: "string",
    noTrim: false,
    required: false
  },
  sessionId: sessionIdField
});

const sessionChangeDiffInputValidator = actionInput({
  lineLimit: {
    type: "string",
    noTrim: false,
    required: false
  },
  path: {
    type: "string",
    noTrim: true,
    required: true
  },
  sessionId: sessionIdField
});

const sessionConversationLogInputValidator = actionInput({
  beforeTurnId: {
    type: "string",
    noTrim: false,
    required: false
  },
  limit: {
    type: "string",
    noTrim: false,
    required: false
  },
  sessionId: sessionIdField
});

const repositoryHistoryInputValidator = actionInput({
  cursor: { type: "string", noTrim: false, required: false },
  limit: { type: "string", noTrim: false, required: false },
  sessionId: optionalSessionIdField
});

const repositoryVersionFilesInputValidator = actionInput({
  commit: { type: "string", noTrim: false, required: true },
  historySnapshotCommit: { type: "string", noTrim: false, required: true },
  limit: { type: "string", noTrim: false, required: false },
  offset: { type: "string", noTrim: false, required: false },
  sessionId: optionalSessionIdField
});

const repositoryVersionFileDiffInputValidator = actionInput({
  commit: { type: "string", noTrim: false, required: true },
  historySnapshotCommit: { type: "string", noTrim: false, required: true },
  lineLimit: { type: "string", noTrim: false, required: false },
  path: { type: "string", noTrim: true, required: true },
  sessionId: optionalSessionIdField
});

const integrationSetupRequestFields = {
  turnId: { type: "string", required: true, maxLength: 32, pattern: /^\d{6,}$/u },
  requestId: { type: "string", required: true, minLength: 64, maxLength: 64, pattern: /^[a-f0-9]{64}$/u }
};
const integrationSetupRequestInputValidator = requiredInputSchema(integrationSetupRequestFields);
const integrationSetupRequestActionInputValidator = actionInput(withSessionId(integrationSetupRequestFields));

export {
  sessionRepositoryReviewSchema,
  sessionHistoryReviewSchema,
  sessionRenameInputValidator,
  sessionRenameActionInputValidator,
  integrationSetupRequestInputValidator,
  integrationSetupRequestActionInputValidator,
  assistantAccessActionInputValidator,
  agentMessageActionInputValidator,
  agentMessageInputValidator,
  mainChatApprovalActionInputValidator,
  mainChatApprovalInputValidator,
  assistantCapabilitiesInputValidator,
  assistantModelAccessUpdateActionInputValidator,
  assistantModelAccessUpdateInputValidator,
  assistantSelectionUpdateActionInputValidator,
  assistantSelectionUpdateInputValidator,
  agentTurnInterruptActionInputValidator,
  agentBackgroundItemStopInputValidator,
  agentBackgroundItemStopActionInputValidator,
  agentTurnInterruptInputValidator,
  currentSessionInputValidator,
  sessionPinInputValidator,
  sessionPinActionInputValidator,
  repositoryHistoryInputValidator,
  repositoryVersionFileDiffInputValidator,
  repositoryVersionFilesInputValidator,
  sessionConversationLogInputValidator,
  sessionConversationZapActionInputValidator,
  sessionConversationZapInputValidator,
  sessionChangeDiffInputValidator,
  sessionChangesInputValidator,
  sessionCreateInputValidator,
  sessionCreateStartInputValidator,
  sessionArchiveStartInputValidator,
  sessionPullRequestInputValidator,
  sessionPullRequestStartInputValidator,
  sessionIdInputValidator,
  sessionInspectInputValidator,
  sessionRenewalConfirmationActionInputValidator,
  sessionRenewalConfirmationInputValidator,
  sessionRenewalCancelActionInputValidator,
  sessionRenewalCancelInputValidator,
  sessionRenewalDraftRequestActionInputValidator,
  sessionRenewalDraftRequestInputValidator,
  sessionRenewalDraftUpdateActionInputValidator,
  sessionRenewalDraftUpdateInputValidator,
  sessionRenewalInspectActionInputValidator,
  sessionRenewalRetryActionInputValidator,
  sessionRenewalRetryInputValidator,
  sessionListInputValidator,
  archivedSessionListInputValidator,
  sessionPresenceActionInputValidator,
  projectWatchInputValidator,
  sessionPresenceInputValidator,
  sessionPreviewStateInputValidator,
  sessionSaveInputValidator,
  sessionUpdateInputValidator
};
