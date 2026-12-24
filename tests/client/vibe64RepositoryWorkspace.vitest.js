import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { describe, expect, it, vi } from "vitest";
import {
  configureHttpWebClient
} from "@jskit-ai/http-web/client/lib/httpClient";
import {
  VIBE64_SESSION_CHANGED_EVENT,
  VIBE64_SOURCE_EDITOR_FILE_CHANGED_EVENT
} from "../../src/lib/vibe64SessionRequestConfig.js";

// The AI task window's button, drawn with what the workspace gives it.
vi.mock("@local/vibe64-ai-tasks/client", async () => {
  const { h } = await import("vue");
  return {
    Vibe64AiTaskButton: {
      props: {
        allowed: { default: true, type: Boolean },
        input: { default: null, type: Object },
        kind: { default: "", type: String },
        title: { default: "", type: String }
      },
      render() {
        return h("ai-task", { allowed: this.allowed, kind: this.kind, title: this.title });
      }
    }
  };
});
vi.mock("vuetify/components/VBtn", () => ({ VBtn: passthroughComponent("button") }));
vi.mock("vuetify/components/VChip", () => ({ VChip: passthroughComponent("span") }));
vi.mock("vuetify/components/VIcon", () => ({ VIcon: passthroughComponent("span") }));
vi.mock("vuetify/components/VSheet", () => ({ VSheet: passthroughComponent("section") }));
vi.mock("vuetify/components/VAlert", () => ({ VAlert: passthroughComponent("aside") }));
vi.mock("vuetify/components/VCard", () => ({
  VCard: passthroughComponent("article"),
  VCardTitle: passthroughComponent("header"),
  VCardText: passthroughComponent("div")
}));
vi.mock("vuetify/components/VDialog", () => ({ VDialog: passthroughComponent("dialog") }));
vi.mock("vuetify/components/VDivider", () => ({ VDivider: passthroughComponent("hr") }));
vi.mock("vuetify/components/VProgressLinear", () => ({ VProgressLinear: passthroughComponent("progress") }));

import { newerSavedText } from "../../src/lib/vibe64NewerSavedText.js";
import Vibe64RepositoryWorkspace from "../../src/components/studio/repository/Vibe64RepositoryWorkspace.vue";
import Vibe64RepositoryFileBrowser from "../../src/components/studio/repository/Vibe64RepositoryFileBrowser.vue";
import Vibe64RepositoryHistoryList from "../../src/components/studio/repository/Vibe64RepositoryHistoryList.vue";
import Vibe64RepositoryVersionDialog from "../../src/components/studio/repository/Vibe64RepositoryVersionDialog.vue";
import Vibe64RepositoryDiff from "../../src/components/studio/repository/Vibe64RepositoryDiff.vue";
import StudioErrorNotice from "../../src/components/studio/StudioErrorNotice.vue";
import Vibe64DashboardPageHeader from "../../src/components/studio/Vibe64DashboardPageHeader.vue";
import RepositoryPage from "../../src/pages/app/project/[slug]/dashboard/repository/index.vue";
import ChangesPage from "../../src/pages/app/project/[slug]/dashboard/changes/index.vue";

const ROOT = new URL("../../", import.meta.url);

// Exercise real repository setup/templates and realtime; stub Vuetify presentation and the AI task window.
for (const [component, file] of [
  [Vibe64RepositoryWorkspace, "src/components/studio/repository/Vibe64RepositoryWorkspace.vue"],
  [Vibe64RepositoryFileBrowser, "src/components/studio/repository/Vibe64RepositoryFileBrowser.vue"],
  [Vibe64RepositoryHistoryList, "src/components/studio/repository/Vibe64RepositoryHistoryList.vue"],
  [Vibe64RepositoryVersionDialog, "src/components/studio/repository/Vibe64RepositoryVersionDialog.vue"],
  [Vibe64RepositoryDiff, "src/components/studio/repository/Vibe64RepositoryDiff.vue"],
  [StudioErrorNotice, "src/components/studio/StudioErrorNotice.vue"],
  [Vibe64DashboardPageHeader, "src/components/studio/Vibe64DashboardPageHeader.vue"],
  [RepositoryPage, "src/pages/app/project/[slug]/dashboard/repository/index.vue"],
  [ChangesPage, "src/pages/app/project/[slug]/dashboard/changes/index.vue"]
]) {
  const filename = new URL(file, ROOT).pathname;
  const { descriptor } = parse(readFileSync(filename, "utf8"), { filename });
  const script = compileScript(descriptor, { id: "repository-history-ui-test" });
  component.render = new Function("Vue", compile(descriptor.template.content, {
    bindingMetadata: script.bindings,
    mode: "function",
    prefixIdentifiers: true
  }).code)(Vue);
}

async function source(relativePath) {
  return readFile(new URL(relativePath, ROOT), "utf8");
}

async function repositoryWorkspaceSource() {
  return (await Promise.all([
    source("src/components/studio/repository/Vibe64RepositoryWorkspace.vue"),
    source("src/lib/vibe64RepositoryStatusText.js"),
    source("src/components/studio/repository/Vibe64RepositoryHistoryList.vue"),
    source("src/components/studio/repository/Vibe64RepositoryVersionDialog.vue")
  ])).join("\n");
}

async function repositoryComposableSource() {
  return (await Promise.all([
    source("src/composables/useVibe64RepositoryWorkspace.js"),
    source("src/composables/useVibe64RepositoryHistory.js")
  ])).join("\n");
}

