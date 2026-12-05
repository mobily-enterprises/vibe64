// The check of the services a release uses outside mobilynet (sources.js `outside`), from where the app runs: mobilynet
// runs a release's task once, after its build passed and before any instance starts, on a temporary instance of the new
// release with the service's settings, links and secrets (its release tasks, docs/colleague-usage/app-services.md), so
// the check reads exactly what the app will: each outside resource's settings by the names genesis/stack.md binds,
// which the person's Production secrets give. Vibe64 never holds those values; the check runs where they are.
//
// The release carries the engine's probe (probe.js, run by probeRunner.js from stdin: PROBE_RUNNER_FILES) under
// vibe64-app/probe/, with a package.json saying it is an ES module, and `outside.mjs`, which reads each outside
// resource's values from the environment, asks the runner over stdin (never the command line), prints one line per
// resource, `vibe64-probe {"resource","ok","reason","words"}` (words that name no credential), and exits 1 when any
// failed. Node runs it: the release requires mobilynet's Node package whatever the app runs on. The release declares it
// as its `probe` task, and its migrate task, when it has one, runs the check first, so the migrations never run on a
// release whose outside service fails. A task that fails fails the refresh with nothing rolled out (the version before
// keeps serving), and the Deploy reads the check's lines from that task's instance's logs (probeLinesOf).

import { readFileSync } from "node:fs";

import { PROBE_RUNNER_FILES } from "../../probe.js";
import { PROBE_TASK } from "../../sources.js";

const PROBE_FOLDER = "vibe64-app/probe";
const PROBE_SCRIPT = "vibe64-app/probe.sh";
// The prefix of each line the check prints, which the Deploy reads back from the task's logs.
const PROBE_LINE = "vibe64-probe ";
// The Node package the release requires for the check, as the node26 runtime pack names it.
const PROBE_NODE_PACKAGE = "nodejs_26";
// How long the check gives one service, under the 280 seconds mobilynet gives a release task.
const PROBE_TIMEOUT_MS = 30_000;

/** The runner's files as the release carries them, each read from this package. */
function runnerFiles() {
  return Object.fromEntries(PROBE_RUNNER_FILES.map((file) => [`${PROBE_FOLDER}/${file}`, readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")]));
}

/** outside.mjs for these resources: their kinds and the settings each binding reads, never a value. */
function outsideScript(outside) {
  const resources = outside.map(({ id, kind, bindings }) => ({ id, kind, bindings }));
  return [
    "// Made by Vibe64: checks each service this release uses outside mobilynet, from where the app runs, before the app",
    "// uses it. Its values are the app's own settings; it prints whether each answered, never a value.",
    "import { spawnSync } from \"node:child_process\";",
    "import path from \"node:path\";",
    "import { fileURLToPath } from \"node:url\";",
    "",
    `const RESOURCES = ${JSON.stringify(resources)};`,
    "const runner = path.join(path.dirname(fileURLToPath(import.meta.url)), \"probeRunner.js\");",
    "let failed = 0;",
    "for (const resource of RESOURCES) {",
    "  const values = Object.fromEntries(Object.entries(resource.bindings).filter(([, name]) => typeof process.env[name] === \"string\")",
    "    .map(([semantic, name]) => [semantic, process.env[name]]));",
    `  const ran = spawnSync(process.execPath, [runner], { input: JSON.stringify({ kind: resource.kind, values, timeoutMs: ${PROBE_TIMEOUT_MS} }), encoding: "utf8", timeout: ${PROBE_TIMEOUT_MS + 5000} });`,
    "  let answer = null;",
    "  try {",
    "    answer = JSON.parse(String(ran.stdout || \"\").trim().split(\"\\n\").pop());",
    "  } catch {",
    "    answer = null;",
    "  }",
    "  if (!answer || typeof answer.ok !== \"boolean\") answer = { ok: false, reason: \"invalid\", words: \"The check gave no answer.\" };",
    `  process.stdout.write(\`${PROBE_LINE}\${JSON.stringify({ resource: resource.id, ok: answer.ok, reason: answer.reason ?? null, words: String(answer.words ?? "") })}\\n\`);`,
    "  if (!answer.ok) failed += 1;",
    "}",
    "process.exitCode = failed > 0 ? 1 : 0;",
    ""
  ].join("\n");
}

/**
 * What a release adds to check its outside resources: the scripts by their paths in the release, and the declaration
 * with the `probe` task, Node among its packages and its migrate task (when it has one) running the check first, the
 * migrate command kept in a script of its own (`migrateScript`, one per build). Answers the declaration as it is when
 * nothing is outside.
 * @param {any} declaration a build's declaration @param {Array<{ id: string, kind: string, bindings: Record<string, string> }>} outside
 * @param {string} migrateScript where the checked migrate script goes
 * @returns {{ declaration: any, scripts: Record<string, string> }}
 */
function withProbeTask(declaration, outside, migrateScript) {
  if (outside.length === 0) return { declaration, scripts: {} };
  const scripts = {
    ...runnerFiles(),
    [`${PROBE_FOLDER}/package.json`]: `${JSON.stringify({ type: "module" })}\n`,
    [`${PROBE_FOLDER}/outside.mjs`]: outsideScript(outside),
    [PROBE_SCRIPT]: [
      "#!/usr/bin/env bash",
      "# Made by Vibe64: the release's probe task, run once by a Deploy on a temporary instance of the new release, before any",
      "# of its instances starts, with the app's settings: it checks each service the app uses outside mobilynet.",
      "set -euo pipefail",
      `exec node ${PROBE_FOLDER}/outside.mjs`,
      ""
    ].join("\n")
  };
  const tasks = { ...declaration.tasks, [PROBE_TASK]: { command: `bash ${PROBE_SCRIPT}` } };
  if (declaration.tasks?.migrate) {
    scripts[migrateScript] = [
      "#!/usr/bin/env bash",
      "# Made by Vibe64: the release's migrate task, which checks each service the app uses outside mobilynet first, so the",
      "# migrations never run on a release whose outside service fails.",
      "set -euo pipefail",
      `bash ${PROBE_SCRIPT}`,
      `exec ${declaration.tasks.migrate.command}`,
      ""
    ].join("\n");
    tasks.migrate = { command: `bash ${migrateScript}` };
  }
  const requiredPackages = [...new Set([...(declaration.requiredPackages ?? []), PROBE_NODE_PACKAGE])];
  return { declaration: { ...declaration, requiredPackages, tasks }, scripts };
}

/**
 * The check's answers in a task's log lines, by resource: `[{ resource, ok, reason, words }]`, one line each, the last
 * of a resource winning; lines that aren't the check's are left out.
 * @param {ReadonlyArray<string>} lines
 */
function probeLinesOf(lines) {
  const found = new Map();
  for (const line of lines) {
    const at = String(line).indexOf(PROBE_LINE);
    if (at < 0) continue;
    try {
      const answer = JSON.parse(String(line).slice(at + PROBE_LINE.length));
      if (typeof answer?.resource === "string" && typeof answer.ok === "boolean") {
        found.set(answer.resource, { resource: answer.resource, ok: answer.ok, reason: answer.reason ?? null, words: String(answer.words ?? "") });
      }
    } catch {
      // Not the check's line.
    }
  }
  return [...found.values()];
}

export { PROBE_LINE, PROBE_NODE_PACKAGE, PROBE_SCRIPT, PROBE_TASK, probeLinesOf, withProbeTask };
