// readable-check: allow no-direct-knex - infrastructure: the database tool's schema reader for a project's own database
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

const postgresTablesQuery = (knex) => knex.raw(`
  SELECT
    n.nspname AS schema_name,
    c.relname AS table_name,
    c.oid::text AS table_id,
    c.relkind,
    obj_description(c.oid, 'pg_class') AS comment,
    CASE
      WHEN c.relkind IN ('r', 'p', 'f') THEN true
      WHEN c.relkind = 'v' THEN COALESCE(v.is_updatable = 'YES', false)
      ELSE false
    END AS is_updatable,
    CASE WHEN c.relispartition THEN (
      SELECT i.inhparent::text FROM pg_catalog.pg_inherits i WHERE i.inhrelid = c.oid
    ) END AS partition_parent_id
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN information_schema.views v
    ON v.table_schema = n.nspname AND v.table_name = c.relname
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND n.nspname <> 'information_schema'
    AND n.nspname !~ '^pg_(catalog|toast|temp_|toast_temp_)'
    AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
    AND pg_catalog.has_table_privilege(c.oid, 'SELECT')
  ORDER BY n.nspname, c.relname
`);

const postgresColumnsQuery = (knex) => knex.raw(`
  SELECT
    c.oid::text AS table_id,
    n.nspname AS schema_name,
    c.relname AS table_name,
    a.attnum AS column_id,
    a.attname AS column_name,
    a.attnum AS ordinal_position,
    pg_catalog.format_type(a.atttypid, a.atttypmod) AS native_type,
    t.typname AS data_type,
    NOT a.attnotnull AS is_nullable,
    pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS column_default,
    a.attidentity AS identity_kind,
    a.attgenerated AS generated_kind,
    pg_catalog.col_description(c.oid, a.attnum) AS comment
  FROM pg_catalog.pg_attribute a
  JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
  LEFT JOIN pg_catalog.pg_attrdef d
    ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND a.attnum > 0
    AND NOT a.attisdropped
    AND n.nspname <> 'information_schema'
    AND n.nspname !~ '^pg_(catalog|toast|temp_|toast_temp_)'
    AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
    AND pg_catalog.has_table_privilege(c.oid, 'SELECT')
  ORDER BY n.nspname, c.relname, a.attnum
`);

const postgresConstraintsQuery = (knex) => knex.raw(`
  SELECT
    con.oid::text AS constraint_id,
    con.conname AS constraint_name,
    con.contype AS constraint_type,
    source_ns.nspname AS schema_name,
    source.relname AS table_name,
    source.oid::text AS table_id,
    con.conkey AS source_column_ids,
    target_ns.nspname AS referenced_schema_name,
    target.relname AS referenced_table_name,
    target.oid::text AS referenced_table_id,
    con.confkey AS referenced_column_ids,
    con.confupdtype AS update_action,
    con.confdeltype AS delete_action,
    con.confmatchtype AS match_type,
    con.condeferrable AS is_deferrable,
    con.condeferred AS initially_deferred,
    pg_catalog.pg_get_constraintdef(con.oid, true) AS definition
  FROM pg_catalog.pg_constraint con
  JOIN pg_catalog.pg_class source ON source.oid = con.conrelid
  JOIN pg_catalog.pg_namespace source_ns ON source_ns.oid = source.relnamespace
  LEFT JOIN pg_catalog.pg_class target ON target.oid = con.confrelid
  LEFT JOIN pg_catalog.pg_namespace target_ns ON target_ns.oid = target.relnamespace
  WHERE source.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND source_ns.nspname <> 'information_schema'
    AND source_ns.nspname !~ '^pg_(catalog|toast|temp_|toast_temp_)'
    AND pg_catalog.has_schema_privilege(source_ns.oid, 'USAGE')
    AND pg_catalog.has_table_privilege(source.oid, 'SELECT')
  ORDER BY source_ns.nspname, source.relname, con.conname
`);

