// readable-check: allow no-direct-knex - infrastructure: the database tool's per-engine dialects for a project's own database
import { vibe64Error } from "@local/vibe64-core/server/core";

import {
  inspectMysqlSchema,
  inspectPostgresSchema,
  inspectSqliteSchema
} from "./schemaInspector.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";
import { postgresqlEscapeStringAt } from "../shared/sqlStatement.js";

/**
 * Text from a driver value: binary values (mysql2 Buffers, worker-transferred
 * Uint8Arrays) decode as UTF-8; anything else is trimmed.
 */
function driverText(value = "") {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return Buffer.from(value).toString("utf8");
  }
  return String(value ?? "").trim();
}

// Whether a backslash escapes in a '...' string starting at an index, under each rule a server may read its strings by:
// the policy counts a statement once under each (sqlPolicy.js).
const BACKSLASH_ESCAPES_NOTHING = () => false;
const BACKSLASH_ESCAPES = () => true;

function postgresOrigin(field = {}, maps = {}) {
  const table = maps.byId.get(driverText(field.tableID));
  if (!table || !Number(field.columnID)) {
    return null;
  }
  const column = table.columns.find((candidate) => (
    Number(candidate.databaseIdentity?.columnId) === Number(field.columnID)
  ));
  return column ? { column, table } : null;
}

function mysqlOrigin(field = {}, maps = {}) {
  const schemaName = driverText(field.db);
  const tableName = driverText(field.orgTable);
  const columnName = driverText(field.orgName);
  if (!tableName || !columnName) {
    return null;
  }
  const table = maps.byKey.get(`${schemaName}\u0000${tableName}`);
  const column = table?.columns.find((candidate) => candidate.name === columnName);
  return table && column ? { column, table } : null;
}

const POSTGRESQL_DIALECT = Object.freeze({
  beginReadOnly: (knex, connection) => knex.raw("BEGIN READ ONLY").connection(connection),
  client: "pg",
  // PostgreSQL nests block comments, as the SQL standard says, and ends a -- comment at a carriage return as at a new
  // line (its lexer's non_newline is [^\n\r]).
  comments: Object.freeze({ lineEnds: "\n\r", nested: true }),
  commandResult(raw) {
    return {
      affectedRows: Number(raw?.rowCount || 0),
      command: driverText(raw?.command || "COMMAND"),
      kind: "command",
      warnings: []
    };
  },
  connectionOptions: () => ({}),
  databaseType: (field = {}) => `oid:${Number(field.dataTypeID || 0)}`,
  engine: "postgresql",
  fieldOrigin: postgresOrigin,
  inspectSchema: ({ connection, knex }) => inspectPostgresSchema(knex, connection),
  label: "PostgreSQL",
  lookupSearch(builder, method, column, pattern) {
    builder[method]("CAST(?? AS TEXT) ILIKE ?", [column, pattern]);
  },
  // A run goes as a prepared statement (the extended protocol, which pg uses only when asked or given values), and
  // PostgreSQL holds one command in one: it refuses a second itself ("cannot insert multiple commands into a prepared
  // statement"), so no statement the count misreads can end the run's read-only transaction.
  queryOptions: Object.freeze({ queryMode: "extended", rowMode: "array" }),
  resultSet(raw) {
    if (!Array.isArray(raw?.fields) || raw.fields.length < 1) {
      return null;
    }
    const rows = Array.isArray(raw.rows) ? raw.rows : [];
    return {
      command: driverText(raw.command),
      fields: raw.fields,
      fullRowCount: Number(raw.rowCount ?? rows.length),
      rows
    };
  },
  sanitizeConnectionUrl: (connectionUrl) => connectionUrl,
  // Only E'...' escapes with standard_conforming_strings on, its default; every '...' does with it off, which a
  // database, a role or the connection URL's options may set.
  stringRules: Object.freeze([postgresqlEscapeStringAt, BACKSLASH_ESCAPES]),
  urlProtocols: Object.freeze(["postgres", "postgresql"])
});

// BIGINT values as exact text and dates as the database wrote them, so a key or original value a cell edit binds is
// the stored one; never more than one statement per query.
const MYSQL_CONNECTION_OPTIONS = Object.freeze({
  bigNumberStrings: true,
  dateStrings: true,
  multipleStatements: false,
  supportBigNumbers: true
});

