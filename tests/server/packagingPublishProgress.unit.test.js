// What a person sees while `vibe64-publish publish` runs: a line as each build and each upload starts, and a line as
// each target is published and read back, at once, so a later target's failure leaves on screen what is already live.
// The command asks for the plan id at an interactive terminal; the test stands in for that terminal (its stdin and
// stdout say they are one) and types the id the command prints. Both targets are the test's own npm stand-ins, run in
// the order of their ids: the first already holds this exact tarball, so it counts as published without an upload; the
// second is down.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { gitProject, temporaryFolder } from "./packagingRegistryTestTools.js";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../../packages/vibe64-packaging/bin/vibe64-publish.js", import.meta.url));
const AT_A_TERMINAL = `data:text/javascript,${encodeURIComponent("process.stdin.isTTY = true; process.stdout.isTTY = true;")}`;

const FILES = Object.freeze({
  "genesis/stack.md": `# Stack

## Components

- \`nodejs\`

## Connected development

- Nothing.

## Packaging

### Package \`sdk\`: Shop SDK

- Packer: \`npm\`
- Version from: \`package.json\`
`,
  "package.json": `${JSON.stringify({ name: "shop-sdk", version: "0.1.0", license: "MIT", main: "index.js" }, null, 2)}\n`,
  "index.js": "export const answer = 42;\n"
});

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

// The integrity of the tarball the command built into the store, as npm reports it.
async function builtIntegrity(store) {
  const tarball = (await readdir(store, { recursive: true })).find((name) => name.endsWith(".tgz"));
  return `sha512-${createHash("sha512").update(await readFile(path.join(store, tarball))).digest("base64")}`;
}

// Runs the command as a person at a terminal would: when it asks for the plan id, the id it printed is typed.
function publishAtTerminal(t, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", AT_A_TERMINAL, CLI, ...args], { stdio: ["pipe", "pipe", "pipe"] });
    t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    let stdout = "";
    let stderr = "";
    let typed = false;
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const asked = /Type (\S+) to publish: /u.exec(stdout);
      if (asked && !typed) {
        typed = true;
        child.stdin.write(`${asked[1]}\n`);
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr, typed }));
  });
}

test("publish says what it builds and uploads, and keeps each published target on screen when a later one fails", async (t) => {
  const project = await gitProject(t, FILES);
  await run("git", ["-C", project.root, "tag", "v0.1.0", project.commit]);
  const store = await temporaryFolder(t, "vibe64-publish-progress-results-");
  const registry = await listen(t, async (request, response) => {
    if (request.url === "/live/shop-sdk") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        name: "shop-sdk",
        "dist-tags": { latest: "0.1.0" },
        versions: { "0.1.0": { dist: { integrity: await builtIntegrity(store), tarball: `${registry}/live/shop-sdk-0.1.0.tgz` } } }
      }));
      return;
    }
    response.statusCode = 503;
    response.end("{}");
  });

  const result = await publishAtTerminal(t, [
    "publish", "--project", project.root, "--version", "sdk=0.1.0",
    "--target", "sdk-1=npm:sdk", "--setting", `sdk-1.registry=${registry}/live/`,
    "--target", "sdk-2=npm:sdk", "--setting", `sdk-2.registry=${registry}/down/`,
    "--result-store", store, "--cache", path.join(store, "cache")
  ]);

  assert.equal(result.typed, true, "the command asked for the plan id");
  assert.equal(result.code, 1);
  assert.deepEqual(result.stderr.trim().split("\n"), [
    "Building sdk...",
    "Publishing sdk-1...",
    "sdk-1: published 0.1.0 and read back.",
    "Publishing sdk-2...",
    "The npm registry answered 503 when reading shop-sdk. Try again later."
  ]);
});
