import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync, constants } from "node:sqlite";
import { closeInheritedDescriptors } from "@local/vibe64-execution/server/inheritedDescriptors";

// Whatever the editor left this worker open across exec, such as an open terminal's pty master, it holds no longer.
closeInheritedDescriptors();

let database;
const forbiddenPragmas = new Set(["temp_store_directory", "data_store_directory", "writable_schema"]);
const readPragmas = new Set([
  "table_info", "table_xinfo", "table_list", "index_list", "index_info", "index_xinfo",
  "foreign_key_list", "foreign_key_check", "integrity_check", "quick_check", "database_list",
  "compile_options", "page_count", "freelist_count", "schema_version", "user_version",
  "journal_mode", "foreign_keys", "query_only"
]);

process.on("disconnect", () => {
  database?.close();
  process.exit(0);
});

// The file a connection opens. It is an existing regular file, never a symbolic link, and when roots are given (a file
// the session chose) both its path and its real path lie inside one of them, so neither "..", an absolute path nor a
// linked folder reaches a file outside them; the real path is what opens.
function within(roots, filename) {
  return roots.some((root) => {
    const relative = path.relative(root, filename);
    return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  });
}

async function databaseFile(filename, roots = []) {
  const outside = () => Object.assign(new Error("SQLite database must be a file inside the session."), { code: "SQLITE_OUTSIDE_ROOTS" });
  if (roots.length && !within(roots.map((root) => path.resolve(root)), path.resolve(filename))) throw outside();
  const entry = await lstat(filename).catch((error) => {
    // The person reads this: the server's path and errno stay out of it.
    if (error?.code === "ENOENT") {
      throw Object.assign(
        new Error("The SQLite database file doesn't exist yet. Create it (for example by running the project's migrations), then refresh."),
        { code: "vibe64_session_database_sqlite_missing" }
      );
    }
    throw error;
  });
  if (!entry.isFile()) throw new Error("SQLite database must be an existing regular file.");
  const real = await realpath(filename);
  if (roots.length && !within(await Promise.all(roots.map((root) => realpath(root))), real)) throw outside();
  return real;
}

process.on("message", async ({ id, operation, filename, readOnly, roots, sql, bindings = [], resultSet = false }) => {
  try {
    let result;
    if (operation === "open") {
      database = new DatabaseSync(await databaseFile(filename, roots), { readOnly, allowExtension: false, timeout: 5_000 });
      database.exec("PRAGMA foreign_keys = ON");
      database.limits.length = 4 * 1024 * 1024;
      database.limits.sqlLength = 512 * 1024;
      database.setAuthorizer((action, first, second) => {
        if ([constants.SQLITE_ATTACH, constants.SQLITE_DETACH].includes(action)) return constants.SQLITE_DENY;
        if (action === constants.SQLITE_PRAGMA) {
          const pragma = String(first || "").toLowerCase();
          if (forbiddenPragmas.has(pragma)) return constants.SQLITE_DENY;
          if (readOnly && (!readPragmas.has(pragma) ||
              (second !== null &&
                !["table_info", "table_xinfo", "index_list", "index_info", "index_xinfo", "foreign_key_list"].includes(pragma)))) {
            return constants.SQLITE_DENY;
          }
        } else if (readOnly && ![
          constants.SQLITE_SELECT, constants.SQLITE_READ, constants.SQLITE_FUNCTION,
          constants.SQLITE_TRANSACTION, constants.SQLITE_SAVEPOINT, constants.SQLITE_RECURSIVE
        ].includes(action)) {
          return constants.SQLITE_DENY;
        }
        return constants.SQLITE_OK;
      });
      result = { ok: true };
    } else if (operation === "close") {
      database.close();
      database = null;
      result = { ok: true };
    } else if (operation === "query") {
      const statement = database.prepare(sql);
      const fields = statement.columns();
      statement.setReadBigInts(true);
      if (fields.length) {
        statement.setReturnArrays(resultSet);
        const rows = [];
        let bytes = 0;
        let limited = false;
        for (const row of statement.iterate(...bindings)) {
          bytes += Buffer.byteLength(JSON.stringify(row, (_key, value) => typeof value === "bigint" ? String(value) : value));
          rows.push(row);
          if (resultSet && (rows.length > 500 || bytes > 2 * 1024 * 1024)) {
            limited = true;
            break;
          }
          if (rows.length > 100_000 || bytes > 16 * 1024 * 1024) throw new Error("SQLite inspection result is too large.");
        }
        result = { fields, rows, changes: 0, limited };
      } else {
        result = { ...statement.run(...bindings), fields: [], rows: [] };
      }
    } else {
      throw new Error("Unknown SQLite connection operation.");
    }
    process.send({ id, result });
  } catch (error) {
    process.send({ id, error: { message: error.message, code: error.code } });
  }
});
