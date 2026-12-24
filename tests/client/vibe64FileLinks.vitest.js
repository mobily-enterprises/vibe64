import { createRenderer, shallowRef } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const httpRequest = vi.hoisted(() => vi.fn());
const feedbackError = vi.hoisted(() => vi.fn());
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({ getHttpWebClient: () => ({ request: httpRequest }) }));
vi.mock("@jskit-ai/http-web/client/composables/useUiFeedback", () => ({ useUiFeedback: () => ({ error: feedbackError }) }));

import { useVibe64FileLinks } from "../../src/composables/useVibe64FileLinks.js";
import {
  fileAreaAiPath,
  fileAreaLocation,
  fileAreaOpenRequest,
  PROJECT_FILE_AREAS,
  withoutFileAreaOpen
} from "../../src/lib/vibe64FileLinks.js";
import { fileLinkTarget } from "../../src/lib/vibe64SourceEditorLinks.js";

describe("the file a chat link names", () => {
  it("reads absolute, relative and agent-named paths, with a line", () => {
    expect(fileLinkTarget("/srv/state/sessions/active/s1/drop-zone/q3.csv")).toEqual({ column: 0, line: 0, path: "/srv/state/sessions/active/s1/drop-zone/q3.csv" });
    expect(fileLinkTarget("$VIBE64_DROP_ZONE/reports/q3.csv")).toEqual({ column: 0, line: 0, path: "$VIBE64_DROP_ZONE/reports/q3.csv" });
    expect(fileLinkTarget("${VIBE64_PROJECT_BACKUPS}/db.sql")).toEqual({ column: 0, line: 0, path: "${VIBE64_PROJECT_BACKUPS}/db.sql" });
    expect(fileLinkTarget("src/app.js:12:4")).toEqual({ column: 4, line: 12, path: "src/app.js" });
    expect(fileLinkTarget("./docs/My%20Notes.md")).toEqual({ column: 0, line: 0, path: "docs/My Notes.md" });
    expect(fileLinkTarget("file:///srv/state/drop-zone/brief.pdf")).toEqual({ column: 0, line: 0, path: "/srv/state/drop-zone/brief.pdf" });
    expect(fileLinkTarget("/srv/x/drop-zone/reports/")).toEqual({ column: 0, line: 0, path: "/srv/x/drop-zone/reports" });
    // A session source path, of any session, is relative to the source.
    expect(fileLinkTarget("/srv/sources/sessions/active/old/source/src/app.js:3")).toEqual({ column: 0, line: 3, path: "src/app.js" });
  });

  it("names no file for web addresses, other schemes, anchors and empty links", () => {
    for (const href of ["https://example.com/a.txt", "mailto:a@example.com", "#vibe64-plan-history", "//cdn.example/x.js", "", "  ", "javascript:alert(1)", "../../etc/passwd",
      "docs/../../etc/passwd"]) {
      expect(fileLinkTarget(href), href).toBeNull();
    }
  });
});

describe("a Files address", () => {
  it("opens session areas in Files and project areas in Project files, keeping the session", () => {
    expect(fileAreaLocation({ projectSlug: "p", sessionId: "s1", area: "drop-zone", path: "reports/q3.csv", type: "file" })).toEqual({
      path: "/app/project/p/dashboard/files", query: { session: "s1", area: "drop-zone", path: "reports/q3.csv", type: "file" }
    });
    expect(fileAreaLocation({ projectSlug: "p", sessionId: "s1", area: "backups", path: "db.sql", line: 3, column: 2 })).toEqual({
      path: "/app/project/p/dashboard/project-files", query: { session: "s1", area: "backups", path: "db.sql", line: "3", column: "2" }
    });
  });

  it("is read only for the areas its page shows, and dropped once opened", () => {
    expect(fileAreaOpenRequest({ area: "drop-zone", path: "./a//b.txt", type: "file", line: "4" })).toEqual({ area: "drop-zone", path: "a/b.txt", type: "file", line: 4, column: 0 });
    expect(fileAreaOpenRequest({ area: "backups", path: "db.sql" })).toBeNull();
    expect(fileAreaOpenRequest({ area: "backups", path: "db.sql", type: "bogus", line: "-1" }, PROJECT_FILE_AREAS)).toEqual({ area: "backups", path: "db.sql", type: "", line: 0, column: 0 });
    expect(fileAreaOpenRequest({ path: "a.txt" })).toBeNull();
    expect(withoutFileAreaOpen({ session: "s1", area: "repo", path: "a", type: "file", line: "1", column: "2", other: "x" })).toEqual({ session: "s1", other: "x" });
  });

  it("gives the coding agent's path of the open folder", () => {
    expect(fileAreaAiPath("/srv/s1/drop-zone", "reports/2026")).toBe("/srv/s1/drop-zone/reports/2026");
    expect(fileAreaAiPath("/srv/s1/drop-zone/", "")).toBe("/srv/s1/drop-zone");
    expect(fileAreaAiPath("", "reports")).toBe("");
  });
});

