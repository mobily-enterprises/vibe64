import { describe, expect, it, vi } from "vitest";

// JSKIT's v-pending, recording its state on its button.
vi.mock("@jskit-ai/shell-web/client/directives/vPending", () => {
  const record = (element, binding) => { element.pending = Boolean(binding.value); };
  return { vPending: { mounted: record, updated: record } };
});

import {
  AUTO_START_ATTEMPT_COOLDOWN_MS,
  AUTO_START_STABILITY_DELAY_MS,
  autoStartOutputsLoading,
  launchAutoStartAttemptStorageKey,
  readLaunchAutoStartAttemptCooldown,
  shouldScheduleLaunchAutoStart
} from "../../src/lib/vibe64LaunchAutoStart.js";
import { fakeStorage, previewStatusSurface } from "./helpers/outputControlsFixtures.js";
import {
  createLaunchBrowserOpener,
  launchBrowserTargetHref,
  launchBrowserTargetName,
  launchPreviewLocationStorageKey,
  launchPreviewToolbarStorageKey,
  openLaunchBrowserTarget,
  openPendingLaunchBrowserWindow,
  openReadyLaunchBrowserTarget
} from "../../src/lib/vibe64LaunchBrowserWindow.js";
import {
  launchPreviewFromStatus,
  launchPreviewIdentityNotice,
  launchPreviewRequiresProxy,
  launchPreviewTestNotice,
  normalizeLaunchPreview
} from "../../src/lib/vibe64LaunchPreview.js";
import {
  browserCanOpenTarget,
  resolveLaunchPreviewDestination,
  sameSiteLoopbackPreviewUrl
} from "../../src/lib/vibe64LaunchPreviewDestination.js";
import {
  nextLaunchPreviewToolbarPosition,
  normalizeLaunchPreviewToolbarPosition
} from "../../src/lib/vibe64LaunchPreviewToolbar.js";
import {
  LAUNCH_STATUS_RETRY_LIMIT,
  launchControlScopeKey,
  launchControlsCanLoadTargets,
  launchControlsSessionCanRun,
  launchStatusAgentWriteBusy,
  launchStatusErrorText,
  launchStatusRetryDelay,
  launchStatusShouldRetry,
  outputTargetWorktreePath,
  outputTargetsRealtimeShouldRefresh
} from "../../src/lib/vibe64LaunchStatus.js";
import {
  vibe64BrowserTabOriginId
} from "../../src/lib/vibe64BrowserTabOrigin.js";
import {
  managedPreviewTarget,
  preferredPreviewTarget
} from "@local/studio-terminal-core/shared";
import { readFileSync } from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as VueRuntime from "vue";
import { createRenderer, createSSRApp, h, nextTick, ref, ssrContextKey } from "vue";
import { renderToString } from "@vue/server-renderer";
import { createVuetify } from "vuetify";
import Vibe64PreviewStatus from "../../src/components/studio/Vibe64PreviewStatus.vue";
import { useVibe64PreviewPresentation } from "../../src/composables/useVibe64PreviewPresentation.js";
import { NO_PROJECT_REOPEN, VIBE64_PROJECT_REOPEN_KEY } from "../../src/lib/vibe64ProjectReopen.js";
import {
  launchPreviewEmptyText,
  launchPreviewNotice,
  launchPreviewRecoveryLabel
} from "../../src/lib/vibe64PreviewStatusText.js";

// A closed project's Preview surface: the presentation's own notice over refs that are false until set.
function closedPreviewSurface(reason) {
  const parts = {};
  const refs = (values = {}) => new Proxy({}, {
    get(target, name) {
      if (!(name in target)) target[name] = ref(name in values ? values[name] : name === "outputTargets" ? [] : false);
      return target[name];
    }
  });
  for (const name of ["address", "frame", "identity", "recovery", "targets"]) parts[name] = refs();
  parts.outputs = refs({ previewMessage: "Project is closed.", previewReason: reason, previewState: "project_closed" });
  parts.props = { embeddedPreview: true, session: null };
  const presentation = useVibe64PreviewPresentation(parts);
  return previewStatusSurface(presentation, parts.outputs);
}

function renderClosedPreview(reason, projectReopen) {
  const view = createSSRApp({ render: () => h(Vibe64PreviewStatus, { surface: closedPreviewSurface(reason) }) });
  view.use(createVuetify({ ssr: true }));
  view.provide(VIBE64_PROJECT_REOPEN_KEY, projectReopen);
  return renderToString(view);
}

// The Preview's template compiled for the browser (the test runner compiles the component for the server only).
const previewStatusFile = new URL("../../src/components/studio/Vibe64PreviewStatus.vue", import.meta.url).pathname;
const { descriptor: previewStatusSfc } = parse(readFileSync(previewStatusFile, "utf8"), { filename: previewStatusFile });
const previewStatusRender = new Function("Vue", compile(previewStatusSfc.template.content, {
  bindingMetadata: compileScript(previewStatusSfc, { id: "preview-status" }).bindings,
  mode: "function",
  prefixIdentifiers: true
}).code)(VueRuntime);

// A closed project's Preview, mounted: its Reopen button, whose click and pending state the test drives.
function mountClosedPreview(reason, projectReopen) {
  const renderer = createRenderer({
    createElement: (type) => ({ type, children: [], props: {} }),
    createText: (text) => ({ type: "text", text, children: [] }),
    createComment: (text) => ({ type: "comment", text, children: [] }),
    insert(node, parent, anchor) {
      node.parent = parent;
      const index = anchor ? parent.children.indexOf(anchor) : -1;
      if (index < 0) parent.children.push(node); else parent.children.splice(index, 0, node);
    },
    remove(node) {
      const index = node.parent?.children.indexOf(node) ?? -1;
      if (index >= 0) node.parent.children.splice(index, 1);
    },
    parentNode: (node) => node.parent,
    nextSibling: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1] || null,
    patchProp: (node, key, _old, value) => { node.props[key] = value; },
    setElementText: (node, text) => { node.children = [{ type: "text", text, children: [] }]; },
    setText: (node, text) => { node.text = text; }
  });
  const PreviewStatus = { ...Vibe64PreviewStatus, render: previewStatusRender };
  const app = renderer.createApp({ render: () => h(PreviewStatus, { surface: closedPreviewSurface(reason) }) });
  const element = (tag) => ({ setup: (_props, { attrs, slots }) => () => h(tag, attrs, slots.default?.()) });
  app.component("VBtn", element("button"));
  app.component("VIcon", element("i"));
  // The server-compiled component registers its styles with the SSR context as it sets up.
  app.provide(ssrContextKey, { modules: new Set() });
  app.provide(VIBE64_PROJECT_REOPEN_KEY, projectReopen);
  const root = { children: [], props: {} };
  app.mount(root);
  const find = (node) => Object.hasOwn(node.props || {}, "data-vibe64-preview-reopen") ? node
    : node.children.map(find).find(Boolean) || null;
  const text = (node) => node.type === "text" ? node.text : node.children.map(text).join("");
  return { app, reopenButton: () => find(root), text };
}

