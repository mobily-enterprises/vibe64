import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFile, chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import test from "node:test";
import Fastify from "fastify";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import multipart from "@fastify/multipart";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { SESSION_SOURCE_PATH_AUTHORITY_MANAGED } from "@local/vibe64-core/server/sessionSourcePath";
import { createVibe64SessionStore, VIBE64_SESSION_STATUS } from "@local/vibe64-runtime/server/sessionStore";
import { BACKUP_RETENTION_MS, maintainProjectBackups, withProjectBackupsLock, withProjectDropZoneLock } from "@local/vibe64-runtime/server/projectBackups";
import { runVibe64AgentWriteExclusive } from "@local/vibe64-runtime/server/agentWriteLock";
import { currentProjectRequestContext, runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { createService } from "../../packages/vibe64-source-editor/src/server/service.js";
import { registerRoutes } from "../../packages/vibe64-source-editor/src/server/registerRoutes.js";
import { createSourceEditorActions } from "../../packages/vibe64-source-editor/src/server/sourceEditorActions.js";
import { incomingItem, placeIncoming, withAreaFolder } from "../../packages/vibe64-source-editor/src/server/fileAreaIncoming.js";
import { testRouteApp } from "./vibe64RouteTestHelpers.js";

const AREA_METHODS = Object.freeze({
  areas: "readFileAreas",
  tree: "readAreaTree",
  file: "readAreaFile",
  download: "downloadAreaFile",
  archive: "downloadAreaArchive",
  conflicts: "findAreaConflicts",
  upload: "uploadAreaFile",
  create: "createAreaFile",
  save: "saveAreaFile",
  rename: "renameAreaItem",
  mkdir: "createAreaFolder",
  delete: "deleteAreaItem",
  transfer: "transferAreaItem"
});

// Each project has one live session with a managed source checkout (Repo, a
// clean Git checkout), its Session Dropzone and Session tree, plus the
// project's Dropzone and Backups. `sourcesBase` puts the checkouts elsewhere,
// such as on another filesystem. `lockWarnings` collects the stores' warnings,
// among them a session lock's contention when an operation waits for it.
async function fixture(t, { sourcesBase } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-file-transfers-"));
  const sourcesRoot = sourcesBase ? await mkdtemp(path.join(sourcesBase, "vibe64-file-transfers-")) : root;
  const stores = new Map();
  const sources = new Map();
  const lockWarnings = [];
  const logger = { ...silentLogger, warn: (record) => lockWarnings.push(record) };
  for (const slug of ["one", "two"]) {
    const projectRoot = path.join(root, slug);
    await mkdir(projectRoot);
    const store = createVibe64SessionStore({ projectContextRoot: projectRoot, projectRuntimeRoot: path.join(root, `${slug}-state`), logger });
    await store.createSession({ sessionId: "session-1", runtimeKind: "genesis" });
    const sourceRoot = path.join(sourcesRoot, `${slug}-sources`, "sessions", "active", "session-1", "source");
    await mkdir(path.join(sourceRoot, "src", "lib"), { recursive: true });
    await writeFile(path.join(sourceRoot, "src", "app.js"), `${slug} app`);
    await writeFile(path.join(sourceRoot, "src", "lib", "util.js"), `${slug} util`);
    git(sourceRoot, "init", "--quiet");
    git(sourceRoot, "add", "-A");
    git(sourceRoot, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "-m", "Start");
    for (const [name, value] of Object.entries({
      source_kind: "session_clone", source_path: sourceRoot, source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
    })) await store.writeMetadataValue("session-1", name, value);
    await writeFile(path.join(store.paths("session-1").sessionRoot, "private.txt"), `${slug} private`);
    await writeFile(path.join(store.paths("session-1").dropZoneRoot, "notes.txt"), `${slug} notes`);
    stores.set(slug, store);
    sources.set(slug, sourceRoot);
  }
  const service = createService({ logger: console, project: { async createRuntime() {
    const store = stores.get(currentProjectRequestContext().slug);
    return { store, getSession: store.readSession, getSessionWithoutSource: store.readSession };
  }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } } });
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
    await rm(sourcesRoot, { recursive: true, force: true });
  });
  // Session-scoped calls carry the route's session; project-scoped calls have none.
  const call = (operation, input = {}, { role = "member", slug = "one", options } = {}) => runWithProjectRequestContext({
    slug, targetRoot: path.join(root, slug), vibe64User: { username: role, role }
  }, () => service[AREA_METHODS[operation]]({ sessionId: "session-1", area: "drop-zone", ...input }, options));
  const project = (operation, input = {}, options = {}) => call(operation, { sessionId: undefined, ...input }, options);
  const paths = (slug = "one") => ({
    ...stores.get(slug).paths("session-1"), repo: sources.get(slug), repoIncoming: path.join(sources.get(slug), ".git", "vibe64-file-incoming")
  });
  return { root, stores, service, call, project, paths, lockWarnings };
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
}

const upload = (text) => ({ readUpload: async function* () {
  yield { type: "file", fieldname: "file", file: Readable.from([Buffer.from(text)]) };
} });

// What Files left behind: stray hidden items in a folder plus anything in its
// incoming folder (or, given Repo's incoming folder, everything in it).
const INCOMING = ".vibe64-incoming";
async function leftovers(directory) {
  const names = await readdir(directory).catch(() => []);
  if (path.basename(directory) === "vibe64-file-incoming") return names;
  const staged = names.includes(INCOMING) ? await readdir(path.join(directory, INCOMING)) : [];
  return [...names.filter((name) => name.startsWith(".vibe64") && name !== INCOMING), ...staged];
}
// A folder's items as Files shows them.
const visible = async (directory) => (await readdir(directory)).filter((name) => name !== INCOMING);

async function waitFor(condition) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting.");
}

// Files' times come from the filesystem's own clock, which no fake clock moves. A test that needs an item stamped
// measurably later than `after` waits until a file written in `directory` is stamped at least `gapMs` after it.
async function waitForFileClock(directory, after, gapMs) {
  const probe = path.join(directory, "file-clock-probe");
  await waitFor(async () => {
    await writeFile(probe, String(Date.now()));
    return (await lstat(probe)).ctimeMs >= after + gapMs;
  });
  await rm(probe);
}

// An upload whose body the test feeds by hand.
function slowUpload() {
  const body = new PassThrough();
  return { body, options: { readUpload: async function* () {
    yield { type: "file", fieldname: "file", file: body };
  } } };
}

test("session Files lists Repo, Session Dropzone and owner-only Session; Project Backups moved to the project", async (t) => {
  const { call } = await fixture(t);
  assert.deepEqual((await call("areas")).areas, ["repo", "drop-zone"]);
  assert.deepEqual((await call("areas", {}, { role: "owner" })).areas, ["repo", "drop-zone", "session"]);
});

