import { MOBILYNET_FACTS } from "../settingNames.js";
import { interfaceNamed, isRecord } from "./catalogue.js";

// An app's environment as the stand-in composes it, as mobilynet's machines package's appEnvironment.js does (design C,
// docs/stages/app-environment.md "The settings"): the names each process of an App Service's instances gets for the
// release it runs. Each name has one writer: a link fills its need's names from its fields, which the service holds
// under the need (`DB.host`, never a name an app reads); the release fixes each setting with a `value`; the service
// sets every other; a `default` stands while the service gives none. A derived field (a database's `url`) is made from
// the others, each part percent-encoded.

/** Where a service holds a link's field: under its need, `DB.host`. @param {string} as @param {string} field */
const linkKey = (as, field) => `${as}.${field}`;

/** Whether a name a service holds is a link's field (a setting's name never holds a dot). @param {string} name */
const isLinkKey = (name) => name.includes(".");

/** The setting every instance's app gets beside its service's (machines' shared/services.js INSTANCE_SETTING). */
const INSTANCE_SETTING = "_mobilynet";

/** Every fact, for a count that must hold whatever instance runs the app. */
const EVERY_FACT = Object.freeze(Object.fromEntries(Object.keys(MOBILYNET_FACTS).map((fact) => [fact, ""])));

const TEMPLATE_PART = /\$\{([A-Za-z0-9]+)\}/gu;

/**
 * A derived field's value: its template with each `${field}` that field's value, percent-encoded (encodeURIComponent),
 * so a password holding @, : or / stays one part; null while any part has none.
 * @param {{ template: string }} field @param {Record<string, unknown>} values
 */
function derivedValue(field, values) {
  let missing = false;
  const text = field.template.replace(TEMPLATE_PART, (_whole, name) => {
    const value = values[name];
    if (value === undefined || value === null) missing = true;
    return encodeURIComponent(String(value));
  });
  return missing ? null : text;
}

/** The keys a link's values are held under in its consumer: each field that isn't derived. @param {string} as @param {string} interfaceId */
function linkKeys(as, interfaceId) {
  return (interfaceNamed(interfaceId)?.fields ?? []).filter((field) => field.from !== "derived").map((field) => linkKey(as, field.name));
}

/**
 * A link's values as its consumer holds them: each field that isn't derived, under its need, from the connection and
 * the credential, the secret ones apart (appEnvironment.js linkValues).
 * @param {string} as @param {string} interfaceId @param {Record<string, unknown>} connection
 * @param {{ plain: Record<string, string>, secret: Record<string, string> }} credential
 */
function linkValues(as, interfaceId, connection, credential) {
  const settings = {};
  const secrets = {};
  for (const field of interfaceNamed(interfaceId)?.fields ?? []) {
    if (field.from === "derived") continue;
    const key = linkKey(as, field.name);
    if (field.from !== "credential") settings[key] = connection[field.name];
    else if (field.secret) secrets[key] = credential.secret[field.name];
    else settings[key] = credential.plain[field.name];
  }
  return { settings, secrets };
}

/**
 * The names a release gives a link or fixes, which no service sets: each need's names with its need, and each setting
 * with a `value`. @param {any} declaration
 */
function releaseNames(declaration) {
  const linked = new Map();
  for (const need of declaration?.needs ?? []) {
    for (const name of Object.values(need.settings ?? {})) linked.set(name, need.as);
  }
  const fixed = new Set(Object.entries(isRecord(declaration?.settings) ? declaration.settings : {})
    .filter(([, setting]) => setting?.value !== undefined).map(([name]) => name));
  return { linked, fixed };
}

/**
 * Why a service may not set a name, in mobilynet's words (serviceLinks.js refuseReleaseNames), or "": a link's field
 * itself, or a name one of these releases gives a link or fixes. @param {string} name @param {any[]} declarations
 */
function releaseNameProblem(name, declarations) {
  if (isLinkKey(name)) return "A setting's name: a letter, then up to 63 letters, digits and underscores.";
  for (const names of declarations.map(releaseNames)) {
    if (names.linked.has(name)) return `Set by the link of its need ${names.linked.get(name)} to a hosted service alone: link or unlink it instead.`;
    if (names.fixed.has(name)) return "Set by its release, which gives it a value: change the release instead.";
  }
  return "";
}

/**
 * Who of a release writes a name (releaseNames' `linked` and `fixed`), as a refusal says it: its need's link, the
 * release fixing it, or "" for neither. @param {{ linked: Map<string, string>, fixed: Set<string> }} names @param {string} name
 */
const writerOf = ({ linked, fixed }, name) => (linked.has(name) ? `The release's need ${linked.get(name)} gives it from its link` : fixed.has(name) ? "The release fixes it" : "");

/**
 * Each value a service holds as its own on a name a release gives a link or fixes, refused (serviceFields.js
 * refuseOwnOnReleaseNames) under `settings.<name>` or `secrets.<name>`; null when none.
 * @param {any} declaration @param {{ settings: Record<string, unknown>, secrets: Record<string, unknown> }} values
 */
