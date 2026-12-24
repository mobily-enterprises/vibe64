import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { SESSION_SOURCE_PATH_AUTHORITY_MANAGED } from "@local/vibe64-core/server/sessionSourcePath";
import { currentProjectRequestContext, runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { createService } from "../../packages/vibe64-source-editor/src/server/service.js";
import { registerRoutes } from "../../packages/vibe64-source-editor/src/server/registerRoutes.js";
import { createSourceEditorActions } from "../../packages/vibe64-source-editor/src/server/sourceEditorActions.js";
import { testRouteApp } from "./vibe64RouteTestHelpers.js";

// One project with two live sessions: session-1 has a managed source (Repo)
// holding a link to its Session Dropzone and one out of every area; both have
// a Session Dropzone, and the project its Dropzone and Backups.
async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-file-links-"));
  const store = createVibe64SessionStore({ projectContextRoot: path.join(root, "one"), projectRuntimeRoot: path.join(root, "one-state") });
  await mkdir(path.join(root, "one"));
  for (const sessionId of ["session-1", "session-2"]) await store.createSession({ sessionId, runtimeKind: "genesis" });
  await store.prepareProjectFileAreas();
  const paths = store.paths("session-1");
  const repo = path.join(root, "sources", "sessions", "active", "session-1", "source");
  await mkdir(path.join(repo, "src"), { recursive: true });
  await writeFile(path.join(repo, "src", "app.js"), "app");
  await mkdir(path.join(root, "outside"));
  await writeFile(path.join(root, "outside", "secret.txt"), "secret");
  await symlink(paths.dropZoneRoot, path.join(repo, "inbox"));
  await symlink(path.join(root, "outside"), path.join(repo, "elsewhere"));
  for (const [name, value] of Object.entries({
    source_kind: "session_clone", source_path: repo, source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
  })) await store.writeMetadataValue("session-1", name, value);
  await mkdir(path.join(paths.dropZoneRoot, "reports"));
  await writeFile(path.join(paths.dropZoneRoot, "reports", "q3.csv"), "q3");
  await writeFile(path.join(paths.sessionRoot, "private.txt"), "private");
  await writeFile(path.join(store.paths("session-2").dropZoneRoot, "theirs.txt"), "theirs");
  await writeFile(path.join(paths.projectDropZoneRoot, "brief.pdf"), "brief");
  await writeFile(path.join(paths.projectBackupsRoot, "db.sql"), "dump");
  // The agent may reach the state through a linked parent folder.
  await symlink(path.join(root, "one-state"), path.join(root, "state-alias"));
  const service = createService({ logger: console, project: { async createRuntime() {
    assert.equal(currentProjectRequestContext().slug, "one");
    return { store, getSession: store.readSession, getSessionWithoutSource: store.readSession };
  }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } } });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  const locate = (value, { role = "member", sessionId = "session-1" } = {}) => runWithProjectRequestContext({
    slug: "one", targetRoot: path.join(root, "one"), vibe64User: { username: role, role }
  }, () => service.locateFileAreaLink({ ...(sessionId ? { sessionId } : {}), path: value }));
  return { root, repo, paths, store, service, locate };
}

const found = (area, filePath, type) => ({ ok: true, area, path: filePath, type });

test("a link opens in the area it really lands in, however it is written", async (t) => {
  const { root, repo, paths, locate } = await fixture(t);
  // The Session Dropzone, absolute, by the agent's name, as a folder and through a linked parent.
  assert.deepEqual(await locate(path.join(paths.dropZoneRoot, "reports", "q3.csv")), found("drop-zone", "reports/q3.csv", "file"));
  assert.deepEqual(await locate("$VIBE64_DROP_ZONE/reports/q3.csv"), found("drop-zone", "reports/q3.csv", "file"));
  assert.deepEqual(await locate("${VIBE64_DROP_ZONE}/reports"), found("drop-zone", "reports", "directory"));
  assert.deepEqual(await locate("$VIBE64_DROP_ZONE"), found("drop-zone", "", "directory"));
  const aliased = path.join(root, "state-alias", path.relative(path.join(root, "one-state"), paths.dropZoneRoot), "reports", "q3.csv");
  assert.deepEqual(await locate(aliased), found("drop-zone", "reports/q3.csv", "file"));
  // The project's areas.
  assert.deepEqual(await locate(path.join(paths.projectDropZoneRoot, "brief.pdf")), found("project-drop-zone", "brief.pdf", "file"));
  assert.deepEqual(await locate("$VIBE64_PROJECT_DROP_ZONE/brief.pdf"), found("project-drop-zone", "brief.pdf", "file"));
  assert.deepEqual(await locate("${VIBE64_PROJECT_BACKUPS}/db.sql"), found("backups", "db.sql", "file"));
  // Repo: relative to the source, absolute, and a file that is not there yet.
  assert.deepEqual(await locate("src/app.js"), found("repo", "src/app.js", "file"));
  assert.deepEqual(await locate(path.join(repo, "src")), found("repo", "src", "directory"));
  assert.deepEqual(await locate("src/new.js"), found("repo", "src/new.js", "missing"));
  assert.deepEqual(await locate("$VIBE64_DROP_ZONE/later/q4.csv"), found("drop-zone", "later/q4.csv", "missing"));
  // A folder in Repo linking to the Session Dropzone opens there, not in Repo.
  assert.deepEqual(await locate("inbox/reports/q3.csv"), found("drop-zone", "reports/q3.csv", "file"));
  assert.deepEqual(await locate(path.join(repo, "inbox")), found("drop-zone", "", "directory"));
});

