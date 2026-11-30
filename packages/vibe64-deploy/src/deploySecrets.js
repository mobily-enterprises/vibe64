// Production's secrets at the provider, as a Deploy uses them (steps.js deploy's `secrets`; secrets.js has the
// contract): the provider's list read once before anything changes, and refused where it is not the list the owner saw;
// the Deploy stopped, before any change, naming each setting neither a plain Production Env entry nor the provider
// holds; once it holds its lease, each generated secret and the setup code the provider lacks made there once, its value
// in memory alone and hidden in the report; then every service given references to the list (`secretRefs`), never a
// value (serviceValues.js); and once live, the provider told which revisions run, so it lets go of what none runs.
import { deployError, firstRead } from "./failures.js";
import { ensureGenerated, generatedSecretValue, missingSecrets, secretsHash } from "./secrets.js";

/**
 * Before a Deploy changes anything: the provider's secrets of the deployment's app, listed once. Refused
 * `production_plan_changed` where `asked.hash` is not their secretsHash, and `production_secrets_missing` naming each
 * setting a service requires or a supplied resource needs that neither a plain Production Env entry (one no service
 * declares secret) nor the provider holds (missingSecrets). Null where the host gives no `secrets` (the Production Env
 * holds them, as before release A).
 * @param {object} options
 * @param {any} options.adapter @param {{ hash?: string } | null} options.asked deploy's `secrets`
 * @param {any} options.record @param {any} options.needs @param {any} options.release deploy's release
 * @param {{ tell: (event: any) => void, pause: () => Promise<void> | void }} options.reading
 * @returns {Promise<{ secrets: any, listed: any[] } | null>}
 */
async function secretsBeforeDeploy({ adapter, asked, record, needs, release, reading }) {
  if (!asked) return null;
  const secrets = typeof adapter.secretsOf === "function" ? adapter.secretsOf({ deploymentId: record.deploymentId, app: record.app }) : null;
  if (secrets?.applies !== "deploy") {
    throw deployError("production_secrets_unsupported", `${adapter.title} holds no Production secrets a Deploy gives its services.`, 409);
  }
  const listed = await firstRead(adapter, () => secrets.list(), reading);
  if (typeof asked.hash === "string" && secretsHash(listed) !== asked.hash) {
    throw deployError("production_plan_changed", "Production's secrets changed since you saw them: look at them again, then deploy to production.", 409);
  }
  const sealed = new Set(Object.values(release.settings).flatMap((declared) => Object.keys(declared).filter((name) => declared[name].secret)));
  const envRecords = Object.keys(release.env).filter((name) => !sealed.has(name)).map((key) => ({ key }));
  const missing = missingSecrets({ needs, envRecords, listed, settings: release.settings });
  if (missing.length > 0) throw deployError("production_secrets_missing", `Set these first: ${missing.join(", ")}.`, 409, { missing });
  return { secrets, listed };
}

/**
 * Once the Deploy holds its lease: each generated secret, and each the host makes (`asked.makers`: the setup code, on a
 * first Deploy), that the provider doesn't list made there once (ensureGenerated), each value told to `mask`, and the
 * names said (`{ kind: "secrets", words, made }`). Answers the Deploy's `secretRefs`, the list with them, and their hash.
 * @param {{ secrets: any, listed: any[] }} provided secretsBeforeDeploy's
 * @param {object} options
 * @param {{ makers?: Record<string, () => string> }} options.asked @param {any} options.needs @param {string} options.title the adapter's
 * @param {(name: string) => string} options.keyOf a made secret's idempotency key
 * @param {(value: string) => void} options.mask @param {(event: any) => void} options.tell
 */
async function secretsUnderLease({ secrets, listed }, { asked, needs, title, keyOf, mask, tell }) {
  const makers = { ...Object.fromEntries(needs.generatedSecrets.map((name) => [name, generatedSecretValue])), ...asked.makers };
  const generated = await ensureGenerated({ secrets, listed, makers, idempotencyKeyOf: keyOf, mask });
  const made = [...generated.made].sort();
  if (made.length > 0) tell({ kind: "secrets", words: `Made ${made.join(", ")} at ${title}, once`, made });
  const secretRefs = generated.listed.map(({ name, revision }) => ({ name, revision: String(revision) }));
  return { secretRefs, secretsHash: secretsHash(secretRefs) };
}

/**
 * Once live: the provider told the revisions the services run now (`deployed`, where it has one), so it keeps them and
 * lets go of what none runs. Its failure is said and never fails the Deploy: the next live one tells it again.
 * @param {{ secrets: any }} provided @param {ReadonlyArray<{ name: string, revision: string }>} secretRefs
 * @param {(event: any) => void} tell
 */
async function secretsDeployed({ secrets }, secretRefs, tell) {
  if (typeof secrets.deployed !== "function") return;
  try {
    await secrets.deployed(secretRefs);
  } catch (error) {
    tell({ kind: "secrets", words: "Letting go of secrets' versions no service runs failed: the next live Deploy tries again", message: String(error?.message ?? error) });
  }
}

export { secretsBeforeDeploy, secretsDeployed, secretsUnderLease };