// The app's file link handler on a real router, with document clicks on
// anchors inside (or outside) a chat transcript.
const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });

// The shell's session view on screen (Colleague's view) and its selected assistant layer.
async function mountLinks(start = "/app/project/p/dashboard/env?session=s1", { colleagueView = null, assistantLayer = null } = {}) {
  const page = { render: () => null };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/app/project/:slug/dashboard/env", component: page },
      { path: "/app/project/:slug/dashboard/files", component: page },
      { path: "/app/project/:slug/dashboard/project-files", component: page },
      { path: "/:pathMatch(.*)*", name: "not-found", component: page }
    ]
  });
  await router.push(start);
  const app = renderer.createApp({
    setup() { useVibe64FileLinks({ colleagueView: shallowRef(colleagueView), assistantLayer: shallowRef(assistantLayer) }); },
    render: () => null
  });
  app.use(router).mount({});
  async function click(href, { transcript = true, linksSession = "", ...init } = {}) {
    const holder = linksSession ? { getAttribute: () => linksSession } : null;
    const anchor = {
      getAttribute: (key) => key === "href" ? href : null,
      hasAttribute: () => false,
      closest: (selector) => ({
        ".assistant-transcript": transcript ? {} : null,
        "[data-vibe64-links-session]": holder
      })[selector] ?? null
    };
    const event = new Event("click", { cancelable: true });
    Object.assign(event, { button: 0, ...init });
    Object.defineProperty(event, "target", { value: { closest: (selector) => selector === "a[href]" ? anchor : null } });
    document.dispatchEvent(event);
    await vi.waitFor(() => expect(httpRequest.mock.calls.length + feedbackError.mock.calls.length > 0 || !event.defaultPrevented).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    return event;
  }
  return { app, router, click };
}

