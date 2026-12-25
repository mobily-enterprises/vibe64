import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { runSourceDevelopment, sourceDevelopmentSelected } from "./development/run.mjs";

const appRoot = fileURLToPath(new URL("../", import.meta.url));
const run = promisify(execFile);

async function prepareExampleProject(projectRoot) {
  try {
    await lstat(projectRoot);
    const { stdout } = await run("git", ["-C", projectRoot, "rev-parse", "--show-toplevel"]);
    if (path.resolve(stdout.trim()) !== path.resolve(projectRoot)) {
      throw new Error(`Example project needs its own Git repository: ${projectRoot}`);
    }
    return;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await mkdir(path.dirname(projectRoot), { recursive: true });
  const incoming = await mkdtemp(path.join(path.dirname(projectRoot), ".example-"));
  try {
    await cp(path.join(appRoot, "examples", "hello-node"), incoming, { recursive: true });
    await run("git", ["init", "--initial-branch=main", incoming]);
    const { initializeGenesisProject } = await import("@local/vibe64-genesis/server");
    await initializeGenesisProject({ projectRoot: incoming });
    await run("git", ["-C", incoming, "add", "."]);
    await run("git", ["-C", incoming, "-c", "user.name=Vibe64 Example", "-c",
      "user.email=example@localhost", "-c", "commit.gpgSign=false", "commit", "-m", "Create Node example"]);
    await rename(incoming, projectRoot);
  } finally {
    await rm(incoming, { recursive: true, force: true });
  }
}

function originProtocol(origin) {
  return String(origin || "").startsWith("https:") ? "https" : "http";
}

/**
 * The example's Vite server settings: only loopback names and the workspace's own Studio host may address it (Vite's
 * guard against a name rebound to this computer), and the routes vite.config.mjs sends to the editor go to this
 * example's backend as vite.config.mjs sends them, with the browser's own Host and Origin, so the backend's loopback
 * check sees who is asking: another site's page is no owner. Only the forwarded headers are this proxy's own: no
 * X-Forwarded-For (the backend believes a loopback proxy's, so this proxy is the client), the Studio host for output
 * routing, the protocol of the page's Origin (a hosted HTTPS Preview presents its page on its loopback address under
 * HTTPS), and this start's access key, which the backend's own port requires.
 * @param {{ target: string, accessToken: string, studioHost?: string }} input
 */
async function exampleServerOptions({ target, accessToken, studioHost = "" }) {
  const [{ default: viteConfig }, { LOCAL_ACCESS_HEADER }] = await Promise.all([
    import("../vite.config.mjs"), import("../server/lib/localAccess.js")]);
  const forward = (proxyRequest, request) => {
    for (const name of proxyRequest.getHeaderNames()) {
      if (name === "forwarded" || name.startsWith("x-forwarded-")) proxyRequest.removeHeader(name);
    }
    if (studioHost) proxyRequest.setHeader("x-forwarded-host", studioHost);
    proxyRequest.setHeader("x-forwarded-proto", originProtocol(request.headers.origin));
    proxyRequest.setHeader(LOCAL_ACCESS_HEADER, accessToken);
  };
  const proxy = Object.fromEntries(Object.entries(viteConfig.server.proxy).map(([route, entry]) => [route, {
    ...entry, target, changeOrigin: false,
    configure: (proxyServer) => {
      proxyServer.on("proxyReq", forward);
      proxyServer.on("proxyReqWs", forward);
    }
  }]));
  return { allowedHosts: ["localhost", ...(studioHost ? [studioHost] : [])], proxy };
}

async function main() {
  const { values } = parseArgs({ options: {
    project: { type: "string" },
    "connected-sources": { type: "string" },
    "state-dir": { type: "string" },
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "5173" }
  } });
  if (!["127.0.0.1", "localhost", "::1"].includes(values.host)) {
    throw new Error("The example editor must listen on localhost; use the host's authenticated preview proxy.");
  }
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid preview port.");
  const developmentRoot = path.resolve(values["state-dir"] || path.join(appRoot, ".vibe64-local", "development"));
  const projectRoot = path.resolve(values.project || path.join(developmentRoot, "hello-node"));
  if (values["connected-sources"]) {
    process.env.VIBE64_CONNECTED_SOURCES_FILE = path.resolve(values["connected-sources"]);
  }

  if (sourceDevelopmentSelected()) {
    process.exitCode = await runSourceDevelopment({ publicRoot: appRoot, command: process.execPath,
      args: ["tooling/dev-example.mjs", "--project", projectRoot, "--state-dir", developmentRoot,
        "--host", values.host, "--port", values.port], watch: true });
    return;
  }

  // Load the app env file once, then give this editor its own runtime. It is a
  // standalone application inside the parent's managed preview process, so the
  // public host names below come from the environment that process inherits.
  process.env.VIBE64_RUNTIME_NAMESPACE = "__local__";
  const { resolveRuntimeEnv } = await import("../server/lib/runtimeEnv.js");
  resolveRuntimeEnv();
  // A development editor, unless its environment already names one (a session's, a test run's).
  process.env.APP_ENV = String(process.env.APP_ENV || "").trim() || "development";
  const workspaceStudioHost = process.env.VIBE64_WORKSPACE && process.env.VIBE64_PUBLIC_USER_DOMAIN
    ? `${process.env.VIBE64_WORKSPACE}.${process.env.VIBE64_PUBLIC_USER_DOMAIN}` : "";
  // An optional local speech service is a shared host tool, like the Claude command.
  const sharedTools = new Set(["VIBE64_DEVELOPMENT_COMPOSED", "VIBE64_DEVELOPMENT_LOCAL_PACKAGES", "VIBE64_CLAUDE_COMMAND",
    "VIBE64_PUBLIC_USER_DOMAIN", "VIBE64_PUBLIC_PROTOCOL",
    "VIBE64_PREVIEW_PUBLIC_DOMAIN", "VIBE64_PREVIEW_PUBLIC_PROTOCOL",
    "VIBE64_PREVIEW_PUBLIC_NAMESPACE", "VIBE64_PREVIEW_PROXY_SOCKET_DIR",
    "VIBE64_VOICE_ENDPOINT", "VIBE64_VOICE_ACCESS_TOKEN_FILE"]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("VIBE64_") && !sharedTools.has(key)) delete process.env[key];
  }
  const identity = createHash("sha256").update(developmentRoot).digest("hex").slice(0, 12);
  process.env.VIBE64_RUNTIME_NAMESPACE = `example-${identity}`;
  process.env.VIBE64_SYSTEM_ROOT = path.join(developmentRoot, "state");
  process.env.VIBE64_SERVICE_DATA_ROOT = path.join(developmentRoot, "state", "services");
  process.env.VIBE64_SELF_TARGET_SYSTEM_ROOT = "1";
  if (!workspaceStudioHost) {
    process.env.VIBE64_PREVIEW_PROXY_SOCKET_DIR ||= path.join(developmentRoot, "preview-sockets");
  }
  process.env.VIBE64_PREVIEW_PUBLIC_NAMESPACE = `${process.env.VIBE64_PREVIEW_PUBLIC_NAMESPACE || "example"}-${identity}`;
  await prepareExampleProject(projectRoot);

  const { parseStartupArgs } = await import("../bin/server.js");
  const { createServer } = await import("../server.js");
  const app = await createServer({
    ...parseStartupArgs(["--no-open", "--project", projectRoot]),
    appRoot,
    systemRoot: process.env.VIBE64_SYSTEM_ROOT,
    managedSourceRoot: path.join(developmentRoot, "sessions")
  });
  let vite;
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await vite?.close();
    await app.close();
  };
  try {
    const { requireLocalAccessToken, resolveLocalAccessToken } = await import("../server/lib/localAccess.js");
    const accessToken = resolveLocalAccessToken({ env: process.env });
    requireLocalAccessToken(app.server, { token: accessToken });
    const apiOrigin = await app.listen({ host: "127.0.0.1", port: 0 });
    process.env.VITE_API_PROXY_TARGET = apiOrigin;
    console.log(`Vibe64 development backend: ${apiOrigin} (only the preview's proxy sends its access key)`);
    const { createServer: createViteServer } = await import("vite");
    vite = await createViteServer({
      root: appRoot,
      cacheDir: path.join(developmentRoot, "vite-cache"),
      plugins: [{
        name: "vibe64-example-backend",
        async closeServer({ reason }) {
          if (reason === "restart") return;
          // Vite exits after its own SIGTERM handler. Finish native cleanup first.
          try {
            await app.vibe64CapabilityRuntime.shutdown();
            await app.close();
          } catch (error) {
            process.exitCode = 1;
            throw error;
          }
        }
      }],
      server: {
        host: values.host, port, strictPort: true,
        ...await exampleServerOptions({ target: apiOrigin, accessToken, studioHost: workspaceStudioHost })
      }
    });
    await vite.listen();
    console.log(`Example project: ${projectRoot}`);
    console.log(`Vibe64 development preview: http://${values.host}:${port}/app`);
  } catch (error) {
    await close();
    throw error;
  }
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

export { exampleServerOptions, prepareExampleProject };
