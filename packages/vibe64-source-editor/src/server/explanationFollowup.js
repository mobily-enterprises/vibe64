
import { SOURCE_EDITOR_EXPLANATION_EXECUTION_PROFILE, sourceEditorExecutionProfileSnapshot } from "./explanationProfile.js";
import { writeSourceEditorExplanation } from "./explanationRecords.js";
import {
  createSourceEditorExplanationStreamState,
  readSourceEditorExplanation,
  runTrackedSourceEditorAgentTurn,
  sourceEditorClientMessageId,
  sourceEditorExplanationMessage,
  sourceEditorExplanationMessagesForAppend,
  streamSourceEditorAgentTurn
} from "./explanationStream.js";
import {
  SOURCE_EDITOR_FOLLOWUP_ANSWER_MAX_CHARS,
  sourceEditorExplanationFollowupMessage,
  sourceEditorExplanationFollowupPrompt,
  sourceEditorExplanationMessageId
} from "./explanationText.js";
import { sourceEditorError } from "./sourceFiles.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

/** @typedef {import("@local/vibe64-terminals/server/types").TerminalsService} TerminalsService */
/** @typedef {import("./explanationRecords.js").SourceEditorExplanationChats} SourceEditorExplanationChats */
/** @typedef {import("./types.js").SourceEditorStreamEmit} SourceEditorStreamEmit */
/** @typedef {import("./types.js").SourceEditorStreamClosed} SourceEditorStreamClosed */

// A follow-up question on a source explanation, answered in the helper
// thread that explained it.
const SOURCE_EDITOR_FOLLOWUP_OUTPUT_SCHEMA = Object.freeze({
  additionalProperties: false,
  properties: {
    answer: {
      maxLength: SOURCE_EDITOR_FOLLOWUP_ANSWER_MAX_CHARS,
      minLength: 1,
      type: "string"
    }
  },
  required: ["answer"],
  type: "object"
});

function sourceEditorHelperFollowupThread(explanation = {}) {
  const agentThreadId = toText(explanation.agentThreadId);
  const executionProfile = sourceEditorExecutionProfileSnapshot(explanation.executionProfile);
  if (
    !executionProfile ||
    executionProfile.profileId !== SOURCE_EDITOR_EXPLANATION_EXECUTION_PROFILE.profileId ||
    executionProfile.workloadId !== SOURCE_EDITOR_EXPLANATION_EXECUTION_PROFILE.workloadId
  ) {
    throw sourceEditorError(
      "Regenerate this explanation before asking follow-up questions. Only a verified low-cost source-explanation conversation can be continued.",
      "vibe64_source_explanation_followup_unverified",
      {},
      409
    );
  }
  if (toText(explanation.status) === "failed") {
    throw sourceEditorError(
      "Regenerate this explanation before asking another follow-up. Its previous assistant turn failed, so Vibe64 will not reuse that conversation.",
      "vibe64_source_explanation_agent_thread_failed",
      {},
      409
    );
  }
  if (!agentThreadId && toText(explanation.engine) === "agent-cache") {
    return "";
  }
  if (!agentThreadId) {
    throw sourceEditorError(
      "Regenerate this explanation before asking follow-up questions. It was created before source explanation chat was available.",
      "vibe64_source_explanation_agent_thread_missing",
      {},
      409
    );
  }
  return agentThreadId;
}

/**
 * @param {object} context
 * @param {object} input
 * @param {object} options
 * @param {SourceEditorStreamEmit} options.emit
 * @param {SourceEditorExplanationChats} options.explanationChats
 * @param {SourceEditorStreamClosed} options.isClosed
 * @param {TerminalsService} options.terminals
 */
async function streamSourceEditorExplanationFollowup(context, input, options) {
  const {
    emit,
    explanationChats,
    isClosed,
    terminals
  } = options;
  const message = sourceEditorExplanationFollowupMessage(input.message);
  const baseExplanation = await readSourceEditorExplanation(context, input.explanationId, {
    explanationChats
  });
  const agentThreadId = sourceEditorHelperFollowupThread(baseExplanation);
  const createdAt = new Date().toISOString();
  const userMessageId = sourceEditorClientMessageId(input.userMessageId) || sourceEditorExplanationMessageId();
  const assistantMessageId = sourceEditorClientMessageId(input.assistantMessageId) || sourceEditorExplanationMessageId();
  const explanation = {
    ...baseExplanation,
    agentSettings: null,
    agentTurnId: "",
    messages: [
      ...sourceEditorExplanationMessagesForAppend(baseExplanation),
      sourceEditorExplanationMessage("user", message, createdAt, {
        id: userMessageId
      }),
      sourceEditorExplanationMessage("assistant", "", createdAt, {
        id: assistantMessageId,
        status: "thinking"
      })
    ],
    error: "",
    ownerOriginId: baseExplanation.ownerOriginId || input.originId,
    status: "running"
  };

  const stream = createSourceEditorExplanationStreamState(context, explanation, {
    assistantMessageId,
    emit,
    explanationChats,
    isClosed
  });

  stream.setExplanation(await writeSourceEditorExplanation(context, explanation, {
    explanationChats
  }));
  stream.emitEvent("source-explanation.followup.started", {
    assistantMessageId,
    userMessageId
  });

  const trackedTurn = await runTrackedSourceEditorAgentTurn(context, {
    assistantMessageId,
    currentExplanation: stream.currentExplanation,
    emitEvent: stream.emitEvent,
    explanationChats,
    fallbackError: "Source explanation follow-up failed.",
    remember: stream.remember,
    terminals,
    run: () => streamSourceEditorAgentTurn(context, {
      answerMaxChars: SOURCE_EDITOR_FOLLOWUP_ANSWER_MAX_CHARS,
      outputSchema: SOURCE_EDITOR_FOLLOWUP_OUTPUT_SCHEMA,
      prompt: sourceEditorExplanationFollowupPrompt(baseExplanation, message),
      promptLabel: "Source code explanation follow-up",
      terminals,
      threadId: agentThreadId,
      ...stream.streamHandlers
    })
  });
  if (trackedTurn.stopped) {
    return trackedTurn.explanation;
  }
  const result = trackedTurn.result;

  const nextFollowups = [
    ...baseExplanation.followups,
    {
      createdAt,
      id: userMessageId,
      role: "user",
      text: message
    },
    {
      createdAt: new Date().toISOString(),
      id: assistantMessageId,
      role: "assistant",
      text: result.text
    }
  ];
  // The answer joins the chat; the explanation keeps its own body and summary, which the next follow-up asks about.
  return await stream.finish(result.text, {
    agentThreadId: result.threadId || stream.currentExplanation().agentThreadId,
    agentTurnId: result.turnId || stream.currentExplanation().agentTurnId,
    body: baseExplanation.body,
    executionProfile: result.executionProfile,
    followups: nextFollowups,
    model: result.executionProfile.model,
    summary: baseExplanation.summary
  });
}

export {
  streamSourceEditorExplanationFollowup
};
