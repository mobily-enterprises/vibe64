import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Linter } from "eslint";

// Every call into the command gateway (runVibe64Command) decides what its command's unit sees of the daemon's state on a
// host whose exec helper starts each command in a unit of its own (the helper's executionView.js). A command of the
// daemon's of a viewed kind that names no view sees its allowedRoots alone (request.js's daemonCommandView), and one that
// names neither sees none of the daemon's folders and starts nothing in them. So each call site names its view, or names
// allowedRoots where it is written (narrow: the folders its command works in), or is listed below with the reason it
// needs neither; a new call site that does none of these fails this test.
//
// The walk parses every module of packages/*/src outside client code (ESLint's parser and scope analysis) and finds the
// gateway under every name it goes by: its import, and each name a module gives it as a default or a property
// (`runCommand = runVibe64Command`, `runGatewayCommand: gatewayCommandRunner = runVibe64Command`), which a caller may
// inject. A call by one of those names is a call site, whatever its receiver, so a runner of another shape that shares a
// name is listed too. Its request is the call's first argument: an object literal, or a variable a literal initialises.

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const GATEWAY = "runVibe64Command";

// Call sites whose request names neither a view nor allowedRoots where the call is written, one per line:
// "<file below packages/>#<enclosing function>": "why it needs neither". A folder's entry, "<folder below packages/>/",
// covers every such call in the modules directly in it, whose runner their caller hands in through a wrapper that names
// the folders (its reason names the wrapper); a module there that imports the gateway itself is refused.
const ACCOUNTED = Object.freeze({
  "vibe64-execution/src/server/runVibe64Command.js#runVibe64Command": "the gateway's own call of a managed host's provider, with the request it normalized, its view already decided",
  "vibe64-terminals/src/server/managedCommandRunner.js#runVibe64Command": "the gateway loaded when first called: it passes on its caller's request, walked where the caller writes it",
  "vibe64-terminals/src/server/codexGitCommand.js#runCommand": "passes on its caller's request with the actor's rejected credentials dropped, walked where the caller writes it",
  "vibe64-terminals/src/server/opencodeServerProcess.js#commandRunner": "the shared OpenCode server, an engine's unit (assistant, not yet viewed), wrapping the conversation execution's request"
});

