import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import Fastify from "fastify";
import { registerSpaNotFoundHandler, registerWebBuildFiles } from "../../server/lib/spaFallback.js";
import { precompressBuild } from "../../tooling/release/precompress-assets.mjs";
import viteConfig from "../../vite.config.mjs";

// The built client as the editor sends it: the build compresses the files under assets/ once, beside them, and the
// server sends the compressed copy a browser accepts, keeps those files for good, since each is named by its content,
// and asks about the page and every other file on each use, by a hash of what it sends, so a plain reload after an
// update runs the new build (webBuildReload.browser.test.js) and an unchanged one answers 304.

const IMMUTABLE = "public, max-age=31536000, immutable";
const SCRIPT = Buffer.from(Array.from({ length: 400 }, (_, i) => `export const value${i} = "built file ${i}";\n`).join(""));
const STYLE = Buffer.from(".card { color: red; }\n".repeat(200));
const FILES = {
  // As Vite writes it: the page names its entry script, its style sheet and its icon, each by its hash.
  "index.html": '<!doctype html><link rel="icon" type="image/svg+xml" href="/assets/favicon-DdEe-123.svg">' +
    '<link rel="stylesheet" href="/assets/index-Zz9-xYwQ.css"><script type="module" src="/assets/index-AbCd_-12.js"></script>',
  "favicon.svg": `<svg xmlns="http://www.w3.org/2000/svg">${"<g></g>".repeat(300)}</svg>`,
  "assets/favicon-DdEe-123.svg": `<svg xmlns="http://www.w3.org/2000/svg">${"<path/>".repeat(300)}</svg>`,
  "assets/index-AbCd_-12.js": SCRIPT,
  "assets/chunks/vendor-EeFf1234.js": SCRIPT,
  "assets/index-Zz9-xYwQ.css": STYLE,
  "assets/roboto-AAAAAAAA.woff2": randomBytes(4096),
  // Bytes no compression shrinks.
  "assets/random-CCCCCCCC.js": randomBytes(4096),
  "assets/tiny-BBBBBBBB.js": "export const tiny = 1;\n"
};

/** A weak validator of these bytes, as the server writes it. */
function validatorOf(bytes) {
  return `W/"${createHash("sha256").update(bytes).digest("base64url")}"`;
}

/**
 * Writes the app's environment into every page, as JSKIT's kernel does in an onSend hook that createInstalledRuntime
 * registers before the editor's not-found handler (registerAppEnvironmentPage).
 */
function writeEnvironmentIntoPages(app, environment) {
  app.addHook("onSend", async (request, reply, payload) => {
    if (!/^text\/html\b/u.test(String(reply.getHeader("content-type") || "")) || typeof payload !== "string") return payload;
    reply.removeHeader("content-length");
    return asSent(payload, environment.name);
  });
}

/** A page as it leaves, with the environment JSKIT writes into it. */
function asSent(page, environment = "production") {
  return page.replace("<!doctype html>", `<!doctype html><meta name="jskit-app-environment" content="${environment}">`);
}

async function builtClient(t) {
  const distRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-web-build-"));
  t.after(() => rm(distRoot, { recursive: true, force: true }));
  await mkdir(path.join(distRoot, "assets/chunks"), { recursive: true });
  for (const [name, body] of Object.entries(FILES)) await writeFile(path.join(distRoot, name), body);
  // As package.json's build runs it, after `vite build`.
  await precompressBuild(distRoot);
  const app = Fastify();
  t.after(() => app.close());
  const environment = { name: "production" };
  writeEnvironmentIntoPages(app, environment);
  await registerWebBuildFiles(app, distRoot);
  registerSpaNotFoundHandler(app, { distRoot, hasWebBuild: true });
  await app.ready();
  return { app, distRoot, environment };
}

test("Vite writes under assets/ only files named by their content, which the server keeps for good", () => {
  // Vite's defaults name every file it writes [name]-[hash] under build.assetsDir ("assets"), and copies public/
  // beside index.html; a name without the hash would stay in browsers after an update changed it.
  const { build = {}, publicDir = "public" } = viteConfig;
  assert.ok([undefined, "assets"].includes(build.assetsDir), `build.assetsDir is ${build.assetsDir}`);
  assert.equal(existsSync(path.join(import.meta.dirname, "../..", publicDir, "assets")), false, `${publicDir}/assets would be copied unhashed`);
  for (const output of [build.rolldownOptions?.output, build.rollupOptions?.output].flat()) {
    for (const option of ["entryFileNames", "chunkFileNames", "assetFileNames"]) {
      const names = output?.[option];
      assert.ok(names === undefined || (typeof names === "string" && names.includes("[hash]")), `build output ${option} must name each file by its [hash]`);
    }
  }
});

