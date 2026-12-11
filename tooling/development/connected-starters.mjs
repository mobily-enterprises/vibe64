// The JSKIT starters, vibe64-dev/seed-jskit, are a custom connection of public Vibe64 (vibe64.connections.json): one
// folder per starter on its main, which Genesis's catalogue copies into each new JSKIT project. Nothing of Vibe64 runs
// them; Vibe64 copies, updates and saves them with the session, so once public's JSKIT pins move, a session of this
// repository moves the starters' to them (`npm run jskit:update` in each folder; AGENTS.md, **Who moves JSKIT pins**).
// Prepare has nothing to make. Verify fails when a starter pins another JSKIT catalog than this repository, so a
// starter left behind is seen before Save.
//
// Vibe64 runs it as: node connected-starters.mjs --phase <prepare|verify> --source-root <the copy> --project-root
// <this repository> --sources-file <file> --repository <url>.
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

const CATALOG = "@jskit-ai/jskit-catalog";

/** The JSKIT catalog a package.json pins, or "" when it pins none. @param {string} file */
async function catalogPin(file) {
  const manifest = JSON.parse(await readFile(file, "utf8"));
  return String(manifest.devDependencies?.[CATALOG] || manifest.dependencies?.[CATALOG] || "");
}

/**
 * The starters whose JSKIT catalog differs from this repository's, as lines naming each and its pin.
 * @param {{ sourceRoot: string, projectRoot: string }} roots the connected copy and this repository's checkout
 */
export async function startersBehind({ sourceRoot, projectRoot }) {
  const own = await catalogPin(path.join(projectRoot, "package.json"));
  if (!own) throw new Error(`${projectRoot}/package.json pins no ${CATALOG}.`);
  const folders = (await readdir(sourceRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort();
  const starters = [];
  for (const folder of folders) {
    const file = path.join(sourceRoot, folder, "package.json");
    let pin;
    try {
      pin = await catalogPin(file);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    starters.push({ folder, pin });
  }
  if (starters.length === 0) throw new Error(`${sourceRoot} holds no starter folder with a package.json.`);
  return {
    own,
    starters: starters.map(({ folder }) => folder),
    behind: starters.filter(({ pin }) => pin !== own).map(({ folder, pin }) => `${folder} pins ${pin || "no catalog"}`)
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      phase: { type: "string" },
      "source-root": { type: "string" },
      "project-root": { type: "string" },
      "sources-file": { type: "string" },
      repository: { type: "string" }
    }
  });
  if (values.phase === "prepare") {
    console.log("The JSKIT starters need nothing prepared: Vibe64 never runs them.");
    return;
  }
  if (values.phase !== "verify" || !values["source-root"] || !values["project-root"]) {
    throw new Error("Usage: connected-starters.mjs --phase <prepare|verify> --source-root <copy> --project-root <checkout> ...");
  }
  const { own, starters, behind } = await startersBehind({ sourceRoot: values["source-root"], projectRoot: values["project-root"] });
  if (behind.length) {
    throw new Error(`Vibe64 pins JSKIT catalog ${own}, but ${behind.join(", ")}. Run \`npm run jskit:update\` in each ` +
      "starter's folder of the connected copy, then check again.");
  }
  console.log(`The JSKIT starters (${starters.join(", ")}) pin JSKIT catalog ${own}, as Vibe64 does.`);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
