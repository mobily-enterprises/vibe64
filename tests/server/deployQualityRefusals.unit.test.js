import assert from "node:assert/strict";
import test from "node:test";

import { AwsError, createAwsClient } from "../../packages/vibe64-deploy/src/adapters/aws/client.js";
import { STANDIN_KEYS } from "../../packages/vibe64-deploy/src/adapters/aws/standIn.js";
import { fault } from "../../packages/vibe64-deploy/src/adapters/aws/standIn/wire.js";
import { GoogleError, createGoogleClient } from "../../packages/vibe64-deploy/src/adapters/google/client.js";
import { MobilynetError, createMobilynetClient } from "../../packages/vibe64-deploy/src/adapters/mobilynet/client.js";
import { createPrebuiltCalls } from "../../packages/vibe64-deploy/src/adapters/mobilynet/prebuilt.js";
import { mobilynetSecretsOf } from "../../packages/vibe64-deploy/src/adapters/mobilynet/secrets.js";
import { labelsFor } from "../../packages/vibe64-deploy/src/record.js";
import { workersStack } from "../fixtures/deployWorkersApp.js";
import { awsWorld, releaseOf } from "./deployAwsHelpers.js";
import { refuseNetwork } from "./deployNoNetwork.js";

// Quality pass: what a person reads when a provider does not answer, answers something that is not an answer, or refuses
// a write, and the AWS steps asked again while the first is still under way.

const network = refuseNetwork();
test.after(() => {
  network.restore();
  assert.deepEqual(network.attempts, [], "nothing reached for the network");
});

// What Node's fetch throws when the name does not resolve: "fetch failed", the real reason on its cause.
const unresolved = () => new TypeError("fetch failed", {
  cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.example.com"), { code: "ENOTFOUND", hostname: "api.example.com" })
});

test("a request nobody answered says why in AWS's and Google's words, not only \"fetch failed\"", async () => {
  const aws = createAwsClient({ region: "us-east-1", credential: STANDIN_KEYS, fetch: async () => { throw unresolved(); } });
  const awsError = await aws.json("ecs", "DescribeClusters", { clusters: [] }).catch((caught) => caught);
  assert.ok(awsError instanceof AwsError);
  assert.equal(awsError.message, "AWS ecs did not answer: fetch failed (ENOTFOUND api.example.com)");
  assert.deepEqual([awsError.code, awsError.retryable], ["unreachable", true]);

  const google = createGoogleClient({ credential: "token", fetch: async () => { throw unresolved(); } });
  const googleError = await google.call("run", "GET", "v2/x").catch((caught) => caught);
  assert.ok(googleError instanceof GoogleError);
  assert.equal(googleError.message, "Google did not answer: fetch failed (ENOTFOUND api.example.com)");
  assert.deepEqual([googleError.code, googleError.retryable], ["unreachable", true]);

  // With no reason to give, the message is what it was.
  const plain = createGoogleClient({ credential: "token", fetch: async () => { throw new TypeError("fetch failed"); } });
  assert.equal((await plain.call("run", "GET", "v2/x").catch((caught) => caught)).message, "Google did not answer: fetch failed");
});

test("a 2xx answer that is not JSON is mobilynet not answering, tried again, not an answer for the caller to take apart", async () => {
  const page = "<html><body>Sign in to the network</body></html>";
  const client = createMobilynetClient({ baseUrl: "https://api.mobilynet.test", credential: "mnk_test", fetch: async () => new Response(page, { status: 200 }) });
  for (const read of [() => client.readService("svc_1"), () => client.listVpsApps("vps_1")]) {
    const error = await read().catch((caught) => caught);
    assert.ok(error instanceof MobilynetError, String(error));
    assert.deepEqual([error.status, error.code, error.message, error.retryable], [200, "http_200", "mobilynet's answer was not JSON.", true]);
  }
});

test("a prebuilt release mobilynet refuses under several fields says every one, the first as its field", async () => {
  const refused = new MobilynetError({
    status: 422,
    code: "validation_failed",
    message: "The release was refused.",
    details: { fieldErrors: { signature: "The release carries no signature.", declaration: "The declaration isn't the one the manifest names.", output: "output.tar is 5 bytes. " } }
  });
  const calls = createPrebuiltCalls({ client: { releasePrebuilt: async () => { throw refused; } }, calls: {} });
  const error = await calls.releasePrebuilt({ vps: "vps_1", app: "shop", output: { path: "/none", sha256: "0".repeat(64) }, manifest: Buffer.from("{}"), signature: "x" }).catch((caught) => caught);
  assert.deepEqual([error.code, error.field, error.retryable], ["prebuilt_refused", "signature", false]);
  assert.equal(error.message, "The release carries no signature. Also refused: “declaration” The declaration isn't the one the manifest names; “output” output.tar is 5 bytes.");
  assert.deepEqual(error.details.fieldErrors, refused.details.fieldErrors, "mobilynet's own words stay in the details");

  const single = new MobilynetError({ status: 422, code: "validation_failed", message: "Refused.", details: { fieldErrors: { signature: "The release carries no signature." } } });
  const alone = createPrebuiltCalls({ client: { releasePrebuilt: async () => { throw single; } }, calls: {} });
  assert.equal((await alone.releasePrebuilt({ vps: "vps_1", app: "shop", output: { path: "/none", sha256: "0".repeat(64) }, manifest: Buffer.from("{}"), signature: "x" }).catch((caught) => caught)).message,
    "The release carries no signature.");
});