describe("Vibe64 launch controls", () => {
  it("names each app identity Preview skips, with its reason, and a file it can't read", () => {
    const reason = "The name \"you\" is reserved by Vibe64 (default, guest and you are). Choose another, such as admin or user.";
    expect(launchPreviewIdentityNotice({})).toBeNull();
    expect(launchPreviewIdentityNotice({ previewIdentity: { fileProblem: "", skippedIdentities: [] } })).toBeNull();
    expect(launchPreviewIdentityNotice({ previewIdentity: { skippedIdentities: [{ name: "you", position: 1, reason }] } })).toEqual({
      message: `Identity 1 ("you"): ${reason} Preview can't sign in as it until it is renamed or removed in App access.`,
      title: "Preview skips an app identity"
    });
    const many = launchPreviewIdentityNotice({ previewIdentity: { skippedIdentities: [1, 2, 3, 4, 5].map((position) => ({
      name: `name-${position}`, position, reason: "It has no application value."
    })) } });
    expect(many.title).toBe("Preview skips 5 app identities");
    expect(many.message).toBe("Identity 1 (\"name-1\"): It has no application value. Identity 2 (\"name-2\"): It has no application value. " +
      "Identity 3 (\"name-3\"): It has no application value. And 2 more. " +
      "Preview can't sign in as them until they are renamed or removed in App access.");
    expect(launchPreviewIdentityNotice({ previewIdentity: { fileProblem: ".vibe64/preview-identities.json is not valid JSON (Unexpected end)." } })).toEqual({
      message: ".vibe64/preview-identities.json is not valid JSON (Unexpected end). " +
        "Preview runs without managed app identities until the file is fixed in App access.",
      title: "Preview can't read its app identities"
    });
  });
  it("shows declared test data and retains restoration failures without guessing target names", () => {
    expect(launchPreviewTestNotice({}, { id: "test-database" })).toBeNull();
    expect(launchPreviewTestNotice({}, { id: "app", dataMode: "test" }).title).toBe("Test Preview");
    expect(launchPreviewTestNotice({ previewTestRun: { state: "running" } }, { dataMode: "development" }).title).toBe("Browser tests in progress");
    expect(launchPreviewTestNotice({ previewTestRun: { state: "restoring" } }, { dataMode: "test" }).title).toBe("Restoring your app");
    // Over the test app between an agent's runs, saying when the person's app returns and how to bring it back now.
    expect(launchPreviewTestNotice({ previewTestRun: { state: "restore_pending" } }, { dataMode: "test" })).toEqual({
      title: "Your app returns after the tests",
      message: "The coding agent may run its tests again, so the test app stays for now. Your app returns when its turn ends; Restart brings it back now."
    });
    for (const state of ["restore_failed", "cleanup_required"]) {
      expect(launchPreviewTestNotice({ previewTestRun: { state } }, { dataMode: "development" }).error).toBe(true);
    }
    expect(launchPreviewTestNotice({}, { dataMode: "development" })).toBeNull();
    expect(outputTargetsRealtimeShouldRefresh({ payload: { sessionId: "one", reason: "preview-test-state-changed" } }, "one")).toBe(true);
  });
  const managedSourceMetadata = {
    source_kind: "session_clone",
    source_path: "/home/kim/.local/state/vibe64/managed-sources/user/projects/project-test/sessions/active/session-1/source",
    source_path_authority: "managed_session_source"
  };

  it("scopes launch lifecycle state by project and session", () => {
    expect(launchControlScopeKey("vibe64", "session-1")).toBe("vibe64::session-1");
    expect(launchControlScopeKey("vibe64", "session-1"))
      .not.toBe(launchControlScopeKey("shop", "session-1"));
    expect(launchControlScopeKey("vibe64", "session-1"))
      .not.toBe(launchControlScopeKey("vibe64", "session-2"));
  });

  it("builds a stable browser target name from the explicit project slug", () => {
    const firstSession = {
      sessionId: "session-1"
    };
    const secondSessionForSameProject = {
      sessionId: "session-2"
    };

    expect(launchBrowserTargetName(firstSession, "customer-app"))
      .toBe(launchBrowserTargetName(secondSessionForSameProject, "customer-app"));
    expect(launchBrowserTargetName(firstSession, "customer-app"))
      .not.toBe(launchBrowserTargetName(firstSession, "admin-app"));
    expect(launchBrowserTargetName(firstSession, "alpha_1"))
      .not.toBe(launchBrowserTargetName(firstSession, "beta_2"));
  });

  it("opens launch targets in the named browser tab without popup window features", () => {
    const browserWindow = fakeBrowserWindow();
    const target = {
      href: "http://127.0.0.1:4100",
      kind: "url"
    };
    const session = {
      targetRoot: "/workspace/customer-app"
    };

    const openedWindow = openLaunchBrowserTarget(target, session, browserWindow);

    expect(browserWindow.open).toHaveBeenCalledWith(
      target.href,
      launchBrowserTargetName(session)
    );
    expect(openedWindow.opener).toBeNull();
    expect(openedWindow.focus).toHaveBeenCalledTimes(1);
  });

  it("opens remote Studio launch targets through the preview proxy", () => {
    const browserWindow = fakeBrowserWindow({
      href: "https://person.users.example.test/projects/jskit-project"
    });
    const target = {
      href: "http://127.0.0.1:4100/home",
      kind: "url",
      previewHref: "https://v64preview-abc123def456--person.example.test/home?vibe64_preview_token=token"
    };
    const session = {
      targetRoot: "/workspace/customer-app"
    };

    openLaunchBrowserTarget(target, session, browserWindow);

    expect(launchBrowserTargetHref(target, browserWindow)).toBe(target.previewHref);
    expect(browserWindow.open).toHaveBeenCalledWith(
      target.previewHref,
      launchBrowserTargetName(session)
    );
  });

  it("opens a pending browser tab and navigates it when launch is ready", () => {
    const browserWindow = fakeBrowserWindow();
    const session = {
      targetRoot: "/workspace/customer-app"
    };
    const target = {
      href: "http://127.0.0.1:4100/home",
      kind: "url"
    };

    const pendingWindow = openPendingLaunchBrowserWindow(session, browserWindow);
    const readyWindow = openReadyLaunchBrowserTarget(target, pendingWindow, browserWindow);

    expect(browserWindow.open).toHaveBeenCalledWith(
      "about:blank",
      launchBrowserTargetName(session)
    );
    expect(pendingWindow.document.write).toHaveBeenCalledWith(expect.stringContaining("Starting app…"));
    expect(readyWindow).toBe(pendingWindow);
    expect(pendingWindow.location.href).toBe(target.href);
    expect(pendingWindow.focus).toHaveBeenCalledTimes(2);
  });

  it("opens a starting Preview from a hosted editor as Starting app…, then moves the tab to the proxied address", () => {
    const browserWindow = fakeBrowserWindow({
      href: "https://person.users.example.test/projects/customer-app"
    });
    const session = {
      sessionId: "session-1"
    };
    const starting = {
      href: "http://127.0.0.1:4100/home",
      kind: "url"
    };
    const ready = {
      ...starting,
      previewHref: "https://v64preview-abc123def456.person.users.example.test/home?vibe64_preview_token=token"
    };
    const opener = createLaunchBrowserOpener(browserWindow);

    expect(launchBrowserTargetHref(starting, browserWindow)).toBe("");
    const pendingWindow = opener.open(starting, session, "customer-app");

    expect(browserWindow.open).toHaveBeenCalledTimes(1);
    expect(browserWindow.open).toHaveBeenCalledWith("about:blank", launchBrowserTargetName(session, "customer-app"));
    expect(pendingWindow.document.write).toHaveBeenCalledWith(expect.stringContaining("Starting app…"));
    expect(opener.showReady(null)).toBeNull();
    expect(pendingWindow.location.href).toBe("");

    expect(opener.showReady(ready)).toBe(pendingWindow);
    expect(pendingWindow.location.href).toBe(ready.previewHref);
    expect(browserWindow.open).toHaveBeenCalledTimes(1);
    expect(opener.showReady(ready)).toBeNull();
  });

  it("opens the loopback address at once from a local editor, and leaves a waiting tab the person closed", () => {
    const localWindow = fakeBrowserWindow();
    const target = {
      href: "http://127.0.0.1:4100/home",
      kind: "url"
    };
    const localOpener = createLaunchBrowserOpener(localWindow);
    localOpener.open(target, {}, "customer-app");
    expect(localWindow.open).toHaveBeenCalledWith(target.href, launchBrowserTargetName({}, "customer-app"));

    const hostedWindow = fakeBrowserWindow({
      href: "https://person.users.example.test/projects/customer-app"
    });
    const hostedOpener = createLaunchBrowserOpener(hostedWindow);
    const pendingWindow = hostedOpener.open(target, {}, "customer-app");
    pendingWindow.closed = true;
    expect(hostedOpener.showReady({
      ...target,
      previewHref: "https://v64preview-abc123def456.person.users.example.test/home?vibe64_preview_token=token"
    })).toBeNull();
    expect(pendingWindow.location.href).toBe("");
    expect(hostedWindow.open).toHaveBeenCalledTimes(1);
  });

  it("abandons a waiting tab when the editor moves to another session", () => {
    const browserWindow = fakeBrowserWindow({
      href: "https://person.users.example.test/projects/customer-app"
    });
    const opener = createLaunchBrowserOpener(browserWindow);
    const pendingWindow = opener.open({ href: "http://127.0.0.1:4100/home", kind: "url" }, {}, "customer-app");
    opener.abandon();
    expect(opener.showReady({
      href: "http://127.0.0.1:4200/home",
      kind: "url",
      previewHref: "https://v64preview-fedcba654321.person.users.example.test/home?vibe64_preview_token=other"
    })).toBeNull();
    expect(pendingWindow.location.href).toBe("");
  });

  it("rejects non-url launch targets", () => {
    const browserWindow = fakeBrowserWindow();

    expect(browserCanOpenTarget({ href: "http://127.0.0.1:4100", kind: "url" })).toBe(true);
    expect(browserCanOpenTarget({ href: "mailto:test@example.com", kind: "mailto" })).toBe(false);
    expect(openLaunchBrowserTarget({ href: "mailto:test@example.com", kind: "mailto" }, {}, browserWindow))
      .toBeNull();
    expect(browserWindow.open).not.toHaveBeenCalled();
  });

  it("detects when a session has the worktree needed to load launch targets", () => {
    expect(outputTargetWorktreePath({
      currentStep: "source_created",
      sessionId: "session-1",
      status: "active"
    })).toBe("");

    expect(outputTargetWorktreePath({
      completedSteps: ["source_created"],
      sessionId: "session-1",
      sessionRoot: "/workspace/vibe64-local-editor/state/projects/project-test/sessions/active/session-1",
      status: "active"
    })).toBe("");

    expect(outputTargetWorktreePath({
      metadata: managedSourceMetadata,
      sourcePath: managedSourceMetadata.source_path,
      sessionId: "session-1",
      sourceReady: true
    })).toBe(managedSourceMetadata.source_path);

    expect(outputTargetWorktreePath({
      completedSteps: ["source_created"],
      metadata: managedSourceMetadata,
      sessionId: "session-1",
      sessionRoot: "/workspace/vibe64-local-editor/state/projects/project-test/sessions/active/session-1",
      sourceReady: true
    })).toBe("");
  });

  it("keeps hidden launch controls inert even when the session has a worktree", () => {
    const session = {
      completedSteps: ["source_created"],
      metadata: managedSourceMetadata,
      sourcePath: managedSourceMetadata.source_path,
      sessionId: "session-1",
      sessionRoot: "/workspace/vibe64-local-editor/state/projects/project-test/sessions/active/session-1",
      status: "active"
    };

    expect(launchControlsCanLoadTargets({
      displayed: true,
      session
    })).toBe(true);
    expect(launchControlsCanLoadTargets({
      displayed: false,
      session
    })).toBe(false);
    expect(launchControlsCanLoadTargets({
      displayed: true,
      session,
      sourceOperationsSuspended: true
    })).toBe(false);
  });

  it("recognizes the source write-boundary response as a suppressible status collision", () => {
    expect(launchStatusAgentWriteBusy({
      code: "vibe64_agent_write_mode_busy"
    })).toBe(true);
    expect(launchStatusAgentWriteBusy({
      response: {
        errors: [{ code: "vibe64_agent_write_mode_busy" }]
      }
    })).toBe(true);
    expect(launchStatusAgentWriteBusy({
      code: "vibe64_launch_invalid"
    })).toBe(false);
    expect(launchStatusAgentWriteBusy(new Error("Request failed."))).toBe(false);
  });

  it("keeps closed or closing sessions out of launch controls", () => {
    const session = {
      completedSteps: ["source_created"],
      metadata: managedSourceMetadata,
      sourcePath: managedSourceMetadata.source_path,
      sessionId: "session-1",
      sessionRoot: "/workspace/vibe64-local-editor/state/projects/project-test/sessions/active/session-1",
      sourceReady: true,
      status: "active"
    };

    expect(launchControlsSessionCanRun(session)).toBe(true);
    expect(launchControlsCanLoadTargets({
      displayed: true,
      session: {
        ...session,
        status: "archived"
      }
    })).toBe(false);
    expect(launchControlsCanLoadTargets({
      displayed: true,
      session: {
        ...session,
        metadata: {
          ...managedSourceMetadata,
          session_closing_reason: "archived"
        }
      }
    })).toBe(false);
  });

  it("selects the first browser action as the embedded preview destination", () => {
    const actions = [
      {
        href: "mailto:test@example.com",
        kind: "mailto"
      },
      {
        href: "http://127.0.0.1:4103/home?mode=dev",
        kind: "url"
      }
    ];

    expect(resolveLaunchPreviewDestination(actions)).toMatchObject({
      displayHref: "http://127.0.0.1:4103/home?mode=dev",
      embedHref: "http://127.0.0.1:4103/home?mode=dev",
      unavailableReason: ""
    });
  });

  it("normalizes canonical server preview status", () => {
    expect(normalizeLaunchPreview({
      canRestart: true,
      canShowLog: true,
      href: " http://127.0.0.1:4188/app ",
      message: "Preview is ready.",
      state: "ready",
      targetHref: " http://127.0.0.1:4100/app ",
      terminalId: "terminal-1"
    })).toEqual({
      canRestart: true,
      canShowLog: true,
      canStart: false,
      href: "http://127.0.0.1:4188/app",
      message: "Preview is ready.",
      reason: "",
      recovery: null,
      state: "ready",
      stoppedIntent: false,
      targetHref: "http://127.0.0.1:4100/app",
      terminalId: "terminal-1"
    });

    expect(normalizeLaunchPreview({
      state: "unknown"
    }).state).toBe("idle");
    expect(normalizeLaunchPreview({
      state: "project_closed"
    }).message).toBe("Project is closed.");
  });

  it("names an idle close in Preview, and offers the page's Reopen for any close", async () => {
    expect(normalizeLaunchPreview({ reason: "idle-timeout", state: "project_closed" }).reason).toBe("idle-timeout");
    expect(launchPreviewNotice({ message: "Project is closed.", reason: "idle-timeout", state: "project_closed" })).toEqual({
      message: "Vibe64 closes a project after 30 minutes without activity. Reopen restarts it.",
      title: "Closed after 30 minutes idle"
    });
    expect(launchPreviewEmptyText({ previewMessage: "Project is closed.", previewReason: "idle-timeout", previewState: "project_closed" }))
      .toBe("Closed after 30 minutes idle. Vibe64 closes a project after 30 minutes without activity. Reopen restarts it.");
    for (const reason of ["user-close-project", "project-runtime-marker-missing", ""]) {
      expect(launchPreviewNotice({ message: "Project is closed.", reason, state: "project_closed" })).toEqual({
        message: "Project is closed.",
        title: "Project is closed"
      });
    }

    const reopen = vi.fn();
    const idleHtml = await renderClosedPreview("idle-timeout", { reopen, reopening: ref(false) });
    expect(idleHtml).toContain("Closed after 30 minutes idle");
    expect(idleHtml).toContain("data-vibe64-preview-reopen");
    expect(idleHtml).toMatch(/data-vibe64-preview-reopen[\s\S]*?>\s*Reopen\s*</u);
    const deliberateHtml = await renderClosedPreview("user-close-project", { reopen, reopening: ref(false) });
    expect(deliberateHtml).toContain("Project is closed.");
    expect(deliberateHtml).not.toContain("minutes idle");
    expect(deliberateHtml).toContain("data-vibe64-preview-reopen");
    expect(await renderClosedPreview("idle-timeout", { reopen, reopening: ref(true) }))
      .toMatch(/data-vibe64-preview-reopen[\s\S]*?>\s*Reopening…\s*</u);
    // Without a project page to reopen it, the Preview offers no Reopen.
    expect(await renderClosedPreview("idle-timeout", NO_PROJECT_REOPEN)).not.toContain("data-vibe64-preview-reopen");

    // Pressed, Reopen runs the page's reopen, then says Reopening… and stays pending (JSKIT's v-pending, which ignores
    // a second press) until the reopen settles.
    const reopening = ref(false);
    const pageReopen = vi.fn(() => { reopening.value = true; });
    const view = mountClosedPreview("idle-timeout", { reopen: pageReopen, reopening });
    try {
      const button = view.reopenButton();
      expect(view.text(button).trim()).toBe("Reopen");
      expect(button.pending).toBe(false);
      button.props.onClick();
      expect(pageReopen).toHaveBeenCalledTimes(1);
      await nextTick();
      expect(view.text(view.reopenButton()).trim()).toBe("Reopening…");
      expect(view.reopenButton().pending).toBe(true);
      reopening.value = false;
      await nextTick();
      expect(view.reopenButton().pending).toBe(false);
    } finally {
      view.app.unmount();
    }
  });

  it("says since when an asleep Preview sleeps, on the viewer's clock, and offers Start preview, never Stop's words", () => {
    // 14:05 on the viewer's own clock, sent as the server writes it, in UTC; written as the viewer's locale writes a time
    // (14:05, 2:05 PM, 14.05), so the message is compared with that, never with one locale's shape.
    const asleepSince = new Date(2026, 11, 5, 14, 5).toISOString();
    const clock = new Date(asleepSince).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const preview = normalizeLaunchPreview({ asleepSince, message: "Preview is asleep.", state: "asleep" });
    expect(preview.state).toBe("asleep");
    expect(preview.message).toBe(`Asleep since ${clock}. Opens again when you look at it.`);
    // Without a time or words of the server's, it reads the one asleep wording.
    expect(normalizeLaunchPreview({ state: "asleep" }).message)
      .toBe("Preview is asleep. It opens again when someone looks at it.");
    expect(launchPreviewNotice({ message: preview.message, state: "asleep" })).toEqual({
      message: `Asleep since ${clock}. Opens again when you look at it.`,
      title: "Preview is asleep"
    });
    expect(launchPreviewNotice({ state: "asleep" })).toEqual({
      message: "Preview is asleep. It opens again when someone looks at it.",
      title: "Preview is asleep"
    });
    expect(launchPreviewEmptyText({ previewMessage: preview.message, previewState: "asleep" })).toBe(preview.message);
    expect(launchPreviewRecoveryLabel({ canRestart: true, canStart: true, state: "asleep" })).toBe("Start preview");
    expect(launchPreviewRecoveryLabel({ canRestart: true, state: "asleep", terminalCanRestart: true })).toBe("Start preview");
  });

  it("normalizes legacy launch preview targets into preview status", () => {
    expect(launchPreviewFromStatus({
      activeTerminal: {
        id: "terminal-1"
      },
      openTarget: {
        href: " http://127.0.0.1:4100/home ",
        previewHref: " http://127.0.0.1:49000/home "
      },
      previewTarget: {
        href: " http://127.0.0.1:49000/home ",
        targetHref: " http://127.0.0.1:4100/home "
      }
    })).toEqual({
      canRestart: true,
      canShowLog: true,
      canStart: false,
      href: "http://127.0.0.1:49000/home",
      message: "Preview is ready.",
      reason: "",
      recovery: null,
      state: "ready",
      stoppedIntent: false,
      targetHref: "http://127.0.0.1:4100/home",
      terminalId: "terminal-1"
    });

    expect(launchPreviewFromStatus({
      preview: {
        message: "No preview proxy port is available.",
        state: "failed"
      },
      previewTarget: {
        href: "http://127.0.0.1:49000/home"
      }
    }).state).toBe("failed");
  });

  it("uses the proxy URL for the embedded iframe and the target URL for display", () => {
    const actions = [
      {
        href: "http://127.0.0.1:4103/home",
        kind: "url",
        previewHref: "http://127.0.0.1:4188/home"
      }
    ];

    expect(resolveLaunchPreviewDestination(actions)).toMatchObject({
      displayHref: "http://127.0.0.1:4103/home",
      embedHref: "http://127.0.0.1:4188/home",
      unavailableReason: ""
    });
  });

  it("does not fall back to direct URLs when preview auth requires the proxy", () => {
    const actions = [
      {
        href: "http://127.0.0.1:4103/home",
        kind: "url"
      }
    ];

    expect(resolveLaunchPreviewDestination(actions, {
      requirePreviewProxy: true
    })).toMatchObject({
      displayHref: "http://127.0.0.1:4103/home",
      embedHref: "",
      unavailableReason: "Waiting for the preview proxy URL."
    });
    expect(launchPreviewRequiresProxy({
      previewAuth: "application-command"
    })).toBe(true);
    expect(launchPreviewRequiresProxy({
      previewAuth: ""
    })).toBe(false);
  });

  it("does not embed raw loopback launch URLs from a public Studio host", () => {
    const actions = [
      {
        href: "http://127.0.0.1:4103/home",
        kind: "url"
      }
    ];

    expect(resolveLaunchPreviewDestination(actions, {
      studioHref: "https://person.example.test/app/project/shop"
    })).toMatchObject({
      displayHref: "",
      embedHref: "",
      unavailableReason: expect.stringMatching(/only reachable from the server/u)
    });
    expect(resolveLaunchPreviewDestination([{
      ...actions[0],
      previewHref: "https://v64preview-abc123--person.example.test/home"
    }], {
      studioHref: "https://person.example.test/app/project/shop"
    })).toMatchObject({
      displayHref: "https://v64preview-abc123--person.example.test/home",
      embedHref: "https://v64preview-abc123--person.example.test/home"
    });
    expect(resolveLaunchPreviewDestination([{
      ...actions[0],
      previewHref: "http://127.0.0.1:49100/home?vibe64_preview_token=abc"
    }], {
      studioHref: "https://person.example.test/app/project/shop"
    }).embedHref).toBe("");
  });

  it("does not embed remote HTTP previews from HTTPS Studio", () => {
    const actions = [
      {
        href: "http://127.0.0.1:4103/home",
        kind: "url",
        previewHref: "http://v64preview-abc123def456--person.example.test/home?vibe64_preview_token=abc"
      }
    ];

    expect(resolveLaunchPreviewDestination(actions, {
      studioHref: "https://person.users.example.test/app/project/whs"
    })).toMatchObject({
      displayHref: "http://v64preview-abc123def456--person.example.test/home?vibe64_preview_token=abc",
      embedHref: "",
      unavailableReason: expect.stringMatching(/HTTP previews cannot be embedded from HTTPS Studio/u)
    });
  });

  it("applies mixed-content checks to direct preview URLs too", () => {
    expect(resolveLaunchPreviewDestination([{
      href: "http://preview.example.test/home",
      kind: "url"
    }], {
      studioHref: "https://studio.example.test/app/project/demo"
    })).toMatchObject({
      embedHref: "",
      unavailableReason: expect.stringMatching(/HTTP previews cannot be embedded from HTTPS Studio/u)
    });
  });

  it("keeps embedded loopback preview URLs same-site with the Studio page", () => {
    expect(sameSiteLoopbackPreviewUrl(
      "http://127.0.0.1:4188/home?vibe64_preview_token=abc",
      "http://localhost:3000/app/project/shop"
    )).toBe("http://localhost:4188/home?vibe64_preview_token=abc");

    expect(sameSiteLoopbackPreviewUrl(
      "http://localhost:4188/home?vibe64_preview_token=abc",
      "http://127.0.0.1:3000/app/project/shop"
    )).toBe("http://127.0.0.1:4188/home?vibe64_preview_token=abc");

    expect(sameSiteLoopbackPreviewUrl(
      "https://preview.example.test/home?vibe64_preview_token=abc",
      "https://studio.example.test/app/project/shop"
    )).toBe("https://preview.example.test/home?vibe64_preview_token=abc");
  });

  it("uses center as the default embedded preview toolbar position", () => {
    expect(normalizeLaunchPreviewToolbarPosition("")).toBe("center");
    expect(normalizeLaunchPreviewToolbarPosition("bottom")).toBe("center");
    expect(normalizeLaunchPreviewToolbarPosition("left")).toBe("left");
    expect(normalizeLaunchPreviewToolbarPosition("right")).toBe("right");
  });

  it("moves the embedded preview toolbar within the top positions", () => {
    expect(nextLaunchPreviewToolbarPosition("center", -1)).toBe("left");
    expect(nextLaunchPreviewToolbarPosition("center", 1)).toBe("right");
    expect(nextLaunchPreviewToolbarPosition("left", -1)).toBe("left");
    expect(nextLaunchPreviewToolbarPosition("right", 1)).toBe("right");
    expect(nextLaunchPreviewToolbarPosition("left", 1)).toBe("center");
    expect(nextLaunchPreviewToolbarPosition("right", -1)).toBe("center");
  });

  it("stores embedded preview toolbar position by project slug", () => {
    const firstSession = {
      sessionId: "session-1"
    };
    const secondSessionForSameProject = {
      sessionId: "session-2"
    };

    expect(launchPreviewToolbarStorageKey(firstSession, "customer-app"))
      .toBe(launchPreviewToolbarStorageKey(secondSessionForSameProject, "customer-app"));
    expect(launchPreviewToolbarStorageKey(firstSession, "customer-app"))
      .not.toBe(launchPreviewToolbarStorageKey(firstSession, "admin-app"));
    expect(launchPreviewToolbarStorageKey(firstSession, "alpha_1"))
      .not.toBe(launchPreviewToolbarStorageKey(firstSession, "beta_2"));
  });

  it("stores embedded preview location by project slug", () => {
    const firstSession = {
      sessionId: "session-1"
    };
    const secondSessionForSameProject = {
      sessionId: "session-2"
    };

    expect(launchPreviewLocationStorageKey(firstSession, "customer-app"))
      .toBe(launchPreviewLocationStorageKey(secondSessionForSameProject, "customer-app"));
    expect(launchPreviewLocationStorageKey(firstSession, "customer-app"))
      .not.toBe(launchPreviewLocationStorageKey(firstSession, "admin-app"));
    expect(launchPreviewLocationStorageKey(firstSession, "alpha_1"))
      .not.toBe(launchPreviewLocationStorageKey(firstSession, "beta_2"));
  });

  it("requires a stable visible idle scope before scheduling embedded preview auto-start", () => {
    const readyState = {
      autoStartKey: "",
      key: "shop::session-1:dev",
      loading: false,
      operationBusy: false,
      sessionId: "session-1",
      target: {
        available: true,
        id: "dev"
      },
      terminalDisplayed: true,
      terminalVisible: false
    };

    expect(AUTO_START_STABILITY_DELAY_MS).toBeGreaterThan(0);
    expect(autoStartOutputsLoading({
      outputTargetsLoading: false,
      outputTargetsSettled: true
    })).toBe(false);
    expect(autoStartOutputsLoading({
      outputTargetsLoading: false,
      outputTargetsSettled: false
    })).toBe(true);
    expect(autoStartOutputsLoading({
      outputTargetsLoading: true,
      outputTargetsSettled: true
    })).toBe(true);
    expect(shouldScheduleLaunchAutoStart(readyState)).toBe(true);
    expect(shouldScheduleLaunchAutoStart({ ...readyState, stoppedIntent: true })).toBe(false);
    expect(shouldScheduleLaunchAutoStart({
      ...readyState,
      loading: true
    })).toBe(false);
    expect(shouldScheduleLaunchAutoStart({
      ...readyState,
      operationBusy: true
    })).toBe(false);
    expect(shouldScheduleLaunchAutoStart({
      ...readyState,
      externalBusy: true
    })).toBe(false);
    expect(shouldScheduleLaunchAutoStart({
      ...readyState,
      sessionLaunchable: false
    })).toBe(false);
    expect(shouldScheduleLaunchAutoStart({
      ...readyState,
      target: {
        available: false,
        id: "dev"
      }
    })).toBe(false);
    expect(shouldScheduleLaunchAutoStart({
      ...readyState,
      terminalDisplayed: false
    })).toBe(false);
    expect(shouldScheduleLaunchAutoStart({
      ...readyState,
      terminalVisible: true
    })).toBe(false);
    expect(shouldScheduleLaunchAutoStart({
      ...readyState,
      autoStartKey: readyState.key
    })).toBe(false);
    expect(shouldScheduleLaunchAutoStart({
      ...readyState,
      sessionId: ""
    })).toBe(false);
  });

  it("keeps embedded preview auto-start attempts on cooldown across reloads", () => {
    const storage = fakeStorage();
    const key = "shop::session-1:dev";
    const storageKey = launchAutoStartAttemptStorageKey(key);

    expect(AUTO_START_ATTEMPT_COOLDOWN_MS).toBe(7000);

    storage.setItem(storageKey, JSON.stringify({
      key,
      startedAt: 1000
    }));

    expect(readLaunchAutoStartAttemptCooldown(key, {
      now: 1000,
      storage
    })).toBe(AUTO_START_ATTEMPT_COOLDOWN_MS);
    expect(readLaunchAutoStartAttemptCooldown(key, {
      now: 1000 + AUTO_START_ATTEMPT_COOLDOWN_MS - 1,
      storage
    })).toBe(1);
    expect(readLaunchAutoStartAttemptCooldown(key, {
      now: 1000 + AUTO_START_ATTEMPT_COOLDOWN_MS + 1,
      storage
    })).toBe(0);
    expect(storage.getItem(storageKey)).toBe(null);
  });

  it("retries transient launch status failures without polling missing routes", () => {
    expect(LAUNCH_STATUS_RETRY_LIMIT).toBe(2);
    expect(launchStatusRetryDelay(0)).toBe(1000);
    expect(launchStatusRetryDelay(10)).toBe(5000);
    expect(launchStatusShouldRetry(0, { status: 0 })).toBe(true);
    expect(launchStatusShouldRetry(0, { status: 502 })).toBe(true);
    expect(launchStatusShouldRetry(0, { status: 429 })).toBe(true);
    expect(launchStatusShouldRetry(0, {
      code: "vibe64_agent_write_mode_busy",
      status: 400
    })).toBe(true);
    expect(launchStatusShouldRetry(0, { status: 404 })).toBe(false);
    expect(launchStatusShouldRetry(0, { status: 401 })).toBe(false);
    expect(launchStatusShouldRetry(LAUNCH_STATUS_RETRY_LIMIT, { status: 502 })).toBe(false);

    // A person never sees a status code, a code or a route: a status read the edge cut or that never arrived says so in
    // words, a refusal keeps the server's own words, and any other failure says the status could not be read.
    for (const error of [
      Object.assign(new Error("Request failed."), { status: 502 }),
      Object.assign(new Error("Request failed with status 504."), { status: 504 }),
      Object.assign(new Error("Network request failed."), { status: 0 })
    ]) {
      expect(launchStatusErrorText({ error, path: "/api/vibe64/sessions/session-1/outputs" }))
        .toBe("Vibe64 did not answer while Preview read its status.");
    }
    expect(launchStatusErrorText({
      error: Object.assign(new Error("Session is archiving and preview access is unavailable."), {
        code: "vibe64_session_closing",
        status: 409
      }),
      path: "/api/vibe64/sessions/session-1/outputs"
    })).toBe("Session is archiving and preview access is unavailable.");
    expect(launchStatusErrorText({
      error: Object.assign(new Error("Request failed with status 404."), { status: 404 }),
      path: "/api/vibe64/sessions/session-1/outputs"
    })).toBe("Preview's status could not be read.");
    expect(launchStatusErrorText({ fallback: "Request failed with status 504." }))
      .toBe("Preview's status could not be read.");

    expect(launchStatusErrorText({
      error: Object.assign(new Error("Assistant owns the source."), {
        code: "vibe64_agent_write_mode_busy",
        status: 400
      }),
      path: "/api/vibe64/sessions/session-1/outputs"
    })).toBe("");
  });

  it("refreshes launch targets for lifecycle events and explicit refresh hints", () => {
    const ownOriginId = vibe64BrowserTabOriginId();

    expect(outputTargetsRealtimeShouldRefresh({
      payload: {
        reason: "output-target-started",
        sessionId: "session-1"
      }
    }, "session-1")).toBe(true);
    expect(outputTargetsRealtimeShouldRefresh({
      localLaunchStarting: true,
      payload: {
        reason: "output-target-started",
        sessionId: "session-1"
      }
    }, "session-1")).toBe(false);
    expect(outputTargetsRealtimeShouldRefresh({
      payload: {
        originId: ownOriginId,
        reason: "output-target-started",
        sessionId: "session-1"
      }
    }, "session-1")).toBe(false);
    expect(outputTargetsRealtimeShouldRefresh({
      payload: {
        originId: "other-tab",
        reason: "output-target-started",
        sessionId: "session-1"
      }
    }, "session-1")).toBe(true);
    expect(outputTargetsRealtimeShouldRefresh({
      payload: {
        reason: "output-target-ready",
        sessionId: "session-1"
      }
    }, "session-1")).toBe(true);
    expect(outputTargetsRealtimeShouldRefresh({
      payload: {
        reason: "output-target-stale-cleared",
        sessionId: "session-1"
      }
    }, "session-1")).toBe(true);
    expect(outputTargetsRealtimeShouldRefresh({
      payload: {
        reason: "codex-terminal-started",
        sessionId: "session-1"
      }
    }, "session-1")).toBe(false);
    expect(outputTargetsRealtimeShouldRefresh({
      payload: {
        clientRefresh: {
          includeOutputs: true
        },
        reason: "output-target-closed",
        sessionId: "session-1"
      }
    }, "session-1")).toBe(true);
    expect(outputTargetsRealtimeShouldRefresh({
      payload: {
        clientRefresh: {
          includeOutputs: true
        },
        reason: "codex-app-server-turn-idle",
        sessionId: "session-1"
      }
    }, "session-1")).toBe(true);
    expect(outputTargetsRealtimeShouldRefresh({
      payload: {
        clientRefresh: {
          includeOutputs: true
        },
        reason: "output-target-ready",
        sessionId: "session-2"
      }
    }, "session-1")).toBe(false);
  });

  it("uses adapter preview preference while respecting availability", () => {
    const outputTargets = [
      {
        available: true,
        id: "built",
        presentation: { kind: "web" }
      },
      {
        available: false,
        default: true,
        disabledReason: "Install dependencies before running the app.",
        id: "dev",
        presentation: { kind: "web" }
      }
    ];

    expect(preferredPreviewTarget(outputTargets)?.id).toBe("dev");
    expect(managedPreviewTarget(outputTargets)?.id).toBe("built");
    expect(managedPreviewTarget(outputTargets.map((target) => ({
      ...target,
      available: true
    })))?.id).toBe("dev");
  });
});

