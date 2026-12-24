// Production's secrets, held by the provider where Production runs: Vibe64 keeps no value of one. Each adapter answers
// `secretsOf(where)` with the provider's secrets of one deployment's app (`where` `{ deploymentId, app }`, App Services
// and the like), or of one app a provider's machine runs (`{ vps, app }`, a signed release; mobilynet alone), or null
// where it holds none:
//
//   ProductionSecrets = {
//     applies: "deploy" | "now",  a change reaches Production at the next Deploy, or at once (a machine's app)
//     list(): [{ name, setAt, revision, restoreOnly }]    names, never a value
//     read(name, { authenticatorCode }): { name, value, setAt, revision }    one value, where the host may show it
//     set(name, value, { idempotencyKey }): { name, setAt, revision }
//     remove(name, { idempotencyKey }): { name, removed: true }
//     deployed?(listed)   a live Deploy runs these revisions now: the provider keeps them, and lets go of what none runs
//     readsMost?          the most of them one service may read at once, where the provider has a most (AWS's roles)
//   }
//
// `revision` is the provider's own word for the value it holds now, which every set changes (an AWS version id, a Google
// version's number, a mobilynet app secret's id). Services are given references, never values: a create, a release and a
// settings refresh carry `secretRefs` (`[{ name, revision }]`, those of the list the Deploy read that go to the service),
// and an adapter's inventory reports each service's `secretRevisions` (`{ [name]: revision }`, what it runs), so a Deploy
// refreshes a service whose revisions of its own differ from the list (steps.js). A secret goes to each service the
// Stack declares it secret on (its generated secrets every service, its setup code the public one) and each the host's
// scope names for it, and a name with neither to the public service alone (`secretServices`); a release's settings,
// which carry a host's Env entries too, never decide it, and no scope moves what the Stack makes itself (`madeNames`).
//
// The rules every provider shares are checked here before any of its calls (`productionSecretsOf`): a name a provider's
// environment takes (`secretNameProblem`) and a value of 1 to 4096 characters with no NUL (`secretValueProblem`, the
// smallest of the three providers'). A refusal is a deployError with one of SECRET_ERRORS' codes, and no refusal or
// failure carries the value it was given. A Deploy's own helpers are here too: the services each secret goes to
// (`secretServices`), the names it stops on before it changes anything (`missingSecrets`), the secrets it makes
// (`ensureGenerated`) and its report that hides them (`maskingReport`), the hash of the list the owner saw
// (`secretsHash`), and, while a host still holds sealed copies of its own, their move to the provider (`moveSealed`).
import { createHash, randomBytes } from "node:crypto";

import { declaredNameProblem } from "./adapters/mobilynet/settingNames.js";
import { deployError } from "./failures.js";
import { HOST_SETTINGS } from "./needs.js";
import { PRODUCTION_SETTINGS, envEntryProblem, stackSettingsPerService } from "./package.js";
import { outsideResources } from "./sources.js";

// A secret's name: an environment variable's, as every provider's environment takes one.
const SECRET_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;
// A secret's value: mobilynet's MAX_SECRET, the smallest of the providers' (AWS 65536 bytes, Google 64 KiB).
const SECRET_VALUE_MAX = 4096;
// The codes a secret's call is refused with, each with the status a host answers it with (refusals of the provider
// alone, an unreachable provider among them, are the provider's own and tried again as every call is).
const SECRET_ERRORS = Object.freeze({
  secret_name_invalid: 422,
  secret_value_invalid: 422,
  secret_not_found: 404,
  secret_restore_only: 409,
  secret_name_taken: 422,
  secret_limit_reached: 422,
  secret_read_refused: 403,
  secret_conflict: 409
});
// Why a read is refused (`secret_read_refused`'s `details.reason`).
const READ_REFUSALS = Object.freeze([
  "scope_missing", "authenticator_code_required", "authenticator_code_refused", "authenticator_code_used", "read_key_refused"
]);
// How many times a set or remove the provider refused for another writer is tried before `secret_conflict`.
const CONFLICT_TRIES = 3;
// A generated secret's bytes, sent as base64url.
const GENERATED_BYTES = 32;

