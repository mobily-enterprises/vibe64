import { readFileSync } from "node:fs";
import { compileTemplate } from "@vue/compiler-sfc";
import { renderToString } from "@vue/server-renderer";
import { transformSync } from "esbuild";
import * as vue from "vue";

// The session activity's connection row, compiled once from its own template (so a test shows what the page shows), and
// rendered with stand-ins for v-sheet and v-btn that keep each one's attributes.
const activityPath = new URL("../../../src/components/studio/vibe64-session/Vibe64AutopilotActivity.vue", import.meta.url).pathname;

const connectionRowRender = (() => {
  const source = readFileSync(activityPath, "utf8").match(/<v-sheet\s+v-if="connectionRecoveryVisible"[\s\S]*?<\/v-sheet>/u)?.[0];
  if (!source) throw new Error("The connection row's <v-sheet v-if=\"connectionRecoveryVisible\"> is not in Vibe64AutopilotActivity.vue.");
  const compiled = compileTemplate({ source, filename: activityPath, id: "connection-row" });
  if (compiled.errors.length) throw new Error(String(compiled.errors[0]));
  const module = { exports: {} };
  new Function("require", "module", "exports", transformSync(compiled.code, { format: "cjs" }).code)(() => vue, module, module.exports);
  return module.exports.render;
})();

/** The row's server-rendered HTML for the setup state a test gives it (the template's own names). */
export function renderConnectionRow(state) {
  const app = vue.createSSRApp({
    setup: () => ({ connectionRecoveryVisible: true, assistantAccountUnavailable: false,
      requestVibe64AccountConnectionsDialog() {}, requestSessionRenewal() {}, ...state }),
    render: connectionRowRender
  });
  for (const name of ["v-sheet", "v-btn"]) {
    app.component(name, { setup: (_, { attrs, slots }) => () => vue.h(name === "v-btn" ? "button" : "section", attrs, slots.default?.()) });
  }
  return renderToString(app);
}
