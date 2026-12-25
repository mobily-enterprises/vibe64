// readable-check: allow no-direct-knex - infrastructure: the database tool's runner for the SQL a person writes against a project's own database
// readable-check: allow sql-literal - infrastructure: the database tool runs the SQL a person writes, as written, on a project's own database
import {
  isDeepStrictEqual
} from "node:util";

import {
  vibe64Error
} from "@local/vibe64-core/server/core";

import {
  databaseDialect,
  driverText as text
} from "./databaseDialect.js";
import {
  assertSingleStatement,
  queryId as normalizeQueryId,
  statementCommand
} from "./sqlPolicy.js";
import { tableQuery } from "./tableQuery.js";
import { dataChangingCommand, statementWrites } from "../shared/sqlStatement.js";

const QUERY_TIMEOUT_MS = 20_000;
const QUERY_ROW_LIMIT = 500;
const QUERY_RESPONSE_BYTES = 2 * 1024 * 1024;

// The Knex dialects whose drivers read a JSON column's value as the JSON value it holds (pg and mysql2 parse it).
const JSON_PARSING_DIALECTS = new Set(["mysql", "postgresql"]);
// How each Knex dialect compares a JSON column with a JSON document bound as text.
const JSON_EQUALS = Object.freeze({
  mysql: "?? = CAST(? AS JSON)",
  postgresql: "CAST(?? AS jsonb) = CAST(? AS jsonb)",
  sqlite3: "json(??) = json(?)"
});

// The object kinds that hold their own rows, so accept row insert and delete.
const PHYSICAL_TABLE_KINDS = new Set(["table", "partitioned-table", "foreign-table"]);

function tableKey(schema = "", name = "") {
  return `${text(schema)}\u0000${text(name)}`;
}

function tableMaps(schema) {
  const tables = Array.isArray(schema?.tables) ? schema.tables : [];
  return {
    byId: new Map(tables.map((table) => [text(table.physicalId), table]).filter(([id]) => id)),
    byKey: new Map(tables.map((table) => [tableKey(table.schema, table.name), table]))
  };
}

function relationshipForColumn(schema, table = {}, column = {}) {
  return (Array.isArray(schema?.relationships) ? schema.relationships : []).find((relationship) => (
    relationship.sourceTable === table.qualifiedName && relationship.columns.includes(column.name)
  )) || null;
}

function normalizedResultColumns(fields = [], schema = {}, engine = "postgresql") {
  const maps = tableMaps(schema);
  const dialect = databaseDialect(engine);
  return (Array.isArray(fields) ? fields : []).map((field, index) => {
    const origin = dialect.fieldOrigin(field, maps);
    const relationship = origin
      ? relationshipForColumn(schema, origin.table, origin.column)
      : null;
    return {
      databaseType: origin?.column?.nativeType || (
        dialect.databaseType(field)
      ),
      index,
      label: text(field.name) || `column_${index + 1}`,
      origin: origin ? {
        column: origin.column.name,
        schema: origin.table.schema,
        table: origin.table.name,
        tableKind: origin.table.kind,
        updatable: origin.table.updatable === true
      } : null,
      ...(relationship?.columns?.length === 1 ? {
        lookup: {
          relationshipId: relationship.id,
          referencedColumns: relationship.referencedColumns,
          referencedTable: relationship.referencedTable,
          sourceColumns: relationship.columns
        }
      } : {}),
      source: origin || null
    };
  });
}

function jsonSafeValue(value, depth = 0) {
  if (value == null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return {
      base64: Buffer.from(value).toString("base64"),
      byteLength: value.length,
      kind: "binary"
    };
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (depth > 20) {
    return "[value too deeply nested]";
  }
  if (Array.isArray(value)) {
    return value.map((entry) => jsonSafeValue(entry, depth + 1));
  }
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
      key,
      jsonSafeValue(entry, depth + 1)
    ]));
  }
  return String(value);
}

function plainValue(value) {
  return value == null || ["bigint", "boolean", "number", "string"].includes(typeof value);
}

function plainArray(value) {
  return Array.isArray(value) && value.every((entry) => plainValue(entry) || plainArray(entry));
}

/**
 * A cell, original, key or new-row value as the Knex binding for its column in the inspected schema: a plain value as
 * it is, `{ kind: "binary", base64 }` as bytes, an object or array as JSON text in a JSON column, and an array of
 * plain values in a PostgreSQL array column. Anything else is refused before any SQL is built: the MySQL driver writes
 * an object binding as `column` = value pairs and an array as a list, which could set other columns of the row.
 */
