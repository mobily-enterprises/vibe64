import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as StudioUrls from "../../src/lib/studioUrls.js";
import * as VersionLabels from "../../src/lib/vibe64RepositoryVersionLabels.js";
import * as SessionRequestConfig from "../../src/lib/vibe64SessionRequestConfig.js";
import { allNodes, compiledUi, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";

// The repository screens' dialogs and difference as a person meets them: each dialog is named by its own title, so a
// screen reader says what opened; why Bring in waits is written beside its disabled button, not only in a tooltip it
// can never show; and the difference takes its colours from the app's theme, so dark theme never keeps light rows.

const VUETIFY = ["v-alert", "v-btn", "v-card", "v-card-actions", "v-card-text", "v-card-title", "v-chip", "v-dialog",
  "v-icon", "v-list", "v-list-item", "v-list-item-subtitle", "v-list-item-title", "v-skeleton-loader", "v-spacer",
  "v-text-field", "v-select", "v-sheet", "v-menu", "v-badge", "v-divider", "v-avatar"];
const source = (name) => path.resolve("src/components/studio/repository", name);
const settle = async () => { for (let round = 0; round < 8; round += 1) await Vue.nextTick(); };
const isOpen = (props) => Boolean(props["model-value"] ?? props.modelValue);

// A Vuetify component as its own tag, keeping its attributes and every slot; a closed dialog draws nothing.
function widget(tag) {
  return Vue.defineComponent({
    inheritAttrs: false,
    setup: (_props, { attrs, slots }) => () => (tag === "v-dialog" && !isOpen(attrs)
      ? null
      : Vue.h(tag, attrs, Object.values(slots).flatMap((slot) => slot({ props: {} }))))
  });
}
const plain = { default: widget("div") };

const apps = [];
function mount(component, props) {
  const root = { children: [] };
  const app = createTreeRenderer().createApp({ render: () => Vue.h(component, props) });
  for (const tag of VUETIFY) app.component(tag, widget(tag));
  app.mount(root);
  apps.push(app);
  return { root, state: app._instance.subTree.component.setupState };
}
afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
  vi.unstubAllGlobals();
});

// Each open dialog's name: the text of the element its aria-labelledby points to (null when it names none).
function dialogNames(root) {
  return allNodes(root).filter((node) => node.tag === "v-dialog").map((dialog) => {
    const id = dialog.props["aria-labelledby"];
    const title = id ? allNodes(dialog).find((node) => node.props?.id === id) : null;
    return title ? textOf(title).trim() : null;
  });
}

describe("the Bring in a branch dialog", () => {
  it("is named by its title", async () => {
    const dialog = compiledUi(source("Vibe64BringInBranchDialog.vue"), {
      vue: Vue,
      "@jskit-ai/http-web/client/composables/useEndpointResource": {
        useEndpointResource: () => ({ data: Vue.ref(null), isFetching: Vue.ref(false), isInitialLoading: Vue.ref(false),
          loadError: Vue.ref(""), reload: vi.fn() })
      },
      "@jskit-ai/http-web/client/components/SelectField": plain,
      "@jskit-ai/shell-web/client/directives/vPending": { vPending: {} },
      "@/lib/studioUrls.js": StudioUrls,
      "@/lib/vibe64SessionRequestConfig.js": SessionRequestConfig
    }, "repository-dialogs-bring-in");
    const { root } = mount(dialog, { bringIn: vi.fn(), modelValue: true, projectContext: { slug: "shop" }, sessionBranch: "tony" });
    await settle();
    expect(dialogNames(root)).toEqual(["Bring in a branch"]);
  });
});

