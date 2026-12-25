import { readFileSync } from "node:fs";
import * as Vue from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { allNodes, compileClientRender, createTreeRenderer } from "./helpers/compiledComponent.js";

const mocks = vi.hoisted(() => ({ data: null, fetching: false, initialLoading: false, reload: null, resourceOptions: null, run: null, sessionId: null, slug: null }));
// As JSKIT's resource answers: isLoading is the first read or any read again (isInitialLoading || isFetching).
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", () => ({
  useEndpointResource: (options) => {
    mocks.resourceOptions = options;
    const isInitialLoading = Vue.ref(mocks.initialLoading);
    const isFetching = Vue.ref(mocks.fetching);
    return { data: mocks.data, isFetching, isInitialLoading, isLoading: Vue.computed(() => isInitialLoading.value || isFetching.value),
      loadError: Vue.ref(""), reload: () => mocks.reload?.() };
  }
}));
vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({ useCommand: () => ({ run: (context) => mocks.run?.(context) }) }));
vi.mock("@/composables/useVibe64ProjectScope.js", () => ({ useVibe64ProjectSlug: () => mocks.slug }));
vi.mock("@/composables/useVibe64SessionSelection.js", () => ({
  useVibe64SessionSelection: () => ({ selectedId: mocks.sessionId })
}));
import PreviewIdentitySettings from "../../src/components/studio/PreviewIdentitySettings.vue";

import {
  PREVIEW_IDENTITIES_ENDPOINT,
  VIBE64_PREVIEW_IDENTITIES_API_SUFFIX,
  previewIdentitiesQueryKey
} from "../../src/lib/studioGateApi.js";

describe("managed app identity settings", () => {
  it("uses a project-scoped Vibe64 API rather than Env or Genesis", () => {
    expect(PREVIEW_IDENTITIES_ENDPOINT).toBe("/api/vibe64/preview-identities");
    expect(VIBE64_PREVIEW_IDENTITIES_API_SUFFIX).toBe("/vibe64/preview-identities");
    expect(previewIdentitiesQueryKey("app", "public", "books")).toEqual([
      "vibe64",
      "project",
      "books",
      "app",
      "public",
      "preview-identities"
    ]);
  });

  it("stores identities in the selected repository source through compact shared feedback", () => {
    const component = readFileSync(new URL(
      "../../src/components/studio/PreviewIdentitySettings.vue",
      import.meta.url
    ), "utf8");
    const page = readFileSync(new URL(
      "../../src/pages/app/project/[slug]/dashboard/access/index.vue",
      import.meta.url
    ), "utf8");

    expect(component).toContain("Managed app identities");
    expect(component).toContain("label=\"App identifier\"");
    expect(component).toContain("label=\"Application value\"");
    expect(component).toContain("PREVIEW_IDENTITIES_ENDPOINT");
    expect(component).toContain("useVibe64SessionSelection");
    expect(component).toContain("selectedSessionId.value || \"baseline\"");
    expect(component).toContain("{ sessionId: selectedSessionId.value }");
    expect(component).toContain(".vibe64/preview-identities.json");
    expect(component).toContain("not passwords or authentication secrets");
    expect(component).toContain("saving ? \"Saving…\" : \"Save\"");
    for (const button of component.matchAll(/<v-btn[\s\S]*?<\/v-btn>/gu)) {
      expect(button[0]).not.toContain(":loading=");
    }
    expect(component).not.toContain("v-if=\"saveError\"");
    expect(component).not.toContain("only in Vibe64 project state");
    expect(component).not.toContain("ENV_");
    expect(component).not.toContain("genesis");
    expect(page).toContain("<PreviewIdentitySettings />");
  });
});

