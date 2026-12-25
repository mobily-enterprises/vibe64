import path from "node:path";
import * as Vue from "vue";
import { renderToString } from "vue/server-renderer";
import { describe, expect, it, vi } from "vitest";
import * as ProblemReportShared from "@local/vibe64-core/shared/problemReport";
import * as ProblemReportPresentation from "../../src/lib/problemReportPresentation.js";
import * as ProjectReopen from "../../src/lib/vibe64ProjectReopen.js";
import * as ResourceRecovery from "../../src/lib/vibe64ResourceRecovery.js";
import * as StudioUrls from "../../src/lib/studioUrls.js";
import * as VersionLabels from "../../src/lib/vibe64RepositoryVersionLabels.js";
import * as SessionRequestConfig from "../../src/lib/vibe64SessionRequestConfig.js";
import { allNodes, compiledUi, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";

// The states a few Studio screens must show: a report that could not be gathered offers Try again, a send is not
// walked away from, and the review stays while it is gathered again; the Preview says why an address was refused and
// announces its states; the identity menu keeps a refusal where the person chose; the failed first read of secure
// requests and of a branch comparison offer Try again; the pane tabs are one tab stop moved by the arrow keys.

// A Vuetify component as a plain element that keeps its attributes and every slot it was given.
const widget = { inheritAttrs: false, setup: (_props, { attrs, slots }) => () => Vue.h("div", attrs, Object.values(slots).map((slot) => slot({ props: {} }))) };
const VUETIFY = ["v-alert", "v-btn", "v-card", "v-card-actions", "v-card-text", "v-card-title", "v-checkbox", "v-chip", "v-dialog", "v-divider",
  "v-expansion-panel", "v-expansion-panel-text", "v-expansion-panels", "v-icon", "v-list", "v-list-item", "v-list-item-subtitle", "v-list-item-title",
  "v-menu", "v-progress-circular", "v-skeleton-loader", "v-spacer", "v-text-field", "v-textarea", "v-toolbar", "v-toolbar-title",
  "v-card-item", "v-card-subtitle", "v-btn-toggle", "v-chip-group"];
const source = (name) => path.resolve("src/components/studio", name);
const settle = async () => { for (let round = 0; round < 8; round += 1) await Vue.nextTick(); };
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};

function mount(component, props = {}, provides = {}) {
  const root = { children: [] };
  const app = createTreeRenderer().createApp({ render: () => Vue.h(component, props) });
  for (const tag of VUETIFY) app.component(tag, widget);
  for (const [key, value] of Object.entries(provides)) app.provide(key, value);
  app.mount(root);
  return { app, root };
}
const press = (root, label) => allNodes(root).find((node) => node.props?.onClick && textOf(node).trim() === label);
const withProp = (root, name, value) => allNodes(root).find((node) => node.props?.[name] === value);

