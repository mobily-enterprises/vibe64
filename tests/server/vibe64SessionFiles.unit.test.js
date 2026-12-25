import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { request as httpRequest } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { promisify } from "node:util";
import Fastify from "fastify";
import multipart from "@fastify/multipart";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { currentProjectRequestContext, runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { createService } from "../../packages/vibe64-source-editor/src/server/service.js";
import { VIBE64_UPLOAD_BODY_LIMIT_BYTES, VIBE64_UPLOAD_MAX_BYTES } from "@local/vibe64-core/shared";
import { registerRoutes } from "../../packages/vibe64-source-editor/src/server/registerRoutes.js";
import { createSourceEditorActions } from "../../packages/vibe64-source-editor/src/server/sourceEditorActions.js";
import { configureEditor } from "./editorOwnerContext.js";
import { testRouteApp } from "./vibe64RouteTestHelpers.js";
import { swapFolderAfterLookup } from "./swapBeforeOpening.js";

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

const exec = promisify(execFile);
// The upload limit the HTTP test sets (the product's is 500 MiB, which the default-limit test below proves): small, so the
// boundary and the byte past it cost KiB, not hundreds of MiB (above the 64 KiB an interrupted upload sends).
const TEST_UPLOAD_MAX_BYTES = 128 * 1024;
async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-file-areas-"));
  const stores = new Map();
  for (const slug of ["one", "two"]) {
    const projectRoot = path.join(root, slug);
    await mkdir(projectRoot);
    const store = createVibe64SessionStore({ projectContextRoot: projectRoot, projectRuntimeRoot: path.join(root, `${slug}-state`) });
    await store.createSession({ sessionId: "shared-id", runtimeKind: "genesis" });
    await store.createSession({ sessionId: `${slug}-only`, runtimeKind: "genesis" });
    await writeFile(path.join(store.paths("shared-id").sessionRoot, "private.txt"), `${slug} private`);
    await writeFile(path.join(store.paths("shared-id").dropZoneRoot, "shared.txt"), `${slug} exchange`);
    stores.set(slug, store);
  }
  const service = createService({ logger: console, project: { async createRuntime() {
    const store = stores.get(currentProjectRequestContext().slug);
    return { store, getSession: store.readSession, getSessionWithoutSource: store.readSession };
  }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } } });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  const call = (operation, input = {}, role = "owner", slug = "one", options) => runWithProjectRequestContext({
    slug, targetRoot: path.join(root, slug), vibe64User: { username: role, role }
  }, () => service[AREA_METHODS[operation]]({ sessionId: "shared-id", area: "drop-zone", ...input }, options));
  return { root, stores, service, call };
}

test("one Files boundary enforces project/session/area access for every operation", async (t) => {
  const { call, service } = await fixture(t);
  assert.equal((await service.readFileAreas({ sessionId: "shared-id" })).statusCode, 403);
  assert.deepEqual((await call("areas", {}, "member")).areas, ["repo", "drop-zone"]);
  assert.deepEqual((await call("areas")).areas, ["repo", "drop-zone", "session"]);
  for (const operation of ["tree", "file", "download", "archive", "save", "upload", "rename", "delete", "mkdir"]) {
    const input = { area: "session", path: "private.txt", vibe64User: { role: "owner" }, root: "/", sourceRoot: "/" };
    assert.equal((await call(operation, input, "member")).statusCode, 403, operation);
  }
  for (const operation of ["save", "upload", "rename", "delete", "mkdir"]) {
    assert.equal((await call(operation, { area: "session", path: "drop-zone/shared.txt" })).statusCode, 403, operation);
  }
  assert.equal((await call("file", { area: "session", path: "private.txt" })).file.text, "one private");
  assert.equal((await call("file", { path: "shared.txt" }, "member", "two")).file.text, "two exchange");
  assert.equal((await call("tree", { sessionId: "two-only" }, "member")).ok, false);
  assert.equal((await call("tree", { sessionId: "../two-state" })).ok, false);
  assert.equal((await call("tree", { area: "/session" })).statusCode, 404);
  assert.equal((await call("save", { area: "repo" })).statusCode, 404);
});

