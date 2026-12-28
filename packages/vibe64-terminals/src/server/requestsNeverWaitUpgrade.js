import path from "node:path";
import { listProjectRuntimeRoots } from "@local/vibe64-core/server/projectState";
import { publishStateUpgradeFiles } from "@local/vibe64-core/server/stateUpgradeFiles";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { isRecord } from "@jskit-ai/kernel/shared/support/normalize";

/**
 * A routing upgrade's transform that converts Main chat's and each temporary chat's saved routing request with
 * `convert` (the saved text in, the new text out), leaving every other value as it is. A request `convert` refuses
 * stops the upgrade with the session and the chat it belongs to, so the operator knows which record to inspect.
 * @param {(raw: string) => string} convert
 */
function routingRequestChanges(convert) {
  const convertedAt = (raw, sessionId, chat) => {
    try {
      return convert(raw);
    } catch (cause) {
      const where = [sessionId ? `session ${sessionId}` : "", chat].filter(Boolean).join(", ");
      throw new Error(`${cause.message} It is in ${where}.`, { cause });
    }
  };
  const changedValues = (values, sessionId, chat) => values.assistant_routing_request
    ? { assistant_routing_request: convertedAt(values.assistant_routing_request, sessionId, chat) }
    : {};
  return ({ sessionId = "", metadata = {}, conversations = [] }) => ({
    metadata: changedValues(metadata, sessionId, "Main chat"),
    conversations: conversations.map((record) => !record.routingMetadata ? record : {
      ...record,
      routingMetadata: {
        ...record.routingMetadata,
        ...changedValues(record.routingMetadata, sessionId, `chat ${record.conversationId || "(unnamed)"}`)
      }
    })
  });
}

/**
 * One saved routing request with no waiting: a request a release before 11 Dec 2026 left waiting for the person's
 * Continue ends, complete, everything else kept (its error says why it stopped; a question it asked stays
 * `awaitingAnswer`; a step whose delivery is uncertain keeps its Check delivery). Nothing is sent or replayed.
 */
function endedRequest(raw) {
  if (!raw) return raw;
  let saved;
  try {
    saved = JSON.parse(raw);
  } catch {
    throw new Error("Saved routing request is unreadable. Inspect it before upgrading.");
  }
  if (!isRecord(saved)) throw new Error("Saved routing request must be an object.");
  if (saved.schemaVersion !== 8) throw new Error("Saved routing request is unsupported. Finish earlier routing upgrades first.");
  return saved.status === "waiting" ? JSON.stringify({ ...saved, status: "complete" }) : raw;
}

/** Main chat's and its temporary chats' saved routing requests. */
const requestsNeverWaitChanges = routingRequestChanges(endedRequest);

/**
 * 20261211: a chat's request never waits; a plan waits in its own record (shared/planState.js). Every saved request
 * still waiting ends, complete.
 */
async function upgradeRequestsNeverWait(context) {
  return publishStateUpgradeFiles({
    ...context,
    prepareUpdates: async (temporaryRoot) => {
      const updates = [];
      for (const projectRuntimeRoot of await listProjectRuntimeRoots(context.systemRoot)) {
        const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
        const staged = await store.prepareAssistantRoutingStateUpgrade({ temporaryRoot, transform: requestsNeverWaitChanges });
        context.report("info", `${path.basename(projectRuntimeRoot)}: ${staged.length} session file change(s) for requests that never wait.`);
        updates.push(...staged);
      }
      return updates;
    }
  });
}

const __testables = Object.freeze({ endedRequest, requestsNeverWaitChanges });

export { upgradeRequestsNeverWait, __testables };
