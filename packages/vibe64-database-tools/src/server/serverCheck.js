import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

// One real sign-in to the database server a project uses, with the values the
// project's processes get. Nothing counts as working unless the server
// answered, accepted the login and opened the database. Every failure becomes
// one plain sentence and a short state the screen can act on.
const CHECK_TIMEOUT_MS = 5_000;

const LABELS = Object.freeze({ mysql: "MySQL or MariaDB", postgresql: "PostgreSQL" });

function where(endpoint = {}) {
  if (endpoint.url) {
    try {
      const url = new URL(endpoint.url);
      return `${url.hostname}${url.port ? `:${url.port}` : ""}`;
    } catch {
      return "the address in your settings";
    }
  }
  return `${toText(endpoint.host)}:${endpoint.port}`;
}

function nameIn(endpoint = {}, field = "") {
  if (!endpoint.url) return toText(endpoint[field]);
  try {
    const url = new URL(endpoint.url);
    return decodeURIComponent(field === "database" ? url.pathname.replace(/^\/+/u, "") : url.username);
  } catch {
    return "";
  }
}

function withTimeout(promise, ms, onTimeout = doNothing) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        onTimeout();
        reject(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }));
      }, ms);
    })
  ]).finally(() => clearTimeout(timer));
}

const NETWORK_UNREACHABLE = new Set(["EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "ECONNRESET", "EPIPE"]);

/**
 * Maps a driver error to { state, message }. States:
 * not-running, unreachable, wrong-login, login-method, database-missing,
 * no-access, invalid, failed.
 */
function describeFailure(error, { kind, endpoint }) {
  const code = String(error?.code || "");
  const errno = Number(error?.errno || 0);
  const message = String(error?.message || "");
  const label = LABELS[kind] || "database";
  const user = nameIn(endpoint, "username");
  const database = nameIn(endpoint, "database");
  const address = where(endpoint);
  // The names as a sentence reads them, with a plain word when the setting is blank.
  const theUser = user ? `the user “${user}”` : "this user";
  const theDatabase = database ? `the database ${database}` : "the database";
  if (code === "ECONNREFUSED") {
    return {
      state: "not-running",
      message: `Nothing is answering at ${address}. Start your ${label} server, or put its address in the settings below.`
    };
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return {
      state: "unreachable",
      message: `Vibe64 can't find a computer called ${toText(endpoint.host) || address}. Check the host in the settings below.`
    };
  }
  if (NETWORK_UNREACHABLE.has(code)) {
    return {
      state: "unreachable",
      message: `${address} didn't answer in time. Check that the server is running and the host and port are right.`
    };
  }
  if (kind === "mysql") {
    // 1698: the account signs in only through the system account (unix_socket or auth_socket).
    if (errno === 1698 || /unix_socket|auth_socket/u.test(message)) {
      return {
        state: "login-method",
        message: `${user ? `“${user}”` : "This user"} can only sign in from the computer's own administrator account, not with a password. Create a separate user for this project with the command below.`
      };
    }
    if (errno === 1251 || code === "AUTH_SWITCH_PLUGIN_ERROR" || /authentication plugin|auth(?:entication)? method/iu.test(message)) {
      return {
        state: "login-method",
        message: `The server asks ${user ? `“${user}”` : "this user"} to sign in a way Vibe64 can't use. Create the user with a password, as in the command below.`
      };
    }
    if (errno === 1045) {
      return {
        state: "wrong-login",
        message: `The server is running, but it didn't accept ${theUser} with that password.`
      };
    }
    if (errno === 1049) {
      return {
        state: "database-missing",
        message: `Your login works, but ${database ? `there's no database called ${database} yet` : "the database doesn't exist yet"}. Create it with the command below.`
      };
    }
    if (errno === 1044) {
      return {
        state: "no-access",
        message: `${user ? `“${user}”` : "This user"} can sign in but isn't allowed to use ${theDatabase}.`
      };
    }
  }
  if (kind === "postgresql") {
    if (code === "3D000") {
      return {
        state: "database-missing",
        message: `Your login works, but ${database ? `there's no database called ${database} yet` : "the database doesn't exist yet"}. Create it with the command below.`
      };
    }
    if (code === "28P01" || /password authentication failed/iu.test(message)) {
      return {
        state: "wrong-login",
        message: `The server is running, but it didn't accept ${theUser} with that password.`
      };
    }
    if (/client password must be a string|password must be a string/iu.test(message)) {
      return {
        state: "wrong-login",
        message: `The server wants a password for ${user ? `“${user}”` : "this user"}. Add it in the settings below.`
      };
    }
    if (/(peer|ident) authentication failed/iu.test(message)) {
      return {
        state: "login-method",
        message: `${user ? `“${user}”` : "This user"} can only sign in from the computer's own account with that name, not with a password. Create a separate user for this project with the command below.`
      };
    }
    if (code === "28000" && /role .* does not exist/iu.test(message)) {
      return { state: "wrong-login", message: `The server is running, but it ${user ? `has no user called “${user}”` : "doesn't know this user"}.` };
    }
    if (code === "28000" && /pg_hba\.conf/iu.test(message)) {
      return {
        state: "login-method",
        message: `The server doesn't accept password sign-ins from this computer for ${user ? `“${user}”` : "this user"}.`
      };
    }
    if (code === "42501") {
      return {
        state: "no-access",
        message: `${user ? `“${user}”` : "This user"} can sign in but isn't allowed to use ${theDatabase}.`
      };
    }
  }
  if (/invalid url|invalid connection string/iu.test(message)) {
    return { state: "invalid", message: "The database address in your settings isn't a valid address." };
  }
  return {
    state: "failed",
    message: `The ${label} server answered with an error: ${message.split("\n")[0].slice(0, 200) || "unknown error"}.`
  };
}

async function mysqlCheck(endpoint, { timeoutMs }) {
  const options = endpoint.url
    ? { uri: endpoint.url, connectTimeout: timeoutMs }
    : {
        connectTimeout: timeoutMs,
        database: endpoint.database,
        host: endpoint.host,
        password: endpoint.password,
        port: endpoint.port,
        user: endpoint.username
      };
  // Each driver loads with its first check, not with the server.
  const { default: mysql } = await import("mysql2/promise");
  let connection;
  try {
    connection = await withTimeout(mysql.createConnection(options), timeoutMs + 500);
    const [rows] = await withTimeout(connection.query("SELECT VERSION() AS version"), timeoutMs);
    const version = String(rows?.[0]?.version || "");
    return { product: /mariadb/iu.test(version) ? "MariaDB" : "MySQL", version: /^\d+(?:\.\d+)*/u.exec(version)?.[0] || version };
  } finally {
    connection?.destroy();
  }
}

async function pgClient(endpoint, timeoutMs) {
  const { default: pg } = await import("pg");
  return new pg.Client(endpoint.url
    ? { connectionString: endpoint.url, connectionTimeoutMillis: timeoutMs }
    : {
        connectionTimeoutMillis: timeoutMs,
        database: endpoint.database,
        host: endpoint.host,
        password: endpoint.password,
        port: endpoint.port,
        user: endpoint.username
      });
}

async function postgresqlCheck(endpoint, { timeoutMs }) {
  const client = await pgClient(endpoint, timeoutMs);
  client.on("error", () => {});
  try {
    // Closing the client is best-effort cleanup; the check's own result or error is what the caller gets. pg's own
    // connection timeout, which comes first, ends the attempt with "timeout expired" and no code: it is a server that
    // did not answer in time, as mysql2's ETIMEDOUT says.
    const connected = client.connect().catch((error) => {
      throw !error?.code && /^timeout expired$/iu.test(String(error?.message || ""))
        ? Object.assign(error, { code: "ETIMEDOUT" })
        : error;
    });
    await withTimeout(connected, timeoutMs + 500, () => client.end().catch(() => {}));
    const result = await withTimeout(client.query("SHOW server_version"), timeoutMs);
    return { product: "PostgreSQL", version: String(result.rows?.[0]?.server_version || "").split(" ")[0] };
  } finally {
    await client.end().catch(() => {});
  }
}

const CHECKS = Object.freeze({
  mysql: mysqlCheck,
  postgresql: postgresqlCheck
});

/**
 * Signs in to the server with exactly these values. Resolves (never rejects)
 * to { state: "connected", product, version } or { state, message }.
 */
async function checkDatabaseServer({ endpoint, kind, timeoutMs = CHECK_TIMEOUT_MS } = {}) {
  const check = CHECKS[kind];
  if (!check || !endpoint) {
    return { state: "incomplete", message: "Some connection settings are still empty." };
  }
  try {
    return { state: "connected", ...(await check(endpoint, { timeoutMs })) };
  } catch (error) {
    return describeFailure(error, { endpoint, kind });
  }
}

const __testables = Object.freeze({ describeFailure });

export {
  checkDatabaseServer,
  __testables
};