const MYSQL_DIALECT = Object.freeze({
  beginReadOnly: (knex, connection) => knex.raw("START TRANSACTION READ ONLY").connection(connection),
  client: "mysql2",
  // # starts a line comment, -- starts one only before a space or a control character (`--1` is minus minus one), both
  // end at a new line only, and the server runs the SQL inside a /*! ... */ comment (MariaDB's /*M! ... */ too).
  comments: Object.freeze({ dashLineNeedsSpace: true, executable: true, hashLine: true }),
  commandResult(raw = {}, jsonSafeValue = (value) => value) {
    const response = Array.isArray(raw) ? raw[0] || {} : {};
    const warningCount = Number(response.warningStatus || response.warningCount || 0);
    return {
      affectedRows: Number(response.affectedRows || 0),
      insertId: response.insertId == null ? null : jsonSafeValue(response.insertId),
      kind: "command",
      warnings: warningCount > 0
        ? [`The database reported ${warningCount} warning(s).`]
        : [],
      ...(driverText(response.info) ? { message: driverText(response.info) } : {})
    };
  },
  connectionOptions: () => ({ ...MYSQL_CONNECTION_OPTIONS }),
  databaseType: (field = {}) => `type:${Number(field.type || 0)}`,
  engine: "mysql",
  fieldOrigin: mysqlOrigin,
  inspectSchema: ({ connection, knex }) => inspectMysqlSchema(knex, connection),
  label: "MySQL / MariaDB",
  lookupSearch(builder, method, column, pattern) {
    builder[method]("CAST(?? AS CHAR) LIKE ?", [column, pattern]);
  },
  queryOptions: Object.freeze({ rowsAsArray: true }),
  resultSet(raw = {}) {
    const rows = Array.isArray(raw) ? raw[0] : null;
    const fields = Array.isArray(raw) ? raw[1] : null;
    return Array.isArray(rows) && Array.isArray(fields)
      ? {
          fields,
          // A streamed result keeps its first rows and counts all of them.
          fullRowCount: Number(raw[2] ?? rows.length),
          rows
        }
      : null;
  },
  // A URL takes the same options as fields: mysql2 reads each URL option as JSON, so "true" sets true. Multiple
  // statements are left out, never only switched off, and so are client flags, which fields never set and whose
  // MULTI_STATEMENTS would turn them on again.
  sanitizeConnectionUrl(connectionUrl = "") {
    const parsed = new URL(connectionUrl);
    for (const [name, value] of Object.entries(MYSQL_CONNECTION_OPTIONS)) {
      if (value) parsed.searchParams.set(name, "true");
      else parsed.searchParams.delete(name);
    }
    parsed.searchParams.delete("flags");
    return parsed.toString();
  },
  // MySQL's default. Its NO_BACKSLASH_ESCAPES would refuse an ordinary 'it\'s; fine' here, and needs no count of its
  // own: the connection never enables multiple statements (MYSQL_CONNECTION_OPTIONS), so the server refuses a second
  // statement whatever its sql_mode.
  stringRules: Object.freeze([BACKSLASH_ESCAPES]),
  urlProtocols: Object.freeze(["maria", "mariadb", "mysql"])
});

const DATABASE_DIALECTS = Object.freeze({
  sqlite: Object.freeze({
    beginReadOnly: (knex, connection) => knex.raw("BEGIN").connection(connection),
    client: "sqlite3",
    comments: Object.freeze({}),
    commandResult: (raw = {}, jsonSafeValue = (value) => value) => ({
      affectedRows: Number(raw.changes || 0),
      insertId: jsonSafeValue(raw.lastInsertRowid ?? null),
      kind: "command",
      warnings: []
    }),
    connectionOptions: () => ({}),
    databaseType: (field = {}) => driverText(field.type),
    engine: "sqlite",
    fieldOrigin(field = {}, maps = {}) {
      const table = maps.byKey.get(`${driverText(field.database)}\u0000${driverText(field.table)}`);
      const column = table?.columns.find((entry) => entry.name === field.column);
      return table && column ? { table, column } : null;
    },
    inspectSchema: ({ connection, knex }) => inspectSqliteSchema(knex, connection),
    label: "SQLite",
    lookupSearch(builder, method, column, pattern) {
      builder[method]("CAST(?? AS TEXT) LIKE ?", [column, pattern]);
    },
    queryOptions: Object.freeze({ sqliteResultSet: true }),
    // The worker stops reading a result past its bounds, so a limited result
    // knows only that it has more rows than the ones it kept before the last.
    resultSet: (raw = {}) => raw.fields?.length ? {
      fields: raw.fields,
      fullRowCount: raw.limited ? null : raw.rows.length,
      ...(raw.limited ? { rowCountMoreThan: raw.rows.length - 1 } : {}),
      rows: raw.rows
    } : null,
    sanitizeConnectionUrl: (value) => value,
    stringRules: Object.freeze([BACKSLASH_ESCAPES_NOTHING]),
    urlProtocols: Object.freeze(["file"])
  }),
  mysql: MYSQL_DIALECT,
  postgresql: POSTGRESQL_DIALECT
});

function databaseDialect(kind = "") {
  const candidate = toText(kind).toLowerCase();
  const dialect = DATABASE_DIALECTS[candidate];
  if (dialect) {
    return dialect;
  }
  throw vibe64Error(
    candidate
      ? `The session database kind is not supported: ${candidate}.`
      : "The session has no canonical database-tool connection.",
    candidate
      ? "vibe64_session_database_client_unsupported"
      : "vibe64_session_database_kind_missing"
  );
}

async function inspectDatabaseSchema({
  connection,
  knex
}) {
  return databaseDialect(connection.engine).inspectSchema({ connection, knex });
}

const __testables = Object.freeze({ DATABASE_DIALECTS });

export {
  databaseDialect,
  driverText,
  inspectDatabaseSchema,
  __testables
};
