// 7 Dec 2026: a Python index answers a project it doesn't hold by redirecting to its fallback, public PyPI
// (pypiserver's default). Vibe64 followed it, so the release read back public PyPI's files as if they were the index's
// own (a same-named public project read as already published), and its tests depended on reaching pypi.org: one CI run
// timed out there and reported the local index as unreachable. The index is read only from its own origin.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { pypiDestination } from "../../packages/vibe64-packaging/src/server/destinations/pypi/index.js";

const SHA = "a".repeat(64);
const FILE = "demo_pkg-1.0.0.tar.gz";

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("an index that sends a project it lacks to another host holds no release of it, and that host is never asked", async (t) => {
  let fallbackHits = 0;
  // Another host listing the same name and version, as public PyPI could.
  const fallback = await listen(t, (request, response) => {
    fallbackHits += 1;
    response.writeHead(200, { "content-type": "application/vnd.pypi.simple.v1+json" });
    response.end(JSON.stringify({ files: [{ filename: FILE, hashes: { sha256: SHA } }] }));
  });
  const index = await listen(t, (request, response) => {
    // A name asked without its trailing slash is sent to its own page, as an index does.
    if (request.url === "/simple/demo-pkg") {
      response.writeHead(301, { location: "/simple/demo-pkg/" });
      return response.end();
    }
    response.writeHead(303, { location: `${fallback}${request.url}` });
    response.end();
  });
  const target = { id: "demo", destination: "pypi", package: "demo", settings: { repository: `${index}/`, index: `${index}/simple/` } };
  const artifacts = { directory: "/nowhere", manifest: { files: [{ path: FILE, sha256: `sha256:${SHA}`, size: 1 }] } };

  assert.deepEqual(await pypiDestination.readBack({ target, version: "1.0.0", artifacts }), { published: false });
  assert.equal(fallbackHits, 0, "the other host was never asked");
});

test("an index's own redirects are followed: the project's page is read where the index sends it", async (t) => {
  const index = await listen(t, (request, response) => {
    if (request.url === "/simple/demo-pkg/") {
      response.writeHead(301, { location: "/simple/demo-pkg/v2/" });
      return response.end();
    }
    response.writeHead(200, { "content-type": "application/vnd.pypi.simple.v1+json" });
    response.end(JSON.stringify({ files: [{ filename: FILE, hashes: { sha256: SHA } }] }));
  });
  const target = { id: "demo", destination: "pypi", package: "demo", settings: { repository: `${index}/`, index: `${index}/simple/` } };
  const artifacts = { directory: "/nowhere", manifest: { files: [{ path: FILE, sha256: `sha256:${SHA}`, size: 1 }] } };
  const read = await pypiDestination.readBack({ target, version: "1.0.0", artifacts });
  assert.equal(read.published, true);
  assert.deepEqual(read.proof.files.map(({ name }) => name), [FILE]);
});

// A PEP 503 page may list a file with no #sha256= on its link: the index then gives nothing to compare, so the read-back
// says it cannot prove the files instead of calling the files it just accepted "different contents".
test("an index that lists the release's files without their sha256 is refused as unprovable, not as a conflict", async (t) => {
  const index = await listen(t, (request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><html><body><a href="/packages/${FILE}">${FILE}</a></body></html>`);
  });
  const target = { id: "demo", destination: "pypi", package: "demo", settings: { repository: `${index}/`, index: `${index}/simple/` } };
  const artifacts = { directory: "/nowhere", manifest: { files: [{ path: FILE, sha256: `sha256:${SHA}`, size: 1 }] } };
  await assert.rejects(pypiDestination.readBack({ target, version: "1.0.0", artifacts }), {
    code: "VIBE64_PUBLISH_PYPI_INDEX_HASHES_ABSENT",
    message: `The Python index lists ${FILE} without its sha256, so Vibe64 cannot prove what it holds.`
  });
});
