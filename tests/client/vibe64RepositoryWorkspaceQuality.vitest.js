import path from "node:path";
import * as Vue from "vue";
import { describe, expect, it } from "vitest";
import { validateSchemaPayload } from "@jskit-ai/kernel/shared/validators";
import { sessionUpdateInputValidator } from "../../packages/vibe64-sessions/src/server/inputSchemas.js";
import { historyReviewPaths } from "../../packages/vibe64-terminals/src/server/sessionWorkUpdate.js";
import { allNodes, compiledUi, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";

// The repository workspace's states a person meets: why Review changes is blocked, what shows while the lists load,
// where a failed Load older versions says so, and how many files a history review does not list.

const WIDGETS = ["v-btn", "v-skeleton-loader", "v-dialog", "v-card", "v-card-title", "v-card-text", "v-card-actions",
  "v-spacer", "v-icon", "v-sheet", "v-progress-linear"];

function widget(tag) {
  return Vue.defineComponent({
    inheritAttrs: false,
    setup: (_props, { attrs, slots }) => () => {
      if (tag === "v-dialog" && !(attrs["model-value"] ?? attrs.modelValue)) return null;
      return Vue.h(tag, attrs, Object.values(slots).flatMap((slot) => slot()));
    }
  });
}

const child = (tag, props = []) => ({
  default: {
    inheritAttrs: false,
    props,
    setup: (own, { attrs, slots }) => () => Vue.h(tag, attrs, [
      own.title || "", own.error ? String(own.error?.message || own.error) : "",
      ...Object.values(slots).flatMap((slot) => slot())
    ])
  }
});

function workspaceState(overrides = {}) {
  return {
    applyUpdates: async () => {},
    bringInBranch: async () => {},
    changes: Vue.reactive({ error: "", loading: false, loadingMore: false, payload: null }),
    checkForUpdates: () => {},
    currentDiff: Vue.reactive({ error: "", loading: false, payload: null }),
    history: Vue.reactive({ error: "", loading: false, payload: null, versions: [] }),
    loadChanges: () => {},
    loadHistory: () => {},
    loadMoreVersionFiles: () => {},
    saveWork: () => {},
    saveWorkBlocked: Vue.ref(false),
    saveWorkBlockedReason: Vue.ref(""),
    saving: Vue.ref(false),
    selectCurrentFile: () => {},
    selectedCurrentPath: Vue.ref(""),
    selectedVersion: Vue.ref(null),
    selectedVersionPath: Vue.ref(""),
    selectVersion: async () => {},
    selectVersionFile: () => {},
    sessionId: Vue.ref("session-1"),
    sessionUpdateLabel: Vue.ref("Update session"),
    sourceOperationsSuspended: Vue.ref(false),
    updates: Vue.reactive({ applying: false, canonicalChangePending: false, checking: false, error: "", errorCode: "", payload: null }),
    versionDiff: Vue.ref(null),
    versionFiles: Vue.ref(null),
    ...overrides
  };
}

async function mountWorkspace(state, view) {
  const Workspace = compiledUi(path.resolve("src/components/studio/repository/Vibe64RepositoryWorkspace.vue"), {
    vue: Vue,
    "@/components/studio/StudioErrorNotice.vue": child("notice", ["error", "title"]),
    "@/components/studio/Vibe64DashboardPageHeader.vue": child("page-header", ["title"]),
    "@local/vibe64-ai-tasks/client": { Vibe64AiTaskButton: child("ai-task").default },
    "@/components/studio/repository/Vibe64BringInBranchDialog.vue": child("bring-in"),
    "@/components/studio/repository/Vibe64RepositoryFileBrowser.vue": child("file-browser"),
    "@/components/studio/repository/Vibe64RepositoryHistoryList.vue": child("history-list"),
    "@/components/studio/repository/Vibe64RepositoryVersionDialog.vue": child("version-dialog"),
    "@/composables/useVibe64RepositoryWorkspace.js": { useVibe64RepositoryWorkspace: () => state },
    "@/lib/vibe64SessionRepositoryWorkState.js": { saveWorkReadyTitle: () => "Review the changes, then save them" },
    "@/lib/vibe64GithubProject.js": { projectRepositoryHasBranches: () => false },
    "@/lib/vibe64RepositoryStatusText.js": {
      changesEmptyState: () => ({ detail: "", title: "" }),
      changesUnsaved: () => true,
      incomingVersions: () => [],
      summaryDetail: () => "Some detail",
      summaryTitle: () => "This session has unsaved work",
      updateDetail: () => "",
      updateTitle: () => ""
    }
  });
  const root = { children: [] };
  const app = createTreeRenderer().createApp({ render: () => Vue.h(Workspace, { dashboardContext: {}, view }) });
  for (const tag of WIDGETS) app.component(tag, widget(tag));
  app.mount(root);
  await Vue.nextTick();
  return { app, root };
}

const tagged = (root, tag) => allNodes(root).filter((node) => node.tag === tag);

describe("Repository workspace states", () => {
  it("shows why Review changes is blocked as text, and on the wrapper of its disabled button", async () => {
    const reason = "Wait for the current repository operation to finish";
    const state = workspaceState({ saveWorkBlocked: Vue.ref(true), saveWorkBlockedReason: Vue.ref(reason) });
    const { app, root } = await mountWorkspace(state, "changes");
    try {
      expect(textOf(root)).toContain(reason);
      const button = tagged(root, "v-btn").find((node) => textOf(node).includes("Review changes"));
      expect(button.props.disabled).toBe(true);
      expect(button.parent.props.title).toBe(reason);
    } finally {
      app.unmount();
    }
  });

  it("holds the changes and history lists' place with a skeleton while they load", async () => {
    const changes = workspaceState();
    changes.changes.loading = true;
    const first = await mountWorkspace(changes, "changes");
    try {
      expect(tagged(first.root, "v-skeleton-loader")).toHaveLength(1);
      expect(tagged(first.root, "v-progress-linear")).toHaveLength(0);
    } finally {
      first.app.unmount();
    }
    const history = workspaceState();
    history.history.loading = true;
    const second = await mountWorkspace(history, "history");
    try {
      expect(tagged(second.root, "v-skeleton-loader")).toHaveLength(1);
      expect(tagged(second.root, "v-progress-linear")).toHaveLength(0);
    } finally {
      second.app.unmount();
    }
  });

  it("says a failed Load older versions failed below the list, beside its retry, and keeps the list", async () => {
    const state = workspaceState();
    Object.assign(state.history, {
      error: "GitHub did not answer.",
      payload: { ok: true },
      versions: [{ commit: "a".repeat(40) }]
    });
    const { app, root } = await mountWorkspace(state, "history");
    try {
      const section = tagged(root, "history-list")[0].parent;
      const order = section.children.map((node) => node.tag);
      expect(order.indexOf("notice")).toBeGreaterThan(order.indexOf("history-list"));
      const notice = tagged(root, "notice")[0];
      expect(textOf(notice)).toContain("Older versions could not load");
      expect(textOf(notice)).toContain("GitHub did not answer.");
      expect(textOf(notice)).toContain("Try again");
    } finally {
      app.unmount();
    }
  });

  it("keeps the first-load failure's notice with its retry above, when no list loaded", async () => {
    const state = workspaceState();
    state.history.error = "GitHub did not answer.";
    const { app, root } = await mountWorkspace(state, "history");
    try {
      const notices = tagged(root, "notice");
      expect(notices).toHaveLength(1);
      expect(textOf(notices[0])).toContain("Version history could not load");
      expect(textOf(notices[0])).toContain("Retry history");
    } finally {
      app.unmount();
    }
  });

  it("says how many files a history review does not list", async () => {
    const state = workspaceState();
    state.updates.payload = {
      canonicalCommit: "b".repeat(40),
      historyReview: {
        baseCommit: "a".repeat(40),
        canonicalCommit: "b".repeat(40),
        changedPathCount: 250,
        changedPaths: Array.from({ length: 100 }, (_, index) => `file-${index}.txt`)
      },
      ok: true,
      updateAvailable: true
    };
    const { app, root } = await mountWorkspace(state, "history");
    try {
      const review = tagged(root, "v-btn").find((node) => textOf(node).includes("Review and reconcile session"));
      review.props.onClick();
      await Vue.nextTick();
      expect(textOf(root)).toContain("And 150 more files");
    } finally {
      app.unmount();
    }
  });

  it("reconciles with a review the Update's input accepts, though the check also counted its files", async () => {
    const applied = [];
    const state = workspaceState({ applyUpdates: async (options) => { applied.push(options); } });
    const identities = Object.fromEntries(["baseCommit", "canonicalCommit", "sessionHead", "worktreeTree"]
      .map((key, index) => [key, String(index + 1).repeat(40)]));
    state.updates.payload = {
      canonicalCommit: identities.canonicalCommit,
      historyReview: { ...identities, ...historyReviewPaths(Array.from({ length: 150 }, (_, index) => `file-${index}.txt`)) },
      ok: true,
      updateAvailable: true
    };
    const { app, root } = await mountWorkspace(state, "history");
    try {
      tagged(root, "v-btn").find((node) => textOf(node).includes("Review and reconcile session")).props.onClick();
      await Vue.nextTick();
      await tagged(root, "v-btn").find((node) => textOf(node).trim() === "Reconcile session").props.onClick();
      expect(applied).toHaveLength(1);
      expect(applied[0].historyReview).toMatchObject(identities);
      expect(applied[0].historyReview.changedPaths).toHaveLength(100);
      expect(() => validateSchemaPayload({ ...sessionUpdateInputValidator, mode: "create" },
        { sessionId: "session-1", ...applied[0] }, { context: "updates.apply input" })).not.toThrow();
    } finally {
      app.unmount();
    }
  });

  it("names the reconcile dialog by its title", async () => {
    const state = workspaceState();
    state.updates.payload = {
      canonicalCommit: "b".repeat(40),
      historyReview: { baseCommit: "a".repeat(40), canonicalCommit: "b".repeat(40), changedPathCount: 0, changedPaths: [] },
      ok: true,
      updateAvailable: true
    };
    const { app, root } = await mountWorkspace(state, "history");
    try {
      tagged(root, "v-btn").find((node) => textOf(node).includes("Review and reconcile session")).props.onClick();
      await Vue.nextTick();
      const [dialog] = tagged(root, "v-dialog");
      const id = dialog.props["aria-labelledby"];
      expect(id).toBeTruthy();
      const title = allNodes(dialog).find((node) => node.props?.id === id);
      expect(textOf(title).trim()).toBe("Reconcile after rewritten project history");
    } finally {
      app.unmount();
    }
  });
});
