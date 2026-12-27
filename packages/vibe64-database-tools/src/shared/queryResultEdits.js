// What a query result lets a person change. The server sends each fact once per result (queryExecutor.js): `edits.columns`
// says for each result column the source table and column it writes, or why it is read-only; `edits.sources` says for
// each source table the keys the result holds whole (each key column by the result column holding it), why a row
// without one cannot be edited, and whether its rows can be deleted; `edits.rows` names, for each row and source table,
// the key that row is identified by (-1 for none). A cell's or a row's edit is read from them here, with the row's own
// values, so a result of 500 rows does not carry its key, table and values again in every cell.

const READ_ONLY = Object.freeze({ editable: false, reason: "This result is read-only." });

/**
 * The key a result row identifies one of its source tables' rows by, with the row's values, or null when it has none.
 * @param {Record<string, any>} edits
 * @param {Array<unknown>} row
 * @param {number} rowIndex
 * @param {number} sourceIndex
 */
function rowKey(edits, row, rowIndex, sourceIndex) {
  const key = edits.sources?.[sourceIndex]?.keys?.[edits.rows?.[rowIndex]?.[sourceIndex]];
  return key ? {
    columns: key.columns.map(({ column, index }) => ({ column, value: row[index] })),
    name: key.name,
    primary: key.primary === true
  } : null;
}

/**
 * A result cell's edit: the source table, column and row key it writes, with the value it was read with, or read-only
 * with the reason.
 * @param {Record<string, any> | null | undefined} result
 * @param {number} rowIndex
 * @param {number} columnIndex
 * @returns {Record<string, any>}
 */
function cellEdit(result, rowIndex, columnIndex) {
  const edits = result?.edits;
  const row = result?.rows?.[rowIndex];
  const column = edits?.columns?.[columnIndex];
  if (!Array.isArray(row) || !column) return READ_ONLY;
  if (!Number.isInteger(column.source)) return { editable: false, reason: column.reason || READ_ONLY.reason };
  const source = edits.sources?.[column.source];
  if (!source) return READ_ONLY;
  const key = rowKey(edits, row, rowIndex, column.source);
  if (!key) return { editable: false, reason: source.noKeyReason };
  return {
    column: column.column,
    editable: true,
    key,
    originalValue: row[columnIndex],
    table: { ...source.table }
  };
}

/**
 * The source rows a result row can delete: one entry, its table and key, for each physical source table the row
 * identifies a row of.
 * @param {Record<string, any> | null | undefined} result
 * @param {number} rowIndex
 * @returns {Array<Record<string, any>>}
 */
function rowSources(result, rowIndex) {
  const edits = result?.edits;
  const row = result?.rows?.[rowIndex];
  if (!Array.isArray(row) || !Array.isArray(edits?.sources)) return [];
  return edits.sources.flatMap((source, index) => {
    if (!source.deletable) return [];
    const key = rowKey(edits, row, rowIndex, index);
    return key ? [{ key, table: { ...source.table } }] : [];
  });
}

export {
  cellEdit,
  rowSources
};
