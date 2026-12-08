import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";

import { vibe64DeploymentInspection } from "../../packages/vibe64-genesis/src/server/applicationDeployment.js";
import {
  bindingMayStayUnset,
  normalizeResourceEnvironment,
  preferredAlternative,
  requiredAlternative,
  resourceDeclarationDiagnostics,
  resourceKindIsDatabase,
  resourceSemanticIsSecret,
  satisfiedAlternative,
  SECRETS_RESOURCE_KIND
} from "../../packages/vibe64-project/src/server/resourceEnvironment.js";
import { NEED_KINDS, needsProblem } from "../../packages/vibe64-deploy/src/needs.js";
import { needsOfStack } from "../../packages/vibe64-deploy/src/needsOfStack.js";
import { declarationNeeds, needFieldOf } from "../../packages/vibe64-deploy/src/adapters/mobilynet/needs.js";
import { bindingExportLines } from "../../packages/vibe64-deploy/src/image.js";
import { missingSecrets } from "../../packages/vibe64-deploy/src/secrets.js";
import { needsWithSources, outsideResources } from "../../packages/vibe64-deploy/src/sources.js";
import { servicePackages } from "../../packages/vibe64-deploy/src/adapters/mobilynet/declaration.js";
import { settingsPerService, withRootFile } from "../../packages/vibe64-deploy/src/package.js";
import { createMobilynetAdapter } from "../../packages/vibe64-deploy/src/adapters/mobilynet/index.js";
import { planOf } from "../../packages/vibe64-deploy/src/plan.js";
import { newRecord } from "../../packages/vibe64-deploy/src/record.js";
import { deploy } from "../../packages/vibe64-deploy/src/steps.js";
import { UNSUPPORTED as GOOGLE_UNSUPPORTED } from "../../packages/vibe64-deploy/src/adapters/google/prices.js";
import { MEMOBOT_DEPLOYMENT_LINES, MEMOBOT_RESOURCES } from "../fixtures/deploymentServices.js";
import { world } from "./vibe64DeployStandInHelpers.js";

// A secrets store (kind `secrets`): an OpenBao KV version 2 engine's mount and the app's own path in it, and the transit
// engine's mount and the app's own key, at an address, signed in to by AppRole, and the private CA its TLS uses where it
// has one. Every environment binds the same seven names, and may bind the CA's; Production's comes from mobilynet's
// openbao-2.
const BINDINGS = Object.freeze({
  url: "SECRETS_URL", mount: "SECRETS_MOUNT", path: "SECRETS_PATH", roleId: "SECRETS_ROLE_ID", secretId: "SECRETS_SECRET_ID",
  transitMount: "SECRETS_TRANSIT_MOUNT", transitKey: "SECRETS_TRANSIT_KEY"
});
const SEMANTICS = Object.freeze(["url", "mount", "path", "roleId", "secretId", "transitMount", "transitKey"]);
// A store whose TLS uses a private CA gives it too (mobilynet's openbao-2 does): a PEM, several lines, never a secret.
const CA_BINDINGS = Object.freeze({ ...BINDINGS, caCertificate: "SECRETS_CA_CERTIFICATE" });
const CA_PEM = "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ2E=\nZXhhbXBsZQ==\n-----END CERTIFICATE-----\n";
const CONTRACT = "vibe64.resource-environment.v2";

function secretsResource(bindings = BINDINGS, extra = {}) {
  return {
    component: "app",
    resource: { id: "vault", kind: "secrets", environmentAlternatives: [{ bindings, preferred: true }], optionalBindings: {}, ...extra }
  };
}

test("a secrets resource binds url, mount, path, roleId, secretId, transitMount and transitKey, may bind caCertificate, and the refusal names what is wrong", () => {
  assert.equal(SECRETS_RESOURCE_KIND, "secrets");
  assert.deepEqual(resourceDeclarationDiagnostics([secretsResource()]), []);
  const { mount: _mount, secretId: _secretId, transitKey: _transitKey, ...partial } = BINDINGS;
  const [refused] = resourceDeclarationDiagnostics([secretsResource({ ...partial, token: "SECRETS_TOKEN" })]);
  assert.equal(refused.code, "vibe64_secrets_resource_bindings_invalid");
  assert.match(refused.message, /The secrets resource vault binds `url`, `mount`, `path`, `roleId`, `secretId`, `transitMount`, `transitKey` and may bind `caCertificate` in its preferred alternative/u);
  assert.match(refused.message, /It is missing `mount`, `secretId`, `transitKey`\./u);
  assert.match(refused.message, /It binds `token`, which a secrets resource does not take\./u);
  const [optional] = resourceDeclarationDiagnostics([secretsResource(undefined, { optionalBindings: { namespace: "BAO_NAMESPACE" } })]);
  assert.match(optional.message, /A secrets resource takes no optionalBindings\./u);
});