describe("an unsaved managed app identity draft", () => {
  let app;
  afterEach(() => {
    app?.unmount();
    mocks.reload = null;
    mocks.run = null;
  });
  const admin = { name: "admin", type: "email", value: "admin@example.test" };
  const editor = { name: "editor", type: "login", value: "editor" };

  function mount(identities) {
    mocks.data = Vue.ref({ identities });
    mocks.sessionId = Vue.ref("s1");
    mocks.slug = Vue.ref("books");
    const renderer = Vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
    app = renderer.createApp({ ...PreviewIdentitySettings, render: () => null });
    app.provide(Vue.ssrContextKey, { modules: new Set() });
    app.mount({});
    return app._instance.setupState;
  }

  // JSKIT's resource reads again for every event of its kind unless its matches says otherwise.
  it("reads the saved list again on a change of its own project that can change its files, never for another project or a runtime opening", () => {
    mount([admin]);
    const matches = mocks.resourceOptions.realtime.matches || (() => true);
    const readsAgain = (payload) => matches({ event: "vibe64.project.changed", payload }) === true;
    expect(readsAgain({ projectSlug: "books" })).toBe(true);
    expect(readsAgain({ projectSlug: "shop" })).toBe(false);
    for (const reason of ["runtime-opened", "runtime-closed", "github-refreshed", "main-chat-approvals", "repository-workflow-settings"]) {
      expect(readsAgain({ projectSlug: "books", reason }), reason).toBe(false);
    }
  });

  it("follows a newer saved list while it has no edits", async () => {
    const state = mount([admin]);
    mocks.data.value = { identities: [admin, editor] };
    await Vue.nextTick();
    expect(state.identities).toEqual([admin, editor]);
    expect(state.stale).toBe(false);
  });

  it("keeps the person's edits when the saved list changes, and offers to reload it", async () => {
    const state = mount([admin]);
    state.addIdentity();
    state.identities[1].name = "draft";
    mocks.data.value = { identities: [admin, editor] };
    await Vue.nextTick();
    expect(state.identities.map((identity) => identity.name)).toEqual(["admin", "draft"]);
    expect(state.stale).toBe(true);
    expect(state.changed).toBe(true);
    state.resetDraft();
    expect(state.identities).toEqual([admin, editor]);
    expect(state.stale).toBe(false);
    expect(state.changed).toBe(false);
  });

  it("is not stale when the saved list becomes the draft or is refetched unchanged", async () => {
    const state = mount([admin]);
    state.addIdentity();
    Object.assign(state.identities[1], editor);
    mocks.data.value = { identities: [admin] };
    await Vue.nextTick();
    expect(state.stale).toBe(false);
    mocks.data.value = { identities: [admin, editor] };
    await Vue.nextTick();
    expect(state.stale).toBe(false);
    expect(state.changed).toBe(false);
  });

  it("takes the server's normalized list as the draft after the person's own save", async () => {
    const state = mount([admin]);
    state.addIdentity();
    Object.assign(state.identities[1], { name: "Editor ", type: "login", value: "editor" });
    mocks.run = async () => ({ ok: true });
    mocks.reload = async () => {
      mocks.data.value = { identities: [admin, editor] };
      await Vue.nextTick();
    };
    await state.save();
    await Vue.nextTick();
    expect(state.stale).toBe(false);
    expect(state.changed).toBe(false);
    expect(state.identities).toEqual([admin, editor]);
  });

  // The command presents its own refusal and rethrows it: the click must not let it escape.
  it("keeps the draft and reads the saved list again when the server refuses the save, which the command already reported", async () => {
    const state = mount([admin]);
    state.addIdentity();
    Object.assign(state.identities[1], editor);
    mocks.run = async () => { throw new Error("The saved identities changed."); };
    let reloads = 0;
    mocks.reload = async () => { reloads += 1; };
    await expect(state.save()).resolves.toBeUndefined();
    expect(reloads).toBe(1);
    expect(state.changed).toBe(true);
    expect(state.identities).toEqual([admin, editor]);
  });

  it("keeps the draft when the save did not run", async () => {
    const state = mount([admin]);
    state.addIdentity();
    Object.assign(state.identities[1], editor);
    mocks.run = async () => null;
    await state.save();
    expect(state.changed).toBe(true);
    expect(state.identities).toEqual([admin, editor]);
  });

  it("starts a fresh draft for another session's source", async () => {
    const state = mount([admin]);
    state.addIdentity();
    mocks.sessionId.value = "s2";
    mocks.data.value = { identities: [editor] };
    await Vue.nextTick();
    expect(state.identities).toEqual([editor]);
    expect(state.stale).toBe(false);
  });
});

