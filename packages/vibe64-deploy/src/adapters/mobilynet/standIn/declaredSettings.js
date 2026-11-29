import { MOBILYNET_FACTS, declaredNameProblem } from "../settingNames.js";
import { isRecord } from "./catalogue.js";

// A release's declared settings as mobilynet takes them (its apps package's declaredSettings.js settingsOf, design C,
// docs/stages/app-environment.md "The settings"): each one's type, whether it is secret or required, its description,
// and the default or value the release gives it, each refused `422` under `declaration.settings.<name>[.<field>]` in
// mobilynet's words. A `value` fixes the setting (the release alone sets it); a `default` stands while the service gives
// none; either is a literal of the setting's type or, on a string setting, one of mobilynet's facts (`{ "mobilynet":
// "hostname" }`). A string setting's `format` is the app's own rule for its value (`{ minLength, characters }`), which a
// default or value keeps to, and so does every value a service is given for it (serviceEngine.js valueErrors).

const MAX_SETTINGS = 100;
const MAX_SETTING_TEXT = 4096;
const MAX_DESCRIPTION = 500;
const MAX_FORMAT_CHARACTERS = 200;
const FORMAT_FIELDS = Object.freeze(["minLength", "characters"]);
const SETTING_FIELDS = Object.freeze(["type", "secret", "required", "description", "format", "default", "value"]);
const SETTING_TYPES = Object.freeze(["string", "integer", "boolean"]);
const FACTS = Object.freeze(Object.keys(MOBILYNET_FACTS));
const TYPE_WORDS = Object.freeze({ string: `A string of up to ${MAX_SETTING_TEXT} characters`, integer: "An integer", boolean: "true or false" });

/** Whether a value is of a setting's type, text of at most 4096 characters (declarationParts.js settingValueFits). */
function valueFits(value, type) {
  if (type === "integer") return Number.isSafeInteger(value);
  if (type === "string") return typeof value === "string" && value.length <= MAX_SETTING_TEXT;
  return typeof value === type;
}

/**
 * The characters a string setting's `format` allows (declarationParts.js allowedCharacters): plain printable ASCII, a
 * "-" between two of them a range ("A-Za-z0-9"), first or last itself; a set, or null when the text isn't that.
 * @param {unknown} text
 */
function allowedCharacters(text) {
  if (typeof text !== "string" || text.length === 0 || text.length > MAX_FORMAT_CHARACTERS || !/^[!-~]+$/u.test(text)) return null;
  const allowed = new Set();
  for (let at = 0; at < text.length; at += 1) {
    if (text[at + 1] === "-" && at + 2 < text.length) {
      if (text.charCodeAt(at) > text.charCodeAt(at + 2)) return null;
      for (let code = text.charCodeAt(at); code <= text.charCodeAt(at + 2); code += 1) allowed.add(String.fromCharCode(code));
      at += 2;
    } else {
      allowed.add(text[at]);
    }
  }
  return allowed;
}

/** The rule a format sets, in words (declarationParts.js formatRule). @param {{ minLength?: number, characters?: string }} format */
function formatRule(format) {
  return [format.minLength ? `at least ${format.minLength} characters` : "", format.characters ? `each one of ${format.characters}` : ""]
    .filter(Boolean).join(", ");
}

/** Whether a value keeps to a setting's format, always without one (declarationParts.js keepsFormat). */
function keepsFormat(value, format) {
  if (!format || typeof value !== "string") return true;
  const characters = [...value];
  if (format.minLength && characters.length < format.minLength) return false;
  const allowed = format.characters ? allowedCharacters(format.characters) : null;
  return !allowed || characters.every((character) => allowed.has(character));
}

/** Why a setting's `format` is refused, by field, or {} (mobilynet's settingOf). @param {Record<string, unknown>} setting */
function formatErrors(setting) {
  const { format } = setting;
  if (format === undefined) return {};
  if (setting.type !== "string" || !isRecord(format) || Object.keys(format).length === 0 || Object.keys(format).some((key) => !FORMAT_FIELDS.includes(key))) {
    return { format: "On a string setting: { minLength, characters }, one or both." };
  }
  const errors = {};
  if (format.minLength !== undefined && !(Number.isSafeInteger(format.minLength) && format.minLength >= 1 && format.minLength <= MAX_SETTING_TEXT)) {
    errors["format.minLength"] = `A whole number from 1 to ${MAX_SETTING_TEXT}.`;
  }
  if (format.characters !== undefined && !allowedCharacters(format.characters)) {
    errors["format.characters"] = "Up to 200 printable ASCII characters, a - between two a range, such as A-Za-z0-9.";
  }
  return errors;
}

