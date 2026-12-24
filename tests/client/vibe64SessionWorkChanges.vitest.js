import { readFileSync } from "node:fs";
import path from "node:path";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import { renderToString } from "@vue/server-renderer";
import * as VueRuntime from "vue";
import { createSSRApp, defineComponent, h, ref } from "vue";
import { describe, expect, it, vi } from "vitest";
import {
  changesEmptyState,
  changesUnsaved,
  summaryDetail,
  summaryTitle
} from "../../src/lib/vibe64RepositoryStatusText.js";
import {
  repositoryWorkStateDescription,
  repositoryWorkStateIcon,
  repositoryWorkStateLabel,
  saveWorkReadyTitle,
  sessionArchiveWorkNotice,
  sessionRepositoryWorkState
} from "../../src/lib/vibe64SessionRepositoryWorkState.js";

vi.mock("@local/vibe64-ai-tasks/client", () => ({ VIBE64_AI_TASKS_KEY: "vibe64-ai-tasks" }));
vi.mock("../../src/components/studio/vibe64-session/Vibe64SessionSaveTarget.vue", () => ({ default: { render: () => null } }));

import Vibe64AutopilotDialogs from "../../src/components/studio/vibe64-session/Vibe64AutopilotDialogs.vue";

// Save's review, rendered as the server renders it, with each Vuetify part as a plain element around its content.
const dialogsPath = path.resolve("src/components/studio/vibe64-session/Vibe64AutopilotDialogs.vue");
const { descriptor } = parse(readFileSync(dialogsPath, "utf8"), { filename: dialogsPath });
const dialogsScript = compileScript(descriptor, { id: "vibe64-autopilot-dialogs-test" });
// Its server build renders Vuetify's own parts; this test renders the template with the plain ones below.
const SaveDialogs = {
  ...Vibe64AutopilotDialogs,
  ssrRender: undefined,
  render: new Function("Vue", compile(descriptor.template.content, {
    bindingMetadata: dialogsScript.bindings,
    mode: "function",
    prefixIdentifiers: true
  }).code)(VueRuntime)
};

function passthrough(tag) {
  return defineComponent({
    inheritAttrs: false,
    setup: (_props, { slots }) => () => h(tag, slots.default?.())
  });
}

function renderSaveReview(workState) {
  const app = createSSRApp(SaveDialogs, { view: {
    agentActive: ref(false), applyResolvedUpdate: vi.fn(), cancelSaveWork: vi.fn(), confirmSaveWork: vi.fn(),
    contextFullFailure: ref(null), createPullRequestOpen: ref(false), githubProject: ref(false),
    props: { projectContext: null, workState }, resolvedUpdateReview: ref(null), retryContextFull: vi.fn(),
    saveWorkConfirmOpen: ref(true), saveWorkDisabled: ref(false), saveWorkReview: ref(null), saveWorkSending: ref(false),
    saveWorkTitle: ref(""), selectSessionTool: vi.fn(), sessionPullRequest: ref(null),
    sourceOperationsSuspended: ref(false), updateWorkDisabled: ref(false)
  } });
  for (const [name, tag] of Object.entries({
    VBtn: "button", VCard: "section", VCardActions: "footer", VCardText: "div", VCardTitle: "header", VDialog: "div",
    VSheet: "div", VSpacer: "span"
  })) app.component(name, passthrough(tag));
  app.provide("vibe64-ai-tasks", {});
  return renderToString(app);
}

// A connections-lock pin Save would move is a change that can be saved: a session whose only change is one keeps
// Unsaved changes and its red Save, and every count (the session tab, Save's review and its button, the Changes page,
// the archive warning) includes the pin and names it, the repository, from which commit to which. Nothing says
// "0 changes" while Save would save a pin.
const from = "0123456789ab".padEnd(40, "c");
const to = "05a1ec9".padEnd(40, "0");
const pin = { commit: to, from, fullName: "example/shop" };
const PIN = "the pin of example/shop from 0123456789ab to 05a1ec900000 in vibe64.connections.lock.json";
// The server's answer for a new session whose copy is at a main the lock pins an earlier commit of.
const pinOnly = { changedPaths: [], checkedAt: "now", connected: [{ changedPathCount: 0, name: "shop" }], pinsToRecord: [pin], unsaved: true };

