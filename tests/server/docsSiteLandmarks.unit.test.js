// The docs site's pages sit inside VitePress's own `<main>`, so they add no second landmark, name a group only where
// the name is announced, and keep every block inside the centred, padded column of the marketing layout.

import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const siteRoot = fileURLToPath(new URL("../../docs/site/", import.meta.url));

async function sitePages() {
  const names = await readdir(siteRoot, { recursive: true });
  const pages = names.filter((name) => name.endsWith(".md") && !name.split(path.sep).some((part) => part.startsWith(".") || part === "node_modules"));
  return Promise.all(pages.map(async (name) => ({ name, text: await readFile(path.join(siteRoot, name), "utf8") })));
}

test("no page of the site nests a main landmark inside VitePress's own", async () => {
  const nested = (await sitePages()).filter(({ text }) => /<\/?main\b/u.test(text)).map(({ name }) => name);
  assert.deepEqual(nested, []);
});

test("an aria-label on the site's pages sits on an element with a role", async () => {
  const unnamed = [];
  for (const { name, text } of await sitePages()) {
    for (const [tag] of text.matchAll(/<div\b[^>]*\baria-label=[^>]*>/gu)) {
      if (!/\brole=/u.test(tag)) unnamed.push(`${name}: ${tag}`);
    }
  }
  assert.deepEqual(unnamed, []);
});

test("every heading of a marketing page sits inside a centred section, not directly in the full-width wrapper", async () => {
  const stray = [];
  for (const { name, text } of await sitePages()) {
    if (!text.includes('class="vibe-marketing')) continue;
    let depth = 0;
    for (const line of text.split("\n")) {
      if (/^<section\b/u.test(line)) depth += 1;
      else if (/^<\/section>/u.test(line)) depth -= 1;
      else if (/^#{1,6} /u.test(line) && depth === 0) stray.push(`${name}: ${line}`);
    }
  }
  assert.deepEqual(stray, []);
});