test("project areas need no session, keep project boundaries, and start empty without creating folders", async (t) => {
  const { project, call, paths } = await fixture(t);
  for (const area of ["project-drop-zone", "backups"]) {
    const empty = await project("tree", { area });
    assert.equal(empty.ok, true, area);
    assert.deepEqual(empty.tree.children, []);
    await assert.rejects(lstat(empty.location), { code: "ENOENT" });
    assert.equal((await project("upload", { area, path: "shared.txt" }, { options: upload(`${area} bytes`) })).ok, true);
    assert.equal((await project("file", { area, path: "shared.txt" })).file.text, `${area} bytes`);
    // A session route reaches the same project folder, so it can be a destination.
    assert.equal((await call("file", { area, path: "shared.txt" })).file.text, `${area} bytes`);
    // Each project's area is its own: the same name in another project holds other bytes, and neither sees the other's.
    const two = { slug: "two" };
    assert.equal((await project("file", { area, path: "shared.txt" }, two)).ok, false);
    assert.equal((await project("upload", { area, path: "shared.txt" }, { ...two, options: upload(`${area} two`) })).ok, true);
    assert.equal((await project("file", { area, path: "shared.txt" }, two)).file.text, `${area} two`);
    assert.equal((await project("file", { area, path: "shared.txt" })).file.text, `${area} bytes`);
    assert.equal((await project("file", { area, path: "../one-state/sessions/active/session-1/private.txt" })).ok, false);
  }
  assert.equal((await project("tree", { area: "project-drop-zone" })).location, path.join(paths().stateRoot, "drop-zone"));
  for (const area of ["repo", "drop-zone", "session"]) {
    assert.equal((await project("tree", { area }, { role: "owner" })).statusCode, 400, area);
  }
});

// Every Files area answered a path gone from it as gone from the session's source, which Project Backups and the
// Dropzones are not.
test("an item gone from a Files area is a 404 that names that area, and one gone mid-transfer names none", async (t) => {
  const { call, project } = await fixture(t);
  for (const [run, area, label] of [[call, "drop-zone", "Session Dropzone"], [project, "project-drop-zone", "Project Dropzone"],
    [project, "backups", "Project Backups"]]) {
    assert.equal((await run("upload", { area, path: "gone.txt" }, { options: upload("bytes") })).ok, true, area);
    assert.equal((await run("delete", { area, path: "gone.txt" })).ok, true, area);
    const gone = await run("file", { area, path: "gone.txt" });
    assert.deepEqual([gone.statusCode, gone.code, gone.error],
      [404, "vibe64_source_editor_path_missing", `That file or folder is no longer in ${label}. Refresh and try again.`], area);
  }
  const moved = await call("transfer", { area: "drop-zone", path: "gone.txt", targetArea: "backups", targetPath: "", mode: "copy" });
  assert.deepEqual([moved.statusCode, moved.error], [404, "That file or folder is no longer there. Refresh and try again."]);
});

test("new text files are created once in writable areas and never in Session or Repo through Files", async (t) => {
  const { call, project, paths } = await fixture(t);
  for (const [run, area] of [[call, "drop-zone"], [project, "project-drop-zone"], [project, "backups"]]) {
    await run("mkdir", { area, path: "docs" });
    const created = await run("create", { area, path: "docs/todo.md", text: "# Todo\n" });
    assert.equal(created.ok, true, area);
    assert.equal(created.file.text, "# Todo\n");
    assert.equal(created.file.path, "docs/todo.md");
    const again = await run("create", { area, path: "docs/todo.md", text: "replaced?" });
    assert.equal(again.statusCode, 409, area);
    assert.equal((await run("file", { area, path: "docs/todo.md" })).file.text, "# Todo\n");
    const saved = await run("save", { area, path: "docs/todo.md", baseHash: created.file.hash, text: "# Done\n" });
    assert.equal(saved.ok, true);
    assert.equal((await run("create", { area, path: "binary.txt", text: "a\u0000b" })).ok, false);
  }
  assert.equal((await call("create", { area: "session", path: "x.txt", text: "x" }, { role: "owner" })).statusCode, 403);
  assert.equal((await call("create", { area: "repo", path: "x.txt", text: "x" }, { role: "owner" })).statusCode, 404);
  assert.deepEqual(await leftovers(paths().dropZoneRoot), []);
});

test("uploads ask about conflicts: fail by default, replace atomically, or keep both under a new name", async (t) => {
  const { call, paths } = await fixture(t);
  const zone = paths().dropZoneRoot;
  assert.deepEqual((await call("conflicts", { path: "", names: ["notes.txt", "fresh.txt"] })).existing, ["notes.txt"]);
  assert.equal((await call("conflicts", { path: "", names: ["../private.txt"] })).ok, false);
  assert.equal((await call("upload", { path: "notes.txt" }, { options: upload("second") })).statusCode, 409);
  assert.equal(await readFile(path.join(zone, "notes.txt"), "utf8"), "one notes");
  const kept = await call("upload", { path: "notes.txt", conflict: "keep-both" }, { options: upload("second") });
  assert.equal(kept.path, "notes (1).txt");
  assert.equal(await readFile(path.join(zone, "notes (1).txt"), "utf8"), "second");
  assert.equal((await call("upload", { path: "notes.txt", conflict: "replace" }, { options: upload("third") })).path, "notes.txt");
  assert.equal(await readFile(path.join(zone, "notes.txt"), "utf8"), "third");
  assert.deepEqual(await leftovers(zone), []);
});

test("Repo uploads stage inside Git, where status never sees them, and publish as ordinary changes", async (t) => {
  const { call, paths } = await fixture(t);
  const p = paths();
  const status = () => git(p.repo, "status", "--porcelain", "--untracked-files=all");
  const { body, options } = slowUpload();
  const pending = call("upload", { area: "repo", path: "src/lib/data.csv" }, { options });
  body.write("a,b\n");
  await waitFor(async () => (await readdir(p.repoIncoming).catch(() => [])).length === 1);
  assert.equal(status(), "");
  assert.deepEqual(await leftovers(path.join(p.repo, "src", "lib")), []);
  // An arriving upload holds no exclusive write: other Repo writes still run.
  assert.equal((await call("transfer", { area: "repo", path: "src/app.js", mode: "copy", targetArea: "repo", targetPath: "", conflict: "keep-both" })).ok, true);
  body.end("1,2\n");
  assert.deepEqual(await pending, { ok: true, path: "src/lib/data.csv" });
  assert.equal(await readFile(path.join(p.repo, "src/lib/data.csv"), "utf8"), "a,b\n1,2\n");
  assert.equal(status(), "?? app.js\n?? src/lib/data.csv\n");
  // Conflicts behave as in every other area.
  assert.equal((await call("upload", { area: "repo", path: "src/app.js" }, { options: upload("again") })).statusCode, 409);
  assert.equal((await call("upload", { area: "repo", path: "src/app.js", conflict: "keep-both" }, { options: upload("both") })).path, "src/app (1).js");
  assert.equal((await call("upload", { area: "repo", path: "src/app.js", conflict: "replace" }, { options: upload("new app") })).path, "src/app.js");
  assert.equal(await readFile(path.join(p.repo, "src/app.js"), "utf8"), "new app");
  assert.match(status(), /^ M src\/app\.js$/mu);
  // A cancelled upload leaves nothing behind, in Repo or in Git.
  const cancelled = slowUpload();
  const failing = call("upload", { area: "repo", path: "src/cancelled.bin" }, { options: cancelled.options });
  cancelled.body.write("partial");
  await waitFor(async () => (await readdir(p.repoIncoming)).length === 1);
  cancelled.body.destroy(new Error("The browser cancelled the upload."));
  assert.equal((await failing).ok, false);
  await assert.rejects(lstat(path.join(p.repo, "src/cancelled.bin")), { code: "ENOENT" });
  assert.deepEqual(await readdir(p.repoIncoming), []);
  assert.deepEqual(await leftovers(path.join(p.repo, "src")), []);
});

