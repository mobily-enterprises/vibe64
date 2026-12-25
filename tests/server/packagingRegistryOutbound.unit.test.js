// 24 Dec 2026: registry requests (npm's packument, a Python index, GitHub's API) went through plain fetch, which
// connected to whatever the registry's name resolved to and followed every redirect, so a registry address, or a
// redirect it answered, reached where a cloud answers its metadata, and an answer of any size was read whole. Each
// connection is now held to an outbound address policy, the first and every redirect's, each answer is read to a cap,
// and the sign-in goes only to the registry's own origin.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";

import { httpJson } from "../../packages/vibe64-packaging/src/server/destinations/registryCommon.js";
import { githubReleasesDestination } from "../../packages/vibe64-packaging/src/server/destinations/githubReleases/index.js";
import { npmDestination, npmTokenUserconfig } from "../../packages/vibe64-packaging/src/server/destinations/npm/index.js";
import { pypiDestination } from "../../packages/vibe64-packaging/src/server/destinations/pypi/index.js";
import { gatherCredentialFacts } from "../../packages/vibe64-packaging/src/server/preflight/registries.js";
import { artifactsDigest, fileSha256Hex, publishTarget, readBackTarget } from "../../packages/vibe64-packaging/src/server/stages.js";
import { temporaryFolder } from "./packagingRegistryTestTools.js";

const METADATA_NAME = "metadata.registry.test";

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

/** A resolver that answers the metadata address for METADATA_NAME and refuses every other name. */
function metadataLookup(asked) {
  return (hostname, options, callback) => {
    asked.push(hostname);
    if (hostname !== METADATA_NAME) return callback(Object.assign(new Error(`no ${hostname}`), { code: "ENOTFOUND" }));
    const address = { address: "169.254.169.254", family: 4 };
    return options?.all ? callback(null, [address]) : callback(null, address.address, address.family);
  };
}

test("a registry whose name resolves where clouds answer metadata is refused before any connection", async () => {
  const asked = [];
  await assert.rejects(httpJson(`http://${METADATA_NAME}/latest/meta-data/`, { lookup: metadataLookup(asked) }), {
    code: "VIBE64_PUBLISH_REGISTRY_ADDRESS_REFUSED",
    message: /169\.254\.169\.254/u
  });
  assert.deepEqual(asked, [METADATA_NAME]);
});

test("a registry's redirect is held to the same policy: one to the metadata address is refused, and is not followed", async (t) => {
  const asked = [];
  const registry = await listen(t, (request, response) => {
    response.writeHead(302, { location: `http://${METADATA_NAME}/latest/meta-data/iam/` });
    response.end();
  });
  await assert.rejects(httpJson(`${registry}/shop`, { lookup: metadataLookup(asked) }), {
    code: "VIBE64_PUBLISH_REGISTRY_ADDRESS_REFUSED"
  });
  assert.deepEqual(asked, [METADATA_NAME], "the redirect's own name was checked");
});

test("a host that allows only public addresses has every destination refuse a registry on this computer", async (t) => {
  let hits = 0;
  const registry = await listen(t, (request, response) => {
    hits += 1;
    response.writeHead(404).end();
  });
  const artifacts = { directory: "/nowhere", manifest: { files: [{ path: "shop-1.0.0.tar.gz", sha256: `sha256:${"a".repeat(64)}`, size: 1 }] } };
  const refused = { code: "VIBE64_PUBLISH_REGISTRY_ADDRESS_REFUSED" };
  await assert.rejects(pypiDestination.readBack({
    target: { id: "pypi", destination: "pypi", settings: { repository: `${registry}/legacy/`, index: `${registry}/simple/` } },
    version: "1.0.0",
    artifacts,
    addressPolicy: "public"
  }), refused);
  const userconfig = path.join(await temporaryFolder(t, "vibe64-registry-outbound-"), "npmrc");
  await writeFile(userconfig, npmTokenUserconfig({ registry: `${registry}/`, token: "npm_secret_token" }));
  await assert.rejects(npmDestination.verifyCredential({
    target: { id: "npm", destination: "npm", settings: { registry: `${registry}/` } },
    credentials: { files: { "npm-userconfig": userconfig } },
    addressPolicy: "public"
  }), refused);
  const token = path.join(path.dirname(userconfig), "github-token");
  await writeFile(token, "ghp_secret_token\n");
  await assert.rejects(githubReleasesDestination.verifyCredential({
    target: { id: "gh", destination: "github-releases", settings: { repository: "shop/app", api: `${registry}/` } },
    credentials: { files: { "github-token": token } },
    addressPolicy: "public"
  }), refused);
  assert.equal(hits, 0, "no request reached the registry");
  // The default policy is the editor's own: a registry on this computer answers.
  assert.equal((await httpJson(`${registry}/shop`)).status, 404);
});