test("on a host with people, a project request with no signed-in person never opens the owner's Session area", async (t) => {
  const { root, service } = await fixture(t);
  const nobody = (operation, input = {}) => runWithProjectRequestContext({ slug: "one", targetRoot: path.join(root, "one"), vibe64User: null },
    () => service[AREA_METHODS[operation]]({ sessionId: "shared-id", area: "session", ...input }));
  configureEditor(root, { standalone: false });
  assert.deepEqual((await nobody("areas")).areas, ["repo", "drop-zone"]);
  for (const operation of ["tree", "file", "download", "archive"]) {
    const response = await nobody(operation, { path: "private.txt" });
    assert.equal(response.statusCode, 403, operation);
    assert.equal(JSON.stringify(response).includes("one private"), false, operation);
  }
  // The standalone editor's one person has no signed-in user and owns its Session area.
  configureEditor(root, { standalone: true });
  assert.deepEqual((await nobody("areas")).areas, ["repo", "drop-zone", "session"]);
  assert.equal((await nobody("file", { path: "private.txt" })).file.text, "one private");
});

test("Drop Zone navigation, uploads, edits and deletes cannot escape their root", async (t) => {
  const { root, stores, call } = await fixture(t);
  const zone = stores.get("one").paths("shared-id").dropZoneRoot;
  await symlink(path.dirname(zone), path.join(zone, "escape"));
  for (const target of ["../private.txt", "/etc/passwd", "escape/private.txt", "C:\\private.txt"]) {
    for (const operation of ["file", "download", "delete", "mkdir"]) {
      assert.equal((await call(operation, { path: target }, "member")).ok, false, `${operation}: ${target}`);
    }
  }
  assert.equal((await call("rename", { path: "shared.txt", destination: "../leaked.txt" }, "member")).ok, false);
  assert.equal((await call("mkdir", { path: "nested" }, "member")).ok, true);
  const bytes = Buffer.from([0, 255, 2, 3]);
  const readUpload = async function* () { yield { type: "file", fieldname: "file", file: Readable.from([bytes]) }; };
  assert.equal((await call("upload", { path: "nested/file.bin" }, "member", "one", { readUpload })).ok, true);
  const download = await call("download", { path: "nested/file.bin" }, "member");
  assert.deepEqual(await download.fileHandle.readFile(), bytes);
  await download.fileHandle.close();
  assert.equal((await call("upload", { path: "nested/file.bin" }, "member", "one", { readUpload })).ok, false);
  assert.equal((await call("rename", { path: "nested/file.bin", destination: "nested/renamed.bin" }, "member")).ok, true);
  const file = (await call("file", { path: "shared.txt" }, "member")).file;
  assert.equal((await call("save", { path: file.path, baseHash: file.hash, text: "changed" }, "member")).ok, true);
  assert.equal((await call("save", { path: file.path, baseHash: file.hash, text: "stale" }, "member")).ok, false);
  assert.equal((await call("delete", { path: "nested" }, "member")).ok, true);
  assert.equal((await call("delete", { path: "" }, "member")).ok, false);
  assert.equal(await readFile(path.join(root, "one-state/sessions/active/shared-id/private.txt"), "utf8"), "one private");
  // Uploads leave only Files' hidden incoming folder, empty, beside what they published.
  assert.deepEqual((await readdir(zone)).sort(), [".vibe64-incoming", "escape", "shared.txt"]);
  assert.deepEqual(await readdir(path.join(zone, ".vibe64-incoming")), []);
  await rm(zone, { recursive: true });
  await symlink(path.dirname(zone), zone);
  assert.equal((await call("file", { path: "private.txt" }, "member")).statusCode, 403);
});