// Settles with what `pending` gives, or with "still waiting" when it has not settled once `upload` is fed to its end:
// a session write held behind an open upload only finishes after that.
async function beforeUploadEnds(pending, upload) {
  const waiting = Symbol("still waiting");
  const outcome = await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 2000, waiting))]);
  if (outcome === waiting) {
    upload.body.end();
    await pending.catch(() => {});
    return "still waiting";
  }
  return outcome;
}

test("Session Dropzone uploads stream in without the session's lock and publish under it, unless the session closes", async (t) => {
  const { call, paths, stores } = await fixture(t);
  const zone = paths().dropZoneRoot;
  const store = stores.get("one");
  const arriving = slowUpload();
  const pending = call("upload", { path: "report.csv" }, { options: arriving.options });
  arriving.body.write("a,b\n");
  await waitFor(async () => (await readdir(path.join(zone, INCOMING)).catch(() => [])).length === 1);
  // Every other writer of the session still runs while the upload streams in.
  assert.deepEqual(await beforeUploadEnds(store.mutateSession("session-1", async () => "written"), arriving), "written");
  arriving.body.end("1,2\n");
  assert.deepEqual(await pending, { ok: true, path: "report.csv" });
  assert.equal(await readFile(path.join(zone, "report.csv"), "utf8"), "a,b\n1,2\n");
  assert.deepEqual(await leftovers(zone), []);
  // A session that starts closing while an upload arrives gets nothing published.
  const late = slowUpload();
  const refused = call("upload", { path: "late.csv" }, { options: late.options });
  late.body.write("late");
  await waitFor(async () => (await readdir(path.join(zone, INCOMING))).length === 1);
  const closing = await beforeUploadEnds(store.writeMetadataValue("session-1", "session_closing_reason", "closing"), late);
  assert.equal(closing.sessionId, "session-1", String(closing));
  late.body.end();
  const result = await refused;
  assert.equal(result.statusCode, 409);
  assert.equal(result.code, "vibe64_files_drop_zone_closing");
  await assert.rejects(lstat(path.join(zone, "late.csv")), { code: "ENOENT" });
  assert.deepEqual(await leftovers(zone), []);
});

test("archiving a session while a Session Dropzone upload streams in completes, and the upload publishes nothing", async (t) => {
  const { call, paths, stores } = await fixture(t);
  const { dropZoneRoot: zone, sessionRoot } = paths();
  const store = stores.get("one");
  const arriving = slowUpload();
  const pending = call("upload", { path: "report.csv" }, { options: arriving.options });
  arriving.body.write("a,b\n");
  await waitFor(async () => (await readdir(path.join(zone, INCOMING)).catch(() => [])).length === 1);
  // The upload holds no session lock, so archive runs to its end while the upload is still open.
  await store.writeStatus("session-1", VIBE64_SESSION_STATUS.ARCHIVED);
  const archived = await store.publishSessionArchive("session-1");
  assert.equal((await lstat(archived.archivePath)).isFile(), true);
  arriving.body.end("1,2\n");
  const result = await pending;
  assert.equal(result.statusCode, 409, JSON.stringify(result));
  assert.equal(result.code, "vibe64_files_drop_zone_closing");
  // Neither the live nor the closing tree keeps the Drop Zone or the upload's staged item.
  await assert.rejects(lstat(sessionRoot), { code: "ENOENT" });
  assert.deepEqual(await readdir(store.paths().closingSessionsRoot).catch(() => []), []);
});

test("Repo uploads refuse protected paths, a held exclusive write and a Git folder outside the checkout", async (t) => {
  const { call, paths, stores, lockWarnings } = await fixture(t);
  const p = paths();
  for (const target of [".git/hooks/pre-commit", "src/.git/config", ".vibe64/contract.md", ".GIT/hooks/pre-commit", "src/.Git/config", ".VIBE64/contract.md"]) {
    const refused = await call("upload", { area: "repo", path: target }, { options: upload("x") });
    assert.equal(refused.statusCode, 403, target);
  }
  await assert.rejects(lstat(path.join(p.repo, ".git", "hooks", "pre-commit")), { code: "ENOENT" });
  await assert.rejects(lstat(path.join(p.repo, ".vibe64")), { code: "ENOENT" });
  await assert.rejects(lstat(path.join(p.repo, ".VIBE64")), { code: "ENOENT" });
  // Save, Update and the assistant hold the same exclusive write: a move or
  // copy refuses at once, and a finished upload waits for it to finish.
  let entered;
  let release;
  const holding = new Promise((resolve) => { entered = resolve; });
  const holder = runVibe64AgentWriteExclusive({ store: stores.get("one") }, "session-1", () => new Promise((resolve) => {
    release = resolve;
    entered();
  }));
  await holding;
  const busy = await call("transfer", { path: "notes.txt", mode: "copy", targetArea: "repo", targetPath: "" });
  assert.equal(busy.statusCode, 409);
  assert.equal(busy.code, "vibe64_agent_write_mode_busy");
  let finished = false;
  const waiting = call("upload", { area: "repo", path: "src/waited.txt" }, { options: upload("waited") }).finally(() => { finished = true; });
  // The upload streams in, then waits for the exclusive write to publish: the lock reports that wait as contention,
  // where a write that refused would report a rejection.
  await waitFor(() => lockWarnings.some((record) => record.event === "vibe64.session_lock.contended"
    && record.operation === "source-editor-write"));
  assert.equal(finished, false, "the upload waits for the exclusive write");
  await assert.rejects(lstat(path.join(p.repo, "src/waited.txt")), { code: "ENOENT" });
  release();
  await holder;
  assert.deepEqual(await waiting, { ok: true, path: "src/waited.txt" });
  assert.equal(await readFile(path.join(p.repo, "src/waited.txt"), "utf8"), "waited");
  assert.deepEqual(await readdir(p.repoIncoming), []);
  // A checkout whose Git folder lives elsewhere is never staged into.
  const other = paths("two");
  const outside = path.join(path.dirname(other.repo), "elsewhere.git");
  await rename(path.join(other.repo, ".git"), outside);
  await writeFile(path.join(other.repo, ".git"), `gitdir: ${outside}\n`);
  const elsewhere = await call("upload", { area: "repo", path: "src/x.txt" }, { slug: "two", options: upload("x") });
  assert.equal(elsewhere.statusCode, 409);
  assert.equal(elsewhere.code, "vibe64_files_repo_git_unavailable");
  await assert.rejects(lstat(path.join(other.repo, "src/x.txt")), { code: "ENOENT" });
  await assert.rejects(lstat(path.join(outside, "vibe64-file-incoming")), { code: "ENOENT" });
});