describe("a branch of the Branches tab", () => {
  const branch = { name: "feature/search", ahead: 1, behind: 0, subject: "Add search", author: "Ada", committedAt: "2026-12-01T10:00:00.000Z" };
  const reason = "Wait for the session’s current repository operation to finish.";

  function mountBranches(dashboardContext) {
    const overview = { isInitialLoading: Vue.ref(false), loadError: Vue.ref(""), items: Vue.ref([branch]), hasMore: Vue.ref(false),
      isLoadingMore: Vue.ref(false), pages: Vue.ref([{ base: "tony", total: 1 }]), reload: vi.fn() };
    const compare = { isInitialLoading: Vue.ref(false), loadError: Vue.ref(""), reload: vi.fn(),
      data: Vue.ref({ branch: branch.name, commits: [], files: [] }) };
    const branches = compiledUi(source("Vibe64RepositoryBranches.vue"), {
      vue: Vue,
      "@jskit-ai/http-web/client/composables/useEndpointResource": { useEndpointResource: () => compare },
      "@jskit-ai/http-web/client/composables/usePagedCollection": { usePagedCollection: () => overview },
      "@jskit-ai/http-web/client/lib/httpClient": { getHttpWebClient: () => ({ request: vi.fn() }) },
      "@jskit-ai/shell-web/client/directives/vPending": { vPending: {} },
      "@/components/studio/Vibe64DashboardPageHeader.vue": plain,
      "@/lib/studioUrls.js": StudioUrls,
      "@/lib/vibe64RepositoryVersionLabels.js": VersionLabels,
      "@/lib/vibe64SessionRequestConfig.js": SessionRequestConfig
    }, "repository-dialogs-branches");
    return mount(branches, { dashboardContext: { projectContext: { slug: "shop" }, sessionId: "session-1",
      workState: { destination: { branch: "tony" } }, requestUpdateWork: vi.fn(), ...dashboardContext } });
  }
  const bringInButton = (root) => allNodes(root).find((node) => node.tag === "v-btn" && textOf(node).includes("Bring feature/search into"));

  it("opens as a dialog named by the branch, and says beside the disabled Bring in why it waits", async () => {
    const { root, state } = mountBranches({ sourceOperationsSuspended: true });
    state.openBranch(branch);
    await settle();
    expect(dialogNames(root)).toEqual(["feature/search"]);
    const button = bringInButton(root);
    expect(button.props.disabled).toBe(true);
    const shown = allNodes(root).find((node) => node.tag && node.props?.id && textOf(node).trim() === reason);
    expect(shown, "the reason is text on the screen, not only a title").toBeTruthy();
    expect(button.props["aria-describedby"]).toBe(shown.props.id);
    // A disabled button takes no pointer, so the title that hover shows sits on its wrapper.
    expect(button.parent.props.title).toBe(reason);
  });

  it("says nothing about waiting while Bring in is ready", async () => {
    const { root, state } = mountBranches({ sourceOperationsSuspended: false });
    state.openBranch(branch);
    await settle();
    const button = bringInButton(root);
    expect(button.props.disabled).toBe(false);
    expect(textOf(root)).not.toContain(reason);
    expect(button.props["aria-describedby"]).toBeUndefined();
    expect(button.parent.props.title).toBeFalsy();
  });
});

