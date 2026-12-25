import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The owner's rule for the studio's pulses and spinners: each animates only
// transform or opacity, on its own composited layer, while its thing is in
// progress, and prefers-reduced-motion still stops it.
const ROOT = new URL("../../", import.meta.url);

async function readSource(path) {
  return readFile(new URL(path, ROOT), "utf8");
}

function styleOf(source) {
  return [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gu)].map((match) => match[1]).join("\n");
}

function ruleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = css.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, "u"));
  assert.ok(match, `${selector} has a rule`);
  return match[1];
}

function keyframes(css, name) {
  const start = css.indexOf(`@keyframes ${name}`);
  assert.ok(start >= 0, `@keyframes ${name} exists`);
  let depth = 0;
  for (let index = css.indexOf("{", start); index < css.length; index += 1) {
    if (css[index] === "{") depth += 1;
    if (css[index] === "}" && --depth === 0) return css.slice(start, index + 1);
  }
  throw new Error(`@keyframes ${name} is not closed`);
}

// Every property a keyframe sets is transform or opacity.
function assertCompositedKeyframes(css, name) {
  const frames = keyframes(css, name);
  const properties = [...frames.matchAll(/([a-z-]+)\s*:/gu)].map((match) => match[1]);
  assert.ok(properties.length > 0, `${name} animates something`);
  assert.deepEqual([...new Set(properties)].filter((property) => !["opacity", "transform"].includes(property)), [],
    `${name} animates only transform or opacity`);
}

/** The stylesheet from its reduced-motion media block on; a missing block fails here, by name. */
function reducedMotionPart(css) {
  const at = css.indexOf("@media (prefers-reduced-motion: reduce)");
  assert.ok(at >= 0, "a reduced-motion block exists");
  return css.slice(at);
}

test("the session tab's thinking pulse fades its own layer, in a paint-contained dot", async () => {
  const css = styleOf(await readSource("src/components/studio/vibe64-session/Vibe64SessionToolbar.vue"));
  const thinking = ruleBody(css, ".studio-ai-sessions__tab--thinking .studio-ai-sessions__status-dot");
  assert.match(thinking, /animation:\s*studio-ai-sessions-thinking-pulse/u);
  assert.match(thinking, /will-change:\s*opacity;/u);
  assert.match(ruleBody(css, ".studio-ai-sessions__status-dot"), /contain:\s*paint;/u);
  assert.doesNotMatch(ruleBody(css, ".studio-ai-sessions__status-dot"), /will-change/u,
    "a still dot keeps no layer of its own");
  assertCompositedKeyframes(css, "studio-ai-sessions-thinking-pulse");
});

test("under reduced motion the busy session dot stays a still ring in the primary colour, unlike an idle dot", async () => {
  const css = styleOf(await readSource("src/components/studio/vibe64-session/Vibe64SessionToolbar.vue"));
  const reduced = reducedMotionPart(css);
  const still = ruleBody(reduced, ".studio-ai-sessions__tab--thinking .studio-ai-sessions__status-dot");
  assert.match(still, /animation:\s*none;/u);
  // The dot is paint-contained, so the ring is drawn inside it, in the theme's primary colour.
  assert.match(still, /box-shadow:\s*inset[^;]*rgb\(var\(--v-theme-primary\)\)/u);
  assert.match(still, /background:\s*transparent;/u, "a hollow ring, unlike the idle filled dot");
  assert.doesNotMatch(ruleBody(css, ".studio-ai-sessions__status-dot"), /box-shadow/u, "an idle dot has no ring");
});