test("copy and move work between every writable area without downloading", async (t) => {
  const { call, project, paths } = await fixture(t);
  const p = paths();
  const projectZone = path.join(p.stateRoot, "drop-zone");
  // Repo folder -> Session Dropzone (copy keeps the source).
  const copied = await call("transfer", { area: "repo", path: "src", mode: "copy", targetArea: "drop-zone", targetPath: "" });
  assert.equal(copied.ok, true, JSON.stringify(copied));
  assert.equal(copied.path, "src");
  assert.equal(await readFile(path.join(p.dropZoneRoot, "src/lib/util.js"), "utf8"), "one util");
  assert.equal(await readFile(path.join(p.repo, "src/lib/util.js"), "utf8"), "one util");
  // Session Dropzone -> Project Dropzone (move removes the source).
  assert.equal((await call("transfer", { path: "notes.txt", mode: "move", targetArea: "project-drop-zone", targetPath: "" })).ok, true);
  await assert.rejects(lstat(path.join(p.dropZoneRoot, "notes.txt")), { code: "ENOENT" });
  assert.equal(await readFile(path.join(projectZone, "notes.txt"), "utf8"), "one notes");
  // Project Dropzone -> Project Backups on the dashboard (no session).
  await project("mkdir", { area: "backups", path: "kept" });
  assert.equal((await project("transfer", { area: "project-drop-zone", path: "notes.txt", mode: "copy", targetArea: "backups", targetPath: "kept" })).ok, true);
  const backups = await project("tree", { area: "backups", path: "kept" });
  assert.ok(Date.parse(backups.tree.children[0].expiresAt) > Date.now() + 13 * 86400000);
  // Project Dropzone -> a session's Repo from the dashboard.
  const intoRepo = await project("transfer", { area: "project-drop-zone", path: "notes.txt", mode: "move", targetArea: "repo", targetPath: "src", targetSessionId: "session-1" });
  assert.equal(intoRepo.ok, true, JSON.stringify(intoRepo));
  assert.equal(await readFile(path.join(p.repo, "src/notes.txt"), "utf8"), "one notes");
  // Session Dropzone folder -> Repo folder (move within the session).
  assert.equal((await call("transfer", { path: "src/lib", mode: "move", targetArea: "repo", targetPath: "src" })).statusCode, 409);
  const movedFolder = await call("transfer", { path: "src/lib", mode: "move", targetArea: "repo", targetPath: "src", conflict: "keep-both" });
  assert.equal(movedFolder.path, "src/lib (1)");
  assert.equal(await readFile(path.join(p.repo, "src/lib (1)/util.js"), "utf8"), "one util");
  await assert.rejects(lstat(path.join(p.dropZoneRoot, "src/lib")), { code: "ENOENT" });
  for (const directory of [p.dropZoneRoot, projectZone, p.repo, path.join(p.repo, "src"), path.join(p.stateRoot, "backups", "kept"), p.repoIncoming]) {
    assert.deepEqual(await leftovers(directory), [], directory);
  }
});

test("name conflicts replace, keep both or skip exactly as chosen", async (t) => {
  const { call, project, paths } = await fixture(t);
  const projectZone = path.join(paths().stateRoot, "drop-zone");
  await project("upload", { area: "project-drop-zone", path: "notes.txt" }, { options: upload("project copy") });
  const refused = await call("transfer", { path: "notes.txt", mode: "move", targetArea: "project-drop-zone", targetPath: "" });
  assert.equal(refused.statusCode, 409);
  assert.equal(refused.code, "vibe64_files_exists");
  assert.equal(await readFile(path.join(paths().dropZoneRoot, "notes.txt"), "utf8"), "one notes");
  const skipped = await call("transfer", { path: "notes.txt", mode: "move", targetArea: "project-drop-zone", targetPath: "", conflict: "skip" });
  assert.equal(skipped.skipped, true);
  assert.equal(await readFile(path.join(projectZone, "notes.txt"), "utf8"), "project copy");
  assert.equal(await readFile(path.join(paths().dropZoneRoot, "notes.txt"), "utf8"), "one notes");
  const both = await call("transfer", { path: "notes.txt", mode: "copy", targetArea: "project-drop-zone", targetPath: "", conflict: "keep-both" });
  assert.equal(both.path, "notes (1).txt");
  const replaced = await call("transfer", { path: "notes.txt", mode: "move", targetArea: "project-drop-zone", targetPath: "", conflict: "replace" });
  assert.equal(replaced.ok, true);
  assert.equal(await readFile(path.join(projectZone, "notes.txt"), "utf8"), "one notes");
  // A folder replaces a folder of the same name as a whole.
  await project("mkdir", { area: "project-drop-zone", path: "src/old" });
  assert.equal((await call("transfer", { area: "repo", path: "src", mode: "copy", targetArea: "project-drop-zone", targetPath: "", conflict: "replace" })).ok, true);
  assert.deepEqual((await readdir(path.join(projectZone, "src"))).sort(), ["app.js", "lib"]);
  // Copying into the same folder keeps both, as a duplicate; a runnable file stays runnable.
  await chmod(path.join(paths().repo, "src", "app.js"), 0o755);
  assert.equal((await call("transfer", { area: "repo", path: "src/app.js", mode: "copy", targetArea: "repo", targetPath: "src", conflict: "keep-both" })).path, "src/app (1).js");
  assert.equal((await lstat(path.join(paths().repo, "src", "app (1).js"))).mode & 0o100, 0o100);
  assert.equal((await lstat(path.join(projectZone, "src", "lib", "util.js"))).mode & 0o111, 0);
  assert.equal((await call("transfer", { area: "repo", path: "src/app.js", mode: "move", targetArea: "repo", targetPath: "src" })).statusCode, 400);
  assert.equal((await call("transfer", { area: "repo", path: "src", mode: "move", targetArea: "repo", targetPath: "src/lib" })).statusCode, 400);
  assert.deepEqual(await leftovers(projectZone), []);
});

test("Session is a copy source for the owner only, never a move source or destination", async (t) => {
  const { call, paths } = await fixture(t);
  assert.equal((await call("transfer", { area: "session", path: "private.txt", mode: "copy", targetArea: "drop-zone", targetPath: "" })).statusCode, 403);
  assert.equal((await call("transfer", { area: "session", path: "private.txt", mode: "move", targetArea: "drop-zone", targetPath: "" }, { role: "owner" })).statusCode, 403);
  assert.equal((await call("transfer", { path: "notes.txt", mode: "copy", targetArea: "session", targetPath: "" }, { role: "owner" })).statusCode, 403);
  const copied = await call("transfer", { area: "session", path: "private.txt", mode: "copy", targetArea: "drop-zone", targetPath: "" }, { role: "owner" });
  assert.equal(copied.ok, true, JSON.stringify(copied));
  assert.equal(await readFile(path.join(paths().dropZoneRoot, "private.txt"), "utf8"), "one private");
  assert.equal(await readFile(path.join(paths().sessionRoot, "private.txt"), "utf8"), "one private");
});

test("Session never shows, serves or carries the Session Dropzone's unfinished uploads", async (t) => {
  const { call, paths } = await fixture(t);
  const p = paths();
  await mkdir(path.join(p.dropZoneRoot, INCOMING), { recursive: true });
  await writeFile(path.join(p.dropZoneRoot, INCOMING, "partial"), "half an upload");
  const owner = (operation, input) => call(operation, { area: "session", ...input }, { role: "owner" });
  const listed = await owner("tree", { path: "drop-zone" });
  assert.deepEqual(listed.tree.children.map((entry) => entry.name), ["notes.txt"]);
  for (const [operation, input] of [
    ["tree", { path: `drop-zone/${INCOMING}` }],
    ["file", { path: `drop-zone/${INCOMING}/partial` }],
    ["download", { path: `drop-zone/${INCOMING}/partial` }],
    ["transfer", { path: `drop-zone/${INCOMING}/partial`, mode: "copy", targetArea: "project-drop-zone", targetPath: "" }]
  ]) {
    assert.equal((await owner(operation, input)).statusCode, 403, operation);
  }
  // A copy of the whole Session Dropzone carries what Files shows of it, and none of what is still arriving.
  const copied = await owner("transfer", { path: "drop-zone", mode: "copy", targetArea: "project-drop-zone", targetPath: "" });
  assert.equal(copied.ok, true, JSON.stringify(copied));
  assert.deepEqual(await readdir(path.join(p.stateRoot, "drop-zone", "drop-zone")), ["notes.txt"]);
});

