// What one SQL statement does, read from its text: the editor decides from it whether Run asks first, and the server
// whether a run needs the write unlock and confirmation.

// The verbs that only read. Everything else may write, including a statement whose verb cannot be read.
const READING_COMMANDS = new Set(["DESC", "DESCRIBE", "EXPLAIN", "PRAGMA", "SELECT", "SHOW", "TABLE", "VALUES"]);
const DATA_CHANGING_COMMANDS = new Set(["DELETE", "INSERT", "MERGE", "REPLACE", "UPDATE"]);
// A data-changing verb anywhere in code; REPLACE( is the string function.
const DATA_CHANGING_VERB = /\b(?:DELETE|INSERT|MERGE|UPDATE|REPLACE(?!\s*\())\b/iu;
// The comments and quoted pieces statementCommand reads a statement's verb past, as PostgreSQL and SQLite read them, with
// MySQL's /*! ... */ (/*!50000 ... */ from that version on) and MariaDB's /*M! ... */ captured: their SQL is the verb's.
const COMMENTS_AND_QUOTES = /--[^\n]*|\/\*M?!\d*([\s\S]*?)\*\/|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`/gu;

// PostgreSQL's name characters: a name may hold $, so `a$x$` is one name, and its lexer takes every non-ASCII character
// for a letter. A dollar quote is $$ or $tag$, its tag a name that holds no $. sqlPolicy.js's count and databaseDialect
// read them here too, so no two readers of PostgreSQL's SQL can differ on them.
const POSTGRESQL_NAME_CHARACTER = /[A-Za-z0-9_$\u{80}-\u{10FFFF}]/u;
const POSTGRESQL_DOLLAR_QUOTE = /\$(?:[A-Za-z_\u{80}-\u{10FFFF}][A-Za-z0-9_\u{80}-\u{10FFFF}]*)?\$/uy;

/** The dollar quote's delimiter starting at `index` ($$ or $tag$), or "": none starts right after a name's character. */
function postgresqlDollarQuoteAt(sql, index) {
  if (sql[index] !== "$" || POSTGRESQL_NAME_CHARACTER.test(sql[index - 1] || "")) return "";
  POSTGRESQL_DOLLAR_QUOTE.lastIndex = index;
  return POSTGRESQL_DOLLAR_QUOTE.exec(sql)?.[0] || "";
}

/** Whether the quote at `index` opens an E'...' string: an E right after a name's character ends that name instead. */
function postgresqlEscapeStringAt(sql, index) {
  return /[Ee]/u.test(sql[index - 1] || "") && !POSTGRESQL_NAME_CHARACTER.test(sql[index - 2] || "");
}

/** The statement's SQL with each executable comment's text in its place, as code, as sqlPolicy.js counts it. */
function executedCode(sql) {
  return String(sql || "").replace(COMMENTS_AND_QUOTES, (piece, executed) => executed === undefined ? piece : ` ${executed} `);
}

// What may change how a server pairs quotes and ends comments, inside a comment (where MySQL's # and --1, PostgreSQL's
// carriage return and an executable comment make code of it on some server) and inside a dollar quote (code on MySQL
// and SQLite): a quote of any kind, $ (PostgreSQL's dollar quote) and a comment's opener.
const COMMENT_UNCLEAR = /['"`$]|\/\*/u;
const DOLLAR_QUOTE_UNCLEAR = /['"`]|--|#|\/\*/u;

/** Where the quoted string or name opened at `index` ends: a doubled quote goes on, and an unended one runs to the end. */
function quotedEnd(sql, index) {
  const quote = sql[index];
  let end = index + 1;
  while (end < sql.length && (sql[end] !== quote || sql[end + 1] === quote)) end += sql[end] === quote ? 2 : 1;
  return Math.min(end + 1, sql.length);
}

/**
 * The statement's code with its quoted strings and names blanked, comments and dollar quotes kept as text, or null
 * when its text holds anything whose meaning depends on the server or its settings: a MySQL executable comment
 * (`/*!`, `/*!NNNNN`, `/*M!`), a backslash (which escapes in a string or not by its prefix and the server's settings),
 * a nested comment (PostgreSQL nests them), and a quote, $ or comment opener inside a comment or dollar quote. Without
 * those, every server pairs the statement's quotes alike, and its comments hide nothing a keyword search needs to see.
 * @param {string} sql
 * @returns {string | null}
 */
function plainCode(sql) {
  if (sql.includes("\\")) return null;
  let code = "";
  let start = 0;
  for (let index = 0; index < sql.length;) {
    const pair = sql.slice(index, index + 2);
    if (pair === "--" || sql[index] === "#") {
      const close = sql.indexOf("\n", index);
      const end = close < 0 ? sql.length : close;
      if (COMMENT_UNCLEAR.test(sql.slice(index + (pair === "--" ? 2 : 1), end))) return null;
      index = end;
    } else if (pair === "/*") {
      if (/^\/\*M?!/u.test(sql.slice(index, index + 4))) return null;
      const close = sql.indexOf("*/", index + 2);
      if (COMMENT_UNCLEAR.test(sql.slice(index + 2, close < 0 ? sql.length : close))) return null;
      index = close < 0 ? sql.length : close + 2;
    } else if (sql[index] === "'" || sql[index] === "\"" || sql[index] === "`") {
      const end = quotedEnd(sql, index);
      code += `${sql.slice(start, index)} `;
      index = end;
      start = end;
    } else {
      const delimiter = postgresqlDollarQuoteAt(sql, index);
      if (!delimiter) {
        index += 1;
        continue;
      }
      const close = sql.indexOf(delimiter, index + delimiter.length);
      if (DOLLAR_QUOTE_UNCLEAR.test(sql.slice(index + delimiter.length, close < 0 ? sql.length : close))) return null;
      index = close < 0 ? sql.length : close + delimiter.length;
    }
  }
  return code + sql.slice(start);
}

// SQLite's PRAGMAs whose argument in parentheses names what they read (a table, an index, a count of problems to list),
// never a value they set. Any other PRAGMA called with one sets it: `PRAGMA user_version(5)` is `PRAGMA user_version = 5`.
const PRAGMAS_READING_THEIR_ARGUMENT = new Set([
  "foreign_key_check", "foreign_key_list", "index_info", "index_list", "index_xinfo", "integrity_check", "quick_check",
  "table_info", "table_list", "table_xinfo"
]);

/**
 * The statement's verb, read from its SQL rather than from a driver that labels
 * every row-returning statement alike. A WITH statement is a SELECT only when
 * no data-changing keyword appears anywhere in it; the search deliberately
 * ignores quoting, so a false match only makes the statement look writing.
 * @param {string} sql
 * @returns {string}
 */
function statementCommand(sql = "") {
  // Past what leads the verb: whitespace, comments (MySQL's # line comments too) and the parentheses of `(SELECT 1) UNION (SELECT 2)`.
  return codeCommand(executedCode(sql).replace(/^(?:[\s(]+|--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/u, ""));
}

/** The verb of code that starts the statement (a WITH read as statementCommand says). */
function codeCommand(code) {
  const verb = (code.match(/^[A-Za-z]+/u)?.[0] || "").toUpperCase();
  if (verb !== "WITH") {
    return verb || "COMMAND";
  }
  return code.match(DATA_CHANGING_VERB)?.[0].toUpperCase() || "SELECT";
}

/**
 * Whether a PRAGMA's code (plainCode) sets a value, in either of SQLite's spellings, `name = value` or `name(value)`.
 * A PRAGMA whose name can't be read (quoted) and that is called with an argument counts as setting one.
 * @param {string} code
 */
function pragmaSets(code) {
  if (code.includes("=")) return true;
  if (!code.includes("(")) return false;
  const name = code.match(/^\s*PRAGMA\s+(?:[\w$]*\s*\.\s*)?([\w$]+)\s*\(/iu)?.[1].toLowerCase();
  return !PRAGMAS_READING_THEIR_ARGUMENT.has(name);
}

/**
 * Whether a statement may write, and so asks first. It reads only when its text is plain (plainCode: nothing in it
 * means one thing on one server or setting and another elsewhere), its verb reads, and its code, a comment's text
 * included, holds none of these: INTO after any verb (a SELECT's, MySQL's TABLE's or VALUES' rows into a table, file or
 * variable), := (MySQL's `SELECT @v := 1`, which sets a variable as INTO @v does: a change a read-only transaction
 * does not refuse, though it lasts only as long as the run's own connection, which every run opens and closes), a
 * data-changing verb, or, in a PRAGMA, a value it sets (pragmaSets). A reading verb can still write in ways its text
 * does not show (PostgreSQL's nextval, a function that inserts); the editor's Run as write sends such a statement
 * confirmed.
 * @param {string} sql
 * @returns {boolean}
 */
function statementWrites(sql = "") {
  const code = plainCode(String(sql || ""));
  if (code === null) return true;
  const command = statementCommand(sql);
  if (!READING_COMMANDS.has(command)) return true;
  if (/\bINTO\b|:=/iu.test(code) || DATA_CHANGING_VERB.test(code)) return true;
  return command === "PRAGMA" && pragmaSets(code);
}

/**
 * The data-changing verb a statement leads with or hides in a WITH (DELETE, INSERT, MERGE, REPLACE, UPDATE), or "".
 * @param {string} sql
 * @returns {string}
 */
function dataChangingCommand(sql = "") {
  const command = statementCommand(sql);
  return DATA_CHANGING_COMMANDS.has(command) ? command : "";
}

export {
  dataChangingCommand,
  postgresqlDollarQuoteAt,
  postgresqlEscapeStringAt,
  statementCommand,
  statementWrites
};
