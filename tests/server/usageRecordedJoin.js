import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { buildCallIndex, buildSnapshotIndex } from "../../packages/vibe64-system-graph/src/server/usageIndex.js";
import { joinFunctions } from "../../packages/vibe64-system-graph/src/server/usageWeb.js";

// Any valid scan serves: the files joined here are all in the call web, so the
// scan adds only its groups and subsystems.
const machine = JSON.parse(readFileSync(new URL("../fixtures/usage-map/machine-city.json", import.meta.url), "utf8"));
const index = buildSnapshotIndex({ city: machine, exists: true, builtAt: "2026-10-30T10:00:00.000Z" }, { groups: [] });

const sha = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/**
 * How Architecture's Usage view joins a tracer's recorded functions ({ path,
 * hash, name, start }) to a scan whose call web holds `records` ({ path, name,
 * kind, line, column }), through the view's own rule (usageWeb.js's
 * joinFunctions). Each file of `root` is hashed as Genesis hashes it, so a
 * recorded fingerprint that is not the file's own joins as stale; a path in
 * `changed` stands for a file changed since the scan.
 * @returns {{ join: string, record: object | null }[]} in the order recorded,
 *   each with the record it joined, or null
 */
function joinRecorded(root, records, recorded, { changed = [] } = {}) {
  const paths = [...new Set(records.map((record) => record.path))].sort();
  const files = paths.map((filePath) => ({
    path: filePath,
    hash: changed.includes(filePath) ? `sha256:${"0".repeat(64)}` : sha(readFileSync(path.join(root, filePath))),
    subsystemId: null,
    coverage: "generic"
  }));
  const functions = records.map((record) => ({
    id: record.kind === "module" ? `fn:${record.path}#module` : `fn:${record.path}#${record.line}:${record.column}`,
    file: paths.indexOf(record.path),
    name: record.name,
    kind: record.kind,
    start: { line: record.line, column: record.column },
    end: { line: record.line, column: record.column + 1 }
  }));
  const callIndex = buildCallIndex({ files, functions, calls: [], bridges: [] });
  const candidates = recorded.map(({ path: filePath, hash, name, start }) => ({ path: filePath, hash, name, start }));
  const recordById = new Map(functions.map((fn, position) => [fn.id, records[position]]));
  return joinFunctions(index, callIndex, { functions: candidates }).joined
    .map(({ join, functionId }) => ({ join, record: functionId === null ? null : recordById.get(functionId) }));
}

export { joinRecorded };
