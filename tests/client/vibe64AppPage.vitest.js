import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  dashboardReturnRoute,
  nextProjectPane,
  openProjectSwitcherProjects,
  projectHeaderTitle,
  projectPaneTabs,
  projectRuntimeClosedPayloadMatches,
  previewToolbarTargetVisible
} from "../../src/composables/useVibe64AppPage.js";
import { shouldScheduleLaunchAutoStart } from "../../src/lib/vibe64LaunchAutoStart.js";

describe("Vibe64 app page", () => {
  it("shows only open projects in the project switcher", () => {
    const projects = [
      { runtime: { open: false }, slug: "closed" },
      { runtime: { open: true }, slug: "zulu" },
      { runtime: { open: true }, slug: "alpha" },
      { slug: "unknown" }
    ];

    expect(openProjectSwitcherProjects(projects).map((project) => project.slug)).toEqual([
      "alpha",
      "zulu"
    ]);
    expect(projects.map((project) => project.slug)).toEqual([
      "closed",
      "zulu",
      "alpha",
      "unknown"
    ]);
  });

  it("shows the preview toolbar target with the same pane visibility rule as project navigation", () => {
    expect(previewToolbarTargetVisible({
      chatCollapsed: false,
      mobilePaneLayout: false,
      projectPane: "preview",
      projectPaneNavigationVisible: true
    })).toBe(true);

    expect(previewToolbarTargetVisible({
      chatCollapsed: false,
      mobilePaneLayout: true,
      projectPane: "preview",
      projectPaneNavigationVisible: true
    })).toBe(false);

    expect(previewToolbarTargetVisible({
      chatCollapsed: true,
      mobilePaneLayout: true,
      projectPane: "preview",
      projectPaneNavigationVisible: true
    })).toBe(true);

    expect(previewToolbarTargetVisible({
      chatCollapsed: true,
      mobilePaneLayout: true,
      projectPane: "dashboard",
      projectPaneNavigationVisible: true
    })).toBe(false);
  });

  it("names a practice project in the header by its lesson title, otherwise its lesson code", () => {
    const slug = `training-${"0123456789abcdef".repeat(2)}`;
    expect(projectHeaderTitle("")).toBe("No project selected");
    expect(projectHeaderTitle("alpha", { mode: { practiceSlug: "alpha", lessonTitle: "First change" } })).toBe("alpha");
    expect(projectHeaderTitle(slug, { mode: { practiceSlug: slug, lessonCode: "V64-START-02", lessonTitle: "First change" } }))
      .toBe("Practice: First change");
    expect(projectHeaderTitle(slug, { mode: { practiceSlug: slug, lessonCode: "V64-START-02", lessonTitle: "" } }))
      .toBe("Practice: V64-START-02");
    expect(projectHeaderTitle(slug, { lesson: { practiceProjectSlug: slug, code: "V64-START-03", title: "" } }))
      .toBe("Practice: V64-START-03");
    expect(projectHeaderTitle(slug, { mode: { practiceSlug: "training-other", lessonCode: "V64-START-02" } }))
      .toBe("Practice project");
  });

  it("switches Preview and Dash in the header; the lesson is its own toggle, and alone without a project", () => {
    const ids = tabs => tabs.map(tab => tab.id);
    expect(ids(projectPaneTabs({ projectSlug: "alpha" }))).toEqual(["preview", "dashboard"]);
    expect(ids(projectPaneTabs({ projectSlug: "" }))).toEqual(["preview", "dashboard"]);
    expect(ids(projectPaneTabs({ projectSlug: "training-abc", lesson: true })), "no Lesson tab").toEqual(["preview", "dashboard"]);
    expect(projectPaneTabs({ projectSlug: "", lesson: true }), "the lesson alone without a project: no switch").toEqual([]);
    expect(projectPaneTabs({ projectSlug: "alpha" }).map(tab => [tab.label, tab.name]))
      .toEqual([["Preview", "Preview"], ["Dash", "Dashboard"]]);
  });

  it("cycles the phone's next-pane pill through Preview and Dash (the lesson is not a pane)", () => {
    const practice = projectPaneTabs({ projectSlug: "training-abc", lesson: true });
    expect(nextProjectPane(practice, "preview")).toMatchObject({ pane: "dashboard", label: "Dash", name: "Dashboard", ariaLabel: "Go to dashboard" });
    expect(nextProjectPane(practice, "dashboard")).toMatchObject({ pane: "preview", ariaLabel: "Go to preview" });
    expect(nextProjectPane(projectPaneTabs({ projectSlug: "", lesson: true }), "lesson")).toBeNull();
  });

  it("returns dashboard navigation to the last dashboard route with its query", () => {
    const dashboardBasePath = "/app/project/beepollen/dashboard";
    expect(dashboardReturnRoute({
      dashboardBasePath,
      lastDashboardRoute: { path: "/app/project/beepollen/dashboard/files", query: {}, hash: "" }
    })).toEqual({ path: "/app/project/beepollen/dashboard/files", query: {}, hash: "" });

    // Database keeps its view in the query; the Lesson flag stays off, so Dash returns uncovered.
    expect(dashboardReturnRoute({
      dashboardBasePath,
      lastDashboardRoute: {
        path: "/app/project/beepollen/dashboard/database",
        query: { sessionId: "s1", databaseView: "erd", lesson: "1" },
        hash: "#map"
      }
    })).toEqual({ path: "/app/project/beepollen/dashboard/database", query: { sessionId: "s1", databaseView: "erd" }, hash: "#map" });

    expect(dashboardReturnRoute({
      dashboardBasePath,
      lastDashboardRoute: { path: "/app/project/other/dashboard/files", query: { databaseView: "erd" }, hash: "" }
    })).toEqual({ path: "/app/project/beepollen/dashboard/env" });

    expect(dashboardReturnRoute({ dashboardBasePath, lastDashboardRoute: { path: dashboardBasePath, query: {}, hash: "" } }))
      .toEqual({ path: "/app/project/beepollen/dashboard/env" });
    expect(dashboardReturnRoute({ dashboardBasePath, lastDashboardRoute: null }))
      .toEqual({ path: "/app/project/beepollen/dashboard/env" });
  });

  it("opens the project runtime without route-leave shutdown", () => {
    const source = readFileSync(new URL("../../src/composables/useVibe64AppPage.js", import.meta.url), "utf8");

    expect(source).toContain("PROJECT_RUNTIME_OPEN_API_PATH");
    expect(source).not.toContain("project-runtime/close");
    expect(source).not.toContain("onBeforeRouteLeave");
    expect(source).not.toContain("project-route-leave");
    expect(source).not.toContain("sessionStorage");
    expect(source).not.toContain("localStorage");
    expect(source).not.toContain("pagehide");
  });

  it("matches project runtime closed realtime events for the active project", () => {
    expect(projectRuntimeClosedPayloadMatches({
      action: "runtime-closed",
      projectSlug: "alpha",
      runtime: {
        open: false
      }
    }, "alpha")).toBe(true);

    expect(projectRuntimeClosedPayloadMatches({
      action: "runtime-closed",
      projectSlug: "beta",
      runtime: {
        open: false
      }
    }, "alpha")).toBe(false);

    expect(projectRuntimeClosedPayloadMatches({
      action: "runtime-closed",
      projectSlug: "alpha",
      runtime: {
        open: true
      }
    }, "alpha")).toBe(false);

    expect(projectRuntimeClosedPayloadMatches({
      projectSlug: "alpha",
      runtime: {
        open: false
      }
    }, "alpha")).toBe(false);
  });

  it("starts an asleep Preview by itself only while the page is visible, and once it is shown", () => {
    // A tab whose project reopened finds its Preview asleep: its earlier automatic start is forgotten (autoStartKey "").
    const asleep = {
      autoStartKey: "",
      key: "alpha:session-1:web",
      sessionId: "session-1",
      target: { available: true, id: "web" }
    };
    expect(shouldScheduleLaunchAutoStart({ ...asleep, pageVisible: false }), "a hidden tab wakes nothing").toBe(false);
    expect(shouldScheduleLaunchAutoStart({ ...asleep, pageVisible: true })).toBe(true);
    expect(shouldScheduleLaunchAutoStart({ ...asleep, pageVisible: true, stoppedIntent: true }), "a Stop is never undone")
      .toBe(false);
  });

  it("stays on a deleted practice project's page so its gate shows the deleted notice", () => {
    const deleting = { action: "runtime-closed", projectSlug: "alpha", runtime: { open: false }, runtimeCloseReason: "project-delete" };
    expect(projectRuntimeClosedPayloadMatches(deleting, "alpha", { practice: true })).toBe(false);
    // An ordinary project's delete and a practice project's ordinary close still leave the page.
    expect(projectRuntimeClosedPayloadMatches(deleting, "alpha")).toBe(true);
    expect(projectRuntimeClosedPayloadMatches({ ...deleting, runtimeCloseReason: "project-close" }, "alpha", { practice: true })).toBe(true);
  });
});
