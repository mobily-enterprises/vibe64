// The editor's JSON answers went out uncompressed: a project page's session list for a session open for months was
// 136 KB as sent (1.8 MB before the engines' delivery record left it), and 4.5 KB once compressed, re-read on every
// change by every open page. The editor's server now compresses each text answer of a kilobyte or more for a client
// that accepts it. Streams, already encoded answers, partial content, binary types and HTML pages, which JSKIT's
// kernel rewrites after the editor's own hooks, go out as they are.
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { createServer } from "../../server.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "editor-answer-compression";

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const LIST = { ok: true, sessions: Array.from({ length: 40 }, (_, index) => ({ sessionId: `session-${index}`, metadata: { branch: `feature-${index}`, title: "A session the project page lists" } })) };
const ACCEPTS = { "accept-encoding": "gzip, deflate, br, zstd" };
// The build's page as Vite writes it, well over a kilobyte: its head preloads each of the client's chunks.
const PAGE = `<!doctype html><html lang="en"><head><meta charset="UTF-8"><title>Vibe64</title>${
  Array.from({ length: 60 }, (_, index) => `<link rel="modulepreload" crossorigin href="/assets/chunk-${index}-a1b2c3d4.js">`).join("")
}</head><body><div id="app"></div></body></html>`;
// The tag JSKIT's kernel writes into every HTML page the server sends (registerAppEnvironmentPage), naming APP_ENV.
const APP_ENVIRONMENT_META = /<meta name="jskit-app-environment" content="[a-z]+">/u;

/** The editor's server on an app root of its own, with routes standing for each kind of answer. */
async function startEditor(t) {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-answer-compression-"));
  let app = null;
  // One hook, in this order: the editor writes its run's record below its folder as it starts and again as it stops,
  // so removing the folder before it stopped raced those writes (ENOTEMPTY on a busy host) and left the folder behind.
  t.after(async () => {
    await app?.close();
    await rm(root, { force: true, recursive: true });
    // A write the stopped editor still had queued would land after the removal: none does, a turn later.
    await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(stat(root), { code: "ENOENT" }, `the editor's folder ${root} is gone once it has stopped`);
  });
  const appRoot = path.join(root, "app");
  await mkdir(appRoot);
  for (const entry of ["app.json", "package.json", "server.js", "server", "bin", "config"]) {
    await cp(path.join(sourceRoot, entry), path.join(appRoot, entry), { recursive: true });
  }
  await symlink(path.join(sourceRoot, "node_modules"), path.join(appRoot, "node_modules"));
  await mkdir(path.join(appRoot, "dist"));
  await writeFile(path.join(appRoot, "dist/index.html"), PAGE);
  app = await createServer({
    appRoot,
    runtimeProfile: { authRequired: false, local: false, mode: "composed", projectCatalogEnabled: true, singleTargetRoot: "" },
    systemRoot: path.join(root, "state"),
    logLevel: "silent"
  });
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
  assert.equal(head.rawPayload.length, 0, "a HEAD answer has no body");
  // A HEAD answer goes out as it is (the hook leaves it unencoded), so what it says of its length is the plain body's.
  assert.equal(head.headers["content-encoding"], undefined, "a HEAD answer is not encoded");
  assert.ok(head.headers["content-length"] === undefined || Number(head.headers["content-length"]) === Buffer.byteLength(body),
    `a HEAD answer's content-length is ${head.headers["content-length"]}, and the plain body is ${Buffer.byteLength(body)} bytes`);
});

// A page went out gzip encoded and then had JSKIT's environment tag written into the encoded bytes read as text, so
// a browser could not decode it (net::ERR_CONTENT_DECODING_FAILED) and never finished loading the editor.
test("a page the editor sends a browser that accepts gzip decodes whole, with the app's environment named in it", async (t) => {
  const app = await startEditor(t);

  const page = await app.inject({ method: "GET", url: "/app/project/example-target-app/dashboard/env", headers: ACCEPTS });
  assert.equal(page.statusCode, 200);
  assert.match(String(page.headers["content-type"]), /^text\/html/u);
  // Encoded after JSKIT has written the tag (server/lib/spaFallback.js's registerPageAnswers), in the browser's first choice.
  assert.equal(page.headers["content-encoding"], "br");
  const decode = { br: brotliDecompressSync, gzip: gunzipSync }[page.headers["content-encoding"]] || ((body) => body);
  let html = "";
  assert.doesNotThrow(() => {
    html = decode(page.rawPayload).toString();
  }, `the page decodes as its Content-Encoding (${page.headers["content-encoding"] ?? "none"}) says`);
  assert.match(html, APP_ENVIRONMENT_META, "the page names the app's environment");
  assert.equal(html.replace(APP_ENVIRONMENT_META, ""), PAGE, "the page is the build's, with only that tag added");
  assert.equal(Number(page.headers["content-length"]), page.rawPayload.length);
});