test("a host serves a secrets store's seven values to the names the Stack binds, its url and secret id held as secrets", () => {
  const values = { url: "http://127.0.0.1:18200", mount: "secret", path: "development-0123456789abcdef", roleId: "development-0123456789abcdef", secretId: "s".repeat(43),
    transitMount: "transit", transitKey: "development-0123456789abcdef" };
  const contribution = normalizeResourceEnvironment([secretsResource()], {
    contract: CONTRACT,
    resourceValues: [{ declaration: { component: "app", id: "vault", kind: "secrets" }, values }]
  }, { requireDatabaseTool: false });
  assert.deepEqual(contribution.environment, {
    SECRETS_URL: values.url, SECRETS_MOUNT: "secret", SECRETS_PATH: values.path, SECRETS_ROLE_ID: values.roleId, SECRETS_SECRET_ID: values.secretId,
    SECRETS_TRANSIT_MOUNT: "transit", SECRETS_TRANSIT_KEY: values.transitKey
  });
  assert.deepEqual(SEMANTICS.map(resourceSemanticIsSecret), [true, false, false, false, true, false, false]);
  assert.equal(contribution.secretKeys.has("SECRETS_SECRET_ID"), true);
  assert.equal(contribution.sources.SECRETS_SECRET_ID, "vibe64-host:managed-resource:secrets:vault");
  assert.throws(() => normalizeResourceEnvironment([secretsResource()], { contract: CONTRACT, resourceValues: [] }), {
    code: "vibe64_managed_resource_missing"
  });
});

test("a secrets resource may bind caCertificate, the store's private CA: not a secret, several lines kept whole, and unset where the store gives none", () => {
  assert.deepEqual(resourceDeclarationDiagnostics([secretsResource(CA_BINDINGS)]), []);
  assert.equal(resourceSemanticIsSecret("caCertificate"), false);
  assert.equal(bindingMayStayUnset("secrets", "caCertificate"), true);
  assert.deepEqual(SEMANTICS.filter((semantic) => bindingMayStayUnset("secrets", semantic)), [], "every other value is always given");
  assert.equal(bindingMayStayUnset("bucket", "driver"), false, "a bucket's driver, once bound, is always given");
  const values = { url: "https://vault.shop.internal:8200", mount: "secret", path: "p", roleId: "r", secretId: "s".repeat(43), transitMount: "transit", transitKey: "p" };
  const served = (given) => normalizeResourceEnvironment([secretsResource(CA_BINDINGS)], {
    contract: CONTRACT,
    resourceValues: [{ declaration: { component: "app", id: "vault", kind: "secrets" }, values: given }]
  }, { requireDatabaseTool: false });
  const withCa = served({ ...values, caCertificate: CA_PEM });
  assert.equal(withCa.environment.SECRETS_CA_CERTIFICATE, CA_PEM, "the PEM reaches the name whole, line ends and all");
  assert.equal(withCa.secretKeys.has("SECRETS_CA_CERTIFICATE"), false);
  assert.equal(withCa.sources.SECRETS_CA_CERTIFICATE, "vibe64-host:managed-resource:secrets:vault");
  // A store on plain http (the workspace's own OpenBao) gives no CA: the name stays unset, never invented.
  const withoutCa = served(values);
  assert.equal(Object.hasOwn(withoutCa.environment, "SECRETS_CA_CERTIFICATE"), false);
  assert.equal(withoutCa.environment.SECRETS_URL, values.url);
  const { resource } = secretsResource(CA_BINDINGS);
  assert.ok(satisfiedAlternative(resource, withoutCa.environment), "the store is ready without its CA");
  assert.equal(requiredAlternative(resource, withoutCa.environment), null);
  assert.equal(satisfiedAlternative(resource, { ...withoutCa.environment, SECRETS_URL: "" }), null, "every other value is still needed");
  const { secretId: _secretId, ...withoutSecretId } = values;
  assert.throws(() => served(withoutSecretId), { code: "vibe64_resource_environment_value_missing" }, "only the CA may be left out");
});

