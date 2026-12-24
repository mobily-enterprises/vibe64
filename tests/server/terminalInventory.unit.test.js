import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  fileURLToPath
} from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

// Every source file of the app is scanned, from its root (its server folder and entry file, bin, tooling, packages
// and src alike), but the root's own tests, documentation and build output, dependencies and hidden folders. A folder
// of one of those names deeper in the app (`packages/x/src/server/build/`) is app code like any other.
const IGNORED_ROOT_DIRECTORIES = new Set([
  "build",
  "coverage",
  "dist",
  "docs",
  "tests"
]);
const IGNORED_DIRECTORIES = new Set(["node_modules"]);

const SCANNED_PATTERNS = [
  {
    pattern: "startTerminalSession(",
    regex: /\bstartTerminalSession\s*\(/g
  },
  {
    pattern: "startTerminalSessionFn(",
    regex: /\bstartTerminalSessionFn\s*\(/g
  },
  {
    pattern: "registerTerminalWebSocketRoute(",
    regex: /\bregisterTerminalWebSocketRoute\s*\(/g
  }
];

const EXPECTED_TERMINAL_INVENTORY = [
  {
    count: 1,
    file: "packages/vibe64-accounts/src/server/authTerminalRoutes.js",
    pattern: "registerTerminalWebSocketRoute(",
    reason: "account auth websocket"
  },
  {
    count: 1,
    file: "packages/vibe64-core/src/server/terminalWebSocketRoutes.js",
    pattern: "registerTerminalWebSocketRoute(",
    reason: "websocket route helper definition, not a route registration"
  },
  {
    count: 3,
    file: "packages/vibe64-terminals/src/server/registerRoutes.js",
    pattern: "registerTerminalWebSocketRoute(",
    reason: "global Codex, session Codex, and launch websockets"
  },
  {
    count: 1,
    file: "packages/vibe64-execution/src/server/engines/pty.js",
    pattern: "startTerminalSession(",
    reason: "execution gateway PTY engine delegates to the execution-owned primitive"
  },
  {
    count: 1,
    file: "packages/vibe64-execution/src/server/engines/terminalSessions.js",
    pattern: "startTerminalSession(",
    reason: "terminal primitive definition owned by execution gateway"
  }
];

function isScannableFile(filePath) {
  return [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"].some((extension) => filePath.endsWith(extension));
}

function sortEntries(entries) {
  return entries.toSorted((left, right) => {
    const fileOrder = left.file.localeCompare(right.file);
    if (fileOrder !== 0) {
      return fileOrder;
    }
    return left.pattern.localeCompare(right.pattern);
  });
}

async function listSourceFiles(rootPath, { atRoot = true } = {}) {
  const entries = await readdir(rootPath, {
    withFileTypes: true
  });
  const files = [];
  for (const entry of entries.toSorted((left, right) => left.name.localeCompare(right.name))) {
    if (IGNORED_DIRECTORIES.has(entry.name) || (atRoot && IGNORED_ROOT_DIRECTORIES.has(entry.name)) ||
      (entry.isDirectory() && entry.name.startsWith("."))) {
      continue;
    }
    const entryPath = path.join(rootPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listSourceFiles(entryPath, { atRoot: false }));
      continue;
    }
    if (entry.isFile() && isScannableFile(entryPath)) {
      files.push(entryPath);
    }
  }
  return files;
}

// After these, a slash starts a regex literal; after anything else (a name, a number, a closing bracket) it divides.
const BEFORE_REGEX = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);
const KEYWORDS_BEFORE_REGEX = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do",
  "else", "yield", "await"]);

/** Whether a slash after the code so far starts a regex literal, from the last thing before it (read backwards, no copy). */
function regexMayStart(output) {
  let end = output.length;
  while (end > 0 && /\s/u.test(output[end - 1])) end -= 1;
  if (BEFORE_REGEX.has(output[end - 1] || "")) return true;
  let start = end;
  while (start > 0 && /[\w$]/u.test(output[start - 1])) start -= 1;
  return KEYWORDS_BEFORE_REGEX.has(output.slice(start, end));
}

function stripJavaScriptComments(source) {
  let output = "";
  let state = "code";
  let inClass = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1] || "";
    if (state === "lineComment") {
      if (char === "\n") {
        output += "\n";
        state = "code";
      } else {
        output += " ";
      }
      continue;
    }
    if (state === "blockComment") {
      if (char === "*" && next === "/") {
        output += "  ";
        index += 1;
        state = "code";
      } else {
        output += char === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (state === "regex") {
      output += char;
      if (char === "\\") {
        output += next;
        index += 1;
      } else if (char === "[") {
        inClass = true;
      } else if (char === "]") {
        inClass = false;
      } else if ((char === "/" && !inClass) || char === "\n") {
        state = "code";
      }
      continue;
    }
    if (state === "singleQuote" || state === "doubleQuote" || state === "template") {
      output += char;
      if (char === "\\") {
        output += next;
        index += 1;
        continue;
      }
      if (state === "singleQuote" && char === "'") {
        state = "code";
      } else if (state === "doubleQuote" && char === "\"") {
        state = "code";
      } else if (state === "template" && char === "`") {
        state = "code";
      }
      continue;
    }
    if (char === "/" && next === "/") {
      output += "  ";
      index += 1;
      state = "lineComment";
      continue;
    }
    if (char === "/" && next === "*") {
      output += "  ";
      index += 1;
      state = "blockComment";
      continue;
    }
    if (char === "/" && regexMayStart(output)) {
      output += char;
      inClass = false;
      state = "regex";
      continue;
    }
    output += char;
    if (char === "'") {
      state = "singleQuote";
    } else if (char === "\"") {
      state = "doubleQuote";
    } else if (char === "`") {
      state = "template";
    }
  }
  return output;
}

