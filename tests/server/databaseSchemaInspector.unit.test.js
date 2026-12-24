import assert from "node:assert/strict";
import test from "node:test";

import {
  inspectMysqlSchema,
  inspectPostgresSchema
} from "../../packages/vibe64-database-tools/src/server/schemaInspector.js";

// The inspectors read the engine's catalog through knex.raw(); a stand-in answers each catalog query with recorded
// rows, in the shape its driver returns them (pg: { rows }, mysql2: [rows, fields]).
function standIn(answers, shape) {
  const asked = [];
  return {
    asked,
    raw(sql) {
      const text = String(sql);
      const answer = answers.find(([pattern]) => pattern.test(text));
      assert.ok(answer, `an unexpected catalog query: ${text.slice(0, 80)}`);
      asked.push(answer[0]);
      const rows = answer[1];
      if (rows instanceof Error) return Promise.reject(rows);
      return Promise.resolve(shape === "pg" ? { rows } : [rows, []]);
    }
  };
}

const connection = { database: "shop", engine: "postgres", label: "PostgreSQL" };

function postgresCatalog({ constraints, indexes }) {
  const table = (tableId, name, extra = {}) => ({
    schema_name: "public", table_name: name, table_id: tableId, relkind: "r", comment: null, is_updatable: true, ...extra
  });
  const column = (tableId, tableName, id, name, extra = {}) => ({
    table_id: tableId,
    schema_name: "public",
    table_name: tableName,
    column_id: id,
    column_name: name,
    ordinal_position: id,
    native_type: "integer",
    data_type: "int4",
    is_nullable: false,
    column_default: null,
    identity_kind: "",
    generated_kind: "",
    comment: null,
    ...extra
  });
  return [
    [/current_database\(\)/u, [{ database_name: "shop", default_schema: "public", version: "PostgreSQL 16.2" }]],
    [/AS partition_parent_id/u, [
      table("100", "orders", { relkind: "p" }),
      table("101", "orders_y2024", { relispartition: true, partition_parent_id: "100" }),
      table("102", "orders_y2024_q1", { partition_parent_id: "101" }),
      table("200", "items"),
      table("300", "order_totals", { relkind: "v", is_updatable: false }),
      table("400", "loop_a", { partition_parent_id: "401" }),
      table("401", "loop_b", { partition_parent_id: "400" })
    ]],
    [/AS identity_kind/u, [
      column("100", "orders", 1, "id", { identity_kind: "a" }),
      column("100", "orders", 2, "price"),
      column("100", "orders", 3, "double_price", { generated_kind: "s", column_default: "(price * 2)" }),
      column("100", "orders", 4, "note", { is_nullable: true, native_type: "text", data_type: "text", column_default: "'none'::text", comment: "Free text" }),
      column("200", "items", 1, "id"),
      column("200", "items", 2, "order_id"),
      column("200", "items", 3, "sku", { native_type: "text", data_type: "text" }),
      column("999", "dropped_table", 1, "id")
    ]],
    [/FROM pg_catalog\.pg_constraint/u, constraints],
    [/FROM pg_catalog\.pg_index/u, indexes]
  ];
}

const index = (name, tableName, tableId, columns, extra = {}) => ({
  index_id: `i-${name}`,
  schema_name: "public",
  table_name: tableName,
  table_id: tableId,
  index_name: name,
  is_primary: false,
  is_unique: true,
  is_valid: true,
  is_ready: true,
  method: "btree",
  columns,
  predicate: null,
  definition: `CREATE INDEX ${name}`,
  ...extra
});

