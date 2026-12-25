// The secret-name rule: a field, header or variable whose name looks like it holds a secret keeps its name and
// loses its value. The server's log and command failure details use it, and so does the Preview diagnostics a
// person attaches to a chat. The Preview's bridge script inlines its own copy, which
// tests/server/launchPreviewBridge.unit.test.js keeps in agreement with this one. A name that ends in a pass or pwd
// word (SMTP_PASS, MYSQL_PWD) is one; one that only contains those letters (compass, bypass_mode) is not.
const SECRET_FIELD_NAME_PATTERN = /(?:authorization|password|passphrase|passwd|token|secret|credential|private[_-]?key|api[_-]?key|api[_-]?token|access[_-]?token|refresh[_-]?token|database[_-]?url|dsn|cookie|(?:^|[_-])(?:pass|pwd)$)/iu;

// The same rule for text: an assignment (NAME=value, name: value) whose name holds a secret word keeps its name and
// separator, groups 1 and 2, and loses its value. A pwd word counts only after a separator (MYSQL_PWD), so the shell's
// working folders (PWD=, OLDPWD=) stay readable. The server's log text (server/logging.js) and a problem report's
// masking (problemReport.js), which the page shows too, both take it from here. Use it with String.replace only: it is
// global, and replace starts every search from the text's beginning.
const SECRET_ASSIGNMENT_PATTERN = /\b((?:DATABASE[_-]?URL|DSN)|[A-Za-z_][A-Za-z0-9_-]*?[_-]PWD|(?:[A-Za-z_][A-Za-z0-9_-]*?)?(?:PASSWORD|PASS|PASSPHRASE|TOKEN|SECRET|CREDENTIAL|PRIVATE[_-]?KEY|COOKIE|API[_-]?KEY|API[_-]?TOKEN|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|DSN)[A-Za-z0-9_-]*)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu;

function isSecretFieldName(name = "") {
  return SECRET_FIELD_NAME_PATTERN.test(String(name || ""));
}

export {
  SECRET_ASSIGNMENT_PATTERN,
  SECRET_FIELD_NAME_PATTERN,
  isSecretFieldName
};
