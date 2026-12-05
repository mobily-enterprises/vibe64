import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "vite";

const require = createRequire(import.meta.url);

// @xterm/xterm 6.0.0 ships minified ESM that esbuild's re-minification broke
// (xtermjs/xterm.js#5800: requestMode's reply closure lost its `ansi` parameter).
// The editor's build minifies everything with Vite's own minifier, so xterm must
// still answer a mode request after it.
test("Vite's minifier keeps xterm's mode-request replies working", async () => {
  const { output } = await build({
    build: {
      minify: true,
      rolldownOptions: { input: require.resolve("@xterm/xterm/lib/xterm.mjs"), preserveEntrySignatures: "strict" },
      write: false
    },
    configFile: false,
    logLevel: "silent"
  });
  const entry = output.find((chunk) => chunk.type === "chunk" && chunk.isEntry);
  const { Terminal } = await import(`data:text/javascript;base64,${Buffer.from(entry.code).toString("base64")}`);

  const terminal = new Terminal();
  const replies = [];
  terminal.onData((data) => replies.push(data));
  // DECRQM for a DEC private mode, then for an ANSI mode: both go through requestMode.
  await new Promise((resolve) => terminal.write("\x1b[?1$p\x1b[4$p", resolve));
  terminal.dispose();

  assert.deepEqual(replies, ["\x1b[?1;2$y", "\x1b[4;2$y"]);
});