test("the PostgreSQL inspector maps columns, identity and generated columns as immutable, and a partition to its root table", async () => {
  const knex = standIn(postgresCatalog({ constraints: [], indexes: [] }), "pg");
  const schema = await inspectPostgresSchema(knex, connection);
  const byName = new Map(schema.tables.map((table) => [table.name, table]));

  assert.deepEqual([schema.version, schema.defaultSchema, schema.engine, schema.database], ["PostgreSQL 16.2", "public", "postgres", "shop"]);
  assert.deepEqual(byName.get("orders").kind, "partitioned-table");
  assert.deepEqual(byName.get("order_totals").kind, "view");
  assert.equal(byName.get("order_totals").updatable, false);
  assert.equal(byName.get("orders").updatable, true);
  assert.equal(byName.get("orders").partitionOf, undefined);
  assert.equal(byName.get("orders_y2024").partitionOf, "public.orders");
  assert.equal(byName.get("orders_y2024_q1").partitionOf, "public.orders", "a nested partition names the root, not its parent");
  assert.equal(byName.get("items").partitionOf, undefined);
  assert.equal(byName.get("loop_a").partitionOf, "public.loop_b", "a parent chain that loops stops, and names the last table it reached once");
  assert.equal(byName.get("loop_b").partitionOf, "public.loop_a");

  const [id, price, doublePrice, note] = byName.get("orders").columns;
  assert.deepEqual([id.name, id.identity, id.identityKind, id.immutable, id.generated], ["id", true, "a", true, false]);
  assert.deepEqual([price.immutable, price.identity, price.generated, price.nullable], [false, false, false, false]);
  assert.deepEqual(
    [doublePrice.generated, doublePrice.generatedExpression, doublePrice.immutable, doublePrice.identity],
    [true, "(price * 2)", true, false]
  );
  assert.deepEqual(
    [note.nullable, note.default, note.comment, note.nativeType, note.immutable, note.generatedExpression],
    [true, "'none'::text", "Free text", "text", false, ""]
  );
  assert.deepEqual(id.databaseIdentity, { columnId: 1, tableId: "100" });
  assert.equal(byName.has("dropped_table"), false);
  assert.deepEqual(schema.schemas, [{ name: "public", tables: schema.tables.map((table) => table.qualifiedName) }]);
});

test("the PostgreSQL inspector offers as keys only the constraints and indexes a row can be named by", async () => {
  const constraints = [
    { constraint_id: "1", constraint_name: "orders_pkey", constraint_type: "p", schema_name: "public", table_name: "orders", table_id: "100", source_column_ids: [1] },
    { constraint_id: "2", constraint_name: "items_pkey", constraint_type: "p", schema_name: "public", table_name: "items", table_id: "200", source_column_ids: [1] },
    { constraint_id: "3", constraint_name: "items_sku_key", constraint_type: "u", schema_name: "public", table_name: "items", table_id: "200", source_column_ids: [3] },
    {
      constraint_id: "4",
      constraint_name: "items_order_fk",
      constraint_type: "f",
      schema_name: "public",
      table_name: "items",
      table_id: "200",
      source_column_ids: [2],
      referenced_schema_name: "public",
      referenced_table_name: "orders",
      referenced_table_id: "100",
      referenced_column_ids: [1],
      update_action: "a",
      delete_action: "c",
      match_type: "s",
      is_deferrable: true,
      initially_deferred: false,
      definition: "FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE"
    },
    { constraint_id: "5", constraint_name: "items_check", constraint_type: "c", schema_name: "public", table_name: "items", table_id: "200", source_column_ids: [], definition: "CHECK (sku <> '')" },
    { constraint_id: "6", constraint_name: "elsewhere", constraint_type: "p", schema_name: "public", table_name: "not_listed", table_id: "999", source_column_ids: [1] }
  ];
  const indexes = [
    index("orders_pkey", "orders", "100", ["id"], { is_primary: true }),
    // A unique index with an expression part is unique only with that expression, even when a constraint carries its name.
    index("items_sku_key", "items", "200", ["sku", null]),
    index("items_order_id_idx", "items", "200", ["order_id", "id"]),
    index("items_partial", "items", "200", ["sku"], { predicate: "(sku IS NOT NULL)" }),
    index("items_invalid", "items", "200", ["order_id"], { is_valid: false }),
    index("items_building", "items", "200", ["id", "sku"], { is_ready: false }),
    index("items_plain", "items", "200", ["order_id"], { is_unique: false }),
    index("items_other", "not_listed", "999", ["id"])
  ];
  const schema = await inspectPostgresSchema(standIn(postgresCatalog({ constraints, indexes }), "pg"), connection);
  const items = schema.tables.find((table) => table.name === "items");
  const orders = schema.tables.find((table) => table.name === "orders");

  assert.deepEqual(orders.keys, [{ columns: ["id"], name: "orders_pkey", primary: true }]);
  assert.deepEqual(items.keys, [
    { columns: ["id"], name: "items_pkey", primary: true },
    { columns: ["order_id", "id"], name: "items_order_id_idx", primary: false }
  ]);
  // The unique constraint whose index has an expression, the partial, invalid and unready indexes and the non-unique one
  // name no row.
  assert.deepEqual(items.keys.map((key) => key.name).filter((name) => /sku|partial|invalid|building|plain/u.test(name)), []);

  const expression = items.indexes.find((entry) => entry.name === "items_sku_key");
  assert.deepEqual([expression.expression, expression.columns, expression.unique], [true, ["sku"], true]);
  assert.deepEqual(
    items.indexes.find((entry) => entry.name === "items_invalid").valid,
    false
  );

  const foreignKey = items.constraints.find((entry) => entry.name === "items_order_fk");
  assert.deepEqual(foreignKey, {
    columns: ["order_id"],
    definition: "FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE",
    deferrable: true,
    deleteAction: "CASCADE",
    initiallyDeferred: false,
    matchType: "SIMPLE",
    name: "items_order_fk",
    referencedColumns: ["id"],
    referencedTable: "public.orders",
    type: "foreign-key",
    updateAction: "NO ACTION"
  });
  assert.deepEqual(items.constraints.map((entry) => [entry.name, entry.type]), [
    ["items_pkey", "primary-key"],
    ["items_sku_key", "unique"],
    ["items_order_fk", "foreign-key"],
    ["items_check", "check"]
  ]);
  assert.deepEqual(schema.relationships, [{
    columns: ["order_id"],
    constraintName: "items_order_fk",
    deleteAction: "CASCADE",
    id: "public.items:items_order_fk",
    matchType: "SIMPLE",
    referencedColumns: ["id"],
    referencedTable: "public.orders",
    sourceTable: "public.items",
    updateAction: "NO ACTION"
  }]);
});