function passthroughComponent(element) {
  return Vue.defineComponent({
    inheritAttrs: false,
    // Match VDialog's declared prop so Vue normalizes :model-value and v-model alike.
    props: element === "dialog" ? { modelValue: Boolean } : {},
    setup(props, { attrs, slots }) {
      return () => element === "dialog" && !props.modelValue
        ? null
        : Vue.h(element, {
            ...attrs,
            ...(element === "button" ? { disabled: Boolean(attrs.disabled || attrs.loading) } : {})
          }, Object.values(slots).flatMap((slot) => slot()));
    }
  });
}

function findNode(node, predicate) {
  if (predicate(node)) return node;
  for (const child of node.children || []) {
    const found = findNode(child, predicate);
    if (found) return found;
  }
  return null;
}

function nodeText(node) {
  return [node.text || "", ...(node.children || []).map(nodeText)].join("");
}

function mountHistoryWorkspace({ component = Vibe64RepositoryWorkspace, context = {} } = {}) {
  const requests = [];
  const dashboardContext = Vue.reactive({
    sessionId: "history-session",
    sessionsApiPath: "/api/app/sample/vibe64/sessions",
    ...context
  });
  const listeners = new Map();
  const socket = {
    on: vi.fn((event, listener) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(listener);
    }),
    off: vi.fn((event, listener) => listeners.get(event)?.delete(listener))
  };
  configureHttpWebClient({
    request(path, options) {
      const response = Promise.withResolvers();
      requests.push({ path, options, ...response });
      return response.promise;
    }
  });
  const renderer = Vue.createRenderer({
    createElement: (type) => ({ type, children: [], props: {}, parent: null }),
    createComment: (text) => ({ type: "comment", text, children: [], props: {} }),
    createText: (text) => ({ type: "text", text, children: [], props: {} }),
    insert(child, parent, anchor = null) {
      const previous = child.parent?.children?.indexOf(child) ?? -1;
      if (previous >= 0) child.parent.children.splice(previous, 1);
      child.parent = parent;
      const index = anchor ? parent.children.indexOf(anchor) : -1;
      if (index < 0) parent.children.push(child);
      else parent.children.splice(index, 0, child);
    },
    remove(child) {
      const index = child.parent?.children?.indexOf(child) ?? -1;
      if (index >= 0) child.parent.children.splice(index, 1);
    },
    parentNode: (node) => node.parent,
    nextSibling: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1] || null,
    patchProp: (node, key, _previous, value) => { node.props[key] = value; },
    setElementText(node, text) {
      node.children = [];
      node.text = text;
    },
    setText: (node, text) => { node.text = text; }
  });
  const app = renderer.createApp(component, {
    dashboardContext,
    ...(component === Vibe64RepositoryWorkspace ? { view: "history" } : {})
  });
  for (const [name, element] of [
    ["VBtn", "button"], ["VChip", "span"], ["VIcon", "span"], ["VSheet", "section"],
    ["VAlert", "aside"], ["VCard", "article"], ["VCardTitle", "header"], ["VCardText", "div"],
    ["VDialog", "dialog"], ["VDivider", "hr"], ["VProgressLinear", "progress"],
    ["VExpandTransition", "div"]
  ]) app.component(name, passthroughComponent(element));
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  app.provide("jskit.realtime.runtime.client.socket", socket);
  const container = { children: [], props: {}, type: "root" };
  app.mount(container);
  return {
    container,
    dashboardContext,
    listeners,
    requests,
    socket,
    button: (label) => findNode(container, (node) => node.type === "button" && nodeText(node).includes(label)),
    renderedDiff: () => findNode(container, (node) => Boolean(node.props.innerHTML))?.props.innerHTML || "",
    async respond(index, payload) {
      requests[index].resolve(payload);
      // Drain the request -> composable -> immediate watcher chain before rendering.
      for (let step = 0; step < 10; step += 1) await Promise.resolve();
      await Vue.nextTick();
    },
    async close(pendingResponse = { ok: true }) {
      app.unmount();
      for (const request of requests) request.resolve(pendingResponse);
      await Promise.all(requests.map((request) => request.promise));
      configureHttpWebClient();
    }
  };
}

const historyCommit = "a".repeat(40);
const historyVersion = {
  author: "History reader",
  commit: historyCommit,
  committedAt: "2026-09-06T01:00:00.000Z",
  message: "Latest saved fixture",
  shortCommit: "aaaaaaa"
};
const firstVersionFile = { added: 1, deleted: 0, path: "a.txt", status: "A" };
const secondVersionFile = { added: 1, deleted: 0, path: "b.txt", status: "A" };
const firstVersionDiff = {
  diff: "diff --git a/a.txt b/a.txt\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+first file content\n",
  ok: true,
  path: "a.txt"
};
const repositoryRoutes = [
  {
    component: RepositoryPage,
    label: "History",
    path: "/api/app/sample/vibe64/repository/history?sessionId=history-session",
    payload: { historySnapshotCommit: historyCommit, ok: true, versions: [historyVersion] },
    subscriptions: 1
  },
  {
    component: ChangesPage,
    label: "Current Changes",
    path: "/api/app/sample/vibe64/sessions/history-session/changes",
    payload: { canonicalCommit: historyCommit, files: [], ok: true, totalCount: 0, unsaved: false },
    subscriptions: 2
  }
];

