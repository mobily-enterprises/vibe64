// No test can mount anything below its state root without privileges, so these make what a mount there would show:
// every module's lstat and readFile are node:fs/promises's exports, which syncBuiltinESMExports updates, and each is
// put back after the test.
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

/**
 * Replaces node:fs/promises's export `name` with replace(real) for the rest of test t.
 * @param {import("node:test").TestContext} t
 * @param {string} name
 * @param {(real: Function) => Function} replace
 */
function replaceFsPromise(t, name, replace) {
  const real = fsPromises[name];
  fsPromises[name] = replace(real);
  syncBuiltinESMExports();
  t.after(() => {
    fsPromises[name] = real;
    syncBuiltinESMExports();
  });
}

/** Each entry below folder reports another device than it is on: a second filesystem mounted at folder. */
function onAnotherFilesystem(t, folder) {
  replaceFsPromise(t, "lstat", real => async (file, ...rest) => {
    const info = await real(file, ...rest);
    if (String(file).startsWith(`${folder}${path.sep}`)) info.dev += 1;
    return info;
  });
}

/**
 * /proc/self/mountinfo names one more mount, at folder (a real path), of the filesystem it is on (a bind mount): same
 * device. Where the machine has no such file, it names that mount alone.
 */
function onAnotherMount(t, folder) {
  replaceFsPromise(t, "readFile", real => async (file, ...rest) => {
    if (file !== "/proc/self/mountinfo") return real(file, ...rest);
    const text = await real(file, ...rest).catch(error => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    return `${text}9999 1 0:0 / ${folder.replaceAll(" ", "\\040")} rw,relatime - none bind rw\n`;
  });
}

export {
  onAnotherFilesystem,
  onAnotherMount,
  replaceFsPromise
};
