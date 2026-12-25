import { routeLocationKey } from "vue-router";
import * as Vue from "vue";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { configureHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { afterEach, expect, it, vi } from "vitest";
import { useVibe64OutputControls } from "../../src/composables/useVibe64OutputControls.js";
import { useVibe64OutputOptions } from "../../src/composables/useVibe64OutputOptions.js";
import { provideConversationFixture } from "./helpers/conversationRuntimeFixture.js";
import { fakeStorage } from "./helpers/outputControlsFixtures.js";

// Preview options: an output target's declared parameters, set in a dialog before it runs (or restarts it with them),
// checked on submit, and remembered for the project in this browser only once a start is confirmed. The real output
// controls run here over a stand-in HTTP client.
const region = { id: "region", label: "Region", required: true, default: "" };
const note = { id: "note", label: "Note", required: false, default: "hello" };
const target = { id: "app", available: true, default: true, mode: "interactive", presentation: { kind: "web" },
  parameters: [region, note] };
const running = (outputParameters) => ({ id: "run-1", status: "running",
  metadata: { outputTargetId: "app", launchReady: true, ...(outputParameters ? { outputParameters } : {}) } });
const idle = { ok: true, outputTargets: [target], activeTerminal: null, preview: { state: "idle" } };
const ONE_LINE = "Enter one line of text, at most 4096 characters.";

function sessionFor(sessionId) {
  const sourcePath = `/controlled/shop/sessions/active/${sessionId}/source`;
  return { sessionId, sourcePath,
    metadata: { source_kind: "session_clone", source_path: sourcePath, source_path_authority: "managed_session_source" } };
}

let app = null;
let queryClient = null;
afterEach(() => {
  app?.unmount();
  app = null;
  queryClient?.clear();
  configureHttpWebClient();
  vi.unstubAllGlobals();
});

async function mountOptions({ busy = () => false, read = () => idle, start = () => Promise.resolve({ ok: true, ...running() }) } = {}) {
  vi.stubGlobal("window", { location: new URL("http://127.0.0.1:5173/app/project/shop"), localStorage: fakeStorage(),
    addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("WebSocket", class { static OPEN = 1; readyState = 3; addEventListener() {} send() {} close() {} });
  const posts = [];
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  configureHttpWebClient({ request(url, options) {
    if (options.method === "POST") {
      posts.push(options.body);
      return start(options.body);
    }
    return Promise.resolve(read());
  } });
  const props = Vue.reactive({ session: sessionFor("shop-1") });
  const projectSlug = Vue.ref("shop");
  let controls;
  let options;
  const renderer = Vue.createRenderer({ createElement: () => ({}), createComment: () => ({}), createText: () => ({}),
    insert() {}, remove() {}, setElementText() {}, setText() {}, patchProp() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ setup() {
    // Embedded, as the Preview pane is: a refused start is the pane's to show, not a toast.
    controls = useVibe64OutputControls({ session: () => props.session, embeddedPreview: () => true, busy });
    options = useVibe64OutputOptions({ outputs: controls, projectSlug, props,
      targets: { outputOptionsTarget: Vue.ref(target) } });
    return () => Vue.h("div");
  } });
  provideConversationFixture(app, { on() {}, off() {} }, "local");
  app.provide(routeLocationKey, { path: "/", params: {} });
  app.provide("jskit.shell-web.runtime.web-error.client", { dismiss() {}, report() { return { skipped: true }; } });
  app.use(VueQueryPlugin, { queryClient });
  app.mount({});
  await vi.waitFor(() => expect(controls.loading.value).toBe(false));
  return { controls, options, posts, props, projectSlug };
}

it("opens Preview options with the target's defaults and refuses a blank required value on submit", async () => {
  const { options, posts } = await mountOptions();
  options.openOutputOptions();
  expect(options.outputOptionsVisible.value).toBe(true);
  expect(options.outputOptionsAction.value).toBe("Run");
  expect(options.outputOptionsValues.value).toEqual({ region: "", note: "hello" });
  expect(options.outputOptionsRemember.value).toBe(false);
  expect(options.outputOptionsErrors.value, "nothing is flagged before a submit").toEqual({ region: "", note: "" });
  await options.submitOutputOptions();
  expect(options.outputOptionsErrors.value).toEqual({ region: "Region is required.", note: "" });
  expect(posts, "an invalid value is never sent").toEqual([]);
  expect(options.outputOptionsVisible.value).toBe(true);
});

it("refuses a Preview option of more than one line or 4096 characters", async () => {
  const { options, posts } = await mountOptions();
  options.openOutputOptions();
  options.outputOptionsValues.value = { region: "eu\nwest", note: "x".repeat(4097) };
  await options.submitOutputOptions();
  expect(options.outputOptionsErrors.value).toEqual({ region: ONE_LINE, note: ONE_LINE });
  options.outputOptionsValues.value = { region: "eu-west", note: "x".repeat(4096) };
  expect(options.outputOptionsErrors.value, "one line of 4096 characters is fine").toEqual({ region: "", note: "" });
  options.outputOptionsValues.value = { region: "eu\rwest", note: "" };
  expect(options.outputOptionsErrors.value).toEqual({ region: ONE_LINE, note: "" });
  expect(posts, "an invalid value is never sent").toEqual([]);
});

it("runs with Preview options and remembers them only once the start is confirmed", async () => {
  let starts = 0;
  const { controls, options, posts } = await mountOptions({
    start: () => ++starts === 1
      ? Promise.reject(Object.assign(new Error("Start refused."), { code: "output_start_failed", status: 409 }))
      : Promise.resolve({ ok: true, ...running() })
  });
  options.openOutputOptions();
  options.outputOptionsValues.value = { region: "eu-west", note: "hello" };
  options.outputOptionsRemember.value = true;
  await options.submitOutputOptions();
  expect(posts.map((body) => [body.outputTargetId, body.outputParameters, body.forceRestart]))
    .toEqual([["app", { region: "eu-west", note: "hello" }, undefined]]);
  expect(options.outputOptionsVisible.value, "a refused start keeps the dialog open").toBe(true);
  expect(options.outputOptionsError.value).toBe("Start refused.");
  expect(controls.parametersRemembered(target), "nothing is remembered before a confirmed start").toBe(false);

  await options.submitOutputOptions();
  expect(posts).toHaveLength(2);
  expect(options.outputOptionsVisible.value).toBe(false);
  expect(controls.parametersRemembered(target)).toBe(true);
  expect(controls.parametersForTarget(target)).toEqual({ region: "eu-west", note: "hello" });
});

// The submit is not disabled while the assistant works: its refusal says why, not "Try again", which fails the same way.
it("says why Run is refused while work is in progress, and sends nothing", async () => {
  let working = true;
  const { options, posts } = await mountOptions({ busy: () => working });
  options.openOutputOptions();
  options.outputOptionsValues.value = { region: "eu-west", note: "hello" };
  await options.submitOutputOptions();
  expect(options.outputOptionsError.value).toBe("Work is in progress. Try again when it finishes.");
  expect(options.outputOptionsVisible.value).toBe(true);
  expect(posts).toEqual([]);
  working = false;
  await options.submitOutputOptions();
  expect(posts).toHaveLength(1);
  expect(options.outputOptionsVisible.value).toBe(false);
});

it("saves and restarts a running target with its options, starting from the run's own values", async () => {
  const { controls, options, posts } = await mountOptions({
    read: () => ({ ...idle, activeTerminal: running({ region: "us-east", note: "live" }) }),
    start: () => Promise.resolve({ ok: true, ...running({ region: "ap-south", note: "live" }) })
  });
  controls.rememberParameters(target, { region: "remembered" }, true);
  options.openOutputOptions();
  expect(options.outputOptionsAction.value).toBe("Save and restart");
  expect(options.outputOptionsValues.value).toEqual({ region: "us-east", note: "live" });
  expect(options.outputOptionsRemember.value, "the remembered choice is shown").toBe(true);
  options.outputOptionsValues.value = { region: "ap-south", note: "live" };
  options.outputOptionsRemember.value = false;
  await options.submitOutputOptions();
  expect(posts.map((body) => [body.outputParameters, body.forceRestart]))
    .toEqual([[{ region: "ap-south", note: "live" }, true]]);
  expect(options.outputOptionsVisible.value).toBe(false);
  expect(controls.parametersRemembered(target), "Remember off forgets the saved values").toBe(false);
});

it("takes a target's values from its live run, then its last run, then this browser, then the defaults", async () => {
  let shown = idle;
  const { controls } = await mountOptions({ read: () => shown });
  const reread = async (next) => { shown = next; await controls.refresh(); await Vue.nextTick(); };
  expect(controls.parametersForTarget(target)).toEqual({ region: "", note: "hello" });
  controls.rememberParameters(target, { region: "remembered" }, true);
  expect(controls.parametersForTarget(target)).toEqual({ region: "remembered", note: "hello" });
  await reread({ ...idle, lastOutputTarget: { id: "app", outputParameters: { region: "last", note: "kept" } } });
  expect(controls.parametersForTarget(target)).toEqual({ region: "last", note: "kept" });
  await reread({ ...shown, activeTerminal: running({ region: "live" }) });
  expect(controls.parametersForTarget(target), "a value the run lacks takes the default").toEqual({ region: "live", note: "hello" });
  // Another target's run or last run lends nothing.
  await reread({ ...idle, lastOutputTarget: { id: "api", outputParameters: { region: "api" } },
    activeTerminal: { ...running(), metadata: { outputTargetId: "api", outputParameters: { region: "api" } } } });
  expect(controls.parametersForTarget(target)).toEqual({ region: "remembered", note: "hello" });
});

it("refuses to run a target whose required option is missing, and opens Preview options from Run instead", async () => {
  const { controls, options, posts } = await mountOptions();
  await expect(controls.run(target)).resolves.toBe(false);
  expect(controls.launchError.value).toBe("Region is required. Open Preview options to set it.");
  expect(posts).toEqual([]);
  await options.runWithOptions(target);
  expect(options.outputOptionsVisible.value).toBe(true);
  expect(posts, "Run with declared options asks for them first").toEqual([]);
  controls.rememberParameters(target, { region: "eu-west" }, true);
  await expect(controls.run(target)).resolves.toBe(true);
  expect(posts.map((body) => body.outputParameters)).toEqual([{ region: "eu-west", note: "hello" }]);
});

it.each([
  ["session", ({ props }) => { props.session = sessionFor("shop-2"); }],
  ["project", ({ projectSlug }) => { projectSlug.value = "other"; }],
  ["declared targets", async ({ controls }, change) => { change(); await controls.refresh(); }]
])("closes Preview options when the %s changes", async (_label, move) => {
  let shown = idle;
  const mounted = await mountOptions({ read: () => shown });
  mounted.options.openOutputOptions();
  expect(mounted.options.outputOptionsVisible.value).toBe(true);
  await move(mounted, () => { shown = { ...idle, outputTargets: [{ ...target, parameters: [region] }] }; });
  await Vue.nextTick();
  expect(mounted.options.outputOptionsVisible.value).toBe(false);
  expect(mounted.options.outputOptionsSelection.value).toBeNull();
});
