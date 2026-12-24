import assert from "node:assert/strict";
import test from "node:test";

import { deleteResource, takeOffline } from "../../packages/vibe64-deploy/src/offline.js";
import { WORKERS_RESOURCES, workersStack } from "../fixtures/deployWorkersApp.js";
import { googleWorld } from "./deployGoogleHelpers.js";

// The Google Cloud adapter's steps cut short part way, as one of Google's backends failing (a 503) cuts them, then
// tried again: by the Deploy's next step, by taking the app offline again, by the next Deploy. What the step made
// before it stopped is finished, never left half made, and nothing it made is left that nothing names.

const isKeySecret = (request, verb) => request.api === "secretmanager" && request.method === "POST"
  && (verb ? request.path.endsWith(`-shop-web-key:${verb}`) : /-shop-web-key$/u.test(request.query.get("secretId") ?? ""));

test("a bucket key's step cut short part way is made whole the next time: its secret holds the key, the service's account reads it, and no key is left that no secret names", async () => {
  for (const [what, matches] of [
    ["making the key's secret", (request) => isKeySecret(request)],
    ["letting the account read it", (request) => isKeySecret(request, "setIamPolicy")],
    ["storing the key in it", (request) => isKeySecret(request, "addVersion")]
  ]) {
    const { standIn, run, record } = googleWorld();
    standIn.refuseOnce(matches);
    const result = await run({ record, commit: "c1" });
    assert.ok(standIn.requests().some((request) => request.status === 503), `${what}: the step was cut short`);
    assert.equal(result.outcome, "live", `${what}: ${result.message}`);
    const env = standIn.environmentOf("shop-web");
    const key = standIn.storage.keys().find((one) => one.accessId === env.V64_FILES_ACCESS_KEY_ID);
    assert.equal(key?.state, "ACTIVE", `${what}: web runs with a key of its account`);
    assert.match(env.V64_FILES_SECRET_ACCESS_KEY ?? "", /^.{20,}$/u, `${what}: web reads the key's secret`);
    const named = new Set(standIn.platform.secrets().map((secret) => secret.annotations?.["vibe64-access-id"]).filter(Boolean));
    assert.deepEqual(standIn.storage.keys().filter((one) => one.state !== "DELETED" && !named.has(one.accessId)).map((one) => one.accessId), [], `${what}: a key no secret names`);
  }
});

test("taking the app offline again after a secret's delete failed part way removes what the first left: every secret of its services and their bucket keys", async () => {
  const { standIn, adapter, run, record } = googleWorld();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  standIn.refuseOnce((request) => request.api === "secretmanager" && request.method === "DELETE" && request.path.endsWith("/secrets/shop-web-SESSION_SECRET"));
  const cut = await takeOffline(adapter, first.record, { pause: () => standIn.advance() }).catch((error) => error);
  assert.equal(cut?.status, 503, String(cut?.stack ?? cut));

  const offline = await takeOffline(adapter, first.record, { pause: () => standIn.advance() });
  assert.deepEqual(Object.keys(offline.items).sort(), ["resource.database", "resource.files"]);
  assert.deepEqual([standIn.run.service("shop-web"), standIn.compute.group("shop-workers")], [null, null]);
  assert.deepEqual(standIn.platform.secrets().map((secret) => secret.name.split("/").pop()), ["shop-database-password"]);
  assert.deepEqual(standIn.storage.keys().map((key) => key.state), ["DELETED", "DELETED"]);
});

test("deleting a resource again after one of its keys' deletes failed part way removes what the first left: its keys' secrets and their keys", async () => {
  const { standIn, adapter, run, record } = googleWorld();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const stack = workersStack(undefined, WORKERS_RESOURCES.filter((one) => one.resource.id === "database"));
  standIn.refuseOnce((request) => request.api === "secretmanager" && request.method === "DELETE" && request.path.endsWith("-shop-workers-key"));
  const cut = await deleteResource(adapter, first.record, stack.needs, { name: "files", typed: "files" }).catch((error) => error);
  assert.equal(cut?.status, 503, String(cut?.stack ?? cut));

  const kept = await deleteResource(adapter, first.record, stack.needs, { name: "files", typed: "files" });
  assert.equal(kept.items["resource.files"], undefined);
  assert.deepEqual(standIn.storage.buckets().filter((one) => one.name.startsWith("shop-files-")), []);
  assert.deepEqual(standIn.platform.secrets().filter((secret) => secret.name.endsWith("-key")).map((secret) => secret.name), []);
  assert.deepEqual(standIn.storage.keys().map((key) => key.state), ["DELETED", "DELETED"]);
});

test("a build that failed is built again by the next Deploy of the same upload, which goes live", async () => {
  const { standIn, run, record } = googleWorld();
  standIn.faults.buildFails = true;
  const failed = await run({ record, commit: "c1" });
  assert.equal(failed.outcome, "failed", failed.message);
  assert.match(failed.message, /did not build \(FAILURE\)/u);
  const builds = standIn.platform.builds().length;

  standIn.faults.buildFails = false;
  const again = await run({ record: failed.record, commit: "c1" });
  assert.equal(again.outcome, "live", again.message);
  assert.ok(standIn.platform.builds().length > builds, "a new build of the same upload");

  // A running service's new release whose build fails fails that Deploy, never built again within it; the next builds it.
  standIn.faults.buildFails = true;
  const broken = await run({ record: again.record, commit: "c2", maxSteps: 120 });
  assert.equal(broken.outcome, "failed", broken.message);
  assert.match(broken.message, /did not build \(FAILURE\)/u);
  standIn.faults.buildFails = false;
  const fixed = await run({ record: broken.record, commit: "c2" });
  assert.equal(fixed.outcome, "live", fixed.message);
});