// public/AGENTS.md, Deployment Terminology: folders that only hold work in progress are `incoming`, never `staging`,
// which is the Staging environment's word. Files' own unfinished-item folders, and the area policy field that lists
// them (`policy.incomingFolders`), are named so in every module that holds them.
test("Files names its unfinished-item folders incoming in code, never staging", async () => {
  const server = path.join(import.meta.dirname, "../../packages/vibe64-source-editor/src/server");
  for (const file of ["fileAreas.js", "fileAreaTransfer.js", "fileAreaIncoming.js"]) {
    const text = await readFile(path.join(server, file), "utf8");
    assert.doesNotMatch(text, /\bstaging\b/iu, `${file} names Files' incoming folders with the Staging environment's word`);
  }
  const areas = await readFile(path.join(server, "fileAreas.js"), "utf8");
  assert.match(areas, /^\s+incomingFolders,$/mu, "the area policy lists its incoming folders under `incomingFolders`");
});

test("transfers refuse links, traversal, protected Repo paths, other projects and busy locks, leaving nothing partial", async (t) => {
  const { call, project, paths, stores } = await fixture(t);
  const p = paths();
  await mkdir(path.join(p.dropZoneRoot, "linked"));
  await symlink(p.sessionRoot, path.join(p.dropZoneRoot, "linked", "escape"));
  assert.equal((await call("transfer", { path: "linked", mode: "copy", targetArea: "project-drop-zone", targetPath: "" })).ok, false);
  assert.equal((await call("transfer", { path: "linked/escape/private.txt", mode: "copy", targetArea: "project-drop-zone", targetPath: "" })).ok, false);
  await symlink(p.sessionRoot, path.join(p.dropZoneRoot, "to-session"));
  assert.equal((await call("transfer", { area: "repo", path: "src/app.js", mode: "copy", targetArea: "drop-zone", targetPath: "to-session" })).ok, false);
  assert.equal((await call("transfer", { area: "repo", path: "src/app.js", mode: "copy", targetArea: "drop-zone", targetPath: "../" })).ok, false);
  assert.equal((await call("transfer", { area: "repo", path: "../one-state/backups", mode: "copy", targetArea: "drop-zone", targetPath: "" })).ok, false);
  // Repo never receives the Git directory or the protected source contract.
  for (const [item, inside] of [["bundle", ".git"], [".vibe64", ""]]) {
    await mkdir(path.join(p.dropZoneRoot, item, inside), { recursive: true });
    await writeFile(path.join(p.dropZoneRoot, item, inside, "config"), "x");
    assert.equal((await call("transfer", { path: item, mode: "copy", targetArea: "repo", targetPath: "" })).statusCode, 403, item);
    await rm(path.join(p.dropZoneRoot, item), { recursive: true });
  }
  assert.deepEqual((await readdir(p.repo)).sort(), [".git", "src"]);
  assert.equal((await call("transfer", { area: "repo", path: ".git", mode: "copy", targetArea: "drop-zone", targetPath: "" })).statusCode, 403);
  // A session from another project never resolves: project two's item reaches its own session, never one that only
  // project one has.
  await stores.get("one").createSession({ sessionId: "session-2", runtimeKind: "genesis" });
  const two = { slug: "two" };
  assert.equal((await project("upload", { area: "backups", path: "x" }, { ...two, options: upload("two x") })).ok, true);
  const send = (targetSessionId) => project("transfer", {
    area: "backups", path: "x", mode: "copy", targetArea: "drop-zone", targetSessionId, targetPath: ""
  }, two);
  assert.equal((await send("session-2")).ok, false);
  assert.deepEqual(await readdir(stores.get("one").paths("session-2").dropZoneRoot).catch(() => []), []);
  assert.equal((await send("session-1")).ok, true);
  assert.equal(await readFile(path.join(paths("two").dropZoneRoot, "x"), "utf8"), "two x");
  assert.deepEqual((await visible(p.dropZoneRoot)).sort(), ["linked", "notes.txt", "to-session"]);
  assert.equal((await call("transfer", { path: "notes.txt", mode: "copy", targetArea: "drop-zone", targetSessionId: "../two-state", targetPath: "" })).ok, false);
  // Project Backups maintenance holds its lock: the transfer reports busy and changes nothing.
  await withProjectBackupsLock(p.stateRoot, async () => {
    const busy = await call("transfer", { path: "notes.txt", mode: "move", targetArea: "backups", targetPath: "" });
    assert.equal(busy.ok, false);
  });
  assert.equal(await readFile(path.join(p.dropZoneRoot, "notes.txt"), "utf8"), "one notes");
  // A copy that fails midway removes everything it staged.
  if (process.getuid?.() !== 0) {
    await mkdir(path.join(p.dropZoneRoot, "partial"));
    await writeFile(path.join(p.dropZoneRoot, "partial", "a.txt"), "a");
    await writeFile(path.join(p.dropZoneRoot, "partial", "b.txt"), "b");
    await chmod(path.join(p.dropZoneRoot, "partial", "b.txt"), 0o000);
    const failed = await call("transfer", { path: "partial", mode: "copy", targetArea: "project-drop-zone", targetPath: "" });
    assert.equal(failed.ok, false);
    const projectZone = path.join(p.stateRoot, "drop-zone");
    assert.deepEqual((await visible(projectZone)).filter((name) => name !== "notes.txt"), []);
    assert.deepEqual(await leftovers(projectZone), []);
    await chmod(path.join(p.dropZoneRoot, "partial", "b.txt"), 0o600);
  }
});

