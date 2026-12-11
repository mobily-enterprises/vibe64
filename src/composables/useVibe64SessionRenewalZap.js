import { ref } from "vue";
import { ROUTE_VISIBILITY_PUBLIC } from "@jskit-ai/kernel/shared/support/visibility";
import { useCommand } from "@jskit-ai/http-web/client/composables/useCommand";
import { useUiFeedback } from "@jskit-ai/http-web/client/composables/useUiFeedback";
import {
  VIBE64_SESSIONS_API_SUFFIX,
  VIBE64_SURFACE_ID,
  vibe64SessionPath
} from "@/lib/vibe64SessionRequestConfig.js";
import { vibe64ApiError } from "@/lib/vibe64ApiResponses.js";
import { vibe64RealtimeOriginPayload } from "@/lib/vibe64BrowserTabOrigin.js";
import { pageRandomUUID } from "@/lib/browser.js";

const ZAP_FAILED = "The context could not be reset.";

/**
 * Zap context, the renewal dialog's other choice: this session and its chat stay, and its AI's next
 * message starts a fresh conversation. One request per dialog opening, so a retry after a lost answer
 * cannot zap twice.
 * @param {{
 *   apiPath: import("vue").ComputedRef<string>,
 *   open: import("vue").Ref<boolean>,
 *   phase: import("vue").ComputedRef<string>,
 *   sessionId: import("vue").ComputedRef<string>,
 *   withPendingAction: <T>(name: string, label: string, operation: (actionSessionId: string) => Promise<T>) => Promise<T | null>
 * }} options
 */
function useVibe64SessionRenewalZap({ apiPath, open, phase, sessionId, withPendingAction }) {
  const operationId = ref("");
  const feedback = useUiFeedback({ source: "vibe64.sessions.zap" });
  const command = useCommand({
    access: "never",
    apiSuffix: VIBE64_SESSIONS_API_SUFFIX,
    buildCommandOptions: (_model, { context }) => ({
      method: "POST",
      path: String(context?.path || "")
    }),
    buildRawPayload: (_model, { context }) => vibe64RealtimeOriginPayload(context?.body || {}),
    fallbackRunError: ZAP_FAILED,
    messages: { error: ZAP_FAILED },
    ownershipFilter: ROUTE_VISIBILITY_PUBLIC,
    placementSource: "vibe64.sessions.conversation.zap",
    suppressSuccessMessage: true,
    surfaceId: VIBE64_SURFACE_ID,
    writeMethod: "POST"
  });

  /** Forgets the request, so the next opening of the dialog makes a new one. */
  function resetZap() {
    operationId.value = "";
  }

  async function zap() {
    if (phase.value !== "intro" || !apiPath.value) {
      return null;
    }
    if (!operationId.value) {
      operationId.value = pageRandomUUID() ||
        `zap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
    }
    // No label: Zap context keeps its own name while pending, and Prepare handover keeps its own.
    return withPendingAction("zap", "", async (actionSessionId) => {
      const response = await command.run({
        body: { operationId: operationId.value },
        path: vibe64SessionPath(apiPath.value, actionSessionId, "/conversation/zap")
      });
      if (sessionId.value !== actionSessionId) {
        return null;
      }
      if (!response || response.ok === false) {
        throw vibe64ApiError(response, ZAP_FAILED);
      }
      resetZap();
      open.value = false;
      feedback.success(response.zapped === false
        ? "This session's AI hasn't started a conversation yet."
        : "Context reset. Your next message starts a fresh conversation.");
      return response;
    });
  }

  return { resetZap, zap };
}

export { useVibe64SessionRenewalZap };
