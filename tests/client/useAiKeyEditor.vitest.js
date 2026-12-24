import { createRenderer, ref, ssrContextKey } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ route: { query: {} }, replace: null }));
vi.mock("vue-router", () => ({ useRoute: () => mocks.route, useRouter: () => ({ replace: mocks.replace }) }));
import { useAiKeyEditor } from "../../packages/vibe64-accounts/src/client/composables/useAiKeyEditor.js";

// The OpenCode key editor's save: a key the provider accepts moves on to the connection's routing step, and one it
// refuses stays typed with the refusal shown, so it can be corrected.

const REVISION = `sha256:${"a".repeat(64)}`;
const PROVIDER = { id: "deepseek", label: "DeepSeek", definitionRevision: REVISION,
  connectionPolicy: { accessLabel: "Workspace use", billingLabel: "Billed by DeepSeek" } };

let app;
beforeEach(() => {
  vi.stubGlobal("document", { activeElement: {} });
  mocks.route = { query: { providerId: "deepseek", providerLabel: "DeepSeek", providerRevision: REVISION, keep: "yes" } };
  mocks.replace = vi.fn(async () => {});
});
afterEach(() => {
  app?.unmount();
  app = null;
  vi.unstubAllGlobals();
});

/** The editor open on DeepSeek with its catalogue definition confirmed. */
async function openEditor({ saveConnection = vi.fn(async () => ({ ok: true })) } = {}) {
  const options = {
    followRoute: false, owner: ref(true), emit: vi.fn(), addAiOpen: ref(false), providerPickerOpen: ref(false),
    configuredProviderIds: ref(new Set()), catalogProviderId: ref(""), catalogEngine: ref({ page: { total: 2 } }),
    catalogLoadError: ref(""), catalogProvider: ref(PROVIDER), connections: ref([]), reloadCatalog: vi.fn(async () => {}),
    saveConnection, savingProviderId: ref("")
  };
  const renderer = createRenderer({ createComment: (text) => ({ text }), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ setup() { options.editor = useAiKeyEditor(options); return () => null; } });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  await options.editor.chooseProvider({ id: "deepseek", label: "DeepSeek" });
  expect(options.editor.editorProviderRevision.value).toBe(REVISION);
  return options;
}

it("asks for a key instead of saving an empty one", async () => {
  const { editor, saveConnection, emit } = await openEditor();
  editor.editorApiKey.value = "   ";
  await editor.saveEditor();
  expect(editor.editorError.value).toBe("Enter the provider API key.");
  expect([saveConnection, emit].map((fn) => fn.mock.calls.length)).toEqual([0, 0]);
});

it("saves the key with its provider and revision, then moves to the routing step and clears the key", async () => {
  const { editor, saveConnection, emit } = await openEditor();
  editor.editorApiKey.value = "typed-key";
  editor.editorApiKeyVisible.value = true;
  expect(editor.editorCanSave.value).toBe(true);
  await editor.saveEditor();
  expect(saveConnection).toHaveBeenCalledWith({ apiKey: "typed-key", label: "DeepSeek", providerId: "deepseek", providerRevision: REVISION });
  expect([editor.editorApiKey.value, editor.editorApiKeyVisible.value, editor.editorRoutingPending.value, editor.editorError.value])
    .toEqual(["", false, true, ""]);
  expect(editor.editorRoutingSetupError.value).toBe("");
  expect(mocks.replace).toHaveBeenCalledWith({ query: { keep: "yes" } });
  expect(emit.mock.calls).toEqual([["changed"]]);
  editor.finishConnectionRouting();
  expect([editor.editorRoutingPending.value, editor.editorOpen.value, emit.mock.calls.at(-1)]).toEqual([false, false, ["connected"]]);
});

it("shows a routing setup problem the save reports, still connected", async () => {
  const { editor } = await openEditor({ saveConnection: vi.fn(async () => ({ ok: true, routing: { ok: false, error: "Routing is unavailable." } })) });
  editor.editorApiKey.value = "typed-key";
  await editor.saveEditor();
  expect([editor.editorRoutingPending.value, editor.editorRoutingSetupError.value]).toEqual([true, "Routing is unavailable."]);
});

it("keeps the typed key and shows the provider's refusal of it, sending the person nowhere", async () => {
  const refusal = Object.assign(new Error("Rejected."), { fieldErrors: { apiKey: "DeepSeek rejected this key." } });
  const { editor, saveConnection, emit } = await openEditor({ saveConnection: vi.fn(async () => { throw refusal; }) });
  editor.editorApiKey.value = "typed-key";
  await editor.saveEditor();
  expect(saveConnection).toHaveBeenCalledTimes(1);
  expect(editor.editorError.value).toBe("DeepSeek rejected this key.");
  expect([editor.editorApiKey.value, editor.editorRoutingPending.value, editor.editorOpen.value]).toEqual(["typed-key", false, true]);
  expect([mocks.replace.mock.calls.length, emit.mock.calls.length]).toEqual([0, 0]);
  // The refusal blocks saving again until the key form clears it on input.
  expect(editor.editorCanSave.value).toBe(false);
});

it("treats a save that answers not-ok as nothing saved", async () => {
  const { editor, emit } = await openEditor({ saveConnection: vi.fn(async () => ({ ok: false })) });
  editor.editorApiKey.value = "typed-key";
  await editor.saveEditor();
  expect([editor.editorApiKey.value, editor.editorRoutingPending.value, mocks.replace.mock.calls.length, emit.mock.calls.length])
    .toEqual(["typed-key", false, 0, 0]);
});
