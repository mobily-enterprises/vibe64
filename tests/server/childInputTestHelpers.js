import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";

/**
 * Ends a child's input. A command can exit without reading all of it (Git
 * refusing a request, a helper rejecting its arguments); on a busy machine the
 * write then fails with EPIPE. The exit status and output still say what
 * happened, so only other write failures fail the test.
 * @param {import("node:child_process").ChildProcess} child
 * @param {string | Buffer | undefined} input
 */
function endChildInput(child, input) {
  child.stdin.on("error", (error) => {
    if (error.code !== "EPIPE") throw error;
  });
  child.stdin.end(input);
}

/**
 * Runs a command to its end and gives what it printed and how it ended: the one spawn-and-collect the tests of
 * Vibe64's wrappers share, so a fix to how input or output is read lands in every one of them.
 * @param {string} command
 * @param {string[]} args
 * @param {{ binary?: boolean, cwd?: string, env?: Record<string, string | undefined>, ignoreInput?: boolean,
 *   input?: string | Buffer }} [options] binary: stdout as a Buffer, not text; ignoreInput: the child gets no stdin
 * @returns {Promise<{ code: number | null, signal: NodeJS.Signals | null, stderr: string, stdout: string | Buffer }>}
 */
function runCollecting(command, args, { binary = false, cwd, env = process.env, ignoreInput = false, input = "" } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: [ignoreInput ? "ignore" : "pipe", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (code, signal) => {
      const out = Buffer.concat(stdout);
      resolve({ code, signal, stderr: Buffer.concat(stderr).toString("utf8"), stdout: binary ? out : out.toString("utf8") });
    });
    if (!ignoreInput) endChildInput(child, input);
  });
}

let planControls = 0;
/**
 * A session control on a socket of its own in `directory` that answers every plan command of a generated plan helper
 * (`planCommandSource(envName, ...)`) with `answer`, a value or a function of the request's fields (the body without its
 * session identity) that may settle late or never; it keeps each request as `{ path, body, fields }`.
 * @param {import("node:test").TestContext} t closes the control when the test ends
 * @param {{ answer: unknown, directory: string, envName: string }} control
 */
async function startPlanControl(t, { answer, directory, envName }) {
  planControls += 1;
  const socketPath = path.join(directory, `c${planControls}.sock`);
  const requests = [];
  const server = http.createServer((request, response) => {
    let text = "";
    request.setEncoding("utf8").on("data", (chunk) => { text += chunk; });
    request.on("end", async () => {
      const body = JSON.parse(text);
      const { token: _token, sessionId: _session, generationId: _generation, ...fields } = body;
      requests.push({ path: request.url, body, fields });
      const answered = typeof answer === "function" ? await answer(fields) : answer;
      if (!response.destroyed) response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(answered));
    });
  });
  await new Promise((resolve) => { server.listen(socketPath, resolve); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const env = { [envName]: JSON.stringify({ socketPath, token: "token-1", sessionId: "session-1", generationId: "generation-1" }) };
  return { env, requests };
}

export { endChildInput, runCollecting, startPlanControl };
