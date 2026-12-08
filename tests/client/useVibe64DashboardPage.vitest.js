import { describe, expect, it } from "vitest";

import {
  activeSessionMobileSectionLinks,
  dashboardSectionLabel
} from "../../src/composables/useVibe64DashboardPage.js";

describe("useVibe64DashboardPage", () => {
  it("names a Dashboard section as its link does, and nothing where no link leads", () => {
    expect(dashboardSectionLabel("packages")).toBe("Packages");
    expect(dashboardSectionLabel("env")).toBe("Development Env");
    // Public adds no page for Staging: a composed host's own link names /dashboard/staging.
    expect(dashboardSectionLabel("staging")).toBe("");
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
