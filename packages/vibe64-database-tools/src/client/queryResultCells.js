// What a query result lets a person change: each cell's edit metadata, and the one source row a result row deletes.
import { cellEdit, rowSources } from "../shared/queryResultEdits.js";

/**
 * The source row a result row can delete: its table and key when the row came from exactly one source row, else null.
 * @param {Record<string, any> | null} result
 * @param {number} rowIndex
 * @returns {Record<string, any> | null}
 */
function rowDeleteIdentity(result, rowIndex) {
  const sources = rowSources(result, rowIndex);
  return sources.length === 1 ? sources[0] : null;
}

/**
 * Whether any cell of a result is editable, and otherwise the first read-only reason its cells give.
 * @param {Record<string, any> | null} result
 * @returns {{ editable: boolean, reason: string }}
 */
function resultEditSummary(result) {
  const rows = result?.edits && Array.isArray(result.rows) ? result.rows : [];
  let reason = "";
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    for (let columnIndex = 0; columnIndex < rows[rowIndex].length; columnIndex += 1) {
      const meta = cellEdit(result, rowIndex, columnIndex);
      if (meta.editable) return { editable: true, reason: "" };
      reason ||= meta.reason || "";
    }
  }
  return { editable: false, reason };
}

export {
  cellEdit as cellMetadata,
  resultEditSummary,
  rowDeleteIdentity
};
