// A pass ledger line's fields (passLedger.js's ledger.tsv and ticks.tsv, and the pass runs 20261226-pass-runs makes of
// them): each field escaped (`\\`, `\t`, `\n`, `\r`), so any path Git lists survives a line of its own.
const ESCAPES = Object.freeze({ "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r" });
const UNESCAPES = Object.freeze({ t: "\t", n: "\n", r: "\r" });

// A field as a line holds it.
const escapeField = (value) => String(value ?? "").replace(/[\\\t\n\r]/gu, (character) => ESCAPES[character]);
/** A field as a line held it, unescaped. @param {string} value */
const unescapeField = (value) => value.replace(/\\(.)/gu, (_, character) => UNESCAPES[character] ?? character);
/** One whole line of fields. @param {unknown[]} fields */
const lineOf = (fields) => fields.map(escapeField).join("\t") + "\n";

export { lineOf, unescapeField };
