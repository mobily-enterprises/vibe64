// What a mobilynet refusal says a person can act on: its message, then each attribute it refused and why.
/**
 * A refusal's message with each attribute mobilynet refused and why, from its details: `fieldErrors` (field to reason)
 * and `violations` (`{ field, rule, message }`, a schema check's). Each field is quoted (“size” …), so a log redactor
 * that blanks the word after a `secret: ` or `token: ` never takes a reason for a value; the details stay as they came.
 * @param {string} message @param {any} details
 */
function withReasons(message, details) {
  const plain = (text) => String(text ?? "").trim().replace(/[.\s]+$/u, "");
  const fieldErrors = details && typeof details.fieldErrors === "object" && !Array.isArray(details.fieldErrors) ? details.fieldErrors : {};
  const violations = Array.isArray(details?.violations) ? details.violations : [];
  // A reason the message already says (mobilynet's message is often its one field's reason) is said once.
  const said = (reason) => !plain(reason) || String(message).includes(plain(reason));
  const reasons = [
    ...Object.entries(fieldErrors).filter(([, reason]) => !said(reason)).map(([field, reason]) => `“${field}” ${plain(reason)}`),
    ...violations.filter((one) => one && typeof one === "object")
      .map((one) => `“${one.field ?? "?"}” ${plain(one.message) || "refused"}${one.rule ? ` (${one.rule})` : ""}`)
  ];
  return reasons.length ? `${plain(message)}: ${reasons.join("; ")}.` : message;
}

export { withReasons };
