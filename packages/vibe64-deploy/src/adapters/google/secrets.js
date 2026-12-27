import { LABEL } from "../../record.js";
import { SECRET_NAME, productionSecretsOf, secretError } from "../../secrets.js";
import { CONSUMER_LABEL, last } from "./base.js";
import { KIND_LABEL, REMOVED_LABEL, SECRET_KIND, googleLabels, itemOfLabel, secretIdOf } from "./names.js";

// Production's secrets on Google Cloud (secrets.js's contract): one Secret Manager secret per name and deployment,
// `<deploymentId>-<NAME>`, labelled with the deployment, its app, the production environment and `vibe64-kind: secret`.
// Its revision is its latest version's number and its time that version's createTime, read from the version's metadata
// (no value); a read takes that version's value. A set makes the secret if it is new (unlabelling a removed one) and
// adds a version: the value is the whole of its own secret, so no write reads another's. Secret Manager takes no
// idempotency key, so a set sent again adds another version of the same value. A removal labels the secret removed and
// keeps its versions, since a running service may run one; services run the version their Deploy pinned (services.js),
// each read by the service's own account, shared with it as it is given the secret. Once a Deploy is live (`deployed`),
// the accounts of the deployment's services that no longer run a secret read it no more (a scope narrowed), every
// version but the one it pinned and the latest is destroyed (each enabled version is billed), and a removed secret no
// service runs is deleted, as is a service's own secret of before (`<service>-<KEY>`, labelled as the service's item),
// held by value before Production's secrets were the provider's; one still run keeps the versions run, the one before
// them and its latest, and the rest are destroyed.

const ENVIRONMENT = "production";

/**
 * @param {ReturnType<typeof import("./base.js").createGoogleBase> & { secretsInUse: (deploymentId: string) => Promise<{ used: Map<string, Set<string>>, accounts: Map<string, Set<string>> }> }} g
 */