// Files checks a path's folders for links, then deletes, renames or makes it: a folder swapped for a link right
// after the last check must not carry the change to a place outside the area (the editor's own state).
for (const { operation, input, lookup, outcome } of [
  { operation: "delete", input: { path: "sub/victim.txt" }, lookup: "sub/victim.txt",
    outcome: async (outside) => assert.equal(await readFile(path.join(outside, "victim.txt"), "utf8"), "SECRET") },
  { operation: "rename", input: { path: "sub/victim.txt", destination: "sub/moved.txt" }, lookup: "sub/moved.txt",
    outcome: async (outside) => assert.deepEqual((await readdir(outside)).sort(), ["victim.txt"]) },
  { operation: "mkdir", input: { path: "sub/made" }, lookup: "sub/made",
    outcome: async (outside) => assert.deepEqual((await readdir(outside)).sort(), ["victim.txt"]) }
]) {
  test(`a Drop Zone folder swapped for a link after Files checks it does not carry a ${operation} outside the area`, async (t) => {
    const { root, stores, call } = await fixture(t);
    const zone = stores.get("one").paths("shared-id").dropZoneRoot;
    const outside = path.join(root, "editor-private");
    await mkdir(outside);
    await writeFile(path.join(outside, "victim.txt"), "SECRET");
    await mkdir(path.join(zone, "sub"));
    await writeFile(path.join(zone, "sub", "victim.txt"), "the zone's own");
    const swapped = swapFolderAfterLookup(t, {
      lookup: path.join(zone, lookup), folder: path.join(zone, "sub"), target: outside, aside: path.join(root, "sub-aside")
    });
    await call(operation, input, "member");
    assert.equal(swapped(), true);
    await outcome(outside);
  });
}

test("archival preserves Drop Zone on failure, removes it on success, and keeps the archive clean", async (t) => {
  const { stores, call } = await fixture(t);
  const store = stores.get("one");
  const paths = store.paths("shared-id");
  await store.writeMetadataValue("shared-id", "session_closing_reason", "closing");
  assert.equal((await call("delete", { path: "shared.txt" }, "member")).statusCode, 409);
  assert.equal((await call("file", { path: "shared.txt" }, "member")).file.text, "one exchange");
  await store.writeStatus("shared-id", "archived");
  // A regular file where the incoming folder must be makes publication fail.
  const archiveStage = path.join(paths.archivedSessionsRoot, ".packing");
  await mkdir(paths.archivedSessionsRoot, { recursive: true });
  await writeFile(archiveStage, "blocked");
  await assert.rejects(store.publishSessionArchive("shared-id"));
  const closingZone = path.join(paths.closingSessionsRoot, "shared-id/drop-zone");
  assert.equal(await readFile(path.join(closingZone, "shared.txt"), "utf8"), "one exchange");
  await rm(archiveStage);
  await store.publishSessionArchive("shared-id");
  await assert.rejects(readFile(path.join(closingZone, "shared.txt")), { code: "ENOENT" });
  const listing = (await exec("tar", ["-tzf", path.join(paths.archivedSessionsRoot, "shared-id.tar.gz")])).stdout;
  assert.ok(!listing.includes("drop-zone"));
  assert.ok(listing.includes("private.txt"));
  assert.equal((await call("tree", {}, "member")).expired, true);
  const archive = await call("archive", { area: "session" });
  assert.equal(archive.ok, true);
  assert.deepEqual(await archive.fileHandle.readFile(), await readFile(path.join(paths.archivedSessionsRoot, "shared-id.tar.gz")));
  await archive.fileHandle.close();
  assert.equal((await call("file", { area: "session", path: "private.txt" })).file.text, "one private");
  assert.deepEqual(await readdir(path.join(paths.sessionsRoot, ".archive-read")), []);
});