test("Production takes a secrets store's caCertificate as its link's field of the same name, an outside store's as a setting that may stay empty, and the serve script keeps its lines", async () => {
  assert.deepEqual(NEED_KINDS.secrets.bindings, [...SEMANTICS, "caCertificate"]);
  const deployment = vibe64DeploymentInspection({
    environment: { stackHash: "sha256:stack", resources: [...MEMOBOT_RESOURCES, secretsResource(CA_BINDINGS)] },
    section: { status: "ready", stackHash: "sha256:stack", lines: [...MEMOBOT_DEPLOYMENT_LINES], components: [], source: "project" }
  });
  const { needs } = needsOfStack(deployment, { preferredAlternative, resourceKindIsDatabase });
  assert.deepEqual(needs.resources.find((one) => one.id === "vault"), { id: "vault", kind: "secrets", bindings: { ...CA_BINDINGS } });
  assert.equal(needsProblem(needs), "");
  assert.equal(needFieldOf("secrets", "caCertificate"), "caCertificate");
  assert.deepEqual(declarationNeeds({ resources: [{ id: "vault", kind: "secrets", bindings: { ...CA_BINDINGS } }] })[0].settings, { ...CA_BINDINGS });
  // Kept outside, a store on a public CA's TLS gives none: the Deploy waits for every other setting, never for it.
  const outside = needsWithSources(needs, { vault: { source: "outside" } });
  const [vault] = outsideResources(outside);
  assert.deepEqual([vault.settings, vault.allowEmpty], [Object.values(CA_BINDINGS), ["SECRETS_CA_CERTIFICATE"]]);
  const waited = missingSecrets({ needs: outside, envRecords: [], listed: [] }).map((one) => one.name);
  assert.deepEqual(waited.filter((name) => name.startsWith("SECRETS_")), Object.values(BINDINGS));
  // In a container the provider gives the field as V64_VAULT_CA_CERTIFICATE; the serve script exports it whole.
  const lines = bindingExportLines({ resources: [{ id: "vault", kind: "secrets", bindings: { ...CA_BINDINGS } }] });
  assert.ok(lines.includes('export SECRETS_CA_CERTIFICATE="${V64_VAULT_CA_CERTIFICATE-}"'), lines.join("\n"));
  const exported = spawnSync("bash", ["-c", `set -euo pipefail\n${lines.join("\n")}\nprintf %s "$SECRETS_CA_CERTIFICATE"`], {
    encoding: "utf8", env: { PATH: process.env.PATH, V64_VAULT_CA_CERTIFICATE: CA_PEM }
  });
  assert.equal(exported.status, 0, exported.stderr);
  assert.equal(exported.stdout, CA_PEM);
});

test("Production's needs take a secrets store as a resource it makes, its bindings the kind's seven semantics and its CA", () => {
  assert.deepEqual(NEED_KINDS.secrets.bindings, [...SEMANTICS, "caCertificate"]);
  const deployment = vibe64DeploymentInspection({
    environment: { stackHash: "sha256:stack", resources: [...MEMOBOT_RESOURCES, secretsResource()] },
    section: { status: "ready", stackHash: "sha256:stack", lines: [...MEMOBOT_DEPLOYMENT_LINES], components: [], source: "project" }
  });
  const { needs, problems } = needsOfStack(deployment, { preferredAlternative, resourceKindIsDatabase });
  assert.deepEqual(problems ?? [], []);
  assert.deepEqual(needs.resources.find((one) => one.id === "vault"), { id: "vault", kind: "secrets", bindings: { ...BINDINGS } });
  assert.equal(needsProblem(needs), "");
  const wrong = { ...needs, resources: needs.resources.map((one) => (one.id === "vault" ? { ...one, bindings: { ...one.bindings, token: "X_TOKEN" } } : one)) };
  assert.equal(needsProblem(wrong), "needs.resources vault binds token, which a secrets resource has not, or a setting bound twice.");
});

test("at mobilynet a secrets store is a need of the secrets interface, each binding its field of the same name; AWS and Google refuse it with their reason", () => {
  assert.deepEqual(SEMANTICS.map((semantic) => needFieldOf("secrets", semantic)), SEMANTICS);
  assert.deepEqual(declarationNeeds({ resources: [{ id: "vault", kind: "secrets", bindings: { ...BINDINGS } }] }), [{
    interface: "secrets",
    as: "V64_VAULT",
    settings: { ...BINDINGS }
  }]);
  assert.match(GOOGLE_UNSUPPORTED.secrets, /^Google Cloud runs no OpenBao secrets store/u);
});