const mysqlConnection = { database: "shop", engine: "mysql", label: "MySQL" };

function mysqlCatalog({ checks }) {
  const column = (tableName, position, name, extra = {}) => ({
    schema_name: "shop",
    table_name: tableName,
    column_name: name,
    ordinal_position: position,
    data_type: "int",
    native_type: "int",
    is_nullable: "NO",
    column_default: null,
    extra: "",
    generation_expression: "",
    comment: "",
    character_set: null,
    collation_name: null,
    ...extra
  });
  const constraintColumn = (tableName, name, type, columnName, position, extra = {}) => ({
    schema_name: "shop",
    table_name: tableName,
    constraint_name: name,
    constraint_type: type,
    column_name: columnName,
    ordinal_position: position,
    referenced_schema_name: null,
    referenced_table_name: null,
    referenced_column_name: null,
    ...extra
  });
  const statistic = (tableName, name, nonUnique, sequence, columnName) => ({
    schema_name: "shop",
    table_name: tableName,
    index_name: name,
    non_unique: nonUnique,
    sequence_in_index: sequence,
    column_name: columnName,
    method: "BTREE",
    comment: ""
  });
  return [
    [/DATABASE\(\) AS database_name/u, [{ database_name: "shop", version: "8.0.36" }]],
    [/FROM information_schema\.TABLES/u, [
      { schema_name: "shop", table_name: "users", table_type: "BASE TABLE", storage_engine: "InnoDB", comment: "", is_updatable: 1 },
      { schema_name: "shop", table_name: "posts", table_type: "BASE TABLE", storage_engine: "InnoDB", comment: "", is_updatable: 1 },
      { schema_name: "shop", table_name: "user_names", table_type: "VIEW", storage_engine: null, comment: "VIEW", is_updatable: 0 }
    ]],
    [/FROM information_schema\.COLUMNS/u, [
      column("users", 1, "id", { extra: "auto_increment" }),
      column("users", 2, "email", { data_type: "varchar", native_type: "varchar(255)", character_set: "utf8mb4", collation_name: "utf8mb4_0900_ai_ci" }),
      column("users", 3, "email_domain", { data_type: "varchar", native_type: "varchar(255)", extra: "VIRTUAL GENERATED", generation_expression: "substring_index(`email`,'@',-1)" }),
      column("users", 4, "created_at", { data_type: "timestamp", native_type: "timestamp", is_nullable: "YES", column_default: "CURRENT_TIMESTAMP", extra: "DEFAULT_GENERATED" }),
      // Some servers list a stored column's expression nowhere but in its definition, which EXTRA gives away.
      column("users", 5, "email_length", { extra: "STORED GENERATED" }),
      column("posts", 1, "id", { extra: "auto_increment" }),
      column("posts", 2, "user_id")
    ]],
    [/FROM information_schema\.TABLE_CONSTRAINTS/u, [
      constraintColumn("users", "PRIMARY", "PRIMARY KEY", "id", 1),
      constraintColumn("users", "uq_email", "UNIQUE", "email", 1),
      constraintColumn("users", "uq_lower", "UNIQUE", "email", 1),
      constraintColumn("users", "chk_email", "CHECK", null, null),
      constraintColumn("posts", "PRIMARY", "PRIMARY KEY", "id", 1),
      constraintColumn("posts", "fk_user", "FOREIGN KEY", "user_id", 1, {
        referenced_schema_name: "shop", referenced_table_name: "users", referenced_column_name: "id"
      }),
      constraintColumn("elsewhere", "PRIMARY", "PRIMARY KEY", "id", 1)
    ]],
    [/FROM information_schema\.REFERENTIAL_CONSTRAINTS/u, [{
      schema_name: "shop",
      table_name: "posts",
      constraint_name: "fk_user",
      update_rule: "RESTRICT",
      delete_rule: "CASCADE",
      match_option: "NONE",
      referenced_schema_name: "shop",
      referenced_table_name: "users"
    }]],
    [/FROM information_schema\.CHECK_CONSTRAINTS/u, checks],
    [/FROM information_schema\.STATISTICS/u, [
      statistic("users", "PRIMARY", 0, 1, "id"),
      statistic("users", "uq_email", 0, 1, "email"),
      // A functional key part (MySQL 8.0.13 and later) names no column.
      statistic("users", "uq_lower", 0, 1, "email"),
      statistic("users", "uq_lower", 0, 2, null),
      statistic("users", "idx_created", 1, 1, "created_at"),
      statistic("posts", "PRIMARY", 0, 1, "id"),
      statistic("posts", "fk_user", 1, 1, "user_id")
    ]]
  ];
}