// An expression's place in an index (indkey 0) names no column, so it stays in `columns` as NULL.
const postgresIndexesQuery = (knex) => knex.raw(`
  SELECT
    idx.oid::text AS index_id,
    ns.nspname AS schema_name,
    tbl.relname AS table_name,
    tbl.oid::text AS table_id,
    idx.relname AS index_name,
    i.indisprimary AS is_primary,
    i.indisunique AS is_unique,
    i.indisvalid AS is_valid,
    i.indisready AS is_ready,
    am.amname AS method,
    array_agg(att.attname ORDER BY keys.ordinality) AS columns,
    pg_catalog.pg_get_expr(i.indpred, i.indrelid) AS predicate,
    pg_catalog.pg_get_indexdef(i.indexrelid) AS definition
  FROM pg_catalog.pg_index i
  JOIN pg_catalog.pg_class tbl ON tbl.oid = i.indrelid
  JOIN pg_catalog.pg_namespace ns ON ns.oid = tbl.relnamespace
  JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
  JOIN pg_catalog.pg_am am ON am.oid = idx.relam
  LEFT JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS keys(attnum, ordinality) ON true
  LEFT JOIN pg_catalog.pg_attribute att
    ON att.attrelid = tbl.oid AND att.attnum = keys.attnum
  WHERE tbl.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND ns.nspname <> 'information_schema'
    AND ns.nspname !~ '^pg_(catalog|toast|temp_|toast_temp_)'
    AND pg_catalog.has_schema_privilege(ns.oid, 'USAGE')
    AND pg_catalog.has_table_privilege(tbl.oid, 'SELECT')
  GROUP BY idx.oid, ns.nspname, tbl.relname, tbl.oid, idx.relname,
    i.indisprimary, i.indisunique, i.indisvalid, i.indisready,
    am.amname, i.indpred, i.indrelid, i.indexrelid
  ORDER BY ns.nspname, tbl.relname, idx.relname
`);

const mysqlTablesQuery = (knex) => knex.raw(`
  SELECT
    t.TABLE_SCHEMA AS schema_name,
    t.TABLE_NAME AS table_name,
    t.TABLE_TYPE AS table_type,
    t.ENGINE AS storage_engine,
    t.TABLE_COMMENT AS comment,
    CASE
      WHEN t.TABLE_TYPE = 'BASE TABLE' THEN 1
      ELSE COALESCE(v.IS_UPDATABLE = 'YES', 0)
    END AS is_updatable
  FROM information_schema.TABLES t
  LEFT JOIN information_schema.VIEWS v
    ON v.TABLE_SCHEMA = t.TABLE_SCHEMA AND v.TABLE_NAME = t.TABLE_NAME
  WHERE t.TABLE_SCHEMA = DATABASE()
  ORDER BY t.TABLE_NAME
`);

const mysqlColumnsQuery = (knex) => knex.raw(`
  SELECT
    c.TABLE_SCHEMA AS schema_name,
    c.TABLE_NAME AS table_name,
    c.COLUMN_NAME AS column_name,
    c.ORDINAL_POSITION AS ordinal_position,
    c.DATA_TYPE AS data_type,
    c.COLUMN_TYPE AS native_type,
    c.IS_NULLABLE AS is_nullable,
    c.COLUMN_DEFAULT AS column_default,
    c.EXTRA AS extra,
    c.GENERATION_EXPRESSION AS generation_expression,
    c.COLUMN_COMMENT AS comment,
    c.CHARACTER_SET_NAME AS character_set,
    c.COLLATION_NAME AS collation_name
  FROM information_schema.COLUMNS c
  WHERE c.TABLE_SCHEMA = DATABASE()
  ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION
`);

const mysqlConstraintColumnsQuery = (knex) => knex.raw(`
  SELECT
    tc.TABLE_SCHEMA AS schema_name,
    tc.TABLE_NAME AS table_name,
    tc.CONSTRAINT_NAME AS constraint_name,
    tc.CONSTRAINT_TYPE AS constraint_type,
    kcu.COLUMN_NAME AS column_name,
    kcu.ORDINAL_POSITION AS ordinal_position,
    kcu.REFERENCED_TABLE_SCHEMA AS referenced_schema_name,
    kcu.REFERENCED_TABLE_NAME AS referenced_table_name,
    kcu.REFERENCED_COLUMN_NAME AS referenced_column_name,
    kcu.POSITION_IN_UNIQUE_CONSTRAINT AS referenced_ordinal_position
  FROM information_schema.TABLE_CONSTRAINTS tc
  LEFT JOIN information_schema.KEY_COLUMN_USAGE kcu
    ON kcu.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
    AND kcu.TABLE_NAME = tc.TABLE_NAME
    AND kcu.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
  WHERE tc.TABLE_SCHEMA = DATABASE()
  ORDER BY tc.TABLE_NAME, tc.CONSTRAINT_NAME, kcu.ORDINAL_POSITION
`);