describe("a saved identity list with invalid entries", () => {
  let app;
  afterEach(() => {
    app?.unmount();
    mocks.reload = null;
    mocks.run = null;
  });
  const admin = { name: "admin", type: "email", value: "admin@example.test" };
  const you = { name: "you", type: "login", value: "kim" };
  const reason = "The name \"you\" is reserved by Vibe64 (default, guest and you are). Choose another, such as admin or user.";

  function mount(data) {
    mocks.data = Vue.ref(data);
    mocks.sessionId = Vue.ref("s1");
    mocks.slug = Vue.ref("books");
    const renderer = Vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
    app = renderer.createApp({ ...PreviewIdentitySettings, render: () => null });
    app.provide(Vue.ssrContextKey, { modules: new Set() });
    app.mount({});
    return app._instance.setupState;
  }

  it("shows every entry in its place, marks the invalid one with its reason, and saves once it is renamed", async () => {
    const state = mount({
      identities: [admin],
      invalidIdentities: [{ ...you, code: "vibe64_application_identity_name_reserved", position: 1, reason }]
    });
    expect(state.identities).toEqual([you, admin]);
    expect(state.identityProblems).toEqual([reason, ""]);
    expect(state.savedListNotice).toBe(
      "Preview skips identity 1 (\"you\") until it is fixed. Rename or remove it, then choose Save."
    );
    expect(state.canSave).toBe(false);
    expect(state.saveBlockedReason).toBe("Fix or remove identity 1 (\"you\") to save.");

    state.identities[0].name = "owner";
    await Vue.nextTick();
    expect(state.identityProblems).toEqual(["", ""]);
    expect(state.canSave).toBe(true);
    let saved = null;
    mocks.run = async (context) => {
      saved = context;
      return { ok: true };
    };
    await state.save();
    expect(saved.identities).toEqual([{ ...you, name: "owner" }, admin]);
  });

  it("lets the person remove the invalid entry and keep the valid ones", async () => {
    const state = mount({
      identities: [admin],
      invalidIdentities: [{ ...you, code: "vibe64_application_identity_name_reserved", position: 2, reason }]
    });
    expect(state.identities).toEqual([admin, you]);
    state.removeIdentity(1);
    await Vue.nextTick();
    expect(state.identities).toEqual([admin]);
    expect(state.canSave).toBe(true);
  });

  it("marks an entry the person adds while it is invalid, and refuses to save it", async () => {
    const state = mount({ identities: [admin] });
    state.addIdentity();
    Object.assign(state.identities[1], { name: "guest", type: "email", value: "guest@example.test" });
    await Vue.nextTick();
    expect(state.identityProblems[1]).toMatch(/^The name "guest" is reserved by Vibe64/u);
    expect(state.canSave).toBe(false);
  });

  it("offers Save for an entry whose only problem saving fixes", async () => {
    const viewer = { name: "viewer", type: "email", value: "viewer@example.test" };
    const state = mount({
      identities: [admin],
      invalidIdentities: [{
        ...viewer,
        code: "vibe64_application_identity_fields_unsupported",
        position: 2,
        reason: "It has fields Vibe64 does not use (vibe64User): an identity has only a name, an app identifier and an application value."
      }]
    });
    expect(state.identities).toEqual([admin, viewer]);
    expect(state.identityProblems).toEqual(["", ""]);
    expect(state.savedListNotice).toBe("Preview skips identity 2 (\"viewer\") until it is fixed: It has fields Vibe64 does not use " +
      "(vibe64User): an identity has only a name, an app identifier and an application value. Choose Save to store it without them.");
    expect(state.canSave).toBe(true);
  });

  it("loads a file that is not an identity list, says why, and can replace it", async () => {
    const fileProblem = ".vibe64/preview-identities.json is not valid JSON (Unexpected end of JSON input).";
    const state = mount({ fileProblem, identities: [] });
    expect(state.identities).toEqual([]);
    expect(state.savedListNotice).toBe(`${fileProblem} Preview runs without managed app identities until it is replaced: ` +
      "add the identities you need and choose Save.");
    expect(state.canSave).toBe(true);
  });
});

