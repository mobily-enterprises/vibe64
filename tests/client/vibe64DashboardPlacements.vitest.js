import { describe, expect, it, vi } from "vitest";

import getPlacements, {
  uniqueDashboardSectionPlacements
} from "../../src/placement.js";
import extensionPlacements from "../../src/placementExtensions.js";
import {
  VIBE64_ACTIVE_SESSION_NAV_OWNER,
  VIBE64_ACTIVE_SESSION_NAV_TARGET,
  VIBE64_SESSION_TOOL_DEFINITIONS,
  vibe64SessionToolDashboardSuffix
} from "../../src/lib/vibe64SessionToolDefinitions.js";

describe("Vibe64 dashboard placements", () => {
  it("ships no placements of its own through its extension module", () => {
    expect(extensionPlacements).toEqual([]);
  });

  it("adds the placements a composed app supplies through its extension module", async () => {
    const supplied = { id: "composed.app.status", kind: "component", order: 960, surfaces: ["*"], target: "shell.status",
      componentToken: "composed.app.status" };
    vi.resetModules();
    vi.doMock("../../src/placementExtensions.js", () => ({ default: [supplied] }));
    try {
      const { default: composedPlacements } = await import("../../src/placement.js");
      expect(composedPlacements().find((placement) => placement.id === "composed.app.status"))
        .toMatchObject({ componentToken: "composed.app.status", target: "shell.status" });
      expect(getPlacements().find((placement) => placement.id === "composed.app.status")).toBeUndefined();
    } finally {
      vi.doUnmock("../../src/placementExtensions.js");
      vi.resetModules();
    }
  });

  it("links dashboard tabs through the public project route namespace", () => {
    const dashboardLinks = getPlacements()
      .filter((placement) => (
        placement?.kind === "link" &&
        placement?.owner === "app-dashboard" &&
        placement?.target === "page.section-nav"
      ));

    const labels = dashboardLinks.map((placement) => placement.props.label);
    expect(labels).toHaveLength(12);
    expect(labels).toEqual(expect.arrayContaining([
      "App access",
      "Dev Env",
      "Health",
      "Integrations",
      "Issues/PR",
      "Pages",
      "Project settings",
      "Git log",
      "Branches",
      "Project files",
      "Packages",
      "Session History"
    ]));
    // The page that makes phone apps and installable packages is Packages; it was Publish.
    expect(labels).not.toContain("Publish");
    expect(labels).not.toContain("Configure");
    expect(labels).not.toContain("Incoming changes");
    expect(labels).not.toContain("Github repository");
    expect(labels).not.toContain("Run");
    expect(labels).not.toContain("Session info");
    expect(dashboardLinks.map((placement) => [placement.props.label, placement.props.icon])).toEqual(expect.arrayContaining([
      ["App access", "$passkey"],
      ["Dev Env", "$settingsApplications"],
      ["Health", "$monitorHeart"],
      ["Integrations", "$cable"],
      ["Project settings", "$settings"],
      ["Pages", "$fileCopy"],
      ["Project files", "$folderCopy"],
      ["Session History", "$history"],
      ["Issues/PR", "$github"],
      ["Branches", "$accountTree"],
      ["Packages", "$package2"]
    ]));
    for (const placement of dashboardLinks) {
      expect(placement.props.scopedSuffix).toMatch(/^\/project\/\[slug\]\/dashboard\//u);
      expect(placement.props.unscopedSuffix).toMatch(/^\/project\/\[slug\]\/dashboard\//u);
      expect(placement.props.scopedSuffix).not.toMatch(/^\/\[slug\]\//u);
      expect(placement.props.unscopedSuffix).not.toMatch(/^\/\[slug\]\//u);
    }
  });

  it("links Branches only for a project whose repository has branches", () => {
    const branches = getPlacements().find((placement) => placement.id === "vibe64.branches.link");
    expect(branches.props.scopedSuffix).toBe("/project/[slug]/dashboard/branches");
    expect(branches.when({ projectContext: { repositoryMode: "github" } })).toBe(true);
    expect(branches.when({ projectContext: { repository: { mode: "managed_git" } } })).toBe(true);
    expect(branches.when({ projectContext: { repositoryMode: "local_source" } })).toBe(false);
    expect(branches.when({})).toBe(false);
    // It sits right after Git log, before any other link.
    const orders = getPlacements().filter((placement) => placement.owner === "app-dashboard" && placement.target === "page.section-nav")
      .map((placement) => [placement.props.label, placement.order]);
    const gitLog = orders.find(([label]) => label === "Git log")[1];
    expect(orders.filter(([label, order]) => label !== "Git log" && order >= gitLog && order <= branches.order)).toEqual([["Branches", 291]]);
  });

  it("keeps one dashboard section link per destination", () => {
    const placements = uniqueDashboardSectionPlacements([
      {
        id: "dashboard.env.primary",
        kind: "link",
        order: 300,
        owner: "app-dashboard",
        props: {
          label: "Env",
          scopedSuffix: "/project/[slug]/dashboard/env"
        },
        target: "page.section-nav"
      },
      {
        id: "dashboard.env.generated",
        kind: "link",
        order: 350,
        owner: "app-dashboard",
        props: {
          label: "Env",
          scopedSuffix: "/dashboard/env"
        },
        target: "page.section-nav"
      },
      {
        id: "dashboard.publish",
        kind: "link",
        order: 400,
        owner: "app-dashboard",
        props: {
          label: "Packages",
          scopedSuffix: "/project/[slug]/dashboard/packages"
        },
        target: "page.section-nav"
      }
    ]);

    expect(placements.map((placement) => placement.id)).toEqual([
      "dashboard.env.primary",
      "dashboard.publish"
    ]);
  });

  it("places session-owned tools in their own dashboard rail target", () => {
    const sessionPlacements = getPlacements()
      .filter((placement) => (
        placement?.owner === VIBE64_ACTIVE_SESSION_NAV_OWNER &&
        placement?.target === VIBE64_ACTIVE_SESSION_NAV_TARGET
      ));

    expect(sessionPlacements.map((placement) => placement.id)).toEqual([
      "vibe64.active-session.heading",
      ...VIBE64_SESSION_TOOL_DEFINITIONS.filter(tool => tool.navigationScope !== "project")
        .map((tool) => `vibe64.active-session.${tool.id}`)
    ]);
    expect(sessionPlacements.every((placement) => placement.kind === "link")).toBe(true);
    expect(sessionPlacements.every((placement) => typeof placement.when === "function")).toBe(true);
    expect(sessionPlacements[0].props.role).toBe("heading");
    expect(sessionPlacements.slice(1).map((placement) => placement.props.toolId)).toEqual(
      VIBE64_SESSION_TOOL_DEFINITIONS.filter(tool => tool.navigationScope !== "project").map((tool) => tool.id)
    );
    expect(sessionPlacements.slice(1).map((placement) => placement.props.label)).toContain("Session info");
    expect(sessionPlacements.slice(1).map((placement) => placement.props.label)).not.toContain("Git log");
    expect(sessionPlacements.slice(1).map((placement) => [
      placement.props.toolId,
      placement.props.label,
      placement.props.scopedSuffix,
      placement.props.unscopedSuffix
    ])).toEqual(VIBE64_SESSION_TOOL_DEFINITIONS.filter(tool => tool.navigationScope !== "project").map((tool) => [
      tool.id,
      tool.label,
      `/project/[slug]${vibe64SessionToolDashboardSuffix(tool.id)}`,
      `/project/[slug]${vibe64SessionToolDashboardSuffix(tool.id)}`
    ]));
  });

  it("gives the real Dashboard sections the guide ids a lesson teacher can point at", () => {
    const guides = Object.fromEntries(getPlacements()
      .filter((placement) => placement?.props?.toolId)
      .map((placement) => [placement.props.toolId, placement.props.guideId]));
    expect(guides).toEqual({ info: "session-info", changes: "changes", repository: "git-log", editor: "files",
      database: "database", system: "architecture", "ai-terminal": undefined });
  });
});

describe("Project files placement", () => {
  it("opens the project's Dropzone and Backups after Git log and before Development Env", () => {
    const links = getPlacements().filter((placement) => placement?.owner === "app-dashboard" && placement?.target === "page.section-nav");
    const files = links.find((placement) => placement.props.label === "Project files");
    expect(files.props.scopedSuffix).toBe("/project/[slug]/dashboard/project-files");
    const order = (label) => links.find((placement) => placement.props.label === label).order;
    expect(order("Git log")).toBeLessThan(files.order);
    expect(files.order).toBeLessThan(order("Dev Env"));
  });
});
