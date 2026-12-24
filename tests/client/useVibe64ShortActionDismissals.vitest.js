// The Save, Update, workspace setup and checkpoint notices a person dismissed
// are remembered per session in this browser. What is remembered stays bounded
// by the latest operations and the sessions used most recently.
import { ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVibe64ShortActionDismissals } from "../../src/composables/useVibe64ShortActionDismissals.js";

const PREFIX = "vibe64:short-action-dismissals:v1";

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

let storage;

function useFreshStorage() {
  storage = memoryStorage();
  vi.stubGlobal("window", { localStorage: storage });
}

beforeEach(useFreshStorage);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useVibe64ShortActionDismissals", () => {
  it("keeps a session's latest dismissed Saves and Updates, however many it has had", () => {
    function rememberedOperationsAfter(operationCount) {
      useFreshStorage();
      const dismissals = useVibe64ShortActionDismissals(ref("shop"), ref("session-1"));
      for (let index = 0; index < operationCount; index += 1) {
        dismissals.dismiss("saveWork", `save-work:operation-${index}`);
      }
      dismissals.dismiss("workspaceSetup", "setup-1");
      const stored = JSON.parse(storage.getItem(`${PREFIX}:shop:session-1`));
      return { dismissals, stored };
    }

    const fewer = rememberedOperationsAfter(40);
    const more = rememberedOperationsAfter(80);

    const operations = ({ stored }) => Object.keys(stored).filter((key) => stored[key] === true);
    expect(operations(more)).toHaveLength(operations(fewer).length);
    expect(more.stored["save-work:operation-79"]).toBe(true);
    expect(more.stored).not.toHaveProperty("save-work:operation-0");
    expect(more.dismissals.state.value["save-work:operation-79"]).toBe(true);
    expect(more.dismissals.state.value.workspaceSetup).toBe("setup-1");
  });

  it("keeps the records of the sessions used most recently, however many sessions this browser has seen", () => {
    function rememberedSessionsAfter(sessionCount) {
      useFreshStorage();
      for (let index = 0; index < sessionCount; index += 1) {
        useVibe64ShortActionDismissals(ref("shop"), ref(`session-${index}`)).dismiss("checkpoint", "checkpoint-1");
      }
      return storage.keys().filter((key) => key.startsWith(`${PREFIX}:`) && key !== `${PREFIX}:recent`);
    }

    const fewer = rememberedSessionsAfter(60);
    const more = rememberedSessionsAfter(120);

    expect(more.length).toBe(fewer.length);
    expect(more).toContain(`${PREFIX}:shop:session-119`);
    expect(more).not.toContain(`${PREFIX}:shop:session-0`);
    expect(useVibe64ShortActionDismissals(ref("shop"), ref("session-119")).state.value.checkpoint).toBe("checkpoint-1");
  });
});