describe("a pin Save would move is a change", () => {
  it("keeps the session unsaved, counted and named in its tab", () => {
    const repositoryWorkState = sessionRepositoryWorkState(pinOnly);
    expect(repositoryWorkState).toEqual({ changedCount: 1, checkedAt: "now", pinsToRecord: [pin], state: "unsaved", updateAvailable: false });
    const sessionItem = { repositoryWorkState };
    expect(repositoryWorkStateLabel(sessionItem)).toBe("1 change");
    expect(repositoryWorkStateIcon(sessionItem)).toBe("$saveAs");
    expect(repositoryWorkStateDescription(sessionItem)).toBe(`1 change: ${PIN}`);
  });

  it("counts the session's own files, its connected copies' and the pin", () => {
    const repositoryWorkState = sessionRepositoryWorkState({ ...pinOnly, changedPaths: ["a.js"], connected: [{ changedPathCount: 2, name: "shop" }] });
    expect(repositoryWorkState.changedCount).toBe(4);
    expect(repositoryWorkStateDescription({ repositoryWorkState })).toBe(`4 changes: 3 changed files and ${PIN}`);
    // Files alone are counted as before, the copies' included.
    const files = sessionRepositoryWorkState({ changedPaths: [], connected: [{ changedPathCount: 2, name: "shop" }], unsaved: true });
    expect(repositoryWorkStateLabel({ repositoryWorkState: files })).toBe("2 changes");
  });

  it("names the pin in Save's title and its review", async () => {
    expect(saveWorkReadyTitle(pinOnly)).toBe(`Review changes and choose where to commit them. Save moves ${PIN}.`);
    // The review says what Save saves, from the one count every surface reads, never its own count of files.
    expect(await renderSaveReview(pinOnly)).toContain(`<span>1 change: ${PIN}</span>`);
    const withFiles = { ...pinOnly, changedPaths: ["a.js"], connected: [{ changedPathCount: 2, name: "shop" }] };
    expect(await renderSaveReview(withFiles)).toContain(`<span>4 changes: 3 changed files and ${PIN}</span>`);
  });

  it("warns before archiving a session whose change is a pin, naming it", () => {
    const notice = sessionArchiveWorkNotice(sessionRepositoryWorkState(pinOnly));
    expect(notice).toMatchObject({ confirmLabel: "Archive without saving", kind: "unsaved" });
    expect(notice.message).toContain(`1 unsaved change that the project does not have yet: ${PIN}.`);
  });

  it("shows the pin on the Changes page as unsaved work, never as saved or no change", () => {
    const state = (payload, workState) => ({
      changes: { error: "", loading: false, payload },
      history: { loading: false, payload: null },
      repositoryStatus: null,
      sessionId: "session-1",
      updates: { canonicalChangePending: false, checking: false, error: "", payload: { ok: true } },
      workState
    });
    // The session's own repository has no changed file; the pin is still a change.
    const clean = { files: [], totalCount: 0, unsaved: false };
    expect(changesUnsaved(state(clean, pinOnly))).toBe(true);
    expect(summaryTitle(state(clean, pinOnly))).toBe("This session has unsaved work");
    expect(summaryDetail(state(clean, pinOnly))).toBe(`1 change: ${PIN}.`);
    expect(changesEmptyState(pinOnly)).toEqual({ title: "1 change to save", detail: `No file changed: Save moves ${PIN}.` });
    // With files of its own, the count takes them and the pin.
    expect(summaryDetail(state({ files: [{}, {}], totalCount: 2, unsaved: true }, pinOnly))).toBe(`3 changes: 2 changed files and ${PIN}.`);
    // With no pin nothing changes.
    const saved = { ...pinOnly, pinsToRecord: [], unsaved: false };
    expect(changesUnsaved(state(clean, saved))).toBe(false);
    expect(summaryTitle(state(clean, saved))).toBe("This session is saved");
    expect(summaryDetail(state(clean, saved))).toBe("No files differ from the project’s saved version.");
    expect(summaryDetail(state({ files: [{}], totalCount: 1, unsaved: true }, null))).toBe("1 file differs from the project’s saved version.");
    expect(changesEmptyState(saved)).toEqual({
      title: "No unsaved file changes",
      detail: "This session has no file changes waiting to be saved."
    });
  });
});
