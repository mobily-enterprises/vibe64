// The Files tree remembers its open folders per session in this browser. A
// folder remembered open shows its contents once the tree reaches it, and the
// remembered folders of sessions long gone leave browser storage.
import { effectScope, nextTick, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stableLocalStorageKeyPart } from "../../src/lib/browserLocalStorage.js";
import { useVibe64SourceTreeExpansion } from "../../src/composables/useVibe64SourceTreeExpansion.js";

const TREE_STATE_PREFIX = "vibe64:source-editor:tree-state";
const SESSIONS_API_PATH = "/api/projects/shop/vibe64/sessions";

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

function treeStateKey(sessionId) {
  return [TREE_STATE_PREFIX, stableLocalStorageKeyPart(SESSIONS_API_PATH), stableLocalStorageKeyPart(sessionId)].join(":");
}

function directory(path, { children = [], loaded = false } = {}) {
  return { children, hasMore: false, loaded, name: path.split("/").at(-1) || "", path, type: "directory" };
}

function sourceEditor() {
  return {
    loadDirectory: vi.fn(),
    revealedDirectoryPaths: ref([]),
    tree: ref(null),
    treeLoadErrors: ref({}),
    treeLoadingPaths: ref([])
  };
}

let storage;
let scopes;

function treeExpansion(editor, sessionId = "session-1") {
  const scope = effectScope();
  scopes.push(scope);
  return scope.run(() => useVibe64SourceTreeExpansion({
    editor,
    props: { sessionId, sessionsApiPath: SESSIONS_API_PATH }
  }));
}

beforeEach(() => {
  storage = memoryStorage();
  scopes = [];
  vi.stubGlobal("window", { localStorage: storage });
});

afterEach(() => {
  for (const scope of scopes) scope.stop();
  vi.unstubAllGlobals();
});

describe("useVibe64SourceTreeExpansion", () => {
  it("loads each folder it remembers open once the tree reaches it", async () => {
    storage.setItem(treeStateKey("session-1"), JSON.stringify(["src", "src/pages", "removed-since"]));
    const editor = sourceEditor();
    treeExpansion(editor);

    editor.tree.value = directory("", {
      children: [directory("src"), { name: "package.json", path: "package.json", type: "file" }],
      loaded: true
    });
    await nextTick();
    expect(editor.loadDirectory.mock.calls).toEqual([["src"]]);

    editor.tree.value = directory("", {
      children: [directory("src", { children: [directory("src/pages")], loaded: true })],
      loaded: true
    });
    await nextTick();
    expect(editor.loadDirectory.mock.calls).toEqual([["src"], ["src/pages"]]);
  });

  it("leaves a remembered folder alone while it loads, and after its load failed until it is opened again", async () => {
    storage.setItem(treeStateKey("session-1"), JSON.stringify(["lib", "src"]));
    const editor = sourceEditor();
    const expansion = treeExpansion(editor);
    editor.treeLoadingPaths.value = ["src"];
    editor.treeLoadErrors.value = { lib: "Permission denied." };

    editor.tree.value = directory("", { children: [directory("lib"), directory("src")], loaded: true });
    await nextTick();
    expect(editor.loadDirectory).not.toHaveBeenCalled();

    expansion.handleDirectoryOpenChange({ open: false, path: "lib" });
    expansion.handleDirectoryOpenChange({ open: true, path: "lib" });
    expect(editor.loadDirectory.mock.calls).toEqual([["lib"]]);
  });

  it("keeps the open folders of the sessions used most recently, however many sessions this browser has seen", async () => {
    async function rememberedSessionsAfter(sessionCount) {
      storage = memoryStorage();
      vi.stubGlobal("window", { localStorage: storage });
      for (let index = 0; index < sessionCount; index += 1) {
        const expansion = treeExpansion(sourceEditor(), `session-${index}`);
        expansion.handleDirectoryOpenChange({ open: true, path: "src" });
        await nextTick();
      }
      return storage.keys().filter((key) => key.startsWith(`${TREE_STATE_PREFIX}:`) && key !== `${TREE_STATE_PREFIX}:recent`);
    }

    const fewer = await rememberedSessionsAfter(60);
    const more = await rememberedSessionsAfter(120);

    expect(more.length).toBe(fewer.length);
    expect(more).toContain(treeStateKey("session-119"));
    expect(more).not.toContain(treeStateKey("session-0"));
    expect(JSON.parse(storage.getItem(treeStateKey("session-119")))).toEqual(["src"]);
  });

  it("bounds the open folders written before the family kept its index", async () => {
    for (let index = 0; index < 60; index += 1) {
      storage.setItem(treeStateKey(`old-session-${index}`), JSON.stringify(["src"]));
    }
    const expansion = treeExpansion(sourceEditor(), "session-new");
    expansion.handleDirectoryOpenChange({ open: true, path: "lib" });
    await nextTick();

    const records = storage.keys().filter((key) => key.startsWith(`${TREE_STATE_PREFIX}:`) && key !== `${TREE_STATE_PREFIX}:recent`);
    expect(records.length).toBeLessThanOrEqual(50);
    expect(JSON.parse(storage.getItem(treeStateKey("session-new")))).toEqual(["lib"]);
  });
});
