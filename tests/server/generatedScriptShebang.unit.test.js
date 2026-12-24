import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The commands Vibe64 writes into a session (its managed git and gh, vibe64-helper's groups and wrappers) are Node
// scripts the AI runs with its own arguments. Node reads --env-file and --env-file-if-exists anywhere on its command
// line before a "--", the script's arguments too: `gh secret set --env-file values.env` stopped with "node:
// values.env: not found", and a file it found could set NODE_OPTIONS for the script itself. A generated script starts
// Node with "--" before itself, so every argument stays the command's.
const PACKAGES_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../packages");
// Anything after "env node" but a longer word or option (`env node` then a newline, an escaped "\n", a quote, a comma):
// a generator written as a string literal or a joined list is caught, as one written as a template literal is.
const PLAIN_NODE_SHEBANG = /#!\/usr\/bin\/env node(?![\w-])/u;

function sourceFiles(folder) {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules") return [];
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.isFile() && entry.name.endsWith(".js") ? [full] : [];
  });
}

test("every Node script Vibe64 generates starts Node with -- before itself, so Node never reads the script's arguments", () => {
  const plain = sourceFiles(PACKAGES_ROOT)
    .filter((file) => PLAIN_NODE_SHEBANG.test(readFileSync(file, "utf8").split("\n").slice(1).join("\n")))
    .map((file) => path.relative(PACKAGES_ROOT, file));
  assert.deepEqual(plain, [], "Start each generated script with #!/usr/bin/env -S node -- (codexGitCommandWrappers.js says why).");
});

test("the rule finds a plain Node shebang however a generator writes it, and passes the one that starts Node with --", () => {
  const plain = [
    "const script = `#!/usr/bin/env node\nconsole.log(1);`;",
    'const script = "#!/usr/bin/env node\\nconsole.log(1);";',
    "const script = ['#!/usr/bin/env node', 'console.log(1);'].join('\\n');",
    'const script = "#!/usr/bin/env node";'
  ];
  for (const source of plain) assert.match(`first line\n${source}`, PLAIN_NODE_SHEBANG, source);
  for (const source of ["const script = `#!/usr/bin/env -S node --\nconsole.log(1);`;", "#!/usr/bin/env node-gyp-build"]) {
    assert.doesNotMatch(`first line\n${source}`, PLAIN_NODE_SHEBANG, source);
  }
});
