import { parse } from "@typescript-eslint/parser";

// What tests/server/commandSpawnerOwnership.unit.test.js counts in a file: its uses of what it takes from a module
// that starts processes (child_process, node-pty, execa or open). A host that composes public's editor with its own
// packages counts its own files by the same rule.
const PROCESS_MODULE = /^(?:node:)?child_process$|^(?:@lydell\/)?node-pty$|^execa$|^open$/u;

function moduleName(node) {
  return node?.type === "Literal" && typeof node.value === "string" && PROCESS_MODULE.test(node.value);
}

// The uses of what a file takes from a process module: every reference to a name it imports from one (calls,
// aliases and namespace members alike), every dynamic import of one, and every call of a function by its name with one
// as its first argument (require, or a function createRequire made; not a method such as an emitter's on("open"), nor
// any other function, such as a count of findings in the state "open").
function processUses(source) {
  const program = parse(source, { ecmaVersion: "latest", range: false, sourceType: "module" });
  const names = new Set();
  const loaders = new Set(["require"]);
  for (const node of program.body) {
    if (node.type === "ImportDeclaration" && moduleName(node.source)) {
      for (const specifier of node.specifiers) names.add(specifier.local.name);
    }
  }
  const findLoaders = (node) => {
    if (!node || typeof node.type !== "string") return;
    const callee = node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init?.type === "CallExpression"
      ? node.init.callee : null;
    if (callee && (callee.type === "Identifier" ? callee.name : callee.property?.name) === "createRequire") loaders.add(node.id.name);
    for (const [childKey, value] of Object.entries(node)) {
      if (childKey === "parent") continue;
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child === "object") findLoaders(child);
      }
    }
  };
  findLoaders(program);
  let uses = 0;
  const visit = (node, parent, key) => {
    if (!node || typeof node.type !== "string") return;
    if (node.type === "ImportDeclaration") return;
    if (node.type === "ImportExpression" && moduleName(node.source)) uses += 1;
    if (node.type === "CallExpression" && node.callee.type === "Identifier" && loaders.has(node.callee.name) &&
      moduleName(node.arguments[0])) uses += 1;
    const isName = (parent?.type === "MemberExpression" && key === "property" && !parent.computed) ||
      (["Property", "MethodDefinition", "PropertyDefinition"].includes(parent?.type) && key === "key" && !parent.computed);
    if (node.type === "Identifier" && names.has(node.name) && !isName) uses += 1;
    for (const [childKey, value] of Object.entries(node)) {
      if (childKey === "parent") continue;
      // A shorthand property's key and value are one reference.
      if (node.type === "Property" && node.shorthand && childKey === "key") continue;
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child === "object") visit(child, node, childKey);
      }
    }
  };
  visit(program, null, "");
  return uses;
}

export { processUses };
