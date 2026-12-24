// Production's secrets at the provider, as a Deploy uses them (steps.js deploy's `secrets`; secrets.js has the
// contract): the host's scope of each secret refused where it names a service there isn't, and the provider's list read
// once before anything changes, refused where it is not the list the owner saw; the Deploy stopped, before any change,
// naming each setting neither a plain Production Env entry nor the provider gives a service that needs it, with those
// services, and naming a service that would read more of them than the provider lets one; once it holds its lease, each generated secret and the setup code the provider lacks made there once, its
// value in memory alone and hidden in the report; then each service given references to the secrets of the list that go
// to it (`secretRefsByService`, secrets.js secretServices), never a value (serviceValues.js); and once live, the
// provider told which revisions run, so it lets go of what none runs.
import { deployError, firstRead } from "./failures.js";
import { unknownServicesProblem } from "./package.js";
import { ensureGenerated, generatedSecretValue, madeNames, missingSecrets, secretServices, secretsHash } from "./secrets.js";

/**
 * Before a Deploy changes anything: the host's scope checked, then the provider's secrets of the deployment's app,
 * listed once. Refused `production_secrets_scope_invalid` where `asked.scope` gives a secret to a service the Deployment
 * doesn't have, but one the Stack makes itself, which goes where the Stack declares it whatever the scope says
 * (secrets.js secretServices), before the provider is asked anything; `production_plan_changed` where `asked.hash` is
 * not their secretsHash; and `production_secrets_missing` naming each setting a service requires or a supplied resource needs that
 * neither a plain Production Env entry (one no service declares secret) nor the provider gives the services that need
 * it, with those services (missingSecrets); and `production_secrets_too_many` where a service would read more than the
 * provider's `readsMost` while the Deploy runs: those it runs now (`observed`, the inventory's `secretRevisions`) and
 * those it is given, generated and made ones too. Null where the host gives no `secrets` (the Production Env holds them,
 * as before release A).
 * @param {object} options
 * @param {any} options.adapter @param {{ hash?: string, scope?: Record<string, string[]>, makers?: Record<string, Function> } | null} options.asked deploy's `secrets`
 * @param {any} options.record @param {any} options.needs @param {any} options.release deploy's release
 * @param {any[]} [options.observed] the adapter's inventory
 * @param {{ tell: (event: any) => void, pause: () => Promise<void> | void }} options.reading
 * @returns {Promise<{ secrets: any, listed: any[] } | null>}
 */
async function secretsBeforeDeploy({ adapter, asked, record, needs, release, observed = [], reading }) {
  if (!asked) return null;
  const secrets = typeof adapter.secretsOf === "function" ? adapter.secretsOf({ deploymentId: record.deploymentId, app: record.app }) : null;
  if (secrets?.applies !== "deploy") {
    throw deployError("production_secrets_unsupported", `${adapter.title} holds no Production secrets a Deploy gives its services.`, 409);
  }
  // A scope of what the Stack makes itself is no say (secretServices), so it refuses nothing.
  const made = madeNames(needs);
  const scoped = Object.entries(asked.scope ?? {}).filter(([name]) => !made.has(name))
    .map(([name, services]) => unknownServicesProblem(name, services, needs)).find(Boolean);
  if (scoped) throw deployError("production_secrets_scope_invalid", `${scoped} Choose the services it goes to again, then deploy to production.`, 422);
  const listed = await firstRead(adapter, () => secrets.list(), reading);
  if (typeof asked.hash === "string" && secretsHash(listed) !== asked.hash) {
    throw deployError("production_plan_changed", "Production's secrets changed since you saw them: look at them again, then deploy to production.", 409);
  }
  const sealed = new Set(Object.values(release.settings).flatMap((declared) => Object.keys(declared).filter((name) => declared[name].secret)));
  // Each plain value goes to the services whose release settings name it (package.js settingsPerService), the public
  // one where none does.
  const envRecords = Object.keys(release.env).filter((name) => !sealed.has(name)).map((key) => {
    const services = Object.keys(release.settings).filter((id) => Object.hasOwn(release.settings[id], key));
    return services.length > 0 ? { key, services } : { key };
  });
  const missing = missingSecrets({ needs, envRecords, listed, scope: asked.scope });
  if (missing.length > 0) {
    const named = missing.map(({ name, services }) => `${name} (for ${services.join(", ")})`).join(", ");
    throw deployError("production_secrets_missing", `Set these first: ${named}.`, 409, { missing });
  }
  if (secrets.readsMost) {
    const names = [...new Set([...listed.map((one) => one.name), ...needs.generatedSecrets, ...Object.keys(asked.makers ?? {})])];
    for (const service of needs.services) {
      const running = observed.find((thing) => thing.id === record.items?.[`service.${service.id}`]?.id)?.secretRevisions ?? {};
      const reads = new Set([...Object.keys(running), ...names.filter((name) => secretServices(name, { needs, scope: asked.scope }).includes(service.id))]);
      if (reads.size > secrets.readsMost) {
        throw deployError("production_secrets_too_many", `${adapter.title} reads at most ${secrets.readsMost} Production secrets per service: ${service.id} would read `
          + `${reads.size} while this Deploy runs, those it runs now and those it is given. Give it fewer, then deploy to production.`, 422,
        { service: service.id, reads: reads.size, most: secrets.readsMost });
      }
    }
  }
  return { secrets, listed };
}

/**
 * Once the Deploy holds its lease: each generated secret, and each the host makes (`asked.makers`: the setup code, on a
 * first Deploy), that the provider doesn't list made there once (ensureGenerated), each value told to `mask`, and the
 * names said (`{ kind: "secrets", words, made }`). Answers the Deploy's `secretRefs`, the list with them, its hash, and
 * `secretRefsByService`, each service's of them: those that go to it (secretServices, by the Stack and `asked.scope`).
 * @param {{ secrets: any, listed: any[] }} provided secretsBeforeDeploy's
 * @param {object} options
 * @param {{ makers?: Record<string, () => string>, scope?: Record<string, string[]> }} options.asked
 * @param {any} options.needs
 * @param {string} options.title the adapter's
 * @param {(name: string) => string} options.keyOf a made secret's idempotency key
 * @param {(value: string) => void} options.mask @param {(event: any) => void} options.tell
 */
async function secretsUnderLease({ secrets, listed }, { asked, needs, title, keyOf, mask, tell }) {
  const makers = { ...Object.fromEntries(needs.generatedSecrets.map((name) => [name, generatedSecretValue])), ...asked.makers };
  const generated = await ensureGenerated({ secrets, listed, makers, idempotencyKeyOf: keyOf, mask });
  const made = [...generated.made].sort();
  if (made.length > 0) tell({ kind: "secrets", words: `Made ${made.join(", ")} at ${title}, once`, made });
  const secretRefs = generated.listed.map(({ name, revision }) => ({ name, revision: String(revision) }));
  const goesTo = new Map(secretRefs.map((ref) => [ref.name, secretServices(ref.name, { needs, scope: asked.scope })]));
  const secretRefsByService = Object.fromEntries(needs.services.map(({ id }) => [id, secretRefs.filter((ref) => goesTo.get(ref.name).includes(id))]));
  return { secretRefs, secretRefsByService, secretsHash: secretsHash(secretRefs) };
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
