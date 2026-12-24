import { computed, ref, watch } from "vue";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import {
  readLocalStorageJson,
  writeRecentLocalStorageJson
} from "@/lib/browserLocalStorage.js";

const SHORT_ACTION_DISMISSALS_STORAGE_PREFIX = "vibe64:short-action-dismissals:v1";
// Only the session's latest Save and Update show a notice; older dismissed ones need no record.
const DISMISSED_OPERATIONS_KEPT = 20;

// Keeps the record's latest dismissed Save and Update operations (each stored as `<key>: true`), in the order dismissed.
function withLatestDismissedOperations(record) {
  const operations = Object.keys(record).filter((key) => record[key] === true);
  const forgotten = new Set(operations.slice(0, Math.max(0, operations.length - DISMISSED_OPERATIONS_KEPT)));
  return Object.fromEntries(Object.entries(record).filter(([key]) => !forgotten.has(key)));
}

// Per session, the Save/Update, workspace setup and checkpoint activities the
// person dismissed, kept in browser storage for the sessions used most recently.
function useVibe64ShortActionDismissals(projectSlug, sessionId) {
  const state = ref({
    saveWork: "",
    workspaceSetup: "",
    checkpoint: ""
  });
  const storageKey = computed(() => {
    const slug = normalizeText(projectSlug.value);
    const selectedSessionId = sessionId.value;
    return slug && selectedSessionId
      ? `${SHORT_ACTION_DISMISSALS_STORAGE_PREFIX}:${encodeURIComponent(slug)}:${encodeURIComponent(selectedSessionId)}`
      : "";
  });

  watch(storageKey, (key) => {
    const stored = readLocalStorageJson(key, {});
    state.value = {
      ...stored,
      saveWork: normalizeText(stored?.saveWork),
      workspaceSetup: normalizeText(stored?.workspaceSetup),
      checkpoint: normalizeText(stored?.checkpoint)
    };
  }, { flush: "sync", immediate: true });

  function dismiss(name, activityKey = "") {
    const key = normalizeText(activityKey);
    if (!key || !storageKey.value) {
      return false;
    }
    const { [key]: _earlier, ...record } = { ...readLocalStorageJson(storageKey.value, {}), ...state.value };
    state.value = withLatestDismissedOperations({
      ...record,
      // Save and Update can alternate; neither may forget a dismissed operation.
      ...(name === "saveWork" ? { [key]: true } : { [name]: key })
    });
    write();
    return true;
  }

  function write() {
    writeRecentLocalStorageJson(SHORT_ACTION_DISMISSALS_STORAGE_PREFIX, storageKey.value, state.value);
  }

  function clear(name) {
    state.value = { ...state.value, [name]: "" };
    if (storageKey.value) {
      write();
    }
  }

  // Shows one dismissed notice again, for the person who asks to see it.
  function restore(name, activityKey = "") {
    const key = normalizeText(activityKey);
    if (!key || !storageKey.value) {
      return false;
    }
    const { [key]: _dismissed, ...kept } = { ...readLocalStorageJson(storageKey.value, {}), ...state.value };
    state.value = { ...kept, ...(kept[name] === key ? { [name]: "" } : {}) };
    write();
    return true;
  }

  return { clear, dismiss, restore, state };
}

export { useVibe64ShortActionDismissals };