const mysqlReferentialRulesQuery = (knex) => knex.raw(`
  SELECT
    rc.CONSTRAINT_SCHEMA AS schema_name,
    rc.TABLE_NAME AS table_name,
    rc.CONSTRAINT_NAME AS constraint_name,
    rc.UPDATE_RULE AS update_rule,
    rc.DELETE_RULE AS delete_rule,
    rc.MATCH_OPTION AS match_option,
    rc.UNIQUE_CONSTRAINT_SCHEMA AS referenced_schema_name,
    rc.REFERENCED_TABLE_NAME AS referenced_table_name
  FROM information_schema.REFERENTIAL_CONSTRAINTS rc
  WHERE rc.CONSTRAINT_SCHEMA = DATABASE()
  ORDER BY rc.TABLE_NAME, rc.CONSTRAINT_NAME
`);

// MariaDB names a CHECK per table and lists its TABLE_NAME; MySQL names it once per database and has no such column,
// so the rows come whole and each is matched to its table where it names one (mysqlCheckDefinitions).
const mysqlChecksQuery = (knex) => knex.raw(`
  SELECT *
  FROM information_schema.CHECK_CONSTRAINTS
  WHERE CONSTRAINT_SCHEMA = DATABASE()
`);

const mysqlIndexesQuery = (knex) => knex.raw(`
  SELECT
    s.TABLE_SCHEMA AS schema_name,
    s.TABLE_NAME AS table_name,
    s.INDEX_NAME AS index_name,
    s.NON_UNIQUE AS non_unique,
    s.SEQ_IN_INDEX AS sequence_in_index,
    s.COLUMN_NAME AS column_name,
    s.SUB_PART AS prefix_length,
    s.INDEX_TYPE AS method,
    s.COLLATION AS collation,
    s.CARDINALITY AS cardinality,
    s.INDEX_COMMENT AS comment
  FROM information_schema.STATISTICS s
  WHERE s.TABLE_SCHEMA = DATABASE()
  ORDER BY s.TABLE_NAME, s.INDEX_NAME, s.SEQ_IN_INDEX
`);

async function rawRows(query) {
  const result = await query;
  if (Array.isArray(result)) {
    return Array.isArray(result[0]) ? result[0] : [];
  }
  return Array.isArray(result?.rows) ? result.rows : [];
}

function tableKey(schema = "", name = "") {
  return `${toText(schema)}\u0000${toText(name)}`;
}

function qualifiedName(schema = "", name = "") {
  return schema ? `${schema}.${name}` : name;
}

function postgresTableKind(relkind = "") {
  return ({
    f: "foreign-table",
    m: "materialized-view",
    p: "partitioned-table",
    r: "table",
    v: "view"
  })[relkind] || "table";
}

function postgresConstraintType(type = "") {
  return ({
    c: "check",
    f: "foreign-key",
    p: "primary-key",
    u: "unique",
    x: "exclusion"
  })[type] || toText(type);
}

function postgresReferentialAction(action = "") {
  return ({
    a: "NO ACTION",
    c: "CASCADE",
    d: "SET DEFAULT",
    n: "SET NULL",
    r: "RESTRICT"
  })[action] || "";
}

function postgresMatchType(type = "") {
  return ({ f: "FULL", p: "PARTIAL", s: "SIMPLE" })[type] || "";
}

function columnNamesForIds(table, ids = []) {
  const columns = new Map(table.columns.map((column) => [Number(column.databaseIdentity?.columnId), column.name]));
  return (Array.isArray(ids) ? ids : []).map((id) => columns.get(Number(id))).filter(Boolean);
}

