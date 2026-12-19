import { vibe64AssistantSelectionFromMetadata } from "@local/vibe64-runtime/shared";
import {
  currentActorUser
} from "@local/vibe64-execution/server";
import { MAIN_CHAT_NOTE_TURN_METADATA_KEY } from "./mainChatNote.js";

/** @typedef {import("@local/vibe64-runtime/server/types").Vibe64SessionStore} Vibe64SessionStore */

function cleanText(value = "") {
  return String(value || "").replace(/\s+/gu, " ").trim();
}

// Without a standalone profile the actor has no preferred name of their own.
const NO_PERSONAL_PROFILE = Object.freeze({
  async read() {
    return {};
  }
});

async function conversationActorMetadata({
  actorUser = currentActorUser,
  personalProfileStore = NO_PERSONAL_PROFILE,
  vibe64User = null
} = {}) {
  const authenticated = vibe64User && typeof vibe64User === "object" && !Array.isArray(vibe64User)
    ? vibe64User
    : null;
  const localProfile = authenticated ? {} : await personalProfileStore.read();
  const source = authenticated || actorUser();
  const preferredName = cleanText(
    authenticated ? source.preferredName : localProfile.preferredName
  );
  return {
    actorDisplayName: preferredName || cleanText(
      source.displayName || source.name || source.username || source.email
    ),
    actorId: cleanText(source.username || source.id || source.email)
  };
}

/**
 * A note Vibe64 steered into the turn, its plan check, or a follow-up Vibe64 sent by itself, an automatic review
 * included (`actorId: "app"`, assistantRoutingDelivery.js), is the app's, not the person's. A turn routed as a review is
 * not the app's for that alone: the person's own message can carry a waiting plan into its Review and Deslop, or run a
 * Review pass, and stays theirs.
 */
function conversationReviewActorMetadata(turnMetadata) {
  if (turnMetadata?.[MAIN_CHAT_NOTE_TURN_METADATA_KEY] === true) return { actorId: "app", actorDisplayName: "Vibe64" };
  return turnMetadata?.actorId === "app" ? { actorId: "app", actorDisplayName: "Vibe64" } : {};
}

/**
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 * @param {object} turnMetadata
 */
async function codexDeliveredConversationMetadata(store, sessionId, turnMetadata) {
  return {
    ...turnMetadata,
    ...conversationReviewActorMetadata(turnMetadata),
    engineId: "codex",
    assistantSelection: vibe64AssistantSelectionFromMetadata({
      assistant_selection: await store.readMetadataValue(sessionId, "assistant_selection")
    }, { required: false })
  };
}

/**
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 */
async function codexTerminalConversationMetadata(store, sessionId) {
  // The newest user turn normally carries it; only a log whose newest user
  // turn has no metadata is read further back.
  const withMetadata = (turns) => turns.findLast((turn) => turn?.user && turn?.metadata)?.metadata || null;
  const tail = await store.readConversationTail(sessionId, { userLimit: 1 });
  const previousMetadata = withMetadata(tail)
    || (tail.some((turn) => turn?.user) ? withMetadata(await store.readConversationLog(sessionId)) : null);
  return {
    actorDisplayName: previousMetadata?.actorDisplayName,
    actorId: previousMetadata?.actorId,
    engineId: "codex",
    assistantSelection: vibe64AssistantSelectionFromMetadata({
      assistant_selection: await store.readMetadataValue(sessionId, "assistant_selection")
    }, { required: false })
  };
}

export {
  conversationActorMetadata,
  conversationReviewActorMetadata,
  codexDeliveredConversationMetadata,
  codexTerminalConversationMetadata
};
