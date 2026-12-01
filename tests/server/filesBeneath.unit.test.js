import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  isBeneathRefusal,
  openFileBeneath,
  readdirBeneath,
  readFileBeneath,
  realPathBeneath,
  statBeneath,
  withFolderBeneath
} from "@local/vibe64-execution/server/filesBeneath";

// A root a session can change, with a secret beside it that the session must
// not get the editor to read: in-root links are followed, out-of-root ones are
// refused, and nothing outside the root is opened.
async function withRoot(callback) {
  const base = await mkdtemp(path.join(tmpdir(), "vibe64-beneath-"));
  try {
    const root = path.join(base, "root");
    const outside = path.join(base, "private");
    await mkdir(path.join(root, "src", "deep"), { recursive: true });
    await mkdir(outside);
    await writeFile(path.join(root, "src", "app.js"), "inside");
    await writeFile(path.join(root, "src", "deep", "note.md"), "deep inside");
    await writeFile(path.join(outside, "editor.key"), "SECRET");
    return await callback({ base, root, outside });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

for (const platform of ["linux", "darwin"]) {
  const options = { platform, area: "the session source" };

  test(`${platform}: ordinary files and folders below the root read as before`, async () => {
    await withRoot(async ({ root }) => {
      assert.equal(await readFileBeneath(root, "src/app.js", { ...options, encoding: "utf8" }), "inside");
      assert.equal(await readFileBeneath(root, "./src//deep/note.md", { ...options, encoding: "utf8" }), "deep inside");
      assert.deepEqual((await readdirBeneath(root, "src", options)).sort(), ["app.js", "deep"]);
      assert.equal((await statBeneath(root, "src/deep", options)).isDirectory(), true);
      assert.equal(await realPathBeneath(root, "src/app.js", options), path.join(root, "src", "app.js"));
      const { handle, realPath } = await openFileBeneath(root, "src/app.js", options);
      try {
        assert.equal(realPath, path.join(root, "src", "app.js"));
        assert.equal(await handle.readFile("utf8"), "inside");
      } finally {
        await handle.close();
      }
    });
  });

  test(`${platform}: links that stay below the root are followed`, async () => {
    await withRoot(async ({ root }) => {
      await symlink("app.js", path.join(root, "src", "alias.js"));
      await symlink("../src/deep", path.join(root, "src", "deep-link"));
      await symlink(path.join(root, "src", "deep", "note.md"), path.join(root, "absolute-note.md"));
      assert.equal(await readFileBeneath(root, "src/alias.js", { ...options, encoding: "utf8" }), "inside");
      assert.equal(await readFileBeneath(root, "src/deep-link/note.md", { ...options, encoding: "utf8" }), "deep inside");
      assert.equal(await readFileBeneath(root, "absolute-note.md", { ...options, encoding: "utf8" }), "deep inside");
      assert.deepEqual(await readdirBeneath(root, "src/deep-link", options), ["note.md"]);
      assert.equal(await realPathBeneath(root, "src/alias.js", options), path.join(root, "src", "app.js"));
    });
  });

  test(`${platform}: a link out of the root is refused by every reader, naming the path`, async () => {
    await withRoot(async ({ root, outside }) => {
      await symlink(path.join(outside, "editor.key"), path.join(root, "src", "key.txt"));
      await symlink("../../private", path.join(root, "src", "private-dir"));
      await symlink(outside, path.join(root, "absolute-dir"));
      await symlink("hop2", path.join(root, "hop1"));
      await symlink("../private/editor.key", path.join(root, "hop2"));
      const attempts = [
        () => readFileBeneath(root, "src/key.txt", options),
        () => readFileBeneath(root, "src/private-dir/editor.key", options),
        () => readFileBeneath(root, "absolute-dir/editor.key", options),
        () => readFileBeneath(root, "hop1", options),
        () => readFileBeneath(root, "../private/editor.key", options),
        () => openFileBeneath(root, "src/private-dir/editor.key", options),
        () => readdirBeneath(root, "src/private-dir", options),
        () => withFolderBeneath(root, "absolute-dir", async () => "listed", options),
        () => statBeneath(root, "src/key.txt", options),
        () => realPathBeneath(root, "absolute-dir/editor.key", options)
      ];
      for (const attempt of attempts) {
        await assert.rejects(attempt, (error) => {
          assert.equal(error.code, "vibe64_path_outside_root");
          assert.equal(error.status, 403);
          assert.equal(isBeneathRefusal(error), true);
          assert.match(error.message, /outside the session source/u);
          assert.doesNotMatch(error.message, /SECRET/u);
          return true;
        });
      }
    });
  });

  test(`${platform}: links: "none" refuses every link, even one that stays inside`, async () => {
    await withRoot(async ({ root }) => {
      await symlink("app.js", path.join(root, "src", "alias.js"));
      await symlink("deep", path.join(root, "src", "deep-link"));
      for (const relativePath of ["src/alias.js", "src/deep-link/note.md"]) {
        await assert.rejects(readFileBeneath(root, relativePath, { ...options, links: "none" }), { code: "vibe64_path_link" });
      }
      assert.equal(await readFileBeneath(root, "src/app.js", { ...options, links: "none", encoding: "utf8" }), "inside");
    });
  });

  test(`${platform}: a root that is itself a link is refused`, async () => {
    await withRoot(async ({ base, outside }) => {
      const linkedRoot = path.join(base, "linked-root");
      await symlink(outside, linkedRoot);
      await assert.rejects(readFileBeneath(linkedRoot, "editor.key", options), { code: "vibe64_path_root_link" });
      await assert.rejects(readdirBeneath(linkedRoot, "", options), { code: "vibe64_path_root_link" });
    });
  });

  test(`${platform}: missing paths keep their system codes`, async () => {
    await withRoot(async ({ root }) => {
      await assert.rejects(readFileBeneath(root, "src/missing.js", options), { code: "ENOENT" });
      await assert.rejects(readFileBeneath(root, "src/app.js/below", options), (error) => ["ENOTDIR", "ENOENT"].includes(error.code));
    });
  });
}

test("linux: a FIFO below the root is opened without waiting and is not read as a file", async (t) => {
  await withRoot(async ({ root }) => {
    try {
      execFileSync("mkfifo", [path.join(root, "src", "pipe")]);
    } catch {
      t.skip("mkfifo is not available");
      return;
    }
    await assert.rejects(readFileBeneath(root, "src/pipe", { platform: "linux" }), { code: "EISDIR" });
  });
});

test("linux: the root itself can be held open and listed", async () => {
  await withRoot(async ({ root }) => {
    const names = await withFolderBeneath(root, "", async ({ at, realPath }) => {
      assert.equal(realPath, root);
      return readdirBeneath(root, ".", { platform: "linux" }).then((entries) => [entries, at("src")]);
    }, { platform: "linux" });
    assert.deepEqual(names[0], ["src"]);
    assert.match(names[1], /^\/proc\/self\/fd\/\d+\/src$/u);
  });
});
