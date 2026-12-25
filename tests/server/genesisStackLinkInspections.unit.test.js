// Every Genesis inspection Vibe64 makes of a project reads that project's own Stack. The project is often a session's
// source (or a release's copy of it), which the session writes, and Genesis reads the Stack by its path, through any
// link: a genesis/stack.md, or a Stack customization, that is a link out of the project made every inspection (browser
// suites, test files, project services, Verification, the environment...) read the file it leads to, and Genesis's
// changes write there. Each is refused before Genesis reads anything (security pass, 24 Dec 2026).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  addGenesisStack,
  inspectGenesisEnvironment,
  inspectGenesisProjectFormat,
  inspectGenesisStackComponents,
  inspectGenesisVerification,
  inspectVibe64BrowserSuites,
  inspectVibe64ProjectServices,
  inspectVibe64TestFiles,
  listGenesisProjectTests
} from "../../packages/vibe64-genesis/src/server/index.js";

const stack = (component) => `# Stack\n\n## Stack packages\n- \`genesis-stack\`\n\n## Components\n- \`${component}\`\n`;
const customization = (id) => `# Stack customization: ${id}\n\n## Add\n\n### Guidance\n\nUse uv for every Python command.\n`;

async function projectBesideOutside(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-genesis-stack-link-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const projectRoot = path.join(root, "project");
  await mkdir(path.join(projectRoot, "genesis"), { recursive: true });
  const outside = path.join(root, "outside-stack.md");
  await writeFile(outside, stack("python"));
  return { root, projectRoot, outside, options: { projectRoot, environment: {}, rootMode: "directory" } };
}

// What every inspection is asked for; each must refuse the project, never answer from the file outside it.
const INSPECTIONS = Object.freeze({
  environment: inspectGenesisEnvironment,
  projectFormat: inspectGenesisProjectFormat,
  components: inspectGenesisStackComponents,
  verification: inspectGenesisVerification,
  browserSuites: inspectVibe64BrowserSuites,
  projectServices: inspectVibe64ProjectServices,
  testFiles: inspectVibe64TestFiles,
  projectTests: listGenesisProjectTests
});

async function refusals(options) {
  const answers = {};
  for (const [name, inspect] of Object.entries(INSPECTIONS)) {
    answers[name] = await inspect(options).then(
      (result) => `answered: ${JSON.stringify(result).slice(0, 160)}`,
      (error) => error?.code || `failed without a code: ${error?.message}`
    );
  }
  return answers;
}

test("a genesis/stack.md that links out of the project is refused by every inspection, which reads nothing outside", async (t) => {
  const { projectRoot, outside, options } = await projectBesideOutside(t);
  await symlink(outside, path.join(projectRoot, "genesis/stack.md"));

  const refused = Object.fromEntries(Object.keys(INSPECTIONS).map((name) => [name, "vibe64_path_outside_root"]));
  assert.deepEqual(await refusals(options), refused);

  // Genesis's changes are refused the same way: nothing is written to the file the link leads to.
  await assert.rejects(addGenesisStack({ projectRoot, pieces: ["nodejs"] }), { code: "vibe64_path_outside_root" });
  assert.equal(await readFile(outside, "utf8"), stack("python"));
});

test("a Stack customization that links out of the project is refused before Genesis reads it", async (t) => {
  const { root, projectRoot, options } = await projectBesideOutside(t);
  await writeFile(path.join(projectRoot, "genesis/stack.md"), stack("nodejs"));
  await mkdir(path.join(projectRoot, "genesis/stack"));
  const outsideCustomization = path.join(root, "outside-customization.md");
  await writeFile(outsideCustomization, customization("nodejs"));
  await symlink(outsideCustomization, path.join(projectRoot, "genesis/stack/nodejs.md"));
  await assert.rejects(inspectGenesisEnvironment(options), { code: "vibe64_path_outside_root" });

  // The same customization, the project's own file, is read.
  await rm(path.join(projectRoot, "genesis/stack/nodejs.md"));
  await writeFile(path.join(projectRoot, "genesis/stack/nodejs.md"), customization("nodejs"));
  assert.deepEqual((await inspectGenesisEnvironment(options)).components, ["nodejs"]);
});

test("a Stack past the size Vibe64 reads is refused, and the project's own Stack is inspected", async (t) => {
  const { projectRoot, options } = await projectBesideOutside(t);
  const stackPath = path.join(projectRoot, "genesis/stack.md");
  await writeFile(stackPath, `${stack("nodejs")}\n${"x".repeat(1024 * 1024)}\n`);
  await assert.rejects(inspectVibe64ProjectServices(options), { code: "EFBIG" });

  await writeFile(stackPath, stack("nodejs"));
  assert.equal((await inspectVibe64ProjectServices(options)).status, "unconfigured");
  assert.deepEqual((await inspectGenesisEnvironment(options)).components, ["nodejs"]);
});
