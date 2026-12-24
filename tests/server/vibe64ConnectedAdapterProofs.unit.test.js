import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// Each package type's example proof (examples/connected-development/<type>/prove.sh) runs Vibe64's own
// adapter end to end with that ecosystem's real toolchain: the connected checkout takes effect, the
// tracked files stay as they were, and the proof fails once the connection is undone; the custom CMake
// proof runs its project-declared script the same way. They need the toolchains, and maven's first run
// on a host fills its cache online, so no suite run gives them: `npm run test:connected-proofs` is the
// toolchain proof run (VIBE64_CONNECTED_TOOLCHAIN_PROOFS=1), on a host with the toolchains on PATH, and
// a proof whose tools are missing skips, naming them. Each list names the tools its proof runs beyond
// node, git and the core utilities.
const exec = promisify(execFile);
const examples = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../examples/connected-development");
const NEEDS = Object.freeze({
  npm: ["node", "npm", "tar"],
  composer: ["php", "composer", "python3"],
  pip: ["python3"],
  bundler: ["ruby", "bundle"],
  gomod: ["go", "zip", "tar"],
  cargo: ["cargo", "rustc", "tar"],
  maven: ["java", "mvn"],
  gradle: ["java", "javac", "gradle", "python3"],
  nuget: ["dotnet"],
  "custom-cmake": ["cmake", "c++", "python3"]
});

// A toolchain on PATH that is too old for its proof's fixtures: the proof skips, as for a missing tool.
const PROBES = Object.freeze({
  cargo: { check: "cargo --version | awk '{ split($2, v, \".\"); exit !(v[1] > 1 || v[2] >= 97) }'", needs: "Cargo 1.97 or newer (resolver.lockfile-path)" },
  nuget: { check: "dotnet --list-sdks | grep -Eq '^(1[0-9]|[2-9][0-9])[.]'", needs: "a .NET SDK 10 or newer (the fixtures target net10.0)" }
});

async function onPath(tool) {
  return exec("sh", ["-c", `command -v ${tool}`]).then(() => true, () => false);
}

// The tools beyond node, git and the core utilities that a proof's scripts start as commands: a proof
// that runs one without listing it fails part-way on a host that lacks it, where it should skip.
const HELPER_TOOLS = ["python3", "tar", "zip"];

/** The commands a proof runs: its prove.sh and its app's own scripts, without their comments. */
async function proofScripts(type) {
  const tooling = path.join(examples, type, "app", "tooling");
  const own = await readdir(tooling).then(names => names.map(name => path.join(tooling, name)), () => []);
  const texts = await Promise.all([path.join(examples, type, "prove.sh"), ...own].map(file => readFile(file, "utf8")));
  return texts.join("\n").split("\n").filter(line => !/^\s*#/u.test(line)).join("\n");
}

/** run-all.sh's own tool list for each type, without node and git, which every list assumes. */
async function runAllNeeds() {
  const script = await readFile(path.join(examples, "run-all.sh"), "utf8");
  const text = script.slice(script.indexOf("declare -A needs=("), script.indexOf("\n)", script.indexOf("declare -A needs=(")));
  return Object.fromEntries([...text.matchAll(/\[([a-z-]+)\]="([^"]*)"/gu)]
    .map(([, type, tools]) => [type, tools.split(/\s+/u).filter(tool => tool && tool !== "node" && tool !== "git").sort()]));
}

test("every example proof is in the toolchain proof run and run-all.sh, which skip it for each tool it runs", async () => {
  const entries = await readdir(examples, { withFileTypes: true });
  const proofs = [];
  for (const entry of entries.filter(candidate => candidate.isDirectory())) {
    if (await readFile(path.join(examples, entry.name, "prove.sh")).then(() => true, () => false)) proofs.push(entry.name);
  }
  assert.deepEqual(Object.keys(NEEDS).sort(), proofs.sort(), "each prove.sh has its tool list here");
  const listed = Object.fromEntries(Object.entries(NEEDS).map(([type, tools]) => [type, tools.filter(tool => tool !== "node").sort()]));
  assert.deepEqual(await runAllNeeds(), listed, "run-all.sh skips each proof for the same tools");
  for (const type of proofs) {
    const scripts = await proofScripts(type);
    for (const tool of HELPER_TOOLS) {
      if (new RegExp(`(^|[\\s(|;&])${tool}\\s`, "mu").test(scripts)) {
        assert.ok(NEEDS[type].includes(tool), `${type}'s proof runs ${tool}, which its tool list does not name`);
      }
    }
  }
});

for (const [type, tools] of Object.entries(NEEDS)) {
  const through = type === "custom-cmake" ? "its project-declared script" : "Vibe64's adapter";
  test(`${type}: the example proof puts a connected checkout in effect through ${through}`, { timeout: 1_200_000 }, async t => {
    if (process.env.VIBE64_CONNECTED_TOOLCHAIN_PROOFS !== "1") {
      t.skip("runs in the toolchain proof run, which no declared run (no workflow, no verification part) gives: run `npm run test:connected-proofs` in public/ on a machine with the toolchains");
      return;
    }
    const missing = [];
    for (const tool of tools) if (!(await onPath(tool))) missing.push(tool);
    if (missing.length) {
      t.skip(`needs ${missing.join(", ")} on PATH`);
      return;
    }
    if (PROBES[type] && !(await exec("sh", ["-c", PROBES[type].check]).then(() => true, () => false))) {
      t.skip(`needs ${PROBES[type].needs}`);
      return;
    }
    const started = Date.now();
    const { stdout } = await exec("bash", [path.join(examples, type, "prove.sh")], { timeout: 1_200_000, maxBuffer: 64 * 1024 * 1024 })
      .catch(error => assert.fail(`${type} proof failed:\n${String(error.stdout || "").slice(-4000)}\n${String(error.stderr || "").slice(-4000)}`));
    t.diagnostic(`${type} proof took ${Math.round((Date.now() - started) / 1000)} s`);
    assert.match(stdout, new RegExp(`PASS ${type}`, "u"));
  });
}