function normalizedTable(record = {}, kind = "table") {
  const schema = toText(record.schema_name);
  const name = toText(record.table_name);
  return {
    columns: [],
    comment: record.comment == null ? "" : String(record.comment),
    constraints: [],
    indexes: [],
    keys: [],
    kind,
    name,
    physicalId: toText(record.table_id),
    qualifiedName: qualifiedName(schema, name),
    schema,
    storageEngine: toText(record.storage_engine),
    updatable: record.is_updatable === true || Number(record.is_updatable) === 1
  };
}

/**
 * The keys a cell edit or row delete may name a row by. A unique index with an expression part is unique only with
 * that expression, so neither it nor a MySQL UNIQUE constraint of the same name (which lists only its plain columns)
 * is one.
 */
function editableTableKeys(table = {}) {
  const indexes = Array.isArray(table.indexes) ? table.indexes : [];
  const expressionIndexes = new Set(indexes.filter((index) => index.expression === true).map((index) => index.name));
  const keys = (Array.isArray(table.constraints) ? table.constraints : [])
    .filter((constraint) => (
      ["primary-key", "unique"].includes(constraint.type) &&
      constraint.columns.length > 0 &&
      !expressionIndexes.has(constraint.name)
    ))
    .map((constraint) => ({
      columns: constraint.columns,
      name: constraint.name,
      primary: constraint.type === "primary-key"
    }));
  const signatures = new Set(keys.map((key) => key.columns.join("\u0000")));
  for (const index of indexes) {
    const signature = index.columns.join("\u0000");
    if (
      index.unique === true &&
      index.expression !== true &&
      index.valid === true &&
      index.ready === true &&
      !index.predicate &&
      index.columns.length > 0 &&
      !signatures.has(signature)
    ) {
      keys.push({
        columns: index.columns,
        name: index.name,
        primary: index.primary === true
      });
      signatures.add(signature);
    }
  }
  return keys.sort((left, right) => (
    Number(right.primary) - Number(left.primary) ||
    left.columns.length - right.columns.length ||
    left.name.localeCompare(right.name)
  ));
}

function finalSchema(connection = {}, version = "", tables = []) {
  const relationships = tables.flatMap((table) => table.constraints
    .filter((constraint) => constraint.type === "foreign-key")
    .map((constraint) => ({
      columns: constraint.columns,
      constraintName: constraint.name,
      deleteAction: constraint.deleteAction,
      id: `${table.qualifiedName}:${constraint.name}`,
      matchType: constraint.matchType,
      referencedColumns: constraint.referencedColumns,
      referencedTable: constraint.referencedTable,
      sourceTable: table.qualifiedName,
      updateAction: constraint.updateAction
    })));
  const schemas = [...new Set(tables.map((table) => table.schema))]
    .sort((left, right) => left.localeCompare(right))
    .map((name) => ({
      name,
      tables: tables.filter((table) => table.schema === name).map((table) => table.qualifiedName)
    }));
  return {
    database: connection.database,
    engine: connection.engine,
    engineLabel: connection.label,
    refreshedAt: new Date().toISOString(),
    relationships,
    schemaVersion: 1,
    schemas,
    tables,
    version: toText(version)
  };
}