// The sign-in check and the stage helpers looked each destination up themselves and dropped the host's policy, so
// npm's whoami and GitHub's repository read still connected under the default one.
test("the sign-in check, a read-back and a publish hold their requests to the policy their caller names", async (t) => {
  let hits = 0;
  const registry = await listen(t, (request, response) => {
    hits += 1;
    response.writeHead(404).end();
  });
  const facts = await gatherCredentialFacts({
    targets: [
      { id: "npm", destination: "npm", settings: { registry: `${registry}/` } },
      { id: "gh", destination: "github-releases", settings: { repository: "shop/app", api: `${registry}/` } }
    ],
    obtainCredential: async (spec) => (spec.id === "github-token"
      ? "ghp_secret_token\n"
      : npmTokenUserconfig({ registry: `${registry}/`, token: "npm_secret_token" })),
    addressPolicy: "public"
  });
  for (const id of ["npm", "gh"]) {
    assert.equal(facts[id].ok, false, id);
    assert.match(facts[id].message, /127\.0\.0\.1/u, id);
  }
  const root = await temporaryFolder(t, "vibe64-registry-outbound-stages-");
  await mkdir(path.join(root, "files"));
  const file = path.join(root, "files", "shop-1.0.0.tar.gz");
  await writeFile(file, "shop");
  const manifest = { files: [{ path: "shop-1.0.0.tar.gz", sha256: `sha256:${await fileSha256Hex(file)}`, size: 4 }] };
  const stage = {
    destination: pypiDestination,
    target: { id: "pypi", destination: "pypi", settings: { repository: `${registry}/legacy/`, index: `${registry}/simple/` } },
    version: "1.0.0",
    artifacts: { directory: root, manifest, digest: artifactsDigest(manifest) },
    addressPolicy: "public"
  };
  const refused = { code: "VIBE64_PUBLISH_REGISTRY_ADDRESS_REFUSED" };
  await assert.rejects(readBackTarget(stage), refused, "read-back");
  await assert.rejects(publishTarget({ ...stage, baseEnvironment: { PATH: process.env.PATH } }), refused, "publish");
  assert.equal(hits, 0, "no request reached the registry");
});

test("an answer larger than the cap is refused, whether its length is declared or only arrives", async (t) => {
  const body = JSON.stringify({ padding: "x".repeat(2 * 1024 * 1024) });
  const registry = await listen(t, (request, response) => {
    if (request.url === "/declared") {
      response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      return response.end(body);
    }
    response.writeHead(200, { "content-type": "application/json" });
    for (let at = 0; at < body.length; at += 64 * 1024) response.write(body.slice(at, at + 64 * 1024));
    return response.end();
  });
  for (const route of ["declared", "streamed"]) {
    await assert.rejects(httpJson(`${registry}/${route}`, { maxBytes: 1024 * 1024 }), {
      code: "VIBE64_PUBLISH_REGISTRY_ANSWER_TOO_LARGE"
    }, route);
  }
  assert.equal((await httpJson(`${registry}/declared`)).json.padding.length, 2 * 1024 * 1024, "within the default cap it is read");
});

test("npm's sign-in goes to its registry only, never to a tarball address the packument names on another host", async (t) => {
  const root = await temporaryFolder(t, "vibe64-registry-outbound-npm-");
  await mkdir(path.join(root, "build", "files"), { recursive: true });
  await mkdir(path.join(root, "source", "package"), { recursive: true });
  await writeFile(path.join(root, "source", "package", "package.json"), JSON.stringify({ name: "shop", version: "1.0.1" }));
  const file = path.join(root, "build", "files", "shop-1.0.1.tgz");
  execFileSync("tar", ["-czf", file, "-C", path.join(root, "source"), "package"]);
  const bytes = await readFile(file);
  const manifest = { files: [{ path: "shop-1.0.1.tgz", sha256: `sha256:${await fileSha256Hex(file)}`, size: bytes.length }] };
  const artifacts = { directory: path.join(root, "build"), manifest, digest: artifactsDigest(manifest) };
  const seen = [];
  const elsewhere = await listen(t, (request, response) => {
    seen.push(request.headers.authorization || "");
    response.end(bytes);
  });
  const registry = await listen(t, (request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({
      name: "shop",
      "dist-tags": { latest: "1.0.0" },
      versions: {
        "1.0.0": { dist: { integrity: "sha512-old", tarball: `${elsewhere}/shop-1.0.0.tgz` } },
        "1.0.1": { dist: { integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` } }
      }
    }));
  });
  const userconfig = path.join(root, "npmrc");
  await writeFile(userconfig, npmTokenUserconfig({ registry: `${registry}/`, token: "npm_secret_token" }));
  const result = await npmDestination.dryRun({
    target: { id: "npm", destination: "npm", settings: { registry: `${registry}/` } },
    version: "1.0.1",
    artifacts,
    credentials: { files: { "npm-userconfig": userconfig } },
    baseEnvironment: { PATH: process.env.PATH }
  });
  assert.equal(result.previousVersion, "1.0.0");
  assert.equal(result.alreadyPublished, true);
  assert.deepEqual(seen, [""], "the other host got the tarball request, with no sign-in");
});
