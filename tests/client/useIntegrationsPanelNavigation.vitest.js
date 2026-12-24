// The Integrations panel keeps where the person left it per session in this browser: the integration selected and the
// search typed. Only the sessions used most recently keep theirs, so browser storage stays bounded.
import { effectScope, nextTick, reactive, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useIntegrationsPanelNavigation } from "../../src/composables/useIntegrationsPanelNavigation.js";

const FAMILY = "vibe64:integrations";

function memoryStorage() {
  const items = new Map();
  return {
    get length() {
      return items.size;
    },
    getItem: (key) => (items.has(key) ? items.get(key) : null),
    key: (index) => [...items.keys()][index] ?? null,
    keys: () => [...items.keys()],
    removeItem: (key) => {
      items.delete(key);
    },
    setItem: (key, value) => {
      items.set(key, String(value));
    }
  };
}

function navigationKey(sessionId) {
  return `${FAMILY}:shop:${sessionId}:development`;
}

let storage;
let scopes;

function useFreshStorage() {
  storage = memoryStorage();
  vi.stubGlobal("window", { localStorage: storage });
}

function integrationsPanel(sessionId) {
  const context = reactive({ sessionId, stagingIntegrationsApiPath: "" });
  const selectedId = ref("");
  const scope = effectScope();
  scopes.push(scope);
  const navigation = scope.run(() => useIntegrationsPanelNavigation({
    dashboardContext: () => context,
    environment: ref("development"),
    projectSlug: ref("shop"),
    selectedId
  }));
  return { context, navigation, selectedId };
}

function sessionRecords() {
  return storage.keys().filter((key) => key.startsWith(`${FAMILY}:`) && key !== `${FAMILY}:recent` &&
    !key.startsWith(`${FAMILY}:environment:`));
}

beforeEach(() => {
  useFreshStorage();
  scopes = [];
});

afterEach(() => {
  for (const scope of scopes) scope.stop();
  vi.unstubAllGlobals();
});

describe("useIntegrationsPanelNavigation", () => {
  it("keeps the place of the sessions used most recently, however many sessions this browser has seen", async () => {
    async function rememberedSessionsAfter(sessionCount) {
      useFreshStorage();
      const panel = integrationsPanel("session-0");
      for (let index = 0; index < sessionCount; index += 1) {
        panel.context.sessionId = `session-${index}`;
        panel.selectedId.value = `calendar-${index}`;
        panel.navigation.search.value = `search ${index}`;
        await nextTick();
      }
      return { panel, records: sessionRecords() };
    }

    const fewer = await rememberedSessionsAfter(60);
    const more = await rememberedSessionsAfter(120);

    expect(more.records.length).toBe(fewer.records.length);
    expect(more.records.length).toBeLessThanOrEqual(50);
    expect(more.records).toContain(navigationKey("session-119"));
    expect(more.records).not.toContain(navigationKey("session-0"));

    // A session used recently gets its selected integration and search back.
    more.panel.context.sessionId = "session-100";
    expect(more.panel.selectedId.value).toBe("calendar-100");
    expect(more.panel.navigation.search.value).toBe("search 100");
  });

  it("bounds the places written before the family kept its index, and leaves the panel's other records alone", async () => {
    for (let index = 0; index < 60; index += 1) {
      storage.setItem(navigationKey(`old-session-${index}`), JSON.stringify({ selectedId: "calendar", search: "" }));
    }
    storage.setItem(`${FAMILY}:environment:shop`, JSON.stringify("staging"));
    const panel = integrationsPanel("session-new");
    panel.selectedId.value = "calendar";
    await nextTick();

    expect(sessionRecords().length).toBeLessThanOrEqual(50);
    expect(sessionRecords()).toContain(navigationKey("session-new"));
    expect(JSON.parse(storage.getItem(`${FAMILY}:environment:shop`))).toBe("staging");
  });
});