describe("Report a problem's dialog", () => {
  const bundle = () => ({
    ok: true,
    draftId: "0f8fad5b-d9cb-469f-a165-70867728950e",
    bundle: {
      schema: "vibe64.problem-report.v1", createdAt: "2026-11-25T10:00:00.000Z", note: "", place: { page: "Session" },
      session: { sessionId: "s-1", turns: [], events: [] }, chat: { messages: [{}] }, masking: { rules: "v1", hidden: 2 }
    },
    delivery: { label: "Send to Vibe64", description: "", consents: [] }
  });
  function mountHost({ collect, send = vi.fn() }) {
    const state = Vue.reactive({ open: true, note: "", includeChat: true });
    const report = { state, errors: () => [], place: () => ({ sessionId: "s-1", chat: { kind: "main" } }), close: () => { state.open = false; } };
    const host = compiledUi(source("Vibe64ProblemReportHost.vue"), {
      vue: Vue,
      "vue-router": { useRoute: () => ({ fullPath: "/app/project/shop", name: "dashboard" }) },
      vuetify: { useDisplay: () => ({ smAndDown: Vue.ref(false) }) },
      "@local/vibe64-core/shared/problemReport": ProblemReportShared,
      "@/composables/useProblemReport.js": { useProblemReport: () => report },
      "@/lib/clipboard.js": { writeClipboardText: vi.fn() },
      "@/lib/vibe64AttachmentDownload.js": { saveBlobAsFile: vi.fn() },
      "@/lib/problemReportPresentation.js": ProblemReportPresentation,
      "@/lib/problemReportRequests.js": { collectProblemReport: collect, sendProblemReport: send },
      "@/lib/vibe64ProjectScope.js": { projectSlugFromRoute: () => "shop" }
    });
    return mount(host);
  }

  it("offers Try again when the report could not be gathered, and gathers it again from there", async () => {
    const collect = vi.fn().mockRejectedValueOnce(new Error("Sign in to report a problem.")).mockResolvedValueOnce(bundle());
    const { app, root } = mountHost({ collect });
    try {
      await settle();
      expect(textOf(root)).toContain("Sign in to report a problem.");
      expect(textOf(root)).not.toContain("What this report includes");
      press(root, "Try again").props.onClick();
      await settle();
      expect(collect).toHaveBeenCalledTimes(2);
      expect(textOf(root)).toContain("What this report includes");
      expect(press(root, "Try again")).toBeUndefined();
    } finally { app.unmount(); }
  });

  it("does not let the person close it while the report is being sent, so the reference is never lost", async () => {
    const sending = deferred();
    const { app, root } = mountHost({ collect: vi.fn(async () => bundle()), send: vi.fn(() => sending.promise) });
    try {
      await settle();
      const dialog = () => allNodes(root).find((node) => "persistent" in (node.props || {}));
      expect(dialog().props.persistent).toBe(false);
      allNodes(root).find((node) => "data-vibe64-problem-report-send" in (node.props || {})).props.onClick();
      await settle();
      expect(dialog().props.persistent).toBe(true);
      expect(press(root, "Cancel").props.disabled).toBe(true);
      expect(withProp(root, "aria-label", "Close Report a problem").props.disabled).toBe(true);
      sending.resolve({ ok: true, reference: "PR-ABCD2345" });
      await settle();
      expect(textOf(root)).toContain("Sent. Your reference is PR-ABCD2345.");
      expect(dialog().props.persistent).toBe(false);
    } finally { app.unmount(); }
  });

  it("keeps the review on screen, marked busy, while the report is gathered again", async () => {
    const again = deferred();
    const collect = vi.fn().mockResolvedValueOnce(bundle()).mockReturnValueOnce(again.promise);
    const { app, root } = mountHost({ collect });
    try {
      await settle();
      const review = () => withProp(root, "aria-label", "What this report includes");
      expect(review().props["aria-busy"]).toBe("false");
      allNodes(root).find((node) => "data-vibe64-problem-report-chat" in (node.props || {})).props["onUpdate:modelValue"](false);
      await settle();
      expect(collect).toHaveBeenCalledTimes(2);
      expect(textOf(root)).toContain("Gathering what Vibe64 saw");
      expect(review(), "the review is not replaced by the spinner").toBeTruthy();
      expect(review().props["aria-busy"]).toBe("true");
      expect(textOf(review())).toContain("2 values hidden");
      again.resolve(bundle());
      await settle();
      expect(review().props["aria-busy"]).toBe("false");
      expect(textOf(root)).not.toContain("Gathering what Vibe64 saw");
    } finally { app.unmount(); }
  });

  it("says when it could not check where the report can be sent, and Check again offers Send, keeping what was written", async () => {
    const unchecked = "The editor could not check where this report can be sent. Download or copy it, or check again to offer Send.";
    const collect = vi.fn().mockResolvedValueOnce({ ...bundle(), delivery: null, deliveryError: unchecked }).mockResolvedValueOnce(bundle());
    const { app, root } = mountHost({ collect });
    try {
      await settle();
      const notice = () => allNodes(root).find((node) => "data-vibe64-problem-report-delivery-error" in (node.props || {}));
      const sendButton = () => allNodes(root).find((node) => "data-vibe64-problem-report-send" in (node.props || {}));
      expect(textOf(notice())).toContain(unchecked);
      expect(notice().props.role).toBe("status");
      expect(sendButton()).toBeUndefined();
      expect(textOf(root)).toContain("What this report includes");
      allNodes(root).find((node) => "data-vibe64-problem-report-note" in (node.props || {})).props["onUpdate:modelValue"]("It froze.");
      press(root, "Check again").props.onClick();
      await settle();
      expect(collect).toHaveBeenCalledTimes(2);
      expect(notice()).toBeUndefined();
      expect(textOf(sendButton())).toContain("Send to Vibe64");
      expect(allNodes(root).find((node) => "data-vibe64-problem-report-note" in (node.props || {})).props.modelValue).toBe("It froze.");
    } finally { app.unmount(); }
  });
});