function databaseValue(value, column = {}) {
  if (plainValue(value)) {
    return value;
  }
  if (value.kind === "binary" && typeof value.base64 === "string") {
    return Buffer.from(value.base64, "base64");
  }
  if (/json/iu.test(column.nativeType || column.dataType || "")) {
    return JSON.stringify(value);
  }
  if (/\[\]$/u.test(column.nativeType || "") && plainArray(value)) {
    return value;
  }
  throw vibe64Error(
    `The value for ${text(column.name) || "this column"} must be text, a number, true or false, NULL or binary data; only a JSON column takes an object or array, and an array column an array of text, numbers, true or false or NULL.`,
    "vibe64_database_value_invalid"
  );
}

function boundedRows(rows = []) {
  const output = [];
  let bytes = 2;
  let responseLimited = false;
  for (const row of rows) {
    if (output.length >= QUERY_ROW_LIMIT) {
      break;
    }
    const normalized = (Array.isArray(row) ? row : Object.values(row || {})).map((value) => jsonSafeValue(value));
    const rowBytes = Buffer.byteLength(JSON.stringify(normalized), "utf8") + 1;
    if (bytes + rowBytes > QUERY_RESPONSE_BYTES) {
      responseLimited = true;
      break;
    }
    bytes += rowBytes;
    output.push(normalized);
  }
  return {
    bytes,
    responseLimited,
    rows: output,
    truncated: responseLimited || output.length < rows.length
  };
}

function representedColumns(columns = [], table = {}) {
  const represented = new Map();
  for (const column of columns) {
    if (
      column.source?.table?.qualifiedName === table.qualifiedName &&
      !represented.has(column.source.column.name)
    ) {
      represented.set(column.source.column.name, column.index);
    }
  }
  return represented;
}

function usableRowKey(row = [], columns = [], table = {}) {
  const represented = representedColumns(columns, table);
  let nullKey = false;
  for (const key of Array.isArray(table.keys) ? table.keys : []) {
    if (!key.columns.every((columnName) => represented.has(columnName))) {
      continue;
    }
    const values = key.columns.map((columnName) => row[represented.get(columnName)]);
    if (values.some((value) => value == null)) {
      nullKey = true;
      continue;
    }
    return {
      key,
      values: key.columns.map((column, index) => ({
        column,
        value: values[index]
      }))
    };
  }
  return {
    key: null,
    nullKey,
    values: []
  };
}

function missingKeyReason(table = {}, columns = []) {
  const represented = representedColumns(columns, table);
  const key = (Array.isArray(table.keys) ? table.keys : [])[0];
  if (!key) {
    return `The source ${table.kind === "view" ? "view" : "table"} has no primary or unique key.`;
  }
  const missing = key.columns.filter((column) => !represented.has(column));
  return missing.length
    ? `Include ${missing.map((column) => `${table.qualifiedName}.${column}`).join(", ")} in the query to edit this value.`
    : "This joined row has no non-null source identity.";
}

function ambiguousSourceTables(columns = []) {
  const occurrences = new Map();
  const ambiguous = new Set();
  for (const column of columns) {
    const table = column.source?.table;
    const sourceColumn = column.source?.column;
    if (!table || !sourceColumn) {
      continue;
    }
    const key = `${table.qualifiedName}\u0000${sourceColumn.name}`;
    if (occurrences.has(key)) {
      ambiguous.add(table.qualifiedName);
    } else {
      occurrences.set(key, true);
    }
  }
  return ambiguous;
}

function cellEditMetadata(row = [], columns = []) {
  const ambiguousTables = ambiguousSourceTables(columns);
  const identities = new Map();
  for (const resultColumn of columns) {
    const table = resultColumn.source?.table;
    if (table && !identities.has(table.qualifiedName)) {
      identities.set(table.qualifiedName, usableRowKey(row, columns, table));
    }
  }
  return columns.map((resultColumn) => {
    const source = resultColumn.source;
    if (!source) {
      return {
        editable: false,
        reason: "Calculated or derived results are read-only."
      };
    }
    if (ambiguousTables.has(source.table.qualifiedName)) {
      return {
        editable: false,
        reason: "This source table appears more than once or projects a physical column more than once, so its row identity is ambiguous."
      };
    }
    if (source.table.updatable !== true) {
      return {
        editable: false,
        reason: `The source ${source.table.kind === "view" ? "view" : "table"} is read-only.`
      };
    }
    if (source.column.immutable) {
      return {
        editable: false,
        reason: "Generated and identity columns are read-only."
      };
    }
    const identity = identities.get(source.table.qualifiedName);
    if (!identity?.key) {
      return {
        editable: false,
        reason: missingKeyReason(source.table, columns)
      };
    }
    return {
      column: source.column.name,
      editable: true,
      key: {
        columns: identity.values,
        name: identity.key.name,
        primary: identity.key.primary === true
      },
      originalValue: row[resultColumn.index],
      table: {
        name: source.table.name,
        schema: source.table.schema
      }
    };
  });
}