/**
 * A refusal of a secret's call, with its status from SECRET_ERRORS.
 * @param {keyof typeof SECRET_ERRORS} code @param {string} message @param {Record<string, unknown>} [details]
 */
function secretError(code, message, details = {}) {
  if (!Object.hasOwn(SECRET_ERRORS, code)) throw new TypeError(`No secret refusal ${code}.`);
  return deployError(code, message, SECRET_ERRORS[code], details);
}

/**
 * Why a secret may not take this name, or "". Every provider's own rule: an environment variable's name, of a letter
 * then up to 63 letters, digits and underscores, and not one mobilynet gives every process itself (settingNames.js),
 * which no app could read. Given the Deploy's needs, nor one Production sets itself (the host's settings, V64_ names,
 * STAGING_REACHES_REAL_PEOPLE, a resource's bound name, a service's `- Setting` or Reaches line: package.js
 * envEntryProblem); given the Production Env's entries, nor a plain entry's name, which is one writer's already.
 * @param {unknown} name
 * @param {{ needs?: any, envRecords?: ReadonlyArray<{ key: string, secret?: boolean }> }} [context]
 */
function secretNameProblem(name, { needs = null, envRecords = [] } = {}) {
  if (typeof name !== "string" || !SECRET_NAME.test(name)) return "A secret's name is a letter, then up to 63 letters, digits and underscores.";
  const runtime = declaredNameProblem(name);
  if (runtime) return runtime;
  if (needs) {
    const set = envEntryProblem({ key: name }, needs);
    if (set) return set;
  } else if (PRODUCTION_SETTINGS.includes(name) || HOST_SETTINGS.includes(name) || name.startsWith("V64_")) {
    return `${name} is set by Production itself, so no secret can set it.`;
  }
  if (envRecords.some((record) => record.key === name && record.secret !== true)) {
    return `${name} is a plain setting of the Production Env: remove it there before you keep it as a secret.`;
  }
  return "";
}

/** Why a secret can't hold this value, or "": text of 1 to 4096 characters with no NUL. @param {unknown} value */
function secretValueProblem(value) {
  if (typeof value !== "string" || value.length === 0) return "A secret holds text of 1 to 4096 characters; this one is empty.";
  if (value.length > SECRET_VALUE_MAX) return `A secret holds at most ${SECRET_VALUE_MAX} characters; this one has ${value.length}.`;
  if (value.includes("\u0000")) return "A secret's value holds no NUL character.";
  return "";
}

/** The name refused `secret_name_invalid` before any call, or nothing. @param {unknown} name */
function checkName(name) {
  const problem = secretNameProblem(name);
  if (problem) throw secretError("secret_name_invalid", problem, { name: typeof name === "string" ? name : null });
}

/**
 * What puts `[secret]` in a text in place of each value: as sent, and as JSON quotes it once and twice (a body echoed in
 * a field, a field echoed in a message), the longest form first.
 * @param {string[]} values
 */
function scrubberOf(values) {
  const quoted = (text) => JSON.stringify(text).slice(1, -1);
  const forms = [...new Set(values.flatMap((value) => [value, quoted(value), quoted(quoted(value))]))].sort((one, other) => other.length - one.length);
  return (text) => forms.reduce((said, form) => said.split(form).join("[secret]"), String(text));
}

/**
 * The error as it is, but with every copy of the value (and its JSON form) in its message and details replaced by
 * `[secret]`: a provider that echoes what it was sent puts no value in a refusal, a log or the timeline.
 * @param {any} error @param {string} value
 */
function withoutValue(error, value) {
  if (!value || typeof value !== "string") return error;
  const scrub = scrubberOf([value]);
  if (!error || typeof error !== "object") return new Error(scrub(error));
  if (typeof error.message === "string") error.message = scrub(error.message);
  if (error.details !== undefined && error.details !== null) {
    try {
      error.details = JSON.parse(scrub(JSON.stringify(error.details)));
    } catch {
      error.details = null;
    }
  }
  if (typeof error.stack === "string") error.stack = scrub(error.stack);
  if (error.cause) error.cause = withoutValue(error.cause, value);
  return error;
}

/**
 * A call tried again while the provider refused it for another writer (`secret_conflict`), at most CONFLICT_TRIES
 * times; anything else thrown as it came.
 * @template T @param {() => Promise<T>} call
 */
