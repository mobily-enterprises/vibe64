import { readFileSync } from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, describe, expect, it, vi } from "vitest";

// Studio Health as the person reads it: the summary, Needed before Optional, the things to do before the extras that
// are simply not installed, one Set up your AI, and each missing tool's row, whose Check again always answers.
const mocks = vi.hoisted(() => ({ data: null, fetching: false }));
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", () => ({
  useEndpointResource: () => ({
    data: Vue.ref(mocks.data), isFetching: Vue.ref(mocks.fetching), isInitialLoading: Vue.ref(false),
    loadError: Vue.ref(""), reload: vi.fn(async () => null)
  })
}));
vi.mock("@local/vibe64-accounts/client", () => ({ requestVibe64AiOnboarding: vi.fn() }));
// The command and its copy button are Vibe64CopyCommand's own; here it shows the command it was given.
vi.mock("@/components/common/Vibe64CopyCommand.vue", () => ({
  default: Vue.defineComponent({ props: { command: String, label: String }, setup: (props) => () => Vue.h("code", props.command) })
}));

import StudioHealthScreen from "../../src/components/studio/StudioHealthScreen.vue";
import ToolInstallRow from "../../src/components/studio/ToolInstallRow.vue";

const text = (html) => html.replace(/<!--[\s\S]*?-->/gu, "").replace(/<[^>]+>/gu, " ").replace(/&#39;/gu, "'").replace(/\s+/gu, " ");
const tool = (fields) => ({ install: { command: `install ${fields.id}` }, ...fields });

const CHECKS = [
  { id: "node", label: "Node.js", need: "needed", status: "pass", observed: "Node.js 26.5.0 · ~/bin/node",
    tool: tool({ id: "node", name: "Node.js", status: "ready", version: "26.5.0", path: "~/bin/node" }) },
  { id: "git", label: "Git", need: "needed", status: "fail", observed: "Git is missing.",
    tool: tool({ id: "git", name: "Git", status: "missing", detail: "Vibe64 saves your work with it." }) },
  { id: "python", label: "Python", need: "needed", status: "fail", observed: "Python did not start.",
    tool: tool({ id: "python", name: "Python", status: "broken", path: "/usr/bin/python3" }) },
  { id: "ai-tool", label: "An AI tool", need: "needed", status: "fail", observed: "No AI tool is installed." },
  { id: "ai-auth", label: "AI sign-in", need: "needed", status: "fail", observed: "No AI is signed in." },
  { id: "docker", label: "Docker", need: "optional", status: "fail", observed: "Docker is missing.",
    tool: tool({ id: "docker", name: "Docker", status: "missing" }) },
  { id: "gh", label: "GitHub CLI", need: "optional", status: "pass", observed: "GitHub CLI 2.60.0",
    tool: tool({ id: "gh", name: "GitHub CLI", status: "ready", version: "2.60.0" }) },
  { id: "browsers", label: "Test browsers", need: "optional", status: "fail", observed: "Playwright's browsers are not downloaded." }
];

async function renderScreen(data) {
  mocks.data = data;
  const app = Vue.createSSRApp({ render: () => Vue.h(StudioHealthScreen) });
  app.use(createVuetify());
  return renderToString(app);
}

describe("Studio Health", () => {
  it("sums up what is missing, Needed first, then the optional things to do, what is set up, and the extras not installed", async () => {
    const html = await renderScreen({ healthy: false, summary: { failed: 4, optionalMissing: 2 }, checks: CHECKS });
    const page = text(html);
    expect(page).toContain("4 things Vibe64 needs are missing.");
    expect(page).toContain("2 optional extras aren't set up. Nothing depends on them.");
    const at = (words) => {
      expect(page, words).toContain(words);
      return page.indexOf(words);
    };
    expect(at("Needed Vibe64 can't work without these.")).toBeLessThan(at("Optional Nice to have."));
    expect(at("Optional Nice to have.")).toBeLessThan(at("Playwright's browsers are not downloaded."));
    expect(at("Playwright's browsers are not downloaded.")).toBeLessThan(at("GitHub CLI"));
    expect(html.indexOf("GitHub CLI")).toBeLessThan(html.indexOf('data-tool-row="docker"'));
  });

  it("offers Set up your AI once, on the first AI row that needs it", async () => {
    const page = text(await renderScreen({ healthy: false, summary: { failed: 4 }, checks: CHECKS }));
    expect(page.split("Set up your AI")).toHaveLength(2);
    expect(page.indexOf("No AI tool is installed.")).toBeLessThan(page.indexOf("Set up your AI"));
    expect(page.indexOf("Set up your AI")).toBeLessThan(page.indexOf("No AI is signed in."));
    const signedOut = text(await renderScreen({ healthy: false, summary: { failed: 1 },
      checks: CHECKS.map((check) => (check.id === "ai-tool" ? { ...check, status: "pass" } : check)) }));
    expect(signedOut.split("Set up your AI")).toHaveLength(2);
    expect(signedOut.indexOf("No AI is signed in.")).toBeLessThan(signedOut.indexOf("Set up your AI"));
    expect(signedOut).toContain("One thing Vibe64 needs is missing.");
  });

  it("says a missing tool is not installed with its command, a broken one where it was found, and folds a missing extra", async () => {
    const html = await renderScreen({ healthy: false, summary: { failed: 4, optionalMissing: 2 }, checks: CHECKS });
    const page = text(html);
    expect(page).toContain("Git isn't installed on this computer");
    expect(page).toContain("Vibe64 saves your work with it. Paste this into a terminal on this computer, then choose Check again.");
    expect(page).toContain("install git");
    expect(page).toContain("Python didn't start");
    expect(page).toContain("Vibe64 found it at /usr/bin/python3, but it didn't run.");
    expect(page).toContain("Not installed");
    expect(html).toMatch(/aria-expanded="false"[^>]*aria-label="How to install Docker"|aria-label="How to install Docker"[^>]*aria-expanded="false"/u);
    expect(page).not.toContain("install docker");
  });

  it("says Vibe64 has what it needs when every needed check passes", async () => {
    const page = text(await renderScreen({ healthy: true, summary: { failed: 0 }, checks: CHECKS.slice(0, 1) }));
    expect(page).toContain("Vibe64 has what it needs.");
    expect(page).not.toContain("Optional Nice to have.");
  });
});

// The row renders with its client render function over plain nodes; each Vuetify element stays a node with its props.
{
  const filename = new URL("../../src/components/studio/ToolInstallRow.vue", import.meta.url).pathname;
  const { descriptor } = parse(readFileSync(filename, "utf8"), { filename });
  const { bindings } = compileScript(descriptor, { id: "ToolInstallRow.vue" });
  ToolInstallRow.render = new Function("Vue", compile(descriptor.template.content, {
    bindingMetadata: bindings, mode: "function", prefixIdentifiers: true
  }).code)(Vue);
}

function treeRenderer() {
  const node = (fields) => ({ children: [], parent: null, props: {}, ...fields });
  return Vue.createRenderer({
    createComment: (comment) => node({ comment }),
    createElement: (tag) => node({ tag }),
    createText: (value) => node({ text: value }),
    insert(child, parent, anchor) {
      child.parent?.children.splice(child.parent.children.indexOf(child), 1);
      const at = anchor ? parent.children.indexOf(anchor) : -1;
      parent.children.splice(at < 0 ? parent.children.length : at, 0, child);
      child.parent = parent;
    },
    nextSibling: (child) => child.parent?.children[child.parent.children.indexOf(child) + 1] ?? null,
    parentNode: (child) => child.parent,
    patchProp(element, key, _previous, next) { element.props[Vue.camelize(key)] = next; },
    remove(child) {
      child.parent?.children.splice(child.parent.children.indexOf(child), 1);
      child.parent = null;
    },
    setElementText(element, value) { element.children = [node({ text: value, parent: element })]; },
    setText(textNode, value) { textNode.text = value; }
  });
}

const all = (root) => [root, ...root.children.flatMap(all)];
const textOf = (element) => all(element).map((one) => one.text ?? "").join(" ").replace(/\s+/gu, " ").trim();
const buttonSaying = (root, words) => all(root).find((one) => one.tag === "v-btn" && textOf(one) === words);

let app;
afterEach(() => {
  app?.unmount();
  app = null;
  mocks.data = null;
  mocks.fetching = false;
});

function mountRow(initial) {
  const root = { children: [], parent: null, props: {}, tag: "root" };
  const props = Vue.reactive(initial);
  const checks = [];
  app = treeRenderer().createApp({ render: () => Vue.h(ToolInstallRow, { ...props, onCheck: () => checks.push(true) }) });
  // The plain-node renderer leaves Vuetify's elements unresolved, which Vue warns of; any other warning (a missing
  // prop, a bad emit) fails the test.
  app.config.warnHandler = (message) => {
    if (!/Failed to resolve component: v-/u.test(message)) throw new Error(`Unexpected Vue warning: ${message}`);
  };
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  app.mount(root);
  return { checks, props, root };
}

describe("a missing tool's row", () => {
  it("answers Check again: Still not found when the check ends with the tool still missing, nothing once it is found", async () => {
    const { checks, props, root } = mountRow({ checking: false, tool: tool({ id: "git", name: "Git", status: "missing" }) });
    buttonSaying(root, "Check again").props.onClick();
    expect(checks).toHaveLength(1);
    props.checking = true;
    await Vue.nextTick();
    props.checking = false;
    await Vue.nextTick();
    expect(textOf(root)).toContain("Still not found. Did the command finish without errors?");

    buttonSaying(root, "Check again").props.onClick();
    props.checking = true;
    await Vue.nextTick();
    props.tool = tool({ id: "git", name: "Git", status: "ready", version: "2.47.0", path: "/usr/bin/git" });
    props.checking = false;
    await Vue.nextTick();
    expect(textOf(root)).not.toContain("Still not found");
    expect(textOf(root)).toContain("Git 2.47.0");
  });

  it("says nothing when a check the person did not ask for ends", async () => {
    const { props, root } = mountRow({ checking: true, tool: tool({ id: "git", name: "Git", status: "missing" }) });
    props.checking = false;
    await Vue.nextTick();
    expect(textOf(root)).not.toContain("Still not found");
  });

  it("folds an optional tool that is not installed behind How to install, which opens its command", async () => {
    const { root } = mountRow({ optional: true, tool: tool({ id: "docker", name: "Docker", status: "missing" }) });
    const toggle = all(root).find((one) => one.props.ariaLabel === "How to install Docker");
    expect(toggle.props.ariaExpanded).toBe("false");
    expect(textOf(root)).toContain("Docker Not installed");
    expect(textOf(root)).not.toContain("install docker");
    toggle.props.onClick();
    await Vue.nextTick();
    expect(toggle.props.ariaExpanded).toBe("true");
    expect(textOf(root)).toContain("install docker");
    expect(textOf(root)).toContain("Paste this into a terminal on this computer, then choose Check again.");
  });
});
