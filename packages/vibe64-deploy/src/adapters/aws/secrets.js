// Production's secrets at AWS (secrets.js's contract): one Secrets Manager secret per name,
// vibe64/<deployment id>/secrets/<NAME>, tagged as the deployment's and vibe64-kind=secret, the value the whole of its
// SecretString. Its revision is the version AWSCURRENT names. A set is one PutSecretValue (a CreateSecret the first
// time) whose ClientRequestToken, which becomes the version's id, is a UUID of the engine's key, so a set made twice
// answers the version it made; with no read-modify-write, no set loses another. A remove tags the secret vibe64-removed
// and deletes nothing: the version a running task or machine pins stays readable to it, and a new one started from it
// still starts.
//
// Services are given references, never values (services.js): each listed secret at its version, ECS's
// `<arn>:::<versionId>` and a machine's spec with an empty key, the whole of the secret (machine.sh). Once a Deploy is
// live, `deployed` moves the adapter's own staging label VIBE64DEPLOYED to each version it pinned, so none is a version
// Secrets Manager drops past its 100, takes from each service's role the read of every secret it no longer runs
// (services.js narrowSecretReads), deletes, recoverable for a week, each removed secret and each service's JSON
// secret of before (`vibe64/<id>/services/<item>`) that no service runs, then has the services' superseded revisions
// and template versions removed (services.js pruneSuperseded).
//
// ListSecrets may answer what it held up to five minutes ago (AWS's API reference), so it only finds the names: each
// secret's version, tags and deletion are read with DescribeSecret, which answers what it holds now. A secret made
// moments ago may be missing from ListSecrets for those minutes.
import { createHash, randomUUID } from "node:crypto";

import { LABEL } from "../../record.js";
import { productionSecretsOf, secretError } from "../../secrets.js";
import { SECRET_READS_MOST, notOurs, unless } from "./base.js";
import { adapterError, keyValueTags, tagsOf } from "./context.js";
import { asList } from "./xml.js";

const KIND_TAG = "vibe64-kind";
const REMOVED_TAG = "vibe64-removed";
const DEPLOYED_STAGE = "VIBE64DEPLOYED";
const RECOVERY_DAYS = 7;

/** Where this deployment's secrets live, by kind: `vibe64/<id>/` (secrets/, services/, resources/). */
const deploymentPrefix = (ctx) => `vibe64/${ctx.own().id}/`;
const secretsPrefix = (ctx) => `${deploymentPrefix(ctx)}secrets/`;
/** A Production secret's name at AWS. */
const pathOf = (ctx, name) => `${secretsPrefix(ctx)}${name}`;
const dateOf = (seconds) => (seconds === undefined || seconds === null ? null : new Date(Number(seconds) * 1000).toISOString());
const versionStaged = (described, stage) => Object.entries(described?.VersionIdsToStages ?? {}).find(([, stages]) => asList(stages).includes(stage))?.[0] ?? null;