async function untilSettled(call) {
  for (let tries = 1; ; tries += 1) {
    try {
      return await call();
    } catch (error) {
      if (error?.code !== "secret_conflict" || tries >= CONFLICT_TRIES) throw error;
    }
  }
}

/**
 * An adapter's ProductionSecrets with the shared rules in front of its provider's calls: a name or a value refused
 * before any request, a write another writer moved tried again, every value kept out of what it throws, and `list`
 * answered in names' order. `raw` is the provider's: the same shape, its calls unchecked.
 * @param {{ applies: "deploy" | "now", list: () => Promise<any[]>, read: Function, set: Function, remove: Function, deployed?: Function, readsMost?: number }} raw
 */
function productionSecretsOf(raw) {
  if (!["deploy", "now"].includes(raw?.applies)) throw new TypeError("A provider's secrets apply at the next Deploy or now.");
  if (raw.readsMost !== undefined && !(Number.isInteger(raw.readsMost) && raw.readsMost > 0)) throw new TypeError("A provider's most secrets one service reads is a whole number above 0.");
  const secrets = {
    applies: raw.applies,
    ...(raw.readsMost ? { readsMost: raw.readsMost } : {}),
    async list() {
      const listed = await raw.list();
      return listed.map(({ name, setAt = null, revision, restoreOnly = false }) => ({ name, setAt: setAt ?? null, revision: String(revision), restoreOnly: restoreOnly === true }))
        .sort((one, other) => (one.name < other.name ? -1 : one.name > other.name ? 1 : 0));
    },
    async read(name, { authenticatorCode } = {}) {
      checkName(name);
      const answer = await raw.read(name, { ...(authenticatorCode ? { authenticatorCode: String(authenticatorCode) } : {}) });
      return { name: answer.name ?? name, value: answer.value, setAt: answer.setAt ?? null, revision: answer.revision === undefined ? null : String(answer.revision) };
    },
    async set(name, value, { idempotencyKey } = {}) {
      checkName(name);
      const problem = secretValueProblem(value);
      if (problem) throw secretError("secret_value_invalid", problem, { name });
      try {
        const answer = await untilSettled(() => raw.set(name, value, { idempotencyKey }));
        return { name: answer.name ?? name, setAt: answer.setAt ?? null, revision: String(answer.revision) };
      } catch (error) {
        throw withoutValue(error, value);
      }
    },
    async remove(name, { idempotencyKey } = {}) {
      checkName(name);
      await untilSettled(() => raw.remove(name, { idempotencyKey }));
      return { name, removed: true };
    }
  };
  if (typeof raw.deployed === "function") secrets.deployed = (listed) => raw.deployed(listed);
  return Object.freeze(secrets);
}

/**
 * The names the Stack makes itself, which a Deploy makes where the provider lacks them (ensureGenerated): its generated
 * secrets and its setup code.
 * @param {{ generatedSecrets?: string[], setupCode?: string }} needs
 * @returns {Set<string>}
 */
const madeNames = (needs) => new Set([...(needs.generatedSecrets ?? []), needs.setupCode].filter(Boolean));

/**
 * The services one of Production's secrets goes to, in the needs' order: each the Stack declares the name secret on
 * (package.js stackSettingsPerService: its generated secrets every service, its setup code the public one) and each the
 * host's `scope` names for it (`{ [name]: serviceIds }`, where its record says each secret goes); a name with neither goes
 * to the public service alone, as a Production Env entry naming no service does (package.js settingsPerService). The
 * scope is a host's one say of the secrets the person keeps, and none of what the Stack makes itself (madeNames), which
 * goes where the Stack declares it alone: no scope gives the first account's setup code to an internal service. A
 * release's settings, which carry its Env entries too, are never read. A setting of a resource kept outside the provider
 * (sources.js) goes to every service, as every service uses every resource.
 * @param {string} name
 * @param {{ needs: any, scope?: Record<string, string[]> | null }} context
 * @returns {string[]}
 */