test("the build compresses the files under assets/ that shrink, and nothing else", async (t) => {
  const { distRoot } = await builtClient(t);
  assert.deepEqual((await readdir(path.join(distRoot, "assets"), { recursive: true })).sort(), [
    "chunks", "chunks/vendor-EeFf1234.js", "chunks/vendor-EeFf1234.js.br", "chunks/vendor-EeFf1234.js.gz",
    "favicon-DdEe-123.svg", "favicon-DdEe-123.svg.br", "favicon-DdEe-123.svg.gz",
    "index-AbCd_-12.js", "index-AbCd_-12.js.br", "index-AbCd_-12.js.gz",
    "index-Zz9-xYwQ.css", "index-Zz9-xYwQ.css.br", "index-Zz9-xYwQ.css.gz",
    "random-CCCCCCCC.js",
    "roboto-AAAAAAAA.woff2",
    "tiny-BBBBBBBB.js"
  ]);
  assert.deepEqual((await readdir(distRoot)).sort(), ["assets", "favicon.svg", "index.html"]);
});

test("a file under assets/ is sent as the compressed copy the browser accepts, varies by it, and is kept for good", async (t) => {
  const { app } = await builtClient(t);
  const cases = [
    { acceptEncoding: "gzip, deflate, br, zstd", encoding: "br", decode: brotliDecompressSync },
    { acceptEncoding: "br", encoding: "br", decode: brotliDecompressSync },
    { acceptEncoding: "gzip", encoding: "gzip", decode: gunzipSync },
    { acceptEncoding: "br;q=0, gzip", encoding: "gzip", decode: gunzipSync },
    { acceptEncoding: "identity", encoding: undefined, decode: (body) => body },
    { acceptEncoding: undefined, encoding: undefined, decode: (body) => body }
  ];
  for (const [url, original, type] of [
    ["/assets/index-AbCd_-12.js", SCRIPT, /^(?:text|application)\/javascript; charset=utf-8$/u],
    ["/assets/chunks/vendor-EeFf1234.js", SCRIPT, /^(?:text|application)\/javascript; charset=utf-8$/u],
    ["/assets/index-Zz9-xYwQ.css", STYLE, /^text\/css; charset=utf-8$/u]
  ]) {
    for (const { acceptEncoding, encoding, decode } of cases) {
      const label = `${url} with Accept-Encoding ${acceptEncoding}`;
      const response = await app.inject({ url, headers: acceptEncoding === undefined ? {} : { "accept-encoding": acceptEncoding } });
      assert.equal(response.statusCode, 200, label);
      assert.equal(response.headers["content-encoding"], encoding, label);
      assert.match(response.headers.vary || "", /accept-encoding/iu, label);
      assert.equal(response.headers["cache-control"], IMMUTABLE, label);
      assert.match(response.headers["content-type"], type, label);
      assert.deepEqual(decode(response.rawPayload), original, label);
      if (encoding) assert.ok(response.rawPayload.length < original.length / 4, `${label}: ${response.rawPayload.length} bytes`);
    }
  }
  for (const url of ["/assets/tiny-BBBBBBBB.js", "/assets/random-CCCCCCCC.js", "/assets/roboto-AAAAAAAA.woff2"]) {
    const response = await app.inject({ url, headers: { "accept-encoding": "gzip, deflate, br, zstd" } });
    assert.equal(response.statusCode, 200, url);
    assert.equal(response.headers["content-encoding"], undefined, `${url} has no compressed copy`);
    assert.equal(response.headers["cache-control"], IMMUTABLE, url);
  }
});

test("the page is asked about on each use, by a hash of the page as sent, and compressed for a browser that accepts it", async (t) => {
  const { app, environment } = await builtClient(t);
  // As it leaves, after JSKIT has written the environment into it.
  const sent = asSent(FILES["index.html"]);
  const validator = validatorOf(sent);
  const encodings = [
    { acceptEncoding: "gzip, deflate, br, zstd", encoding: "br", decode: brotliDecompressSync },
    { acceptEncoding: "br;q=0, gzip", encoding: "gzip", decode: gunzipSync },
    { acceptEncoding: "identity", encoding: undefined, decode: (body) => body },
    { acceptEncoding: undefined, encoding: undefined, decode: (body) => body }
  ];
  for (const url of ["/", "/projects", "/projects/example/sessions"]) {
    for (const { acceptEncoding, encoding, decode } of encodings) {
      const label = `${url} with Accept-Encoding ${acceptEncoding}`;
      const response = await app.inject({ url, headers: acceptEncoding === undefined ? {} : { "accept-encoding": acceptEncoding } });
      assert.equal(response.statusCode, 200, label);
      assert.equal(response.headers["cache-control"], "no-cache", label);
      assert.equal(response.headers.etag, validator, label);
      assert.equal(response.headers["last-modified"], undefined, label);
      assert.match(response.headers.vary || "", /accept-encoding/iu, label);
      assert.equal(response.headers["content-encoding"], encoding, label);
      assert.equal(decode(response.rawPayload).toString("utf8"), sent, label);
    }
    const unchanged = await app.inject({ url, headers: { "accept-encoding": "br", "if-none-match": validator } });
    assert.equal(unchanged.statusCode, 304, url);
    assert.equal(unchanged.rawPayload.length, 0, url);
    assert.equal(unchanged.headers.etag, validator, url);
    assert.equal(unchanged.headers["cache-control"], "no-cache", url);
    const other = await app.inject({ url, headers: { "if-none-match": 'W/"another-page"' } });
    assert.equal(other.statusCode, 200, url);
  }
  const head = await app.inject({ method: "HEAD", url: "/projects", headers: { "if-none-match": validator } });
  assert.equal(head.statusCode, 304);
  // The environment is part of the page: one sent for another has another validator.
  environment.name = "staging";
  const staging = await app.inject({ url: "/projects", headers: { "if-none-match": validator } });
  assert.equal(staging.statusCode, 200);
  assert.notEqual(staging.headers.etag, validator);
  assert.match(staging.body, /content="staging"/u);
});