test("HTTP project routes, transfers and inline image previews keep trusted identity and content types", async (t) => {
  const { root, service, paths } = await fixture(t);
  const server = Fastify();
  await server.register(multipart);
  server.addHook("preHandler", async (request) => {
    request.vibe64User = { username: "test", role: request.headers["x-test-role"] || "member" };
  });
  const app = testRouteApp();
  const projectContext = {
    currentPracticeProjectScope: () => null,
    projectsRoot: root,
    async readWorkspaceProject({ slug }) {
      if (!["one", "two"].includes(slug)) throw Object.assign(new Error("Missing project"), { code: "vibe64_project_route_unavailable" });
      return { project: { path: path.join(root, slug) } };
    }
  };
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  actions.register({ contributorId: "source", domain: "source", actions: createSourceEditorActions({ sourceEditor: service }).map((action) => ({
    channels: ["api"], surfaces: ["app"], ...action
  })) });
  registerVibe64ActionContext(actions, { projectContext,
    resolveUser: async ({ request }) => request.vibe64User, authorizeProject: async () => {}
  });
  server.addHook("preHandler", async (request) => {
    request.executeAction = ({ actionId, input, context }) => actions.execute({ actionId, input,
      context: { ...context, channel: "api", surface: "app", requestMeta: { request } }
    });
  });
  registerRoutes(app.http, { sourceEditor: service, routeRelativePath: "vibe64", projectContext });
  for (const route of app.registeredRoutes) server.route({ method: route.method, url: route.path, handler: route.handler, bodyLimit: route.options.bodyLimit });
  await server.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.server.address().port}/api/app/one/vibe64`;
  const projectFiles = `${origin}/project-files`;
  const json = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");
  const data = new FormData();
  data.append("file", new Blob([png]), "pixel.png");
  assert.equal((await fetch(`${projectFiles}/project-drop-zone/upload?path=pixel.png`, { method: "POST", body: data })).status, 200);
  const created = await fetch(`${projectFiles}/backups/file`, json({ path: "readme.txt", text: "hello" }));
  assert.equal(created.status, 200, await created.text());
  assert.equal((await fetch(`${projectFiles}/session/tree`)).status, 403);
  assert.equal((await fetch(`${projectFiles}/session/tree`, { headers: { "x-test-role": "owner" } })).status, 400);
  const conflicts = await (await fetch(`${projectFiles}/backups/conflicts`, json({ path: "", names: ["readme.txt", "other"] }))).json();
  assert.deepEqual(conflicts.existing, ["readme.txt"]);
  const moved = await fetch(`${projectFiles}/project-drop-zone/transfer`, json({ path: "pixel.png", mode: "move", targetArea: "backups", targetPath: "" }));
  assert.equal(moved.status, 200, await moved.text());
  const inline = await fetch(`${projectFiles}/backups/download?path=pixel.png&inline=1`);
  assert.equal(inline.headers.get("content-type"), "image/png");
  assert.equal(inline.headers.get("content-disposition"), "inline");
  assert.match(inline.headers.get("content-security-policy"), /sandbox/u);
  assert.deepEqual(Buffer.from(await inline.arrayBuffer()), png);
  await writeFile(path.join(paths().stateRoot, "backups", "logo.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>");
  const svg = await fetch(`${projectFiles}/backups/download?path=logo.svg&inline=1`);
  assert.equal(svg.headers.get("content-type"), "image/svg+xml");
  assert.match(svg.headers.get("content-security-policy"), /script-src 'none'|default-src 'none'/u);
  assert.match(svg.headers.get("content-security-policy"), /sandbox/u);
  const text = await fetch(`${projectFiles}/backups/download?path=readme.txt&inline=1`);
  assert.equal(text.headers.get("content-type"), "application/octet-stream");
  assert.match(text.headers.get("content-disposition"), /^attachment;/u);
  const repoImage = await fetch(`${origin}/sessions/session-1/source-editor/download?path=src/app.js&inline=1`);
  assert.match(repoImage.headers.get("content-disposition"), /^attachment;/u);
  // The session route reaches project areas as destinations with the same rules.
  const sessionFiles = `${origin}/sessions/session-1/files`;
  const copied = await fetch(`${sessionFiles}/repo/transfer`, json({ path: "src/app.js", mode: "copy", targetArea: "project-drop-zone", targetPath: "" }));
  assert.equal(copied.status, 200, await copied.text());
  const repoUpload = await fetch(`${sessionFiles}/repo/upload?path=src/pixel.png`, { method: "POST", body: data });
  assert.equal(repoUpload.status, 200, await repoUpload.text());
  assert.deepEqual(await readFile(path.join(paths().repo, "src", "pixel.png")), png);
  const spoofed = await fetch(`${sessionFiles}/session/transfer?vibe64User[role]=owner`, json({ path: "private.txt", mode: "copy", targetArea: "drop-zone", targetPath: "" }));
  assert.equal(spoofed.status, 403);
});

// Swaps <dir>/sub between a real folder and a link to <target> until killed,
// as an agent racing a Files copy could.
const SWAP_FOLDER_FOR_LINK = `
import { renameSync, symlinkSync, unlinkSync } from "node:fs";
import path from "node:path";

const [dir, target] = process.argv.slice(1);
const sub = path.join(dir, "sub");
const real = path.join(dir, "sub.real");
for (;;) {
  try {
    renameSync(sub, real);
    symlinkSync(target, sub);
    for (let spin = 0; spin < 200000; spin += 1);
    unlinkSync(sub);
    renameSync(real, sub);
    for (let spin = 0; spin < 200000; spin += 1);
  } catch { /* keep racing */ }
}`;

test("a folder swapped for a link mid-copy never pulls in files from outside the area", { timeout: 60_000 }, async (t) => {
  const { call, paths } = await fixture(t);
  const p = paths();
  const bait = path.join(p.dropZoneRoot, "bait");
  await mkdir(path.join(bait, "sub"), { recursive: true });
  await writeFile(path.join(bait, "sub", "private.txt"), "decoy");
  assert.equal((await call("file", { area: "session", path: "private.txt" })).statusCode, 403);
  const racer = spawn(process.execPath, ["--input-type=module", "-e", SWAP_FOLDER_FOR_LINK, bait, p.sessionRoot], { stdio: "ignore" });
  const exited = new Promise((resolve) => racer.once("exit", resolve));
  const projectZone = path.join(p.stateRoot, "drop-zone");
  const leaked = [];
  try {
    const deadline = Date.now() + 4000;
    for (let attempt = 0; attempt < 3000 && Date.now() < deadline && !leaked.length; attempt += 1) {
      const result = await call("transfer", { path: "bait", mode: "copy", targetArea: "project-drop-zone", targetPath: "", conflict: "keep-both" });
      if (!result.ok) continue;
      const copied = await readFile(path.join(projectZone, result.path, "sub", "private.txt"), "utf8").catch(() => "");
      if (copied === "one private") leaked.push(result.path);
    }
  } finally {
    racer.kill("SIGKILL");
    await exited;
  }
  assert.deepEqual(leaked, []);
  assert.deepEqual(await leftovers(projectZone), []);
});

test("Replace refuses to delete the item's own source or a folder holding it", async (t) => {
  const { call, paths } = await fixture(t);
  const p = paths();
  await mkdir(path.join(p.dropZoneRoot, "docs", "sub", "docs"), { recursive: true });
  await writeFile(path.join(p.dropZoneRoot, "docs", "sub", "docs", "a.txt"), "a");
  await writeFile(path.join(p.dropZoneRoot, "docs", "keep.txt"), "unrelated work");
  await mkdir(path.join(p.repo, "src", "src"));
  await writeFile(path.join(p.repo, "src", "src", "x.js"), "x");
  for (const [area, source] of [["drop-zone", "docs/sub/docs"], ["repo", "src/src"]]) {
    for (const mode of ["copy", "move"]) {
      const refused = await call("transfer", { area, path: source, mode, targetArea: area, targetPath: "", conflict: "replace" });
      assert.equal(refused.statusCode, 400, `${area} ${mode}`);
      assert.equal(refused.code, "vibe64_files_replace_own_item");
    }
  }
  assert.equal(await readFile(path.join(p.dropZoneRoot, "docs", "sub", "docs", "a.txt"), "utf8"), "a");
  assert.equal(await readFile(path.join(p.dropZoneRoot, "docs", "keep.txt"), "utf8"), "unrelated work");
  assert.equal(await readFile(path.join(p.repo, "src", "src", "x.js"), "utf8"), "x");
  assert.equal(await readFile(path.join(p.repo, "src", "app.js"), "utf8"), "one app");
});

test("an item Replace has published is never reported failed when the replaced item cannot be cleared away", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-place-incoming-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "incoming"));
  await mkdir(path.join(root, "docs"));
  await writeFile(path.join(root, "docs", "old.txt"), "old");
  // The replaced item is set aside through the held incoming folder, but clearing it away goes by a path through a
  // link, which removal refuses as it refuses a folder another identity keeps (what agents running as the session
  // leave in a Drop Zone).
  await symlink("incoming", path.join(root, "linked"));
  const context = { sourceRoot: root, incoming: "linked" };
  await withAreaFolder({ sourceRoot: root }, "incoming", async (incoming) => {
    const staged = incomingItem(incoming);
    await mkdir(staged);
    await writeFile(path.join(staged, "new.txt"), "new");
    await withAreaFolder({ sourceRoot: root }, "", (destination) => placeIncoming(
      context, incoming, staged, destination.at("docs"), { replace: true, directory: true }
    ));
  });
  assert.deepEqual(await readdir(path.join(root, "docs")), ["new.txt"]);
  const waiting = await readdir(path.join(root, "incoming"));
  assert.equal(waiting.length, 1, "the replaced item waits in the incoming folder for its sweep");
  assert.deepEqual(await readdir(path.join(root, "incoming", waiting[0])), ["old.txt"]);
});

test("Replace into Repo never deletes a folder holding protected content", async (t) => {
  const { call, paths } = await fixture(t);
  const p = paths();
  await mkdir(path.join(p.repo, "src", "lib", ".git"));
  await writeFile(path.join(p.repo, "src", "lib", ".git", "HEAD"), "ref: refs/heads/main\n");
  await mkdir(path.join(p.dropZoneRoot, "lib"));
  await writeFile(path.join(p.dropZoneRoot, "lib", "new.js"), "new");
  const refused = await call("transfer", { path: "lib", mode: "copy", targetArea: "repo", targetPath: "src", conflict: "replace" });
  assert.equal(refused.statusCode, 403);
  assert.equal(refused.code, "vibe64_files_protected_transfer");
  assert.equal(await readFile(path.join(p.repo, "src", "lib", ".git", "HEAD"), "utf8"), "ref: refs/heads/main\n");
  assert.equal(await readFile(path.join(p.repo, "src", "lib", "util.js"), "utf8"), "one util");
  assert.deepEqual(await leftovers(p.repoIncoming), []);
});

test("a folder moved into Project Backups starts its 14 days at the move, keeping modification times", async (t) => {
  const { root, call, project, paths } = await fixture(t);
  const p = paths();
  await mkdir(path.join(p.dropZoneRoot, "folder"));
  await writeFile(path.join(p.dropZoneRoot, "folder", "inside.txt"), "inside");
  const before = await lstat(path.join(p.dropZoneRoot, "folder", "inside.txt"));
  // The move comes measurably after the file's last change, past the check's 50 ms allowance, so 14 days counted from
  // that change would end visibly before 14 days from the move.
  await waitForFileClock(root, Math.max(before.mtimeMs, before.ctimeMs), 100);
  const moveTime = Date.now();
  assert.equal((await call("transfer", { path: "folder", mode: "move", targetArea: "backups", targetPath: "" })).ok, true);
  const backups = path.join(p.stateRoot, "backups");
  const inside = await lstat(path.join(backups, "folder", "inside.txt"));
  assert.equal(inside.ino, before.ino, "moved by rename, not copied");
  assert.ok(Math.abs(inside.mtimeMs - before.mtimeMs) < 1, "modification time kept");
  const listed = (await project("tree", { area: "backups", path: "folder" })).tree.children[0];
  assert.ok(Date.parse(listed.expiresAt) >= moveTime + BACKUP_RETENTION_MS - 50, listed.expiresAt);
  await maintainProjectBackups({ stateRoot: p.stateRoot, now: moveTime + BACKUP_RETENTION_MS - 60 });
  assert.equal(await readFile(path.join(backups, "folder", "inside.txt"), "utf8"), "inside");
});

test("Project Dropzone is created for agents, refuses a file in its place, and takes a lock like Backups", async (t) => {
  const { project, paths, stores } = await fixture(t);
  const p = paths();
  await writeFile(p.projectDropZoneRoot, "what `cp report.pdf \"$VIBE64_PROJECT_DROP_ZONE\"` makes");
  for (const [operation, options] of [["tree", {}], ["upload", { options: upload("x") }]]) {
    const refused = await project(operation, { area: "project-drop-zone", path: operation === "upload" ? "x.txt" : "" }, options);
    assert.equal(refused.statusCode, 409, operation);
    assert.equal(refused.code, "vibe64_files_area_not_folder");
  }
  // Preparing for an agent leaves a file at either path alone and prepares the other.
  await writeFile(p.projectBackupsRoot, "an older agent's copy");
  await stores.get("one").prepareProjectFileAreas();
  assert.equal(await readFile(p.projectDropZoneRoot, "utf8"), "what `cp report.pdf \"$VIBE64_PROJECT_DROP_ZONE\"` makes");
  assert.equal(await readFile(p.projectBackupsRoot, "utf8"), "an older agent's copy");
  await rm(p.projectBackupsRoot);
  await stores.get("one").prepareProjectFileAreas();
  assert.ok((await lstat(p.projectBackupsRoot)).isDirectory());
  await rm(p.projectDropZoneRoot);
  await stores.get("one").prepareProjectFileAreas();
  for (const root of [p.projectDropZoneRoot, p.projectBackupsRoot]) assert.ok((await lstat(root)).isDirectory(), root);
  await withProjectDropZoneLock(p.stateRoot, async () => {
    const busy = await project("upload", { area: "project-drop-zone", path: "busy.txt" }, { options: upload("busy") });
    assert.equal(busy.statusCode, 409);
    assert.equal(busy.code, "project_drop_zone_busy");
    assert.equal((await project("mkdir", { area: "project-drop-zone", path: "later" })).code, "project_drop_zone_busy");
  });
  assert.deepEqual(await visible(p.projectDropZoneRoot), []);
  assert.deepEqual(await leftovers(p.projectDropZoneRoot), []);
});

