import { readFileSync } from "node:fs";
import * as Vue from "vue";
import { afterEach, expect, it } from "vitest";
import { allNodes, compileClientRender, createTreeRenderer } from "./helpers/compiledComponent.js";

import WatchesDialog from "../../packages/vibe64-colleague/src/client/ColleagueWatchesDialog.vue";

// A watch whose Resume or Cancel is on its way cannot be pressed again until it lands; the other watches stay pressable.
const folder = new URL("../../packages/vibe64-colleague/src/client/", import.meta.url).pathname;
compileClientRender(WatchesDialog, `${folder}ColleagueWatchesDialog.vue`, "watch-changes");

let app;
afterEach(() => app?.unmount());

function buttons(props) {
  const root = { children: [], parent: null, props: {}, tag: "root" };
  app = createTreeRenderer({ camelizeProps: true }).createApp(WatchesDialog, props);
  app.config.warnHandler = () => {};
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  app.mount(root);
  return Object.fromEntries(allNodes(root).filter((node) => node.tag === "v-btn" && node.props.ariaLabel?.includes("watch:"))
    .map((node) => [node.props.ariaLabel, node.props]));
}

it("disables Resume and Cancel of a watch that is changing, and only that watch's", () => {
  const watches = [
    { watchId: "w1", projectSlug: "shop", status: "paused", question: "Is the build green?" },
    { watchId: "w2", projectSlug: "blog", status: "paused", question: "Did the deploy finish?" }
  ];
  const pressed = buttons({ watches, assignments: [], changingWatches: new Set(["w1"]) });
  expect(pressed["Resume watch: Is the build green?"].disabled).toBe(true);
  expect(pressed["Cancel watch: Is the build green?"].disabled).toBe(true);
  expect(pressed["Resume watch: Did the deploy finish?"].disabled).toBeFalsy();
  expect(pressed["Cancel watch: Did the deploy finish?"].disabled).toBeFalsy();

  app.unmount();
  const idle = buttons({ watches, assignments: [], changingWatches: new Set() });
  expect(Object.values(idle).map((props) => Boolean(props.disabled))).toEqual([false, false, false, false]);
});

it("the Colleague passes its changing watches to the dialog", () => {
  const source = readFileSync(`${folder}Vibe64Colleague.vue`, "utf8");
  expect(source).toMatch(/<ColleagueWatchesDialog[^>]*:changing-watches="changingWatches"/u);
  expect(source).toMatch(/const \{[^}]*\bchangingWatches\b[^}]*\} = useColleagueWatchesAndOperations\(/u);
});
