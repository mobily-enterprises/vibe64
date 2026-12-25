import { computed, ref } from "vue";
import { getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { leaveApp } from "@jskit-ai/shell-web/client/navigation/documentNavigation";
import { CONNECTED_AGENTS_API_PATH } from "@local/vibe64-colleague/shared/connected-agents";

/**
 * The Connected agents page's state: an agent's sign-in waiting for the person, the agents that act for them, and
 * their personal access tokens. Every request is the person's own signed-in browser's.
 * @param {{ requestId?: () => string }} [options]
 */
function useVibe64ConnectedAgents({ requestId = () => "" } = {}) {
  const http = getHttpWebClient();
  const agents = ref([]);
  const tokens = ref([]);
  const pending = ref(null);
  const pendingError = ref("");
  const loadError = ref("");
  // Whether the first read of the lists has finished, so the page shows a placeholder, not "none yet", until then.
  const loaded = ref(false);
  const loading = computed(() => !loaded.value);
  const busy = ref("");
  const created = ref(null);
  const mcpAddress = computed(() => (typeof window === "undefined" ? "/mcp" : `${window.location.origin}/mcp`));

  const messageOf = (error, fallback) => String(error?.message || "").trim() || fallback;

  async function load() {
    loadError.value = "";
    try {
      const listed = await http.request(CONNECTED_AGENTS_API_PATH, { method: "GET" });
      agents.value = listed.agents || [];
      tokens.value = listed.tokens || [];
    } catch (error) {
      loadError.value = messageOf(error, "Your connected agents could not load.");
    } finally {
      loaded.value = true;
    }
  }

  async function loadRequest() {
    const id = requestId();
    pending.value = null;
    pendingError.value = "";
    if (!id) return;
    try {
      pending.value = { requestId: id, ...await http.request(`${CONNECTED_AGENTS_API_PATH}/requests?requestId=${encodeURIComponent(id)}`, { method: "GET" }) };
    } catch (error) {
      pendingError.value = messageOf(error, "This sign-in request has ended. Start the agent's sign-in again.");
    }
  }

  /** The person's answer; the browser then returns to the agent with it. */
  async function answer(approve) {
    if (!pending.value) return;
    busy.value = approve ? "approve" : "decline";
    try {
      const result = await http.request(`${CONNECTED_AGENTS_API_PATH}/requests`, {
        method: "POST",
        body: { requestId: pending.value.requestId, approve }
      });
      pending.value = null;
      // The agent's own callback: Back from it must not answer the request again.
      leaveApp(result.redirectTo, { replace: true });
    } catch (error) {
      // The card shows the error in place of the buttons: the sign-in starts again from the agent.
      pending.value = null;
      pendingError.value = messageOf(error, "Your answer was not recorded. Start the agent's sign-in again.");
    } finally {
      busy.value = "";
    }
  }

  async function revoke(grantId) {
    busy.value = `revoke:${grantId}`;
    try {
      await http.request(`${CONNECTED_AGENTS_API_PATH}/revoke`, { method: "POST", body: { grantId } });
      await load();
    } catch (error) {
      loadError.value = messageOf(error, "The agent was not revoked. Try again.");
    } finally {
      busy.value = "";
    }
  }

  /**
   * A token expires after 90 days unused unless `neverExpires`.
   * @returns {Promise<boolean>} whether the token was created
   */
  async function createToken(name, { neverExpires = false } = {}) {
    busy.value = "token";
    created.value = null;
    try {
      const body = neverExpires ? { name, neverExpires: true } : { name };
      created.value = await http.request(`${CONNECTED_AGENTS_API_PATH}/tokens`, { method: "POST", body });
      await load();
      return true;
    } catch (error) {
      loadError.value = messageOf(error, "The token was not created. Try again.");
      return false;
    } finally {
      busy.value = "";
    }
  }

  async function revokeToken(tokenId) {
    busy.value = `token:${tokenId}`;
    try {
      await http.request(`${CONNECTED_AGENTS_API_PATH}/tokens/revoke`, { method: "POST", body: { tokenId } });
      if (created.value?.tokenId === tokenId) created.value = null;
      await load();
    } catch (error) {
      loadError.value = messageOf(error, "The token was not revoked. Try again.");
    } finally {
      busy.value = "";
    }
  }

  return { agents, tokens, pending, pendingError, loadError, loading, busy, created, mcpAddress, load, loadRequest, answer, revoke, createToken, revokeToken };
}

export { useVibe64ConnectedAgents };
