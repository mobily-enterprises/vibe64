import { randomBytes } from "node:crypto";

import { LABEL } from "../../record.js";
import { needSetting } from "../../image.js";
import { CONSUMER_LABEL, last } from "./base.js";
import { GoogleError } from "./client.js";
import { bucketNameOf, engineLabels, googleLabels, SHARED_LABEL } from "./names.js";
import { DATA_DISK_GIB } from "./prices.js";

// The Google Cloud adapter's resources: a database as a Cloud SQL instance on a private address of the shared network,
// a bucket as Cloud Storage, and the credentials each gives a service: the database's one login (its password in
// Secret Manager), a bucket's HMAC key of the service's own account.

const DATABASE_VERSIONS = Object.freeze({ postgresql: "POSTGRES_16", mysql: "MYSQL_8_4" });
const DATABASE_PORTS = Object.freeze({ postgresql: "5432", mysql: "3306" });
// The objects a step deletes from a bucket it is deleting, at most, before it asks to be tried again.
const OBJECTS_PER_DELETE = 1000;

function createGoogleResources(g) {
  const {
    call, listAll, orNull, orExisting, project, region, P, networkUrl, sql, secrets, ids, kindOf, failed, sqlDone, peering, emailOf,
    shareSecret, putSecret, secretValue, secretsOf
  } = g;

  // --- Resources and their credentials ------------------------------------------------------------------------------

  const STATES = Object.freeze({ RUNNABLE: "running", PENDING_CREATE: "creating", MAINTENANCE: "updating", FAILED: "failed", SUSPENDED: "failed" });
  /** A Cloud SQL instance as the inventory reads it. */
  const databaseThing = (one) => ({
    id: ids.database(one.name), name: one.name, kind: "resource", labels: engineLabels(one.settings?.userLabels), size: one.settings?.tier ?? null,
    resourceKind: String(one.databaseVersion ?? "").startsWith("POSTGRES") ? "postgresql" : String(one.databaseVersion ?? "").startsWith("MYSQL") ? "mysql" : null,
    state: STATES[one.state] ?? "updating", lastError: one.state === "FAILED" ? { message: `Cloud SQL reports ${one.name} failed.` } : null,
    privateAddress: (one.ipAddresses ?? []).find((address) => address.type === "PRIVATE")?.ipAddress ?? null
  });
  /** A bucket as the inventory reads it. */
  const bucketThing = (one) => ({
    id: ids.bucket(one.name), name: one.name, kind: "resource", labels: engineLabels(one.labels), size: "standard", resourceKind: "bucket",
    state: "running", lastError: null
  });

  /** The project's Cloud SQL instances and buckets, as the inventory reads them, the build bucket left out. */
  async function resourcesNow() {
    const [databases, buckets] = await Promise.all([
      listAll("sqladmin", `v1/${P}/instances`, "items", {}, { pageSize: "maxResults" }),
      listAll("storage", "storage/v1/b", "items", { project }, { pageSize: "maxResults" })
    ]);
    return [...databases.map(databaseThing), ...buckets.filter((one) => !one.labels?.[SHARED_LABEL]).map(bucketThing)];
  }

  /**
   * One resource by its id, read alone as resourcesNow reads it, or null once it is gone (a bucket name another
   * customer holds since, which answers 403, is gone too): what a step about that one resource reads, whatever else the
   * project holds.
   */
  async function resourceOf(id) {
    if (kindOf(id) === "database") {
      const one = await orNull(() => sql("GET", `instances/${last(id)}`));
      return one ? databaseThing(one) : null;
    }
    const one = await orNull(() => call("storage", "GET", `storage/v1/b/${last(id)}`)).catch((error) => {
      if (error?.status === 403) return null;
      throw error;
    });
    return one && !one.labels?.[SHARED_LABEL] ? bucketThing(one) : null;
  }

  // --- Ownership --------------------------------------------------------------------------------------------------------

  /**
   * Whether a thing's labels (in the engine's form) are a Vibe64 deployment's, and the adapter's own deployment's when
   * it was made for one (`g.deployment`): the project may hold things Vibe64 didn't make, or another deployment's.
   * @param {Record<string, string> | undefined} labels
   */
  function isOwn(labels) {
    const deploymentId = labels?.[LABEL.deployment];
    return Boolean(deploymentId) && (!g.deployment || deploymentId === g.deployment.id);
  }

  /** The refusal of a change to a thing that isn't this deployment's. */
  const notOurs = (name) => failed(`${name} is in this Google Cloud project but isn't labelled as this deployment's, so Vibe64 leaves it alone.`, "google_not_ours");

  /** A resource a step changes, read alone, or null once it is gone; refused when it isn't this deployment's. */
  async function ownResource(id) {
    const thing = await resourceOf(id);
    if (thing && !isOwn(thing.labels)) throw notOurs(thing.name);
    return thing;
  }

  /** The resource of a deployment labelled as an item, among those resourcesNow read. */
  function resourceLabelled(things, deploymentId, resource) {
    const found = things.find((one) => one.labels[LABEL.deployment] === deploymentId && one.labels[LABEL.item] === `resource.${resource}`);
    if (!found) throw failed(`${resource} isn't at Google Cloud yet, so a service can't be given its settings.`, "resource_missing");
    return found;
  }

  const databaseLogin = (labels) => String(labels[LABEL.app] ?? "app").replace(/[^a-z0-9_]/gu, "_").slice(0, 32);

  /**
   * The settings a resource gives a service (each `V64_<RESOURCE>_<FIELD>`, a secret one as Secret Manager's), its
   * credential made when it has none: a database's one login (shared by every service, so each can use the tables
   * another migrated) with its password in Secret Manager; a bucket's HMAC key of the service's own account, which may
   * use the bucket's objects.
   * @param {{ resource: string, as: string }} need @param {any} thing the resource @param {string} name the service @param {string} email its account
   */
  async function credentialEnv(need, thing, name, email) {
    const field = (key) => needSetting(need.as, key);
    const resourceLabels = googleLabels(thing.labels);
    if (thing.resourceKind === "bucket") {
      const id = `${thing.name}-${name}-key`.slice(0, 255);
      const secret = await orNull(() => secrets("GET", `/${id}`));
      let accessId = secret?.annotations?.["vibe64-access-id"];
      // Google shows a key's secret once, so a key is whole only once its secret holds it: a step cut short before then
      // makes the key again next time, its secret made first and the key last, and drops the key it made before.
      if (!accessId || (await secretValue(id)) === null) {
        const policy = await call("storage", "GET", `storage/v1/b/${thing.name}/iam`);
        const role = "roles/storage.objectAdmin";
        const member = `serviceAccount:${email}`;
        const bindings = (policy.bindings ?? []).filter((binding) => binding.role !== role);
        const members = new Set((policy.bindings ?? []).find((binding) => binding.role === role)?.members ?? []);
        if (!members.has(member)) {
          await call("storage", "PUT", `storage/v1/b/${thing.name}/iam`, { body: { ...policy, bindings: [...bindings, { role, members: [...members, member].sort() }] } });
        }
        const labels = { ...resourceLabels, [CONSUMER_LABEL]: name };
        await orExisting(() => secrets("POST", "", { query: { secretId: id }, body: { replication: { automatic: {} }, labels } }));
        await dropUnnamedKeys(email, labels, id);
        const key = await call("storage", "POST", `storage/v1/projects/${project}/hmacKeys`, { query: { serviceAccountEmail: email } });
        accessId = key.metadata.accessId;
        await secrets("PATCH", `/${id}`, { query: { updateMask: "annotations" }, body: { annotations: { "vibe64-access-id": accessId } } });
        await secrets("POST", `/${id}:addVersion`, { body: { payload: { data: Buffer.from(key.secret, "utf8").toString("base64") } } });
      }
      await shareSecret(id, email);
      return [
        { name: field("bucket"), value: thing.name },
        { name: field("endpoint"), value: "https://storage.googleapis.com" },
        // Cloud Storage takes any region in a request's signature; S3 clients are given auto, as its guides do.
        { name: field("region"), value: "auto" },
        { name: field("accessKeyId"), value: accessId },
        { name: field("secretAccessKey"), valueSource: { secretKeyRef: { secret: id, version: "latest" } } }
      ];
    }
    const id = `${thing.name}-password`;
    const login = databaseLogin(thing.labels);
    let password = await secretValue(id);
    if (password === null) {
      password = randomBytes(24).toString("base64url");
      await putSecret(id, password, resourceLabels);
    }
    // The login is made with the password its secret holds, which is made first: a step cut short makes it next time.
    const { items: users = [] } = await sql("GET", `instances/${thing.name}/users`);
    if (!users.some((user) => user.name === login)) await sqlDone(await sql("POST", `instances/${thing.name}/users`, { body: { name: login, password } }));
    const { items: databases = [] } = await sql("GET", `instances/${thing.name}/databases`);
    if (!databases.some((database) => database.name === login)) await sqlDone(await sql("POST", `instances/${thing.name}/databases`, { body: { name: login } }));
    await shareSecret(id, email);
    return [
      { name: field("host"), value: thing.privateAddress ?? "" },
      { name: field("port"), value: DATABASE_PORTS[thing.resourceKind] },
      { name: field("database"), value: login },
      { name: field("user"), value: login },
      { name: field("password"), valueSource: { secretKeyRef: { secret: id, version: "latest" } } }
    ];
  }

  /** An HMAC key deleted, first made inactive (Google deletes only an inactive key); one already gone is fine. */
  async function deleteKey(accessId) {
    await orNull(() => call("storage", "PUT", `storage/v1/projects/${project}/hmacKeys/${accessId}`, { body: { state: "INACTIVE" } }));
    await orNull(() => call("storage", "DELETE", `storage/v1/projects/${project}/hmacKeys/${accessId}`));
  }

  /**
   * The keys of a service's account that none of its bucket key secrets names (each labelled with the service as its
   * consumer), deleted: each made by a step cut short before its secret held it. `remaking`, the secret whose key is
   * made again, names none: its key went with the value it lost.
   */
  async function dropUnnamedKeys(email, labels, remaking) {
    const kept = await listAll("secretmanager", `v1/${P}/secrets`, "secrets", { filter: `labels.${CONSUMER_LABEL}=${labels[CONSUMER_LABEL]}` });
    const named = new Set(kept.filter((one) => last(one.name) !== remaking).map((one) => one.annotations?.["vibe64-access-id"]).filter(Boolean));
    const keys = await listAll("storage", `storage/v1/projects/${project}/hmacKeys`, "items", { serviceAccountEmail: email }, { pageSize: "maxResults" });
    for (const key of keys.filter((one) => !named.has(one.accessId))) await deleteKey(key.accessId);
  }

  /** A bucket key's secret deleted, the HMAC key it names first. */
  async function deleteBucketKey(secret) {
    const accessId = secret?.annotations?.["vibe64-access-id"];
    if (accessId) await deleteKey(accessId);
    await orNull(() => secrets("DELETE", `/${last(secret.name)}`));
  }

  /**
   * The settings every resource a release needs gives a service. Its resources are found by their labels, which Cloud
   * Storage's listing can't filter on: the project's resources are read once for all of them.
   */
  async function linksEnv(needs, labels, name, email) {
    const env = [];
    const things = needs.length > 0 ? await resourcesNow() : [];
    for (const need of needs) env.push(...await credentialEnv(need, resourceLabelled(things, labels[LABEL.deployment], need.resource), name, email));
    return env;
  }

  // --- Resources ------------------------------------------------------------------------------------------------------

  /**
   * A resource made, labelled: a database as Cloud SQL on the shared network's private range, kept from deletion; a
   * bucket private, its objects reached through the S3-compatible API. One already there under that name is adopted
   * only when it carries this deployment's labels.
   */
  async function createResource({ name, kind, size, labels }) {
    const written = googleLabels(labels);
    const taken = () => failed(`${name} is taken at Google Cloud by something that isn't this deployment's: rename the resource in genesis/stack.md.`, "name_taken");
    if (kind === "bucket") {
      const bucket = bucketNameOf(name, project);
      const made = await orExisting(() => call("storage", "POST", "storage/v1/b", {
        query: { project },
        body: {
          name: bucket, location: region, storageClass: "STANDARD", labels: written,
          iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: "enforced" }
        }
      }));
      if (!made) {
        // Taken: by this deployment (made by a step cut short), or by another, whose bucket this account can't read (403).
        const found = await orNull(() => call("storage", "GET", `storage/v1/b/${bucket}`)).catch((error) => {
          if (error?.status === 403) return null;
          throw error;
        });
        if (found?.labels?.[LABEL.deployment] !== written[LABEL.deployment]) throw taken();
      }
      return { id: ids.bucket(bucket), name: bucket, size: "standard" };
    }
    const found = await orNull(() => sql("GET", `instances/${name}`));
    if (found && found.settings?.userLabels?.[LABEL.deployment] !== written[LABEL.deployment]) throw taken();
    if (!found) {
      await peering();
      // Refused 409 for a name a database deleted in the last week had: Google's message says so.
      await sql("POST", "instances", {
        body: {
          name, region, databaseVersion: DATABASE_VERSIONS[kind],
          settings: {
            tier: size, edition: "ENTERPRISE", availabilityType: "ZONAL", userLabels: written,
            ipConfiguration: { ipv4Enabled: false, privateNetwork: networkUrl },
            backupConfiguration: { enabled: true, ...(kind === "postgresql" ? { pointInTimeRecoveryEnabled: true } : { binaryLogEnabled: true }) },
            dataDiskSizeGb: String(DATA_DISK_GIB), storageAutoResize: true, deletionProtectionEnabled: true
          }
        }
      });
    }
    return { id: ids.database(name), name, size };
  }

  /**
   * Deletes a resource and its data (the engine's deleteResource, never a Deploy): its credentials and keys with it,
   * first, while the resource still names its deployment, so a delete tried again after a failure past them, the
   * resource gone, finds none left.
   */
  async function deleteResource(id) {
    const thing = await ownResource(id);
    if (!thing) return { removed: true };
    const keys = await secretsOf(googleLabels(thing.labels));
    for (const key of keys) await deleteBucketKey(key);
    if (thing.resourceKind === "bucket") {
      const objects = await call("storage", "GET", `storage/v1/b/${thing.name}/o`, { query: { maxResults: OBJECTS_PER_DELETE } });
      for (const object of objects.items ?? []) await orNull(() => call("storage", "DELETE", `storage/v1/b/${thing.name}/o/${encodeURIComponent(object.name)}`));
      if (objects.nextPageToken) {
        throw new GoogleError({ status: 409, code: "bucket_emptying", message: `${thing.name} still holds files after ${OBJECTS_PER_DELETE} were deleted: delete it again to go on.`, retryable: true });
      }
      await orNull(() => call("storage", "DELETE", `storage/v1/b/${thing.name}`));
    } else {
      await sqlDone(await sql("PATCH", `instances/${thing.name}`, { body: { settings: { deletionProtectionEnabled: false } } }));
      await orNull(() => sql("DELETE", `instances/${thing.name}`));
    }
    return { removed: true };
  }

  /** A link's id: the resource's and the service's names. */
  const linkIdOf = (resource, service) => `${resource}~${service}`;

  /** A database's tier changed (a bucket has one size). */
  async function resizeResource(id, size) {
    if (kindOf(id) !== "database") return null;
    const thing = await ownResource(id);
    if (!thing) throw failed(`${last(id)} is gone at Google Cloud.`, "resource_missing");
    return sql("PATCH", `instances/${thing.name}`, { body: { settings: { tier: size } } });
  }

  /**
   * Links a resource to a service: its credential, made when the service was made or released, answered. Linking and
   * unlinking change only who may use a resource, which may be one the person connected that this deployment didn't
   * make (an `existing` source the Plan showed), so neither asks whose it is; deleting and resizing do.
   */
  async function linkResource(id, serviceId, need) {
    const thing = await resourceOf(id);
    if (!thing) throw failed(`${last(id)} is gone at Google Cloud.`, "resource_missing");
    const service = last(serviceId);
    await credentialEnv({ resource: thing.labels[LABEL.item]?.slice("resource.".length) ?? last(id), as: need }, thing, service, emailOf(service));
    return { id: linkIdOf(thing.name, service) };
  }

  /** Ends a link: the service's account no longer reads the credential; a bucket's key of that service is deleted. */
  async function unlinkResource(id, linkId) {
    const service = String(linkId).split("~")[1];
    const thing = await resourceOf(id);
    if (!thing || !service) return { removed: true };
    const email = emailOf(service);
    if (thing.resourceKind === "bucket") {
      const key = await orNull(() => secrets("GET", `/${thing.name}-${service}-key`));
      if (key) await deleteBucketKey(key);
      const policy = await call("storage", "GET", `storage/v1/b/${thing.name}/iam`);
      const bindings = (policy.bindings ?? []).map((binding) => ({ ...binding, members: (binding.members ?? []).filter((member) => member !== `serviceAccount:${email}`) }))
        .filter((binding) => binding.members.length > 0);
      await call("storage", "PUT", `storage/v1/b/${thing.name}/iam`, { body: { ...policy, bindings } });
    } else {
      await orNull(() => shareSecret(`${thing.name}-password`, email, false));
    }
    return { removed: true };
  }

  return { resourcesNow, credentialEnv, deleteBucketKey, linksEnv, createResource, deleteResource, resizeResource, linkResource, unlinkResource, isOwn, notOurs };
}

export { createGoogleResources };
