import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { readDeclaredFiles } from "../../packages/vibe64-training/src/server/codeAuthorship.js";
import { swapFolderBeforeOpening } from "./swapBeforeOpening.js";

// A code step's declared files are read from the learner's live practice
// project, which the learner's session can change. Each is read as itself:
// never through a link, and never through a folder swapped for a link after
// the checks, so no file outside the project (the editor's own state) is
// hashed or recorded as the learner's work.
async function withPractice(callback) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "vibe64-declared-")));
  try {
    const source = path.join(base, "source");
    const outside = path.join(base, "editor-private");
    await mkdir(path.join(source, "src"), { recursive: true });
    await mkdir(outside);
    await writeFile(path.join(source, "src", "app.js"), "export const mine = true;\n");
    await writeFile(path.join(outside, "app.js"), "SECRET editor key\n");
    return await callback({ base, source, outside });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("a declared file is read from the practice project", async () => {
  await withPractice(async ({ source }) => {
    const [file] = await readDeclaredFiles(source, ["src/app.js"]);
    assert.equal(file.path, "src/app.js");
    assert.equal(file.bytes.toString("utf8"), "export const mine = true;\n");
  });
});

test("a declared file or folder that is a link is refused", async () => {
  await withPractice(async ({ source, outside }) => {
    await symlink(path.join(outside, "app.js"), path.join(source, "src", "linked.js"));
    await symlink(outside, path.join(source, "out"));
    for (const file of ["src/linked.js", "out/app.js"]) {
      await assert.rejects(readDeclaredFiles(source, [file]), { code: "VIBE64_TRAINING_CODE_FILE_UNSAFE" });
    }
  });
});

test("a folder swapped for a link after the checks does not steer the read outside the project", async (t) => {
  await withPractice(async ({ base, source, outside }) => {
    const swapped = swapFolderBeforeOpening(t, {
      name: "app.js", folder: path.join(source, "src"), target: outside, aside: path.join(base, "src-aside")
    });
    const files = await readDeclaredFiles(source, ["src/app.js"]).catch((error) => {
      assert.equal(error.code, "VIBE64_TRAINING_CODE_FILE_UNSAFE");
      return [];
    });
    assert.equal(swapped(), true);
    for (const file of files) assert.doesNotMatch(file.bytes.toString("utf8"), /SECRET/u);
  });
});
