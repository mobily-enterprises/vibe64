import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { DATA_OVERVIEW_MAX_BYTES, DATA_OVERVIEW_PATH, validateDataOverview } from "../shared/dataOverview.js";
import { databaseError } from "./databaseError.js";

/**
 * MySQL's schema qualifier is the selected database, unlike PostgreSQL's
 * application-owned schemas. Only the overview's persisted references omit it.
 */
export function dataOverviewReference(schema, reference) {
  if (schema.engine !== "mysql") return reference;
  const prefix = `${schema.database}.`;
  if (!reference.startsWith(prefix)) {
    throw databaseError(`Data overview: ${reference} is outside the selected database.`, "vibe64_database_overview_reference_outside", {}, {
      params: { reference }
    });
  }
  return reference.slice(prefix.length);
}

/**
 * A persisted reference with MySQL's database qualifier restored.
 */
function qualifiedDataOverviewReference(schema, reference) {
  return schema.engine === "mysql" ? `${schema.database}.${reference}` : reference;
}

/**
 * The definition's references converted one way: to their persisted form, or
 * qualified for the refreshed schema.
 */
function convertedDataOverview(schema, definition, qualified) {
  const reference = (value) => (qualified ? qualifiedDataOverviewReference(schema, value) : dataOverviewReference(schema, value));
  const tableReference = (value) => {
    if (qualified && schema.engine === "mysql" && value.includes(".")) {
      throw databaseError("Data overview: MySQL table references must omit the database name.", "vibe64_database_overview_table_qualified");
    }
    return reference(value);
  };
  return {
    ...definition,
    actors: definition.actors.map((actor) => ({ ...actor, table: tableReference(actor.table), tables: actor.tables.map(tableReference) })),
    ...(definition.reviewedTables && { reviewedTables: definition.reviewedTables.map(tableReference) }),
    ...(definition.rings && { rings: definition.rings.map((ring) => ring.map(tableReference)) }),
    ...(definition.mainRelationships && { mainRelationships: definition.mainRelationships.map(reference) }),
    ...(definition.positions && {
      positions: Object.fromEntries(Object.entries(definition.positions)
        .map(([table, position]) => [table === "other-tables" ? table : tableReference(table), position]))
    })
  };
}

/**
 * The definition with its references in persisted form.
 */
export function dataOverviewDefinition(schema, definition) {
  return convertedDataOverview(schema, definition, false);
}

/**
 * A persisted definition with its references qualified for the refreshed schema.
 */
export function qualifiedDataOverviewDefinition(schema, definition) {
  return convertedDataOverview(schema, definition, true);
}

/**
 * What a person reads when the overview file can't be used: which file, and what is wrong with it. The messages of
 * this module's own refusals already say it; a JSON parser's or the system's do not.
 */
function dataOverviewReadError(error) {
  if (error instanceof SyntaxError) {
    return `${DATA_OVERVIEW_PATH} is not valid JSON, so the overview can't be shown. Ask the assistant to fix it.`;
  }
  if (["ELOOP", "EISDIR", "ENOTDIR"].includes(error.code)) {
    return `${DATA_OVERVIEW_PATH} must be a regular file, not a link or a folder.`;
  }
  if (typeof error.code === "string" && /^E[A-Z0-9]+$/u.test(error.code)) {
    return `${DATA_OVERVIEW_PATH} could not be read. Check that the project can read it.`;
  }
  return error.message || `${DATA_OVERVIEW_PATH} could not be read.`;
}

export async function readDataOverview(session, schema) {
  const result = { path: DATA_OVERVIEW_PATH, present: false, hash: "", error: "", definition: { version: 1, actors: [] } };
  const root = sessionSourcePath(session);
  if (!root) return result;
  let handle;
  try {
    handle = await open(path.join(root, DATA_OVERVIEW_PATH), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    result.present = true;
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > DATA_OVERVIEW_MAX_BYTES) {
      throw new Error("Data overview must be a regular JSON file smaller than 256 KiB.");
    }
    const buffer = Buffer.alloc(DATA_OVERVIEW_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > DATA_OVERVIEW_MAX_BYTES) throw new Error("Data overview is larger than 256 KiB.");
    const content = buffer.subarray(0, length);
    result.hash = createHash("sha256").update(content).digest("hex");
    const definition = validateDataOverview(JSON.parse(content.toString("utf8")));
    result.definition = schema ? qualifiedDataOverviewDefinition(schema, definition) : definition;
  } catch (error) {
    if (error.code !== "ENOENT") {
      result.present = true;
      result.error = dataOverviewReadError(error);
    }
  } finally {
    await handle?.close();
  }
  return result;
}