async function inspectPostgresSchema(knex, connection = {}) {
  const [versionRows, tableRows, columnRows, constraintRows, indexRows] = await Promise.all([
    rawRows(knex.raw("SELECT current_database() AS database_name, current_schema() AS default_schema, version() AS version")),
    rawRows(postgresTablesQuery(knex)),
    rawRows(postgresColumnsQuery(knex)),
    rawRows(postgresConstraintsQuery(knex)),
    rawRows(postgresIndexesQuery(knex))
  ]);
  const tables = tableRows.map((record) => normalizedTable(record, postgresTableKind(record.relkind)));
  const byKey = new Map(tables.map((table) => [tableKey(table.schema, table.name), table]));
  const byId = new Map(tables.map((table) => [table.physicalId, table]));
  // A partition is part of its parent table, as the catalog says (pg_inherits, for partitions only): it names the root
  // table it belongs to, through nested partitioning, as far up as this login can see.
  const parents = new Map(tableRows.filter((record) => record.partition_parent_id)
    .map((record) => [toText(record.table_id), toText(record.partition_parent_id)]));
  for (const table of tables) {
    let root = null;
    // Each table once, so no answer, however wrong, loops forever.
    const seen = new Set([table.physicalId]);
    for (let id = parents.get(table.physicalId); byId.has(id) && !seen.has(id); id = parents.get(id)) {
      seen.add(id);
      root = byId.get(id);
    }
    if (root) table.partitionOf = root.qualifiedName;
  }

  for (const record of columnRows) {
    const table = byKey.get(tableKey(record.schema_name, record.table_name));
    if (!table) {
      continue;
    }
    const identityKind = toText(record.identity_kind);
    const generatedKind = toText(record.generated_kind);
    table.columns.push({
      characterSet: "",
      collation: "",
      comment: record.comment == null ? "" : String(record.comment),
      dataType: toText(record.data_type),
      databaseIdentity: {
        columnId: Number(record.column_id),
        tableId: toText(record.table_id)
      },
      default: record.column_default == null ? null : String(record.column_default),
      generated: Boolean(generatedKind),
      generatedExpression: generatedKind ? toText(record.column_default) : "",
      identity: Boolean(identityKind),
      identityKind,
      immutable: Boolean(identityKind || generatedKind),
      name: toText(record.column_name),
      nativeType: toText(record.native_type),
      nullable: record.is_nullable === true,
      ordinal: Number(record.ordinal_position)
    });
  }

  for (const record of constraintRows) {
    const table = byKey.get(tableKey(record.schema_name, record.table_name));
    if (!table) {
      continue;
    }
    const referencedTable = byId.get(toText(record.referenced_table_id));
    table.constraints.push({
      columns: columnNamesForIds(table, record.source_column_ids),
      definition: toText(record.definition),
      deferrable: record.is_deferrable === true,
      deleteAction: postgresReferentialAction(record.delete_action),
      initiallyDeferred: record.initially_deferred === true,
      matchType: postgresMatchType(record.match_type),
      name: toText(record.constraint_name),
      referencedColumns: referencedTable
        ? columnNamesForIds(referencedTable, record.referenced_column_ids)
        : [],
      referencedTable: referencedTable?.qualifiedName || qualifiedName(
        toText(record.referenced_schema_name),
        toText(record.referenced_table_name)
      ),
      type: postgresConstraintType(record.constraint_type),
      updateAction: postgresReferentialAction(record.update_action)
    });
  }

  for (const record of indexRows) {
    const table = byKey.get(tableKey(record.schema_name, record.table_name));
    if (!table) {
      continue;
    }
    const parts = Array.isArray(record.columns) ? record.columns.map(toText) : [];
    table.indexes.push({
      columns: parts.filter(Boolean),
      comment: "",
      definition: toText(record.definition),
      expression: parts.some((part) => !part),
      id: toText(record.index_id),
      method: toText(record.method),
      name: toText(record.index_name),
      predicate: toText(record.predicate),
      primary: record.is_primary === true,
      ready: record.is_ready === true,
      unique: record.is_unique === true,
      valid: record.is_valid === true
    });
  }

  for (const table of tables) {
    table.keys = editableTableKeys(table);
  }

  return { ...finalSchema(connection, versionRows[0]?.version, tables), defaultSchema: toText(versionRows[0]?.default_schema) };
}

function mysqlConstraintType(value = "") {
  return ({
    "CHECK": "check",
    "FOREIGN KEY": "foreign-key",
    "PRIMARY KEY": "primary-key",
    "UNIQUE": "unique"
  })[toText(value).toUpperCase()] || toText(value).toLowerCase();
}

function groupedRows(rows, keyFn) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyFn(row);
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key).push(row);
  }
  return groups;
}

/**
 * A CHECK's clause from information_schema.CHECK_CONSTRAINTS rows: by its table and name where the row names its
 * table (MariaDB), otherwise by its name, which MySQL keeps unique in a database.
 */
