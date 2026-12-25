import path from "node:path";

import { vibe64Error } from "@local/vibe64-core/server/core";

import {
  databaseDialect
} from "./databaseDialect.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

const DATABASE_POOL_MAX = 3;
const DATABASE_POOL_ACQUIRE_TIMEOUT_MS = 8_000;

function urlProtocol(value = "") {
  if (!value) {
    return "";
  }
  try {
    return new URL(value).protocol.replace(/:$/u, "").toLowerCase();
  } catch {
    throw vibe64Error(
      "The session database URL is invalid.",
      "vibe64_session_database_url_invalid"
    );
  }
}

function databaseNameFromUrl(connectionUrl = "") {
  if (!connectionUrl) {
    return "";
  }
  try {
    return decodeURIComponent(new URL(connectionUrl).pathname.replace(/^\/+/, ""));
  } catch {
    return "";
  }
}

function safeConnectionUrl(connectionUrl = "", engine = "") {
  if (!connectionUrl) {
    return connectionUrl;
  }
  return databaseDialect(engine).sanitizeConnectionUrl(connectionUrl);
}

function structuredConnection(endpoint, dialect) {
  const host = toText(endpoint.host);
  const database = toText(endpoint.database);
  const user = toText(endpoint.username);
  const password = String(endpoint.password ?? "");
  const port = Number(endpoint.port);
  const missing = [
    [host, "host"],
    [database, "database name"],
    [user, "user"],
    [Number.isInteger(port) && port >= 1 && port <= 65535, "port (a number from 1 to 65535)"]
  ].filter(([value]) => !value).map(([, name]) => name);
  if (missing.length) {
    throw vibe64Error(
      `The database ${missing.length > 1 ? "settings are" : "setting is"} missing: ${missing.join(", ")}. Set ${missing.length > 1 ? "them" : "it"} in the project's Env (or the database server settings), then reopen Database.`,
      "vibe64_session_database_configuration_incomplete"
    );
  }
  return {
    database,
    host,
    password,
    port,
    user,
    ...dialect.connectionOptions()
  };
}

function absolutePath(value) {
  return typeof value === "string" && path.isAbsolute(value) && !value.includes("\0");
}

function resolveDatabaseConnection(endpoint = {}) {
  const dialect = databaseDialect(endpoint.kind);
  if (dialect.engine === "sqlite") {
    const roots = endpoint.roots === undefined ? [] : endpoint.roots;
    if (!path.isAbsolute(toText(endpoint.database)) || toText(endpoint.database).includes("\0") ||
        typeof endpoint.readOnly !== "boolean" ||
        !Array.isArray(roots) || roots.some((root) => !absolutePath(root)) ||
        Object.keys(endpoint).some((name) => !["kind", "database", "readOnly", "roots"].includes(name))) {
      throw vibe64Error(
        "The SQLite database needs the full path of its file. Check the database setting in the project's Env.",
        "vibe64_session_database_sqlite_invalid"
      );
    }
    return Object.freeze({
      client: dialect.client,
      // A file the session chose is opened only inside its roots: the connection process, the editor's own, checks
      // the file's real path against them as it opens it (sqliteWorker.js).
      connection: { filename: endpoint.database, readOnly: endpoint.readOnly, ...(roots.length ? { roots: [...roots] } : {}) },
      database: path.basename(endpoint.database),
      engine: dialect.engine,
      label: dialect.label
    });
  }
  const connectionUrl = toText(endpoint.url);
  if (connectionUrl) {
    const protocol = urlProtocol(connectionUrl);
    if (!dialect.urlProtocols.includes(protocol) || Object.keys(endpoint).some((name) => !["kind", "url"].includes(name))) {
      throw vibe64Error(
        "The database address doesn't match the selected database type. Check the address in the project's Env.",
        "vibe64_session_database_url_kind_mismatch"
      );
    }
  } else if (Object.keys(endpoint).some((name) => ![
    "database",
    "host",
    "kind",
    "password",
    "port",
    "username"
  ].includes(name))) {
    throw vibe64Error(
      "The database settings contain a field Vibe64 doesn't use. Check the project's Env.",
      "vibe64_session_database_connection_invalid"
    );
  }
  const name = connectionUrl
    ? databaseNameFromUrl(connectionUrl)
    : toText(endpoint.database);
  if (!name) {
    throw vibe64Error(
      "The database name is missing. Add it to the database address, or set the database name, in the project's Env.",
      "vibe64_session_database_name_missing"
    );
  }
  return Object.freeze({
    client: dialect.client,
    connection: connectionUrl
      ? safeConnectionUrl(connectionUrl, dialect.engine)
      : structuredConnection(endpoint, dialect),
    database: name,
    engine: dialect.engine,
    label: dialect.label
  });
}

// Knex, its dialects and the drivers they load are hundreds of modules the
// server never needs to start, so they load with a session's first database
// request instead of with the server.
async function createSessionKnex(connection = {}) {
  const [{ default: knexFactory }, { BoundedMysqlClient, BoundedPostgresClient }, { SQLiteClient }] = await Promise.all([
    import("knex"),
    import("./boundedResultClients.js"),
    import("./sqliteClient.js")
  ]);
  const clients = { mysql: BoundedMysqlClient, postgresql: BoundedPostgresClient, sqlite: SQLiteClient };
  return knexFactory({
    acquireConnectionTimeout: DATABASE_POOL_ACQUIRE_TIMEOUT_MS,
    client: clients[connection.engine] || connection.client,
    connection: connection.connection,
    ...(connection.engine === "sqlite" ? { useNullAsDefault: true } : {}),
    pool: {
      idleTimeoutMillis: 10_000,
      max: connection.engine === "sqlite" ? 1 : DATABASE_POOL_MAX,
      min: 0
    }
  });
}

async function withSessionKnex(endpoint, operation) {
  const connection = resolveDatabaseConnection(endpoint);
  const knex = await createSessionKnex(connection);
  try {
    return await operation({
      connection,
      knex
    });
  } finally {
    await knex.destroy();
  }
}

export {
  resolveDatabaseConnection,
  withSessionKnex
};