describe("the local Git controls' dialogs", () => {
  beforeEach(() => {
    vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
    vi.stubGlobal("window", Object.assign(new EventTarget(), { location: new URL("http://studio.test/app/project/shop") }));
  });

  it("are each named by their own title", async () => {
    const target = { remote: "company", branch: "trunk", url: "https://git.example.test/shop.git" };
    const repository = { ok: true, supported: true, branch: "trunk", head: "h".repeat(40), remotes: [{ name: "company", url: target.url }],
      localBranches: ["trunk"], upstream: target, push: target, incoming: 0, localAhead: 0, outgoing: 1, error: "",
      review: { branch: "trunk", head: "h".repeat(40) } };
    const controls = compiledUi(source("Vibe64LocalRemoteControls.vue"), {
      vue: Vue,
      vuetify: { useDisplay: () => ({ xs: Vue.ref(false) }) },
      "@jskit-ai/http-web/client/lib/httpClient": { getHttpWebClient: () => ({ request: async () => repository }) },
      "@jskit-ai/http-web/client/composables/useUiFeedback": { useUiFeedback: () => ({ error: vi.fn(), success: vi.fn() }) },
      "@/lib/studioUrls.js": StudioUrls,
      "@/lib/vibe64ApiResponses.js": { vibe64ApiError: (result, fallback) => new Error(result?.error || fallback) },
      "@/components/common/Vibe64CopyCommand.vue": plain
    }, "repository-dialogs-local-remote");
    const { root, state } = mount(controls, { project: { slug: "shop", repositoryMode: "local_source" } });
    await settle();
    expect(state.state?.branch).toBe("trunk");

    state.openSettings();
    await settle();
    expect(dialogNames(root)).toEqual(["Remote settings"]);
    state.settingsOpen = false;
    state.openBranch("create");
    await settle();
    expect(dialogNames(root)).toEqual(["Create and switch branch"]);
    state.branchAction = "";
    state.review("push");
    await settle();
    expect(dialogNames(root)).toEqual(["Push saved work"]);
  });
});

describe("a file's difference", () => {
  const diffPath = source("Vibe64RepositoryDiff.vue");

  // Every colour diff2html draws a light difference with: the custom properties its stylesheet declares on :root.
  function diff2htmlColourProperties() {
    const css = readFileSync(path.resolve("node_modules/diff2html/bundles/css/diff2html.min.css"), "utf8");
    const rootBlock = css.match(/:root\{([^}]*)\}/u)?.[1] || "";
    return [...rootBlock.matchAll(/(--d2h-[a-z-]+):/gu)].map(([, name]) => name).filter((name) => !name.startsWith("--d2h-dark-"));
  }
  // The declarations of the difference's own container, from its component style.
  function containerDeclarations() {
    const style = parse(readFileSync(diffPath, "utf8"), { filename: diffPath }).descriptor.styles
      .map((block) => block.content).join("\n").replace(/\/\*[\s\S]*?\*\//gu, "");
    const declarations = new Map();
    for (const [, selectors, body] of style.matchAll(/([^{}]+)\{([^}]*)\}/gu)) {
      if (!selectors.split(",").some((entry) => entry.trim() === ".vibe64-repository-diff__rendered")) continue;
      for (const declaration of body.split(";")) {
        const at = declaration.indexOf(":");
        if (at > 0) declarations.set(declaration.slice(0, at).trim(), declaration.slice(at + 1).trim());
      }
    }
    return declarations;
  }

  it("draws with diff2html's plain colours, every one of them taken from the app's theme", async () => {
    const Diff = compiledUi(diffPath, {
      vue: Vue,
      diff2html: await import("diff2html"),
      "diff2html/bundles/css/diff2html.min.css": { },
      "@/components/studio/StudioErrorNotice.vue": plain
    }, "repository-dialogs-diff");
    const { root } = mount(Diff, { payload: { diff: "diff --git a/a.md b/a.md\n--- a/a.md\n+++ b/a.md\n@@ -1 +1,2 @@\n one\n+two\n" } });
    const rendered = allNodes(root).find((node) => node.props?.class === "vibe64-repository-diff__rendered");
    // The plain scheme is the one whose colours the container sets; diff2html's own dark palette is not the app's.
    expect(rendered.props.innerHTML).toContain("d2h-light-color-scheme");

    const names = diff2htmlColourProperties();
    expect(names).toEqual(expect.arrayContaining(["--d2h-bg-color", "--d2h-ins-bg-color", "--d2h-info-bg-color", "--d2h-del-bg-color"]));
    const declarations = containerDeclarations();
    const unthemed = names.filter((name) => !/var\(--v-theme-[a-z-]+\)/u.test(declarations.get(name) || ""));
    expect(unthemed, "diff2html colours the container leaves at diff2html's light values").toEqual([]);
  });
});
