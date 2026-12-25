import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  isBeneathRefusal,
  lstatBeneath,
  mkdirBeneath,
  openFileBeneath,
  readdirBeneath,
  readFileBeneath,
  realPathBeneath,
  renameBeneath,
  rmBeneath,
  statBeneath,
  withFolderBeneath,
  writeFileBeneath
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

  test(`${platform}: a link to "." or "..", or a path ending in "..", names the folder it leads to, never the root`, async () => {
    await withRoot(async ({ root }) => {
      await symlink(".", path.join(root, "src", "here"));
      await symlink("..", path.join(root, "src", "deep", "up"));
      const src = await lstat(path.join(root, "src"));
      for (const relativePath of ["src/here", "src/deep/up", "src/deep/.."]) {
        assert.deepEqual((await readdirBeneath(root, relativePath, options)).sort(), ["app.js", "deep", "here"], relativePath);
        assert.equal((await statBeneath(root, relativePath, options)).ino, src.ino, relativePath);
        assert.equal(await realPathBeneath(root, relativePath, options), path.join(root, "src"), relativePath);
      }
      await writeFileBeneath(root, "src/here/x.txt", "beside app.js", { ...options, durable: false });
      await writeFileBeneath(root, "src/deep/up/y.txt", "beside app.js", { ...options, durable: false });
      assert.equal(await readFile(path.join(root, "src", "x.txt"), "utf8"), "beside app.js");
      assert.equal(await readFile(path.join(root, "src", "y.txt"), "utf8"), "beside app.js");
      assert.deepEqual(await readdir(root), ["src"], "nothing was written in the root");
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

// 24 Dec 2026, security pass: readFileBeneath took a file's size, then read it to its end, so a file the session grew
// in between was read whole, however large. Here the size taken says the file is small, as it was a moment before.
test("a file grown after its size was taken is refused past maxBytes, read no further than one byte past it", async () => {
  await withRoot(async ({ root }) => {
    const maxBytes = 1024;
    await writeFile(path.join(root, "src", "grown.json"), "x".repeat(64 * maxBytes));
    await writeFile(path.join(root, "src", "small.json"), "x".repeat(maxBytes));
    const probe = await fs.promises.open(path.join(root, "src", "grown.json"));
    const FileHandle = Object.getPrototypeOf(probe);
    await probe.close();
    const { stat, read, readFile: readWhole } = FileHandle;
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
      const result = await readWhole.apply(this, args);
      bytesRead += Buffer.byteLength(result);
      return result;
    };
    try {
      await assert.rejects(readFileBeneath(root, "src/grown.json", { maxBytes }), { code: "EFBIG" });
      assert.ok(bytesRead <= maxBytes + 1, `read ${bytesRead} bytes`);
      // A file of exactly the limit still reads whole, as text or as bytes.
      assert.equal(await readFileBeneath(root, "src/small.json", { maxBytes, encoding: "utf8" }), "x".repeat(maxBytes));
      assert.equal((await readFileBeneath(root, "src/small.json", { maxBytes })).length, maxBytes);
    } finally {
      Object.assign(FileHandle, { stat, read, readFile: readWhole });
    }
  });
});

// Review of the security pass, 24 Dec 2026: the read to at most its limit and one byte allocated the whole limit and
// one byte for every file, whatever its size (a page's 5 MiB data limit, a Stack's 1 MiB, each zero-filled per read).
test("a small file read under a large maxBytes takes memory for what it holds, never for the limit", async () => {
  await withRoot(async ({ root }) => {
    const maxBytes = 64 * 1024 * 1024;
    await writeFile(path.join(root, "src", "small.json"), "{}\n");
    const { alloc, allocUnsafe } = Buffer;
    let largest = 0;
    Buffer.alloc = (size, ...rest) => {
      largest = Math.max(largest, size);
      return alloc.call(Buffer, size, ...rest);
    };
    Buffer.allocUnsafe = (size) => {
      largest = Math.max(largest, size);
      return allocUnsafe.call(Buffer, size);
    };
    try {
      assert.equal(await readFileBeneath(root, "src/small.json", { maxBytes, encoding: "utf8" }), "{}\n");
    } finally {
      Object.assign(Buffer, { alloc, allocUnsafe });
    }
    assert.ok(largest < 1024 * 1024, `allocated ${largest} bytes to read 3`);
  });
});

// 24 Dec 2026, security pass: session.json, read through this module since the session's own folder refuses links, was
// renamed over while it was being read (every revision bump does), and the opened file's /proc link then named it
// "(deleted)": its real path did not resolve, the read failed ENOENT, and its reader took the session as having no
// manifest ("Invalid vibe64 session manifest"). The file opened is read, and its place is where it was opened.
test("linux: a file renamed over after it was opened is read as opened, at the place it was opened", async (t) => {
  await withRoot(async ({ root }) => {
    const file = path.join(root, "src", "app.js");
    const original = fs.promises.open;
    let replaced = 0;
    fs.promises.open = async function openThenReplace(at, ...rest) {
      const handle = await Reflect.apply(original, this, [at, ...rest]);
      if (path.basename(String(at)) === "app.js") {
        fs.writeFileSync(path.join(root, "src", "app.js.next"), "replaced");
        fs.renameSync(path.join(root, "src", "app.js.next"), file);
        replaced += 1;
      }
      return handle;
    };
    syncBuiltinESMExports();
    t.after(() => {
      fs.promises.open = original;
      syncBuiltinESMExports();
    });
    const options = { platform: "linux", links: "none", area: "the session's folder" };
    assert.equal(await readFileBeneath(root, "src/app.js", { ...options, encoding: "utf8" }), "inside");
    const { handle, realPath } = await openFileBeneath(root, "src/app.js", options);
    try {
      assert.equal(realPath, file);
      assert.equal(await handle.readFile("utf8"), "replaced");
    } finally {
      await handle.close();
    }
    assert.equal(replaced, 2);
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

// The editor's writes below a session's root: the folders on the way take the
// rule, the last name is never followed, and nothing outside is changed.
for (const platform of ["linux", "darwin"]) {
  const options = { platform, area: "the session source" };

  test(`${platform}: files are written, folders made, entries renamed and removed below the root`, async () => {
    await withRoot(async ({ root }) => {
      await writeFileBeneath(root, "made/below/new.txt", "fresh", { ...options, durable: false });
      assert.equal(await readFile(path.join(root, "made", "below", "new.txt"), "utf8"), "fresh");
      await mkdirBeneath(root, "made/other/deeper", { ...options, recursive: true });
      await mkdirBeneath(root, "made/other/deeper", { ...options, recursive: true });
      await assert.rejects(mkdirBeneath(root, "made/other/deeper", options), { code: "EEXIST" });
      await renameBeneath(root, "made/below/new.txt", "made/other/deeper/moved.txt", options);
      assert.equal(await readFile(path.join(root, "made", "other", "deeper", "moved.txt"), "utf8"), "fresh");
      await symlink("../src", path.join(root, "made", "src-link"));
      assert.equal((await lstatBeneath(root, "made/src-link", options)).isSymbolicLink(), true);
      await assert.rejects(rmBeneath(root, "made/other", options), { code: "EISDIR" });
      await rmBeneath(root, "made", { ...options, recursive: true });
      await rmBeneath(root, "made", { ...options, recursive: true, force: true });
      await rmBeneath(root, "missing/parent/file", { ...options, force: true });
      await assert.rejects(rmBeneath(root, "made", options), { code: "ENOENT" });
      assert.deepEqual((await readdir(root)).sort(), ["src"]);
      assert.equal(await readFile(path.join(root, "src", "app.js"), "utf8"), "inside");
    });
  });

  test(`${platform}: a write, folder, rename or removal through a link out of the root is refused`, async () => {
    await withRoot(async ({ root, outside }) => {
      await symlink(outside, path.join(root, "out"));
      const refused = { code: "vibe64_path_outside_root", status: 403 };
      await assert.rejects(writeFileBeneath(root, "out/editor.key", "FORGED", options), refused);
      await assert.rejects(writeFileBeneath(root, "out/new/file", "FORGED", options), refused);
      await assert.rejects(mkdirBeneath(root, "out/made", { ...options, recursive: true }), refused);
      await assert.rejects(renameBeneath(root, "out/editor.key", "src/stolen.key", options), refused);
      await assert.rejects(renameBeneath(root, "src/app.js", "out/app.js", options), refused);
      await assert.rejects(rmBeneath(root, "out/editor.key", { ...options, force: true }), refused);
      await assert.rejects(rmBeneath(root, "../private", { ...options, recursive: true, force: true }), refused);
      await assert.rejects(writeFileBeneath(root, "src/../../private/editor.key", "FORGED", options), refused);
      await assert.rejects(writeFileBeneath(root, "/etc/passwd", "FORGED", options), { code: "vibe64_invalid_path_beneath" });
      await assert.rejects(rmBeneath(root, "", { ...options, recursive: true }), { code: "vibe64_invalid_path_beneath" });
      await assert.rejects(writeFileBeneath(root, "src/x", () => {}, options), TypeError);
      assert.deepEqual(await readdir(outside), ["editor.key"]);
      assert.equal(await readFile(path.join(outside, "editor.key"), "utf8"), "SECRET");
    });
  });

  test(`${platform}: the last name is never followed: a link there is replaced or removed itself`, async () => {
    await withRoot(async ({ root, outside }) => {
      await symlink(path.join(outside, "editor.key"), path.join(root, "src", "key-link"));
      await symlink(outside, path.join(root, "src", "folder-link"));
      await writeFileBeneath(root, "src/key-link", "replaced", { ...options, durable: false });
      assert.equal((await lstat(path.join(root, "src", "key-link"))).isFile(), true);
      await rmBeneath(root, "src/folder-link", { ...options, recursive: true });
      await symlink(outside, path.join(root, "src", "deep", "folder-link"));
      await rmBeneath(root, "src", { ...options, recursive: true });
      await mkdir(path.join(root, "dest"));
      await symlink(outside, path.join(root, "moving"));
      await renameBeneath(root, "moving", "dest/moved", options);
      assert.equal(await readlink(path.join(root, "dest", "moved")), outside);
      assert.deepEqual(await readdir(outside), ["editor.key"]);
      assert.equal(await readFile(path.join(outside, "editor.key"), "utf8"), "SECRET");
    });
  });
}

test("linux: a folder swapped for a link while it is removed loses the link, not what it leads to", async (t) => {
  await withRoot(async ({ base, root, outside }) => {
    const deep = path.join(root, "src", "deep");
    const original = fs.promises.lstat;
    let tried = false;
    let swapped = false;
    fs.promises.lstat = async function lstatThenSwap(file, ...rest) {
      const result = await Reflect.apply(original, this, [file, ...rest]);
      if (!tried && path.basename(String(file)) === "deep" && result.isDirectory()) {
        tried = true;
        fs.renameSync(deep, path.join(base, "deep-aside"));
        fs.symlinkSync(outside, deep);
        swapped = true;
      }
      return result;
    };
    syncBuiltinESMExports();
    t.after(() => {
      fs.promises.lstat = original;
      syncBuiltinESMExports();
    });
    await rmBeneath(root, "src", { platform: "linux", recursive: true });
    assert.equal(swapped, true);
    assert.deepEqual((await readdir(root)).sort(), []);
    assert.deepEqual(await readdir(outside), ["editor.key"]);
    assert.equal(await readFile(path.join(outside, "editor.key"), "utf8"), "SECRET");
  });
});