function sourceFiles() {
  const files = [];
  for (const name of readdirSync(path.join(REPO_ROOT, "packages"))) {
    const walk = (relative) => {
      for (const entry of readdirSync(path.join(REPO_ROOT, relative), { withFileTypes: true })) {
        const child = path.join(relative, entry.name);
        if (entry.isDirectory() && entry.name !== "client" && entry.name !== "node_modules") walk(child);
        else if (entry.isFile() && /\.(?:c|m)?js$/u.test(entry.name)) files.push(child);
      }
    };
    try {
      walk(path.join("packages", name, "src"));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return files.sort();
}

function keyName(node) {
  if (!node) return "";
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal") return String(node.value);
  return "";
}

/** The name a callee goes by: a plain name, or a member's property name. */
function calleeName(callee) {
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" && !callee.computed) return keyName(callee.property);
  if (callee.type === "ChainExpression") return calleeName(callee.expression);
  return "";
}

/** The nearest named function, method or binding around a node, or "(module)". */
function enclosingName(ancestors) {
  for (let index = ancestors.length - 1; index >= 0; index -= 1) {
    const node = ancestors[index];
    if (!/Function/u.test(node.type)) continue;
    if (node.id?.name) return node.id.name;
    const parent = ancestors[index - 1];
    if (parent?.type === "VariableDeclarator") return keyName(parent.id);
    if (parent?.type === "Property" || parent?.type === "MethodDefinition") return keyName(parent.key);
    if (parent?.type === "AssignmentExpression") return calleeName(parent.left);
  }
  return "(module)";
}

function resolveVariable(scope, name) {
  for (let current = scope; current; current = current.upper) {
    const variable = current.set.get(name);
    if (variable) return variable;
  }
  return null;
}

/** The keys a request names where the call is written: its object literal's, or the literal a variable starts as. */
function requestKeys(argument, scope) {
  let node = argument;
  if (node?.type === "Identifier") {
    const definitions = resolveVariable(scope, node.name)?.defs || [];
    node = definitions.length === 1 && definitions[0].node.type === "VariableDeclarator" ? definitions[0].node.init : null;
  }
  if (node?.type !== "ObjectExpression") return null;
  return node.properties.filter((property) => property.type === "Property").map((property) => keyName(property.key));
}

/** Runs `visit` over a module's syntax tree, with ESLint's scope analysis; refuses a module that does not parse. */
function walkModule(file, text, visitors) {
  const linter = new Linter();
  const messages = linter.verify(text, [{
    files: ["**/*.js", "**/*.mjs", "**/*.cjs"],
    languageOptions: { ecmaVersion: "latest", sourceType: file.endsWith(".cjs") ? "commonjs" : "module" },
    plugins: { walk: { rules: { gateway: { create: visitors } } } },
    rules: { "walk/gateway": "error" }
  }], { filename: file });
  const fatal = messages.filter((message) => message.fatal);
  assert.deepEqual(fatal, [], `${file} does not parse`);
}

/** Every name the gateway goes by in `modules` ([file, text] pairs): its own, its imports' and the names given it. */
function gatewayNames(modules) {
  const names = new Set([GATEWAY]);
  for (let size = 0; size !== names.size;) {
    size = names.size;
    for (const [file, text] of modules) {
      if (![...names].some((name) => text.includes(name))) continue;
      walkModule(file, text, () => ({
        ImportSpecifier(node) {
          if (keyName(node.imported) === GATEWAY) names.add(node.local.name);
        },
        AssignmentPattern(node) {
          if (node.right.type !== "Identifier" || !names.has(node.right.name)) return;
          names.add(keyName(node.left));
          if (node.parent.type === "Property") names.add(keyName(node.parent.key));
        },
        Property(node) {
          if (node.value.type === "Identifier" && names.has(node.value.name)) names.add(keyName(node.key));
        },
        VariableDeclarator(node) {
          if (node.init?.type === "Identifier" && names.has(node.init.name)) names.add(keyName(node.id));
        }
      }));
    }
  }
  names.delete("");
  return names;
}

/**
 * Every call by a gateway name in `modules`: where it is, and what its request names (`view`, `allowedRoots`, or
 * neither, `keys` null when the request is built elsewhere).
 */
function gatewayCalls(modules) {
  const names = gatewayNames(modules);
  const calls = [];
  for (const [file, text] of modules) {
    if (![...names].some((name) => text.includes(name))) continue;
    const found = [];
    let importsGateway = false;
    walkModule(file, text, (context) => ({
      ImportSpecifier(node) {
        if (keyName(node.imported) === GATEWAY) importsGateway = true;
      },
      CallExpression(node) {
        const name = calleeName(node.callee);
        if (!names.has(name)) return;
        const keys = requestKeys(node.arguments[0], context.sourceCode.getScope(node));
        found.push({
          file,
          function: enclosingName(context.sourceCode.getAncestors(node)),
          keys,
          line: node.loc.start.line,
          name
        });
      }
    }));
    calls.push(...found.map((call) => ({ ...call, importsGateway })));
  }
  return calls;
}

function siteKey(call) {
  return `${call.file.replace(/^packages\//u, "")}#${call.function}`;
}

/** Whether a call's request names its view, or names allowedRoots and so takes the gateway's default view. */
function namesItsFolders(call) {
  return Boolean(call.keys?.includes("view") || call.keys?.includes("allowedRoots"));
}

/**
 * How `accounted` covers the calls that name neither: those it misses, its entries that match none of them, and the
 * calls a folder's entry covers in a module that imports the gateway itself, so its runner is not its caller's wrapper.
 */
function accountFor(calls, accounted) {
  const unaccounted = calls.filter((call) => !namesItsFolders(call));
  const folderOf = (call) => `${path.posix.dirname(siteKey(call).split("#")[0])}/`;
  const entryOf = (call) => [siteKey(call), folderOf(call)].find((key) => Object.hasOwn(accounted, key));
  const described = (call) => `${siteKey(call)} (line ${call.line}, ${call.name}: ${call.keys ? "names neither" : "request built elsewhere"})`;
  const used = new Set(unaccounted.map(entryOf));
  return {
    bypassing: unaccounted.filter((call) => entryOf(call) === folderOf(call) && call.importsGateway).map(described),
    missing: unaccounted.filter((call) => !entryOf(call)).map(described),
    stale: Object.keys(accounted).filter((key) => !used.has(key))
  };
}

test("the walk finds the gateway under every name it goes by and reads what each call's request names", () => {
  const modules = [
    ["packages/a/src/server/gateway.js", `
      import { runVibe64Command as defaultCommandRunner } from "@local/vibe64-execution/server";
      async function named() { return defaultCommandRunner({ command: "git", view: { write: ["/s"] } }); }
      async function rooted({ runGatewayCommand: gatewayCommandRunner = defaultCommandRunner } = {}) {
        const request = { allowedRoots: ["/s"], command: "git" };
        return gatewayCommandRunner(request);
      }
      export const forgot = async (deps) => deps.runGatewayCommand({ command: "git" });
    `],
    ["packages/b/src/server/injected.js", `
      export function make({ cwd }) {
        return { start: (request) => this.runGatewayCommand({ ...request, cwd }), other: () => notTheGateway({}) };
      }
    `]
  ];
  const calls = gatewayCalls(modules).map((call) => ({ site: siteKey(call), names: namesItsFolders(call), line: call.line }));
  assert.deepEqual(calls, [
    { site: "a/src/server/gateway.js#named", names: true, line: 3 },
    { site: "a/src/server/gateway.js#rooted", names: true, line: 6 },
    { site: "a/src/server/gateway.js#forgot", names: false, line: 8 },
    { site: "b/src/server/injected.js#start", names: false, line: 3 }
  ]);
});

test("an entry covers its call site, a folder's entry the calls of the modules directly in it, and neither one that imports the gateway", () => {
  const call = (site, fields = {}) => {
    const [file, name] = site.split("#");
    return { file: `packages/${file}`, function: name, importsGateway: false, keys: ["command"], line: 1, name: "runCommand", ...fields };
  };
  const calls = [
    call("p/src/a.js#listed"),
    call("p/src/a.js#rooted", { keys: ["allowedRoots", "command"] }),
    call("p/src/adapters/one.js#run", { keys: null }),
    call("p/src/adapters/deeper/two.js#run"),
    call("p/src/adapters/three.js#run", { importsGateway: true })
  ];
  assert.deepEqual(accountFor(calls, { "p/src/a.js#listed": "why", "p/src/adapters/": "why", "p/src/gone.js#run": "why" }), {
    bypassing: ["p/src/adapters/three.js#run (line 1, runCommand: names neither)"],
    missing: ["p/src/adapters/deeper/two.js#run (line 1, runCommand: names neither)"],
    stale: ["p/src/gone.js#run"]
  });
});

test("every call into the command gateway names its view or allowedRoots, or is listed with the reason it needs neither", () => {
  const modules = sourceFiles().map((file) => [file, readFileSync(path.join(REPO_ROOT, file), "utf8")]);
  const calls = gatewayCalls(modules);
  // The walk reaches the calls that name their view.
  assert.ok(calls.some((call) => call.file.endsWith("vibe64-terminals/src/server/agentSessionCommand.js") && call.keys?.includes("view")),
    "the walk found the agent command's call, which names its view");
  const { bypassing, missing, stale } = accountFor(calls, ACCOUNTED);
  assert.deepEqual(missing, [], `Each of these calls into the command gateway names neither its view nor allowedRoots. Name ` +
    "the folders its command works in as allowedRoots (or its view), or list it in ACCOUNTED with the reason it needs neither.");
  assert.deepEqual(stale, [], "These ACCOUNTED entries match no call that names neither its view nor allowedRoots: remove them.");
  assert.deepEqual(bypassing, [], "These modules import the command gateway themselves, so their folder's entry, which " +
    "covers calls through their caller's wrapper, does not cover them: name allowedRoots at each call, or list the call.");
  for (const [site, reason] of Object.entries(ACCOUNTED)) {
    assert.ok(typeof reason === "string" && reason.trim().length >= 20, `${site} needs its reason`);
  }
});
