import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  OPERATOR_CLIS,
  checkLocalTools,
  configureVibe64Host,
  localToolInstall,
  operatorCliInstall,
  resolveOperatorCli
} from "@local/vibe64-execution/server";
import { warnMissingOperatorClis } from "../../packages/vibe64-accounts/src/server/operatorCliWarning.js";
import { __testables, localToolGuideUrl } from "../../packages/vibe64-execution/src/server/runtime/localTools.js";
import { resolveRuntimePath } from "../../packages/vibe64-execution/src/server/runtime/resolveRuntimePath.js";

const { SUDO_NOTE, localToolFamily } = __testables;

async function withHome(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "vibe64-local-tools-"));
  const previous = { HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME, MISE_DATA_DIR: process.env.MISE_DATA_DIR };
  process.env.HOME = home;
  delete process.env.XDG_DATA_HOME;
  delete process.env.MISE_DATA_DIR;
  t.after(async () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    configureVibe64Host(null);
    await rm(home, { force: true, recursive: true });
  });
  return home;
}

async function tool(dir, name, body) {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  await writeFile(file, `#!/bin/sh\n${body}\n`, "utf8");
  await chmod(file, 0o755);
  return file;
}

test("the install-line family is Homebrew on macOS and apt only where apt-get exists", () => {
  assert.equal(localToolFamily({ platform: "darwin" }), "brew");
  assert.equal(localToolFamily({ platform: "linux", aptGet: true }), "apt");
  assert.equal(localToolFamily({ platform: "linux", aptGet: false }), "");
});

test("each computer gets one command: apt, Homebrew or mise, sudo lines say so", () => {
  assert.deepEqual(localToolInstall("cpp", { family: "apt" }), {
    command: "sudo apt install build-essential pkg-config libyaml-dev libssl-dev zlib1g-dev libpq-dev default-libmysqlclient-dev libgmp-dev",
    sudo: true, note: SUDO_NOTE
  });
  assert.equal(localToolInstall("cpp", { family: "brew" }).command, "brew install pkg-config libyaml openssl@3 gmp");
  assert.equal(localToolInstall("cpp", { family: "" }), null, "other systems use Other ways");
  // Without Apple's command line tools, compilers and Git come from them first.
  assert.equal(localToolInstall("git", { family: "brew", xcode: false }).command, "xcode-select --install");
  // Language runtimes use mise, with -g so nothing is written into the project.
  assert.equal(localToolInstall("python", { family: "apt", mise: true }).command, "mise use -g python@3.13");
  assert.equal(localToolInstall("ruby", { family: "brew", mise: false }).command,
    "curl -fsSL https://mise.run | sh && ~/.local/bin/mise use -g ruby@3.4");
  assert.equal(localToolInstall("composer", { family: "apt" }).command, localToolInstall("php", { family: "apt" }).command);
  assert.equal(localToolInstall("playwright", { family: "apt" }).sudo, true, "--with-deps asks for the password");
  assert.equal(localToolInstall("missing-tool"), null);
});

