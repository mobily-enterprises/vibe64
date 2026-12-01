import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { KEPT_READS, createMobilynetClient } from "../../packages/vibe64-deploy/src/adapters/mobilynet/client.js";
import { createMobilynetAdapter } from "../../packages/vibe64-deploy/src/adapters/mobilynet/index.js";
import { ENGINE_SCOPES } from "../../packages/vibe64-deploy/src/adapters/mobilynet/standIn.js";
import {
  MACHINE_SCOPES, OLD_VERSION, machineWorld, prebuiltDeclaration, prebuiltRelease, releaseKey, sha256
} from "./vibe64DeployPrebuiltHelpers.js";
import { AT, plainTarOf, settle } from "./vibe64DeployStandInHelpers.js";

// The mobilynet adapter's side of a signed release: one prebuilt release of an app a machine of the mobilynet project
// runs, sent as mobilynet's mn sends it (a plain tar of manifest.json, manifest.sig and output.tar, in that order, with
// MobilyNet-Release: prebuilt and the output's SHA-256), the machine's apps and the project's release keys read for a
// host's picker, and the stand-in taking such a release only when one of the project's release keys signed its
// manifest and the output is the one the manifest names, refusing anything else under its field in mobilynet's words.

/** A folder of its own for the test's files, removed when the test ends. */
function folderFor(t) {
  const folder = mkdtempSync(path.join(tmpdir(), "vibe64-prebuilt-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

/** A prebuilt release's output written to a file, as a build leaves it: `{ path, sha256, bytes }` for the adapter. */
function outputFile(folder, release) {
  const file = path.join(folder, `output-${release.outputSha256.slice(0, 8)}.tar`);
  writeFileSync(file, release.output);
  return { path: file, sha256: release.outputSha256, bytes: release.output.length };
}

/** Awaits a release the stand-in must refuse, answering the adapter's refusal. */
async function refusedRelease(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return assert.fail("the stand-in took a release it should refuse");
}

test("a prebuilt release is one plain tar of manifest.json, manifest.sig and output.tar, in mn's order, with MobilyNet-Release: prebuilt and the output's SHA-256", async (t) => {
  const asked = [];
  const fetch = async (url, init) => {
    const parts = [];
    for await (const chunk of init.body) parts.push(Buffer.from(chunk));
    asked.push({ url: new URL(String(url)), init, body: Buffer.concat(parts) });
    return new Response(JSON.stringify({
      release: { version: "20261120-1234567", state: "active" },
      build: { id: "bld_1", state: "queued" },
      app: { name: "shop", version: OLD_VERSION, wantedVersion: "20261120-1234567", state: "running" }
    }), { status: 202 });
  };
  const client = createMobilynetClient({ baseUrl: "https://api.mobilynet.test", credential: "mnk_test", fetch });
  const key = releaseKey();
  const release = prebuiltRelease({ key: key.fingerprint });
  const signature = key.sign(release.manifest);
  const output = outputFile(folderFor(t), release);

  const answer = await client.releasePrebuilt("vps_1", "shop", { manifest: release.manifest, signature: ` ${signature}\n`, output });
  assert.equal(answer.release.version, "20261120-1234567");
  assert.equal(asked.length, 1, "one request, never tried again by the client");
  const [{ url, init, body }] = asked;
  assert.deepEqual([init.method, url.pathname, url.search], ["POST", "/v1/vps/vps_1/apps/shop/releases", ""]);
  assert.equal(init.headers["content-type"], "application/x-tar");
  assert.equal(init.headers["mobilynet-release"], "prebuilt");
  assert.equal(init.headers["mobilynet-content-sha256"], release.outputSha256, "the output's SHA-256, the manifest's");
  assert.equal(init.headers.authorization, "Bearer mnk_test");
  assert.equal(init.headers["idempotency-key"], undefined, "mn sends none: the same output answers the release it made");
  assert.equal(init.redirect, "manual");
  // The bytes mn's tarMember writes for each member, in its order, the signature as one trimmed line, then the
  // archive's end.
  assert.deepEqual(body, plainTarOf({ "manifest.json": release.manifest, "manifest.sig": `${signature}\n`, "output.tar": release.output }));
});

test("a prebuilt release sent again after a token refresh is the whole tar again, made anew, and an output that changes while it is sent ends the upload", async (t) => {
  const folder = folderFor(t);
  const key = releaseKey();
  const release = prebuiltRelease({ key: key.fingerprint });
  const signature = key.sign(release.manifest);
  const whole = plainTarOf({ "manifest.json": release.manifest, "manifest.sig": `${signature}\n`, "output.tar": release.output });
  const accepted = () => new Response(JSON.stringify({
    release: { version: "20261120-1234567", state: "active" },
    build: null,
    app: { name: "shop", version: OLD_VERSION, wantedVersion: "20261120-1234567", state: "running" }
  }), { status: 202 });

  // A token source mobilynet refuses once: the same request again, with the new token and the whole body again (a
  // streamed body is read once, so it is made anew for each send).
  let token = "mna_old";
  const credential = { token: () => token, refresh: () => { token = "mna_new"; } };
  const sends = [];
  const refreshing = createMobilynetClient({
    baseUrl: "https://api.mobilynet.test",
    credential,
    fetch: async (url, init) => {
      const parts = [];
      for await (const chunk of init.body) parts.push(Buffer.from(chunk));
      sends.push({ authorization: init.headers.authorization, body: Buffer.concat(parts) });
      if (sends.length > 1) return accepted();
      return new Response(JSON.stringify({ error: { code: "key_expired", message: "The access token expired." } }), { status: 401 });
    }
  });
  const answer = await refreshing.releasePrebuilt("vps_1", "shop", { manifest: release.manifest, signature, output: outputFile(folder, release) });
  assert.equal(answer.release.version, "20261120-1234567");
  assert.deepEqual(sends.map((one) => one.authorization), ["Bearer mna_old", "Bearer mna_new"]);
  assert.deepEqual(sends.map((one) => one.body), [whole, whole]);

  // An output file that grows or shrinks between its size being read and its bytes being sent: the upload ends with an
  // error naming the file and the size it had, rather than sending an archive whose header names another size.
  for (const changed of [Buffer.concat([release.output, Buffer.alloc(512)]), release.output.subarray(0, 512)]) {
    const output = outputFile(folder, release);
    const changing = createMobilynetClient({
      baseUrl: "https://api.mobilynet.test",
      credential: "mnk_test",
      fetch: async (url, init) => {
        writeFileSync(output.path, changed);
        const parts = [];
        for await (const chunk of init.body) parts.push(chunk);
        return accepted();
      }
    });
    await assert.rejects(changing.releasePrebuilt("vps_1", "shop", { manifest: release.manifest, signature, output }), (error) => {
      assert.ok(error.message.includes(`${output.path} changed while it was sent: it was ${release.output.length} bytes.`), error.message);
      return true;
    }, `${changed.length} bytes`);
  }
});

test("the mobilynet project's machines' apps of releases, one app and the project's release keys are read as mobilynet answers them", async () => {
  const { standIn, adapter, vps, key, projectId } = machineWorld();
  const db = standIn.machines.add(projectId, { name: "db1" });
  standIn.machines.addApp(db, { name: "postgresql", package: "postgresql-18" });
  standIn.machines.addApp(db, { name: "admin", version: "20261102-bbbbbbb" });
  const gone = standIn.machines.add(projectId, { name: "old1", state: "destroyed" });
  standIn.machines.addApp(gone, { name: "shop", version: OLD_VERSION });

  // Each app of releases on each machine not destroyed, by machine then app: a catalogue package's app takes none.
  assert.deepEqual(await adapter.listVpsApps(), [
    { vps: { id: db, name: "db1", state: "running", region: "us" }, app: { name: "admin", version: "20261102-bbbbbbb", state: "running" } },
    { vps: { id: vps, name: "web1", state: "running", region: "us" }, app: { name: "shop", version: OLD_VERSION, state: "running" } }
  ]);
  assert.deepEqual(await adapter.readVpsApp({ vps, app: "shop" }), {
    name: "shop", package: null, version: OLD_VERSION, wantedVersion: null, previousVersion: null, state: "running", lastFailure: null,
    changedAt: AT.toISOString(), declaredSettings: []
  });
  assert.equal(await adapter.readVpsApp({ vps, app: "blog" }), null, "an app the machine doesn't run is none");
  assert.equal(await adapter.readVpsApp({ vps: "vps_unknown", app: "shop" }), null, "nor one of a machine the project hasn't");
  assert.deepEqual(await adapter.listReleaseKeys(), [
    { name: "Release key", fingerprint: key.fingerprint, publicKey: key.publicKey, createdBy: "owner@example.com", createdAt: AT.toISOString() }
  ]);
  // Reads only, each needing vps:read: the machines' apps one list of the project's, a page of mobilynet's largest.
  assert.deepEqual([...new Set(standIn.requests().map(({ method, path: asked }) => `${method} ${asked.replace(/^\/v1\/vps\/[^/]+/u, "/v1/vps/{vps}")}`))].sort(), [
    `GET /v1/projects/${projectId}/release-keys`,
    `GET /v1/projects/${projectId}/vps-apps`,
    "GET /v1/vps/{vps}/apps/blog",
    "GET /v1/vps/{vps}/apps/shop"
  ]);
  assert.deepEqual(standIn.requests().find((one) => one.path === `/v1/projects/${projectId}/vps-apps`).query.limit, ["100"]);
  // A mobilynet before that list: its machines not destroyed, then each one's apps, as they were read before it.
  standIn.faults.noVpsAppsList = true;
  assert.equal((await adapter.listVpsApps()).length, 2);
  assert.deepEqual(standIn.requests().find((one) => one.path === `/v1/projects/${projectId}/vps`).query.destroyed, ["false"]);

  const reader = machineWorld({ scopes: ENGINE_SCOPES });
  await assert.rejects(reader.adapter.listReleaseKeys(), (error) => error.status === 403 && error.code === "scope_missing" && error.details?.scope === "vps:read");
});

/**
 * The stand-in with `machines` machines (web1 runs the shop, as machineWorld makes it), each running `appsEach` apps of
 * the project's releases, every fifth a catalogue package's too, which the list holds and the adapter leaves out.
 * @param {{ machines: number, appsEach: number }} size @param {Parameters<typeof machineWorld>[0]} [options]
 */
function machinesWorld({ machines, appsEach }, options) {
  const world = machineWorld(options);
  const extra = ["admin", "blog"].slice(0, appsEach - 1);
  for (const app of extra) world.standIn.machines.addApp(world.vps, { name: app, version: OLD_VERSION });
  for (let index = 2; index <= machines; index += 1) {
    const machine = world.standIn.machines.add(world.projectId, { name: `web${String(index).padStart(2, "0")}` });
    for (const app of ["shop", ...extra]) world.standIn.machines.addApp(machine, { name: app, version: OLD_VERSION });
    if (index % 5 === 0) world.standIn.machines.addApp(machine, { name: "postgresql", package: "postgresql-18" });
  }
  return world;
}

/** The requests a call made of the stand-in, each `METHOD path` with a machine's id as {vps}. */
async function requestsOf(standIn, call) {
  const before = standIn.requests().length;
  const answered = await call();
  const asked = standIn.requests().slice(before).map(({ method, path: at }) => `${method} ${at.replace(/^\/v1\/vps\/[^/]+/u, "/v1/vps/{vps}")}`);
  return { answered, asked };
}

test("the project's machines' apps are one paged list: 3 machines cost 1 read and 60 cost 1 (2 at 132 apps), where each machine cost its own", async () => {
  const counted = [];
  for (const size of [{ machines: 3, appsEach: 1 }, { machines: 60, appsEach: 1 }, { machines: 60, appsEach: 2 }]) {
    const { standIn, adapter, projectId } = machinesWorld(size);
    const { answered, asked } = await requestsOf(standIn, () => adapter.listVpsApps());
    counted.push({ ...size, listed: answered.length, reads: asked.length, each: [...new Set(asked.map((one) => one.replace(projectId, "{p}")))] });
    // The same machines, apps and order as reading each machine's apps gives (a mobilynet before the list).
    standIn.faults.noVpsAppsList = true;
    assert.deepEqual(answered, await adapter.listVpsApps(), JSON.stringify(size));
    const names = answered.map(({ vps, app }) => `${vps.name} ${app.name}`);
    assert.deepEqual(names, [...names].sort(), "by machine, then app");
    assert.ok(answered.every(({ app }) => app.name !== "postgresql"), "a catalogue package's app takes none");
  }
  // mobilynet's page is 100 items, each app a machine runs, a catalogue package's included: 3 apps, 72 and 132.
  const list = (machines, appsEach, listed, reads) => ({ machines, appsEach, listed, reads, each: ["GET /v1/projects/{p}/vps-apps"] });
  assert.deepEqual(counted, [list(3, 1, 3, 1), list(60, 1, 60, 1), list(60, 2, 120, 2)]);
});

test("a mobilynet before the project's list of its machines' apps (404 naming no resource) is read machine by machine, asked once while the client keeps its reads; a project the key doesn't reach is refused", async () => {
  // A mobilynet before the list: its 404 names no resource ("No such endpoint"), so each machine's apps are read.
  const older = machinesWorld({ machines: 3, appsEach: 1 });
  older.standIn.faults.noVpsAppsList = true;
  const { answered, asked } = await requestsOf(older.standIn, () => older.adapter.listVpsApps());
  assert.equal(answered.length, 3);
  assert.deepEqual(asked, [
    `GET /v1/projects/${older.projectId}/vps-apps`, `GET /v1/projects/${older.projectId}/vps`, "GET /v1/vps/{vps}/apps", "GET /v1/vps/{vps}/apps", "GET /v1/vps/{vps}/apps"
  ]);
  const missing = older.standIn.requests().find((one) => one.path.endsWith("/vps-apps"));
  assert.deepEqual([missing.status, missing.errorCode], [404, "not_found"]);

  // A client that keeps its reads (the editor's) asks such a mobilynet for the list once in KEPT_READS.sharedMs.
  let now = 0;
  const keeping = machinesWorld({ machines: 3, appsEach: 1 });
  keeping.standIn.faults.noVpsAppsList = true;
  const client = createMobilynetClient({ baseUrl: keeping.standIn.baseUrl, credential: keeping.token, fetch: keeping.standIn.fetch, keep: { ...KEPT_READS, now: () => now } });
  const adapter = createMobilynetAdapter({ client, project: keeping.projectId });
  const twice = await requestsOf(keeping.standIn, async () => [await adapter.listVpsApps(), await adapter.listVpsApps()]);
  assert.equal(twice.asked.filter((one) => one.endsWith("/vps-apps")).length, 1, twice.asked.join("\n"));
  now += KEPT_READS.sharedMs;
  const later = await requestsOf(keeping.standIn, () => adapter.listVpsApps());
  assert.equal(later.asked.filter((one) => one.endsWith("/vps-apps")).length, 1, "asked again once its time passed");

  // A project the key doesn't reach: mobilynet's 404 names the project, which is thrown, never read machine by machine.
  const { standIn, token } = machinesWorld({ machines: 3, appsEach: 1 });
  const other = standIn.addProject("other");
  const outside = createMobilynetAdapter({ client: createMobilynetClient({ baseUrl: standIn.baseUrl, credential: token, fetch: standIn.fetch }), project: other });
  const refused = await requestsOf(standIn, () => outside.listVpsApps().then(() => null, (error) => error));
  assert.deepEqual([refused.answered?.status, refused.answered?.code, refused.answered?.details], [404, "not_found", { resource: "project" }]);
  assert.deepEqual(refused.asked, [`GET /v1/projects/${other}/vps-apps`]);
});

test("a release one of the project's keys signed is taken at once, its app moves to it, and the same output again answers the same release", async (t) => {
  const { standIn, adapter, vps, key } = machineWorld();
  const release = prebuiltRelease({ key: key.fingerprint });
  const asked = { vps, app: "shop", manifest: release.manifest, signature: key.sign(release.manifest), output: outputFile(folderFor(t), release) };

  const taken = await adapter.releasePrebuilt(asked);
  const version = `${AT.toISOString().slice(0, 10).replace(/-/gu, "")}-${release.outputSha256.slice(0, 7)}`;
  assert.equal(taken.version, version);
  assert.equal(taken.app.wantedVersion, version, "the app moves to it once its output is checked");
  assert.equal(taken.app.version, OLD_VERSION, "and runs the one it ran meanwhile");
  settle(standIn);
  assert.deepEqual(await adapter.readVpsApp({ vps, app: "shop" }), {
    name: "shop", package: null, version, wantedVersion: null, previousVersion: OLD_VERSION, state: "running", lastFailure: null,
    changedAt: AT.toISOString(), declaredSettings: []
  });
  assert.equal((await adapter.releasePrebuilt(asked)).version, version, "the same output answers the release it made");
  const uploads = standIn.requests().filter((one) => one.method !== "GET");
  assert.deepEqual(uploads.map((one) => [one.method, one.path, one.status, one.body]), [
    ["POST", `/v1/vps/${vps}/apps/shop/releases`, 202, { upload: release.outputSha256, release: "prebuilt" }],
    ["POST", `/v1/vps/${vps}/apps/shop/releases`, 202, { upload: release.outputSha256, release: "prebuilt" }]
  ]);

  const writer = machineWorld({ scopes: [...ENGINE_SCOPES, MACHINE_SCOPES[0]] });
  const other = prebuiltRelease({ key: writer.key.fingerprint });
  const error = await refusedRelease(writer.adapter.releasePrebuilt({
    vps: writer.vps, app: "shop", manifest: other.manifest, signature: writer.key.sign(other.manifest), output: outputFile(folderFor(t), other)
  }));
  assert.deepEqual([error.status, error.code, error.details?.scope], [403, "scope_missing", "vps:manage"]);
});

test("the stand-in refuses another key's signature, and each other prebuilt check, under its field in mobilynet's words, changing nothing", async (t) => {
  const { standIn, adapter, vps, key, projectId } = machineWorld();
  const folder = folderFor(t);
  const release = prebuiltRelease({ key: key.fingerprint });
  const output = outputFile(folder, release);
  const asked = (more) => ({ vps, app: "shop", manifest: release.manifest, signature: key.sign(release.manifest), output, ...more });
  const refusal = async (more) => {
    const error = await refusedRelease(adapter.releasePrebuilt(asked(more)));
    return { status: error.status, code: error.code, field: error.field, message: error.message, retryable: error.retryable };
  };
  const words = (field, message) => ({ status: 422, code: "prebuilt_refused", field, message, retryable: false });

  // Another key's signature: the project's keys are tried, and none made it.
  const stranger = releaseKey();
  const strangers = prebuiltRelease({ key: stranger.fingerprint });
  const foreign = await refusal({ manifest: strangers.manifest, signature: stranger.sign(strangers.manifest), output: outputFile(folder, strangers) });
  assert.deepEqual(foreign, words("signature", `The release isn't signed by any of the project's release keys (${key.fingerprint.slice(0, 12)}): `
    + `The release isn't signed by the key ${key.fingerprint}.`));
  // A manifest changed after it was signed, or a signature of the project's key over another manifest.
  const changed = Buffer.from(release.manifest.toString("utf8").replace("\"storePaths\": []", "\"storePaths\": [] "));
  assert.equal((await refusal({ manifest: changed })).field, "signature");
  // No signature, or one that isn't an Ed25519 signature in base64.
  assert.deepEqual(await refusal({ signature: "" }), words("signature", "The release carries no signature: an Ed25519 signature, base64."));
  assert.deepEqual(await refusal({ signature: "not a signature" }), words("signature", "The release carries no signature: an Ed25519 signature, base64."));
  // A manifest naming another key than the one that signed it.
  const misnamed = prebuiltRelease({ key: stranger.fingerprint });
  assert.deepEqual(await refusal({ manifest: misnamed.manifest, signature: key.sign(misnamed.manifest), output: outputFile(folder, misnamed) }),
    words("signature", `The manifest names the key ${stranger.fingerprint}, not ${key.fingerprint}.`));
  // A manifest that isn't one.
  const notManifest = Buffer.from("{\"format\":\"something-else\"}");
  assert.equal((await refusal({ manifest: notManifest, signature: key.sign(notManifest) })).field, "manifest");
  // A MobilyNet-Content-SHA256 that isn't the manifest's output's; an output of another size than the manifest's; and
  // another output of the same size.
  const larger = prebuiltRelease({ key: key.fingerprint, release: "2".repeat(700) });
  assert.deepEqual(await refusal({ output: { ...output, sha256: larger.outputSha256 } }),
    words("upload", `MobilyNet-Content-SHA256 is ${larger.outputSha256}; the manifest names the output ${release.outputSha256}.`));
  assert.deepEqual(await refusal({ output: { ...outputFile(folder, larger), sha256: release.outputSha256 } }),
    words("output", `output.tar is ${larger.output.length} bytes; its manifest names ${release.output.length}.`));
  const sameSize = prebuiltRelease({ key: key.fingerprint, release: "3" });
  assert.equal(sameSize.output.length, release.output.length);
  assert.equal((await refusal({ output: { ...outputFile(folder, sameSize), sha256: release.outputSha256 } })).field, "output");
  // A declaration that isn't the one the manifest names, or one that runs a build.
  const swapped = prebuiltRelease({ key: key.fingerprint, manifest: { declaration: { sha256: sha256("another") } } });
  assert.equal((await refusal({ manifest: swapped.manifest, signature: key.sign(swapped.manifest) })).field, "declaration");
  const building = prebuiltRelease({ key: key.fingerprint, declaration: { ...prebuiltDeclaration(), build: { command: "npm run build", output: ["."] } } });
  assert.deepEqual(await refusal({ manifest: building.manifest, signature: key.sign(building.manifest), output: outputFile(folder, building) }),
    words("declaration.build", "A prebuilt release runs no build: its build is { \"output\": [\".\"] } alone, with no setup, command, packages, settings or cache."));
  const blog = prebuiltRelease({ key: key.fingerprint, declaration: prebuiltDeclaration("blog") });
  assert.equal((await refusal({ manifest: blog.manifest, signature: key.sign(blog.manifest), output: outputFile(folder, blog) })).field, "declaration.name");

  // Nothing changed: the app runs what it ran, moving nowhere, and no release was made.
  settle(standIn);
  const app = await adapter.readVpsApp({ vps, app: "shop" });
  assert.deepEqual([app.version, app.wantedVersion, app.lastFailure], [OLD_VERSION, null, null]);
  assert.deepEqual(standIn.releases(projectId, "shop"), []);

  // A project with no release key refuses every prebuilt release, saying where one is added.
  const bare = machineWorld();
  bare.standIn.removeReleaseKey(bare.projectId, bare.key.fingerprint);
  const unkeyed = prebuiltRelease({ key: bare.key.fingerprint });
  const none = await refusedRelease(bare.adapter.releasePrebuilt({
    vps: bare.vps, app: "shop", manifest: unkeyed.manifest, signature: bare.key.sign(unkeyed.manifest), output: outputFile(folder, unkeyed)
  }));
  assert.deepEqual([none.field, none.message], ["signature", "The project has no release key: an owner or admin adds one first, in the customer area."]);
});

test("a release whose check fails on the machine is switched back by its host: the app runs the version before, saying why", async (t) => {
  const { standIn, adapter, vps, key } = machineWorld();
  standIn.faults.switchBack = { code: "check_failed", message: "The check exited with status 1. Its output's last line: database unreachable" };
  const release = prebuiltRelease({ key: key.fingerprint });
  const taken = await adapter.releasePrebuilt({ vps, app: "shop", manifest: release.manifest, signature: key.sign(release.manifest), output: outputFile(folderFor(t), release) });
  settle(standIn);
  const app = await adapter.readVpsApp({ vps, app: "shop" });
  assert.notEqual(taken.version, OLD_VERSION);
  assert.deepEqual([app.version, app.wantedVersion, app.state], [OLD_VERSION, null, "running"]);
  assert.deepEqual(app.lastFailure, { code: "check_failed", message: "The check exited with status 1. Its output's last line: database unreachable", step: "check", at: AT.toISOString() });
});

test("a machine whose host agent takes no prebuilt release yet is refused in mobilynet's words, a refusal never sent again", async (t) => {
  const { standIn, adapter, vps, key, projectId } = machineWorld();
  standIn.faults.hostNotUpdated = true;
  const release = prebuiltRelease({ key: key.fingerprint });
  const error = await refusedRelease(adapter.releasePrebuilt({
    vps, app: "shop", manifest: release.manifest, signature: key.sign(release.manifest), output: outputFile(folderFor(t), release)
  }));
  // mobilynet's machinesErrors.js hostNotUpdated: the release waits for mobilynet to update the machine's server, which
  // sending the output again doesn't hasten.
  assert.deepEqual([error.status, error.code, error.message, error.retryable],
    [409, "host_not_updated", "Its server runs an older host agent, which does this once MobilyNet updates it.", false]);
  settle(standIn);
  const app = await adapter.readVpsApp({ vps, app: "shop" });
  assert.deepEqual([app.version, app.wantedVersion], [OLD_VERSION, null]);
  assert.deepEqual(standIn.releases(projectId, "shop"), []);
});

test("the adapter reads a prebuilt manifest's key, output and declaration as mobilynet names them, and refuses one that isn't mobilynet's", () => {
  const { adapter, key } = machineWorld();
  const release = prebuiltRelease({ key: key.fingerprint });
  const declared = JSON.parse(release.manifest.toString("utf8")).declaration;
  assert.deepEqual(adapter.readReleaseManifest(release.manifest), {
    key: key.fingerprint, output: { sha256: release.outputSha256, bytes: release.output.length }, declaration: declared
  });
  for (const wrong of [
    "not json", "[]", JSON.stringify({ format: "mobilynet-release-manifest-2", key: key.fingerprint, output: { sha256: release.outputSha256, bytes: 1 } }),
    JSON.stringify({ format: "mobilynet-release-manifest-1", key: "ABC", output: { sha256: release.outputSha256, bytes: 1 } }),
    JSON.stringify({ format: "mobilynet-release-manifest-1", key: key.fingerprint, output: { sha256: "x", bytes: 1 } }),
    JSON.stringify({ format: "mobilynet-release-manifest-1", key: key.fingerprint, output: { sha256: release.outputSha256, bytes: 0 } }),
    JSON.stringify({ format: "mobilynet-release-manifest-1", key: key.fingerprint, output: { sha256: release.outputSha256, bytes: 1 }, declaration: { sha256: "y" } })
  ]) {
    assert.throws(() => adapter.readReleaseManifest(Buffer.from(wrong)), (error) => {
      assert.equal(error.code, "prebuilt_manifest_invalid", error.message);
      assert.match(error.message, /^A prebuilt release's manifest is JSON of format mobilynet-release-manifest-1, naming its key's fingerprint, its output's SHA-256 and size in bytes, and its declaration's SHA-256/u);
      return true;
    }, wrong);
  }
});

test("the adapter reads an app's declared settings by mobilynet's marks alone, and a prebuilt output's declaration from the start of its file", async (t) => {
  const { standIn, adapter, vps, key, projectId } = machineWorld();
  const admin = standIn.machines.add(projectId, { name: "admin1" });
  standIn.machines.addApp(admin, {
    name: "admin",
    version: OLD_VERSION,
    declaredSettings: [
      { name: "ADMIN_BANNER", type: "string", required: true, description: "The banner." },
      { name: "ADMIN_KEY", type: "string", secret: true, description: "A provider's key." },
      { name: "ADMIN_OWNERS", type: "string", operatorOnly: true, description: "Who owns it." }
    ]
  });
  // Only what a release's settings are judged by: each name, whether it is secret, whether the operator alone sets it.
  assert.deepEqual((await adapter.readVpsApp({ vps: admin, app: "admin" })).declaredSettings, [
    { name: "ADMIN_BANNER", secret: false, operatorOnly: false },
    { name: "ADMIN_KEY", secret: true, operatorOnly: false },
    { name: "ADMIN_OWNERS", secret: false, operatorOnly: true }
  ]);
  assert.deepEqual((await adapter.readVpsApp({ vps, app: "shop" })).declaredSettings, [], "an app that declares none");

  // The declaration is the output's first entry after its root folder, the one its manifest names.
  const folder = folderFor(t);
  const declaration = { ...prebuiltDeclaration("shop"), settings: { SHOP_BANNER: { type: "string", value: "Winter sale" } } };
  const release = prebuiltRelease({ key: key.fingerprint, declaration });
  const named = JSON.parse(release.manifest.toString("utf8")).declaration.sha256;
  const file = outputFile(folder, release).path;
  assert.deepEqual(await adapter.readReleaseDeclaration(file, named), declaration);
  // After its root folder, as Nix's output.tar starts.
  const root = Buffer.from(plainTarOf({ "./": "" }).subarray(0, 512));
  root.write("5", 156, "ascii");
  const rooted = path.join(folder, "rooted.tar");
  writeFileSync(rooted, Buffer.concat([root, release.output]));
  assert.deepEqual(await adapter.readReleaseDeclaration(rooted, named), declaration);
  await assert.rejects(adapter.readReleaseDeclaration(file, sha256("another")), (error) => error.code === "prebuilt_declaration_invalid"
    && /^The output's mobilynet\.json has the SHA-256 [0-9a-f]{64}; its manifest names [0-9a-f]{64}\.$/u.test(error.message));
  const first = path.join(folder, "first.tar");
  writeFileSync(first, plainTarOf({ "release.txt": "release 1\n", "mobilynet.json": JSON.stringify(declaration) }));
  await assert.rejects(adapter.readReleaseDeclaration(first, named), (error) => error.code === "prebuilt_declaration_invalid"
    && error.message === "A prebuilt release's output holds its mobilynet.json first, after its root folder: the JSON object its manifest's declaration.sha256 names.");
});
