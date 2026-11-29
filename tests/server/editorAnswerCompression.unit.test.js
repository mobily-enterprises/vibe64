// The editor's JSON answers went out uncompressed: a project page's session list for a session open for months was
// 136 KB as sent (1.8 MB before the engines' delivery record left it), and 4.5 KB once compressed, re-read on every
// change by every open page. The editor's server now compresses each text answer of a kilobyte or more for a client
// that accepts it. Streams, already encoded answers, partial content and binary types go out as they are.
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { createServer } from "../../server.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "editor-answer-compression";

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const LIST = { ok: true, sessions: Array.from({ length: 40 }, (_, index) => ({ sessionId: `session-${index}`, metadata: { branch: `feature-${index}`, title: "A session the project page lists" } })) };
const ACCEPTS = { "accept-encoding": "gzip, deflate, br, zstd" };

/** The editor's server on an app root of its own, with routes standing for each kind of answer. */
async function startEditor(t) {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-answer-compression-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const appRoot = path.join(root, "app");
  await mkdir(appRoot);
  for (const entry of ["app.json", "package.json", "server.js", "server", "bin", "config"]) {
    await cp(path.join(sourceRoot, entry), path.join(appRoot, entry), { recursive: true });
  }
  await symlink(path.join(sourceRoot, "node_modules"), path.join(appRoot, "node_modules"));
  await mkdir(path.join(appRoot, "dist"));
  await writeFile(path.join(appRoot, "dist/index.html"), "<!doctype html><html><head><title>Vibe64</title></head><body></body></html>");
  const app = await createServer({
    appRoot,
    runtimeProfile: { authRequired: false, local: false, mode: "composed", projectCatalogEnabled: true, singleTargetRoot: "" },
    systemRoot: path.join(root, "state"),
    logLevel: "silent"
  });
  t.after(() => app.close());
  app.get("/api/compression-proof/list", async () => LIST);
  app.get("/api/compression-proof/small", async () => ({ ok: true }));
  app.get("/api/compression-proof/stream", (request, reply) => reply.type("text/plain").send(Readable.from([JSON.stringify(LIST)])));
  app.get("/api/compression-proof/encoded", (request, reply) => reply.type("application/json").header("content-encoding", "gzip").send(Buffer.from("already encoded")));
  app.get("/api/compression-proof/partial", (request, reply) => reply.code(206).type("text/plain").header("content-range", "bytes 0-4999/9000").send("x".repeat(5000)));
  app.get("/api/compression-proof/binary", (request, reply) => reply.type("application/octet-stream").send(Buffer.alloc(5000, 7)));
  return app;
}

test("the editor compresses a large JSON answer for a client that accepts it, and nothing else", async (t) => {
  const app = await startEditor(t);
  const body = JSON.stringify(LIST);

  const list = await app.inject({ method: "GET", url: "/api/compression-proof/list", headers: ACCEPTS });
  assert.equal(list.statusCode, 200);
  assert.equal(list.headers["content-encoding"], "gzip", "a large JSON answer is compressed");
  assert.match(String(list.headers.vary), /accept-encoding/iu);
  assert.equal(gunzipSync(list.rawPayload).toString(), body, "it decodes to the same answer");
  assert.ok(list.rawPayload.length < body.length / 5, `${list.rawPayload.length} of ${body.length} bytes`);
  assert.equal(Number(list.headers["content-length"]), list.rawPayload.length);

  const plain = await app.inject({ method: "GET", url: "/api/compression-proof/list" });
  assert.equal(plain.headers["content-encoding"], undefined, "a client that accepts no encoding gets it as it is");
  assert.match(String(plain.headers.vary), /accept-encoding/iu);
  assert.equal(plain.body, body);
  const refused = await app.inject({ method: "GET", url: "/api/compression-proof/list", headers: { "accept-encoding": "gzip;q=0, identity" } });
  assert.equal(refused.headers["content-encoding"], undefined, "gzip;q=0 refuses it");

  for (const url of ["/api/compression-proof/small", "/api/compression-proof/stream", "/api/compression-proof/partial", "/api/compression-proof/binary"]) {
    const answer = await app.inject({ method: "GET", url, headers: ACCEPTS });
    assert.equal(answer.headers["content-encoding"], undefined, `${url} goes out as it is`);
  }
  const encoded = await app.inject({ method: "GET", url: "/api/compression-proof/encoded", headers: ACCEPTS });
  assert.equal(encoded.rawPayload.toString(), "already encoded", "an encoded answer is not encoded again");
  const head = await app.inject({ method: "HEAD", url: "/api/compression-proof/list", headers: ACCEPTS });
  assert.equal(head.statusCode, 200);
});
