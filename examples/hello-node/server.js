import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export function createApp() {
  return createServer(async (request, response) => {
    // "//" names a host but no path: a URL refuses it, and a throw here would end the server.
    if (!URL.canParse(request.url, "http://localhost")) {
      response.writeHead(400).end("Bad request");
      return;
    }
    const pathname = new URL(request.url, "http://localhost").pathname;
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    if (pathname === "/api/health") {
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (pathname !== "/") {
      response.writeHead(404).end("Not found");
      return;
    }
    try {
      const html = await readFile(new URL("./index.html", import.meta.url));
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(html);
    } catch {
      response.writeHead(500).end("Could not read index.html");
    }
  });
}

const USAGE = "Usage: node server.js [--host 127.0.0.1] [--port 3000]";

/** The host and port a command line asks for; a refusal says what to change. */
export function listenOptions(args = process.argv.slice(2)) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      host: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: "3000" }
    } }));
  } catch (error) {
    throw new Error(`${String(error.message).split(". ")[0]}. ${USAGE}`, { cause: error });
  }
  if (!/^\d+$/u.test(values.port) || Number(values.port) > 65535) {
    throw new Error(`"${values.port}" is not a port. Pass a whole number from 0 to 65535 with --port. ${USAGE}`);
  }
  return { host: values.host, port: Number(values.port) };
}

/** One sentence for a server that could not start listening. */
export function startFailureMessage(error, { host, port }) {
  if (error?.code === "EADDRINUSE") return `Port ${port} is already in use. Stop what is using it, or pass another port with --port.`;
  if (error?.code === "EACCES") return `This account may not listen on port ${port}. Pass a port above 1023 with --port.`;
  if (error?.code === "EADDRNOTAVAIL" || error?.code === "ENOTFOUND") return `${host} is not an address of this computer. Pass another one with --host.`;
  return `Hello Node could not start: ${error?.message || error}`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let options;
  try {
    options = listenOptions();
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  const server = createApp();
  server.once("error", (error) => {
    console.error(startFailureMessage(error, options));
    process.exit(1);
  });
  server.listen(options.port, options.host, () => {
    console.log(`Hello Node is running at http://${options.host}:${server.address().port}`);
  });
  process.once("SIGINT", () => server.close());
  process.once("SIGTERM", () => server.close());
}