test("HTTP Files routes retain trusted identity and stream binary uploads/downloads", async (t) => {
  const { root, stores, service } = await fixture(t);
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
  registerRoutes(app.http, { sourceEditor: service, routeRelativePath: "vibe64", projectContext, uploadMaxBytes: TEST_UPLOAD_MAX_BYTES });
  for (const route of app.registeredRoutes) server.route({ method: route.method, url: route.path, handler: route.handler, bodyLimit: route.options.bodyLimit });
  await server.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.server.address().port}/api/app/one/vibe64/sessions/shared-id/files`;
  const spoofed = await fetch(`${base}/session/file?path=private.txt&vibe64User[role]=owner`);
  assert.equal(spoofed.status, 403, await spoofed.text());
  assert.equal((await fetch(`${base}/session/file?path=private.txt`, { headers: { "x-test-role": "owner" } })).status, 200);
  const data = new FormData();
  const bytes = new Uint8Array([0, 251, 128, 10]);
  data.append("file", new Blob([bytes]), "file.bin");
  const uploaded = await fetch(`${base}/drop-zone/upload?path=file.bin`, { method: "POST", body: data, signal: AbortSignal.timeout(5000) });
  assert.equal(uploaded.status, 200, await uploaded.text());
  const downloaded = await fetch(`${base}/drop-zone/download?path=file.bin`);
  assert.equal(downloaded.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(new Uint8Array(await downloaded.arrayBuffer()), bytes);
  for (const invalidPart of ["field-after", "field-before", "second-file"]) {
    const extra = new FormData();
    if (invalidPart === "field-before") extra.append("spoof", "owner");
    extra.append("file", new Blob([bytes]), "file.bin");
    if (invalidPart === "field-after") extra.append("spoof", "owner");
    if (invalidPart === "second-file") extra.append("file", new Blob([bytes]), "second.bin");
    const rejected = await fetch(`${base}/drop-zone/upload?path=${invalidPart}.bin`, {
      method: "POST", body: extra, signal: AbortSignal.timeout(5000)
    });
    assert.ok(rejected.status >= 400, invalidPart);
    assert.ok((await fetch(`${base}/drop-zone/download?path=${invalidPart}.bin`)).status >= 400, invalidPart);
  }
  const dropZone = stores.get("one").paths("shared-id").dropZoneRoot;
  assert.deepEqual((await readdir(dropZone)).sort(), [".vibe64-incoming", "file.bin", "shared.txt"]);
  assert.deepEqual(await readdir(path.join(dropZone, ".vibe64-incoming")), []);
  // A real peer disconnect must release the writer, not leave an incomplete
  // multipart stream holding the session mutation lock indefinitely.
  const interrupted = httpRequest(`${base}/drop-zone/upload?path=interrupted.bin`, {
    method: "POST", headers: { "content-type": "multipart/form-data; boundary=interrupted-upload" }
  });
  interrupted.on("error", () => {});
  interrupted.write('--interrupted-upload\r\nContent-Disposition: form-data; name="file"; filename="interrupted.bin"\r\nContent-Type: application/octet-stream\r\n\r\n');
  interrupted.write(Buffer.alloc(64 * 1024, 0x33));
  const stagedFiles = async () => readdir(path.join(dropZone, ".vibe64-incoming"));
  for (let attempt = 0; attempt < 100 && !(await stagedFiles()).length; attempt++) await delay(10);
  assert.equal((await stagedFiles()).length, 1, "interrupted upload reached its incoming writer");
  interrupted.destroy();
  for (let attempt = 0; attempt < 100 && (await stagedFiles()).length; attempt++) await delay(10);
  assert.deepEqual(await stagedFiles(), [], "peer disconnect removes incomplete upload");
  assert.ok(!(await readdir(dropZone)).includes("interrupted.bin"));
  // Exercise the real HTTP parser and streaming writer at the limit this test set: the limit's own bytes are taken, and
  // the next byte rejects and removes the staged file.
  const chunk = Buffer.alloc(1024, 0x5a);
  const boundary = "vibe64-upload-limit-proof";
  for (const extra of [false, true]) {
    const name = extra ? "oversized.bin" : "boundary.bin";
    const body = Readable.from((function* () {
      yield `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
      for (let i = 0; i < TEST_UPLOAD_MAX_BYTES / chunk.length; i++) yield chunk;
      if (extra) yield Buffer.from([1]);
      yield `\r\n--${boundary}--\r\n`;
    })());
    const reply = await fetch(`${base}/drop-zone/upload?path=${name}`, {
      method: "POST", headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body, duplex: "half", signal: AbortSignal.timeout(5000)
    });
    assert.equal(reply.status, extra ? 413 : 200, await reply.text());
    if (extra) {
      assert.ok((await fetch(`${base}/drop-zone/download?path=${name}`)).status >= 400);
    } else {
      const download = await fetch(`${base}/drop-zone/download?path=${name}`);
      let received = 0;
      for await (const bytes of download.body) {
        received += bytes.length;
        assert.ok(bytes.every(value => value === 0x5a));
      }
      assert.equal(received, TEST_UPLOAD_MAX_BYTES);
    }
    assert.deepEqual(await stagedFiles(), [], name);
  }

});

