// The documentation site (docs/site, built with VitePress and published under the repository's GitHub Pages base):
// every link of its navigation and its pages opens one of its pages, and its stylesheet keeps VitePress's own
// navigation and outline where it adds its marketing layout.

import assert from "node:assert/strict";
import { access, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import siteConfig from "../../docs/site/.vitepress/config.mjs";

const siteRoot = fileURLToPath(new URL("../../docs/site/", import.meta.url));

/** The page a site link opens (cleanUrls: `/a` is `a.md`, `/a/` is `a/index.md`), or null outside the site. */
function pageOf(link) {
  if (!link.startsWith("/") || link.startsWith("//")) return null;
  const route = link.split(/[?#]/u)[0];
  return path.join(siteRoot, route.endsWith("/") ? `${route}index.md` : `${route}.md`);
}

async function missingPages(links) {
  const missing = [];
  for (const link of links) {
    const page = pageOf(link);
    if (page) await access(page).catch(() => missing.push(link));
  }
  return missing;
}

async function sitePages() {
  const names = await readdir(siteRoot, { recursive: true });
  const pages = names.filter((name) => name.endsWith(".md") && !name.split(path.sep).some((part) => part.startsWith(".")));
  return Promise.all(pages.map(async (name) => ({ name, text: await readFile(path.join(siteRoot, name), "utf8") })));
}

test("every navigation entry of both sites opens a page of the docs site", async () => {
  const navs = [siteConfig.themeConfig.nav, ...Object.values(siteConfig.locales).map((locale) => locale.themeConfig?.nav || [])];
  const links = navs.flat().map((entry) => entry.link);
  assert.ok(links.length > 0);
  assert.deepEqual(await missingPages(links), []);
});

// VitePress adds the site's base (`/<repository>/` on GitHub Pages) to markdown links and the theme's own links, never
// to a raw HTML href: one written `/page` leaves the published site.
test("a page's raw HTML links reach its pages through the site's base", async () => {
  const unbased = [];
  const based = [];
  for (const { name, text } of await sitePages()) {
    for (const [href] of text.matchAll(/(?<![:\w-])href="\/[^"]*"/gu)) unbased.push(`${name}: ${href}`);
    for (const [, link] of text.matchAll(/withBase\('([^']+)'\)/gu)) based.push(link);
  }
  assert.deepEqual(unbased, [], "write an in-site link in raw HTML as :href=\"withBase('/page')\"");
  assert.ok(based.length > 0);
  assert.deepEqual(await missingPages(based), []);
});

/** The style rules of a stylesheet: each with its selectors, its declarations and the @media preludes around it. */
function styleRules(css) {
  const rules = [];
  const open = [];
  let buffer = "";
  for (const char of css.replace(/\/\*[\s\S]*?\*\//gu, "")) {
    const inDeclarations = open.length > 0 && !open.at(-1).startsWith("@");
    if (char === "{") {
      open.push(buffer.trim());
      buffer = "";
    } else if (char === "}") {
      const prelude = open.pop();
      if (!prelude.startsWith("@")) {
        rules.push({
          selectors: prelude.split(",").map((selector) => selector.trim()),
          declarations: buffer,
          media: open.filter((entry) => entry.startsWith("@media"))
        });
      }
      buffer = "";
    } else if (char === ";" && !inDeclarations) {
      buffer = "";
    } else {
      buffer += char;
    }
  }
  return rules;
}

const hides = (rule) => /(?:^|;)\s*display\s*:\s*none\b/u.test(rule.declarations);
/** The narrowest viewport a rule applies at: its @media min-width, 0 for every width. */
const fromWidth = (rule) => Math.max(0, ...rule.media.map((prelude) => Number(/min-width:\s*(\d+)px/u.exec(prelude)?.[1] || 0)));

const customCss = await readFile(path.join(siteRoot, ".vitepress/theme/custom.css"), "utf8");

// Below 768 px VitePress hides its navigation menu (VPNavBarMenu.vue) and shows the hamburger that opens it.
test("below VitePress's 768 px breakpoint the hamburger that opens the navigation stays", () => {
  const hiding = styleRules(customCss)
    .filter((rule) => hides(rule) && rule.selectors.some((selector) => selector.includes(".VPNavBarHamburger")))
    .filter((rule) => fromWidth(rule) < 768);
  assert.deepEqual(hiding.map((rule) => rule.selectors.join(", ")), []);
});

// The theme's colours are light only: a dark device must not get VitePress's light dark-mode text on them.
test("the site has one appearance, the light one", () => {
  assert.equal(siteConfig.appearance, false);
});

// The marketing pages (`<main class="vibe-marketing">`) run full width with no outline; a plain doc page such as the
// technical reference keeps VitePress's padded column, and its "On this page" bar where VitePress's nav is not fixed.
test("the marketing layout's overrides of VitePress's doc page apply to marketing pages only", () => {
  const unscoped = [];
  for (const rule of styleRules(customCss)) {
    for (const selector of rule.selectors.filter((entry) => !entry.includes("vibe-marketing"))) {
      if (selector.includes(".VPLocalNav") && hides(rule) && fromWidth(rule) < 960) unscoped.push(selector);
      if (/\.VPDoc\b.*\.(?:container|content|content-container)\b/u.test(selector) &&
        /(?:^|;)\s*(?:padding|max-width)\s*:/u.test(rule.declarations)) unscoped.push(selector);
    }
  }
  assert.deepEqual(unscoped, []);
});