/** The engine's key as a UUID, the version a set makes: the same key, the same version. */
function versionTokenOf(idempotencyKey) {
  if (!idempotencyKey) return randomUUID();
  const hex = createHash("sha256").update(String(idempotencyKey)).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** A secret as Secrets Manager holds it now, or null where there is none. */
function describe(ctx, secretId) {
  return unless(["ResourceNotFoundException"], () => ctx.client.json("secretsmanager", "DescribeSecret", { SecretId: secretId }));
}

/** Whether a secret is one of this deployment's Production secrets the list shows: its own, neither removed nor deleted. */
const shown = (ctx, described) => Boolean(described) && ctx.isOwn(described.Tags) && !described.DeletedDate && !(REMOVED_TAG in tagsOf(described.Tags));

/** The deployment's own secrets whose names start with `prefix`, as ListSecrets names them (it may lag). */
async function secretsUnder(ctx, prefix) {
  const found = [];
  let token;
  do {
    const page = await ctx.client.json("secretsmanager", "ListSecrets", { Filters: [{ Key: "name", Values: [prefix] }], MaxResults: 100, ...(token ? { NextToken: token } : {}) });
    found.push(...asList(page.SecretList).filter((one) => String(one.Name).startsWith(prefix) && ctx.isOwn(one.Tags)));
    token = page.NextToken || undefined;
  } while (token);
  return found;
}

/**
 * Each secret of `secretRefs` (`[{ name, revision }]`, the list a Deploy read) as a service's reference: its ARN, no
 * key (the whole of it) and the version listed. One the deployment doesn't hold is refused.
 * @returns {Promise<Record<string, { arn: string, key: "", versionId: string }>>}
 */
async function secretRefsOf(ctx, secretRefs = []) {
  const refs = {};
  for (const { name, revision } of secretRefs) {
    const described = await describe(ctx, pathOf(ctx, name));
    if (!described || !ctx.isOwn(described.Tags) || described.DeletedDate) {
      throw adapterError("aws_secret_missing", `Production's secret ${name} isn't at AWS any more. Look at Production's secrets again, then deploy.`);
    }
    refs[name] = { arn: described.ARN, key: "", versionId: String(revision) };
  }
  return refs;
}

/** What a service runs of Production's secrets: the version of each its spec pins. @param {{ secrets?: Record<string, any> }} spec */
function secretRevisionsOf(ctx, spec) {
  const marker = `:secret:${secretsPrefix(ctx)}`;
  return Object.fromEntries(Object.entries(spec.secrets ?? {})
    .filter(([, ref]) => ref.key === "" && String(ref.arn).includes(marker) && ref.versionId)
    .map(([name, ref]) => [name, ref.versionId]));
}

/**
 * The adapter's ProductionSecrets of its own deployment (`where` `{ deploymentId, app }`), or null for a machine's app,
 * which AWS has none of.
 * @param {any} ctx
 * @param {{ deploymentId?: string, app?: string, vps?: string }} where
 * @param {() => Promise<Set<string>>} narrowReads once live, narrows each service's role to the secrets it runs
 *   (services.js narrowSecretReads), answering their ARNs
 * @param {() => Promise<void>} pruneSuperseded once live and the secrets let go of, removes the revisions, template
 *   versions and specs no service runs or ran last (services.js pruneSuperseded)
 */
function secretsOf(ctx, where, narrowReads, pruneSuperseded) {
  if (!where?.deploymentId) return null;
  const { id, app, environment } = ctx.own();
  if (where.deploymentId !== id || (where.app !== undefined && where.app !== app)) {
    throw new TypeError(`This AWS adapter acts for ${app}'s deployment ${id}, not ${where.app ?? "an app"}'s ${where.deploymentId}.`);
  }
  const { client } = ctx;
  const notFound = (name) => secretError("secret_not_found", `Production has no secret ${name} at AWS.`, { name });

  return productionSecretsOf({
    applies: "deploy",
    // What a service's role holds (base.js): those it runs and those a Deploy gives it, until it is live.
    readsMost: SECRET_READS_MOST,
    async list() {
      const listed = [];
      for (const one of await secretsUnder(ctx, secretsPrefix(ctx))) {
        const name = one.Name.slice(secretsPrefix(ctx).length);
        if (name.includes("/")) continue;
        const described = await describe(ctx, one.ARN);
        if (shown(ctx, described)) listed.push({ name, revision: versionStaged(described, "AWSCURRENT"), setAt: dateOf(described.LastChangedDate) });
      }
      return listed;
    },
    async read(name) {
      const described = await describe(ctx, pathOf(ctx, name));
      if (!shown(ctx, described)) throw notFound(name);
      const answer = await unless(["ResourceNotFoundException", "InvalidRequestException"],
        () => client.json("secretsmanager", "GetSecretValue", { SecretId: described.ARN, VersionStage: "AWSCURRENT" }));
      if (!answer) throw notFound(name);
      return { name, value: answer.SecretString, revision: answer.VersionId, setAt: dateOf(described.LastChangedDate) };
    },
    async set(name, value, { idempotencyKey } = {}) {
      const path = pathOf(ctx, name);
      const token = versionTokenOf(idempotencyKey);
      const described = await describe(ctx, path);
      if (described && !ctx.isOwn(described.Tags)) throw notOurs("The secret", path);
      let answer;
      if (!described) {
        try {
          answer = await client.json("secretsmanager", "CreateSecret", {
            Name: path, Description: `Vibe64: Production secret ${name}`, SecretString: value, ClientRequestToken: token,
            Tags: keyValueTags({ [LABEL.deployment]: id, [LABEL.app]: app, [LABEL.environment]: environment, [KIND_TAG]: "secret" })
          });
        } catch (error) {
          // Made by another writer since the read: the set is tried again (productionSecretsOf).
          if (error?.code === "ResourceExistsException") throw secretError("secret_conflict", `Another change made ${name} at AWS at the same moment.`, { name });
          throw error;
        }
      } else {
        // Removed before: restored from its deletion if a Deploy deleted it, its removal untagged, then given the value.
        if (described.DeletedDate) await client.json("secretsmanager", "RestoreSecret", { SecretId: described.ARN });
        if (REMOVED_TAG in tagsOf(described.Tags)) await client.json("secretsmanager", "UntagResource", { SecretId: described.ARN, TagKeys: [REMOVED_TAG] });
        answer = await client.json("secretsmanager", "PutSecretValue", { SecretId: described.ARN, SecretString: value, ClientRequestToken: token });
      }
      return { name, revision: answer.VersionId, setAt: new Date(ctx.now()).toISOString() };
    },
    async remove(name) {
      const described = await describe(ctx, pathOf(ctx, name));
      if (!shown(ctx, described)) throw notFound(name);
      await client.json("secretsmanager", "TagResource", { SecretId: described.ARN, Tags: [{ Key: REMOVED_TAG, Value: new Date(ctx.now()).toISOString() }] });
      return { name, removed: true };
    },
    async deployed(listed) {
      const pinned = new Map(listed.map(({ name, revision }) => [name, String(revision)]));
      for (const [name, revision] of pinned) {
        const described = await describe(ctx, pathOf(ctx, name));
        if (!described || !ctx.isOwn(described.Tags) || described.DeletedDate) continue;
        const from = versionStaged(described, DEPLOYED_STAGE);
        if (from === revision) continue;
        await client.json("secretsmanager", "UpdateSecretVersionStage", {
          SecretId: described.ARN, VersionStage: DEPLOYED_STAGE, MoveToVersionId: revision, ...(from ? { RemoveFromVersionId: from } : {})
        });
      }
      // Each service's role reads what it runs alone, then what none of them runs goes: a removed secret this Deploy no
      // longer gave, a service's JSON secret of before.
      const inUse = await narrowReads();
      const prefix = deploymentPrefix(ctx);
      for (const one of await secretsUnder(ctx, prefix)) {
        const [kind, key] = one.Name.slice(prefix.length).split("/");
        if (!(kind === "services" || (kind === "secrets" && !pinned.has(key)))) continue;
        const described = await describe(ctx, one.ARN);
        if (!described || !ctx.isOwn(described.Tags) || described.DeletedDate || inUse.has(described.ARN)) continue;
        if (kind === "secrets" && !(REMOVED_TAG in tagsOf(described.Tags))) continue;
        await unless(["ResourceNotFoundException", "InvalidRequestException"],
          () => client.json("secretsmanager", "DeleteSecret", { SecretId: described.ARN, RecoveryWindowInDays: RECOVERY_DAYS }));
      }
      await pruneSuperseded();
    }
  });
}

export { secretRefsOf, secretRevisionsOf, secretsOf };