describe("the Preview's address bar", () => {
  async function render(surface) {
    const bar = compiledUi(source("Vibe64PreviewAddressBar.vue"), { vue: Vue });
    const app = Vue.createSSRApp({ render: () => Vue.h(bar, { surface }) });
    for (const tag of VUETIFY) app.component(tag, widget);
    return renderToString(app);
  }
  const surface = (extra = {}) => ({
    launchActions: Vue.ref([]), previewAddressDraft: Vue.ref("/x"), previewAddressError: Vue.ref(""), previewBackAvailable: Vue.ref(true),
    previewBaseUrl: Vue.ref("https://preview.test"), previewDisplayedAddress: Vue.ref("/x"), previewPickAvailable: Vue.ref(true),
    previewPickBusy: Vue.ref(false), previewPicking: Vue.ref(false), previewSuspended: Vue.ref(false), ...extra
  });

  it("says in text why an address was refused, and ties it to the address field", async () => {
    const html = await render(surface({ previewAddressError: Vue.ref("That address is outside the preview.") }));
    const id = /aria-describedby="(vibe64-preview-address-error-[^"]+)"/u.exec(html)?.[1];
    expect(id).toBeTruthy();
    expect(html).toMatch(new RegExp(`<p[^>]*id="${id}"[^>]*role="alert"[^>]*>\\s*That address is outside the preview\\.`, "u"));
    const quiet = await render(surface());
    expect(quiet).not.toContain("vibe64-preview-address-error");
    expect(quiet).not.toContain('role="alert"');
  });

  it("describes what Suspend preview does to a screen reader, not only in a tooltip", async () => {
    const html = await render(surface());
    const id = /aria-describedby="(vibe64-preview-suspend-warning-[^"]+)"/u.exec(html)?.[1];
    expect(id).toBeTruthy();
    expect(html).toContain('aria-label="Suspend preview"');
    expect(html).toMatch(new RegExp(`<span[^>]*id="${id}"[^>]*>It unloads this page, and unsaved page changes may be lost\\.</span>`, "u"));
    const resumed = await render(surface({ previewSuspended: Vue.ref(true) }));
    expect(resumed).toContain('aria-label="Resume preview"');
    expect(resumed).not.toContain('aria-describedby="vibe64-preview-suspend-warning');
  });
});

describe("the Preview's status", () => {
  const surface = (extra = {}) => ({
    previewInFlightText: Vue.ref(""), previewLoadingOverlayVisible: Vue.ref(false), previewNotice: Vue.ref({ title: "The app stopped", message: "Restart it." }),
    previewNoticeVisible: Vue.ref(false), previewSuspended: Vue.ref(false), previewUrl: Vue.ref("https://preview.test"), ...extra
  });
  const status = () => compiledUi(source("Vibe64PreviewStatus.vue"), {
    vue: Vue, "@jskit-ai/shell-web/client/directives/vPending": { vPending: {} },
    "@/lib/vibe64ProjectReopen.js": ProjectReopen, "@/lib/vibe64ResourceRecovery.js": ResourceRecovery
  });

  it("announces that the preview is opening, and why it failed", () => {
    const opening = mount(status(), { surface: surface({ previewLoadingOverlayVisible: Vue.ref(true) }) });
    const failed = mount(status(), { surface: surface({ previewNoticeVisible: Vue.ref(true) }) });
    try {
      expect(textOf(withProp(opening.root, "role", "status"))).toContain("Opening preview.");
      expect(textOf(withProp(failed.root, "role", "alert"))).toContain("The app stopped");
    } finally { opening.app.unmount(); failed.app.unmount(); }
  });
});

describe("the Preview's identity menu", () => {
  const admin = { name: "admin", type: "email", value: "admin@example.com" };
  function mountMenu(outcomes) {
    const error = Vue.ref("");
    const surface = {
      previewIdentityAvailable: Vue.ref(true), previewIdentityBusy: Vue.ref(false), previewIdentityConfigured: Vue.ref([admin]),
      previewIdentityCurrent: Vue.ref(null), previewIdentityError: error, previewIdentityLabel: Vue.ref("Guest"),
      previewIdentitySelectionDisabled: Vue.ref(false), previewIdentityTitle: Vue.ref("Application preview identity"),
      previewIdentityTypeLabel: (type) => type,
      selectPreviewConfiguredIdentity: vi.fn(async () => {
        const works = outcomes.shift();
        error.value = works ? "" : "The app refused the preview identity admin.";
        return works;
      }),
      selectPreviewGuest: vi.fn(async () => true)
    };
    const menu = compiledUi(source("Vibe64PreviewIdentityMenu.vue"), { vue: Vue, "@local/vibe64-ai-tasks/client": { Vibe64AiTaskButton: widget } });
    return { ...mount(menu, { previewIdentityFixAllowed: true, surface }), surface };
  }

  it("stays open when choosing an identity fails, with the refusal and the AI fix in it, and closes once it works", async () => {
    const { app, root } = mountMenu([false, true]);
    try {
      const menu = () => allNodes(root).find((node) => "close-on-content-click" in (node.props || {}));
      expect(menu().props["close-on-content-click"]).toBe(false);
      menu().props["onUpdate:modelValue"](true);
      await settle();
      expect(menu().props.modelValue).toBe(true);
      withProp(root, "title", "admin").props.onClick();
      await settle();
      expect(menu().props.modelValue, "a refusal keeps the menu where the person chose").toBe(true);
      expect(textOf(root)).toContain("The app refused the preview identity admin.");
      expect(withProp(root, "title", "Fix preview sign-in with the AI")).toBeTruthy();
      withProp(root, "title", "admin").props.onClick();
      await settle();
      expect(menu().props.modelValue).toBe(false);
    } finally { app.unmount(); }
  });

  it("closes once Guest is chosen", async () => {
    const { app, root } = mountMenu([]);
    try {
      const menu = () => allNodes(root).find((node) => "close-on-content-click" in (node.props || {}));
      menu().props["onUpdate:modelValue"](true);
      await settle();
      withProp(root, "subtitle", "Use the app signed out").props.onClick();
      await settle();
      expect(menu().props.modelValue).toBe(false);
    } finally { app.unmount(); }
  });
});

