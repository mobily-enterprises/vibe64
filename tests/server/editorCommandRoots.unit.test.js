// What the editor's own commands name as their folders. On a managed host a daemon's job that names no view sees, of
// the daemon's home and the workspace's folders, only its allowed roots, writable (sessionExecutionView.js): so each
// names exactly what it works on, and a command that needs a folder of the daemon's state beyond them, or only to read
// one, names its view.
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { configureVibe64Host } from "@local/vibe64-execution/server";
import { createSourceEditorSearchIndex, sourceEditorIndexDirectory } from "../../packages/vibe64-source-editor/src/server/searchIndex.js";
import { sourceEditorFilePolicy } from "../../packages/vibe64-source-editor/src/server/filePolicy.js";
import { createService as createStudioHealthService } from "../../packages/studio-health/src/server/service.js";
import { prepareGithubMirrorReference } from "../../packages/vibe64-terminals/src/server/sessionSource.js";
import { runSessionWorkOperation } from "../../packages/vibe64-terminals/src/server/sessionWorkGit.js";

const EDITOR_PACKAGES = fileURLToPath(new URL("../../packages/", import.meta.url));
const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const COMMIT = "a".repeat(40);

async function temporaryRoot(t, name) {
  const root = await mkdtemp(path.join(os.tmpdir(), `v64-${name}-`));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

const inside = (parent, child) => child === parent || child.startsWith(`${parent}${path.sep}`);

test("Save's own child process names the session's folders and its repository's, never the editor's own code", async () => {
  const requests = [];
  const worktreePath = path.join(os.tmpdir(), "v64-roots", "sessions", "active", "session-1", "source");
  const remoteUrl = path.join(os.tmpdir(), "v64-roots", "project", "canonical-repository", "repository.git");
  const value = await runSessionWorkOperation({
    context: {
      baseCommit: COMMIT,
      branch: "main",
      lastCanonicalCommit: COMMIT,
      mode: "managed_git",
      remoteUrl,
      sessionId: "session-1",
      standaloneSourceRoot: "",
      worktreePath
    },
    label: "Inspecting session work",
    operation: "work",
    project: { slug: "shop" },
    runCommand: async (request) => {
      requests.push(request);
      return { ok: true, stdout: JSON.stringify({ ok: true, value: "done" }) };
    }
  });
  assert.equal(value, "done");
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.command, "node");
  assert.deepEqual(request.allowedRoots.filter((root) => inside(EDITOR_PACKAGES, root) || inside(root, EDITOR_PACKAGES)), []);
  assert.deepEqual([...new Set(request.allowedRoots)].sort(), [
    path.dirname(remoteUrl), path.dirname(worktreePath), remoteUrl, worktreePath
  ].sort());
});

test("a GitHub mirror's refresh and its reference check name the mirror's own folder, never the project's whole folder", async (t) => {
  const projectRuntimeRoot = path.join(await temporaryRoot(t, "mirror"), "project");
  const mirrorParent = path.join(projectRuntimeRoot, "github-mirror");
  const mirrorPath = path.join(mirrorParent, "repository.git");
  const remoteUrl = "https://github.com/example/shop.git";
  const requests = [];
  const runCommand = async (request) => {
    requests.push(request);
    if (request.command === "bash") await mkdir(mirrorPath, { recursive: true });
    const answer = request.args.includes("--is-bare-repository") ? "true" : remoteUrl;
    return { ok: true, stdout: `${answer}\n` };
  };
  const outcome = await prepareGithubMirrorReference({ commandOptions: { runCommand }, mirrorPath, remoteUrl });
  assert.equal(outcome.refresh, "refreshed");
  assert.equal(outcome.referenceRoot, mirrorPath);
  assert.ok(requests.length >= 3);
  for (const request of requests) {
    assert.ok(request.allowedRoots.every((root) => inside(mirrorParent, root)), request.allowedRoots.join(", "));
    assert.ok(inside(mirrorParent, request.cwd), request.cwd);
  }
});

test("file search writes its index in its own folder of the state, which exists before the run, beside the source it reads", async (t) => {
  const root = await temporaryRoot(t, "search-roots");
  const context = {
    policy: sourceEditorFilePolicy(),
    runtime: { stateRoot: path.join(root, "state") },
    sessionId: "session-1",
    sourceRoot: path.join(root, "source")
  };
  await mkdir(context.sourceRoot);
  const requests = [];
  const index = createSourceEditorSearchIndex({
    runCommand: async (request) => {
      requests.push({ request, indexMade: Boolean(await lstat(sourceEditorIndexDirectory(context)).catch(() => null)) });
      return { exitCode: 0, ok: true, stdout: "{}" };
    }
  });
  t.after(() => index.close());
  await index.search(context, { limit: 10, query: "needle" });
  await index.idle();
  assert.equal(requests.length, 1);
  const [{ indexMade, request }] = requests;
  assert.equal(indexMade, true);
  assert.deepEqual(request.allowedRoots, [context.sourceRoot, sourceEditorIndexDirectory(context)]);
  assert.equal(request.cwd, context.sourceRoot);
});

test("the AI commands health row reads only its own helper's folder of the session helpers' folder it hides", async (t) => {
  const root = await temporaryRoot(t, "health-view");
  const helpers = path.join(root, "helpers");
  const agents = path.join(root, "agents");
  const calls = [];
  const service = createStudioHealthService({
    connections: { checkCustomEndpoints: async () => [], getStatus: async () => ({ ok: true, connections: [] }) },
    env: { ...process.env, VIBE64_AGENT_RUNTIME_DIR: agents, VIBE64_CODEX_ATTACHMENTS_ROOT: helpers },
    mountTable: async () => "",
    project: { listProjects: async () => ({ ok: true, projects: [] }) },
    async runCommand(request) {
      if (request.command === "sh" && request.args?.[1] === '"$0"') calls.push(request);
      return { exitCode: 0, ok: true, output: "", stdout: "" };
    },
    studioRoot: REPOSITORY_ROOT
  });
  await service.inspect();
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.deepEqual(call.view, {
    hide: [helpers, agents],
    read: [path.join(helpers, "codex-git-command", "health-check")],
    write: []
  });
  assert.equal(path.dirname(call.args[2]), call.view.read[0]);
});

// On a host with runtime packs (a managed host) every health row is a command of its own; none works in a folder of
// the daemon's state, so each names none, or its view.
test("every health command on a host with runtime packs names its folders: none, or its view", async (t) => {
  const root = await temporaryRoot(t, "health-folders");
  configureVibe64Host({ runtimePackRoot: path.join(root, "runtime-packs") });
  t.after(() => configureVibe64Host(null));
  const requests = [];
  const service = createStudioHealthService({
    connections: { checkCustomEndpoints: async () => [], getStatus: async () => ({ ok: true, connections: [] }) },
    env: { ...process.env, VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "helpers") },
    mountTable: async () => "",
    project: { listProjects: async () => ({ ok: true, projects: [] }) },
    async runCommand(request) {
      requests.push(request);
      return { exitCode: 0, ok: true, output: "", stdout: "" };
    },
    studioRoot: REPOSITORY_ROOT
  });
  await service.inspect();
  assert.ok(requests.length > 3);
  const unnamed = requests.filter((request) => !request.view && !Array.isArray(request.allowedRoots));
  assert.deepEqual(unnamed.map((request) => [request.command, ...(request.args || [])].join(" ")), []);
  assert.deepEqual(requests.filter((request) => !request.view).flatMap((request) => request.allowedRoots), []);
});