function secretServices(name, { needs, scope = null }) {
  if (outsideResources(needs).some((resource) => resource.settings.includes(name))) return needs.services.map((service) => service.id);
  const declared = stackSettingsPerService(needs);
  const named = scope && Object.hasOwn(scope, name) && !madeNames(needs).has(name) ? scope[name] : [];
  const services = needs.services.filter((service) => declared[service.id]?.[name]?.secret === true || named.includes(service.id));
  return (services.length > 0 ? services : needs.services.filter((service) => service.exposure === "public")).map((service) => service.id);
}

/**
 * The names a Deploy stops on, before any call that changes anything (steps.js), each with the services that lack it:
 * each the Stack requires of a service (package.js stackSettingsPerService) but Production's own and the service's
 * Reaches settings, and each setting of a supplied resource but those it allows empty, for the
 * services it goes to (secretServices), that the service is given by neither a plain Production Env entry with a value
 * that names it (or names no service, for the public one, as settingsPerService gives it) nor the provider's secrets
 * (`listed`), whose name is the provider's alone and goes where secretServices says. The
 * generated secrets and the setup code are left out: the Deploy makes them (ensureGenerated). In the needs' order, each
 * name once, its services in the needs' order.
 * @param {object} options
 * @param {any} options.needs needsOfStack's needs
 * @param {ReadonlyArray<{ key: string, secret?: boolean, valuePresent?: boolean, services?: string[] }>} [options.envRecords] the Production Env's entries
 * @param {ReadonlyArray<{ name: string }>} [options.listed] the provider's secrets
 * @param {Record<string, string[]> | null} [options.scope] the host's services of each secret (secretServices)
 * @returns {Array<{ name: string, services: string[] }>}
 */
function missingSecrets({ needs, envRecords = [], listed = [], scope = null }) {
  const made = madeNames(needs);
  // Each plain entry with a value goes to the services it names, the public one when it names none, as
  // settingsPerService gives it.
  const publicId = needs.services.find((service) => service.exposure === "public")?.id;
  const plain = new Map(envRecords.filter((record) => record.secret !== true && record.valuePresent !== false)
    .map((record) => [record.key, record.services ?? [publicId]]));
  const held = new Set(listed.map((one) => one.name));
  const declared = stackSettingsPerService(needs);
  const servicesOf = (name) => secretServices(name, { needs, scope });
  const given = (name, id) => made.has(name) || (held.has(name) ? servicesOf(name).includes(id) : (plain.get(name) ?? []).includes(id));
  const lacking = new Map();
  const want = (name, id) => {
    if (!given(name, id)) lacking.set(name, new Set([...(lacking.get(name) ?? []), id]));
  };
  for (const service of needs.services) {
    const reaches = service.reaches.map((reach) => reach.setting);
    for (const [name, { required }] of Object.entries(declared[service.id] ?? {})) {
      if (required && !PRODUCTION_SETTINGS.includes(name) && !reaches.includes(name)) want(name, service.id);
    }
  }
  for (const resource of needs.supplied ?? []) {
    for (const name of resource.settings.filter((one) => !resource.allowEmpty.includes(one))) {
      for (const id of servicesOf(name)) want(name, id);
    }
  }
  return [...lacking].map(([name, ids]) => ({ name, services: needs.services.map((service) => service.id).filter((id) => ids.has(id)) }));
}

/** A generated secret's value: 32 random bytes as base64url. */
const generatedSecretValue = () => randomBytes(GENERATED_BYTES).toString("base64url");

/**
 * A Deploy's report that hides each value it is told of (`mask`, a value the Deploy made): every event after is passed
 * on with each such value, in every text it holds, put as `[secret]` (scrubberOf).
 * @param {(event: any) => unknown} report
 * @returns {{ report: (event: any) => unknown, mask: (value: string) => void }}
 */
function maskingReport(report) {
  const values = [];
  let scrub = null;
  const scrubbed = (one) => (typeof one === "string" ? scrub(one) : Array.isArray(one) ? one.map(scrubbed)
    : one && typeof one === "object" ? Object.fromEntries(Object.entries(one).map(([key, inner]) => [key, scrubbed(inner)])) : one);
  return {
    report: (event) => report(scrub ? scrubbed(event) : event),
    mask: (value) => {
      if (typeof value !== "string" || value.length === 0) return;
      values.push(value);
      scrub = scrubberOf(values);
    }
  };
}