describe("secure requests", () => {
  const secureRequests = () => compiledUi(source("Vibe64SecureRequests.vue"), {
    vue: Vue,
    "@jskit-ai/realtime/client/composables/useRealtimeEvent": { useRealtimeEvent: () => {} },
    "@local/vibe64-terminals/shared/secureRequests": { SECURE_REQUEST_CHANGED_EVENT: "secure-request.changed" },
    "@/lib/studioUrls.js": { requestStudio: vi.fn() },
    "./Vibe64SecureRequestCard.vue": { default: { props: ["secureRequest"], setup: (props) => () => Vue.h("article", props.secureRequest.id) } }
  });

  it("says a first read failed and reads again from Try again", async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce({ requests: [{ id: "req-1" }] });
    const { app, root } = mount(secureRequests(), { send });
    try {
      await settle();
      expect(textOf(root)).toContain("Secure requests could not be read.");
      press(root, "Try again").props.onClick();
      await settle();
      expect(send).toHaveBeenCalledTimes(2);
      expect(textOf(root)).toContain("req-1");
      expect(textOf(root)).not.toContain("could not be read");
    } finally { app.unmount(); }
  });

  it("shows nothing when there are no requests and the read worked", async () => {
    const { app, root } = mount(secureRequests(), { send: vi.fn(async () => ({ requests: [] })) });
    try {
      await settle();
      expect(textOf(root)).toBe("");
    } finally { app.unmount(); }
  });
});

describe("the project pane tabs", () => {
  const tabs = [{ id: "preview", label: "Preview", name: "Preview" }, { id: "dash", label: "Dash", name: "Dash" }];
  function mountTabs(projectPane) {
    const selected = [];
    const controls = compiledUi(source("Vibe64ProjectPaneControls.vue"), {
      vue: Vue, "@/components/learning/Vibe64LessonToggle.vue": { default: widget }
    });
    return { ...mount(controls, { projectPane, projectPaneNavigationVisible: true, projectTabs: tabs, onSelectPane: (id) => selected.push(id) }), selected };
  }
  const keydown = (key) => {
    const event = { key, preventDefault: vi.fn(), currentTarget: { parentElement: { querySelectorAll: () => [{ focus: event.focus1 }, { focus: event.focus2 }] } } };
    event.focus1 = vi.fn();
    event.focus2 = vi.fn();
    return event;
  };

  it("is one tab stop, on the shown tab, and the arrow keys move between the tabs and show them", () => {
    const { app, root, selected } = mountTabs("preview");
    try {
      const tab = (name) => withProp(root, "role", "tab") && allNodes(root).find((node) => node.props?.role === "tab" && node.props["aria-label"] === name);
      expect(tab("Preview").props.tabindex).toBe(0);
      expect(tab("Dash").props.tabindex).toBe(-1);
      const right = keydown("ArrowRight");
      tab("Preview").props.onKeydown(right);
      expect(right.preventDefault).toHaveBeenCalled();
      expect(selected).toEqual(["dash"]);
      expect(right.focus2).toHaveBeenCalled();
      const left = keydown("ArrowLeft");
      tab("Preview").props.onKeydown(left);
      expect(selected).toEqual(["dash", "dash"]);
      const other = keydown("a");
      tab("Preview").props.onKeydown(other);
      expect(other.preventDefault).not.toHaveBeenCalled();
      expect(selected).toHaveLength(2);
    } finally { app.unmount(); }
  });

  it("keeps the first tab reachable while neither is shown", () => {
    const { app, root } = mountTabs("");
    try {
      const stops = allNodes(root).filter((node) => node.props?.role === "tab").map((node) => node.props.tabindex);
      expect(stops).toEqual([0, -1]);
    } finally { app.unmount(); }
  });
});

