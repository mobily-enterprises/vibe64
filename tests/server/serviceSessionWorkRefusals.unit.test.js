import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { sessionRepositoryDestination } from "../../packages/vibe64-core/src/server/projectRepository.js";
import {
  canonicalRepositoryInitializeScript,
  canonicalRepositoryInstallRefScript
} from "../../packages/vibe64-execution/src/server/repositoryStorage.js";
import { __testables, createServiceSessionWork } from "../../packages/vibe64-terminals/src/server/serviceSessionWork.js";
import { createSessionSource } from "../../packages/vibe64-terminals/src/server/sessionSource.js";
import { commandRunner, git } from "./connectedCopiesTestHelpers.js";

function sessionWork() {
  return createServiceSessionWork({
    agentConversations: {},
    codexGitCommand: {},
    env: {},
    logger: { debug() {}, error() {}, info() {}, warn() {} },
    project: {},
    sessionAccess: {},
    sessionAgent: {},
    state: { shutdownSignal: new AbortController(), trackShutdownWork() {} },
    workspacePreparation: {},
    workspaceSetup: {}
  });
}

// Each refused pull request field is named, with its limit, so the person knows what to shorten.
test("a pull request refusal names the field and the limit it broke", async () => {
  const work = sessionWork();
  const cases = [
    [{ title: "" }, /title/iu, /256|65,536/u],
    [{ title: "   " }, /title/iu, /256|65,536/u],
    [{ title: "t".repeat(257) }, /title.*256/iu, /65,536/u],
    [{ title: "A title", body: "b".repeat(65537) }, /description.*65,536/iu, /256/u],
    [{ title: "A title", draft: "yes" }, /draft/iu, /256|65,536/u]
  ];
  for (const [input, expected, notExpected] of cases) {
    await assert.rejects(work.createSessionPullRequest("2026-12-05_10-00-00", input), (error) => {
      assert.equal(error.code, "vibe64_session_pull_request_input_invalid");
      assert.match(error.message, expected, JSON.stringify(input).slice(0, 40));
      assert.doesNotMatch(error.message, notExpected, JSON.stringify(input).slice(0, 40));
      return true;
    });
  }
});

// The Git actor's own refusal (no enabled OS username, no signed-in person) keeps its code and reaches the person as
// a refusal, never a code-less failure.
test("a Git actor that cannot be recorded is refused with its own code and sentence", () => {
  const error = __testables.actorRefusal(
    { ok: false, code: "vibe64_os_user_required", error: "An enabled OS username is required." },
    "Your GitHub identity is unavailable."
  );
  assert.equal(error.code, "vibe64_os_user_required");
  assert.equal(error.message, "An enabled OS username is required.");
  assert.ok(error.status >= 400 && error.status < 500);
  const bare = __testables.actorRefusal({ ok: false }, "Your GitHub identity is unavailable.");
  assert.equal(bare.message, "Your GitHub identity is unavailable.");
  assert.equal(bare.code, "vibe64_session_work_actor_unavailable");
});

/**
 * One session of a project with no GitHub, its saved versions in a managed Git repository and its source made as
 * Vibe64 makes it, with unsaved work, under the terminals' session work in GitHub's per-person account mode. Its
 * pull request source is the one a project would prepare for it.
 * @param {import("node:test").TestContext} t
 */
async function pullRequestSession(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pr-actor-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const seed = path.join(root, "seed");
  await git(root, ["init", "--initial-branch=main", seed]);
  await writeFile(path.join(seed, "shared.txt"), "initial\n");
  await git(seed, ["add", "."]);
  await git(seed, ["commit", "-m", "initial"]);
  const canonicalRepositoryPath = path.join(root, "canonical-repository", "repository.git");
  const script = (text) => promisify(execFile)("bash", ["-lc", text], { cwd: root });
  await script(canonicalRepositoryInitializeScript({ defaultBranch: "main", repositoryPath: canonicalRepositoryPath }));
  await script(canonicalRepositoryInstallRefScript({ repositoryPath: canonicalRepositoryPath,
    sourceRef: "refs/heads/main", sourceRepository: seed, targetRef: "refs/heads/main" }));
  const projectRecord = { canonicalRepositoryPath, ownerUserKey: "owner", path: path.join(root, "project-cache"),
    repository: { defaultBranch: "main", mode: "managed_git" }, repositoryMode: "managed_git", slug: "project" };
  await mkdir(path.join(root, "authority"), { recursive: true });
  const metadata = {};
  const created = await createSessionSource({
    env: process.env, project: projectRecord, runCommand: commandRunner,
    runtime: { projectContextRoot: root, projectSessionSourceRoot: path.join(root, "sessions") },
    session: { sessionId: "pr" },
    store: { mutateSession: (_id, write) => write(), writeMetadataValue: async (_id, name, value) => { metadata[name] = value; } }
  });
  await writeFile(path.join(created.sourcePath, "shared.txt"), "proposed\n");
  const session = { agentRuns: [], metadata, sessionId: "pr", sourcePath: created.sourcePath, status: "active" };
  const runtime = {
    getSessionWithoutSource: async () => session,
    store: {
      mutateSession: (_id, write) => write(),
      writeMetadataValue: async (_id, name, value) => { metadata[name] = value; }
    }
  };
  const work = createServiceSessionWork({
    agentConversations: {},
    codexGitCommand: { sessionWorkSaveContext: async () => ({ commandOptions: {}, runCommand: commandRunner }) },
    env: { VIBE64_GITHUB_ACCOUNT_MODE: "user" },
    logger: { debug() {}, error() {}, info() {}, warn() {} },
    project: {
      preparePullRequestSource: async () => ({ number: null, title: "Propose", body: "", url: "",
        baseRepository: "example/project", baseBranch: "main", headRepository: "example/project", headBranch: "vibe64/pr" }),
      readCurrentProject: async () => projectRecord,
      runProjectSourceExclusive: (operation) => operation()
    },
    sessionAccess: {
      runMainAgentWrite: async (_id, _options, operation) => operation({ runtime, session }),
      runRepositoryWrite: async (_id, options, operation) => operation({ ...options, runtime })
    },
    sessionAgent: {},
    state: { shutdownSignal: new AbortController(), trackShutdownWork() {} },
    workspacePreparation: {},
    workspaceSetup: {}
  });
  return { destinationReview: sessionRepositoryDestination(projectRecord, session), metadata, work };
}

// Creating a pull request records who its Git commands run as; a person with no OS username, or work no signed-in
// person started, is refused with the recorder's own code and sentence, never a code-less failure.
test("creating a pull request for a person whose Git actor cannot be recorded is refused with the actor's code", async (t) => {
  for (const [vibe64User, code, message] of [
    [{ id: "person-1" }, "vibe64_os_user_required",
      "An enabled OS username is required for the Vibe64 user who authorized this session interaction."],
    [undefined, "vibe64_session_person_required",
      "No signed-in person started this, so the session has no GitHub owner to record yet."]
  ]) {
    const { destinationReview, metadata, work } = await pullRequestSession(t);
    await assert.rejects(work.createSessionPullRequest("pr", { title: "Propose", destinationReview, vibe64User }), (error) => {
      assert.deepEqual([error.code, error.message], [code, message]);
      assert.ok(error.status >= 400 && error.status < 500, `status ${error.status}`);
      return true;
    });
    assert.equal(metadata.source_remote_url, "https://github.com/example/project.git", "refused at the actor, after the binding");
  }
});