test("the reasoning dots fade three dots in turn instead of clipping the text", async () => {
  const source = await readSource("src/components/studio/vibe64-session/Vibe64AutopilotChat.vue");
  const css = styleOf(source);
  assert.doesNotMatch(css, /clip-path/u);
  assert.equal(source.match(/<span class="studio-autopilot__reasoning-dot"/gu)?.length, 3);
  const wrapper = ruleBody(css, ".studio-autopilot__reasoning-dots");
  assert.match(wrapper, /contain:\s*paint;/u);
  const dot = ruleBody(css, ".studio-autopilot__reasoning-dot");
  assert.match(dot, /animation:\s*reasoning-dot /u);
  assert.match(dot, /will-change:\s*opacity;/u);
  assertCompositedKeyframes(css, "reasoning-dot");
  assertCompositedKeyframes(css, "reasoning-dot-last");
  assert.match(css, /prefers-reduced-motion: reduce\)\s*\{\s*\.studio-autopilot__reasoning-dot,\s*\.studio-autopilot__reasoning-dot:last-child\s*\{\s*animation:\s*none;\s*opacity:\s*1;/u);
});

test("the composer's assistant mark pulses on its own paint-contained layer", async () => {
  const css = styleOf(await readSource("src/components/studio/vibe64-session/Vibe64AutopilotChat.vue"));
  const mark = ruleBody(css, ":deep(.assistant-composer-support__assistant-mark)");
  assert.match(mark, /contain:\s*paint;/u);
  assert.match(mark, /will-change:\s*opacity, transform;/u);
});

test("only a starting launch status dot keeps a layer and pulses", async () => {
  const css = styleOf(await readSource("src/components/studio/Vibe64OutputToolbar.vue"));
  const dot = ruleBody(css, ".vibe64-launch-controls__status-dot");
  assert.match(dot, /contain:\s*paint;/u);
  assert.doesNotMatch(dot, /will-change|translateZ/u, "a still dot keeps no layer of its own");
  const starting = ruleBody(css, ".vibe64-launch-controls__status-dot--starting");
  assert.match(starting, /animation:\s*vibe64-launch-status-pulse/u);
  assert.match(starting, /will-change:\s*opacity, transform;/u);
  assertCompositedKeyframes(css, "vibe64-launch-status-pulse");
});

test("under reduced motion a starting launch status dot still differs from a failed one by its colour", async () => {
  const css = styleOf(await readSource("src/components/studio/Vibe64OutputToolbar.vue"));
  // terminalIndicatorState's states (useVibe64OutputTerminal.js), the only ones the dot is given.
  const states = ["failed", "running", "starting", "stopped"];
  const colours = states.map((state) => ruleBody(css, `.vibe64-launch-controls__status-dot--${state}`).match(/background:\s*([^;]+);/u)?.[1]);
  assert.equal(new Set(colours).size, states.length, `each state has its own colour: ${colours.join(", ")}`);
  const named = [...new Set([...css.matchAll(/\.vibe64-launch-controls__status-dot--([a-z-]+)/gu)].map((match) => match[1]))];
  assert.deepEqual(named.sort(), states, "the dot's rules name exactly its states");
  const reduced = reducedMotionPart(css);
  assert.match(reduced, /\.vibe64-launch-controls__status-dot--starting\s*\{\s*animation:\s*none;/u);
});

test("the empty Preview pulses only while a start is really in progress", async () => {
  const source = await readSource("src/components/studio/Vibe64PreviewStatus.vue");
  assert.match(source, /'vibe64-launch-controls__preview-pulse--active': previewPulseActive/u);
  const css = styleOf(source);
  assert.match(ruleBody(css, ".vibe64-launch-controls__preview-pulse"), /contain:\s*paint;/u);
  assert.match(ruleBody(css, ".vibe64-launch-controls__preview-pulse--active"), /will-change:\s*opacity, transform;/u);
  assertCompositedKeyframes(css, "vibe64-launch-preview-pulse");
});

test("attention rings move a pseudo-element's transform and opacity three times, then rest", async () => {
  for (const [path, selector, name] of [
    ["src/components/studio/Vibe64AuthSettingsButton.vue",
      ".vibe64-auth-settings__button--needs-attention::after", "vibe64-auth-settings-pulse"],
    ["src/components/studio/vibe64-session/Vibe64CreateSessionButton.vue",
      ".studio-ai-sessions__create-button--attention:not(.v-btn--disabled)::after", "studio-ai-session-create-pulse"]
  ]) {
    const css = styleOf(await readSource(path));
    const ring = ruleBody(css, selector);
    assert.match(ring, new RegExp(`animation:\\s*${name} 6s ease-out 3;`, "u"), `${path} plays its ring three times`);
    assert.doesNotMatch(ring, /infinite/u);
    assert.match(ring, /will-change:\s*opacity, transform;/u);
    assertCompositedKeyframes(css, name);
  }
});

test("Vuetify's indeterminate spinners and bars keep their motion but move only transforms", async () => {
  const css = styleOf(await readSource("src/App.vue"));
  // The circular spinner holds a still arc; only Vuetify's own rotation of its svg (a transform) remains.
  const arc = ruleBody(css, ".v-progress-circular--indeterminate .v-progress-circular__overlay");
  assert.match(arc, /animation:\s*none;/u);
  assert.match(arc, /stroke-dasharray:\s*80, 200;/u);
  assert.match(arc, /stroke-dashoffset:\s*-15px;/u);

  // The bar's container no longer animates the custom properties its bars' left and right follow.
  const bar = ".v-progress-linear:not(.v-progress-linear--variant-split)";
  assert.match(ruleBody(css, `${bar} .v-progress-linear__indeterminate`), /animation-name:\s*none;/u);
  for (const [selector, name] of [
    [`${bar} .v-progress-linear__indeterminate.long`, "v64-progress-linear-long"],
    [`${bar} .v-progress-linear__indeterminate.short`, "v64-progress-linear-short"],
    [`${bar}.v-progress-linear--reverse .v-progress-linear__indeterminate.long`, "v64-progress-linear-long-reverse"],
    [`${bar}.v-progress-linear--reverse .v-progress-linear__indeterminate.short`, "v64-progress-linear-short-reverse"]
  ]) {
    const rule = ruleBody(css, selector);
    assert.match(rule, new RegExp(`animation-name:\\s*${name};`, "u"));
    assert.doesNotMatch(rule, /animation:|animation-play-state/u, "Vuetify's paused and running states still apply");
    assertCompositedKeyframes(css, name);
  }
  const bars = ruleBody(css, `${bar} .v-progress-linear__indeterminate:is(.long, .short)`);
  assert.match(bars, /left:\s*0;/u);
  assert.match(bars, /right:\s*0;/u);
  assert.match(bars, /transform-origin:\s*left center;/u);
  assert.match(bars, /will-change:\s*transform;/u);
});

test("under reduced motion Vuetify's indeterminate bars stop sweeping and rest as a still partial bar", async () => {
  const reduced = reducedMotionPart(styleOf(await readSource("src/App.vue")));
  const bar = ".v-progress-linear:not(.v-progress-linear--variant-split)";
  assert.match(ruleBody(reduced, `${bar} .v-progress-linear__indeterminate:is(.long, .short)`), /animation:\s*none;/u,
    "neither bar animates");
  assert.match(ruleBody(reduced, `${bar}.v-progress-linear--reverse .v-progress-linear__indeterminate:is(.long, .short)`),
    /animation:\s*none;/u, "nor a reversed one, whose own animation rule is more specific");
  assert.match(ruleBody(reduced, `${bar} .v-progress-linear__indeterminate.long`), /transform:\s*scaleX\(0\.4\);/u,
    "the long bar rests partly filled");
  assert.match(ruleBody(reduced, `${bar} .v-progress-linear__indeterminate.short`), /transform:\s*scaleX\(0\);/u,
    "the short bar rests out of sight");
  assert.match(ruleBody(reduced, `${bar}.v-progress-linear--reverse .v-progress-linear__indeterminate.long`),
    /transform-origin:\s*right center;/u, "a reversed bar rests at its own start");
});