function rowEditMetadata(row = [], columns = []) {
  const ambiguousTables = ambiguousSourceTables(columns);
  const tables = new Map();
  for (const column of columns) {
    const table = column.source?.table;
    if (table && !tables.has(table.qualifiedName)) {
      tables.set(table.qualifiedName, table);
    }
  }
  return [...tables.values()].flatMap((table) => {
    const identity = usableRowKey(row, columns, table);
    if (
      !identity.key ||
      ambiguousTables.has(table.qualifiedName) ||
      !PHYSICAL_TABLE_KINDS.has(table.kind)
    ) {
      return [];
    }
    return [{
      key: {
        columns: identity.values,
        name: identity.key.name,
        primary: identity.key.primary === true
      },
      table: {
        name: table.name,
        schema: table.schema
      }
    }];
  });
}

function publicColumns(columns = []) {
  return columns.map(({ source: _source, ...column }) => column);
}

/**
 * A result set's command is the driver's own when it reports one (PostgreSQL);
 * otherwise it is read from the executed statement, so a row-returning write
 * such as INSERT ... RETURNING or CALL is never mistaken for a SELECT. A
 * statement that changes rows is named by that write even when the driver says
 * SELECT, as PostgreSQL does for a data-changing WITH.
 */
function normalizeRawResponse(raw, schema = {}, connection = {}, sql = "") {
  const dialect = databaseDialect(connection.engine);
  const resultSet = dialect.resultSet(raw);
  if (resultSet) {
    const command = dataChangingCommand(sql) || resultSet.command || statementCommand(sql);
    const columns = normalizedResultColumns(resultSet.fields, schema, connection.engine);
    const bounded = boundedRows(resultSet.rows);
    return {
      ...bounded,
      cellMeta: bounded.rows.map((row) => cellEditMetadata(row, columns)),
      columns: publicColumns(columns),
      command,
      fullRowCount: resultSet.fullRowCount,
      kind: "result-set",
      ...(resultSet.rowCountMoreThan != null ? { rowCountMoreThan: resultSet.rowCountMoreThan } : {}),
      rowMeta: bounded.rows.map((row) => rowEditMetadata(row, columns))
    };
  }
  // MySQL and SQLite report no command for a write, so it is the statement's own verb.
  const result = dialect.commandResult(raw, jsonSafeValue);
  return { ...result, command: result.command || statementCommand(sql) };
}

async function beginReadOnly(knex, connection, engine = "postgresql") {
  await databaseDialect(engine).beginReadOnly(knex, connection);
}

async function rollbackReadOnly(knex, connection) {
  await knex.raw("ROLLBACK").connection(connection).catch(() => null);
}

/** Sends one statement as a run does, with its engine's query options: one row past the limit tells the result it was cut. */
function sendStatement(knex, connection, engine, statement) {
  return knex.raw(statement)
    .options({ ...databaseDialect(engine).queryOptions, resultRowLimit: QUERY_ROW_LIMIT + 1 })
    .connection(connection)
    .timeout(QUERY_TIMEOUT_MS, { cancel: true });
}