function mysqlCheckDefinitions(rows = []) {
  const field = (row, name) => toText(row[name] ?? row[name.toLowerCase()]);
  const byTable = new Map();
  const byName = new Map();
  for (const row of rows) {
    const schema = field(row, "CONSTRAINT_SCHEMA");
    const name = field(row, "CONSTRAINT_NAME");
    const table = field(row, "TABLE_NAME");
    const clause = field(row, "CHECK_CLAUSE");
    if (table) byTable.set(`${tableKey(schema, table)}\u0000${name}`, clause);
    else byName.set(`${schema}\u0000${name}`, clause);
  }
  return (schema, table, name) => byTable.get(`${tableKey(schema, table)}\u0000${toText(name)}`) ??
    byName.get(`${toText(schema)}\u0000${toText(name)}`) ?? "";
}

async function optionalRawRows(query) {
  try {
    return await rawRows(query);
  } catch (error) {
    if (["ER_NO_SUCH_TABLE", "ER_BAD_FIELD_ERROR"].includes(error?.code)) {
      return [];
    }
    throw error;
  }
}

async function inspectMysqlSchema(knex, connection = {}) {
  const [versionRows, tableRows, columnRows, constraintColumnRows, ruleRows, checkRows, indexRows] = await Promise.all([
    rawRows(knex.raw("SELECT DATABASE() AS database_name, VERSION() AS version")),
    rawRows(mysqlTablesQuery(knex)),
    rawRows(mysqlColumnsQuery(knex)),
    rawRows(mysqlConstraintColumnsQuery(knex)),
    rawRows(mysqlReferentialRulesQuery(knex)),
    optionalRawRows(mysqlChecksQuery(knex)),
    rawRows(mysqlIndexesQuery(knex))
  ]);
  const tables = tableRows.map((record) => normalizedTable(
    record,
    toText(record.table_type).toUpperCase() === "VIEW" ? "view" : "table"
  ));
  const byKey = new Map(tables.map((table) => [tableKey(table.schema, table.name), table]));

  for (const record of columnRows) {
    const table = byKey.get(tableKey(record.schema_name, record.table_name));
    if (!table) {
      continue;
    }
    const extra = toText(record.extra).toLowerCase();
    const generatedExpression = toText(record.generation_expression);
    // MySQL 8 marks a column whose default is an expression DEFAULT_GENERATED; only a VIRTUAL or STORED (MariaDB's
    // PERSISTENT) GENERATED column is computed by the database.
    const generated = Boolean(generatedExpression) || /\b(?:virtual|stored|persistent) generated\b/u.test(extra);
    const identity = extra.includes("auto_increment");
    table.columns.push({
      characterSet: toText(record.character_set),
      collation: toText(record.collation_name),
      comment: record.comment == null ? "" : String(record.comment),
      dataType: toText(record.data_type),
      databaseIdentity: {
        columnId: Number(record.ordinal_position),
        tableId: table.qualifiedName
      },
      default: record.column_default == null ? null : String(record.column_default),
      generated,
      generatedExpression,
      identity,
      identityKind: identity ? "auto_increment" : "",
      immutable: generated || identity,
      name: toText(record.column_name),
      nativeType: toText(record.native_type),
      nullable: toText(record.is_nullable).toUpperCase() === "YES",
      ordinal: Number(record.ordinal_position)
    });
  }

  const rules = new Map(ruleRows.map((row) => [
    `${tableKey(row.schema_name, row.table_name)}\u0000${toText(row.constraint_name)}`,
    row
  ]));
  const checkDefinition = mysqlCheckDefinitions(checkRows);
  const constraintGroups = groupedRows(constraintColumnRows, (row) => (
    `${tableKey(row.schema_name, row.table_name)}\u0000${toText(row.constraint_name)}`
  ));
  for (const [constraintKey, records] of constraintGroups) {
    const first = records[0] || {};
    const table = byKey.get(tableKey(first.schema_name, first.table_name));
    if (!table) {
      continue;
    }
    const sorted = [...records].sort((left, right) => Number(left.ordinal_position || 0) - Number(right.ordinal_position || 0));
    const rule = rules.get(constraintKey) || {};
    table.constraints.push({
      columns: sorted.map((record) => toText(record.column_name)).filter(Boolean),
      definition: mysqlConstraintType(first.constraint_type) === "check"
        ? checkDefinition(first.schema_name, first.table_name, first.constraint_name)
        : "",
      deferrable: false,
      deleteAction: toText(rule.delete_rule),
      initiallyDeferred: false,
      matchType: toText(rule.match_option),
      name: toText(first.constraint_name),
      referencedColumns: sorted.map((record) => toText(record.referenced_column_name)).filter(Boolean),
      referencedTable: qualifiedName(
        toText(first.referenced_schema_name || rule.referenced_schema_name),
        toText(first.referenced_table_name || rule.referenced_table_name)
      ),
      type: mysqlConstraintType(first.constraint_type),
      updateAction: toText(rule.update_rule)
    });
  }

  const indexGroups = groupedRows(indexRows, (row) => (
    `${tableKey(row.schema_name, row.table_name)}\u0000${toText(row.index_name)}`
  ));
  for (const records of indexGroups.values()) {
    const first = records[0] || {};
    const table = byKey.get(tableKey(first.schema_name, first.table_name));
    if (!table) {
      continue;
    }
    const sorted = [...records].sort((left, right) => Number(left.sequence_in_index || 0) - Number(right.sequence_in_index || 0));
    // A functional key part (MySQL 8.0.13 and later) names no column.
    const parts = sorted.map((record) => toText(record.column_name));
    table.indexes.push({
      columns: parts.filter(Boolean),
      comment: toText(first.comment),
      definition: "",
      expression: parts.some((part) => !part),
      id: `${table.qualifiedName}:${toText(first.index_name)}`,
      method: toText(first.method),
      name: toText(first.index_name),
      predicate: "",
      primary: toText(first.index_name).toUpperCase() === "PRIMARY",
      ready: true,
      unique: Number(first.non_unique) === 0,
      valid: true
    });
  }

  for (const table of tables) {
    table.keys = editableTableKeys(table);
  }

  return finalSchema(connection, versionRows[0]?.version, tables);
}

