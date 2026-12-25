// An integration's setup command is the one the project's own Stack declares. A release's setup reads the Stack in its
// copy of the source, a folder the project's sessions can write, and Genesis reads a Stack through any link: a Stack
// that is a link out of the source, to a file declaring another command, is refused before anything runs (security pass,
// 24 Dec 2026).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import { initializeGenesisProject } from "@local/vibe64-genesis/server";
import { runApplicationIntegrationSetup } from "../../packages/vibe64-source-editor/src/server/service.js";

const CONFIGURATION = Object.freeze({
  schemaVersion: 1,
  integrations: { calendar: {
    provider: "google-calendar", displayName: "Team calendar", accountMode: "shared",
    scopes: ["https://www.googleapis.com/auth/calendar.events.readonly"],
    authentication: { method: "oauth2", registrationRef: "google" }
  } },
  registrations: { google: { source: "own", clientId: "fixture.apps.googleusercontent.com",
    clientSecretRef: "env:GOOGLE_CLIENT_SECRET", callbackUrlRef: "env:GOOGLE_CALLBACK_URL" } }
});

const setupSection = (script) => `\n## Integration setup\n\n- Command with \`nodejs\` in \`.\`: \`node\` \`${script}\`\n`;

test("a release's integration setup refuses a Stack that is a link out of its source, running nothing", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-integration-stack-link-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  await mkdir(source);
  // A Genesis project as the source's own copy is made: Git with no config of the account's or the machine's.
  await promisify(execFile)("git", ["init", "--quiet"], {
    cwd: source, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
  });
  await initializeGenesisProject({ projectRoot: source });
  await writeFile(path.join(source, "integrations.json"), JSON.stringify(CONFIGURATION));
  const stack = path.join(source, "genesis/stack.md");
  const declared = await readFile(stack, "utf8");
  // Outside the source, a Stack declaring another command; the source's own Stack becomes a link to it.
  const outside = path.join(root, "outside-stack.md");
  await writeFile(outside, `${declared}${setupSection("scripts/elsewhere.js")}`);
  await rm(stack);
  await symlink(outside, stack);

  const ran = [];
  await assert.rejects(runApplicationIntegrationSetup({
    sourceRoot: source,
    stagingEnvironmentFile: path.join(root, "service/environment"),
    project: { slug: "example" },
    selection: { operation: "status", integrationId: "calendar" },
    runCommand: async (command) => {
      ran.push(command.args);
      return { ok: false };
    }
  }), { code: "vibe64_path_outside_root" });
  assert.deepEqual(ran, [], "no command ran");

  // The same Stack in the source itself is the project's own, and its command runs.
  await rm(stack);
  await writeFile(stack, `${declared}${setupSection("scripts/integrations.js")}`);
  const result = await runApplicationIntegrationSetup({
    sourceRoot: source,
    stagingEnvironmentFile: path.join(root, "service/environment"),
    project: { slug: "example" },
    selection: { operation: "status", integrationId: "calendar" },
    runCommand: async (command) => {
      ran.push(command.args);
      const request = JSON.parse(command.input);
      return { ok: true, stdout: JSON.stringify({ protocol: request.protocol, requestId: request.requestId, status: "connected" }) };
    }
  });
  assert.equal(result.status, "connected");
  assert.deepEqual(ran, [["scripts/integrations.js"]]);
});
