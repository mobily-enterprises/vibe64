import { describe, expect, it } from "vitest";

import { cellMetadata, resultEditSummary, rowDeleteIdentity } from "../../packages/vibe64-database-tools/src/client/queryResultCells.js";

const READ_ONLY = { editable: false, reason: "This result is read-only." };

// A result of users (id, email) and a calculated column, as the server sends its edit metadata: once per column and
// source table, and for each row the key it is identified by.
const users = {
  deletable: true,
  keys: [{ columns: [{ column: "id", index: 0 }], name: "users_pkey", primary: true }],
  noKeyReason: "This joined row has no non-null source identity.",
  table: { name: "users", schema: "public" }
};
const result = {
  edits: {
    columns: [{ column: "id", source: 0 }, { column: "email", source: 0 }, { reason: "A calculated column." }],
    rows: [[0], [-1]],
    sources: [users]
  },
  rows: [[7, "ada@example.com", 3], [null, null, 0]]
};
const usersKey = (id) => ({ columns: [{ column: "id", value: id }], name: "users_pkey", primary: true });

describe("cellMetadata", () => {
  it("gives a cell its column's source, its row's key and the value it was read with", () => {
    expect(cellMetadata(result, 0, 1)).toEqual({
      column: "email", editable: true, key: usersKey(7), originalValue: "ada@example.com", table: { name: "users", schema: "public" }
    });
    expect(cellMetadata(result, 0, 2)).toEqual({ editable: false, reason: "A calculated column." });
  });

  it("makes a cell of a row without its source's key read-only, with the source's reason", () => {
    expect(cellMetadata(result, 1, 1)).toEqual({ editable: false, reason: "This joined row has no non-null source identity." });
  });

  it("makes a cell read-only, with the reason, when the result carries nothing for it", () => {
    expect(cellMetadata(result, 0, 3)).toEqual(READ_ONLY);
    expect(cellMetadata(result, 2, 0)).toEqual(READ_ONLY);
    expect(cellMetadata({}, 0, 0)).toEqual(READ_ONLY);
    expect(cellMetadata({ rows: [[1]] }, 0, 0)).toEqual(READ_ONLY);
    expect(cellMetadata({ edits: { columns: [{ column: "id", source: 4 }], rows: [[0]], sources: [] }, rows: [[1]] }, 0, 0)).toEqual(READ_ONLY);
    expect(cellMetadata(null, 0, 0)).toEqual(READ_ONLY);
    expect(cellMetadata(undefined, 0, 0)).toEqual(READ_ONLY);
  });
});

describe("rowDeleteIdentity", () => {
  const orders = {
    deletable: true,
    keys: [{ columns: [{ column: "id", index: 1 }], name: "orders_pkey", primary: true }],
    noKeyReason: "",
    table: { name: "orders", schema: "public" }
  };
  const joined = (rows, sources = [users, orders]) => ({ edits: { columns: [], rows, sources }, rows: rows.map(() => [7, 9]) });

  it("names the source row of a result row that came from exactly one", () => {
    expect(rowDeleteIdentity(result, 0)).toEqual({ key: usersKey(7), table: { name: "users", schema: "public" } });
    expect(rowDeleteIdentity(joined([[0, 0], [-1, 0]]), 1)).toEqual({
      key: { columns: [{ column: "id", value: 9 }], name: "orders_pkey", primary: true }, table: { name: "orders", schema: "public" }
    });
  });

  it("names none for a result row that came from several source rows, from none, from one it cannot delete, or that has no metadata", () => {
    expect(rowDeleteIdentity(joined([[0, 0]]), 0)).toBeNull();
    expect(rowDeleteIdentity(result, 1)).toBeNull();
    expect(rowDeleteIdentity(joined([[0]], [{ ...users, deletable: false }]), 0)).toBeNull();
    expect(rowDeleteIdentity(result, 2)).toBeNull();
    expect(rowDeleteIdentity({}, 0)).toBeNull();
    expect(rowDeleteIdentity(null, 0)).toBeNull();
  });
});

describe("resultEditSummary", () => {
  it("says a result is editable when any cell is, and otherwise gives the first reason", () => {
    expect(resultEditSummary(result)).toEqual({ editable: true, reason: "" });
    expect(resultEditSummary({ edits: { ...result.edits, rows: [[-1]] }, rows: [[null, null, 0]] })).toEqual({ editable: false, reason: "This joined row has no non-null source identity." });
    expect(resultEditSummary({ rows: [[1]] })).toEqual({ editable: false, reason: "" });
  });
});