/**
 * Makes each secret of `makers` the provider doesn't list yet: its value made in memory (`makers[name]()`), set at the
 * provider, told to `mask` (the Deploy's log hides it) and dropped. Answers the names it made, never a value, and the
 * list with them as the provider's sets answered (a provider's list may lag a set it answered: AWS's ListSecrets).
 * @param {object} options
 * @param {ReturnType<typeof productionSecretsOf>} options.secrets
 * @param {ReadonlyArray<{ name: string }>} options.listed what the provider lists now
 * @param {Record<string, () => string>} options.makers a maker per name: the generated secrets' generatedSecretValue,
 *   the setup code's the host's, given on a first Deploy alone
 * @param {(name: string) => string} options.idempotencyKeyOf
 * @param {(value: string) => void} [options.mask]
 * @returns {Promise<{ made: string[], listed: Array<{ name: string, revision: string }> }>}
 */
async function ensureGenerated({ secrets, listed, makers, idempotencyKeyOf, mask = () => {} }) {
  const held = new Set(listed.map((one) => one.name));
  const made = [];
  const answers = [];
  for (const [name, maker] of Object.entries(makers)) {
    if (held.has(name)) continue;
    let value = maker();
    mask(value);
    answers.push(await secrets.set(name, value, { idempotencyKey: idempotencyKeyOf(name) }));
    value = null;
    made.push(name);
  }
  const now = [...listed.filter((one) => !made.includes(one.name)), ...answers];
  return { made, listed: now.sort((one, other) => (one.name < other.name ? -1 : one.name > other.name ? 1 : 0)) };
}

/**
 * The hash of a list of secrets: SHA-256 over each one's name and revision in names' order. A page sends the hash of
 * the list it showed, and a Deploy whose list differs is refused (`production_plan_changed`), as the Env's hash is.
 * @param {ReadonlyArray<{ name: string, revision: string }>} listed
 */
function secretsHash(listed) {
  const pairs = listed.map((one) => [one.name, String(one.revision)]).sort(([one], [other]) => (one < other ? -1 : one > other ? 1 : 0));
  return `sha256:${createHash("sha256").update(JSON.stringify(pairs)).digest("hex")}`;
}

/**
 * Moves a host's sealed copies to the provider (release A alone): each set there with an idempotency key of its
 * project, name and the copy's revision, so a move tried again sets nothing twice; once the provider answered, `moved`
 * is told the name, for the host to delete its copy and say so in its history. A copy the provider refuses stays where
 * it is, named with why in `failed`, and the rest go on; no answer from the provider stops the move, to be tried again.
 * @param {object} options
 * @param {ReturnType<typeof productionSecretsOf>} options.secrets
 * @param {string} options.project the host's project
 * @param {ReadonlyArray<{ name: string, revision: string | number, value: () => string | Promise<string> }>} options.sealed
 *   each copy, its value opened only as it is moved
 * @param {(name: string) => Promise<void> | void} [options.moved]
 * @returns {Promise<{ moved: string[], failed: Array<{ name: string, code: string, message: string }> }>}
 */
async function moveSealed({ secrets, project, sealed, moved: tell = () => {} }) {
  const moved = [];
  const failed = [];
  for (const copy of sealed) {
    const idempotencyKey = `move-${createHash("sha256").update(JSON.stringify([project, copy.name, String(copy.revision)])).digest("hex").slice(0, 48)}`;
    let value = null;
    try {
      value = await copy.value();
      await secrets.set(copy.name, value, { idempotencyKey });
    } catch (error) {
      const clean = withoutValue(error, value ?? "");
      if (clean?.retryable === true) throw clean;
      failed.push({ name: copy.name, code: String(clean?.code ?? "secret_move_failed"), message: String(clean?.message ?? clean) });
      continue;
    } finally {
      value = null;
    }
    await tell(copy.name);
    moved.push(copy.name);
  }
  return { moved, failed };
}

export {
  READ_REFUSALS,
  SECRET_ERRORS,
  SECRET_NAME,
  SECRET_VALUE_MAX,
  ensureGenerated,
  generatedSecretValue,
  madeNames,
  maskingReport,
  missingSecrets,
  moveSealed,
  productionSecretsOf,
  secretError,
  secretNameProblem,
  secretServices,
  secretValueProblem,
  secretsHash,
  withoutValue
};