describe("the identity list's controls, as rendered and pressed", () => {
  // Vitest compiles components for server rendering; this one gets the client render function its template compiles to,
  // and renders without Vuetify, so each Vuetify element stays a plain node carrying its props and listeners.
  const Rendered = compileClientRender({ ...PreviewIdentitySettings },
    new URL("../../src/components/studio/PreviewIdentitySettings.vue", import.meta.url).pathname, "PreviewIdentitySettings.vue");
  const renderer = createTreeRenderer({ camelizeProps: true });
  const textOf = (element) => allNodes(element).map((one) => one.text ?? "").join("").replace(/\s+/gu, " ").trim();
  const buttons = (root, label) => allNodes(root).filter((one) => one.tag === "v-btn" && textOf(one) === label);

  let app;
  afterEach(() => { app?.unmount(); });
  const names = (state) => state.identities.map((identity) => identity.name);

  it("Add identity adds a blank row, Make default moves a later row first, and Remove drops its row", async () => {
    mocks.data = Vue.ref({ identities: [
      { name: "admin", type: "email", value: "admin@example.test" },
      { name: "editor", type: "login", value: "editor" }
    ] });
    mocks.sessionId = Vue.ref("s1");
    mocks.slug = Vue.ref("books");
    const root = { children: [], parent: null, props: {}, tag: "root" };
    app = renderer.createApp(Rendered);
    // The only warning this render may raise is Vue's "Failed to resolve component" for the Vuetify elements it leaves plain.
    app.config.warnHandler = (message) => {
      if (!/Failed to resolve component: v-/u.test(message)) throw new Error(`Unexpected Vue warning: ${message}`);
    };
    app.provide(Vue.ssrContextKey, { modules: new Set() });
    app.mount(root);
    const state = app._instance.setupState;
    await Vue.nextTick();

    // The first identity is the default: it has the chip, and only the others offer Make default.
    expect(buttons(root, "Make default")).toHaveLength(1);
    expect(buttons(root, "Remove")).toHaveLength(2);

    buttons(root, "Add identity")[0].props.onClick();
    await Vue.nextTick();
    expect(names(state)).toEqual(["admin", "editor", ""]);
    expect(buttons(root, "Make default")).toHaveLength(2);

    buttons(root, "Make default")[0].props.onClick();
    await Vue.nextTick();
    expect(names(state)).toEqual(["editor", "admin", ""]);

    buttons(root, "Remove")[1].props.onClick();
    await Vue.nextTick();
    expect(names(state)).toEqual(["editor", ""]);
    expect(buttons(root, "Remove")).toHaveLength(2);
  });

  it("names each row's Make default and Remove buttons for a screen reader, with a position for a row not yet named", async () => {
    mocks.data = Vue.ref({ identities: [
      { name: "admin", type: "email", value: "admin@example.test" },
      { name: "editor", type: "login", value: "editor" }
    ] });
    mocks.sessionId = Vue.ref("s1");
    mocks.slug = Vue.ref("books");
    const root = { children: [], parent: null, props: {}, tag: "root" };
    app = renderer.createApp(Rendered);
    app.config.warnHandler = (message) => {
      if (!/Failed to resolve component: v-/u.test(message)) throw new Error(`Unexpected Vue warning: ${message}`);
    };
    app.provide(Vue.ssrContextKey, { modules: new Set() });
    app.mount(root);
    const state = app._instance.setupState;
    await Vue.nextTick();
    const labelled = (label) => allNodes(root).filter((one) => one.tag === "v-btn" && textOf(one) === label).map((one) => one.props.ariaLabel);
    expect(labelled("Remove")).toEqual(["Remove admin", "Remove editor"]);
    expect(labelled("Make default")).toEqual(["Make editor the default"]);
    state.addIdentity();
    await Vue.nextTick();
    expect(labelled("Remove")).toEqual(["Remove admin", "Remove editor", "Remove identity 3"]);
    expect(labelled("Make default")).toEqual(["Make editor the default", "Make identity 3 the default"]);
  });
});

describe("the editor while the saved identities are read", () => {
  const admin = { name: "admin", type: "email", value: "admin@example.test" };
  afterEach(() => {
    mocks.fetching = false;
    mocks.initialLoading = false;
  });

  async function render(data) {
    mocks.data = Vue.ref(data);
    mocks.sessionId = Vue.ref("s1");
    mocks.slug = Vue.ref("books");
    const app = Vue.createSSRApp({ render: () => Vue.h(PreviewIdentitySettings) });
    app.use(createVuetify());
    return renderToString(app);
  }

  it("stays while a saved list it already shows is read again, and only the first read shows loading", async () => {
    mocks.fetching = true;
    const refetching = await render({ identities: [admin] });
    expect(refetching).toContain("Add identity");
    expect(refetching).not.toContain("vibe64-async-module-state");
    expect(refetching).toMatch(/>\s*Refreshing…\s*</u);

    mocks.initialLoading = true;
    const first = await render(null);
    expect(first).toContain("vibe64-async-module-state");
    expect(first).not.toContain("Add identity");
  });
});
