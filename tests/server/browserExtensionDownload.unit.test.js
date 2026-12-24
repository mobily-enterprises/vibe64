// The editor's download of the unpacked Vibe64 browser extension (GET /api/vibe64/browser-extension.zip): a zip of the
// extension's runtime files, made at each request from the package's own extension folder, whose manifest keeps the
// development key, so Chrome gives the unpacked extension the ID the editor accepts, and lists the editor addresses the
// extension pairs with: the editor on this computer, and a host's own (its editor origins hook).
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createCapabilityHttpRuntime } from "@jskit-ai/kernel/server/http";
import { createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { createBrowserLoanActions } from "@local/vibe64-browser-loan/server/actions";
import {
  assertEditorOrigins,
  createBrowserExtensionDownload,
  EXTENSION_ROOT
} from "@local/vibe64-browser-loan/server/extension-download";
import { registerBrowserLoanRoutes } from "@local/vibe64-browser-loan/server/routes";
import { BROWSER_EXTENSION_DOWNLOAD_PATH } from "@local/vibe64-browser-loan/shared";

import { zipEntries } from "../fixtures/zipEntries.js";
import { LOCAL_EDITOR_MATCHES } from "../fixtures/browserExtensionLocalMatches.js";

// The package's folder, as a release ships it beside the module: never a copy elsewhere.
const PACKAGE_EXTENSION = fileURLToPath(new URL("../../packages/vibe64-browser-loan/extension/", import.meta.url));
const sourceManifest = JSON.parse(await readFile(path.join(PACKAGE_EXTENSION, "manifest.json"), "utf8"));
const ZIP_NAME = `vibe64-browser-extension-${sourceManifest.version}.zip`;
const HOST_EDITORS = Object.freeze(["https://*.example.studio/*"]);

// The extension's runtime files: its scripts and pages at its root, and its icons.
async function runtimeFiles() {
  const top = (await readdir(PACKAGE_EXTENSION)).filter((name) => /\.(?:js|html|json)$/u.test(name));
  const icons = (await readdir(path.join(PACKAGE_EXTENSION, "icons"))).filter((name) => name.endsWith(".png")).map((name) => `icons/${name}`);
  return [...top, ...icons].sort();
}

/** The loan's routes over public's action policy, serving the download with the host's editor addresses. */
async function servedDownload(t, { editorOrigins } = {}) {
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  actions.register({ contributorId: "browser-loan", domain: "vibe64-browser-loan", actions: createBrowserLoanActions({
    browserExtensionDownload: createBrowserExtensionDownload({ editorOrigins }),
    browserLoan: {},
    browserLoanOperations: {},
    browserSiteLists: {}
  }) });
  const app = Fastify({ logger: false });
  t.after(() => app.close());
  const http = createCapabilityHttpRuntime({ fastify: app, actions });
  registerBrowserLoanRoutes(http, { localhostCheckBypassed: false });
  await http.start();
  await app.ready();
  return (remoteAddress = "127.0.0.1") => app.inject({ method: "GET", url: BROWSER_EXTENSION_DOWNLOAD_PATH, remoteAddress,
    headers: { host: "127.0.0.1:3000" } });
}

function assertZipDownload(response) {
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers["content-type"], "application/zip");
  assert.equal(response.headers["content-disposition"], `attachment; filename="${ZIP_NAME}"`);
  assert.equal(response.headers["cache-control"], "private, no-store");
  return zipEntries(response.rawPayload);
}

test("the local editor's zip is the package's extension folder, its manifest keeping the key and listing only this computer", async (t) => {
  assert.equal(EXTENSION_ROOT, PACKAGE_EXTENSION, "the download zips the folder beside its module");
  const download = await servedDownload(t);
  const entries = assertZipDownload(await download());
  assert.deepEqual([...entries.keys()].sort(), await runtimeFiles());
  const manifest = JSON.parse(entries.get("manifest.json").toString("utf8"));
  assert.deepEqual(manifest, sourceManifest, "the manifest, key and all");
  assert.ok(manifest.key, "the development key stays, for the ID the editor pairs with");
  assert.deepEqual(manifest.externally_connectable.matches, LOCAL_EDITOR_MATCHES);
  for (const name of entries.keys()) {
    if (name !== "manifest.json") assert.deepEqual(entries.get(name), await readFile(path.join(PACKAGE_EXTENSION, name)), name);
  }
});

test("a host's editor addresses join the manifest's matches, and nothing else changes", async (t) => {
  const download = await servedDownload(t, { editorOrigins: HOST_EDITORS });
  const entries = assertZipDownload(await download());
  const manifest = JSON.parse(entries.get("manifest.json").toString("utf8"));
  assert.deepEqual(manifest.externally_connectable.matches, [...LOCAL_EDITOR_MATCHES, ...HOST_EDITORS]);
  assert.deepEqual({ ...manifest, externally_connectable: sourceManifest.externally_connectable }, sourceManifest);
  assert.equal(manifest.key, sourceManifest.key);
});

test("a request from another computer is refused before any zip is made", async (t) => {
  const download = await servedDownload(t);
  const refused = await download("203.0.113.5");
  assert.equal(refused.statusCode, 403, refused.body);
  assert.equal(refused.json().errors[0].code, "studio_local_request_required");
});

test("a host's editor addresses must be match patterns", () => {
  assert.doesNotThrow(() => assertEditorOrigins(null));
  assert.doesNotThrow(() => assertEditorOrigins(HOST_EDITORS));
  for (const wrong of ["https://*.example.studio/*", ["https://example.studio"], ["*://example.studio/*"], [42]]) {
    assert.throws(() => assertEditorOrigins(wrong), TypeError, JSON.stringify(wrong));
  }
});