function createGoogleSecrets({ secrets, listAll, orNull, orExisting, P, shareSecret, secretsInUse }) {
  /**
   * The secrets of one deployment's app, or null where `where` names none of Google's (a machine's app).
   * @param {{ deploymentId?: string, app?: string, vps?: string }} where
   */
  function secretsOf(where) {
    if (!where?.deploymentId) return null;
    const { deploymentId, app } = where;
    if (!app) throw new TypeError("A deployment's secrets are its app's: name the app.");
    // Google's label values (names.js) are the deployment id's and the app's own rule here too: neither reaches a path otherwise.
    const labels = { ...googleLabels({ [LABEL.deployment]: deploymentId, [LABEL.app]: app, [LABEL.environment]: ENVIRONMENT }), [KIND_LABEL]: SECRET_KIND };
    const prefix = secretIdOf(deploymentId, "");
    const idOf = (name) => secretIdOf(deploymentId, name);
    const nameOf = (id) => (id.startsWith(prefix) && SECRET_NAME.test(id.slice(prefix.length)) ? id.slice(prefix.length) : null);
    const notFound = (name) => secretError("secret_not_found", `No Production secret ${name} at Google Cloud.`, { name });
    const ofDeployment = (filter) => listAll("secretmanager", `v1/${P}/secrets`, "secrets", { filter: `labels.${LABEL.deployment}=${deploymentId}${filter}` });
    const latestOf = (id) => orNull(() => secrets("GET", `/${id}/versions/latest`));
    const relabel = (id, written) => secrets("PATCH", `/${id}`, { query: { updateMask: "labels" }, body: { labels: written } });

    /** The secret of a name it holds now: refused secret_not_found when there is none, or it is removed. */
    async function held(name) {
      const found = await orNull(() => secrets("GET", `/${idOf(name)}`));
      if (!found || found.labels?.[REMOVED_LABEL]) throw notFound(name);
      return found;
    }

    return productionSecretsOf({
      applies: "deploy",
      async list() {
        const found = (await ofDeployment(` AND labels.${KIND_LABEL}=${SECRET_KIND}`)).filter((secret) => !secret.labels?.[REMOVED_LABEL] && nameOf(last(secret.name)));
        const listed = await Promise.all(found.map(async (secret) => {
          const version = await latestOf(last(secret.name));
          // A secret made by a set cut short before its version holds no value yet: not listed.
          if (version?.state !== "ENABLED") return null;
          return { name: nameOf(last(secret.name)), setAt: version.createTime ?? null, revision: last(version.name), restoreOnly: false };
        }));
        return listed.filter(Boolean);
      },
      async read(name) {
        await held(name);
        const version = await latestOf(idOf(name));
        if (version?.state !== "ENABLED") throw notFound(name);
        const revision = last(version.name);
        const { payload } = await secrets("GET", `/${idOf(name)}/versions/${revision}:access`);
        return { name, value: Buffer.from(payload.data, "base64").toString("utf8"), setAt: version.createTime ?? null, revision };
      },
      async set(name, value) {
        const id = idOf(name);
        const found = await orNull(() => secrets("GET", `/${id}`));
        if (!found) await orExisting(() => secrets("POST", "", { query: { secretId: id }, body: { replication: { automatic: {} }, labels } }));
        else if (found.labels?.[REMOVED_LABEL]) {
          const kept = { ...found.labels };
          delete kept[REMOVED_LABEL];
          await relabel(id, kept);
        }
        const version = await secrets("POST", `/${id}:addVersion`, { body: { payload: { data: Buffer.from(value, "utf8").toString("base64") } } });
        return { name, setAt: version.createTime ?? null, revision: last(version.name) };
      },
      async remove(name) {
        const found = await held(name);
        await relabel(idOf(name), { ...found.labels, [REMOVED_LABEL]: "true" });
        return { name, removed: true };
      },
      /** A live Deploy runs `listed` now: what neither it nor any service runs is let go, and who no longer runs a secret reads it no more. */
      async deployed(listed) {
        const pinned = new Map(listed.map((one) => [idOf(one.name), String(one.revision)]));
        const { used, accounts } = await secretsInUse(deploymentId);
        for (const secret of await ofDeployment("")) {
          const id = last(secret.name);
          const own = secret.labels ?? {};
          if (own[KIND_LABEL] === SECRET_KIND) {
            if (own[REMOVED_LABEL] && !used.has(id)) {
              await orNull(() => secrets("DELETE", `/${id}`));
              continue;
            }
            // Who no longer runs it, and each deleted service's account, reads it no more.
            await shareSecret(id, [...accounts].filter(([, ids]) => !ids.has(id)).map(([email]) => email), false);
            if (own[REMOVED_LABEL]) continue;
            const versions = await listAll("secretmanager", `v1/${P}/secrets/${id}/versions`, "versions");
            const latest = String(Math.max(...versions.map((version) => Number(last(version.name)))));
            const keep = new Set([latest, pinned.get(id), ...(used.get(id) ?? [])]);
            for (const version of versions) {
              if (version.state === "DESTROYED" || keep.has(last(version.name))) continue;
              await secrets("POST", `/${id}/versions/${last(version.name)}:destroy`, { body: {} });
            }
          } else if (itemOfLabel(own[LABEL.item])?.startsWith("service.") && !own[CONSUMER_LABEL]) {
            if (!used.has(id)) {
              await orNull(() => secrets("DELETE", `/${id}`));
              continue;
            }
            // Still run: each release that gives it by value adds a version, so all but those run, the one before them
            // (what the release before ran) and the latest are destroyed. One a service reads as "latest" is left whole.
            const run = used.get(id);
            if (run.has("latest")) continue;
            const versions = (await listAll("secretmanager", `v1/${P}/secrets/${id}/versions`, "versions")).filter((version) => version.state !== "DESTROYED");
            const numbers = versions.map((version) => Number(last(version.name)));
            const oldest = Math.min(...[...run].map(Number));
            const before = numbers.filter((number) => number < oldest).sort((left, right) => right - left)[0];
            const keep = new Set([...run, ...[before, Math.max(...numbers)].filter((number) => number !== undefined).map(String)]);
            for (const version of versions) {
              if (!keep.has(last(version.name))) await secrets("POST", `/${id}/versions/${last(version.name)}:destroy`, { body: {} });
            }
          }
        }
      }
    });
  }

  return { secretsOf };
}

export { createGoogleSecrets };