test("a Deploy at mobilynet's stand-in makes openbao-2 for the secrets store, priced in the plan, and every instance gets its settings, its https address and CA among them", async () => {
  const parts = world();
  parts.standIn.setQuota(parts.projectId, { vcpus: 96, memoryGib: 192 });
  const adapter = createMobilynetAdapter({ client: parts.client, project: parts.projectId, leases: true });
  const deployment = vibe64DeploymentInspection({
    environment: { stackHash: "sha256:stack", resources: [...MEMOBOT_RESOURCES, secretsResource(CA_BINDINGS)] },
    section: { status: "ready", stackHash: "sha256:stack", lines: [...MEMOBOT_DEPLOYMENT_LINES], components: [], source: "project" }
  });
  const { needs } = needsOfStack(deployment, { preferredAlternative, resourceKindIsDatabase });
  const record = newRecord({ app: "memobot", environment: "production", provider: { id: "mobilynet", project: parts.projectId } });
  const offer = await adapter.offer();
  assert.equal(offer.resources.secrets.app, "openbao-2");
  const plan = planOf({ needs, record, observed: await adapter.inventory(), offer, choices: {}, decisions: {} });
  assert.deepEqual(plan.problems, []);
  const vault = plan.resources.find((one) => one.id === "vault");
  assert.ok(vault, "the plan names the secrets store");
  assert.ok(plan.items.some((item) => item.kind === "resource" && item.name === "vault" && item.verb === "new"), "made new");

  const env = {
    AUTH_LOCAL_SESSION_SECRET: "session-1", MEMOBOT_VAULT_KEY: "vault-1", AUTH_LOCAL_SECOND_FACTOR_KEY: "second-1",
    MEMOBOT_FILES_PASSPHRASE: "files-1", MEMOBOT_COMPUTERS_SECRET: "computers-1", AUTH_LOCAL_SETUP_CODE: "setup-1",
    STRIPE_SECRET_KEY: "sk_test_1", MEMOBOT_OWNERS: "owner@example.com", MEMOBOT_MAX_COMPUTERS: "4"
  };
  const records = [
    { key: "STRIPE_SECRET_KEY", secret: true, services: ["web"] },
    { key: "MEMOBOT_OWNERS", secret: false },
    { key: "MEMOBOT_MAX_COMPUTERS", secret: false, services: ["computers"] }
  ];
  const settings = settingsPerService(needs, records);
  const { declarations } = servicePackages({ app: "memobot", deployment, needs, settings });
  const release = { id: "c1", archive: withRootFile(gzipSync(Buffer.alloc(1024)), "commit.txt", "c1").bytes, declarations, settings, env, domain: "memobot.example.com" };
  const result = await deploy({
    adapter, needs, record, choices: {}, decisions: {}, planHash: plan.hash, release, holder: "Vibe64 on laptop", pause: () => parts.standIn.advance()
  });
  assert.equal(result.outcome, "live", result.message);
  const hosted = parts.standIn.hosted.service(result.record.items["resource.vault"].id);
  assert.deepEqual([hosted.app, hosted.name], ["openbao-2", "memobot-vault"]);
  const output = JSON.stringify({ result, plan });
  for (const serviceKey of ["service.web", "service.computers"]) {
    const instances = parts.standIn.services.instances(result.record.items[serviceKey].id).filter((one) => one.rotation !== "gone");
    assert.ok(instances.length > 0);
    for (const instance of instances) {
      const environment = instance.environment;
      assert.match(environment.SECRETS_URL, /^https:\/\/memobot-vault\.[a-z0-9-]+\.internal:8200$/u, "openbao-2 serves its own TLS");
      assert.match(environment.SECRETS_CA_CERTIFICATE, /^-----BEGIN CERTIFICATE-----\n[\s\S]+\n-----END CERTIFICATE-----\n$/u, "its private CA, whole");
      assert.equal(instance.secrets["V64_VAULT.caCertificate"], undefined, "the CA is no secret");
      assert.equal(environment.SECRETS_MOUNT, "secret");
      assert.match(environment.SECRETS_ROLE_ID, /^lnk_[A-Za-z0-9]+$/u);
      assert.match(environment.SECRETS_PATH, /^csm_[a-z2-7]{16}$/u, "the path is its consumer's and need's, not the link's");
      assert.match(environment.SECRETS_SECRET_ID, /^[A-Za-z0-9_-]{43}$/u);
      assert.deepEqual([environment.SECRETS_TRANSIT_MOUNT, environment.SECRETS_TRANSIT_KEY], ["transit", environment.SECRETS_PATH],
        "its transit key is its consumer's own too");
      assert.equal(instance.secrets["V64_VAULT.secretId"], environment.SECRETS_SECRET_ID, "the secret id is held as a secret");
      assert.equal(output.includes(environment.SECRETS_SECRET_ID), false, "no secret id in what the Deploy answers");
    }
  }
});
