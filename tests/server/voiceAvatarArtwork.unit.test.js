import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const AVATAR_MOTION_URL = new URL(import.meta.resolve("@jskit-ai/assistant-voice/client").replace(/index\.js$/, "voiceAvatar.js"));
const MERC_AVATAR_URL = new URL(
  "../../packages/vibe64-voice/src/client/MercAvatar.vue",
  import.meta.url
);
const MERC_ILLUSTRATED_AVATAR_URL = new URL(
  "../../packages/vibe64-voice/src/client/MercIllustratedAvatar.vue",
  import.meta.url
);
const MERC_BLUE_MANGA_ILLUSTRATED_AVATAR_URL = new URL(
  "../../packages/vibe64-voice/src/client/MercBlueMangaIllustratedAvatar.vue",
  import.meta.url
);
const MERC_AVATAR_STYLE_URL = new URL(
  "../../packages/vibe64-voice/src/client/mercAvatarMotion.css",
  import.meta.url
);

async function readBlueMangaAvatar() {
  const files = [MERC_BLUE_MANGA_ILLUSTRATED_AVATAR_URL, MERC_AVATAR_STYLE_URL, AVATAR_MOTION_URL];
  return (await Promise.all(files.map((url) => readFile(url, "utf8")))).join("");
}

function assertAvatarExpressionCycle(avatar, constantName, state) {
  const expressionList = avatar.match(new RegExp(
    `const ${constantName} = Object\\.freeze\\(\\[([\\s\\S]*?)\\]\\);`,
    "u"
  ));
  assert.ok(expressionList);
  const expressions = [...expressionList[1].matchAll(/"([a-z-]+)"/gu)]
    .map((match) => match[1]);

  assert.equal(expressions.length, 6);
  assert.equal(new Set(expressions).size, 6);
  for (const expression of expressions) {
    assert.match(avatar, new RegExp(`\\.merc-avatar--${state}-${expression}\\b`, "u"));
  }
}

test("the Colleague avatar chooses between the Merc and Yu artworks", async () => {
  const [canonicalAvatar, blueMangaIllustration, originalAvatar, sharedStyle] = await Promise.all([
    readFile(MERC_AVATAR_URL, "utf8"),
    readFile(MERC_BLUE_MANGA_ILLUSTRATED_AVATAR_URL, "utf8"),
    readFile(MERC_ILLUSTRATED_AVATAR_URL, "utf8"),
    readFile(MERC_AVATAR_STYLE_URL, "utf8")
  ]);

  const colleague = await readFile(new URL("../../src/components/Vibe64LocalColleagueHost.vue", import.meta.url), "utf8");
  const voiceExports = await readFile(new URL("../../packages/vibe64-voice/src/client/index.js", import.meta.url), "utf8");
  assert.match(colleague, /<Vibe64ColleagueAvatar/u);
  assert.match(voiceExports, /Vibe64ColleagueAvatar.*MercAvatar/u);
  for (const artwork of [canonicalAvatar, blueMangaIllustration, originalAvatar]) assert.doesNotMatch(artwork, /appearance|girlVariant/u);
  // What each artwork draws, what a screen reader announces and which mouth each pose shows are rendered in
  // tests/client/voiceAvatarIdleCycle.vitest.js and tests/client/voiceAvatarArtworkRendering.vitest.js.
  for (const artwork of [blueMangaIllustration, originalAvatar]) {
    assert.match(artwork, /<style scoped src="\.\/mercAvatarMotion\.css"><\/style>/u);
  }
  assert.match(sharedStyle, /prefers-reduced-motion: reduce/u);
});

test("the fifth avatar rests in a soft smile and its idle gestures warm it", async () => {
  const avatar = await readBlueMangaAvatar();

  assert.match(avatar, /return IDLE_MOUTH_POSES\[idleGesture\.value\] \|\| "soft-smile";/u);
  assert.match(avatar, /"tiny-nod": "warm-smile"[\s\S]*?"curious-tilt": "warm-smile"/u);
  assert.match(avatar, /"smile-brighten": "smile"/u);
});

test("Merc cycles ten distinct idle gestures without competing with active voice states", async () => {
  const avatar = await readBlueMangaAvatar();
  const gestureList = avatar.match(/const IDLE_GESTURES = Object\.freeze\(\[([\s\S]*?)\]\);/u);
  assert.ok(gestureList);
  const gestures = [...gestureList[1].matchAll(/"([a-z-]+)"/gu)].map((match) => match[1]);

  assert.equal(gestures.length, 10);
  assert.equal(new Set(gestures).size, 10);
  for (const gesture of gestures) {
    assert.match(avatar, new RegExp(`\\.merc-avatar--gesture-${gesture}\\b`, "u"));
    assert.match(avatar, new RegExp(`@keyframes merc-gesture-${gesture}\\b`, "u"));
  }
  assert.match(avatar, /expression\.value !== "idle"/u);
  assert.match(avatar, /prefers-reduced-motion: reduce/u);
  // The gesture layer holds the head layer, so a gesture moves the head as it breathes.
  assert.match(avatar, /merc-avatar__layer-head-gesture"[^>]*>\s*<div class="merc-avatar__layer merc-avatar__layer-head"/u);
});

test("Merc keeps soft and warm idle smiles with a rare big smile while preserving speech poses", async () => {
  const avatar = await readBlueMangaAvatar();
  const mouthPoseList = avatar.match(/const IDLE_MOUTH_POSES = Object\.freeze\(\{([\s\S]*?)\}\);/u);
  assert.ok(mouthPoseList);
  const idleMouthPoses = Object.fromEntries(
    [...mouthPoseList[1].matchAll(/"([a-z-]+)": "([a-z-]+)"/gu)]
      .map((match) => [match[1], match[2]])
  );

  assert.deepEqual(idleMouthPoses, {
    "curious-tilt": "warm-smile",
    "friendly-lean": "warm-smile",
    "smile-brighten": "smile",
    "tiny-nod": "warm-smile"
  });
  assert.doesNotMatch(mouthPoseList[1], /round/u);
  assert.match(avatar, /return IDLE_MOUTH_POSES\[idleGesture\.value\] \|\| "soft-smile";/u);
  assert.match(avatar, /expression\.value === "thinking"[\s\S]*?THINKING_MOUTH_POSES\[activeExpression\.value\] \|\| "thoughtful"/u);
  assert.match(avatar, /const pose = String\(props\.mouthPose \|\| "closed"\);/u);
});

test("Merc cycles a distinct series of thoughtful expressions while an assistant turn is active", async () => {
  const avatar = await readBlueMangaAvatar();
  assertAvatarExpressionCycle(avatar, "THINKING_EXPRESSIONS", "thinking");
  assert.match(avatar, /activeExpressionIndexes\[state\] = \(index \+ 1\) % sequence\.length/u);
  assert.match(avatar, /ACTIVE_EXPRESSION_DURATION_MS\[state\]/u);
});

test("Merc gives recording, message delivery, and active thinking their own varied faces", async () => {
  const avatar = await readBlueMangaAvatar();
  for (const [constantName, state] of [
    ["LISTENING_EXPRESSIONS", "listening"],
    ["PRE_THINKING_EXPRESSIONS", "pre-thinking"],
    ["THINKING_EXPRESSIONS", "thinking"]
  ]) {
    assertAvatarExpressionCycle(avatar, constantName, state);
  }
  assert.match(avatar, /"pre-thinking": Math\.floor\(Math\.random\(\) \* PRE_THINKING_EXPRESSIONS\.length\)/u);
  assert.match(avatar, /prefers-reduced-motion: reduce/u);
});