test("every file outside assets/ is asked about on each use, by a hash of its bytes, never its size and date", async (t) => {
  const { app, distRoot } = await builtClient(t);
  for (const url of ["/index.html", "/favicon.svg"]) {
    const response = await app.inject({ url, headers: { "accept-encoding": "gzip, deflate, br, zstd" } });
    assert.equal(response.statusCode, 200, url);
    assert.equal(response.headers["cache-control"], "no-cache", url);
    assert.equal(response.headers["content-encoding"], undefined, url);
    assert.equal(response.headers.etag, validatorOf(FILES[url.slice(1)]), url);
    assert.equal(response.headers["last-modified"], undefined, url);
    const unchanged = await app.inject({ url, headers: { "if-none-match": response.headers.etag } });
    assert.equal(unchanged.statusCode, 304, url);
    assert.equal(unchanged.rawPayload.length, 0, url);
  }
  // Replaced by a file of the same size, dated as the Nix store dates a release's files: the Nix store's 1970 would
  // make a validator from size and date match, and the browser would keep the old file.
  const favicon = path.join(distRoot, "favicon.svg");
  const nixStoreTime = new Date(1000);
  await utimes(favicon, nixStoreTime, nixStoreTime);
  const before = (await app.inject({ url: "/favicon.svg" })).headers.etag;
  const updated = FILES["favicon.svg"].replaceAll("<g></g>", "<a></a>");
  await writeFile(favicon, updated);
  await utimes(favicon, nixStoreTime, nixStoreTime);
  const after = await app.inject({ url: "/favicon.svg", headers: { "if-none-match": before } });
  assert.equal(after.statusCode, 200);
  assert.equal(after.headers.etag, validatorOf(updated));
  assert.equal(after.body, updated);
  const missing = await app.inject({ url: "/assets/page-DDDDDDDD.js", headers: { "accept-encoding": "br" } });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.headers["cache-control"], undefined);
});

// What every browser-test run of a JSKIT app checks on the app's real server, accepting br and gzip: the page is
// asked about on each use, and each hashed file it names is kept for a year as immutable and, as text over a
// kilobyte, comes back compressed.
test("the page and every hashed file it names meet the browser-test run's cache check", async (t) => {
  const { app } = await builtClient(t);
  const headers = { "accept-encoding": "br, gzip" };
  const page = await app.inject({ url: "/", headers });
  assert.equal(page.statusCode, 200);
  assert.equal(page.headers["cache-control"], "no-cache");
  const named = [...FILES["index.html"].matchAll(/(?:src|href)="(\/assets\/[^"]+)"/gu)].map((match) => match[1]);
  assert.deepEqual(named, ["/assets/favicon-DdEe-123.svg", "/assets/index-Zz9-xYwQ.css", "/assets/index-AbCd_-12.js"]);
  for (const url of named) {
    const response = await app.inject({ url, headers });
    assert.equal(response.statusCode, 200, url);
    const cacheControl = String(response.headers["cache-control"]);
    assert.ok(Number(/max-age=(\d+)/u.exec(cacheControl)?.[1]) >= 31536000 && /\bimmutable\b/u.test(cacheControl), `${url}: ${cacheControl}`);
    assert.ok(FILES[url.slice(1)].length > 1024, `${url} is text over a kilobyte`);
    assert.match(String(response.headers["content-encoding"]), /^(?:br|gzip)$/u, url);
  }
});

test("a page replaced by one of the same size, inode and date is served new", async (t) => {
  const { app, distRoot } = await builtClient(t);
  const page = path.join(distRoot, "index.html");
  // Dated as the Nix store dates a release's files.
  const nixStoreTime = new Date(1000);
  await utimes(page, nixStoreTime, nixStoreTime);
  const read = async () => (await app.inject({ url: "/projects" })).body;
  assert.equal(await read(), asSent(FILES["index.html"]));
  // Written over in place, as a filesystem that gives a new file the deleted one's inode makes it, and dated back.
  const before = await stat(page, { bigint: true });
  const updated = FILES["index.html"].replace("AbCd_-12", "WxYz_-34");
  await writeFile(page, updated);
  await utimes(page, nixStoreTime, nixStoreTime);
  const after = await stat(page, { bigint: true });
  assert.deepEqual([after.ino, after.size, after.mtimeNs], [before.ino, before.size, before.mtimeNs]);
  assert.equal(await read(), asSent(updated));
});