test("a 404 on writing a secret stays mobilynet's own words; on reading or removing one it is that secret missing", async () => {
  const gone = () => new MobilynetError({ status: 404, code: "not_found", message: "No such project." });
  const refuse = async () => { throw gone(); };
  const adapters = [
    ["an app's", mobilynetSecretsOf({ client: {}, calls: { putAppSecret: refuse, readAppSecret: refuse, deleteAppSecret: refuse } }, { app: "shop" })],
    ["a machine app's", mobilynetSecretsOf({ client: { putVpsAppSecret: refuse, readVpsAppSecret: refuse, deleteVpsAppSetting: refuse }, calls: {} }, { vps: "vps_1", app: "shop" })]
  ];
  for (const [which, secrets] of adapters) {
    const set = await secrets.set("API_KEY", "a value", { idempotencyKey: "k1" }).catch((caught) => caught);
    assert.deepEqual([set.status, set.code, set.message], [404, "not_found", "No such project."], `${which} write`);
    const read = await secrets.read("API_KEY").catch((caught) => caught);
    assert.equal(read.code, "secret_not_found", `${which} read`);
    const removed = await secrets.remove("API_KEY", { idempotencyKey: "k2" }).catch((caught) => caught);
    assert.equal(removed.code, "secret_not_found", `${which} removal`);
  }
});

test("a private-names creation asked again while AWS is still making them waits for the next step instead of failing the Deploy", async () => {
  const { standIn, adapter, record } = awsWorld();
  // AWS answers a repeated CreatorRequestId with DuplicateRequest, not with the first operation (the stand-in's own way).
  const create = standIn.handlers.servicediscovery.CreatePrivateDnsNamespace;
  let creations = 0;
  standIn.handlers.servicediscovery.CreatePrivateDnsNamespace = (body) => {
    creations += 1;
    if (creations > 1) throw fault(400, "DuplicateRequest", "The operation is already in progress.");
    return create(body);
  };
  standIn.handlers.servicediscovery.ListNamespaces = () => ({ Namespaces: [] });
  standIn.handlers.servicediscovery.GetOperation = () => ({ Operation: { Status: "SUBMITTED" } });
  const spec = { name: adapter.hostedName("shop", "files"), kind: "bucket", size: "standard", labels: labelsFor(record, { kind: "resource", name: "files" }) };
  let outcome = null;
  for (let tries = 0; tries < 40 && creations < 2; tries += 1) {
    outcome = await adapter.createResource(spec).catch((caught) => caught);
    standIn.advance();
  }
  assert.equal(creations, 2, "the creation was asked a second time");
  assert.deepEqual([outcome.code, outcome.retryable, outcome.message], ["aws_names_pending", true, "AWS is still making the deployment's private names."]);
});

test("a build started again after one failed is a new build at once, not CodeBuild's failed one answered again for five minutes", async () => {
  const { standIn, adapter } = awsWorld();
  const settled = async (call) => {
    for (let tries = 0; tries < 30; tries += 1) {
      try {
        return await call();
      } catch (error) {
        if (error?.retryable !== true) throw error;
        standIn.advance();
      }
    }
    throw new Error("never settled");
  };
  const release = releaseOf("c1", workersStack());
  const upload = adapter.serviceUpload(release.archive, release.declarations.web);
  standIn.faults.buildFails = true;
  await settled(() => adapter.uploadRelease("shop-web", upload));
  standIn.advance();
  assert.deepEqual(standIn.view().builds.map((one) => one.buildStatus), ["FAILED"]);

  standIn.faults.buildFails = false;
  await settled(() => adapter.uploadRelease("shop-web", upload));
  assert.equal(standIn.view().builds.length, 2, "the second upload started its own build");
  standIn.advance();
  assert.deepEqual(standIn.view().builds.map((one) => one.buildStatus), ["FAILED", "SUCCEEDED"]);
});