test("the MySQL inspector marks auto-increment and generated columns immutable, and a default expression is not generated", async () => {
  const schema = await inspectMysqlSchema(standIn(mysqlCatalog({ checks: [] }), "mysql"), mysqlConnection);
  const users = schema.tables.find((table) => table.name === "users");
  const [id, email, domain, createdAt, emailLength] = users.columns;

  assert.deepEqual([schema.version, schema.defaultSchema], ["8.0.36", undefined]);
  assert.deepEqual([id.identity, id.identityKind, id.immutable, id.generated], [true, "auto_increment", true, false]);
  assert.deepEqual([email.immutable, email.characterSet, email.collation, email.nullable], [false, "utf8mb4", "utf8mb4_0900_ai_ci", false]);
  assert.deepEqual([domain.generated, domain.generatedExpression, domain.immutable, domain.identity], [true, "substring_index(`email`,'@',-1)", true, false]);
  assert.deepEqual([createdAt.generated, createdAt.immutable, createdAt.nullable, createdAt.default], [false, false, true, "CURRENT_TIMESTAMP"]);
  assert.deepEqual([emailLength.generated, emailLength.immutable, emailLength.generatedExpression], [true, true, ""], "a stored column is computed even where no expression is listed");
  assert.equal(schema.tables.find((table) => table.name === "user_names").kind, "view");
  assert.equal(schema.tables.find((table) => table.name === "user_names").updatable, false);
  assert.equal(users.updatable, true);
  assert.equal(schema.tables.some((table) => table.name === "elsewhere"), false);
});

