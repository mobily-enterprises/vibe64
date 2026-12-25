// Finding source in the session's source editor (useVibe64SourceEditorDiscovery.js): Enter in Open file opens the first
// file matching what the person typed. 23 Dec 2026: Enter pressed within the 120 ms pause, or while the new query's
// matches were on their way, opened the previous query's first match.
import { ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ request: null }));
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({ getHttpWebClient: () => ({ request: mocks.request }) }));
import { SOURCE_EDITOR_FILE_MATCH_DELAY_MS, SOURCE_EDITOR_SEARCH_DELAY_MS, useVibe64SourceEditorDiscovery } from "../../src/composables/useVibe64SourceEditorDiscovery.js";

const FILES = {
  helper: [{ path: "src/lib/helper.js", name: "helper.js" }],
  "edit.vue": [{ path: "src/components/Edit.vue", name: "Edit.vue" }]
};
function discovery() {
  const openFile = vi.fn(async () => true);
  mocks.request = vi.fn(async (url) => ({ ok: true, files: FILES[new URL(url, "http://local.test").searchParams.get("q")] || [] }));
  const editor = useVibe64SourceEditorDiscovery({
    canLoad: ref(true), currentActive: ref(true), currentSessionId: ref("s-1"),
    currentSessionsApiPath: ref("/api/app/shop/vibe64/sessions"), disposed: ref(false), openFile
  });
  return { editor, openFile };
}
afterEach(() => { vi.useRealTimers(); });

describe("Open file", () => {
  it("opens the first match of the query typed, even when Enter comes before that query's matches", async () => {
    vi.useFakeTimers();
    const { editor, openFile } = discovery();
    editor.updateFileQuery("helper");
    await vi.advanceTimersByTimeAsync(SOURCE_EDITOR_FILE_MATCH_DELAY_MS);
    expect(editor.fileMatches.value.map(({ path }) => path)).toEqual(["src/lib/helper.js"]);

    // A pasted query, and Enter at once: the helper file is not what was asked for.
    editor.updateFileQuery("edit.vue");
    await editor.openFirstFileMatch();
    await vi.advanceTimersByTimeAsync(0);
    expect(openFile).toHaveBeenCalledTimes(1);
    expect(openFile).toHaveBeenCalledWith("src/components/Edit.vue");
  });

  it("opens nothing when the query typed matches no file", async () => {
    vi.useFakeTimers();
    const { editor, openFile } = discovery();
    editor.updateFileQuery("helper");
    await vi.advanceTimersByTimeAsync(SOURCE_EDITOR_FILE_MATCH_DELAY_MS);
    editor.updateFileQuery("nothing-like-it");
    await editor.openFirstFileMatch();
    await vi.advanceTimersByTimeAsync(SOURCE_EDITOR_FILE_MATCH_DELAY_MS);
    expect(openFile).not.toHaveBeenCalled();
  });

  it("opens the loaded first match at once when the matches are the query's own", async () => {
    vi.useFakeTimers();
    const { editor, openFile } = discovery();
    editor.updateFileQuery("helper");
    await vi.advanceTimersByTimeAsync(SOURCE_EDITOR_FILE_MATCH_DELAY_MS);
    const reads = mocks.request.mock.calls.length;
    await editor.openFirstFileMatch();
    expect(openFile).toHaveBeenCalledWith("src/lib/helper.js");
    expect(mocks.request.mock.calls.length).toBe(reads);
    expect(editor.fileQuery.value).toBe("");
  });
});

// Quality pass, 25 Dec 2026: typing in Find in files blanked the results at once and said "No results." for the 260 ms
// before the search began.
describe("Find in files", () => {
  it("says it is searching from the first keystroke, keeping the last results until the new ones arrive", async () => {
    vi.useFakeTimers();
    mocks.request = vi.fn(async (url) => ({
      ok: true,
      results: [{ path: `${new URL(url, "http://local.test").searchParams.get("q")}.js`, line: 1, column: 1, preview: "x" }]
    }));
    const search = useVibe64SourceEditorDiscovery({
      canLoad: ref(true), currentActive: ref(true), currentSessionId: ref("s-1"),
      currentSessionsApiPath: ref("/api/app/shop/vibe64/sessions"), disposed: ref(false), openFile: vi.fn()
    });
    search.updateSearchQuery("ab");
    expect(search.searchLoading.value).toBe(true);
    expect(mocks.request).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(SOURCE_EDITOR_SEARCH_DELAY_MS);
    expect(search.searchLoading.value).toBe(false);
    expect(search.searchResults.value.map(({ path }) => path)).toEqual(["ab.js"]);

    search.updateSearchQuery("abc");
    expect(search.searchLoading.value).toBe(true);
    expect(search.searchResults.value.map(({ path }) => path)).toEqual(["ab.js"]);
    await vi.advanceTimersByTimeAsync(SOURCE_EDITOR_SEARCH_DELAY_MS);
    expect(search.searchResults.value.map(({ path }) => path)).toEqual(["abc.js"]);
    expect(search.searchLoading.value).toBe(false);

    search.updateSearchQuery("  ");
    expect(search.searchLoading.value).toBe(false);
    expect(search.searchResults.value).toEqual([]);
  });

  it("does not claim to be searching when nothing can be searched", () => {
    const search = useVibe64SourceEditorDiscovery({
      canLoad: ref(false), currentActive: ref(true), currentSessionId: ref("s-1"),
      currentSessionsApiPath: ref("/api/app/shop/vibe64/sessions"), disposed: ref(false), openFile: vi.fn()
    });
    search.updateSearchQuery("ab");
    expect(search.searchLoading.value).toBe(false);
  });
});