function fakeBrowserWindow({
  href = "http://127.0.0.1:5173"
} = {}) {
  return {
    location: {
      href
    },
    open: vi.fn(() => ({
      document: {
        close: vi.fn(),
        write: vi.fn()
      },
      focus: vi.fn(),
      location: {
        href: ""
      },
      opener: {}
    }))
  };
}

import { routeLocationKey } from "vue-router";
import * as Vue from "vue";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { configureHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { useVibe64OutputControls } from "../../src/composables/useVibe64OutputControls.js";
import { useVibe64OutputAutoStart } from "../../src/composables/useVibe64OutputAutoStart.js";
import { previewDiagnosticInputValidator } from "../../packages/vibe64-terminals/src/server/inputSchemas.js";
import { provideConversationFixture } from "./helpers/conversationRuntimeFixture.js";

// The composable and the server's input schemas load with the file, not inside this file's first test, whose
// five-second limit then measures only its own work: on a busy host their first load alone took longer.
it("Preview diagnostic browser payload passes the HTTP schema with project authority in the route", async () => {
  const requests = [];
  vi.stubGlobal("window", { location: new URL("http://localhost/app/project/books"),
    localStorage: fakeStorage(), addEventListener() {}, removeEventListener() {} });
  configureHttpWebClient({ request(url, options) {
    if (url.endsWith("/preview-diagnostics")) {
      requests.push({ url, body: options.body });
      const { errors } = previewDiagnosticInputValidator.schema.create(options.body);
      if (Object.keys(errors).length) return Promise.reject(new Error(JSON.stringify(errors)));
      return Promise.resolve({ recorded: true });
    }
    return Promise.resolve({ outputTargets: [], preview: { state: "idle" } });
  } });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let controls;
  const renderer = Vue.createRenderer({ createElement: () => ({}), createComment: () => ({}), createText: () => ({}),
    insert() {}, remove() {}, setElementText() {}, setText() {}, patchProp() {}, parentNode() {}, nextSibling() {} });
  const app = renderer.createApp({ setup() {
    controls = useVibe64OutputControls({ session: Vue.ref({ sessionId: "offload" }) });
    return () => Vue.h("div");
  } });
  provideConversationFixture(app, { on() {}, off() {} }, "local");
  app.provide(routeLocationKey, { path: "/", params: {} });
  app.provide("jskit.shell-web.runtime.web-error.client", { dismiss() {}, report() { return { skipped: true }; } });
  app.use(VueQueryPlugin, { queryClient }); app.mount({});
  try {
    await expect(controls.publishPreviewDiagnostic({ event: "resource.failed", timestamp: "2026-10-16T20:51:00Z",
      frameRequestId: 1, resourceKind: "script", retryCount: 0, willRetry: true,
      frameUrl: "https://preview.example/jobs?token=secret",
      resourceUrl: "https://user:password@preview.example/src/main.js?secret=yes#private" })).resolves.toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("/api/vibe64/sessions/offload/preview-diagnostics");
    expect(requests[0].body).not.toHaveProperty("projectSlug");
    expect(requests[0].body.resourceUrl).toBe("https://preview.example/src/main.js");
    expect(requests[0].body.frameUrl).toBe("https://preview.example/jobs");
  } finally { app.unmount(); queryClient.clear(); configureHttpWebClient(); vi.unstubAllGlobals(); }
});

it("Working Ctrl-C sends raw FIFO input through the output terminal socket", async () => {
  const Vue = await import("vue");
  const { QueryClient, VueQueryPlugin } = await import("@tanstack/vue-query");
  const { configureHttpWebClient } = await import("@jskit-ai/http-web/client/lib/httpClient");
  const { useVibe64OutputControls } = await import("../../src/composables/useVibe64OutputControls.js");
  const { vibe64OutputTerminalWebSocketUrl } = await import("../../src/lib/vibe64SessionApi.js");
  const requests = [];
  const sockets = [];
  class ControlledSocket {
    static OPEN = 1; static CLOSED = 3; static CLOSING = 2;
    readyState = 1; handlers = new Map(); sent = [];
    constructor(url) { this.url = url; sockets.push(this); queueMicrotask(() => this.handlers.get("open")?.()); }
    addEventListener(name, callback) { this.handlers.set(name, callback); }
    send(message) { this.sent.push(JSON.parse(message)); }
    close() { this.readyState = 3; this.handlers.get("close")?.(); }
  }
  vi.stubGlobal("window", { location: new URL("http://127.0.0.1:5173/app/project/working"),
    localStorage: fakeStorage(), addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("WebSocket", ControlledSocket);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  configureHttpWebClient({ request(url, options) {
    requests.push({ url, options });
    return Promise.resolve({ ok: true, outputTargets: [], preview: { state: "idle" } });
  } });
  const renderer = Vue.createRenderer({ createElement: () => ({}), createComment: () => ({}), createText: () => ({}),
    insert() {}, remove() {}, setElementText() {}, setText() {}, patchProp() {}, parentNode() {}, nextSibling() {} });
  let working;
  const workingApp = renderer.createApp({ setup() {
    working = useVibe64OutputControls({ session: Vue.ref({ sessionId: "working-one", metadata: { source_kind: "session_clone",
      source_path: "/controlled/working/sessions/active/working-one/source", source_path_authority: "managed_session_source" }, sourcePath: "/controlled/working/sessions/active/working-one/source" }) });
    return () => Vue.h("div");
  } });
  provideConversationFixture(workingApp, { on() {}, off() {} }, "local");
  workingApp.provide(routeLocationKey, { path: "/", params: {} });
  workingApp.provide("jskit.shell-web.runtime.web-error.client", { dismiss() {}, report() { return { skipped: true }; } });
  workingApp.use(VueQueryPlugin, { queryClient }); workingApp.mount({});
  try {
    expect(vibe64OutputTerminalWebSocketUrl("working", "output-1")).toContain("/vibe64/sessions/working/output-runs/output-1/terminal/ws");
    await vi.waitFor(() => expect(working.loading.value).toBe(false));
    await Vue.nextTick();
    working.terminal.applyTerminalSession({ id: "working-output", status: "running" });
    await expect(working.terminal.sendCtrlC()).resolves.toBe(true);
    expect(sockets.flatMap(socket => socket.sent).filter(message => message.type === "input"))
      .toEqual([{ type: "input", data: "\u0003" }]);
    expect(requests.filter(request => request.options.method === "POST")).toHaveLength(0);
  } finally { workingApp.unmount(); queryClient.clear(); configureHttpWebClient(); vi.unstubAllGlobals(); }
});

it.each([
  ["preparation admission refusal", "VIBE64_TRAINING_PREPARATION_BUSY", 409, true],
  ["unclassified conflict", "unclassified_conflict", 409, false],
  ["ordinary startup failure", "output_start_failed", 503, false]
])("embedded auto-start handles %s without repeating unconfirmed work", async (_label, code, status, retry) => {
  const Vue = await import("vue");
  const { QueryClient, VueQueryPlugin } = await import("@tanstack/vue-query");
  const { configureHttpWebClient } = await import("@jskit-ai/http-web/client/lib/httpClient");
  const { VIBE64_ASSISTANT_VIEWER_KEY } = await import("../../src/lib/vibe64AssistantHost.js");
  const { useVibe64OutputControls } = await import("../../src/composables/useVibe64OutputControls.js");
  const { launchPreviewInFlightText } = await import("../../src/lib/vibe64PreviewStatusText.js");
  const api = "/api/vibe64/sessions";
  const target = { id: "app", available: true, default: true, mode: "interactive", presentation: { kind: "web" } };
  const session = Vue.ref({ sessionId: "saved-initial", metadata: {
    source_kind: "session_clone", source_path: "/controlled/practice/sessions/active/saved-initial/source", source_path_authority: "managed_session_source"
  }, sourcePath: "/controlled/practice/sessions/active/saved-initial/source" });
  const requests = [];
  let starts = 0;
  class ControlledSocket {
    static OPEN = 1; static CLOSED = 3; static CLOSING = 2;
    readyState = 1;
    addEventListener() {}
    send() {}
    close() { this.readyState = 3; }
  }
  vi.useFakeTimers();
  vi.stubGlobal("window", { location: new URL("http://127.0.0.1:5173/app/project/exact-practice"),
    localStorage: fakeStorage(), sessionStorage: fakeStorage(), addEventListener() {}, removeEventListener() {},
    setTimeout: (...args) => setTimeout(...args), clearTimeout: timer => clearTimeout(timer) });
  vi.stubGlobal("WebSocket", ControlledSocket);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  configureHttpWebClient({ request(url, options) {
    requests.push({ url, options });
    if (options.method === "POST") {
      starts += 1;
      if (starts === 1) return Promise.reject(Object.assign(new Error("Start refused."), { code, status }));
      return Promise.resolve({ ok: true, id: "output-1", status: "running", metadata: { outputTargetId: "app", launchReady: true } });
    }
    return Promise.resolve({ ok: true, outputTargets: [target], activeTerminal: starts > 1
      ? { id: "output-1", status: "running", metadata: { outputTargetId: "app", launchReady: true } } : null,
      preview: starts > 1 ? { state: "ready", href: "http://127.0.0.1:3000/" } : { state: "idle" } });
  } });
  let controls;
  const renderer = Vue.createRenderer({ createElement: () => ({}), createComment: () => ({}), createText: () => ({}),
    insert() {}, remove() {}, setElementText() {}, setText() {}, patchProp() {}, parentNode() {}, nextSibling() {} });
  const app = renderer.createApp({ setup() {
    controls = useVibe64OutputControls({ session, embeddedPreview: () => true,
      autoStartTargetId: () => "app" });
    return () => Vue.h("div");
  } });
  provideConversationFixture(app, { on() {}, off() {} }, "member-42");
  app.provide(VIBE64_ASSISTANT_VIEWER_KEY, Vue.ref({ actorKey: "member-42" }));
  app.provide(routeLocationKey, { path: "/", params: {} });
  app.provide("jskit.shell-web.runtime.web-error.client", { dismiss() {}, report() { return { skipped: true }; } });
  app.use(VueQueryPlugin, { queryClient }); app.mount({});
  try {
    await vi.waitFor(() => expect(controls.loading.value).toBe(false));
    await Vue.nextTick();
    await vi.advanceTimersByTimeAsync(AUTO_START_STABILITY_DELAY_MS);
    expect(starts).toBe(1);
    expect(controls.launchWaiting.value).toBe(retry);
    expect(controls.launchError.value).toBe(retry ? "" : "Start refused.");
    if (retry) {
      expect(launchPreviewInFlightText({ launchWaiting: true }))
        .toBe("Waiting for the current workspace operation to finish. Preview will retry automatically.");
    }
    await vi.advanceTimersByTimeAsync(AUTO_START_ATTEMPT_COOLDOWN_MS - 100);
    expect(starts).toBe(1);
    await vi.advanceTimersByTimeAsync(AUTO_START_STABILITY_DELAY_MS + 200);
    expect(starts).toBe(retry ? 2 : 1);
    if (retry) {
      expect(controls.launchWaiting.value).toBe(false);
      expect(controls.launchError.value).toBe("");
      expect(controls.previewState.value).toBe("ready");
      expect(controls.terminalSessionId.value).toBe("output-1");
    }
    await vi.advanceTimersByTimeAsync(AUTO_START_ATTEMPT_COOLDOWN_MS + AUTO_START_STABILITY_DELAY_MS);
    expect(starts).toBe(retry ? 2 : 1);
    const posts = requests.filter(request => request.options.method === "POST");
    expect(posts.map(request => request.url)).toEqual(Array(starts).fill(`${api}/saved-initial/output-runs`));
    expect(posts.map(request => request.options.body.outputTargetId)).toEqual(Array(starts).fill("app"));
    expect(session.value.sessionId).toBe("saved-initial");
  } finally {
    app.unmount(); queryClient.clear(); configureHttpWebClient(); vi.unstubAllGlobals(); vi.useRealTimers();
  }
});

it("a start names the Preview run the tab shows, or none, so the server keeps a run the tab has not seen", async () => {
  const Vue = await import("vue");
  const { QueryClient, VueQueryPlugin } = await import("@tanstack/vue-query");
  const { configureHttpWebClient } = await import("@jskit-ai/http-web/client/lib/httpClient");
  const { useVibe64OutputControls } = await import("../../src/composables/useVibe64OutputControls.js");
  const target = { id: "app", available: true, default: true, mode: "interactive", presentation: { kind: "web" } };
  const running = { id: "run-1", status: "running", metadata: { outputTargetId: "app", launchReady: true } };
  let shown = { ok: true, outputTargets: [target], activeTerminal: null, preview: { state: "stopped", stoppedIntent: true } };
  const posts = [];
  vi.stubGlobal("window", { location: new URL("http://127.0.0.1:5173/app/project/named-run"),
    localStorage: fakeStorage(), addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("WebSocket", class { static OPEN = 1; readyState = 3; addEventListener() {} send() {} close() {} });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  configureHttpWebClient({ request(url, options) {
    if (options.method === "POST") { posts.push(options.body); return Promise.resolve({ ok: true, ...running }); }
    return Promise.resolve(shown);
  } });
  const renderer = Vue.createRenderer({ createElement: () => ({}), createComment: () => ({}), createText: () => ({}),
    insert() {}, remove() {}, setElementText() {}, setText() {}, patchProp() {}, parentNode() {}, nextSibling() {} });
  let controls;
  const app = renderer.createApp({ setup() {
    controls = useVibe64OutputControls({ session: Vue.ref({ sessionId: "named-run", metadata: { source_kind: "session_clone",
      source_path: "/controlled/named/sessions/active/named-run/source", source_path_authority: "managed_session_source" },
    sourcePath: "/controlled/named/sessions/active/named-run/source" }) });
    return () => Vue.h("div");
  } });
  provideConversationFixture(app, { on() {}, off() {} }, "local");
  app.provide(routeLocationKey, { path: "/", params: {} });
  app.provide("jskit.shell-web.runtime.web-error.client", { dismiss() {}, report() { return { skipped: true }; } });
  app.use(VueQueryPlugin, { queryClient }); app.mount({});
  try {
    await vi.waitFor(() => expect(controls.loading.value).toBe(false));
    // Start preview on a tab still showing Stop: it saw no run.
    await expect(controls.run(target, { applyDefaultDisplay: false, forceRestart: true })).resolves.toBe(true);
    shown = { ...shown, activeTerminal: running, preview: { state: "ready", href: "http://127.0.0.1:3000/" } };
    await controls.refresh();
    await vi.waitFor(() => expect(controls.terminalSessionId.value).toBe("run-1"));
    // Restart of the run it shows.
    await expect(controls.run(target, { applyDefaultDisplay: false, forceRestart: true })).resolves.toBe(true);
    expect(posts.map(body => [body.replacesTerminalSessionId, body.forceRestart, body.automatic])).toEqual([
      ["", true, undefined],
      ["run-1", true, undefined]
    ]);
  } finally { app.unmount(); queryClient.clear(); configureHttpWebClient(); vi.unstubAllGlobals(); }
});

// A start answers within two seconds, as starting, while its workspace is prepared, and a start whose answer the hosted
// edge cut (a 504 with no code) is followed the same way: the page shows what it waits for in words, never the status.
it.each([
  ["held", () => null],
  ["cut by the edge", () => Object.assign(new Error("Request failed with status 504."), { status: 504 })]
])("a %s Preview start is followed in words until it runs", async (_label, cut) => {
  const Vue = await import("vue");
  const { QueryClient, VueQueryPlugin } = await import("@tanstack/vue-query");
  const { configureHttpWebClient } = await import("@jskit-ai/http-web/client/lib/httpClient");
  const { useVibe64OutputControls } = await import("../../src/composables/useVibe64OutputControls.js");
  const target = { id: "app", available: true, default: true, mode: "interactive", presentation: { kind: "web" } };
  const running = { id: "run-9", status: "running", metadata: { outputTargetId: "app", launchReady: true } };
  let shown = { ok: true, outputTargets: [target], activeTerminal: null, preview: { state: "stopped", stoppedIntent: true } };
  const posts = [];
  // The page reads the outputs at its own pace, 250 ms first and up to 3 s apart: these timers move it on.
  vi.useFakeTimers();
  vi.stubGlobal("window", { location: new URL("http://127.0.0.1:5173/app/project/held-run"),
    localStorage: fakeStorage(), addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("WebSocket", class { static OPEN = 1; readyState = 3; addEventListener() {} send() {} close() {} });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  configureHttpWebClient({ request(url, options) {
    if (options.method === "POST") {
      posts.push(options.body);
      const failure = cut();
      if (failure) return Promise.reject(failure);
      return Promise.resolve({ ok: true, starting: true, startId: options.body.startId, waitingFor: "workspace-preparation" });
    }
    return Promise.resolve(shown);
  } });
  const renderer = Vue.createRenderer({ createElement: () => ({}), createComment: () => ({}), createText: () => ({}),
    insert() {}, remove() {}, setElementText() {}, setText() {}, patchProp() {}, parentNode() {}, nextSibling() {} });
  let controls;
  const app = renderer.createApp({ setup() {
    controls = useVibe64OutputControls({ session: Vue.ref({ sessionId: "held-run", metadata: { source_kind: "session_clone",
      source_path: "/controlled/held/sessions/active/held-run/source", source_path_authority: "managed_session_source" },
    sourcePath: "/controlled/held/sessions/active/held-run/source" }) });
    return () => Vue.h("div");
  } });
  provideConversationFixture(app, { on() {}, off() {} }, "local");
  app.provide(routeLocationKey, { path: "/", params: {} });
  app.provide("jskit.shell-web.runtime.web-error.client", { dismiss() {}, report() { return { skipped: true }; } });
  app.use(VueQueryPlugin, { queryClient }); app.mount({});
  try {
    await vi.waitFor(() => expect(controls.loading.value).toBe(false));
    const started = controls.run(target, { applyDefaultDisplay: false, forceRestart: true });
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    const startId = posts[0].startId;
    expect(startId).toMatch(/^start_/u);
    shown = { ...shown, launchStarts: [{ startId, status: "starting", waitingFor: "workspace-preparation" }] };
    await vi.advanceTimersByTimeAsync(800);
    expect(controls.launchStartWaiting.value).toBe("Waiting for the workspace preparation to finish");
    expect(controls.launchError.value).toBe("");
    shown = { ...shown, activeTerminal: running, preview: { state: "ready", href: "http://127.0.0.1:3000/" },
      launchStarts: [{ startId, status: "started", terminalSessionId: "run-9" }] };
    await vi.advanceTimersByTimeAsync(3_500);
    await expect(started).resolves.toBe(true);
    expect(controls.terminalSessionId.value).toBe("run-9");
    expect(controls.launchError.value).toBe("");
    expect(controls.launchStartWaiting.value).toBe("");
    expect(posts).toHaveLength(1);
  } finally {
    app.unmount(); queryClient.clear(); configureHttpWebClient(); vi.unstubAllGlobals(); vi.useRealTimers();
  }
});

it.each(["succeeded", "failed", "invalid-contract"])("waits for workspace setup and exposes the %s outcome", async outcome => {
  const Vue = await import("vue");
  const { QueryClient, VueQueryPlugin } = await import("@tanstack/vue-query");
  const { configureHttpWebClient } = await import("@jskit-ai/http-web/client/lib/httpClient");
  const { VIBE64_ASSISTANT_VIEWER_KEY } = await import("../../src/lib/vibe64AssistantHost.js");
  const { useVibe64OutputControls } = await import("../../src/composables/useVibe64OutputControls.js");
  const { launchPreviewInFlightText } = await import("../../src/lib/vibe64PreviewStatusText.js");
  const api = "/api/vibe64/sessions";
  const session = Vue.ref({ sessionId: "preparing", workspaceSetup: { status: "running" }, metadata: {
    source_kind: "session_clone", source_path: "/controlled/sessions/active/preparing/source", source_path_authority: "managed_session_source"
  }, sourcePath: "/controlled/sessions/active/preparing/source" });
  const requests = [];
  vi.stubGlobal("window", { location: new URL("http://127.0.0.1:5173/app/project/exact-practice"),
    localStorage: fakeStorage(), addEventListener() {}, removeEventListener() {} });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  configureHttpWebClient({ request(url, options) {
    requests.push({ url, options });
    if (outcome === "invalid-contract") return Promise.reject(Object.assign(new Error("Unknown Stack component."), { status: 400, code: "STACK_PIECE_UNKNOWN" }));
    return Promise.resolve({ ok: true, outputTargets: [], preview: { state: "idle" } });
  } });
  let controls;
  const renderer = Vue.createRenderer({ createElement: () => ({}), createComment: () => ({}), createText: () => ({}),
    insert() {}, remove() {}, setElementText() {}, setText() {}, patchProp() {}, parentNode() {}, nextSibling() {} });
  const app = renderer.createApp({ setup() {
    controls = useVibe64OutputControls({ session }); return () => Vue.h("div");
  } });
  provideConversationFixture(app, { on() {}, off() {} }, "member-42");
  app.provide(VIBE64_ASSISTANT_VIEWER_KEY, Vue.ref({ actorKey: "member-42" }));
  app.provide(routeLocationKey, { path: "/", params: {} });
  app.provide("jskit.shell-web.runtime.web-error.client", { dismiss() {}, report() { return { skipped: true }; } });
  app.use(VueQueryPlugin, { queryClient }); app.mount({});
  try {
    await Vue.nextTick();
    expect(requests).toHaveLength(0);
    expect(controls.launchWaiting.value).toBe(true);
    expect(controls.loadError.value).toBe("");
    expect(launchPreviewInFlightText({ workspacePreparing: controls.workspacePreparing.value, launchStarting: true }))
      .toContain("Preparing workspace before Preview can start");
    expect(await controls.run({ id: "app", available: true })).toBe(false);
    expect(requests).toHaveLength(0);
    session.value.workspaceSetup = { status: outcome === "failed" ? "failed" : "succeeded", diagnostic: outcome === "failed" ? "Dependency installation failed." : "" };
    await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(controls.loading.value).toBe(false));
    expect(controls.launchWaiting.value).toBe(false);
    if (outcome === "succeeded") {
      // A setup that succeeded leaves no load error behind.
      expect(controls.loadError.value).toBe("");
    } else {
      expect(controls.loadError.value).toContain(outcome === "failed" ? "Dependency installation failed." : "Unknown Stack component.");
    }
    expect(requests.every(request => request.options.method === "GET")).toBe(true);
    // The browser names the editor origin the Preview bridge talks to.
    expect(requests.every(request => request.url ===
      `${api}/preparing/outputs?editorOrigin=${encodeURIComponent(window.location.origin)}`)).toBe(true);
  } finally {
    app.unmount(); queryClient.clear(); configureHttpWebClient(); vi.unstubAllGlobals();
  }
});

it("Preview Retry setup reruns only a failed Workspace setup", async () => {
  const Vue = await import("vue");
  const { QueryClient, VueQueryPlugin } = await import("@tanstack/vue-query");
  const { configureHttpWebClient } = await import("@jskit-ai/http-web/client/lib/httpClient");
  const { useVibe64OutputControls } = await import("../../src/composables/useVibe64OutputControls.js");
  const retries = [];
  vi.stubGlobal("window", { location: new URL("http://localhost/app/project/retry"),
    localStorage: fakeStorage(), addEventListener() {}, removeEventListener() {} });
  configureHttpWebClient({ request(url, options) {
    if (url.endsWith("/workspace-setup/retry")) {
      retries.push({ url, method: options.method });
      return Promise.resolve({ ok: true });
    }
    return Promise.resolve({ outputTargets: [], preview: { state: "idle" } });
  } });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const session = Vue.ref({ sessionId: "retry-setup", workspaceSetup: { status: "failed" } });
  let controls;
  const renderer = Vue.createRenderer({ createElement: () => ({}), createComment: () => ({}), createText: () => ({}),
    insert() {}, remove() {}, setElementText() {}, setText() {}, patchProp() {}, parentNode() {}, nextSibling() {} });
  const app = renderer.createApp({ setup() {
    controls = useVibe64OutputControls({ session });
    return () => Vue.h("div");
  } });
  provideConversationFixture(app, { on() {}, off() {} }, "local");
  app.provide(routeLocationKey, { path: "/", params: {} });
  app.provide("jskit.shell-web.runtime.web-error.client", { dismiss() {}, report() { return { skipped: true }; } });
  app.use(VueQueryPlugin, { queryClient }); app.mount({});
  try {
    await expect(controls.startNewlyConfiguredWorkspaceSetup()).resolves.toBe(false);
    await expect(controls.retryFailedWorkspaceSetup()).resolves.toBe(true);
    expect(retries).toEqual([{ url: "/api/vibe64/sessions/retry-setup/workspace-setup/retry", method: "POST" }]);
    session.value = { ...session.value, workspaceSetup: { status: "succeeded" } };
    await expect(controls.retryFailedWorkspaceSetup()).resolves.toBe(false);
    expect(retries).toHaveLength(1);
  } finally { app.unmount(); queryClient.clear(); configureHttpWebClient(); vi.unstubAllGlobals(); }
});

it("a refresh captured for an earlier project or session does not refetch the current one", async () => {
  const Vue = await import("vue");
  const { QueryClient, VueQueryPlugin } = await import("@tanstack/vue-query");
  const { configureHttpWebClient } = await import("@jskit-ai/http-web/client/lib/httpClient");
  const { useVibe64OutputControls } = await import("../../src/composables/useVibe64OutputControls.js");
  const reads = [];
  vi.stubGlobal("window", { location: new URL("http://localhost/app/project/scoped"),
    localStorage: fakeStorage(), addEventListener() {}, removeEventListener() {} });
  configureHttpWebClient({ request(url) {
    reads.push(url);
    return Promise.resolve({ outputTargets: [], preview: { state: "idle" } });
  } });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const session = Vue.ref({ sessionId: "first", metadata: { source_kind: "session_clone",
    source_path: "/controlled/scoped/sessions/active/first/source", source_path_authority: "managed_session_source" },
    sourcePath: "/controlled/scoped/sessions/active/first/source" });
  let controls;
  const renderer = Vue.createRenderer({ createElement: () => ({}), createComment: () => ({}), createText: () => ({}),
    insert() {}, remove() {}, setElementText() {}, setText() {}, patchProp() {}, parentNode() {}, nextSibling() {} });
  const app = renderer.createApp({ setup() {
    controls = useVibe64OutputControls({ session });
    return () => Vue.h("div");
  } });
  provideConversationFixture(app, { on() {}, off() {} }, "local");
  app.provide(routeLocationKey, { path: "/", params: {} });
  app.provide("jskit.shell-web.runtime.web-error.client", { dismiss() {}, report() { return { skipped: true }; } });
  app.use(VueQueryPlugin, { queryClient }); app.mount({});
  try {
    await vi.waitFor(() => expect(controls.loading.value).toBe(false));
    const before = reads.length;
    await expect(controls.refresh({ scopeKey: launchControlScopeKey("scoped", "earlier") })).resolves.toBeNull();
    expect(reads).toHaveLength(before);
    await controls.refresh({ scopeKey: launchControlScopeKey("scoped", "first") });
    expect(reads).toHaveLength(before + 1);
    await controls.refresh();
    expect(reads).toHaveLength(before + 2);
  } finally { app.unmount(); queryClient.clear(); configureHttpWebClient(); vi.unstubAllGlobals(); }
});

it("a Preview tab opened from a hosted editor while the app starts moves to the proxied address once the status names it", async () => {
  const Vue = await import("vue");
  const { QueryClient, VueQueryPlugin } = await import("@tanstack/vue-query");
  const { useVibe64OutputPreview } = await import("../../src/composables/useVibe64OutputPreview.js");
  const editor = fakeBrowserWindow({ href: "https://person.users.example.test/app/project/customer-app" });
  vi.stubGlobal("window", { ...editor, localStorage: fakeStorage(), addEventListener() {}, removeEventListener() {} });
  const targetHref = "http://127.0.0.1:4100/home";
  const previewHref = Vue.ref("");
  const outputs = {
    previewHref,
    previewMessage: Vue.ref("Preparing preview."),
    previewRecovery: Vue.ref(null),
    previewState: Vue.ref("starting"),
    previewTarget: Vue.ref(null),
    previewTargetHref: Vue.ref(targetHref),
    selectedSession: Vue.ref({ sessionId: "session-1" }),
    sessionId: Vue.ref("session-1"),
    sessionsApiPath: Vue.ref("/api/vibe64/sessions"),
    status: Vue.ref({})
  };
  const outputTerminal = {
    activeOutputTarget: Vue.ref(null),
    activeTerminal: Vue.ref(null),
    // An app that prints its address offers it before the Preview is ready.
    terminal: { terminalMetadata: Vue.ref({ actions: [{ href: targetHref, kind: "url", label: "127.0.0.1:4100" }] }) },
    terminalIsRunning: Vue.ref(true),
    terminalLaunchReady: Vue.ref(false)
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let preview;
  const renderer = Vue.createRenderer({ createElement: () => ({}), createComment: () => ({}), createText: () => ({}),
    insert() {}, remove() {}, setElementText() {}, setText() {}, patchProp() {}, parentNode() {}, nextSibling() {} });
  const app = renderer.createApp({ setup() {
    preview = useVibe64OutputPreview({ outputs, outputTerminal, projectSlug: Vue.ref("customer-app") });
    return () => Vue.h("div");
  } });
  provideConversationFixture(app, { on() {}, off() {} }, "local");
  app.provide(routeLocationKey, { path: "/", params: {} });
  app.provide("jskit.shell-web.runtime.web-error.client", { dismiss() {}, report() { return { skipped: true }; } });
  app.use(VueQueryPlugin, { queryClient }); app.mount({});
  try {
    const tab = preview.openAction(preview.launchActions.value[0]);
    expect(editor.open).toHaveBeenCalledWith("about:blank", launchBrowserTargetName({}, "customer-app"));
    expect(tab.document.write).toHaveBeenCalledWith(expect.stringContaining("Starting app…"));

    previewHref.value = "https://v64preview-abc123def456.person.users.example.test/home?vibe64_preview_token=token";
    outputs.previewState.value = "ready";
    await Vue.nextTick();

    expect(tab.location.href).toBe(previewHref.value);
    expect(editor.open).toHaveBeenCalledTimes(1);
  } finally { app.unmount(); queryClient.clear(); vi.unstubAllGlobals(); }
});

it.each(["failed", "stopped"])("a Preview tab opened while the app starts says so when the Preview ends %s", async (state) => {
  const Vue = await import("vue");
  const { QueryClient, VueQueryPlugin } = await import("@tanstack/vue-query");
  const { useVibe64OutputPreview } = await import("../../src/composables/useVibe64OutputPreview.js");
  const editor = fakeBrowserWindow({ href: "https://person.users.example.test/app/project/customer-app" });
  vi.stubGlobal("window", { ...editor, localStorage: fakeStorage(), addEventListener() {}, removeEventListener() {} });
  const targetHref = "http://127.0.0.1:4100/home";
  const outputs = {
    previewHref: Vue.ref(""),
    previewMessage: Vue.ref("Preparing preview."),
    previewRecovery: Vue.ref(null),
    previewState: Vue.ref("starting"),
    previewTarget: Vue.ref(null),
    previewTargetHref: Vue.ref(targetHref),
    selectedSession: Vue.ref({ sessionId: "session-1" }),
    sessionId: Vue.ref("session-1"),
    sessionsApiPath: Vue.ref("/api/vibe64/sessions"),
    status: Vue.ref({})
  };
  const outputTerminal = {
    activeOutputTarget: Vue.ref(null),
    activeTerminal: Vue.ref(null),
    terminal: { terminalMetadata: Vue.ref({ actions: [{ href: targetHref, kind: "url", label: "127.0.0.1:4100" }] }) },
    terminalIsRunning: Vue.ref(true),
    terminalLaunchReady: Vue.ref(false)
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let preview;
  const renderer = Vue.createRenderer({ createElement: () => ({}), createComment: () => ({}), createText: () => ({}),
    insert() {}, remove() {}, setElementText() {}, setText() {}, patchProp() {}, parentNode() {}, nextSibling() {} });
  const app = renderer.createApp({ setup() {
    preview = useVibe64OutputPreview({ outputs, outputTerminal, projectSlug: Vue.ref("customer-app") });
    return () => Vue.h("div");
  } });
  provideConversationFixture(app, { on() {}, off() {} }, "local");
  app.provide(routeLocationKey, { path: "/", params: {} });
  app.provide("jskit.shell-web.runtime.web-error.client", { dismiss() {}, report() { return { skipped: true }; } });
  app.use(VueQueryPlugin, { queryClient }); app.mount({});
  try {
    const tab = preview.openAction(preview.launchActions.value[0]);
    expect(tab.document.write).toHaveBeenCalledTimes(1);

    outputs.previewMessage.value = "The app stopped: port 4100 is in use.";
    outputs.previewState.value = state;
    await Vue.nextTick();

    // The waiting tab no longer says "Starting app…": it says why, and where to go back to.
    expect(tab.document.write).toHaveBeenCalledTimes(2);
    const written = tab.document.write.mock.calls[1][0];
    expect(written).toContain("The app could not start");
    expect(written).toContain("The app stopped: port 4100 is in use.");
    expect(written).toContain("Return to the Vibe64 tab");
    expect(written).not.toContain("Starting app");
    expect(tab.document.close).toHaveBeenCalledTimes(2);

    // It is forgotten: a later ready Preview does not move it.
    outputs.previewHref.value = "https://v64preview-abc123def456.person.users.example.test/home?vibe64_preview_token=token";
    outputs.previewState.value = "ready";
    await Vue.nextTick();
    expect(tab.location.href).toBe("");
  } finally { app.unmount(); queryClient.clear(); vi.unstubAllGlobals(); }
});

it("escapes the Preview's words in the waiting tab and writes nothing when no tab waits", () => {
  const editorWindow = fakeBrowserWindow({ href: "https://person.users.example.test/projects/customer-app" });
  const opener = createLaunchBrowserOpener(editorWindow);
  expect(opener.fail("Nothing waits.")).toBeNull();
  const tab = opener.open({ href: "http://127.0.0.1:4100/home", kind: "url" }, {}, "customer-app");
  expect(opener.fail("<b>Boom</b> & more")).toBe(tab);
  const written = tab.document.write.mock.calls.at(-1)[0];
  expect(written).toContain("&lt;b&gt;Boom&lt;/b&gt; &amp; more");
  expect(written).not.toContain("<b>");
  expect(opener.fail("Again.")).toBeNull();
});

it.each([
  ["refused before any answer", "refused"],
  ["answered that the run is not found", "not-found"]
])("a terminal whose run is gone stops reconnecting once its socket is %s, and says the run ended", async (_label, answer) => {
  const Vue = await import("vue");
  const { QueryClient, VueQueryPlugin } = await import("@tanstack/vue-query");
  const { configureHttpWebClient } = await import("@jskit-ai/http-web/client/lib/httpClient");
  const { useVibe64OutputControls } = await import("../../src/composables/useVibe64OutputControls.js");
  const sockets = [];
  class GoneRunSocket {
    static OPEN = 1; static CLOSED = 3; static CLOSING = 2;
    readyState = 0; handlers = new Map();
    constructor(url) {
      this.url = url; sockets.push(this);
      queueMicrotask(() => {
        if (answer === "not-found") {
          this.readyState = 1; this.handlers.get("open")?.();
          this.handlers.get("message")?.({ data: JSON.stringify({ code: "terminal_session_not_found",
            error: "Terminal session not found.", type: "error" }) });
        } else {
          this.handlers.get("error")?.();
        }
        this.readyState = 3; this.handlers.get("close")?.();
      });
    }
    addEventListener(name, callback) { this.handlers.set(name, callback); }
    send() {}
    close() { this.readyState = 3; }
  }
  vi.useFakeTimers();
  vi.stubGlobal("window", { location: new URL("http://127.0.0.1:5173/app/project/gone"),
    localStorage: fakeStorage(), sessionStorage: fakeStorage(), addEventListener() {}, removeEventListener() {},
    setTimeout: (...args) => setTimeout(...args), clearTimeout: timer => clearTimeout(timer) });
  vi.stubGlobal("WebSocket", GoneRunSocket);
  // The first read still names the run; it is gone from the server after that. A refused socket says nothing of it,
  // and no realtime notice comes: only the run's state can tell.
  let statusReads = 0;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  configureHttpWebClient({ request() {
    statusReads += 1;
    const gone = answer === "refused" && statusReads > 1;
    return Promise.resolve({ ok: true, outputTargets: [], preview: { state: "idle" },
      ...(gone ? {} : { activeTerminal: { id: "gone-run", status: "running" } }) });
  } });
  const renderer = Vue.createRenderer({ createElement: () => ({}), createComment: () => ({}), createText: () => ({}),
    insert() {}, remove() {}, setElementText() {}, setText() {}, patchProp() {}, parentNode() {}, nextSibling() {} });
  let controls;
  const app = renderer.createApp({ setup() {
    controls = useVibe64OutputControls({ session: Vue.ref({ sessionId: "gone-session", metadata: { source_kind: "session_clone",
      source_path: "/controlled/gone/sessions/active/gone-session/source", source_path_authority: "managed_session_source" },
    sourcePath: "/controlled/gone/sessions/active/gone-session/source" }) });
    return () => Vue.h("div");
  } });
  provideConversationFixture(app, { on() {}, off() {} }, "local");
  app.provide(routeLocationKey, { path: "/", params: {} });
  app.provide("jskit.shell-web.runtime.web-error.client", { dismiss() {}, report() { return { skipped: true }; } });
  app.use(VueQueryPlugin, { queryClient }); app.mount({});
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    expect({
      sockets: sockets.length,
      status: controls.terminal.terminalStatus.value,
      subtitle: controls.terminalSubtitle.value
    }).toEqual({ sockets: 1, status: "exited", subtitle: "The run ended. Its output is what was kept." });
  } finally { app.unmount(); queryClient.clear(); configureHttpWebClient(); vi.unstubAllGlobals(); vi.useRealTimers(); }
});

it("a Preview that falls asleep starts by itself once more when its project reopens: sleep is no Stop", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { localStorage: fakeStorage(), sessionStorage: fakeStorage(),
    setTimeout: (...args) => setTimeout(...args), clearTimeout: timer => clearTimeout(timer) });
  const target = { id: "app", available: true, default: true, mode: "interactive", presentation: { kind: "web" } };
  const canLoadOutputs = Vue.ref(true);
  const previewState = Vue.ref("idle");
  const launch = { autoStartKey: Vue.ref(""), operationBusy: Vue.ref(false), resourceAdmissionId: Vue.ref(""),
    run: vi.fn(async () => true) };
  const outputs = { canLoadOutputs, launchScopeKey: Vue.ref("shop:session-1"), launchStatusLoadError: Vue.ref(""),
    outputTargets: Vue.ref([target]), outputTargetsResource: { isLoading: Vue.ref(false) }, previewState,
    previewStoppedIntent: Vue.ref(false), refresh: async () => null, sessionId: Vue.ref("session-1"),
    sessionRevision: Vue.ref(1), terminalDisplayed: Vue.ref(true) };
  const renderer = Vue.createRenderer({ createElement: () => ({}), createComment: () => ({}), createText: () => ({}),
    insert() {}, remove() {}, setElementText() {}, setText() {}, patchProp() {}, parentNode() {}, nextSibling() {} });
  const app = renderer.createApp({ setup() {
    useVibe64OutputAutoStart({ autoStartManagedPreview: true, autoStartTargetId: "", busy: false, launch, outputs,
      outputTerminal: { terminalVisible: Vue.ref(false) }, previewDisplayed: true, projectSlug: Vue.ref("shop") });
    return () => Vue.h("div");
  } });
  app.mount({});
  try {
    await vi.advanceTimersByTimeAsync(AUTO_START_STABILITY_DELAY_MS);
    expect(launch.run).toHaveBeenCalledTimes(1);
    expect(launch.autoStartKey.value).toBe("shop:session-1:app");
    previewState.value = "ready";
    await Vue.nextTick();
    expect(launch.autoStartKey.value, "a Preview that runs keeps the start that ran it").toBe("shop:session-1:app");

    // Idle cleanup closes the project and the Preview falls asleep; the tab forgets its earlier start.
    canLoadOutputs.value = false;
    previewState.value = "asleep";
    await Vue.nextTick();
    expect(launch.autoStartKey.value).toBe("");
    canLoadOutputs.value = true;
    await Vue.nextTick();
    await vi.advanceTimersByTimeAsync(AUTO_START_STABILITY_DELAY_MS);
    expect(launch.run).toHaveBeenCalledTimes(2);
  } finally {
    app.unmount(); vi.unstubAllGlobals(); vi.useRealTimers();
  }
});
