// readable-check: allow no-direct-knex - infrastructure: the database tool's row lookups in a project's own database
import { vibe64Error } from "@local/vibe64-core/server/core";

import {
  databaseDialect
} from "./databaseDialect.js";
import {
  jsonSafeValue
} from "./queryExecutor.js";
import { tableQuery } from "./tableQuery.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

const LOOKUP_LIMIT = 25;
const DISPLAY_COLUMN_NAMES = Object.freeze(["name", "title", "label", "code"]);

function relationship(schema, relationshipId = "") {
  const found = (Array.isArray(schema?.relationships) ? schema.relationships : []).find((candidate) => (
    candidate.id === toText(relationshipId)
  ));
  if (!found) {
    throw vibe64Error(
      "The foreign-key relationship is not present in the refreshed schema.",
      "vibe64_database_lookup_relationship_missing"
    );
  }
  return found;
}

function schemaTable(schema, qualifiedName = "") {
  const found = (Array.isArray(schema?.tables) ? schema.tables : []).find((candidate) => (
    candidate.qualifiedName === toText(qualifiedName)
  ));
  if (!found) {
    throw vibe64Error(
      "The lookup table is not present in the refreshed schema.",
      "vibe64_database_lookup_table_missing"
    );
  }
  return found;
}

function displayColumn(table = {}) {
  const columns = Array.isArray(table.columns) ? table.columns : [];
  const byLowerName = new Map(columns.map((column) => [column.name.toLowerCase(), column.name]));
  for (const name of DISPLAY_COLUMN_NAMES) {
    if (byLowerName.has(name)) {
      return byLowerName.get(name);
    }
  }
  return columns[0]?.name || "";
}

function searchableColumns(table = {}, keyColumns = [], selectedDisplayColumn = "") {
  const names = [selectedDisplayColumn, ...keyColumns].filter(Boolean);
  return [...new Set(names)].filter((name) => table.columns.some((column) => column.name === name));
}

// A person's text is matched as typed: `\`, `%` and `_` in it are escaped with a backslash, which PostgreSQL and MySQL
// take as LIKE's escape character already. SQLite has none unless the clause names one, so its search names it here.
function likePattern(term = "") {
  return `%${term.replace(/[\\%_]/gu, "\\$&")}%`;
}

function addSearch(query, columns = [], search = "", engine = "postgresql") {
  const term = toText(search);
  if (!term || columns.length < 1) {
    return query;
  }
  const pattern = likePattern(term);
  const dialect = databaseDialect(engine);
  return query.where(function searchColumns() {
    columns.forEach((column, index) => {
      const method = index === 0 ? "whereRaw" : "orWhereRaw";
      if (dialect.engine === "sqlite") this[method]("CAST(?? AS TEXT) LIKE ? ESCAPE '\\'", [column, pattern]);
      else dialect.lookupSearch(this, method, column, pattern);
    });
  });
}

async function searchDatabaseLookup({
  engine = "postgresql",
  knex,
  relationshipId = "",
  schema = {},
  search = ""
}) {
  const relation = relationship(schema, relationshipId);
  const table = schemaTable(schema, relation.referencedTable);
  const selectedDisplayColumn = displayColumn(table);
  const selectedColumns = [...new Set([
    ...relation.referencedColumns,
    selectedDisplayColumn
  ].filter(Boolean))];
  let query = tableQuery(knex, table).select(selectedColumns).limit(LOOKUP_LIMIT + 1);
  query = addSearch(
    query,
    searchableColumns(table, relation.referencedColumns, selectedDisplayColumn),
    search,
    engine
  );
  // One row more than shown says whether there are more matches.
  const found = await query;
  const rows = found.slice(0, LOOKUP_LIMIT);
  return {
    items: rows.map((row) => {
      const keys = Object.fromEntries(relation.referencedColumns.map((column) => [column, jsonSafeValue(row[column])]));
      const keyLabel = relation.referencedColumns.map((column) => String(row[column] ?? "NULL")).join(" / ");
      const display = selectedDisplayColumn ? String(row[selectedDisplayColumn] ?? "") : "";
      return {
        display: display && display !== keyLabel ? `${display} — ${keyLabel}` : keyLabel,
        keys
      };
    }),
    ok: true,
    relationshipId: relation.id,
    truncated: found.length > LOOKUP_LIMIT
  };
}

export {
  searchDatabaseLookup
};
