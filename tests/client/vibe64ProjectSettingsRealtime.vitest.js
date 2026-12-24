// Which realtime changes make Project settings read again: a source editor change only to a file it shows, in its own
// session of its own project; a project change only when it has no reason (a save) or changes the repository workflow.
import { describe, expect, it } from "vitest";
import {
  projectSettingsFileChangeReads,
  projectSettingsProjectChangeShouldReload
} from "../../src/lib/vibe64ProjectSettingsRealtime.js";

const scope = { projectSlug: "demo", sessionId: "s1", showsConnections: false };
const fileChange = (path, overrides = {}) => ({ payload: { projectSlug: "demo", sessionId: "s1", path, ...overrides } });
const NONE = { engineering: false, settings: false };

describe("projectSettingsFileChangeReads", () => {
  it.each([
    ["the engineering file", "genesis/engineering.md", { engineering: true, settings: false }],
    ["the collaboration file", "genesis/collaboration.md", { engineering: false, settings: true }],
    ["the stack", "genesis/stack.md", { engineering: false, settings: true }],
    ["the connections file", "vibe64.connections.json", { engineering: false, settings: true }],
    ["an unrelated file", "src/app.js", NONE]
  ])("reads for %s", (_name, path, expected) => {
    expect(projectSettingsFileChangeReads(fileChange(path), scope)).toEqual(expected);
  });

  it("reads the settings after any file when the page shows connections", () => {
    expect(projectSettingsFileChangeReads(fileChange("src/app.js"), { ...scope, showsConnections: true }))
      .toEqual({ engineering: false, settings: true });
  });

  it("reads nothing for an empty path, except the settings of a page that shows connections (any change may affect them)", () => {
    expect(projectSettingsFileChangeReads(fileChange(""), scope)).toEqual(NONE);
    expect(projectSettingsFileChangeReads(fileChange(""), { ...scope, showsConnections: true }))
      .toEqual({ engineering: false, settings: true });
  });

  it("reads nothing for another project, another session, or a page with no session", () => {
    expect(projectSettingsFileChangeReads(fileChange("genesis/stack.md", { projectSlug: "other" }), scope)).toEqual(NONE);
    expect(projectSettingsFileChangeReads(fileChange("genesis/stack.md", { sessionId: "s2" }), scope)).toEqual(NONE);
    expect(projectSettingsFileChangeReads(fileChange("genesis/stack.md"), { ...scope, sessionId: "" })).toEqual(NONE);
    expect(projectSettingsFileChangeReads(fileChange("genesis/stack.md"), { ...scope, projectSlug: "" })).toEqual(NONE);
  });

  it("reads nothing for an event with no payload", () => {
    expect(projectSettingsFileChangeReads(undefined, scope)).toEqual(NONE);
  });
});

describe("projectSettingsProjectChangeShouldReload", () => {
  const change = (payload) => ({ payload: { projectSlug: "demo", ...payload } });

  it("reloads on a change with no reason, which is a save", () => {
    expect(projectSettingsProjectChangeShouldReload(change({}), "demo")).toBe(true);
  });

  it("reloads on a repository workflow change", () => {
    expect(projectSettingsProjectChangeShouldReload(change({ reason: "repository-workflow-settings" }), "demo")).toBe(true);
  });

  it("does not reload on an unrelated reason", () => {
    expect(projectSettingsProjectChangeShouldReload(change({ reason: "runtime-opened" }), "demo")).toBe(false);
    expect(projectSettingsProjectChangeShouldReload(change({ reason: "github-refreshed" }), "demo")).toBe(false);
  });

  it("does not reload for another project, or a page with no project", () => {
    expect(projectSettingsProjectChangeShouldReload(change({ projectSlug: "other" }), "demo")).toBe(false);
    expect(projectSettingsProjectChangeShouldReload(change({}), "")).toBe(false);
  });
});
