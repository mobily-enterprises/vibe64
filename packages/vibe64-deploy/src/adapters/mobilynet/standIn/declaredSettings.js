import { MOBILYNET_FACTS, declaredNameProblem } from "../settingNames.js";
import { isRecord } from "./catalogue.js";

// A release's declared settings as mobilynet takes them (its apps package's declaredSettings.js settingsOf, design C,
// docs/stages/app-environment.md "The settings"): each one's type, whether it is secret or required, its description,
// and the default or value the release gives it, each refused `422` under `declaration.settings.<name>[.<field>]` in
// mobilynet's words. A `value` fixes the setting (the release alone sets it); a `default` stands while the service gives
// none; either is a literal of the setting's type or, on a string setting, one of mobilynet's facts (`{ "mobilynet":
// "hostname" }`).
// STAND-IN ONLY: a setting's `format` is taken unchecked, and a default or value is not checked against it.

const MAX_SETTINGS = 100;
const MAX_SETTING_TEXT = 4096;
const MAX_DESCRIPTION = 500;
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
 * Why a setting's default or value is refused, or "" (mobilynet's givenProblem): never on a secret nor a required
 * setting, never both, a literal of its type without NUL, or one of mobilynet's facts on a string setting.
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
  return typeof given === "string" && given.includes("\u0000") ? "An environment variable can't hold a NUL character: give it without one." : "";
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

export { MAX_SETTINGS, settingsOf };