test("each area stages in its own hidden folder; its next write clears only items abandoned there over a week ago", async (t) => {
  const { root, call, project, paths } = await fixture(t);
  const p = paths();
  const projectZone = path.join(p.stateRoot, "drop-zone");
  const incomingFolders = [p.repoIncoming, path.join(p.dropZoneRoot, INCOMING), path.join(projectZone, INCOMING)];
  for (const folder of incomingFolders) await mkdir(path.join(folder, "old"), { recursive: true });
  // A person's or agent's own item that merely looks like a staged one.
  await writeFile(path.join(p.dropZoneRoot, ".vibe64-incoming-mine"), "mine");
  // The recent items are stamped well after every old one, so the moment between them separates the two.
  const olds = await Promise.all(incomingFolders.map((folder) => lstat(path.join(folder, "old"))));
  await waitForFileClock(root, Math.max(...olds.map((old) => old.ctimeMs)), 50);
  for (const folder of incomingFolders) await writeFile(path.join(folder, "recent"), "recent");
  const old = await lstat(path.join(p.repoIncoming, "old"));
  const recent = await lstat(path.join(p.repoIncoming, "recent"));
  t.mock.timers.enable({ apis: ["Date"], now: Math.round((old.ctimeMs + recent.ctimeMs) / 2) + 7 * 24 * 60 * 60 * 1000 });
  assert.equal((await call("upload", { area: "repo", path: "fresh.txt" }, { options: upload("fresh") })).ok, true);
  assert.equal((await call("mkdir", { path: "fresh" })).ok, true);
  assert.equal((await project("mkdir", { area: "project-drop-zone", path: "fresh" })).ok, true);
  t.mock.timers.reset();
  for (const folder of incomingFolders) assert.deepEqual(await readdir(folder), ["recent"], folder);
  assert.equal(await readFile(path.join(p.dropZoneRoot, ".vibe64-incoming-mine"), "utf8"), "mine");
  // Files hides the incoming folder and never lets anyone use its name.
  const listed = (await call("tree", { path: "" })).tree.children.map((entry) => entry.name);
  assert.ok(listed.includes(".vibe64-incoming-mine") && !listed.includes(INCOMING), listed.join(", "));
  for (const [operation, input, options] of [
    ["upload", { path: `${INCOMING}/x.txt` }, { options: upload("x") }],
    ["mkdir", { path: INCOMING }],
    ["create", { path: `${INCOMING}/x.txt`, text: "x" }],
    ["rename", { path: "fresh", destination: INCOMING }],
    ["delete", { path: INCOMING }],
    ["tree", { path: INCOMING }],
    ["file", { path: `${INCOMING}/recent` }],
    ["transfer", { path: "notes.txt", mode: "copy", targetArea: "drop-zone", targetPath: INCOMING }]
  ]) {
    assert.equal((await call(operation, input, options)).statusCode, 403, operation);
  }
  assert.deepEqual(await readdir(path.join(p.dropZoneRoot, INCOMING)), ["recent"]);
});

