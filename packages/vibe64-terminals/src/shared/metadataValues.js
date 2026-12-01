// How a session's JSON metadata documents (the secret questions', the problem consents') read their fields: a field of the
// wrong type reads as missing, never as a value.

/** Whether `value` is a plain record, not an array or null. @param {unknown} value */
const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
/** `value` when it is a string, else "". @param {unknown} value */
const text = (value) => (typeof value === "string" ? value : "");
/** Whether `value` is a time Date can read. @param {unknown} value */
const isTime = (value) => typeof value === "string" && !Number.isNaN(Date.parse(value));

export { isRecord, isTime, text };