test("the MySQL inspector keys a row by its primary key and plain unique keys, never by a functional unique key", async () => {
  const schema = await inspectMysqlSchema(standIn(mysqlCatalog({ checks: [] }), "mysql"), mysqlConnection);
  const users = schema.tables.find((table) => table.name === "users");
  const posts = schema.tables.find((table) => table.name === "posts");

  // uq_lower's constraint lists only its plain column, but its index has an expression part, so it names no row.
  assert.deepEqual(users.keys, [
    { columns: ["id"], name: "PRIMARY", primary: true },
    { columns: ["email"], name: "uq_email", primary: false }
  ]);
  assert.deepEqual(posts.keys, [{ columns: ["id"], name: "PRIMARY", primary: true }]);
  const functional = users.indexes.find((entry) => entry.name === "uq_lower");
  assert.deepEqual([functional.expression, functional.columns, functional.unique, functional.primary], [true, ["email"], true, false]);
  assert.deepEqual(users.indexes.find((entry) => entry.name === "PRIMARY").primary, true);
  assert.equal(users.indexes.find((entry) => entry.name === "idx_created").unique, false);

  assert.deepEqual(posts.constraints.find((entry) => entry.name === "fk_user"), {
    columns: ["user_id"],
    definition: "",
    deferrable: false,
    deleteAction: "CASCADE",
    initiallyDeferred: false,
    matchType: "NONE",
    name: "fk_user",
    referencedColumns: ["id"],
    referencedTable: "shop.users",
    type: "foreign-key",
    updateAction: "RESTRICT"
  });
  assert.equal(schema.relationships.length, 1);
  assert.equal(schema.relationships[0].id, "shop.posts:fk_user");
});

test("the MySQL inspector reads a CHECK's clause by table on MariaDB, and by name on MySQL", async () => {
  const mariaDb = await inspectMysqlSchema(standIn(mysqlCatalog({
    checks: [
      { CONSTRAINT_SCHEMA: "shop", TABLE_NAME: "users", CONSTRAINT_NAME: "chk_email", CHECK_CLAUSE: "`email` <> ''" },
      { CONSTRAINT_SCHEMA: "shop", TABLE_NAME: "posts", CONSTRAINT_NAME: "chk_email", CHECK_CLAUSE: "other table's clause" }
    ]
  }), "mysql"), mysqlConnection);
  const check = (schema) => schema.tables.find((table) => table.name === "users").constraints.find((entry) => entry.name === "chk_email");
  assert.deepEqual([check(mariaDb).type, check(mariaDb).definition, check(mariaDb).columns], ["check", "`email` <> ''", []]);

  const mySql = await inspectMysqlSchema(standIn(mysqlCatalog({
    checks: [{ constraint_schema: "shop", constraint_name: "chk_email", check_clause: "(`email` <> _utf8mb4'')" }]
  }), "mysql"), mysqlConnection);
  assert.equal(check(mySql).definition, "(`email` <> _utf8mb4'')");

  const none = await inspectMysqlSchema(standIn(mysqlCatalog({
    checks: [{ CONSTRAINT_SCHEMA: "shop", TABLE_NAME: "users", CONSTRAINT_NAME: "another", CHECK_CLAUSE: "x" }]
  }), "mysql"), mysqlConnection);
  assert.equal(check(none).definition, "", "a CHECK nobody listed has no clause");
});

test("the MySQL inspector goes on without CHECK clauses on a server that lacks the table, and refuses any other failure", async () => {
  const lacking = await inspectMysqlSchema(
    standIn(mysqlCatalog({ checks: Object.assign(new Error("no such table"), { code: "ER_NO_SUCH_TABLE" }) }), "mysql"),
    mysqlConnection
  );
  assert.equal(lacking.tables.find((table) => table.name === "users").constraints.find((entry) => entry.name === "chk_email").definition, "");
  await assert.rejects(
    () => inspectMysqlSchema(
      standIn(mysqlCatalog({ checks: Object.assign(new Error("access denied"), { code: "ER_ACCESS_DENIED_ERROR" }) }), "mysql"),
      mysqlConnection
    ),
    { code: "ER_ACCESS_DENIED_ERROR" }
  );
});
