import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  __testables,
  ARCHITECTURE_PREVIEW_LOCATOR_MAX_BYTES,
  readArchitecturePreviewLocator,
  vibe64ArchitectureInspection
} from "../../packages/vibe64-genesis/src/server/architectureInspection.js";

const { parseVibe64ArchitectureInspectionLines } = __testables;

const RECIPE = Object.freeze([
  "### Inspector `vue`: Routes and calls",
  "- Runtime: `nodejs`",
  "- Directory: `.`",
  "- Command: `node` `inspect.mjs`"
]);

function inspector(...fields) {
  return parseVibe64ArchitectureInspectionLines([...RECIPE, ...fields])[0];
}

function invalid(fields, message) {
  assert.throws(() => inspector(...fields), (error) => {
    assert.equal(error.code, "VIBE64_ARCHITECTURE_INSPECTION_INVALID");
    assert.match(error.message, message);
    return true;
  });
}

async function withSource(operation) {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-preview-locator-"));
  try {
    const sourceRoot = path.join(root, "source");
    await mkdir(path.join(sourceRoot, "node_modules", "@scope", "inspector", "src"), { recursive: true });
    await operation({ root, sourceRoot });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

test("a missing entry is named by its label with its form and the inspector's heading line, never by a code key", () => {
  const missing = (lines, pattern, line) => assert.throws(() => parseVibe64ArchitectureInspectionLines(lines), (error) => {
    assert.equal(error.code, "VIBE64_ARCHITECTURE_INSPECTION_INVALID");
    assert.match(error.message, pattern);
    assert.doesNotMatch(error.message, /\bargv\b|runtimeRequirements|maxBuffer/u);
    assert.equal(error.details.line, line);
    return true;
  });
  missing(RECIPE.filter((line) => !line.startsWith("- Command:")).concat("- Timeout seconds: `1`", "- Max output bytes: `1`"),
    /Inspector vue is missing its Command entry: - Command: `command` `argument`\.\.\./u, 1);
});

test("an inspector's runtime the Stack does not select is named with the inspector", () => {
  const section = { status: "ready", stackHash: "h", components: ["python"], lines: [...RECIPE, "- Timeout seconds: `1`", "- Max output bytes: `1`"] };
  assert.throws(() => vibe64ArchitectureInspection(section), (error) => {
    assert.equal(error.code, "VIBE64_ARCHITECTURE_INSPECTION_INVALID");
    assert.match(error.message, /Inspector `vue` needs runtime `nodejs`, which the Stack does not select\./u);
    return true;
  });
  assert.equal(vibe64ArchitectureInspection({ ...section, components: ["nodejs"] }).inspectors.length, 1);
});

test("a malformed Inspector heading is refused with the heading form", () => {
  invalid(["### Inspector vue: Other"], /Unknown Inspector heading: ### Inspector vue: Other\. Use ### Inspector `id`: Label\./u);
});

test("inspection limits reach 120 seconds and 64 MiB of output, and no further", () => {
  const largest = inspector("- Timeout seconds: `120`", "- Max output bytes: `67108864`");
  assert.equal(largest.timeout, 120_000);
  assert.equal(largest.maxBuffer, 67_108_864);
  invalid(["- Timeout seconds: `121`", "- Max output bytes: `1`"], /Timeout seconds must be from 1 to 120\./u);
  invalid(["- Timeout seconds: `1`", "- Max output bytes: `67108865`"], /Max output bytes must be from 1 to 67108864\./u);
  invalid(["- Timeout seconds: `0`", "- Max output bytes: `1`"], /Timeout seconds must be from 1 to 120\./u);
});

test("a Preview locator is an optional project-relative .js path", () => {
  const limits = ["- Timeout seconds: `90`", "- Max output bytes: `33554432`"];
  assert.equal(inspector(...limits).previewLocator, undefined);
  assert.equal(
    inspector(...limits, "- Preview locator: `node_modules/@scope/inspector/src/previewLocator.js`").previewLocator,
    "node_modules/@scope/inspector/src/previewLocator.js"
  );
  for (const value of ["../locator.js", "/abs/locator.js", "src/../locator.js", "src//locator.js"]) {
    invalid([...limits, `- Preview locator: \`${value}\``], /Preview locator must be a canonical project-relative path\./u);
  }
  for (const value of ["src/locator.mjs", "src/locator.ts", "src/locator.JS", "src/locator"]) {
    invalid([...limits, `- Preview locator: \`${value}\``], /Preview locator must name a \.js file\./u);
  }
  invalid([...limits, "- Preview locator: `a.js` `b.js`"], /Preview locator must contain exactly 1 backticked value\./u);
  invalid([...limits, "- Preview locator: `a.js`", "- Preview locator: `b.js`"], /Duplicate Preview locator\./u);
});

function rejectsLocator(sourceRoot) {
  return async (value, message) => assert.rejects(readArchitecturePreviewLocator(sourceRoot, value), (error) => {
    assert.equal(error.code, "VIBE64_ARCHITECTURE_INSPECTION_INVALID");
    assert.match(error.message, message);
    return true;
  });
}

test("a Preview locator file is a regular file of at most 64 KiB inside the source, reached without symlinks", async () => {
  await withSource(async ({ root, sourceRoot }) => {
    const locator = "node_modules/@scope/inspector/src/previewLocator.js";
    await writeFile(path.join(sourceRoot, locator), "export default () => null;\n");
    assert.deepEqual(await readArchitecturePreviewLocator(sourceRoot, locator), {
      path: locator,
      source: "export default () => null;\n"
    });
    const rejects = rejectsLocator(sourceRoot);

    await writeFile(path.join(sourceRoot, "largest.js"), "x".repeat(ARCHITECTURE_PREVIEW_LOCATOR_MAX_BYTES));
    assert.equal((await readArchitecturePreviewLocator(sourceRoot, "largest.js")).source.length, 65_536);
    await writeFile(path.join(sourceRoot, "large.js"), "x".repeat(ARCHITECTURE_PREVIEW_LOCATOR_MAX_BYTES + 1));
    await rejects("large.js", /must be at most 65536 bytes/u);

    await rejects("missing.js", /`missing\.js` is not a file in this project/u);
    await mkdir(path.join(sourceRoot, "folder.js"));
    await rejects("folder.js", /`folder\.js` must be a regular file/u);

    await writeFile(path.join(root, "outside.js"), "secret");
    await symlink(path.join(root, "outside.js"), path.join(sourceRoot, "linked.js"));
    await rejects("linked.js", /`linked\.js` must not be or pass through a symlink/u);

    await rejects("../outside.js", /Preview locator must be a canonical project-relative path\./u);
    await rejects("src/locator.mjs", /Preview locator must name a \.js file\./u);
  });
});

// 24 Dec 2026, security pass: the locator's size was taken, then the file read to its end, so one the session grew in
// between was read whole, however large. Here the size taken says the file is small, as it was a moment before.
test("a Preview locator grown after its size was taken is refused, read no further than one byte past the limit", async () => {
  await withSource(async ({ sourceRoot }) => {
    await writeFile(path.join(sourceRoot, "grown.js"), "x".repeat(4 * ARCHITECTURE_PREVIEW_LOCATOR_MAX_BYTES));
    const probe = await open(path.join(sourceRoot, "grown.js"));
    const FileHandle = Object.getPrototypeOf(probe);
    await probe.close();
    const { stat, read, readFile } = FileHandle;
    let bytesRead = 0;
    FileHandle.stat = async function smallStat(...args) {
      return Object.assign(await stat.apply(this, args), { size: 16 });
    };
    FileHandle.read = async function countedRead(...args) {
      const result = await read.apply(this, args);
      bytesRead += result.bytesRead;
      return result;
    };
    FileHandle.readFile = async function countedReadFile(...args) {
      const result = await readFile.apply(this, args);
      bytesRead += Buffer.byteLength(result);
      return result;
    };
    try {
      await rejectsLocator(sourceRoot)("grown.js", /must be at most 65536 bytes/u);
    } finally {
      Object.assign(FileHandle, { stat, read, readFile });
    }
    assert.ok(bytesRead <= ARCHITECTURE_PREVIEW_LOCATOR_MAX_BYTES + 1, `read ${bytesRead} bytes`);
  });
});

// The session can write its source, node_modules included: a package link
// naming a folder outside the source and the connected copies beside it (the
// editor's own state, another project) must not get the editor to read and
// serve a .js file there.
test("a Preview locator's linked package folder outside the source and its connected copies is not read", async () => {
  await withSource(async ({ root, sourceRoot }) => {
    const outside = path.join(root, "editor-private", "inspector");
    await mkdir(path.join(outside, "src"), { recursive: true });
    await writeFile(path.join(outside, "src", "previewLocator.js"), "SECRET editor key\n");
    await mkdir(path.join(sourceRoot, "node_modules", "@linked"), { recursive: true });
    await symlink(outside, path.join(sourceRoot, "node_modules", "@linked", "inspector"));
    const read = readArchitecturePreviewLocator(sourceRoot, "node_modules/@linked/inspector/src/previewLocator.js");
    await assert.rejects(read.then((locator) => assert.fail(`read ${JSON.stringify(locator)}`)), (error) => {
      assert.doesNotMatch(error.message, /SECRET/u);
      assert.match(error.message, /links a package outside this project and its connected copies/u);
      return true;
    });
  });
});

test("a Preview locator may pass one linked package folder, as node resolution does, and no other symlink", async () => {
  await withSource(async ({ root, sourceRoot }) => {
    // A connected checkout outside the project, linked in as a package.
    const connected = path.join(root, "connected", "inspector");
    await mkdir(path.join(connected, "src"), { recursive: true });
    await writeFile(path.join(connected, "src", "previewLocator.js"), "export default () => 'linked';\n");
    await mkdir(path.join(sourceRoot, "node_modules", "@linked"), { recursive: true });
    await symlink(connected, path.join(sourceRoot, "node_modules", "@linked", "inspector"));
    await symlink(connected, path.join(sourceRoot, "node_modules", "plain-inspector"));
    for (const locator of ["node_modules/@linked/inspector/src/previewLocator.js", "node_modules/plain-inspector/src/previewLocator.js"]) {
      assert.deepEqual(await readArchitecturePreviewLocator(sourceRoot, locator), { path: locator, source: "export default () => 'linked';\n" });
    }
    const rejects = rejectsLocator(sourceRoot);

    // No symlink below the linked package's real folder, even back into it.
    await symlink(path.join(connected, "src", "previewLocator.js"), path.join(connected, "src", "alias.js"));
    await rejects("node_modules/@linked/inspector/src/alias.js", /must not be or pass through a symlink/u);
    await symlink(path.join(connected, "src"), path.join(connected, "lib"));
    await rejects("node_modules/@linked/inspector/lib/previewLocator.js", /must not be or pass through a symlink/u);
    await mkdir(path.join(connected, "node_modules"));
    await symlink(connected, path.join(connected, "node_modules", "nested"));
    await rejects("node_modules/@linked/inspector/node_modules/nested/src/previewLocator.js", /must not be or pass through a symlink/u);

    // Links anywhere but a package folder stay refused.
    await symlink(path.join(connected, "src"), path.join(sourceRoot, "vendor"));
    await rejects("vendor/previewLocator.js", /must not be or pass through a symlink/u);
    await symlink(path.join(sourceRoot, "node_modules", "@scope"), path.join(sourceRoot, "node_modules", "@aliased"));
    await rejects("node_modules/@aliased/inspector/src/previewLocator.js", /must not be or pass through a symlink/u);
    await writeFile(path.join(root, "package.js"), "secret");
    await symlink(path.join(root, "package.js"), path.join(sourceRoot, "node_modules", "file-package"));
    await rejects("node_modules/file-package/index.js", /links a package that is not a folder/u);

    // A path cannot climb out of the linked package with `..`.
    await rejects("node_modules/@linked/inspector/../../../outside.js", /Preview locator must be a canonical project-relative path\./u);
    await rejects("node_modules/@linked/inspector/src/missing.js", /is not a file in this project/u);
  });
});
