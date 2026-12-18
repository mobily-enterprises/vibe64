import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CLIENT_BUILD_META_NAME } from "@jskit-ai/kernel/shared/support/clientBuild";

// The client build's id, JSKIT's digest of the built page, decides whether an open editor says "Vibe64 was updated",
// so it follows the source alone. The copies below build with their packages linked from outside each copy, as a
// composition links them, which is where a build's directory could reach its output. Each build reads only this
// test's own snapshot, taken once: the copies are clones of one copy of the app, and the packages they link to are one
// copy beside them. Built from the live public/ tree, which the suite's other files run beside, two builds of the same
// source once differed (Online Verify 50304462006: 5eed9901e8e569d5 / 99dfda63e916b699).
const run = promisify(execFile);
const sourceRoot = fileURLToPath(new URL("../../", import.meta.url));
const NOT_BUILT_FROM = new Set(["node_modules", "dist", ".git", "tests"]);
const BUILD_ID = new RegExp(`<meta name="${CLIENT_BUILD_META_NAME}" content="([0-9a-f]+)"`, "u");

/**
 * The packages the copies link to, copied once into `shared` beside them: shared/packages, and shared/node_modules,
 * whose @local entries lead there and whose other entries are the installed dependencies.
 * @param {string} shared
 */
async function sharePackages(shared) {
  await cp(path.join(sourceRoot, "packages"), path.join(shared, "packages"), { recursive: true });
  const modules = path.join(shared, "node_modules");
  await mkdir(path.join(modules, "@local"), { recursive: true });
  await Promise.all([
    ...(await readdir(path.join(sourceRoot, "node_modules"))).filter((name) => name !== "@local")
      .map((name) => symlink(path.join(sourceRoot, "node_modules", name), path.join(modules, name))),
    ...(await readdir(path.join(sourceRoot, "node_modules", "@local")))
      .map((name) => symlink(path.join(shared, "packages", name), path.join(modules, "@local", name)))
  ]);
  return modules;
}

/**
 * A copy of `from` at `appRoot`, its node_modules a link to `modules`.
 * @param {string} from
 * @param {string} appRoot
 * @param {string} modules
 */
async function copyApp(from, appRoot, modules) {
  await cp(from, appRoot, {
    recursive: true,
    filter: (source) => !NOT_BUILT_FROM.has(path.relative(from, source))
  });
  await symlink(modules, path.join(appRoot, "node_modules"));
}

/**
 * Builds the client at `appRoot` and returns the id its page names.
 * @param {string} appRoot
 */
async function buildId(appRoot) {
  const vite = path.join(sourceRoot, "node_modules", "vite", "bin", "vite.js");
  await run(process.execPath, [vite, "build", "--logLevel", "error"], {
    cwd: appRoot,
    maxBuffer: 16 * 1024 * 1024,
    timeout: 240_000
  });
  const id = BUILD_ID.exec(await readFile(path.join(appRoot, "dist", "index.html"), "utf8"))?.[1];
  assert.ok(id, `the page built at ${appRoot} names its client build`);
  return id;
}

// What two builds differ by: each built file one has and the other lacks, and each whose content differs once every
// file name's hash is set aside, with the first stretch where it differs.
async function builtDifference(first, second) {
  const HASHED = /-[\w-]{8}(\.\w+)/gu;
  const files = async (appRoot) => {
    const folder = path.join(appRoot, "dist", "assets");
    const names = await readdir(folder);
    // Rolldown names several chunks alike (pages-….js), told apart by their hash alone: each name's are kept sorted.
    const byName = new Map();
    for (const name of names) {
      const text = (await readFile(path.join(folder, name), "utf8")).replace(HASHED, "$1");
      const stem = name.replace(HASHED, "$1");
      byName.set(stem, [...(byName.get(stem) || []), text].sort());
    }
    return new Map([...byName].map(([stem, texts]) => [stem, texts.join("\n\u0000\n")]));
  };
  const [a, b] = await Promise.all([files(first), files(second)]);
  const differences = [];
  for (const stem of new Set([...a.keys(), ...b.keys()])) {
    const [textA, textB] = [a.get(stem), b.get(stem)];
    if (textA === textB) continue;
    if (textA === undefined || textB === undefined) {
      differences.push(`${stem} only in ${textA === undefined ? second : first}`);
      continue;
    }
    let at = 0;
    while (textA[at] === textB[at]) at += 1;
    differences.push(`${stem}: ${JSON.stringify(textA.slice(Math.max(0, at - 80), at + 160))} / ` +
      JSON.stringify(textB.slice(Math.max(0, at - 80), at + 160)));
  }
  return differences.join("\n");
}

test("the same source builds to one client build id in any directory, and a one-line change to another", { timeout: 300_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-client-build-id-"));
  try {
    const near = path.join(root, "near");
    const far = path.join(root, "a", "b", "c", "far");
    const changed = path.join(root, "changed");
    const modules = await sharePackages(path.join(root, "shared"));
    await copyApp(sourceRoot, near, modules);
    await Promise.all([copyApp(near, far, modules), copyApp(near, changed, modules)]);
    const entry = path.join(changed, "src", "main.js");
    await writeFile(entry, `${await readFile(entry, "utf8")}\nglobalThis.vibe64ClientBuildProbe = true;\n`);

    const [nearId, farId, changedId] = await Promise.all([buildId(near), buildId(far), buildId(changed)]);

    assert.equal(farId, nearId, farId === nearId ? "" : await builtDifference(near, far));
    assert.notEqual(changedId, nearId);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
