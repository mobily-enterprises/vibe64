import path from "node:path";
import { listProjectRuntimeRoots } from "@local/vibe64-core/server/projectState";
import { publishStateUpgradeFiles } from "@local/vibe64-core/server/stateUpgradeFiles";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { isRecord } from "@jskit-ai/kernel/shared/support/normalize";
import { routingRequestChanges } from "./passesInPlansUpgrade.js";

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

// The upgrade that moves every request to schema version 8, which this one reads.
const VERSION_8_UPGRADE = "20261205-plan-review-only";

/**
 * A check's endedRequest while 20261205-plan-review-only is still to run in the same apply (pendingUpgrades, the
 * runner's): a version 7 request is that upgrade's to convert and check, so it is left here; the apply reads it at
 * version 8. Anything else is checked, and refused, as the apply checks it.
 */
function checkedBeforeVersion8(raw) {
  if (raw) {
    try {
      if (JSON.parse(raw)?.schemaVersion === 7) return raw;
    } catch { /* endedRequest refuses it below. */ }
  }
  return endedRequest(raw);
}
const requestsNeverWaitCheckChanges = routingRequestChanges(checkedBeforeVersion8);

/**
 * 20261211: a chat's request never waits; a plan waits in its own record (shared/planState.js). Every saved request
 * still waiting ends, complete.
 */
async function upgradeRequestsNeverWait(context) {
  const transform = !context.apply && context.pendingUpgrades?.includes(VERSION_8_UPGRADE)
    ? requestsNeverWaitCheckChanges : requestsNeverWaitChanges;
  return publishStateUpgradeFiles({
    ...context,
    prepareUpdates: async (temporaryRoot) => {
      const updates = [];
      for (const projectRuntimeRoot of await listProjectRuntimeRoots(context.systemRoot)) {
        const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
        const staged = await store.prepareAssistantRoutingStateUpgrade({ temporaryRoot, transform });
        context.report("info", `${path.basename(projectRuntimeRoot)}: ${staged.length} session file change(s) for requests that never wait.`);
        updates.push(...staged);
      }
      return updates;
    }
  });
}

const __testables = Object.freeze({ endedRequest, requestsNeverWaitChanges });

export { upgradeRequestsNeverWait, __testables };