async function executeDatabaseQuery({
  activeQueries = new Map(),
  connection: descriptor = {},
  knex,
  queryId = "",
  readOnly = true,
  schema = {},
  sql = "",
  signal
}) {
  const statement = assertSingleStatement(sql, descriptor.engine);
  // A read-only transaction is not enough by itself: on MySQL and MariaDB a statement that commits implicitly (DROP,
  // TRUNCATE, ALTER, CREATE) ends it before it runs, and SELECT … INTO OUTFILE is not refused by one. So every
  // read-only run, the database copilot's included, refuses a statement that may write, as the editor's Run does.
  if (readOnly && statementWrites(statement)) {
    throw vibe64Error(
      "A read-only run cannot run a statement that may write. Unlock writes and confirm it to run it.",
      "vibe64_database_read_only_statement_writes"
    );
  }
  signal?.throwIfAborted();
  const normalizedId = normalizeQueryId(queryId);
  if (activeQueries.has(normalizedId)) {
    throw vibe64Error(
      "A database query with that id is already running.",
      "vibe64_database_query_id_active"
    );
  }
  const startedAt = Date.now();
  let connection = null;
  let readTransaction = false;
  const active = { cancel: null, readOnly, startedAt: new Date(startedAt).toISOString() };
  activeQueries.set(normalizedId, active);
  try {
    connection = await knex.client.acquireConnection();
    signal?.throwIfAborted();
    active.cancel = () => knex.client.cancelQuery(connection);
    if (readOnly) {
      await beginReadOnly(knex, connection, descriptor.engine);
      readTransaction = true;
    }
    signal?.throwIfAborted();
    const raw = await sendStatement(knex, connection, descriptor.engine, statement);
    signal?.throwIfAborted();
    const result = normalizeRawResponse(raw, schema, descriptor, statement);
    return {
      ...result,
      durationMs: Date.now() - startedAt,
      ok: true,
      queryId: normalizedId,
      readOnly
    };
  } finally {
    if (readTransaction) {
      await rollbackReadOnly(knex, connection);
    }
    if (activeQueries.get(normalizedId) === active) {
      activeQueries.delete(normalizedId);
    }
    if (connection) await knex.client.releaseConnection(connection);
  }
}

async function cancelDatabaseQuery(activeQueries = new Map(), value = "") {
  const normalizedId = normalizeQueryId(value);
  const active = activeQueries.get(normalizedId);
  if (!active?.cancel) {
    return {
      cancelled: false,
      ok: true,
      queryId: normalizedId
    };
  }
  await active.cancel();
  return {
    cancelled: true,
    ok: true,
    queryId: normalizedId
  };
}

function schemaTable(schema, tableInput = {}) {
  const table = (Array.isArray(schema?.tables) ? schema.tables : []).find((candidate) => (
    candidate.schema === text(tableInput.schema) && candidate.name === text(tableInput.name)
  ));
  if (!table) {
    throw vibe64Error(
      "The source table is not present in the refreshed schema. Refresh and try again.",
      "vibe64_database_source_table_missing"
    );
  }
  return table;
}

function schemaColumn(table = {}, value = "") {
  const column = table.columns.find((candidate) => candidate.name === text(value));
  if (!column) {
    throw vibe64Error(
      "The source column is not present in the refreshed schema. Refresh and try again.",
      "vibe64_database_source_column_missing"
    );
  }
  return column;
}

function validatedKey(table, input) {
  const inputColumns = Array.isArray(input?.columns) ? input.columns : [];
  const names = inputColumns.map((entry) => text(entry?.column));
  const key = table.keys.find((candidate) => (
    candidate.columns.length === names.length && candidate.columns.every((name, index) => name === names[index])
  ));
  if (!key || inputColumns.some((entry) => entry?.value == null)) {
    throw vibe64Error(
      "The source row identity is incomplete or no longer valid.",
      "vibe64_database_row_identity_invalid"
    );
  }
  return inputColumns.map((entry) => {
    const column = schemaColumn(table, entry.column);
    return {
      column: column.name,
      value: databaseValue(entry.value, column)
    };
  });
}

function applyWhere(query, values = []) {
  for (const entry of values) {
    if (entry.value == null) {
      query.whereNull(entry.column);
    } else {
      query.where(entry.column, entry.value);
    }
  }
  return query;
}

/**
 * Runs a change meant for one row in its own transaction. A key the schema names may no longer be unique (an index
 * dropped since the refresh), so a change that matched another number of rows is rolled back with `refusal`, and what
 * it says is so: nothing changed. `change` builds its query on the transaction it is given.
 */
function changeOneRow(knex, change, refusal) {
  return knex.transaction(async (trx) => {
    const affectedRows = Number(await change(trx) || 0);
    if (affectedRows !== 1) throw refusal(affectedRows);
    return affectedRows;
  });
}