// SQLite keeps its own tables under names that begin sqlite_ (in any case), which each query below leaves out by that
// exact prefix: a project's sqlitelog is its own (in LIKE 'sqlite_%' the _ would match any character).
async function inspectSqliteSchema(knex, connection = {}) {
  const rows = async (query) => (await query).rows;
  const version = (await rows(knex.raw("SELECT sqlite_version() AS version")))[0].version;
  const records = await rows(
    knex.raw("SELECT name, type, sql FROM main.sqlite_schema WHERE type IN ('table', 'view') AND lower(substr(name, 1, 7)) <> 'sqlite_' ORDER BY name")
  );
  const tableList = await rows(knex.raw("PRAGMA main.table_list"));
  // Every table's columns, indexes, index columns and foreign keys come in one
  // query each, not a few round trips per table and per index.
  const columnRows = await rows(knex.raw(`SELECT m.name AS table_name, c.* FROM main.sqlite_schema AS m
    JOIN pragma_table_xinfo(m.name) AS c
    WHERE m.type IN ('table', 'view') AND lower(substr(m.name, 1, 7)) <> 'sqlite_' ORDER BY m.name, c.cid`));
  const indexRows = await rows(knex.raw(`SELECT m.name AS table_name, i.* FROM main.sqlite_schema AS m
    JOIN pragma_index_list(m.name) AS i
    WHERE m.type IN ('table', 'view') AND lower(substr(m.name, 1, 7)) <> 'sqlite_' ORDER BY m.name, i.seq`));
  const indexColumnRows = await rows(knex.raw(`SELECT i.name AS index_name, x.* FROM main.sqlite_schema AS m
    JOIN pragma_index_list(m.name) AS i JOIN pragma_index_xinfo(i.name) AS x
    WHERE m.type IN ('table', 'view') AND lower(substr(m.name, 1, 7)) <> 'sqlite_' AND x.key = 1 ORDER BY i.name, x.seqno`));
  const indexDefinitions = await rows(knex.raw("SELECT name, sql FROM main.sqlite_schema WHERE type = 'index'"));
  const foreignKeyRows = await rows(knex.raw(`SELECT m.name AS table_name, f.* FROM main.sqlite_schema AS m
    JOIN pragma_foreign_key_list(m.name) AS f
    WHERE m.type IN ('table', 'view') AND lower(substr(m.name, 1, 7)) <> 'sqlite_' ORDER BY m.name, f.id, f.seq`));
  const columnsOf = groupedRows(columnRows, (row) => row.table_name);
  const indexesOf = groupedRows(indexRows, (row) => row.table_name);
  const indexColumnsOf = groupedRows(indexColumnRows, (row) => row.index_name);
  const indexDefinitionOf = new Map(indexDefinitions.map((row) => [row.name, row.sql || ""]));
  const foreignKeysOf = groupedRows(foreignKeyRows, (row) => row.table_name);
  const tables = [];
  for (const record of records) {
    const properties = tableList.find((entry) => entry.schema === "main" && entry.name === record.name);
    const table = normalizedTable({
      schema_name: "main",
      table_name: record.name,
      table_id: record.name,
      storage_engine: "SQLite",
      is_updatable: record.type === "table"
    }, record.type);
    const columns = columnsOf.get(record.name) || [];
    const indexes = indexesOf.get(record.name) || [];
    const primary = columns.filter((column) => Number(column.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk));
    const rowidAlias = primary.length === 1 && String(primary[0].type).toUpperCase() === "INTEGER" &&
      !Number(properties?.wr) && !indexes.some((index) => index.origin === "pk");
    table.columns = columns.filter((column) => Number(column.hidden) !== 1).map((column) => {
      const identity = rowidAlias && Number(column.pk) === 1;
      return {
        characterSet: "",
        collation: "",
        comment: "",
        dataType: toText(column.type).toLowerCase(),
        nativeType: toText(column.type),
        databaseIdentity: { columnId: Number(column.cid), tableId: record.name },
        default: column.dflt_value == null ? null : String(column.dflt_value),
        generated: Number(column.hidden) > 1,
        generatedExpression: "",
        identity,
        identityKind: identity ? "rowid" : "",
        immutable: identity || Number(column.hidden) > 1,
        name: column.name,
        nullable: !(Number(column.notnull) || identity || (Number(column.pk) && (Number(properties?.wr) || Number(properties?.strict)))),
        ordinal: Number(column.cid) + 1
      };
    });
    if (primary.length) {
      table.constraints.push({
        name: `${record.name}_primary`,
        type: "primary-key",
        columns: primary.map((column) => column.name),
        definition: ""
      });
    }
    for (const index of indexes) {
      const entries = indexColumnsOf.get(index.name) || [];
      const definition = indexDefinitionOf.get(index.name) || "";
      table.indexes.push({
        id: index.name,
        name: index.name,
        columns: entries.map((entry) => entry.name).filter(Boolean),
        unique: Boolean(Number(index.unique)),
        // An expression's place (cid -2) names no column.
        expression: entries.some((entry) => Number(entry.cid) === -2),
        primary: index.origin === "pk",
        ready: true,
        valid: entries.every((entry) => Number(entry.cid) >= 0),
        predicate: Number(index.partial) ? definition : "",
        definition,
        method: "btree",
        comment: ""
      });
    }
    const foreignKeys = foreignKeysOf.get(record.name) || [];
    for (const [id, parts] of groupedRows(foreignKeys, (entry) => String(entry.id))) {
      table.constraints.push({
        name: `${record.name}_foreign_${id}`,
        type: "foreign-key",
        columns: parts.map((entry) => entry.from),
        referencedTable: `main.${parts[0].table}`,
        referencedColumns: parts.map((entry) => entry.to),
        deleteAction: parts[0].on_delete,
        updateAction: parts[0].on_update,
        matchType: parts[0].match,
        definition: ""
      });
    }
    table.keys = editableTableKeys(table);
    tables.push(table);
  }
  for (const table of tables) {
    for (const constraint of table.constraints.filter((entry) => entry.type === "foreign-key")) {
      if (constraint.referencedColumns.some((name) => !name)) {
        const target = tables.find((entry) => entry.qualifiedName === constraint.referencedTable);
        constraint.referencedColumns = target?.constraints.find((key) => key.type === "primary-key")?.columns || [];
      }
    }
  }
  return { ...finalSchema(connection, version, tables), defaultSchema: "main" };
}

export {
  inspectSqliteSchema,
  inspectMysqlSchema,
  inspectPostgresSchema
};
