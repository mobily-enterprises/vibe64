import { describe, expect, it } from "vitest";

import { cellMetadata, rowDeleteIdentity } from "../../packages/vibe64-database-tools/src/client/queryResultCells.js";

const READ_ONLY = { editable: false, reason: "This result is read-only." };

describe("cellMetadata", () => {
  const editable = { editable: true, source: { table: "public.users", column: "email" } };
  const result = { cellMeta: [[{ editable: false, reason: "A calculated column." }, editable]] };

  it("gives a cell the metadata its result carries for that row and column", () => {
    expect(cellMetadata(result, 0, 1)).toBe(editable);
    expect(cellMetadata(result, 0, 0)).toEqual({ editable: false, reason: "A calculated column." });
  });

  it("makes a cell read-only, with the reason, when the result carries nothing for it", () => {
    expect(cellMetadata(result, 0, 2)).toEqual(READ_ONLY);
    expect(cellMetadata(result, 1, 0)).toEqual(READ_ONLY);
    expect(cellMetadata({}, 0, 0)).toEqual(READ_ONLY);
    expect(cellMetadata({ cellMeta: [] }, 0, 0)).toEqual(READ_ONLY);
    expect(cellMetadata(null, 0, 0)).toEqual(READ_ONLY);
    expect(cellMetadata(undefined, 0, 0)).toEqual(READ_ONLY);
  });
});

describe("rowDeleteIdentity", () => {
  const source = { table: "public.users", key: { id: 7 } };
  const other = { table: "public.orders", key: { id: 9 } };

  it("names the source row of a result row that came from exactly one", () => {
    expect(rowDeleteIdentity({ rowMeta: [[source]] }, 0)).toBe(source);
    expect(rowDeleteIdentity({ rowMeta: [[other], [source]] }, 1)).toBe(source);
  });

  it("names none for a result row that came from several source rows, from none, or that has no metadata", () => {
    expect(rowDeleteIdentity({ rowMeta: [[source, other]] }, 0)).toBeNull();
    expect(rowDeleteIdentity({ rowMeta: [[source, source]] }, 0)).toBeNull();
    expect(rowDeleteIdentity({ rowMeta: [[]] }, 0)).toBeNull();
    expect(rowDeleteIdentity({ rowMeta: [[source]] }, 1)).toBeNull();
    expect(rowDeleteIdentity({}, 0)).toBeNull();
    expect(rowDeleteIdentity(null, 0)).toBeNull();
  });
});
