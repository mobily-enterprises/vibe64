import { readFileSync } from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, compileTemplate, parse } from "@vue/compiler-sfc";
import { transformSync } from "esbuild";
import { expect } from "vitest";
import * as VueRuntime from "vue";

// A single-file component's template compiled for the client and set as the render function of the component a test
// imported, which keeps its own script. A template that does not compile fails the file, naming it. The component is
// the module's own object: set it once when the file loads. A component the server renders keeps its server render
// function, which a string render uses; `serverRender: false` removes it, so that the client render is the one a
// server-side render of the component runs.
export function compileClientRender(component, sourcePath, id = "compiled-client-render", { serverRender = true } = {}) {
  const { descriptor } = parse(readFileSync(sourcePath, "utf8"), { filename: sourcePath });
  const { bindings } = compileScript(descriptor, { id });
  const { code } = compile(descriptor.template.content, {
    bindingMetadata: bindings,
    mode: "function",
    onError(error) { throw new Error(`${sourcePath}: ${error.message}`, { cause: error }); },
    prefixIdentifiers: true
  });
  if (!serverRender) component.ssrRender = undefined;
  component.render = new Function("Vue", code)(VueRuntime);
  return component;
}

// A single-file component's own script and template, compiled and run as they are, with the modules it imports
// given by the test (`imports`, by import name): an import a test did not give fails by naming it. A test mounts
// the result with `createTreeRenderer()` and reads the tree with `allNodes` and `textOf`.
export function compiledUi(filename, imports, id = "compiled-ui") {
  const descriptor = parse(readFileSync(filename, "utf8"), { filename }).descriptor;
  const script = compileScript(descriptor, { id });
  const compiled = compileTemplate({ source: descriptor.template.content, filename, id,
    compilerOptions: { bindingMetadata: script.bindings } });
  expect(compiled.errors).toEqual([]);
  const module = { exports: {} };
  new Function("require", "module", "exports", transformSync(script.content, { format: "cjs" }).code)(name => {
    expect(imports[name], name).toBeTruthy();
    return imports[name].default ? { __esModule: true, ...imports[name] } : imports[name];
  }, module, module.exports);
  const template = { exports: {} };
  new Function("require", "module", "exports", transformSync(compiled.code, { format: "cjs" }).code)(() => VueRuntime, template, template.exports);
  module.exports.default.render = template.exports.render;
  return module.exports.default;
}

// A renderer whose nodes keep what a person could see and press: an element its tag, props and children, a text its
// text. A test mounts a component with it, finds a control with `allNodes`, and presses it by calling its `onClick`.
// An element finds nothing in its rendered children; a test gives one its own querySelector. `camelizeProps` keeps
// each prop under its camelCase name, as a component's props are, however the template spells it.
export function createTreeRenderer({ camelizeProps = false } = {}) {
  const node = (fields) => ({ children: [], parent: null, props: {}, ...fields });
  const detach = (child) => child.parent?.children.splice(child.parent.children.indexOf(child), 1);
  return VueRuntime.createRenderer({
    createComment: (text) => node({ comment: text }),
    createElement: (tag) => node({ contains: () => false, focus() {}, querySelector: () => null, style: {}, tag }),
    createText: (text) => node({ text }),
    insert(child, parent, anchor) {
      detach(child);
      const at = anchor ? parent.children.indexOf(anchor) : -1;
      parent.children.splice(at < 0 ? parent.children.length : at, 0, child);
      child.parent = parent;
    },
    nextSibling: (child) => child.parent?.children[child.parent.children.indexOf(child) + 1] ?? null,
    parentNode: (child) => child.parent,
    patchProp(element, key, _previous, value) { element.props[camelizeProps ? VueRuntime.camelize(key) : key] = value; },
    remove(child) {
      detach(child);
      child.parent = null;
    },
    setElementText(element, text) { element.text = text; element.children = []; },
    setText(element, text) { element.text = text; }
  });
}

export const allNodes = (root) => [root, ...root.children.flatMap(allNodes)];
export const textOf = (root) => `${root.text || ""}${root.children.map(textOf).join("")}`;
