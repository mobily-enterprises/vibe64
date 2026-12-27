// A dry run checks before publishing, so it tells a version already published with these bytes (nothing to do) from
// one published with other bytes (the release would be refused as a version conflict). Each registry is a local
// stand-in that lists the version with the bytes the test chooses.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";

import { npmDestination } from "../../packages/vibe64-packaging/src/server/destinations/npm/index.js";
import { pypiDestination } from "../../packages/vibe64-packaging/src/server/destinations/pypi/index.js";
import { artifactsDigest, fileSha256Hex } from "../../packages/vibe64-packaging/src/server/stages.js";
import { temporaryFolder } from "./packagingRegistryTestTools.js";

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

// A build's stored artifacts, as Stage 1 leaves them.
async function storedBuild(directory, files) {
  await mkdir(path.join(directory, "files"), { recursive: true });
  const manifest = { files: [] };
  for (const [name, write] of Object.entries(files)) {
    const file = path.join(directory, "files", name);
    await write(file);
    manifest.files.push({ path: name, sha256: `sha256:${await fileSha256Hex(file)}`, size: (await readFile(file)).length });
  }
  return { directory, manifest, digest: artifactsDigest(manifest) };
}

test("npm's dry run says already published only for the same tarball, and a conflict for another one", async (t) => {
  const root = await temporaryFolder(t, "vibe64-npm-dry-run-");
  const artifacts = await storedBuild(path.join(root, "build"), {
    "shop-1.0.0.tgz": async (file) => {
      const source = path.join(root, "source");
      await mkdir(path.join(source, "package"), { recursive: true });
      await writeFile(path.join(source, "package", "package.json"), JSON.stringify({ name: "shop", version: "1.0.0" }));
      execFileSync("tar", ["-czf", file, "-C", source, "package"]);
    }
  });
  const bytes = await readFile(path.join(artifacts.directory, "files", "shop-1.0.0.tgz"));
  const ours = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  let integrity = ours;
  const registry = await listen(t, (request, response) => {
    if (request.url === "/shop-1.0.0.tgz") return response.end(bytes);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({
      name: "shop",
      "dist-tags": { latest: "1.0.0" },
      versions: { "1.0.0": { dist: { integrity, tarball: `${registry}/shop-1.0.0.tgz` } } }
    }));
  });
  const target = { id: "npm", destination: "npm", settings: { registry: `${registry}/` } };
  const dryRun = () => npmDestination.dryRun({ target, version: "1.0.0", artifacts, credentials: { files: {} }, baseEnvironment: { PATH: process.env.PATH } });

  assert.equal((await dryRun()).alreadyPublished, true);
  integrity = `sha512-${createHash("sha512").update("another tarball").digest("base64")}`;
  await assert.rejects(dryRun(), { code: "VIBE64_PUBLISH_VERSION_CONFLICT", message: "npm already has 1.0.0 with different contents. Publish a new version instead." });
});

// A package that publishes for years has thousands of versions, and its full packument (every version's whole
// package.json, readme and times) runs to tens of MB, past the 64 MB an answer is read to. The read-back and the dry
// run need one version's dist and the dist-tags, which npm's abbreviated metadata carries, as npm install reads it.
test("npm's read-back and dry run read the abbreviated packument, never the full one", async (t) => {
  const root = await temporaryFolder(t, "vibe64-npm-abbreviated-");
  const artifacts = await storedBuild(path.join(root, "build"), {
    "shop-1.0.0.tgz": async (file) => {
      const source = path.join(root, "source");
      await mkdir(path.join(source, "package"), { recursive: true });
      await writeFile(path.join(source, "package", "package.json"), JSON.stringify({ name: "shop", version: "1.0.0" }));
      execFileSync("tar", ["-czf", file, "-C", source, "package"]);
    }
  });
  const bytes = await readFile(path.join(artifacts.directory, "files", "shop-1.0.0.tgz"));
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const asked = [];
  const registry = await listen(t, (request, response) => {
    if (request.url === "/shop-1.0.0.tgz") return response.end(bytes);
    const abbreviated = /application\/vnd\.npm\.install-v1\+json/u.test(request.headers.accept || "");
    asked.push(abbreviated ? "abbreviated" : "full");
    const versions = {};
    for (let minor = 0; minor < 2000; minor += 1) {
      const version = minor === 0 ? "1.0.0" : `0.${minor}.0`;
      const dist = { integrity: version === "1.0.0" ? integrity : `sha512-${minor}`, tarball: `${registry}/shop-${version}.tgz` };
      versions[version] = abbreviated ? { name: "shop", version, dist } : { name: "shop", version, dist, readme: "A shop.\n".repeat(100) };
    }
    response.setHeader("content-type", abbreviated ? "application/vnd.npm.install-v1+json" : "application/json");
    response.end(JSON.stringify({ name: "shop", "dist-tags": { latest: "1.0.0" }, versions }));
  });
  const target = { id: "npm", destination: "npm", settings: { registry: `${registry}/` } };
  const request = { target, version: "1.0.0", artifacts, credentials: { files: {} }, baseEnvironment: { PATH: process.env.PATH } };

  const read = await npmDestination.readBack(request);
  assert.deepEqual([read.published, read.checksum, read.proof.channelVersion, read.proof.tarball], [true, integrity, "1.0.0", `${registry}/shop-1.0.0.tgz`]);
  assert.equal((await npmDestination.dryRun(request)).alreadyPublished, true);
  assert.deepEqual(asked, ["abbreviated", "abbreviated"]);
});

test("PyPI's dry run says already published only for the same files, and a conflict for other ones", async (t) => {
  const root = await temporaryFolder(t, "vibe64-pypi-dry-run-");
  const name = "shop-1.0.0.tar.gz";
  const artifacts = await storedBuild(path.join(root, "build"), { [name]: (file) => writeFile(file, "sdist of shop 1.0.0\n") });
  let sha256 = artifacts.manifest.files[0].sha256.slice("sha256:".length);
  const index = await listen(t, (request, response) => {
    response.writeHead(200, { "content-type": "application/vnd.pypi.simple.v1+json" });
    response.end(JSON.stringify({ files: [{ filename: name, hashes: { sha256 } }] }));
  });
  // twine's check passes; the stand-in prints what twine prints.
  const twine = [process.execPath, "-e", "console.log('PASSED')"];
  const target = { id: "pypi", destination: "pypi", settings: { repository: `${index}/legacy/`, index: `${index}/simple/`, twine } };
  const dryRun = () => pypiDestination.dryRun({ target, version: "1.0.0", artifacts, baseEnvironment: { PATH: process.env.PATH }, tempRoot: root });

  assert.equal((await dryRun()).alreadyPublished, true);
  sha256 = "b".repeat(64);
  await assert.rejects(dryRun(), { code: "VIBE64_PUBLISH_VERSION_CONFLICT", message: "PyPI already has 1.0.0 with different contents. Publish a new version instead." });
});
