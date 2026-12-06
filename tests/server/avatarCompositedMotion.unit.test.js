// 7 Dec 2026: the Studio kept a laptop's CPU busy while idle: the Colleague avatar animated shapes inside one SVG,
// which Chrome restyles and repaints every frame. Its animations stay, but each moving part is an HTML layer of its
// own, moved only by transform or opacity, which Chrome composites off the main thread.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const CLIENT = new URL("../../packages/vibe64-voice/src/client/", import.meta.url);
const read = (name) => readFile(new URL(name, CLIENT), "utf8");
const ARTWORKS = ["MercIllustratedAvatar.vue", "MercBlueMangaIllustratedAvatar.vue"];

/** The motion stylesheet's rules outside @keyframes, as [selector, body]. */
function rules(css) {
  const flat = css.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/gu, "");
  return [...flat.matchAll(/([^{}@]+)\{([^{}]*)\}/gu)].map((match) => [match[1].trim(), match[2]]);
}

test("the avatar animates and moves only its HTML layers, and only by transform or opacity", async () => {
  const css = await read("mercAvatarMotion.css");
  const moving = rules(css).filter(([, body]) => /\b(?:animation|transform|transition)\s*:/u.test(body) && !/animation:\s*none/u.test(body));
  assert.ok(moving.length > 10, "the animations stay");
  for (const [selector] of moving) {
    for (const part of selector.split(",")) assert.match(part.trim(), /\.merc-avatar__layer-[\w-]+$/u, `${part.trim()} moves an SVG shape`);
  }
  for (const [, frames] of css.matchAll(/@keyframes [\w-]+ \{([\s\S]*?)\n\}/gu)) {
    for (const [, property] of frames.matchAll(/([\w-]+)\s*:/gu)) assert.ok(["transform", "opacity"].includes(property), property);
  }
  assert.doesNotMatch(css, /\dpx\b/u, "moves are percentages of the artwork, the same at every size");
  assert.match(css, /\.merc-avatar__layer \{[^}]*will-change: transform/u);
});

test("each artwork draws every moving part in a layer of its own, holding its own SVG", async () => {
  for (const name of ARTWORKS) {
    const artwork = await read(name);
    assert.match(artwork, /<div\s+aria-label="[^"]+"\s+class="merc-avatar[\s"]/u, `${name}: the avatar is an HTML box`);
    for (const layer of ["body", "shirt", "head-gesture", "head", "brow--left", "brow--right", "eyes", "gaze", "mouth"]) {
      assert.match(artwork, new RegExp(`<div class="merc-avatar__layer [^"]*merc-avatar__layer-${layer}\\b[^>]*style="transform-origin: [\\d.]+%? [\\d.]+%?"`, "u"),
        `${name}: ${layer}`);
    }
    assert.equal((artwork.match(/<svg class="merc-avatar__art" viewBox="0 0 320 320"/gu) || []).length > 8, true, name);
  }
});
