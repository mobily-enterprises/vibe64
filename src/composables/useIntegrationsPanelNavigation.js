import { computed, ref, watch } from "vue";
import { readLocalStorageJson, writeLocalStorageJson, writeRecentLocalStorageJson } from "@/lib/browserLocalStorage.js";

/**
 * Keeps the Integrations panel where the person left it in this browser: the environment shown for each project, and
 * the integration selected and the search typed for each project, session (or the staging release) and environment.
 * @param {{
 *   dashboardContext: () => import("@/composables/useVibe64SessionToolPane.js").Vibe64DashboardContext,
 *   environment: import("vue").Ref<string>,
 *   projectSlug: import("vue").Ref<string>,
 *   selectedId: import("vue").Ref<string>
 * }} options
 */
function useIntegrationsPanelNavigation({ dashboardContext, environment, projectSlug, selectedId }) {
  const staging = computed(() => environment.value === "staging");
  watch([projectSlug, () => dashboardContext().stagingIntegrationsApiPath], ([slug, apiPath]) => {
    environment.value = apiPath && readLocalStorageJson(`vibe64:integrations:environment:${slug}`, "development") === "staging"
      ? "staging" : "development";
  }, { immediate: true, flush: "sync" });
  watch(environment, (value) => {
    writeLocalStorageJson(`vibe64:integrations:environment:${projectSlug.value}`, value);
  });
  const search = ref("");
  const navigationKey = computed(() => `vibe64:integrations:${encodeURIComponent(projectSlug.value)}:${staging.value ? 'staging' : encodeURIComponent(dashboardContext().sessionId || "")}:${environment.value}`);
  watch(navigationKey, (key) => {
    const saved = readLocalStorageJson(key, {});
    selectedId.value = typeof saved?.selectedId === "string" ? saved.selectedId : "";
    search.value = typeof saved?.search === "string" ? saved.search : "";
  }, { immediate: true, flush: "sync" });
  watch([selectedId, search], () => {
    // One record per session: only the sessions used most recently keep theirs.
    if (staging.value || dashboardContext().sessionId) writeRecentLocalStorageJson("vibe64:integrations", navigationKey.value, {
      selectedId: selectedId.value, search: search.value
    });
  });
  return { navigationKey, staging, search };
}

export { useIntegrationsPanelNavigation };