describe("file links in a chat", () => {
  let mounted;
  beforeEach(() => {
    vi.stubGlobal("document", new EventTarget());
    httpRequest.mockReset();
    feedbackError.mockReset();
  });
  afterEach(() => {
    mounted?.app.unmount();
    mounted = null;
    vi.unstubAllGlobals();
  });

  it("open a Session Dropzone file in this session's Files, where the server found it", async () => {
    mounted = await mountLinks();
    httpRequest.mockResolvedValueOnce({ ok: true, area: "drop-zone", path: "reports/q3.csv", type: "file" });
    const event = await mounted.click("/srv/state/sessions/active/s1/drop-zone/reports/q3.csv");
    expect(event.defaultPrevented).toBe(true);
    expect(httpRequest).toHaveBeenCalledWith(expect.stringMatching(/\/sessions\/s1\/files\/locate\?path=%2Fsrv%2Fstate%2Fsessions%2Factive%2Fs1%2Fdrop-zone%2Freports%2Fq3\.csv$/u));
    expect(mounted.router.currentRoute.value.fullPath).toBe("/app/project/p/dashboard/files?session=s1&area=drop-zone&path=reports/q3.csv&type=file");
  });

  it("open a link in a chat with no session of its own (Colleague, an AI task, a temporary chat) in the session on screen", async () => {
    // The address names no session: the session view on screen does.
    mounted = await mountLinks("/app/project/p/dashboard/env", { colleagueView: { projectSlug: "p", sessionId: "s1" } });
    httpRequest.mockResolvedValueOnce({ ok: true, area: "drop-zone", path: "q3.csv", type: "file" });
    await mounted.click("$VIBE64_DROP_ZONE/q3.csv");
    expect(httpRequest).toHaveBeenCalledWith(expect.stringMatching(/\/sessions\/s1\/files\/locate\?path=/u));
    expect(mounted.router.currentRoute.value.fullPath).toBe("/app/project/p/dashboard/files?session=s1&area=drop-zone&path=q3.csv&type=file");
    mounted.app.unmount();
    // A view of another project is not on this page; the selected assistant layer's session is.
    mounted = await mountLinks("/app/project/p/dashboard/env", { colleagueView: { projectSlug: "other", sessionId: "x" }, assistantLayer: { sessionId: "s2" } });
    httpRequest.mockResolvedValueOnce({ ok: true, area: "drop-zone", path: "q3.csv", type: "file" });
    await mounted.click("$VIBE64_DROP_ZONE/q3.csv");
    expect(httpRequest).toHaveBeenLastCalledWith(expect.stringMatching(/\/sessions\/s2\/files\/locate\?path=/u));
  });

  it("open a project file in Project files, beside the session on screen", async () => {
    mounted = await mountLinks();
    httpRequest.mockResolvedValueOnce({ ok: true, area: "backups", path: "db.sql", type: "file" });
    await mounted.click("$VIBE64_PROJECT_BACKUPS/db.sql");
    expect(mounted.router.currentRoute.value.fullPath).toBe("/app/project/p/dashboard/project-files?session=s1&area=backups&path=db.sql&type=file");
  });

  it("open a link in an earlier session's chat in that session's Files", async () => {
    mounted = await mountLinks();
    httpRequest.mockResolvedValueOnce({ ok: true, area: "repo", path: "src/app.js", type: "file" });
    await mounted.click("src/app.js:7", { linksSession: "old" });
    expect(httpRequest).toHaveBeenCalledWith(expect.stringMatching(/\/sessions\/old\/files\/locate\?path=src%2Fapp\.js$/u));
    expect(mounted.router.currentRoute.value.fullPath).toBe("/app/project/p/dashboard/files?session=old&area=repo&path=src/app.js&type=file&line=7");
  });

  it("say why a link outside Files opens nothing, and stay put", async () => {
    mounted = await mountLinks();
    const outside = Object.assign(new Error("“passwd” is not in this session's or this project's Files, so Vibe64 cannot open it."), { code: "vibe64_files_link_outside" });
    httpRequest.mockRejectedValueOnce(outside);
    const event = await mounted.click("/etc/passwd");
    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(feedbackError).toHaveBeenCalledWith(outside, "This link could not be opened."));
    expect(mounted.router.currentRoute.value.fullPath).toBe("/app/project/p/dashboard/env?session=s1");
  });

  it("still open a source path in Repo when Files cannot be asked", async () => {
    mounted = await mountLinks();
    httpRequest.mockRejectedValueOnce(Object.assign(new Error("Network down"), { code: null }));
    await mounted.click("src/app.js");
    await vi.waitFor(() => expect(mounted.router.currentRoute.value.path).toBe("/app/project/p/dashboard/files"));
    expect(mounted.router.currentRoute.value.query).toEqual({ session: "s1", area: "repo", path: "src/app.js" });
  });

  it("leave app pages, web addresses, other places on the page and modified clicks alone", async () => {
    mounted = await mountLinks();
    for (const [href, options] of [
      ["/app/project/p/dashboard/files", {}],
      ["/api/vibe64/sessions/s1/files/drop-zone/download?path=a.csv", {}],
      ["https://example.com/report.csv", {}],
      ["/srv/state/drop-zone/brief.pdf", { transcript: false }],
      ["/srv/state/drop-zone/brief.pdf", { ctrlKey: true }],
      ["/srv/state/drop-zone/brief.pdf", { button: 1 }]
    ]) {
      const event = await mounted.click(href, options);
      expect(event.defaultPrevented, href).toBe(false);
    }
    expect(httpRequest).not.toHaveBeenCalled();
    expect(mounted.router.currentRoute.value.fullPath).toBe("/app/project/p/dashboard/env?session=s1");
  });
});
