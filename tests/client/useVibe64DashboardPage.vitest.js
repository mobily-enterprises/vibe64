import { afterEach, describe, expect, it, vi } from "vitest";

// The Dashboard's links come from the app's placements; a test may set its own list in their place.
const placements = vi.hoisted(() => ({ list: null }));
vi.mock("/src/placement.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, default: () => placements.list || actual.default() };
});
vi.mock("vue-router", async (importOriginal) => ({ ...await importOriginal(), useRoute: () => ({ params: { slug: "shop" } }) }));

import {
  activeSessionMobileSectionLinks,
  dashboardPlacementVisible,
  dashboardSectionLabel,
  useVibe64DashboardPage
} from "../../src/composables/useVibe64DashboardPage.js";

afterEach(() => { placements.list = null; });

const sectionLink = (id, order, props) => ({ id, order, kind: "link", owner: "app-dashboard", target: "page.section-nav",
  props: { label: id, ...props } });

describe("useVibe64DashboardPage", () => {
  it("names a Dashboard section as its link does, and nothing where no link leads", () => {
    expect(dashboardSectionLabel("packages")).toBe("Packages");
    expect(dashboardSectionLabel("env")).toBe("Dev Env");
    // Public adds no page for Staging: a composed host's own link names /dashboard/staging.
    expect(dashboardSectionLabel("staging")).toBe("");
  });

  it("shows a section link only when its visibleWhen answers exactly true for the dashboard context", () => {
    const contexts = [];
    const placement = answer => ({ props: { visibleWhen: context => { contexts.push(context); return answer; } } });
    expect(dashboardPlacementVisible({ props: {} }, null)).toBe(true);
    expect(dashboardPlacementVisible(placement(true), { sessionId: "s1" })).toBe(true);
    expect(dashboardPlacementVisible(placement("yes"), { sessionId: "s1" })).toBe(false);
    expect(dashboardPlacementVisible(placement(1), { sessionId: "s1" })).toBe(false);
    expect(dashboardPlacementVisible(placement(false), { sessionId: "s1" })).toBe(false);
    // A missing context reaches the predicate as an empty one.
    expect(dashboardPlacementVisible(placement(true), null)).toBe(true);
    expect(contexts.at(-1)).toEqual({});
  });

  it("lists the Dashboard's visible section links in their order, each under the project's own path", () => {
    placements.list = [
      sectionLink("files", 30, { scopedSuffix: "/project/[slug]/dashboard/files", icon: "file-icon" }),
      sectionLink("hidden", 10, { scopedSuffix: "/project/[slug]/dashboard/hidden", visibleWhen: () => "yes" }),
      sectionLink("env", 20, { unscopedSuffix: "[slug]/dashboard/env", disabled: true }),
      { ...sectionLink("elsewhere", 5, { scopedSuffix: "/dashboard/elsewhere" }), target: "page.toolbar" },
      sectionLink("overview", 0, { visibleWhen: context => context.sessionId === "s1" })
    ];
    const { dashboardSectionLinks } = useVibe64DashboardPage({ dashboardContext: () => ({ sessionId: "s1" }) });
    expect(dashboardSectionLinks.value).toEqual([
      { id: "overview", label: "overview", icon: "", disabled: false, to: "/app/project/shop" },
      { id: "env", label: "env", icon: "", disabled: true, to: "/app/project/shop/dashboard/env" },
      { id: "files", label: "files", icon: "file-icon", disabled: false, to: "/app/project/shop/dashboard/files" }
    ]);
  });

  it("includes selected-session tools in mobile dashboard navigation", () => {
    expect(activeSessionMobileSectionLinks({
      tools: [
        {
          disabled: false,
          icon: "history-icon",
          id: "repository",
          label: "Repository",
          to: "/app/project/test/dashboard/repository"
        },
        {
          disabled: true,
          icon: "file-icon",
          id: "files",
          label: "Files",
          to: "/app/project/test/dashboard/files"
        }
      ],
      visible: true
    })).toEqual([
      {
        disabled: false,
        icon: "history-icon",
        id: "active-session:repository",
        label: "Repository",
        to: "/app/project/test/dashboard/repository"
      },
      {
        disabled: true,
        icon: "file-icon",
        id: "active-session:files",
        label: "Files",
        to: "/app/project/test/dashboard/files"
      }
    ]);
  });

  it("does not expose session tools without a selected session", () => {
    expect(activeSessionMobileSectionLinks({
      tools: [{ id: "repository", label: "Repository", to: "/repository" }],
      visible: false
    })).toEqual([]);
    expect(activeSessionMobileSectionLinks()).toEqual([]);
  });
});