function countMatches(source, regex) {
  regex.lastIndex = 0;
  return Array.from(source.matchAll(regex)).length;
}

async function collectInventory(root = REPO_ROOT) {
  const files = await listSourceFiles(root);
  const inventory = [];
  for (const filePath of files) {
    const relativePath = path.relative(root, filePath).split(path.sep).join("/");
    const source = stripJavaScriptComments(await readFile(filePath, "utf8"));
    for (const { pattern, regex } of SCANNED_PATTERNS) {
      const count = countMatches(source, regex);
      if (count > 0) {
        inventory.push({
          count,
          file: relativePath,
          pattern
        });
      }
    }
  }
  return sortEntries(inventory);
}

function entryKey(entry) {
  return `${entry.file}\t${entry.pattern}\t${entry.count}`;
}

function formatEntries(entries) {
  if (entries.length === 0) {
    return "  none";
  }
  return entries.map((entry) => {
    const reason = entry.reason ? ` # ${entry.reason}` : "";
    return `  ${entry.file} :: ${entry.pattern} x${entry.count}${reason}`;
  }).join("\n");
}

function inventoryFailureMessage({ added, missing }) {
  return [
    "Terminal inventory drift detected.",
    "",
    "Added entries:",
    formatEntries(added),
    "",
    "Missing entries:",
    formatEntries(missing),
    "",
    "If this is an intentional terminal, follow the owning package's existing",
    "route, authorization, and lifecycle patterns, then update this inventory.",
    "",
    "A host may add its own terminals in its own inventory."
  ].join("\n");
}

test("terminal opener and websocket inventory has no invisible drift", async () => {
  const actual = await collectInventory();
  const expected = sortEntries(EXPECTED_TERMINAL_INVENTORY);
  const actualKeys = new Set(actual.map(entryKey));
  const expectedKeys = new Set(expected.map(entryKey));
  const added = actual.filter((entry) => !expectedKeys.has(entryKey(entry)));
  const missing = expected.filter((entry) => !actualKeys.has(entryKey(entry)));
  assert.deepEqual({
    added,
    missing
  }, {
    added: [],
    missing: []
  }, inventoryFailureMessage({
    added,
    missing
  }));
});

// The inventory sees every terminal the app's own code opens, wherever it sits: its server folder and entry file, its
// tooling and packages, and code after a regex literal holding a quote; never a comment, a test or a dependency.
test("the terminal inventory scans every source file of the app and reads past regex literals", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-terminal-inventory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    "server.js": "startTerminalSession({});\n",
    "server/terminals.js": "registerTerminalWebSocketRoute(fastify, {});\n",
    "bin/open.mjs": "startTerminalSessionFn({});\n",
    "packages/demo/src/server/afterRegex.js": "const quote = /'/u;\nconst other = /[\"/]/u;\nstartTerminalSession({});\n",
    "packages/demo/src/server/afterDivision.js": "const half = total / 2; const third = total / 3;\nstartTerminalSessionFn({});\n",
    "packages/demo/src/server/comments.js": "// startTerminalSession(\n/* registerTerminalWebSocketRoute( */\n",
    "packages/demo/src/server/build/openShell.js": "startTerminalSession({});\n",
    "packages/demo/src/server/tests/openShell.js": "startTerminalSession({});\n",
    "packages/demo/src/server/openTyped.ts": "startTerminalSession({});\n",
    "packages/demo/src/server/openModule.mts": "registerTerminalWebSocketRoute(fastify, {});\n",
    "tests/server/demo.unit.test.js": "startTerminalSession({});\n",
    "build/out.js": "startTerminalSession({});\n",
    "docs/example.js": "startTerminalSession({});\n",
    "node_modules/demo/index.js": "startTerminalSession({});\n",
    "packages/demo/node_modules/dep/index.js": "startTerminalSession({});\n"
  };
  for (const [relative, source] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), source);
  }
  assert.deepEqual(await collectInventory(root), sortEntries([
    { count: 1, file: "bin/open.mjs", pattern: "startTerminalSessionFn(" },
    { count: 1, file: "packages/demo/src/server/afterDivision.js", pattern: "startTerminalSessionFn(" },
    { count: 1, file: "packages/demo/src/server/afterRegex.js", pattern: "startTerminalSession(" },
    { count: 1, file: "packages/demo/src/server/build/openShell.js", pattern: "startTerminalSession(" },
    { count: 1, file: "packages/demo/src/server/openModule.mts", pattern: "registerTerminalWebSocketRoute(" },
    { count: 1, file: "packages/demo/src/server/openTyped.ts", pattern: "startTerminalSession(" },
    { count: 1, file: "packages/demo/src/server/tests/openShell.js", pattern: "startTerminalSession(" },
    { count: 1, file: "server.js", pattern: "startTerminalSession(" },
    { count: 1, file: "server/terminals.js", pattern: "registerTerminalWebSocketRoute(" }
  ]));
});