function ownOnReleaseNames(declaration, values) {
  const writers = releaseNames(declaration);
  const giveWay = "and the service would hold a value of its own: leave it out, or remove it with this release (`remove`).";
  const clashes = {};
  for (const field of ["settings", "secrets"]) {
    for (const name of Object.keys(values[field] ?? {})) {
      const writer = writerOf(writers, name);
      if (writer) clashes[`${field}.${name}`] = `${writer}, ${giveWay}`;
    }
  }
  return Object.keys(clashes).length > 0 ? clashes : null;
}

/**
 * An app's settings as its processes get them, composed for one release (appEnvironment.js composedSettings): by name,
 * each value, whether it is secret and who writes it. A link's name it can't fill yet (no link, or a part of a derived
 * field missing) and a fact the instance doesn't have are left unset.
 * @param {{ settings?: Record<string, unknown>, secrets?: Record<string, unknown> }} held the service's own values and
 *   its links' (under their needs)
 * @param {any} declaration the release's @param {Record<string, unknown>} facts the instance's `_mobilynet`
 * @returns {Map<string, { value: unknown, secret: boolean, source: "service" | "default" | "release" | "link" }>}
 */
function composedSettings(held, declaration, facts) {
  const composed = new Map();
  const valueOf = (given) => (isRecord(given) ? facts[given.mobilynet] : given);
  for (const [values, secret] of [[held.settings, false], [held.secrets, true]]) {
    for (const [name, value] of Object.entries(values ?? {})) {
      if (!isLinkKey(name) && name !== INSTANCE_SETTING) composed.set(name, { value, secret, source: "service" });
    }
  }
  for (const [name, setting] of Object.entries(isRecord(declaration?.settings) ? declaration.settings : {})) {
    const fixed = setting.value !== undefined;
    if (!fixed && (setting.default === undefined || composed.has(name))) continue;
    const value = valueOf(fixed ? setting.value : setting.default);
    if (value === undefined || value === null) composed.delete(name);
    else composed.set(name, { value, secret: false, source: fixed ? "release" : "default" });
  }
  for (const need of declaration?.needs ?? []) {
    const fields = interfaceNamed(need.interface)?.fields ?? [];
    const values = Object.fromEntries(fields.map((field) => [field.name, held.settings?.[linkKey(need.as, field.name)] ?? held.secrets?.[linkKey(need.as, field.name)]]));
    for (const [fieldName, name] of Object.entries(need.settings ?? {})) {
      const field = fields.find((entry) => entry.name === fieldName);
      const value = field?.from === "derived" ? derivedValue(field, values) : values[fieldName];
      if (value === undefined || value === null) composed.delete(name);
      else composed.set(name, { value, secret: field.secret, source: "link" });
    }
  }
  return composed;
}

/** How many names an app's processes get with this release (composedCount): what a region's limit counts. */
const composedCount = (held, declaration) => composedSettings(held, declaration, EVERY_FACT).size;

/**
 * The environment an instance's processes start with, as mobilynet-env exports it: each composed name, its value as
 * text (a number in decimal, true or false), with mobilynet's facts by their names beside them (MOBILYNET_FACTS).
 * @param {{ settings?: Record<string, unknown>, secrets?: Record<string, unknown> }} held @param {any} declaration
 * @param {Record<string, unknown>} facts
 * @returns {Record<string, string>}
 */
function environmentOf(held, declaration, facts) {
  const text = (value) => (typeof value === "string" ? value : JSON.stringify(value));
  const given = Object.entries(MOBILYNET_FACTS).filter(([fact]) => facts[fact] !== undefined && facts[fact] !== null).map(([fact, name]) => [name, text(facts[fact])]);
  return Object.fromEntries([...[...composedSettings(held, declaration, facts)].map(([name, { value }]) => [name, text(value)]), ...given]);
}

/**
 * Each of an app's secrets a service would take under a name its release gives a link or fixes, refused under
 * `appSecrets.<name>` as mobilynet's services.js refuseTakingClashes refuses a PATCH naming that app (`secretsApp`);
 * null when none. A value of the service's own by one of them is refused at its next release or settings refresh
 * instead, until a release removes it. @param {any} declaration the release it runs, or null @param {Iterable<string>} names
 */
function appSecretsOnReleaseNames(declaration, names) {
  const writers = releaseNames(declaration);
  const errors = {};
  for (const name of names) {
    const writer = writerOf(writers, name);
    if (writer) errors[`appSecrets.${name}`] = `${writer}, and it is one of the app's secrets: remove the app secret.`;
  }
  return Object.keys(errors).length > 0 ? errors : null;
}

export {
  INSTANCE_SETTING, appSecretsOnReleaseNames, composedCount, composedSettings, environmentOf, isLinkKey, linkKeys, linkValues, ownOnReleaseNames,
  releaseNameProblem
};