describe("a branch comparison", () => {
  it("offers Try again when the comparison failed", async () => {
    const reload = vi.fn();
    const branch = { name: "feature/search", ahead: 1, behind: 0, subject: "Add search", author: "Ada", committedAt: "2026-12-01T10:00:00.000Z" };
    const overview = { isInitialLoading: Vue.ref(false), loadError: Vue.ref(""), items: Vue.ref([branch]), hasMore: Vue.ref(false),
      isLoadingMore: Vue.ref(false), pages: Vue.ref([{ base: "main", total: 1 }]), reload: vi.fn() };
    const compare = { isInitialLoading: Vue.ref(false), loadError: Vue.ref("This branch could not be compared."), data: Vue.ref(null), reload };
    const branches = compiledUi(source("repository/Vibe64RepositoryBranches.vue"), {
      vue: Vue,
      "@jskit-ai/http-web/client/composables/useEndpointResource": { useEndpointResource: () => compare },
      "@jskit-ai/http-web/client/composables/usePagedCollection": { usePagedCollection: () => overview },
      "@jskit-ai/http-web/client/lib/httpClient": { getHttpWebClient: () => ({ request: vi.fn() }) },
      "@jskit-ai/shell-web/client/directives/vPending": { vPending: {} },
      "@/components/studio/Vibe64DashboardPageHeader.vue": { default: widget },
      "@/lib/studioUrls.js": StudioUrls,
      "@/lib/vibe64RepositoryVersionLabels.js": VersionLabels,
      "@/lib/vibe64SessionRequestConfig.js": SessionRequestConfig
    });
    const { app, root } = mount(branches, { dashboardContext: { projectContext: { slug: "shop" }, sessionId: "", session: null } });
    try {
      withProp(root, "aria-label", "Open branch feature/search").props.onClick();
      await settle();
      expect(textOf(root)).toContain("This branch could not be compared.");
      press(root, "Try again").props.onClick();
      expect(reload).toHaveBeenCalledTimes(1);
    } finally { app.unmount(); }
  });
});

describe("moving a file or folder", () => {
  it("keeps the folders already listed while the next page is read, and only Show more folders waits", async () => {
    const page = deferred();
    const first = { ok: true, tree: { children: [{ name: "a", path: "a" }, { name: "b", path: "b" }], hasMore: true, nextOffset: 2 } };
    const request = vi.fn().mockResolvedValueOnce(first).mockReturnValueOnce(page.promise);
    const dialog = compiledUi(source("files/Vibe64FileTransferDialog.vue"), {
      vue: Vue,
      vuetify: { useDisplay: () => ({ smAndDown: Vue.ref(false) }) },
      "@jskit-ai/http-web/client/lib/httpClient": { getHttpWebClient: () => ({ request }) },
      "@jskit-ai/http-web/client/composables/useUiFeedback": { useUiFeedback: () => ({ error: vi.fn(), success: vi.fn() }) },
      "@/lib/vibe64ApiResponses.js": { vibe64ApiResponseError: (result, fallback) => result?.error || fallback },
      "./Vibe64FileConflictDialog.vue": { default: widget }
    });
    const destinations = [{ key: "files", area: "files", label: "Files", base: "/api/files", sessionId: "" }];
    const item = { name: "notes.txt", path: "notes.txt", type: "file" };
    const { app, root } = mount(dialog, { destinations, item, sourceArea: "other", sourceBase: "/api/other", sourceLabel: "Other" });
    try {
      await settle();
      const folderNames = () => allNodes(root).filter((node) => node.props?.role === "button" && node.props.title).map((node) => node.props.title);
      expect(folderNames()).toEqual(["a", "b"]);
      press(root, "Show more folders").props.onClick();
      await settle();
      expect(folderNames(), "the folders already listed stay").toEqual(["a", "b"]);
      expect(allNodes(root).some((node) => node.props?.type === "list-item@3")).toBe(false);
      expect(press(root, "Show more folders").props.loading).toBe(true);
      page.resolve({ ok: true, tree: { children: [{ name: "c", path: "c" }], hasMore: false, nextOffset: 3 } });
      await settle();
      expect(folderNames()).toEqual(["a", "b", "c"]);
    } finally { app.unmount(); }
  });
});
