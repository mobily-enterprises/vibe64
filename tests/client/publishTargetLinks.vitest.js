// A publishing target card links to the page its destination named: an address a hostile or compromised destination
// answers (javascript:, data:) never becomes a link in the editor's own page; an http or https one does.
import { createSSRApp } from "vue";
import { renderToString } from "@vue/server-renderer";
import { createVuetify } from "vuetify";
import { expect, it } from "vitest";

import GithubReleasesCard from "../../packages/vibe64-publishing/src/client/cards/GithubReleasesCard.vue";
import TargetCard from "../../packages/vibe64-publishing/src/client/cards/TargetCard.vue";

function render(component, props) {
  const view = createSSRApp(component, props);
  view.use(createVuetify({ ssr: true }));
  return renderToString(view);
}

const HOSTILE = ["javascript:fetch('/api/vibe64/sessions')", "JavaScript:alert(1)", "data:text/html,<script>alert(1)</script>"];
const latest = (proof) => ({ version: "1.0.0", at: new Date().toISOString(), checksum: `sha256:${"9".repeat(64)}`, proof });

function hrefs(html) {
  return [...html.matchAll(/href="([^"]*)"/gu)].map((match) => match[1].replaceAll("&amp;", "&"));
}

it("a GitHub release's page is a link only when it is an http or https address", async () => {
  for (const url of HOSTILE) {
    const html = await render(GithubReleasesCard, {
      target: { id: "notes-release", destination: "github-releases", package: "notes", settings: { repository: "ada/notes" }, latest: latest({ tag: "v1.0.0", url }) }
    });
    expect(hrefs(html), url).toEqual([]);
    expect(html, url).not.toContain("Open release");
  }
  const page = "https://github.com/ada/notes/releases/tag/v1.0.0";
  const html = await render(GithubReleasesCard, {
    target: { id: "notes-release", destination: "github-releases", package: "notes", settings: { repository: "ada/notes" }, latest: latest({ tag: "v1.0.0", url: page }) }
  });
  expect(hrefs(html)).toEqual([page]);
});

it("a page the destination named is a View link only when it is an http or https address", async () => {
  for (const page of HOSTILE) {
    const html = await render(TargetCard, {
      target: { id: "kit-pypi", destination: "pypi", package: "kit", latest: latest({ project: "kit", page }) },
      destination: { label: "PyPI" }
    });
    expect(hrefs(html), page).toEqual([]);
    expect(html, page).not.toContain("View 1.0.0");
  }
  const page = "https://pypi.example/project/kit/1.0.0/";
  const html = await render(TargetCard, {
    target: { id: "kit-pypi", destination: "pypi", package: "kit", latest: latest({ project: "kit", page }) },
    destination: { label: "PyPI" }
  });
  expect(hrefs(html)).toEqual([page]);
});