test("the Session area is the owner's, and its Session Dropzone stays its own area", async (t) => {
  const { paths, locate } = await fixture(t);
  const privateFile = path.join(paths.sessionRoot, "private.txt");
  assert.deepEqual(await locate(privateFile, { role: "owner" }), found("session", "private.txt", "file"));
  assert.deepEqual(await locate(path.join(paths.dropZoneRoot, "reports"), { role: "owner" }), found("drop-zone", "reports", "directory"));
  const refused = await locate(privateFile);
  assert.equal(refused.ok, false);
  assert.equal(refused.statusCode, 404);
  assert.equal(refused.code, "vibe64_files_link_outside");
  assert.match(refused.error ?? refused.message ?? JSON.stringify(refused), /private\.txt/u);
});

test("a link anywhere else opens nothing, existing or not", async (t) => {
  const { root, repo, paths, locate } = await fixture(t);
  for (const value of [
    "/etc/passwd",
    path.join(root, "outside", "secret.txt"),
    path.join(root, "outside", "missing.txt"),
    "elsewhere/secret.txt",
    "../../../../outside/secret.txt",
    path.join(repo, "..", "..", "session-2"),
    path.join(path.dirname(paths.dropZoneRoot), "..", "session-2", "drop-zone", "theirs.txt"),
    "$HOME/.ssh/id_rsa",
    "$VIBE64_UNKNOWN/x",
    "",
    "a\0b"
  ]) {
    const refused = await locate(value);
    assert.equal(refused.ok, false, value);
    assert.equal(refused.code, "vibe64_files_link_outside", value);
  }
});

test("without a session, a link opens only in the project's areas", async (t) => {
  const { paths, locate } = await fixture(t);
  assert.deepEqual(await locate(path.join(paths.projectBackupsRoot, "db.sql"), { sessionId: "" }), found("backups", "db.sql", "file"));
  for (const value of ["src/app.js", "$VIBE64_DROP_ZONE/reports", path.join(paths.dropZoneRoot, "reports")]) {
    assert.equal((await locate(value, { sessionId: "" })).code, "vibe64_files_link_outside", value);
  }
  const unknown = await locate("src/app.js", { sessionId: "../one-state" });
  assert.deepEqual([unknown.ok, unknown.statusCode, unknown.code], [false, 400, "vibe64_invalid_session_id"], JSON.stringify(unknown));
});

test("an archived session's chat links open in the project's areas; its own went with the archive", async (t) => {
  const { paths, store, locate } = await fixture(t);
  const theirs = path.join(store.paths("session-2").dropZoneRoot, "theirs.txt");
  await store.writeMetadataValue("session-2", "session_closing_reason", "closing");
  await store.writeStatus("session-2", "archived");
  await store.publishSessionArchive("session-2");
  assert.deepEqual(await locate(path.join(paths.projectDropZoneRoot, "brief.pdf"), { role: "owner", sessionId: "session-2" }), found("project-drop-zone", "brief.pdf", "file"));
  for (const value of [theirs, "$VIBE64_DROP_ZONE/theirs.txt", "src/app.js"]) {
    assert.equal((await locate(value, { role: "owner", sessionId: "session-2" })).code, "vibe64_files_link_outside", value);
  }
});

test("HTTP locate routes take the caller's role from the session, never the query", async (t) => {
  const { root, paths, service } = await fixture(t);
  const server = Fastify();
  server.addHook("preHandler", async (request) => {
    request.vibe64User = { username: "test", role: request.headers["x-test-role"] || "member" };
  });
  const app = testRouteApp();
  const projectContext = {
    currentPracticeProjectScope: () => null,
    projectsRoot: root,
    async readWorkspaceProject({ slug }) {
      if (slug !== "one") throw Object.assign(new Error("Missing project"), { code: "vibe64_project_route_unavailable" });
      return { project: { path: path.join(root, slug) } };
    }
  };
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  actions.register({ contributorId: "source", domain: "source", actions: createSourceEditorActions({ sourceEditor: service }).map((action) => ({
    channels: ["api"], surfaces: ["app"], ...action
  })) });
  registerVibe64ActionContext(actions, { projectContext, resolveUser: async ({ request }) => request.vibe64User, authorizeProject: async () => {} });
  server.addHook("preHandler", async (request) => {
    request.executeAction = ({ actionId, input, context }) => actions.execute({ actionId, input,
      context: { ...context, channel: "api", surface: "app", requestMeta: { request } }
    });
  });
  registerRoutes(app.http, { sourceEditor: service, routeRelativePath: "vibe64", projectContext });
  for (const route of app.registeredRoutes) server.route({ method: route.method, url: route.path, handler: route.handler, bodyLimit: route.options.bodyLimit });
  await server.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.server.address().port}/api/app/one/vibe64`;
  const query = (value) => new URLSearchParams({ path: value });
  const dropZoneLink = await fetch(`${base}/sessions/session-1/files/locate?${query("$VIBE64_DROP_ZONE/reports/q3.csv")}`);
  assert.equal(dropZoneLink.status, 200);
  assert.deepEqual(await dropZoneLink.json(), found("drop-zone", "reports/q3.csv", "file"));
  const privateFile = query(path.join(paths.sessionRoot, "private.txt"));
  const spoofed = await fetch(`${base}/sessions/session-1/files/locate?${privateFile}&vibe64User[role]=owner&area=session`);
  assert.equal(spoofed.status, 404, await spoofed.text());
  const owner = await fetch(`${base}/sessions/session-1/files/locate?${privateFile}`, { headers: { "x-test-role": "owner" } });
  assert.deepEqual(await owner.json(), found("session", "private.txt", "file"));
  const project = await fetch(`${base}/project-files/locate?${query(path.join(paths.projectDropZoneRoot, "brief.pdf"))}`);
  assert.deepEqual(await project.json(), found("project-drop-zone", "brief.pdf", "file"));
  assert.equal((await fetch(`${base}/project-files/locate`)).status, 400);
});
