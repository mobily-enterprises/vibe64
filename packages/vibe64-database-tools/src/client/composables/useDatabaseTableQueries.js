import { computed, ref } from "vue";

import { databaseClientDialect } from "../databaseDialect.js";
import { defaultTableQuery } from "../../shared/sqlQuoting.js";
import { statementWrites } from "../../shared/sqlStatement.js";
import { pageRandomUUID } from "@local/vibe64-core/shared/pageRandomUUID";

const REPLAY_SAFE_COMMANDS = new Set(["DESC", "DESCRIBE", "EXPLAIN", "SELECT", "SHOW"]);
const NUMERIC_TYPE = /^(?:smallint|integer|bigint|decimal|numeric|real|double|float|int|tinyint|mediumint)/iu;

/**
 * A column name quoted as an identifier for the engine.
 * @param {string} name
 * @param {string} engine
 */
function quoteIdentifier(name, engine) {
  return databaseClientDialect(engine).quoteIdentifier(name);
}

/**
 * A filter value as a SQL literal: a number for a numeric column, TRUE or FALSE for a boolean one, otherwise a
 * string literal quoted for the engine.
 * @param {unknown} value
 * @param {{ dataType?: string, nativeType?: string }} column
 * @param {string} engine
 */
function sqlLiteral(value, column, engine) {
  const raw = String(value ?? "");
  const type = column.dataType || column.nativeType;
  if (NUMERIC_TYPE.test(type) && /^-?(?:\d+\.?\d*|\.\d+)$/u.test(raw.trim())) return raw.trim();
  if (/^(?:boolean|bool)/iu.test(type) && /^(?:true|false)$/iu.test(raw.trim())) return raw.trim().toUpperCase();
  return databaseClientDialect(engine).stringLiteral(raw);
}

/**
 * A table's default query with one WHERE predicate per filter, joined by AND.
 * @param {Record<string, any>} table
 * @param {Array<{ column: string, operator: string, value: string }>} filters
 * @param {string} engine
 */
function filteredTableSql(table, filters, engine) {
  const predicates = filters.map((filter) => {
    const column = table.columns.find((candidate) => candidate.name === filter.column) || {};
    return filter.operator.startsWith("IS ")
      ? `${quoteIdentifier(filter.column, engine)} ${filter.operator}`
      : `${quoteIdentifier(filter.column, engine)} ${filter.operator} ${sqlLiteral(filter.value, column, engine)}`;
  });
  const where = predicates.length ? `\nWHERE ${predicates.join("\n  AND ")}` : "";
  return `${defaultTableQuery(table, engine).replace(/;$/u, "")}${where};`;
}

/**
 * The Data view's table queries. Opening a table the first time runs its default read-only SELECT; each table keeps
 * its SQL draft, filters and last result while the workspace stays mounted, so returning to it runs nothing.
 * Copilot SQL, a snippet or a history entry put into the editor waits for Run. Run runs a reading statement read-only;
 * a statement that may write, or any statement sent with Run as write, waits in `pendingWrite` until the person
 * confirms it, which unlocks writes for that one run.
 * @param {{
 *   activeView: import("vue").Ref<string>,
 *   cancelQuery: (queryId: string) => Promise<unknown>,
 *   connection: import("vue").ComputedRef<Record<string, any>>,
 *   reload: () => Promise<unknown>,
 *   runQuery: (request: Record<string, unknown>) => Promise<Record<string, any> | null>,
 *   running: import("vue").Ref<boolean>,
 *   schema: import("vue").ComputedRef<Record<string, any>>
 * }} options
 */
