/**
 * Text a lesson diagram shows: not blank, at most `maximum` characters and
 * without control characters, except line breaks and tabs when `multiline`.
 * The lesson player refuses a diagram whose title or description breaks it,
 * so bundling refuses the same.
 * @param {unknown} value
 * @param {number} maximum
 * @param {boolean} [multiline]
 */
function visualText(value, maximum, multiline = false) {
  return typeof value === "string" && Boolean(value.trim()) && value.length <= maximum
    // eslint-disable-next-line no-control-regex -- Deliberately reject control characters in displayed text.
    && !(multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u : /[\u0000-\u001f\u007f]/u).test(value);
}

export { visualText };