describe("Vibe64 Repository workspace", () => {
  it("requires a frozen history review on the ordinary Update and clears it on session changes", async () => {
    const requestUpdateWork = vi.fn().mockResolvedValue(false);
    const fixture = mountHistoryWorkspace({ context: { requestUpdateWork } });
    const review = { baseCommit: "b".repeat(40), canonicalCommit: historyCommit,
      sessionHead: "c".repeat(40), worktreeTree: "d".repeat(40), changedPaths: ["retained.txt"] };
    try {
      await fixture.respond(0, { historySnapshotCommit: historyCommit, ok: true, versions: [] });
      await fixture.respond(1, { canonicalCommit: historyCommit, ok: true, updateAvailable: true, historyReview: review });
      fixture.button("Review and reconcile session").props.onClick();
      await Vue.nextTick();
      expect(requestUpdateWork).not.toHaveBeenCalled();
      expect(nodeText(fixture.container)).toContain("retained.txt");
      fixture.button("Reconcile session").props.onClick();
      for (let step = 0; step < 10; step += 1) await Promise.resolve();
      await Vue.nextTick();
      expect(requestUpdateWork).toHaveBeenCalledExactlyOnceWith({ historyReview: review });
      expect(findNode(fixture.container, (node) => node.type === "dialog")).toBeNull();
      fixture.button("Review and reconcile session").props.onClick();
      await Vue.nextTick();
      fixture.dashboardContext.sessionId = "different-session";
      await Vue.nextTick();
      expect(findNode(fixture.container, (node) => node.type === "dialog")).toBeNull();
      expect(requestUpdateWork).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.close();
    }
  });

  it.each(repositoryRoutes)("does not mount an initially inactive $label reader or listener", async ({ component }) => {
    const fixture = mountHistoryWorkspace({ component, context: { active: false } });
    try {
      await Vue.nextTick();
      expect(fixture.requests).toHaveLength(0);
      expect(fixture.socket.on).not.toHaveBeenCalled();
      expect(fixture.button("Check for updates")).toBeNull();
    } finally {
      await fixture.close();
    }
  });

  it.each(repositoryRoutes.flatMap((route) => [true, false].map((hasSession) => ({ ...route, hasSession }))))(
    "keeps $label mounted when activity is absent (session: $hasSession)",
    async ({ component, hasSession, label, payload, subscriptions }) => {
      const fixture = mountHistoryWorkspace({ component, context: hasSession ? {} : { sessionId: "" } });
      try {
        // Saved project history needs no session; Current Changes does.
        const readsWithoutSession = label === "History";
        expect(fixture.dashboardContext).not.toHaveProperty("active");
        expect(fixture.button("Check for updates")).not.toBeNull();
        expect(fixture.requests).toHaveLength(hasSession || readsWithoutSession ? 1 : 0);
        expect(fixture.socket.on).toHaveBeenCalledTimes(hasSession ? subscriptions : 0);
        if (hasSession) {
          await fixture.respond(0, payload);
          await fixture.respond(1, { canonicalCommit: historyCommit, ok: true });
          expect(fixture.requests).toHaveLength(2);
        } else {
          if (readsWithoutSession) {
            expect(fixture.requests[0].path).toBe("/api/app/sample/vibe64/repository/history");
            await fixture.respond(0, payload);
            expect(fixture.button(historyVersion.message)).not.toBeNull();
            expect(fixture.requests).toHaveLength(1);
          }
          expect(fixture.button("Check for updates").props.disabled).toBe(true);
        }
      } finally {
        await fixture.close();
      }
    }
  );

  it.each(repositoryRoutes)("retires hidden $label work and refreshes once on return", async ({ component, label, path, payload, subscriptions }) => {
    const fixture = mountHistoryWorkspace({ component, context: { active: true } });
    try {
      expect(fixture.requests[0].path).toBe(path);
      await fixture.respond(0, payload);
      await fixture.respond(1, { canonicalCommit: historyCommit, ok: true });
      expect(fixture.socket.on).toHaveBeenCalledTimes(subscriptions);
      for (const listener of fixture.listeners.get(VIBE64_SESSION_CHANGED_EVENT)) {
        listener({ reason: "session-save-completed", sessionId: "another-session" });
      }
      expect(fixture.requests).toHaveLength(2);

      if (label === "History") {
        fixture.button(historyVersion.message).props.onClick();
      } else {
        for (const listener of fixture.listeners.get(VIBE64_SOURCE_EDITOR_FILE_CHANGED_EVENT)) {
          listener({ path: "a.txt", sessionId: "history-session" });
        }
      }
      await Vue.nextTick();
      expect(fixture.requests).toHaveLength(3);
      expect(fixture.requests[2].path).toBe(label === "History"
        ? `/api/app/sample/vibe64/repository/history/${historyCommit}/files?sessionId=history-session&historySnapshotCommit=${historyCommit}`
        : path);

      fixture.dashboardContext.active = false;
      await Vue.nextTick();
      expect(fixture.socket.off).toHaveBeenCalledTimes(subscriptions);
      expect(fixture.button("Check for updates")).toBeNull();
      for (const [event, eventPayload] of [
        [VIBE64_SESSION_CHANGED_EVENT, { reason: "session-save-completed", sessionId: "history-session" }],
        [VIBE64_SESSION_CHANGED_EVENT, { reason: "repository-canonical-changed", sessionId: "history-session" }],
        [VIBE64_SOURCE_EDITOR_FILE_CHANGED_EVENT, { path: "a.txt", sessionId: "history-session" }]
      ]) {
        for (const listener of fixture.listeners.get(event) || []) listener(eventPayload);
      }
      await fixture.respond(2, {
        canonicalCommit: historyCommit, files: [firstVersionFile], ok: true,
        totalCount: 1, truncated: false, unsaved: true
      });
      expect(fixture.requests).toHaveLength(3);
      expect(findNode(fixture.container, (node) => node.type === "dialog")).toBeNull();

      fixture.dashboardContext.active = true;
      await Vue.nextTick();
      expect(fixture.requests).toHaveLength(4);
      expect(fixture.requests[3].path).toBe(path);
      expect(fixture.socket.on).toHaveBeenCalledTimes(subscriptions * 2);
      await fixture.respond(3, payload);
      await fixture.respond(4, { canonicalCommit: historyCommit, ok: true });
      expect(fixture.requests).toHaveLength(5);
      expect(fixture.button("Check for updates")).not.toBeNull();
      expect(findNode(fixture.container, (node) => node.type === "dialog")).toBeNull();
      expect(fixture.button("a.txt")).toBeNull();
    } finally {
      await fixture.close();
    }
    expect(fixture.socket.off).toHaveBeenCalledTimes(subscriptions * 2);
    expect([...fixture.listeners.values()].every((listeners) => listeners.size === 0)).toBe(true);
  });

  it.each(["header", "modal"])("retires pending version files on %s dismissal without starting a hidden diff", async (dismissal) => {
    const fixture = mountHistoryWorkspace();
    try {
      await fixture.respond(0, { historySnapshotCommit: historyCommit, ok: true, versions: [historyVersion] });
      await fixture.respond(1, { canonicalCommit: historyCommit, ok: true });
      fixture.button(historyVersion.message).props.onClick();
      await Vue.nextTick();
      expect(fixture.requests[2].path).toContain(`/history/${historyCommit}/files`);
      const dialog = findNode(fixture.container, (node) => node.type === "dialog");
      expect(dialog).not.toBeNull();
      if (dismissal === "header") {
        findNode(dialog, (node) => node.props["aria-label"] === "Close version details").props.onClick();
      } else {
        // Vuetify reports Escape/back/outside dismissal through this model event.
        for (const handler of [dialog.props["onUpdate:modelValue"]].flat()) handler(false);
      }
      await Vue.nextTick();
      expect(findNode(fixture.container, (node) => node.type === "dialog")).toBeNull();
      await fixture.respond(2, { files: [firstVersionFile], ok: true, totalCount: 1, truncated: false });
      expect(fixture.requests).toHaveLength(3);
      expect(findNode(fixture.container, (node) => node.type === "dialog")).toBeNull();
      expect(fixture.button(historyVersion.message)).not.toBeNull();
    } finally {
      await fixture.close();
    }
  });

  it.each(["success", "failure"])("preserves reopened version B when dismissed A's files settle with %s", async (outcome) => {
    const fixture = mountHistoryWorkspace();
    const secondVersion = { ...historyVersion, commit: "b".repeat(40), message: "Reopened version B" };
    try {
      await fixture.respond(0, {
        historySnapshotCommit: historyCommit, ok: true, versions: [historyVersion, secondVersion]
      });
      await fixture.respond(1, { canonicalCommit: historyCommit, ok: true });
      fixture.button(historyVersion.message).props.onClick();
      await Vue.nextTick();
      findNode(fixture.container, (node) => node.props["aria-label"] === "Close version details").props.onClick();
      await Vue.nextTick();
      fixture.button(secondVersion.message).props.onClick();
      await Vue.nextTick();
      expect(fixture.requests[3].path).toContain(`/history/${secondVersion.commit}/files`);
      await fixture.respond(2, outcome === "success"
        ? { files: [firstVersionFile], ok: true, totalCount: 1, truncated: false }
        : { error: "Dismissed version A failed.", ok: false });
      expect(fixture.requests).toHaveLength(4);
      const dialog = findNode(fixture.container, (node) => node.type === "dialog");
      expect(nodeText(dialog)).toContain(secondVersion.message);
      expect(nodeText(dialog)).not.toContain("Dismissed version A failed.");
      expect(fixture.button("a.txt")).toBeNull();
      expect(findNode(dialog, (node) => node.type === "progress")).not.toBeNull();
      await fixture.respond(3, { files: [secondVersionFile], ok: true, totalCount: 1, truncated: false });
      expect(new URL(fixture.requests[4].path, "http://vibe64.test").searchParams.get("path")).toBe("b.txt");
      await fixture.respond(4, {
        diff: "diff --git a/b.txt b/b.txt\n--- /dev/null\n+++ b/b.txt\n@@ -0,0 +1 @@\n+reopened version B content\n",
        ok: true,
        path: "b.txt"
      });
      expect(fixture.button("b.txt").props["aria-current"]).toBe("true");
      expect(fixture.renderedDiff()).toContain("reopened version B content");
      expect(fixture.requests).toHaveLength(5);
    } finally {
      await fixture.close();
    }
  });

  it("does not start a version diff when pending files arrive after unmount", async () => {
    const fixture = mountHistoryWorkspace();
    try {
      await fixture.respond(0, { historySnapshotCommit: historyCommit, ok: true, versions: [historyVersion] });
      await fixture.respond(1, { canonicalCommit: historyCommit, ok: true });
      fixture.button(historyVersion.message).props.onClick();
      expect(fixture.requests).toHaveLength(3);
    } finally {
      await fixture.close({ files: [firstVersionFile], ok: true, totalCount: 1, truncated: false });
    }
    expect(fixture.requests).toHaveLength(3);
    expect(findNode(fixture.container, (node) => node.type === "dialog")).toBeNull();
  });

  it("offers an explicit pending-aware retry after the first history request fails", async () => {
    const fixture = mountHistoryWorkspace();
    try {
      await fixture.respond(0, { error: "Initial history failed.", ok: false });
      // Keep authority-check recovery separate from the explicit History retry.
      await fixture.respond(1, { error: "Authority check unavailable.", ok: false });
      expect(nodeText(fixture.container)).toContain("Initial history failed.");
      expect(nodeText(fixture.container)).not.toContain("No saved versions yet");
      const retry = fixture.button("Retry history");
      expect(retry).not.toBeNull();
      expect(retry.props.disabled).toBe(false);
      retry.props.onClick();
      await Vue.nextTick();
      expect(fixture.button("Retrying…").props.disabled).toBe(true);
      expect(fixture.button("Retrying…").props["aria-busy"]).toBe("true");
      expect(fixture.requests[2].path).toBe(fixture.requests[0].path);
      await fixture.respond(2, { historySnapshotCommit: historyCommit, ok: true, versions: [historyVersion] });
      expect(fixture.button(historyVersion.message)).not.toBeNull();
      expect(nodeText(fixture.container)).not.toContain("Initial history failed.");
      expect(fixture.button("Retry history")).toBeNull();
      expect(fixture.requests).toHaveLength(3);
    } finally {
      await fixture.close();
    }
  });

  it("offers an explicit pending-aware retry after the first version file list fails", async () => {
    const fixture = mountHistoryWorkspace();
    try {
      await fixture.respond(0, { historySnapshotCommit: historyCommit, ok: true, versions: [historyVersion] });
      await fixture.respond(1, { canonicalCommit: historyCommit, ok: true });
      fixture.button(historyVersion.message).props.onClick();
      await fixture.respond(2, { error: "Initial version files failed.", ok: false });
      expect(nodeText(fixture.container)).toContain("Initial version files failed.");
      expect(nodeText(fixture.container)).not.toContain("Choose a changed file");
      const retry = fixture.button("Retry files");
      expect(retry).not.toBeNull();
      expect(retry.props.disabled).toBe(false);
      retry.props.onClick();
      await Vue.nextTick();
      expect(fixture.button("Retrying…").props.disabled).toBe(true);
      expect(fixture.button("Retrying…").props["aria-busy"]).toBe("true");
      expect(fixture.requests[3].path).toBe(fixture.requests[2].path);
      await fixture.respond(3, { files: [firstVersionFile], ok: true, totalCount: 1, truncated: false });
      expect(fixture.button("a.txt")).not.toBeNull();
      await fixture.respond(4, firstVersionDiff);
      expect(fixture.renderedDiff()).toContain("first file content");
      expect(nodeText(fixture.container)).not.toContain("Initial version files failed.");
      expect(fixture.button("Retry files")).toBeNull();
      expect(fixture.requests).toHaveLength(5);
    } finally {
      await fixture.close();
    }
  });

  it("keeps loaded versions and a same-cursor retry after an older-history page fails", async () => {
    const fixture = mountHistoryWorkspace();
    try {
      await fixture.respond(0, {
        historySnapshotCommit: historyCommit,
        nextCursor: "pinned-older-page",
        ok: true,
        versions: [historyVersion]
      });
      await fixture.respond(1, { canonicalCommit: historyCommit, ok: true });
      expect(fixture.button(historyVersion.message)).not.toBeNull();
      fixture.button("Load older versions").props.onClick();
      const pageUrl = new URL(fixture.requests[2].path, "http://vibe64.test");
      expect(Object.fromEntries(pageUrl.searchParams)).toEqual({
        cursor: "pinned-older-page", sessionId: "history-session"
      });
      await fixture.respond(2, { error: "Older history page failed.", ok: false });

      expect(nodeText(fixture.container)).toContain("Older history page failed.");
      expect(fixture.button(historyVersion.message)).not.toBeNull();
      const retry = fixture.button("Load older versions");
      expect(retry).not.toBeNull();
      expect(retry.props.disabled).toBe(false);
      retry.props.onClick();
      expect(fixture.requests[3].path).toBe(fixture.requests[2].path);
      await fixture.respond(3, {
        historySnapshotCommit: historyCommit,
        nextCursor: "",
        ok: true,
        versions: [{ ...historyVersion, commit: "b".repeat(40), message: "Older saved fixture" }]
      });
      expect(fixture.button(historyVersion.message)).not.toBeNull();
      expect(fixture.button("Older saved fixture")).not.toBeNull();
      expect(nodeText(fixture.container)).not.toContain("Older history page failed.");
      expect(fixture.button("Load older versions")).toBeNull();
      expect(fixture.requests).toHaveLength(4);
    } finally {
      await fixture.close();
    }
  });

  it("keeps version files and their diff with a same-offset retry after a file page fails", async () => {
    const fixture = mountHistoryWorkspace();
    try {
      await fixture.respond(0, { historySnapshotCommit: historyCommit, ok: true, versions: [historyVersion] });
      await fixture.respond(1, { canonicalCommit: historyCommit, ok: true });
      fixture.button(historyVersion.message).props.onClick();
      await fixture.respond(2, { files: [firstVersionFile], ok: true, totalCount: 2, truncated: true });
      await fixture.respond(3, firstVersionDiff);
      expect(fixture.button("a.txt")).not.toBeNull();
      expect(fixture.renderedDiff()).toContain("first file content");
      fixture.button("Load more files").props.onClick();
      const pageUrl = new URL(fixture.requests[4].path, "http://vibe64.test");
      expect(pageUrl.pathname).toBe(`/api/app/sample/vibe64/repository/history/${historyCommit}/files`);
      expect(Object.fromEntries(pageUrl.searchParams)).toEqual({
        historySnapshotCommit: historyCommit, offset: "1", sessionId: "history-session"
      });
      await fixture.respond(4, { error: "Version file page failed.", ok: false });

      expect(nodeText(fixture.container)).toContain("Version file page failed.");
      expect(fixture.button("a.txt")).not.toBeNull();
      expect(fixture.renderedDiff()).toContain("first file content");
      const retry = fixture.button("Load more files");
      expect(retry).not.toBeNull();
      expect(retry.props.disabled).toBe(false);
      retry.props.onClick();
      expect(fixture.requests[5].path).toBe(fixture.requests[4].path);
      await fixture.respond(5, { files: [secondVersionFile], ok: true, totalCount: 2, truncated: false });
      expect(fixture.button("a.txt")).not.toBeNull();
      expect(fixture.button("b.txt")).not.toBeNull();
      expect(fixture.renderedDiff()).toContain("first file content");
      expect(nodeText(fixture.container)).not.toContain("Version file page failed.");
      expect(fixture.button("Load more files")).toBeNull();
      expect(fixture.requests).toHaveLength(6);
    } finally {
      await fixture.close();
    }
  });

  it("keeps loaded version files selectable while the initial diff is pending", async () => {
    const fixture = mountHistoryWorkspace();
    try {
      await fixture.respond(0, { historySnapshotCommit: historyCommit, ok: true, versions: [historyVersion] });
      await fixture.respond(1, { canonicalCommit: historyCommit, ok: true });
      fixture.button(historyVersion.message).props.onClick();
      await fixture.respond(2, {
        files: [firstVersionFile, secondVersionFile], ok: true, totalCount: 2, truncated: false
      });
      expect(new URL(fixture.requests[3].path, "http://vibe64.test").searchParams.get("path")).toBe("a.txt");
      expect(fixture.button("a.txt")).not.toBeNull();
      const secondFile = fixture.button("b.txt");
      expect(secondFile).not.toBeNull();
      expect(secondFile.props.disabled).not.toBe(true);
      secondFile.props.onClick();
      const secondDiffUrl = new URL(fixture.requests[4].path, "http://vibe64.test");
      expect(Object.fromEntries(secondDiffUrl.searchParams)).toEqual({
        historySnapshotCommit: historyCommit, path: "b.txt", sessionId: "history-session"
      });
      await fixture.respond(4, {
        diff: "diff --git a/b.txt b/b.txt\n--- /dev/null\n+++ b/b.txt\n@@ -0,0 +1 @@\n+second file content\n",
        ok: true,
        path: "b.txt"
      });
      expect(fixture.button("b.txt").props["aria-current"]).toBe("true");
      expect(fixture.renderedDiff()).toContain("second file content");
      await fixture.respond(3, firstVersionDiff);
      expect(fixture.button("b.txt").props["aria-current"]).toBe("true");
      expect(fixture.renderedDiff()).toContain("second file content");
      expect(fixture.renderedDiff()).not.toContain("first file content");
      expect(fixture.requests).toHaveLength(5);
    } finally {
      await fixture.close();
    }
  });

  // The diff view puts its rendering in the page as HTML, so a patch, its lines and its file names alike, must reach the
  // page as text in the view's own side-by-side rendering.
  it("shows a hostile Git patch's lines and file name in the version's diff as text, never as markup", async () => {
    const hostilePath = "<img src=x onerror=globalThis.pwned=true>.txt";
    const fixture = mountHistoryWorkspace();
    try {
      await fixture.respond(0, { historySnapshotCommit: historyCommit, ok: true, versions: [historyVersion] });
      await fixture.respond(1, { canonicalCommit: historyCommit, ok: true });
      fixture.button(historyVersion.message).props.onClick();
      await fixture.respond(2, {
        files: [{ added: 1, deleted: 1, path: hostilePath, status: "M" }], ok: true, totalCount: 1, truncated: false
      });
      await fixture.respond(3, {
        diff: [
          `diff --git a/${hostilePath} b/${hostilePath}`,
          "index 1111111..2222222 100644",
          `--- a/${hostilePath}`,
          `+++ b/${hostilePath}`,
          "@@ -1 +1 @@",
          "-safe",
          "+<script>globalThis.pwned=true</script>",
          ""
        ].join("\n"),
        ok: true,
        path: hostilePath
      });

      const rendered = fixture.renderedDiff();
      expect(rendered).toContain("&lt;script&gt;");
      expect(rendered).toContain("&lt;img src=x");
      expect(rendered).not.toMatch(/<script|<img/iu);
    } finally {
      await fixture.close();
    }
  });

  it.each([
    { component: RepositoryPage, page: "Git log", otherPage: "Current changes", payload: repositoryRoutes[0].payload,
      own: "Saved versions", other: "Review changes" },
    { component: ChangesPage, page: "Current changes", otherPage: "Git log", payload: repositoryRoutes[1].payload,
      own: "Review changes", other: "Saved versions" }
  ])("shows $page as a page of its own", async ({ component, page, otherPage, payload, own, other }) => {
    const fixture = mountHistoryWorkspace({ component });
    try {
      await fixture.respond(0, payload);
      await fixture.respond(1, { canonicalCommit: historyCommit, ok: true });
      const text = nodeText(fixture.container);
      expect(text).toContain(page);
      expect(text).not.toContain(otherPage);
      expect(text).toContain(own);
      expect(text).not.toContain(other);
    } finally {
      await fixture.close();
    }
  });

  it.each([
    { name: "allowed", context: {}, task: { allowed: true, kind: "update", title: "Fix this Update with the AI" } },
    {
      name: "turned off",
      context: { assistantFixAllowed: false, assistantFixRestrictionMessage: "Fix it with AI is off for this project." },
      task: { allowed: false, kind: "update", title: "Fix it with AI is off for this project." }
    }
  ])("offers a conflicting Update's repair only as Fix it with AI ($name)", async ({ context, task }) => {
    const fixture = mountHistoryWorkspace({ context });
    try {
      await fixture.respond(0, { historySnapshotCommit: historyCommit, ok: true, versions: [] });
      await fixture.respond(1, { code: "vibe64_session_update_conflict", error: "package.json conflicts.", ok: false });
      const text = nodeText(fixture.container);
      expect(text).toContain("package.json conflicts.");
      expect(findNode(fixture.container, (node) => node.type === "ai-task")?.props).toEqual(task);
      expect(text).not.toMatch(/resolve conflict manually|accept incoming|accept current/iu);
    } finally {
      await fixture.close();
    }
  });

  it("offers no AI repair for an Update problem that is not a conflict", async () => {
    const fixture = mountHistoryWorkspace();
    try {
      await fixture.respond(0, { historySnapshotCommit: historyCommit, ok: true, versions: [] });
      await fixture.respond(1, { code: "vibe64_session_update_unavailable", error: "The project could not be read.", ok: false });
      expect(nodeText(fixture.container)).toContain("The project could not be read.");
      expect(findNode(fixture.container, (node) => node.type === "ai-task")).toBeNull();
    } finally {
      await fixture.close();
    }
  });

  it("keeps Check for updates and Update usable in a session whose AI access is restricted", async () => {
    const fixture = mountHistoryWorkspace({
      context: { assistantDirectAllowed: false, assistantFixAllowed: false, requestUpdateWork: vi.fn() }
    });
    try {
      await fixture.respond(0, { historySnapshotCommit: historyCommit, ok: true, versions: [historyVersion] });
      await fixture.respond(1, {
        ahead: 0, behind: 1, branch: "main", canonicalCommit: historyCommit, ok: true, updateAvailable: true
      });
      expect(fixture.button("Check for updates").props.disabled).toBe(false);
      expect(fixture.button("Update session from main").props.disabled).toBe(false);
    } finally {
      await fixture.close();
    }
  });

  it.each([
    { behind: 1, title: "1 update available", remainder: null },
    { behind: 3, title: "3 updates available", remainder: /And 2 older\s+updates\./u }
  ])("states the exact count of $behind saved update(s), names them and the branch Update takes them from", async ({
    behind, title, remainder
  }) => {
    const status = {
      ahead: 0,
      behind,
      branch: "main",
      canonicalCommit: historyCommit,
      checkedAt: "2026-09-06T02:00:00.000Z",
      incomingVersions: [{ commit: "b".repeat(40), message: "Newer saved fixture", shortCommit: "bbbbbbb" }],
      ok: true,
      updateAvailable: true
    };
    const newer = newerSavedText(status, { selfSessionId: "history-session", unsaved: null });
    const fixture = mountHistoryWorkspace({ context: { requestUpdateWork: vi.fn() } });
    try {
      await fixture.respond(0, { historySnapshotCommit: historyCommit, ok: true, versions: [historyVersion] });
      await fixture.respond(1, status);
      const region = findNode(fixture.container, (node) => node.props.role === "status");
      expect(region.props["aria-live"]).toBe("polite");
      const text = nodeText(region);
      expect(text).toContain(title);
      expect(newer).not.toBe("");
      expect(text).toContain(newer);
      expect(text).toContain("Last checked");
      const incoming = findNode(region, (node) => node.props["aria-label"] === "Saved versions this session needs");
      expect(nodeText(incoming)).toContain("Newer saved fixture");
      if (remainder) expect(text).toMatch(remainder);
      else expect(text).not.toContain("older");
      expect(fixture.button("Update session from main")).not.toBeNull();
      expect(fixture.button("Refresh")).toBeNull();
      expect(nodeText(fixture.container)).not.toContain("Your current work is preserved when you update");
    } finally {
      await fixture.close();
    }
  });

  it("says when the session and the saved project have both changed", async () => {
    const fixture = mountHistoryWorkspace({ context: { requestUpdateWork: vi.fn() } });
    try {
      await fixture.respond(0, { historySnapshotCommit: historyCommit, ok: true, versions: [historyVersion] });
      await fixture.respond(1, {
        ahead: 1, behind: 1, branch: "main", canonicalCommit: historyCommit, ok: true, updateAvailable: true
      });
      const text = nodeText(findNode(fixture.container, (node) => node.props.role === "status"));
      expect(text).toContain("This session and the saved project have both changed");
      expect(text).toContain("Someone saved new project work after this session started");
    } finally {
      await fixture.close();
    }
  });

  it("lists saved versions newest first as a Git log and opens one full screen only when asked", async () => {
    const mergeVersion = {
      ...historyVersion, commit: "b".repeat(40), isMerge: true, message: "Combined saved fixture", shortCommit: "bbbbbbb"
    };
    const fixture = mountHistoryWorkspace();
    try {
      await fixture.respond(0, { historySnapshotCommit: historyCommit, ok: true, versions: [historyVersion, mergeVersion] });
      await fixture.respond(1, { canonicalCommit: historyCommit, ok: true });
      const log = findNode(fixture.container, (node) => node.type === "ol" && node.props["aria-label"] === "Saved versions");
      const items = log.children.filter((node) => node.type === "li");
      expect(items).toHaveLength(2);
      const latest = fixture.button(historyVersion.message);
      // The accessible name says the kind, message, author, time (in the person's locale) and short commit.
      expect(latest.props["aria-label"]).toMatch(/^Latest saved version, Latest saved fixture, History reader, .+, aaaaaaa$/u);
      expect(nodeText(latest)).toContain("Latest");
      const merge = fixture.button(mergeVersion.message);
      expect(merge.props["aria-label"]).toMatch(/^Saved version, merge, Combined saved fixture, History reader, .+, bbbbbbb$/u);
      expect(nodeText(merge)).toContain("Merge");
      expect(nodeText(merge)).not.toContain("Latest");
      expect(findNode(items[1], (node) => node.props.icon === "$merge")).not.toBeNull();
      // Nothing opens by itself: no version dialog and no read of a version's files.
      expect(findNode(fixture.container, (node) => node.type === "dialog")).toBeNull();
      expect(fixture.requests).toHaveLength(2);

      merge.props.onClick();
      await fixture.respond(2, { files: [firstVersionFile], ok: true, totalCount: 1, truncated: false });
      const dialog = findNode(fixture.container, (node) => node.type === "dialog");
      expect(dialog.props).toHaveProperty("fullscreen", "");
      expect(dialog.props.transition).toBe("dialog-bottom-transition");
      expect(nodeText(dialog)).toContain("Merge version");
      expect(nodeText(dialog)).toContain("1 changed file");
      expect(findNode(dialog, (node) => node.props["aria-label"] === "Close version details")).not.toBeNull();
      expect(fixture.button(mergeVersion.message).props["aria-current"]).toBe("true");
    } finally {
      await fixture.close();
    }
  });

  it("lists a session's current changes and a saved version's files in the same file browser", async () => {
    const fileList = (fixture, label) => findNode(fixture.container,
      (node) => node.type === "aside" && node.props["aria-label"] === label);
    const changes = mountHistoryWorkspace({ component: ChangesPage });
    try {
      await changes.respond(0, {
        canonicalCommit: historyCommit, files: [firstVersionFile], initialDiff: firstVersionDiff, ok: true,
        totalCount: 1, truncated: false, unsaved: true
      });
      await changes.respond(1, { canonicalCommit: historyCommit, ok: true });
      expect(nodeText(fileList(changes, "Changed files"))).toMatch(/a\.txt[\s\S]*Added|Added[\s\S]*a\.txt/u);
      expect(changes.renderedDiff()).toContain("first file content");
    } finally {
      await changes.close();
    }
    const history = mountHistoryWorkspace();
    try {
      await history.respond(0, { historySnapshotCommit: historyCommit, ok: true, versions: [historyVersion] });
      await history.respond(1, { canonicalCommit: historyCommit, ok: true });
      history.button(historyVersion.message).props.onClick();
      await history.respond(2, { files: [firstVersionFile], ok: true, totalCount: 1, truncated: false });
      await history.respond(3, firstVersionDiff);
      expect(nodeText(fileList(history, "Files in this version"))).toMatch(/a\.txt[\s\S]*Added|Added[\s\S]*a\.txt/u);
      expect(history.renderedDiff()).toContain("first file content");
    } finally {
      await history.close();
    }
  });

  it("says a clean session behind the saved project has nothing to save, never that it matches, and reads its work again", async () => {
    const refreshSessionWork = vi.fn(async () => ({}));
    const fixture = mountHistoryWorkspace({ component: ChangesPage, context: { refreshSessionWork } });
    try {
      await fixture.respond(0, {
        canonicalCommit: historyCommit, files: [], ok: true, totalCount: 0, truncated: false, unsaved: false
      });
      await fixture.respond(1, {
        ahead: 0, behind: 2, branch: "main", canonicalCommit: historyCommit, ok: true, updateAvailable: true
      });
      const text = nodeText(fixture.container);
      expect(text).toContain("No unsaved file changes");
      expect(text).toContain("This session has no file changes waiting to be saved.");
      expect(text).not.toMatch(/matches the project.s saved version/u);
      expect(refreshSessionWork).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.close();
    }
  });

  // Rules over the source: names that stay unique, old shapes that must not come back, and the one binding that hands
  // the session host's work refresh to its view (the view's own handover is tested in vibe64AutopilotProjectPanel).
  it("keeps each page's name unique and no old diff page, tabs, manual conflict choices or second status labels", async () => {
    const [placement, changesPage, repositoryPage, toolDefinitions, autopilotView, repositoryWorkspace,
      repositoryComposable, runtimeHost] = await Promise.all([
      source("src/placement.js"),
      source("src/pages/app/project/[slug]/dashboard/changes/index.vue"),
      source("src/pages/app/project/[slug]/dashboard/repository/index.vue"),
      source("src/lib/vibe64SessionToolDefinitions.js"),
      source("src/components/studio/vibe64-session/Vibe64AutopilotView.vue"),
      repositoryWorkspaceSource(),
      repositoryComposableSource(),
      source("src/components/studio/vibe64-session/Vibe64SessionRuntimeHost.vue")
    ]);
    const production = [placement, changesPage, repositoryPage, toolDefinitions, autopilotView].join("\n");

    expect(production.match(/label:\s*"Git log"/gu)).toHaveLength(1);
    expect(production.match(/label:\s*"Current changes"/gu)).toHaveLength(1);
    expect(production).not.toMatch(/dashboard\/diff|Vibe64SessionDiff|useVibe64DiffDialog/u);
    expect(repositoryWorkspace).not.toMatch(/resolve conflict manually|accept incoming|accept current/iu);
    expect(repositoryComposable).not.toContain("assistantDirectAllowed");
    for (const shape of ["<v-tabs", '<slot name="settings"', '<slot name="access"', 'value="settings"', 'value="access"',
      "repositoryFileStatusLabel", "$refresh"]) {
      expect(repositoryWorkspace).not.toContain(shape);
    }
    expect(repositoryComposable).not.toContain("repositoryFileStatusLabel");
    expect(repositoryComposable).not.toContain("observedWork");
    expect(runtimeHost).toContain(':refresh-session-work="refreshWorkState"');
  });
});