function useDatabaseTableQueries({ activeView, cancelQuery, connection, reload, runQuery, running, schema }) {
  const selectedTableName = ref("");
  const sqlText = ref("");
  const queryResult = ref(null);
  // Why the last run gave no result, kept until the next run: the failure toast goes, the person still needs to see it.
  const queryError = ref("");
  const activeQueryId = ref("");
  const resultSearch = ref("");
  const filters = ref([]);
  const pendingWrite = ref(null);
  // Whether the run that failed last was a confirmed write: its retry asks again, as the server needs each write confirmed.
  let failedRunWrote = false;
  const tableQueryStates = new Map();

  const selectedTable = computed(() => schema.value.tables.find((table) => table.qualifiedName === selectedTableName.value) || null);
  const currentQueryIsDefault = computed(() => Boolean(
    selectedTable.value && sqlText.value.trim() === defaultTableSql(selectedTable.value)
  ));

  /**
   * @param {Record<string, any>} table
   */
  function defaultTableSql(table) {
    return defaultTableQuery(table, schema.value.engine);
  }

  /**
   * Keeps the selected table's draft, filters and result for when it is opened again.
   */
  function rememberSelectedTableState() {
    if (!selectedTableName.value) return;
    tableQueryStates.set(selectedTableName.value, {
      filters: filters.value.map((filter) => ({ ...filter })),
      queryError: queryError.value,
      queryResult: queryResult.value,
      sqlText: sqlText.value
    });
  }

  /**
   * Shows a table in Data: its remembered draft and result, or, the first time, its default query's result.
   * @param {Record<string, any>} table
   * @param {{ rememberCurrent?: boolean }} [options]
   */
  async function openTable(table, { rememberCurrent = true } = {}) {
    if (!table.qualifiedName || running.value) return;
    if (rememberCurrent) rememberSelectedTableState();
    selectedTableName.value = table.qualifiedName;
    resultSearch.value = "";
    activeView.value = "data";
    const saved = tableQueryStates.get(table.qualifiedName);
    if (saved) {
      filters.value = saved.filters.map((filter) => ({ ...filter }));
      sqlText.value = saved.sqlText;
      queryResult.value = saved.queryResult;
      queryError.value = saved.queryError || "";
      return;
    }
    filters.value = [];
    sqlText.value = defaultTableSql(table);
    queryResult.value = null;
    queryError.value = "";
    await executeQuery({ automatic: true });
  }

  /**
   * @param {Record<string, any>} table
   */
  function selectTable(table) {
    return openTable(table);
  }

  /**
   * Leaves Data with no selected table, draft, result or filters.
   */
  function clearSelectedTable() {
    pendingWrite.value = null;
    selectedTableName.value = "";
    sqlText.value = "";
    queryResult.value = null;
    queryError.value = "";
    filters.value = [];
  }

  /**
   * Keeps Data on a table of the schema as it now is: with no table selected and an empty editor it opens the first
   * table; when the selected table is gone it opens the first table, or clears Data when the schema has none.
   * @param {Array<Record<string, any>> | undefined} tables
   */
  function admitSchemaTable(tables) {
    if (!selectedTableName.value) {
      if (sqlText.value.trim()) return;
      const firstTable = tables?.[0];
      if (firstTable) void openTable(firstTable, { rememberCurrent: false });
    } else {
      const stillPresent = tables?.some((table) => table.qualifiedName === selectedTableName.value);
      if (!stillPresent) {
        const firstTable = tables?.[0];
        if (firstTable) {
          void openTable(firstTable, { rememberCurrent: false });
        } else {
          clearSelectedTable();
        }
      }
    }
  }

  /**
   * Forgets every table's remembered query, for another session.
   */
  function forgetTableQueries() {
    tableQueryStates.clear();
    clearSelectedTable();
  }

  /**
   * Puts saved or historical SQL into the editor and shows Data, without running it.
   * @param {string} value
   */
  function loadSql(value) {
    filters.value = [];
    sqlText.value = String(value || "");
    activeView.value = "data";
    rememberSelectedTableState();
  }

  /**
   * @param {string} value
   */
  function updateSqlText(value) {
    sqlText.value = String(value || "");
    rememberSelectedTableState();
  }

  /**
   * Puts the copilot's SQL into the editor and shows Data, without running it.
   * @param {string} sql
   */
  function useAssistantSql(sql) {
    filters.value = [];
    updateSqlText(sql);
    activeView.value = "data";
  }

  /**
   * Drops the selected table's filters and draft and runs its default query again.
   */
  async function resetTableQuery() {
    if (!selectedTable.value || running.value) return;
    filters.value = [];
    resultSearch.value = "";
    sqlText.value = defaultTableSql(selectedTable.value);
    queryResult.value = null;
    tableQueryStates.delete(selectedTable.value.qualifiedName);
    await executeQuery({ automatic: true });
  }

  /**
   * Writes the selected table's default query with the current filters into the editor.
   */
  function regenerateFilteredSql() {
    if (!selectedTable.value) return;
    sqlText.value = filteredTableSql(selectedTable.value, filters.value, schema.value.engine);
    rememberSelectedTableState();
  }

  /**
   * @param {{ column: string, operator: string, value: string }} filter
   */
  function addFilter(filter) {
    filters.value.push({ id: pageRandomUUID(), ...filter });
    regenerateFilteredSql();
  }

  /**
   * @param {string} id
   */
  function removeFilter(id) {
    filters.value = filters.value.filter((filter) => filter.id !== id);
    regenerateFilteredSql();
  }

  /**
   * Runs the editor's SQL: a reading statement at once and read-only, and one that may write only after the person
   * confirms it (`pendingWrite`, which names the statement and the database).
   */
  async function requestRun() {
    if (!sqlText.value.trim() || running.value) return;
    if (statementWrites(sqlText.value)) {
      pendingWrite.value = { database: connection.value.database, sql: sqlText.value };
      return;
    }
    await executeQuery();
  }

  /**
   * Asks first, then runs the editor's SQL as a confirmed write, whatever its verb: for a statement that reads by its
   * verb but writes (PostgreSQL's `SELECT nextval(...)`, a function that inserts), which Run would send read-only.
   */
  function requestRunAsWrite() {
    if (!sqlText.value.trim() || running.value) return;
    pendingWrite.value = { database: connection.value.database, sql: sqlText.value };
  }

  /**
   * Unlocks writes for the statement the person confirmed and runs it on the session's database.
   */
  async function confirmWrite() {
    const write = pendingWrite.value;
    pendingWrite.value = null;
    if (!write || running.value) return;
    await executeQuery({ write });
  }

  function cancelWrite() {
    pendingWrite.value = null;
  }

  /**
   * Runs the editor's SQL read-only, or the confirmed write. An automatic run (a table's own default query) reloads
   * nothing; any other run reloads the workspace state afterwards.
   * @param {{ automatic?: boolean, write?: { database: string, sql: string } | null }} [options]
   */
  async function executeQuery({ automatic = currentQueryIsDefault.value, write = null } = {}) {
    const queryId = pageRandomUUID();
    const querySql = write ? write.sql : sqlText.value;
    activeQueryId.value = queryId;
    queryError.value = "";
    failedRunWrote = false;
    try {
      const result = await runQuery(write ? {
        automatic: false,
        confirmationDatabase: write.database,
        confirmed: true,
        queryId,
        readOnly: false,
        sql: querySql,
        writeUnlocked: true
      } : { automatic, queryId, readOnly: true, sql: querySql });
      if (result) {
        queryResult.value = result;
      } else {
        failedRunWrote = Boolean(write);
        queryError.value = selectedTable.value && sqlText.value.trim() === defaultTableSql(selectedTable.value)
          ? `The rows of ${selectedTable.value.name} could not be loaded.`
          : "The SQL statement could not be run.";
      }
      rememberSelectedTableState();
      if (write || !automatic) await reload();
    } finally {
      if (activeQueryId.value === queryId) activeQueryId.value = "";
    }
  }

  /**
   * Runs the editor's SQL again after a failed run, as Run does: a write, or a run that failed as a write, is asked for
   * again before it is sent.
   */
  async function retryQuery() {
    if (failedRunWrote) requestRunAsWrite();
    else await requestRun();
  }

  async function cancelActiveQuery() {
    if (activeQueryId.value) await cancelQuery(activeQueryId.value);
  }

  /**
   * Shows the rows again after a row changed: re-runs the editor's SQL only when its result came from a statement
   * that is safe to repeat and the SQL itself only reads, otherwise clears the result and reloads the workspace state.
   */
  async function refreshVisibleRows() {
    if (
      queryResult.value?.kind === "result-set" &&
      REPLAY_SAFE_COMMANDS.has(String(queryResult.value.command || "").toUpperCase()) &&
      sqlText.value.trim() &&
      !statementWrites(sqlText.value)
    ) {
      await executeQuery();
      return;
    }
    queryResult.value = null;
    await reload();
  }

  return {
    activeQueryId,
    addFilter,
    admitSchemaTable,
    cancelActiveQuery,
    cancelWrite,
    clearSelectedTable,
    confirmWrite,
    filters,
    forgetTableQueries,
    loadSql,
    openTable,
    pendingWrite,
    queryError,
    queryResult,
    refreshVisibleRows,
    rememberSelectedTableState,
    removeFilter,
    requestRun,
    requestRunAsWrite,
    resetTableQuery,
    resultSearch,
    retryQuery,
    selectTable,
    selectedTable,
    selectedTableName,
    sqlText,
    updateSqlText,
    useAssistantSql
  };
}

export { useDatabaseTableQueries };