test("upload routes take the product's upload limit unless a test sets another", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-upload-default-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const projectContext = {
    currentPracticeProjectScope: () => null,
    projectsRoot: root,
    async readWorkspaceProject() { return { project: { path: path.join(root, "one") } }; }
  };
  const app = testRouteApp();
  registerRoutes(app.http, { localhostCheckBypassed: true, projectContext, sourceEditor: {} });
  const server = Fastify();
  let limits = null;
  server.addHook("preHandler", async (request) => {
    request.vibe64User = { username: "test", role: "member" };
    request.parts = (options) => { limits = options.limits; return (async function* () {})(); };
    request.executeAction = async ({ context }) => {
      context.sourceEditorUpload.readUpload();
      return { ok: true };
    };
  });
  const uploads = app.registeredRoutes.filter((route) => route.method === "POST" && route.path.endsWith("files/:area/upload"));
  assert.equal(uploads.length, 2, "a session's and the project's upload routes");
  for (const route of uploads) {
    assert.equal(route.options.bodyLimit, VIBE64_UPLOAD_BODY_LIMIT_BYTES);
    server.route({ method: route.method, url: route.path, handler: route.handler, bodyLimit: route.options.bodyLimit });
  }
  await server.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.server.address().port}/api/app/one/vibe64`;
  for (const url of [`${base}/sessions/s/files/drop-zone/upload`, `${base}/project-files/drop-zone/upload`]) {
    limits = null;
    assert.equal((await fetch(url, { method: "POST", signal: AbortSignal.timeout(5000) })).status, 200, url);
    assert.deepEqual(limits, { files: 1, fields: 0, parts: 1, fileSize: VIBE64_UPLOAD_MAX_BYTES }, url);
  }
});

// An upload streams into the Drop Zone without the session's lease and takes it only to publish
// (vibe64FileTransfers.unit.test.js proves the streaming), so archival never waits for one still arriving: closing
// goes ahead, and the upload and every write queued after it are refused, with nothing published.
test("archival goes ahead of an upload still arriving and refuses it and writes queued after closing", async (t) => {
  const { stores, call } = await fixture(t);
  const store = stores.get("one");
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const readUpload = async function* () {
    yield { type: "file", fieldname: "file", file: Readable.from((async function* () {
      started.resolve();
      yield Buffer.from("first");
      await release.promise;
      yield Buffer.from("last");
    })()) };
  };
  const upload = call("upload", { path: "in-flight.txt" }, "member", "one", { readUpload });
  await started.promise;
  await store.writeMetadataValue("shared-id", "session_closing_reason", "closing");
  const next = call("delete", { path: "shared.txt" }, "member");
  release.resolve();
  const refused = await upload;
  assert.equal(refused.statusCode, 409);
  assert.equal(refused.code, "vibe64_files_drop_zone_closing");
  assert.equal((await next).statusCode, 409);
  const zone = store.paths("shared-id").dropZoneRoot;
  await assert.rejects(readFile(path.join(zone, "in-flight.txt"), "utf8"), { code: "ENOENT" });
  assert.equal(await readFile(path.join(zone, "shared.txt"), "utf8"), "one exchange");
});

test("renewal snapshots exclude the old Drop Zone and a successor starts empty", async (t) => {
  const { stores } = await fixture(t);
  const store = stores.get("one");
  const sourceSessionId = "shared-id";
  const successorSessionId = "successor";
  const renewalId = "renewal-files";
  await store.quiesceSessionForRenewal({ sourceSessionId, renewalId });
  await store.createRenewalPendingSession({ sessionId: successorSessionId, renewedFrom: sourceSessionId, renewalId, runtimeKind: "genesis", actorId: "owner", actorDisplayName: "Owner", confirmedAt: "2026-09-11T00:00:00.000Z" });
  assert.deepEqual(await readdir(store.paths(successorSessionId).dropZoneRoot), []);
  const prepared = await store.prepareRenewalSessionArchive({ sourceSessionId, successorSessionId, renewalId });
  const listing = (await exec("tar", ["-tzf", prepared.archivePath])).stdout;
  assert.ok(!listing.includes("drop-zone"));
  assert.equal(await readFile(path.join(store.paths(sourceSessionId).dropZoneRoot, "shared.txt"), "utf8"), "one exchange");
});


test("a folder's folders page alone, past any number of files", async (t) => {
  const { stores, call } = await fixture(t);
  const dropZone = stores.get("one").paths("shared-id").dropZoneRoot;
  for (let number = 0; number < 45; number += 1) await writeFile(path.join(dropZone, `file-${number}.txt`), "");
  for (const name of ["zeta", "alpha"]) await mkdir(path.join(dropZone, name));
  const all = await call("tree", {}, "member");
  assert.equal(all.tree.hasMore, true);
  assert.equal(all.tree.total, 48);
  const folders = await call("tree", { type: "directory" }, "member");
  assert.deepEqual(folders.tree.children.map((entry) => entry.name), ["alpha", "zeta"]);
  assert.equal(folders.tree.hasMore, false);
  assert.equal(folders.tree.total, 2);
});

test("project backups share files across sessions, survive archival, and keep project boundaries", async (t) => {
  const { stores, call } = await fixture(t);
  const store = stores.get("one");
  const input = { area: "backups" };
  const before = await call("tree", input, "member");
  assert.equal(before.ok, true);
  assert.equal(before.location, store.paths().projectBackupsRoot);
  await assert.rejects(readdir(before.location), { code: "ENOENT" });
  const readUpload = async function* () { yield { type: "file", fieldname: "file", file: Readable.from(["backup bytes"]) }; };
  assert.equal((await call("upload", { ...input, path: "copy.txt" }, "member", "one", { readUpload })).ok, true);
  assert.equal((await call("file", { ...input, sessionId: "one-only", path: "copy.txt" }, "member")).file.text, "backup bytes");
  assert.equal((await call("file", { ...input, path: "copy.txt" }, "member", "two")).ok, false);
  const listed = await call("tree", input, "member");
  assert.ok(Date.parse(listed.tree.children[0].expiresAt) > Date.now() + 13 * 86400000);
  await symlink(store.paths("shared-id").sessionRoot, path.join(before.location, "escape"));
  for (const operation of ["file", "download", "delete", "mkdir"]) {
    assert.equal((await call(operation, { ...input, path: "escape/private.txt" }, "member")).ok, false);
    assert.equal((await call(operation, { ...input, path: "../private.txt" }, "member")).ok, false);
  }
  await store.writeStatus("shared-id", "archived");
  await store.publishSessionArchive("shared-id");
  const file = (await call("file", { ...input, path: "copy.txt" }, "member")).file;
  assert.equal(file.text, "backup bytes");
  assert.equal((await call("save", { ...input, path: "copy.txt", baseHash: file.hash, text: "updated" }, "member")).ok, true);
  const { withProjectBackupsLock } = await import("../../packages/vibe64-runtime/src/server/projectBackups.js");
  await withProjectBackupsLock(store.paths().stateRoot, async () => {
    assert.equal((await call("delete", { ...input, path: "copy.txt" }, "member")).ok, false);
  });
  assert.equal((await call("delete", { ...input, path: "copy.txt" }, "member")).ok, true);
});
