// How the database workspace writes dates, statements and cell values as text, and reads a typed cell value back.

/**
 * A stored time as a short local date and time, "never" when there is none, or the stored text when it is not a date.
 * @param {string | undefined} value
 * @returns {string}
 */
function shortDate(value) {
  if (!value) return "never";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

/**
 * Which database a session's workspace opened, as its header says it: the project's shared database, the session's
 * own, or one resolved another way.
 * @param {string | undefined} scope
 * @returns {string}
 */
function databaseScopeText(scope) {
  return scope === "project"
    ? "Shared project database"
    : scope === "session"
      ? "Session database"
      : "Resolved database";
}

/**
 * A count with its noun, the noun in the singular for exactly one: "1 row", "2 rows".
 * @param {number} count
 * @param {string} singular the noun in the singular, "affected row"
 * @returns {string}
 */
function countText(count, singular) {
  return `${count} ${count === 1 ? singular : `${singular}s`}`;
}

/**
 * The first line of a SQL statement, at most 80 characters, as its label in a list.
 * @param {string | undefined} value
 * @returns {string}
 */
function firstSqlLine(value) {
  return String(value || "").trim().split("\n")[0].slice(0, 80) || "SQL statement";
}

/**
 * A query result value as the text a cell shows: NULL for null, JSON for an object or array.
 * @param {unknown} value
 * @returns {string}
 */
function displayValue(value) {
  if (value === null) return "NULL";
  if (value === undefined) return "";
  if (value?.kind === "binary" && Number.isFinite(value.byteLength)) {
    return `(binary, ${value.byteLength} ${value.byteLength === 1 ? "byte" : "bytes"})`;
  }
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/**
 * Text as JSON, or a refusal in the person's words instead of the browser's parse message.
 * @param {string} text
 * @param {unknown} original the cell's current value; a binary value has `kind: "binary"`
 * @returns {unknown}
 */
function parsedJson(text, original) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(original?.kind === "binary"
      ? "This is a binary value. Enter it as {\"kind\": \"binary\", \"base64\": \"...\"}, or leave it unchanged."
      : "Enter valid JSON, for example {\"a\": 1}.");
  }
}

/**
 * Text a person typed for a cell, as the value to write. A number or boolean keeps the type of the value it
 * replaces, and empty text is refused for a number; an object, or an array or object typed into a JSON column, is
 * parsed as JSON.
 * @param {string} text
 * @param {unknown} original the cell's current value
 * @param {{ databaseType?: string }} [column]
 * @returns {unknown}
 */
function parsedValue(text, original, column = {}) {
  if (typeof original === "number") {
    // Number("") is 0: an emptied cell is no number, and NULL has its own Set NULL choice.
    const number = text.trim() ? Number(text) : Number.NaN;
    if (!Number.isFinite(number)) throw new Error("Enter a valid number.");
    return number;
  }
  if (typeof original === "boolean") {
    if (!/^(?:true|false)$/iu.test(text.trim())) throw new Error("Enter true or false.");
    return text.trim().toLowerCase() === "true";
  }
  if (original && typeof original === "object") return parsedJson(text, original);
  if (
    /json/iu.test(column.databaseType || "") &&
    (text.trim().startsWith("[") || text.trim().startsWith("{"))
  ) return parsedJson(text, original);
  return text;
}

export {
  countText,
  databaseScopeText,
  displayValue,
  firstSqlLine,
  parsedValue,
  shortDate
};
