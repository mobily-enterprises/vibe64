// What a person reads when a registry refuses or stalls: a sign-in that was refused is told apart from an outage, at
// GitHub, npm and a Python index alike, and a stall after the headers names the host like a connection that never
// opened. The registry is a stand-in on a loopback port of the test's own (registry requests go through vibe64-core's
// outbound fetch, never the global fetch, so nothing reaches a real registry). A host without Python 3's venv is told
// what to install, not only that a step failed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";

import { githubReleasesDestination } from "../../packages/vibe64-packaging/src/server/destinations/githubReleases/index.js";
import { npmDestination } from "../../packages/vibe64-packaging/src/server/destinations/npm/index.js";
import { pypiDestination } from "../../packages/vibe64-packaging/src/server/destinations/pypi/index.js";
import { httpJson, registryStatusMessage } from "../../packages/vibe64-packaging/src/server/destinations/registryCommon.js";
import { installTwine } from "../../packages/vibe64-packaging/src/server/toolchains/twine.js";
import { temporaryFolder } from "./packagingRegistryTestTools.js";

/**
 * A stand-in registry that answers every request with the answer last set: a status and body, or headers and a first
 * byte and then nothing (a stall).
 */
async function standInRegistry(t) {
  let answer = { status: 404, body: "" };
  const server = createServer((request, response) => {
    if (answer.stall) {
      response.writeHead(200, { "content-type": "application/json" });
      response.write("{");
      return;
    }
    response.writeHead(answer.status, { "content-type": answer.type });
    response.end(answer.body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const address = `http://127.0.0.1:${server.address().port}/`;
  return {
    address,
    host: new URL(address).host,
    answerWith(status, body = "", type = "application/json") {
      answer = { status, body, type };
    },
    stall() {
      answer = { stall: true };
    }
  };
}

test("a refused sign-in says it may have expired, and an outage says to try again", () => {
  assert.equal(
    registryStatusMessage("GitHub", 401, "listing releases of acme/shop"),
    "GitHub refused the sign-in when listing releases of acme/shop (401). It may have expired or lack access: add it again."
  );
  assert.match(registryStatusMessage("GitHub", 403, "x"), /refused the sign-in/u);
  assert.equal(registryStatusMessage("GitHub", 503, "listing releases of acme/shop"), "GitHub answered 503 when listing releases of acme/shop. Try again later.");
  assert.equal(registryStatusMessage("GitHub", 422, "x"), "GitHub answered 422 when x.");
});

test("GitHub Releases words a refused sign-in and an outage when it reads a release back", async (t) => {
  const folder = await temporaryFolder(t, "vibe64-registry-refusals-");
  const registry = await standInRegistry(t);
  const token = path.join(folder, "token");
  await writeFile(token, "a-token-value");
  const read = () => githubReleasesDestination.readBack({
    target: { id: "shop-github", settings: { repository: "acme/shop", api: registry.address } },
    version: "1.0.0",
    artifacts: { directory: folder, manifest: { files: [] } },
    credentials: { files: { "github-token": token } }
  });
  registry.answerWith(401, "{}");
  await assert.rejects(read(), { code: "VIBE64_PUBLISH_GITHUB_RELEASES_FAILED", message: /refused the sign-in when listing releases of acme\/shop \(401\)\. It may have expired/u });
  registry.answerWith(502, "{}");
  await assert.rejects(read(), { message: "GitHub answered 502 when listing releases of acme/shop. Try again later." });
});

test("npm words a refused sign-in and an outage when it reads a package back", async (t) => {
  const folder = await temporaryFolder(t, "vibe64-registry-refusals-npm-");
  const registry = await standInRegistry(t);
  const source = path.join(folder, "source", "package");
  await mkdir(source, { recursive: true });
  await writeFile(path.join(source, "package.json"), JSON.stringify({ name: "shop", version: "1.0.0" }));
  await mkdir(path.join(folder, "build", "files"), { recursive: true });
  execFileSync("tar", ["-czf", path.join(folder, "build", "files", "shop-1.0.0.tgz"), "-C", path.dirname(source), "package"]);
  const read = () => npmDestination.readBack({
    target: { id: "shop-npm", settings: { registry: registry.address } },
    version: "1.0.0",
    artifacts: { directory: path.join(folder, "build"), manifest: { files: [{ path: "shop-1.0.0.tgz" }] } }
  });
  registry.answerWith(403, "{}");
  await assert.rejects(read(), {
    code: "VIBE64_PUBLISH_NPM_REGISTRY_FAILED",
    message: "The npm registry refused the sign-in when reading shop (403). It may have expired or lack access: add it again."
  });
  registry.answerWith(503, "{}");
  await assert.rejects(read(), { code: "VIBE64_PUBLISH_NPM_REGISTRY_FAILED", message: "The npm registry answered 503 when reading shop. Try again later." });
  // An address that answers, but not as a registry (a sign-in page), is not called an outage.
  registry.answerWith(200, "<html>Sign in</html>", "text/html");
  await assert.rejects(read(), { code: "VIBE64_PUBLISH_NPM_REGISTRY_FAILED", message: "The npm registry's answer for shop could not be read. Check its address." });
});

test("PyPI words an outage of its index when it reads a release back", async (t) => {
  const folder = await temporaryFolder(t, "vibe64-registry-refusals-pypi-");
  const registry = await standInRegistry(t);
  const read = () => pypiDestination.readBack({
    target: { id: "shop-pypi", settings: { repository: `${registry.address}legacy/`, index: `${registry.address}simple/` } },
    version: "1.0.0",
    artifacts: { directory: folder, manifest: { files: [{ path: "shop-1.0.0.tar.gz" }] } }
  });
  registry.answerWith(502);
  await assert.rejects(read(), { code: "VIBE64_PUBLISH_PYPI_INDEX_FAILED", message: "The Python index answered 502 when reading shop. Try again later." });
  registry.answerWith(401);
  await assert.rejects(read(), { message: "The Python index refused the sign-in when reading shop (401). It may have expired or lack access: add it again." });
});

test("a body that stalls after the headers names the host that did not answer", async (t) => {
  const registry = await standInRegistry(t);
  registry.stall();
  await assert.rejects(httpJson(`${registry.address}shop`, { timeoutMs: 300 }), {
    code: "VIBE64_PUBLISH_REGISTRY_UNREACHABLE",
    message: `Could not reach ${registry.host}: it took too long to answer.`
  });
});

test("a host without python3 and its venv module is told to install it", async (t) => {
  const folder = await temporaryFolder(t, "vibe64-twine-missing-");
  const runCommand = async () => ({ ok: false, exitCode: null, stdout: "", stderr: "", error: "spawn python3 ENOENT" });
  await assert.rejects(installTwine({ directory: path.join(folder, "twine"), baseEnvironment: { PATH: "/usr/bin" }, tempRoot: folder }, { runCommand }), (error) => {
    assert.equal(error.code, "VIBE64_PUBLISH_TWINE_PYTHON_MISSING");
    assert.equal(error.message, "Python 3 with the venv module is needed to publish to PyPI. Install it and try again.");
    assert.match(error.details.output, /spawn python3 ENOENT/u, "the tool's own words stay as the detail");
    return true;
  });
});