test("Other ways opens this computer's setup guide where it covers the tool", () => {
  assert.match(localToolGuideUrl("cpp", { platform: "linux" }), /docs\/colleague-usage\/set-up-linux\.md#build-tools$/u);
  assert.match(localToolGuideUrl("composer", { platform: "darwin" }), /set-up-macos\.md#project-languages$/u);
  assert.match(localToolGuideUrl("node", { platform: "linux" }), /set-up-linux\.md#nodejs-and-mise$/u);
  assert.equal(localToolGuideUrl("claude"), "https://code.claude.com/docs/en/setup", "AI tools keep their own page");
  assert.equal(localToolGuideUrl("missing-tool"), "");
});

test("AI tools keep one shell line and no Windows lines", () => {
  assert.deepEqual(Object.keys(OPERATOR_CLIS), ["claude", "codex", "opencode"]);
  for (const id of Object.keys(OPERATOR_CLIS)) {
    assert.equal(typeof OPERATOR_CLIS[id].install, "string");
    assert.doesNotMatch(operatorCliInstall(id), /irm|powershell|npm install -g/u);
    assert.equal(localToolInstall(id, { family: "apt" }).command, operatorCliInstall(id));
  }
});

test("a tool counts as ready only when it runs; the person's own installs come first", async (t) => {
  const home = await withHome(t);
  const shims = path.join(home, ".local/share/mise/shims");
  await tool(shims, "python3", "echo 'Python 3.13.1'");
  await tool(shims, "ruby", "echo 'ruby: broken interpreter' >&2; exit 1");
  await tool(path.join(home, ".local/bin"), "rustc", "echo 'rustc 1.90.0 (abc 2026-01-01)'");
  await tool(path.join(home, ".local/bin"), "cargo", "echo 'cargo 1.90.0'");
  // The person's own Kotlin comes before any the machine has, and answers only its own version argument.
  await tool(path.join(home, ".local/bin"), "kotlin",
    "[ \"$1\" = -version ] || exit 2; echo 'Kotlin version 2.2.0-release-286 (JRE 21.0.5)'");

  const result = await checkLocalTools(["python", "ruby", "rust", "kotlin", "node26"], { cwd: home, env: process.env });
  assert.equal(result.managed, false);
  const byId = Object.fromEntries(result.tools.map((entry) => [entry.id, entry]));
  assert.deepEqual(Object.keys(byId), ["python", "ruby", "rust", "kotlin"]);
  assert.equal(byId.python.status, "ready");
  assert.equal(byId.python.path, "~/.local/share/mise/shims/python3", "mise shims win over /usr/bin");
  assert.equal(byId.python.version, "3.13.1");
  assert.equal(byId.python.install, null);
  assert.equal(byId.ruby.status, "broken", "a file that exists but fails is not a working Ruby");
  assert.equal(byId.ruby.path, "~/.local/share/mise/shims/ruby");
  assert.match(byId.ruby.install.command, /mise use -g ruby@3\.4$/u);
  assert.equal(byId.rust.status, "ready");
  assert.equal(byId.rust.version, "1.90.0");
  assert.equal(byId.kotlin.status, "ready", "Kotlin is asked for its version with -version");
  assert.equal(byId.kotlin.path, "~/.local/bin/kotlin");
  assert.equal(byId.kotlin.version, "2.2.0");
});

test("the tool PATH puts ~/.local/bin and mise shims before the inherited PATH", async (t) => {
  const home = await withHome(t);
  assert.doesNotMatch(resolveRuntimePath({ env: process.env, inheritedPath: "/usr/bin" }), new RegExp(home, "u"), "absent folders are left out");
  await mkdir(path.join(home, ".local/bin"), { recursive: true });
  await mkdir(path.join(home, ".local/share/mise/shims"), { recursive: true });
  const parts = resolveRuntimePath({ env: process.env, existingPath: "/caller/bin", inheritedPath: "/usr/bin:/bin" }).split(":");
  assert.deepEqual(parts.slice(0, 4),
    ["/caller/bin", path.join(home, ".local/bin"), path.join(home, ".local/share/mise/shims"), "/usr/bin"],
    "a caller's own entries stay first; the person's installs beat the inherited PATH");
  await mkdir(path.join(home, ".opencode/bin"), { recursive: true });
  assert.ok(resolveRuntimePath({ env: process.env, inheritedPath: "/usr/bin" }).split(":").includes(path.join(home, ".opencode/bin")),
    "a fresh opencode install is found without a new shell");

  configureVibe64Host({ runtimePackRoot: path.join(home, "packs") });
  assert.doesNotMatch(resolveRuntimePath({ env: process.env, inheritedPath: "/usr/bin" }), /\.local/u, "packs keep their own PATH");
  assert.deepEqual(await checkLocalTools(["python"], { cwd: home, env: process.env }), { ok: true, managed: true, tools: [] });
});

test("the terminal stays quiet when an AI tool is there; one plain message when none is", async (t) => {
  const home = await withHome(t);
  const lines = [];
  const write = (text) => lines.push(text);
  configureVibe64Host({ runtimePackRoot: path.join(home, "packs") });
  warnMissingOperatorClis(process.env, write);
  assert.deepEqual(lines, [], "a host with packs always has its tools");
  configureVibe64Host(null);

  // The lookup also searches the machine's own folders (/usr/local/bin and the like), so the
  // nothing-installed case stands in for it: this test machine may have any of the tools.
  const asked = [];
  const env = { HOME: home, PATH: "" };
  warnMissingOperatorClis(env, write, (id, options) => {
    asked.push([id, options.env]);
    return { command: id, installed: false, searched: [] };
  });
  assert.deepEqual(asked.map(([id]) => id), Object.keys(OPERATOR_CLIS), "every AI tool is looked for");
  assert.ok(asked.every(([, given]) => given === env), "each lookup gets the server's environment");
  assert.equal(lines.length, 1, "one message, written once");
  assert.match(lines[0], /^No AI tool is installed on this computer yet\. Vibe64 needs one\./u);
  assert.ok(lines[0].includes(`To install Claude Code, run: ${operatorCliInstall("claude")}`), lines[0]);
  assert.match(lines[0], /Codex and opencode work too/u);

  // The real lookup: with an empty PATH the person's own folders come before the machine's,
  // so the Claude installed here is the one found, and nothing else is looked for.
  const claude = await tool(path.join(home, ".local/bin"), "claude", "echo 2.1.0");
  const found = [];
  warnMissingOperatorClis(env, write, (id, options) => {
    const result = resolveOperatorCli(id, options);
    found.push([id, result.command, result.installed]);
    return result;
  });
  assert.deepEqual(found, [["claude", claude, true]], "Claude alone is enough: no nagging about Codex or opencode");
  assert.equal(lines.length, 1);
});
