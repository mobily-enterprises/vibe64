import {
  randomUUID
} from "node:crypto";

import {
  vibe64Error
} from "@local/vibe64-core/server/core";

import {
  databaseDialect
} from "./databaseDialect.js";
import { postgresqlDollarQuoteAt, statementCommand } from "../shared/sqlStatement.js";

const QUERY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const MAX_QUERY_TEXT_BYTES = 512 * 1024;

function normalizedSql(value = "") {
  const sql = String(value || "").trim();
  if (!sql) {
    throw vibe64Error("Enter a SQL statement to run.", "vibe64_database_query_required");
  }
  if (Buffer.byteLength(sql, "utf8") > MAX_QUERY_TEXT_BYTES) {
    throw vibe64Error(
      "The SQL statement is too large to run in the session database tool.",
      "vibe64_database_query_too_large"
    );
  }
  return sql;
}

// How many statements `sql` holds, the editor's first answer: PostgreSQL and MySQL refuse a second statement themselves
// (PostgreSQL's prepared statement, MySQL's connection without multiple statements; databaseDialect), so there this count
// gives the refusal its own words. SQLite refuses nothing: it prepares the first statement and drops the rest without an
// error (sqliteWorker.js), so nothing after the first ever runs, and this count is SQLite's only refusal. It splits
// where the server splits: a part between semicolons counts when it holds any SQL beyond comments. Comments follow the
// engine (`comments` of its dialect): PostgreSQL nests block comments and ends a line comment at a carriage return too;
// MySQL also starts a line comment with #, starts one with -- only before a space or a control character, and runs the
// SQL of a block comment that begins with ! (MariaDB's M! too). Only PostgreSQL has dollar quotes (sqlStatement.js's
// postgresqlDollarQuoteAt, the one reader of their tags). Whether a backslash escapes in a '...' string is
// `singleQuoteBackslashEscapes`, one of the dialect's `stringRules`.
function sqlStatementCount(sql = "", engine = "postgresql", singleQuoteBackslashEscapes = databaseDialect(engine).stringRules[0]) {
  const dialect = databaseDialect(engine);
  const comments = dialect.comments || {};
  const lineEnds = comments.lineEnds || "\n";
  let statements = 0;
  let code = false;
  let state = "normal";
  let commentDepth = 0;
  let dollarDelimiter = "";
  let backslashEscapes = false;
  for (let index = 0; index < sql.length; index += 1) {
    const character = sql[index];
    const next = sql[index + 1] || "";

    if (state === "line-comment") {
      if (lineEnds.includes(character)) {
        state = "normal";
      }
      continue;
    }
    if (state === "block-comment") {
      if (character === "*" && next === "/") {
        index += 1;
        commentDepth -= 1;
        if (commentDepth === 0) state = "normal";
      } else if (comments.nested && character === "/" && next === "*") {
        index += 1;
        commentDepth += 1;
      }
      continue;
    }
    if (state === "single-quote") {
      // An escaping backslash takes the next character first, so `\'` is a quote and a ' after it ends the string.
      if ((backslashEscapes && character === "\\") || (character === "'" && next === "'")) {
        index += 1;
      } else if (character === "'") {
        state = "normal";
      }
      continue;
    }
    if (state === "double-quote") {
      if (character === "\"" && next === "\"") {
        index += 1;
      } else if (character === "\"") {
        state = "normal";
      }
      continue;
    }
    if (state === "backtick") {
      if (character === "`" && next === "`") {
        index += 1;
      } else if (character === "`") {
        state = "normal";
      }
      continue;
    }
    if (state === "bracket") {
      if (character === "]") state = "normal";
      continue;
    }
    if (state === "dollar-quote") {
      if (sql.startsWith(dollarDelimiter, index)) {
        index += dollarDelimiter.length - 1;
        state = "normal";
      }
      continue;
    }

    const dashLine = character === "-" && next === "-" &&
      !(comments.dashLineNeedsSpace && /[!-~\u{80}-\u{10FFFF}]/u.test(sql[index + 2] || ""));
    if (dashLine || (comments.hashLine && character === "#")) {
      if (character === "-") index += 1;
      state = "line-comment";
      continue;
    }
    if (character === "/" && next === "*") {
      if (comments.executable && (sql[index + 2] === "!" || sql.startsWith("M!", index + 2))) code = true;
      index += 1;
      commentDepth = 1;
      state = "block-comment";
      continue;
    }
    if (character === ";") {
      if (code) statements += 1;
      code = false;
      continue;
    }
    if (!/\s/u.test(character)) code = true;
    if (character === "'") {
      backslashEscapes = singleQuoteBackslashEscapes(sql, index);
      state = "single-quote";
    } else if (character === "\"") {
      state = "double-quote";
    } else if (character === "`") {
      state = "backtick";
    } else if (character === "[" && engine === "sqlite") {
      state = "bracket";
    } else if (character === "$" && dialect.engine === "postgresql") {
      dollarDelimiter = postgresqlDollarQuoteAt(sql, index);
      if (dollarDelimiter) {
        index += dollarDelimiter.length - 1;
        state = "dollar-quote";
      }
    }
  }
  return statements + (code ? 1 : 0);
}

// One statement under every string rule its server may read it by (the dialect's `stringRules`), or the count's
// reading could pair a quote otherwise than the server and hide the statements after it.
function assertSingleStatement(value = "", engine = "postgresql") {
  const sql = normalizedSql(value);
  if (databaseDialect(engine).stringRules.some((rule) => sqlStatementCount(sql, engine, rule) !== 1)) {
    throw vibe64Error(
      "Run exactly one SQL statement at a time.",
      "vibe64_database_single_statement_required"
    );
  }
  return sql;
}

function queryId(value = "") {
  const candidate = String(value || "").trim() || randomUUID();
  if (!QUERY_ID_PATTERN.test(candidate)) {
    throw vibe64Error("The database query id is invalid.", "vibe64_database_query_id_invalid");
  }
  return candidate;
}

export {
  assertSingleStatement,
  queryId,
  statementCommand
};
