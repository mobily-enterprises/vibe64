// Which projects get the GitHub panels and which get branches: a Vibe64-managed Git project has branches but no
// GitHub issues or pull requests, and a local folder has neither.
import { describe, expect, it } from "vitest";
import { githubProjectAvailable, projectRepositoryHasBranches } from "../../src/lib/vibe64GithubProject.js";

describe("githubProjectAvailable", () => {
  it.each([
    ["a GitHub project by its repository", { githubRepository: { fullName: "acme/app" }, repositoryMode: "github" }, true],
    ["a GitHub project by its repository record", { repository: { github: { fullName: "acme/app" } } }, true],
    ["a managed Git project that names a GitHub repository", { githubRepository: { fullName: "acme/app" }, repositoryMode: "managed_git" }, false],
    ["a local folder", { repositoryMode: "local" }, false],
    ["a project with no repository name", { githubRepository: {}, repositoryMode: "github" }, false],
    ["no project", null, false]
  ])("%s", (_name, project, expected) => {
    expect(githubProjectAvailable(project)).toBe(expected);
  });
});

describe("projectRepositoryHasBranches", () => {
  it.each([
    ["a GitHub project", { repositoryMode: "github" }, true],
    ["a managed Git project", { repositoryMode: "managed_git" }, true],
    ["a project whose mode is only in its repository record", { repository: { mode: "managed_git" } }, true],
    ["the top-level mode over the repository record", { repositoryMode: "local", repository: { mode: "github" } }, false],
    ["a local folder", { repositoryMode: "local" }, false],
    ["a project with no mode", {}, false],
    ["no project", undefined, false]
  ])("%s", (_name, project, expected) => {
    expect(projectRepositoryHasBranches(project)).toBe(expected);
  });
});