/**
 * Why a setting's default or value is refused, or "" (mobilynet's givenProblem): never on a secret nor a required
 * setting, never both, a literal of its type without NUL keeping its format, or one of mobilynet's facts on a string
 * setting.
 * @param {"default" | "value"} field @param {Record<string, unknown>} setting
 */
function givenProblem(field, setting) {
  const given = setting[field];
  if (setting.secret === true) return "A secret is never in a release: its value is given by a settings call, sealed.";
  if (setting.required === true) return "A required setting takes neither a default nor a value: the customer gives it.";
  if (field === "value" && setting.default !== undefined) return "A default or a value, not both: a value fixes the setting, a default gives it while the customer gives none.";
  if (isRecord(given)) {
    if (Object.keys(given).length !== 1 || !FACTS.includes(given.mobilynet)) return `{ "mobilynet": <fact> }: one of ${FACTS.join(", ")}.`;
    return setting.type === "string" ? "" : "One of MobilyNet's facts goes only in a string setting.";
  }
  if (!valueFits(given, setting.type)) return `${TYPE_WORDS[setting.type]}, or { "mobilynet": <fact> } on a string setting.`;
  if (typeof given === "string" && given.includes("\u0000")) return "An environment variable can't hold a NUL character: give it without one.";
  return keepsFormat(given, setting.format) ? "" : `The app's rule for it: ${formatRule(setting.format)}.`;
}

/** One setting's errors, by field (mobilynet's settingOf). @param {Record<string, unknown>} setting */
function settingErrors(setting) {
  const errors = {};
  for (const field of Object.keys(setting)) if (!SETTING_FIELDS.includes(field)) errors[field] = "Unknown field.";
  if (!SETTING_TYPES.includes(setting.type)) errors.type = "Required: string, integer or boolean.";
  if (setting.secret !== undefined && setting.type !== "string") errors.secret = "Only a string setting can be secret.";
  else if (setting.secret !== undefined && typeof setting.secret !== "boolean") errors.secret = "true or false.";
  if (setting.required !== undefined && typeof setting.required !== "boolean") errors.required = "true or false.";
  if (setting.description !== undefined && (typeof setting.description !== "string" || setting.description.length > MAX_DESCRIPTION)) {
    errors.description = `Text of up to ${MAX_DESCRIPTION} characters.`;
  }
  Object.assign(errors, formatErrors(setting));
  if (Object.keys(errors).length > 0) return errors;
  for (const field of /** @type {const} */ (["default", "value"])) {
    const why = setting[field] === undefined ? "" : givenProblem(field, setting);
    if (why) errors[field] = why;
  }
  return errors;
}

/**
 * A declaration's settings' errors, under `declaration.settings[.<name>[.<field>]]`, and the settings that pass, by name.
 * @param {unknown} value the declaration's `settings`
 * @returns {{ errors: Record<string, string>, settings: Record<string, Record<string, unknown>> }}
 */
function settingsOf(value) {
  if (value === undefined) return { errors: {}, settings: {} };
  if (!isRecord(value) || Object.keys(value).length > MAX_SETTINGS) {
    return { errors: { "declaration.settings": `An object of at most ${MAX_SETTINGS} setting names to { type, secret, required, description }.` }, settings: {} };
  }
  const errors = {};
  const settings = {};
  for (const [name, setting] of Object.entries(value)) {
    const at = `declaration.settings.${name}`;
    const nameProblem = declaredNameProblem(name);
    if (nameProblem) {
      errors[at] = nameProblem;
    } else if (!isRecord(setting)) {
      errors[at] = "An object with type, and optionally secret, required and description.";
    } else {
      const refused = settingErrors(setting);
      for (const [field, why] of Object.entries(refused)) errors[`${at}.${field}`] = why;
      if (Object.keys(refused).length === 0) settings[name] = setting;
    }
  }
  return { errors, settings };
}

export { MAX_SETTINGS, formatRule, keepsFormat, settingsOf, valueFits };