async function updateDatabaseCell({
  edit = {},
  knex,
  schema = {},
  value
} = {}) {
  const table = schemaTable(schema, edit.table);
  if (table.updatable !== true) {
    throw vibe64Error("The source table or view is read-only.", "vibe64_database_source_read_only");
  }
  const column = schemaColumn(table, edit.column);
  if (column.immutable) {
    throw vibe64Error("Generated and identity columns cannot be edited.", "vibe64_database_column_immutable");
  }
  const key = validatedKey(table, edit.key);
  if (isDeepStrictEqual(edit.originalValue, value)) {
    return { affectedRows: 0, changed: false, ok: true };
  }
  // PostgreSQL's and MySQL's drivers read every JSON value, a scalar too, as the value it holds: a cell that held one
  // compares, and is written, as JSON text. A NULL cell's typed text is the JSON text it is, and SQLite reads JSON as text.
  const jsonValue = edit.originalValue != null && /json/iu.test(column.nativeType || column.dataType || "") &&
    JSON_PARSING_DIALECTS.has(knex.client.dialect);
  const originalValue = jsonValue ? JSON.stringify(edit.originalValue) : databaseValue(edit.originalValue, column);
  const nextValue = jsonValue && value !== null ? JSON.stringify(value) : databaseValue(value, column);
  const affectedRows = await changeOneRow(knex, (trx) => {
    const query = applyWhere(tableQuery(trx, table), key);
    if (originalValue == null) {
      query.whereNull(column.name);
    } else if (jsonValue || (typeof originalValue === "string" && typeof edit.originalValue === "object")) {
      // A JSON document compares as JSON: PostgreSQL's json has no equality, and MySQL's JSON never equals its text.
      query.whereRaw(JSON_EQUALS[knex.client.dialect] || "?? = ?", [column.name, originalValue]);
    } else {
      query.where(column.name, originalValue);
    }
    return query.update({ [column.name]: nextValue });
  }, (count) => vibe64Error(
    count === 0
      ? "The source value changed since this query ran. Rerun the query and try again."
      : "The edit matched more than one source row and was refused.",
    count === 0
      ? "vibe64_database_edit_conflict"
      : "vibe64_database_edit_ambiguous"
  ));
  return { affectedRows, changed: true, ok: true };
}

function insertRecord(table, values, knex) {
  const record = {};
  for (const [name, value] of Object.entries(values && typeof values === "object" ? values : {})) {
    const column = schemaColumn(table, name);
    if (column.immutable) {
      continue;
    }
    if (knex.client.dialect === "sqlite3" && value && typeof value === "object" && value.useDefault === true) {
      continue;
    }
    record[column.name] = value && typeof value === "object" && value.useDefault === true
      ? knex.raw("DEFAULT")
      : databaseValue(value, column);
  }
  return record;
}

async function insertDatabaseRow({
  knex,
  schema = {},
  table: tableInput = {},
  values = {}
} = {}) {
  const table = schemaTable(schema, tableInput);
  if (!PHYSICAL_TABLE_KINDS.has(table.kind)) {
    throw vibe64Error("Insert requires a physical table.", "vibe64_database_insert_table_required");
  }
  const record = insertRecord(table, values, knex);
  if (Object.keys(record).length < 1) {
    throw vibe64Error("Enter at least one value to insert.", "vibe64_database_insert_values_required");
  }
  const result = await tableQuery(knex, table).insert(record);
  return {
    affectedRows: 1,
    insertedId: Array.isArray(result) ? jsonSafeValue(result[0]) : null,
    ok: true
  };
}

async function deleteDatabaseRow({
  confirmed = false,
  key = {},
  knex,
  schema = {},
  table: tableInput = {}
} = {}) {
  if (confirmed !== true) {
    throw vibe64Error("Confirm the source-row deletion first.", "vibe64_database_delete_confirmation_required");
  }
  const table = schemaTable(schema, tableInput);
  if (!PHYSICAL_TABLE_KINDS.has(table.kind)) {
    throw vibe64Error("Delete requires a physical table.", "vibe64_database_delete_table_required");
  }
  const identity = validatedKey(table, key);
  const affectedRows = await changeOneRow(knex, (trx) => applyWhere(tableQuery(trx, table), identity).delete(), (count) => (
    vibe64Error(
      count === 0 ? "The source row no longer exists." : "The delete matched more than one source row and was refused.",
      count === 0 ? "vibe64_database_delete_conflict" : "vibe64_database_delete_ambiguous"
    )
  ));
  return { affectedRows, ok: true };
}

const __testables = Object.freeze({ databaseValue, normalizeRawResponse, sendStatement });

export {
  cancelDatabaseQuery,
  deleteDatabaseRow,
  executeDatabaseQuery,
  insertDatabaseRow,
  jsonSafeValue,
  updateDatabaseCell,
  __testables
};