test("an abandoned item the sweep cannot remove never stops the area's writes", {
  skip: typeof process.getuid === "function" && process.getuid() === 0 && "root removes an unreadable folder anyway"
}, async (t) => {
  const { root, call, paths } = await fixture(t);
  const incoming = path.join(paths().dropZoneRoot, INCOMING);
  // What Replace leaves for the sweep when another identity's files keep it: a folder this account cannot open,
  // beside an ordinary abandoned item.
  await mkdir(path.join(incoming, "kept"), { recursive: true });
  await mkdir(path.join(incoming, "abandoned"));
  await chmod(path.join(incoming, "kept"), 0o000);
  try {
    // A week later, by a moment that leaves what this test's writes stage too recent to sweep.
    const abandonedAt = Math.max(...await Promise.all(["kept", "abandoned"].map(async (name) => (await lstat(path.join(incoming, name))).ctimeMs)));
    await waitForFileClock(root, abandonedAt, 50);
    t.mock.timers.enable({ apis: ["Date"], now: Math.round(abandonedAt + 25) + 7 * 24 * 60 * 60 * 1000 });
    assert.equal((await call("mkdir", { path: "fresh" })).ok, true);
    assert.equal((await call("upload", { path: "fresh.txt" }, { options: upload("fresh") })).ok, true);
    t.mock.timers.reset();
    assert.deepEqual(await readdir(incoming), ["kept"]);
    assert.deepEqual((await visible(paths().dropZoneRoot)).sort(), ["fresh", "fresh.txt", "notes.txt"]);
  } finally {
    await chmod(path.join(incoming, "kept"), 0o700);
  }
});

test("a incoming folder that is not a folder of the area is never written through", async (t) => {
  const { call, paths } = await fixture(t);
  const p = paths();
  const before = (await readdir(p.sessionRoot)).sort();
  await symlink(p.sessionRoot, path.join(p.dropZoneRoot, INCOMING));
  await symlink(p.sessionRoot, p.repoIncoming);
  for (const [area, target, folder] of [["drop-zone", "in.txt", ""], ["repo", "src/in.txt", "src"]]) {
    const refused = await call("upload", { area, path: target }, { options: upload("diverted?") });
    assert.equal(refused.statusCode, 409, area);
    assert.equal(refused.code, "vibe64_files_incoming_unavailable");
    const copied = await call("transfer", { path: "notes.txt", mode: "copy", targetArea: area, targetPath: folder, conflict: "keep-both" });
    assert.equal(copied.code, "vibe64_files_incoming_unavailable", area);
  }
  assert.deepEqual((await readdir(p.sessionRoot)).sort(), before);
});

test("one move or copy carries at most 2 GiB; a move on one filesystem renames whatever its size", async (t) => {
  const { call, paths } = await fixture(t);
  const p = paths();
  const large = await open(path.join(p.dropZoneRoot, "large.bin"), "w");
  await large.truncate(2 * 1024 ** 3 + 1);
  await large.close();
  const refused = await call("transfer", { path: "large.bin", mode: "copy", targetArea: "project-drop-zone", targetPath: "" });
  assert.equal(refused.statusCode, 413);
  assert.equal(refused.code, "vibe64_files_transfer_too_large");
  const projectZone = path.join(p.stateRoot, "drop-zone");
  assert.deepEqual(await visible(projectZone), []);
  assert.deepEqual(await leftovers(projectZone), []);
  assert.equal((await call("transfer", { path: "large.bin", mode: "move", targetArea: "project-drop-zone", targetPath: "" })).ok, true);
  assert.equal((await lstat(path.join(projectZone, "large.bin"))).size, 2 * 1024 ** 3 + 1);
});

test("a move across filesystems copies, then removes exactly what it copied", async (t) => {
  const other = await lstat("/dev/shm").catch(() => null);
  if (!other?.isDirectory() || other.dev === (await lstat(tmpdir())).dev) {
    t.skip("No second filesystem at /dev/shm.");
    return;
  }
  const { call, paths } = await fixture(t, { sourcesBase: "/dev/shm" });
  const p = paths();
  await mkdir(path.join(p.dropZoneRoot, "kit", "deep"), { recursive: true });
  await writeFile(path.join(p.dropZoneRoot, "kit", "deep", "a.txt"), "a");
  await writeFile(path.join(p.dropZoneRoot, "kit", "b.txt"), "b");
  const moved = await call("transfer", { path: "kit", mode: "move", targetArea: "repo", targetPath: "src" });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.equal(await readFile(path.join(p.repo, "src", "kit", "deep", "a.txt"), "utf8"), "a");
  assert.equal(await readFile(path.join(p.repo, "src", "kit", "b.txt"), "utf8"), "b");
  await assert.rejects(lstat(path.join(p.dropZoneRoot, "kit")), { code: "ENOENT" });
  assert.deepEqual(await leftovers(p.dropZoneRoot), []);
  assert.deepEqual(await leftovers(p.repoIncoming), []);
});

test("a cross-filesystem move never removes a file that changed while it was copied", async (t) => {
  const other = await lstat("/dev/shm").catch(() => null);
  if (!other?.isDirectory() || other.dev === (await lstat(tmpdir())).dev) {
    t.skip("No second filesystem at /dev/shm.");
    return;
  }
  const { call, paths } = await fixture(t, { sourcesBase: "/dev/shm" });
  const p = paths();
  const size = 128 * 1024 ** 2;
  const source = path.join(p.dropZoneRoot, "big.bin");
  const created = await open(source, "w");
  await created.truncate(size);
  await created.close();
  const moving = call("transfer", { path: "big.bin", mode: "move", targetArea: "repo", targetPath: "src" });
  await waitFor(async () => (await readdir(p.repoIncoming).catch(() => [])).length > 0);
  await appendFile(source, "appended");
  const result = await moving;
  // Whether the change landed during or just after the copy, the original stays.
  assert.equal((await lstat(source)).size, size + 8, JSON.stringify(result));
  if (!result.ok) {
    assert.equal(result.code, "vibe64_files_item_changed");
    await assert.rejects(lstat(path.join(p.repo, "src", "big.bin")), { code: "ENOENT" });
  }
  assert.deepEqual(await readdir(p.repoIncoming), []);
});
