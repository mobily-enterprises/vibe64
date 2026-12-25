// The History's APK button downloads in place: a file that is gone (the route answers 404 JSON) is said beside the
// button instead of replacing the editor's page with raw JSON, and no link leaves the page for the file's address.
import { createRenderer, createSSRApp, ssrContextKey } from "vue";
import { renderToString } from "@vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, expect, it, vi } from "vitest";

import ReleaseHistory from "../../packages/vibe64-publishing/src/client/ReleaseHistory.vue";

const RELEASE = {
  id: "r-20261201-100000-abcdef",
  kind: "release",
  status: "running",
  planId: "aaaa",
  savedCommit: "c".repeat(40),
  createdAt: "2026-12-01T10:00:00.000Z",
  finishedAt: null,
  versions: { app: "1.0.0" },
  steps: [],
  targets: { "app-phone": { status: "proven", destination: "android-sideload", proof: {} } }
};
const PROPS = { releases: [RELEASE], targets: [], destinations: [], packages: [], call: async () => ({}) };

const apps = [];
afterEach(() => {
  for (const each of apps.splice(0)) each.unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function mount(component, props) {
  const node = () => ({});
  const renderer = createRenderer({ createComment: node, createElement: node, createText: node, setText() {}, setElementText() {},
    patchProp() {}, insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  const app = renderer.createApp({ ...component, render: () => null }, props);
  apps.push(app);
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return app._instance.setupState;
}

function render(component, props) {
  const view = createSSRApp(component, props);
  view.use(createVuetify({ ssr: true }));
  return renderToString(view);
}

it("the APK button is not a link to the file's address, which would leave the page for raw JSON when the file is gone", async () => {
  const html = await render(ReleaseHistory, PROPS);
  expect(html).toContain("APK");
  expect(html).not.toMatch(/href="[^"]*\/apk"/u);
});

it("a signed APK that is gone is explained beside its button, in the route's own words", async () => {
  const gone = { ok: false, code: "vibe64_publishing_signed_apk_missing", error: "The signed APK is gone. Release again." };
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(gone), { status: 404, headers: { "content-type": "application/json" } })));
  const history = mount(ReleaseHistory, PROPS);
  await history.downloadApk(RELEASE, "app-phone");
  expect(history.apkErrors[`${RELEASE.id}/app-phone`]).toBe("The signed APK is gone. Release again.");
  expect(history.apkBusy).toBe("");
});

it("a download that cannot reach the server says so in plain words, and clears when tried again", async () => {
  // The client asks again after a lost connection before it gives up; the test's clock runs those waits at once.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const fetchMock = vi.fn(async () => { throw new TypeError("Failed to fetch"); });
  vi.stubGlobal("fetch", fetchMock);
  const history = mount(ReleaseHistory, PROPS);
  const failing = history.downloadApk(RELEASE, "app-phone");
  await vi.runAllTimersAsync();
  await failing;
  expect(history.apkErrors[`${RELEASE.id}/app-phone`]).toMatch(/could not be downloaded\. Check your connection and try again\./u);
  expect(history.apkErrors[`${RELEASE.id}/app-phone`]).not.toMatch(/Failed to fetch/u);

  fetchMock.mockImplementationOnce(() => new Promise(() => {}));
  void history.downloadApk(RELEASE, "app-phone");
  expect(history.apkErrors[`${RELEASE.id}/app-phone`]).toBe("");
  expect(history.apkBusy).toBe(`${RELEASE.id}/app-phone`);
});
