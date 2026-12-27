import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { createColleagueActions } from "../../packages/vibe64-colleague/src/server/colleagueActions.js";
import {
  createColleagueUsageKnowledge, maxGuideBytes, maxGuideCharacters
} from "../../packages/vibe64-colleague/src/server/usageKnowledge.js";
import { NO_HOST_PANES } from "../../packages/vibe64-colleague/src/shared/navigationPanes.js";
import { IO_COUNTED, bytesRead } from "./processIo.js";

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "colleague-guides-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, usage: createColleagueUsageKnowledge({ directory }) };
}

test("usage discovery is bounded, searchable, deterministic and omits guide bodies", async t => {
  const { directory, usage } = await fixture(t);
  for (let i = 0; i < 23; i++) await writeFile(path.join(directory, `topic-${String(i).padStart(2, "0")}.md`),
    `# Task ${i}\n\nShort introduction.\n\n## Recovery\nClick Retry for a preview error.\n`);
  const first = await usage.topics();
  assert.equal(first.topics.length, 20);
  assert.equal(first.total, 23);
  assert.equal(first.nextOffset, 20);
  assert.ok(first.topics.every(topic => !Object.hasOwn(topic, "text")));
  const last = await usage.topics({ offset: first.nextOffset });
  assert.equal(last.topics.length, 3);
  assert.equal(last.hasMore, false);
  assert.deepEqual([...first.topics, ...last.topics].map(topic => topic.topicId),
    Array.from({ length: 23 }, (_, i) => `topic-${String(i).padStart(2, "0")}`));
  assert.equal((await usage.topics({ query: "PREVIEW Retry" })).total, 23);
  assert.equal((await usage.topics({ query: "not-present" })).total, 0);
});

// bytesRead counts what read calls read, which a guide's contents cost and a stat does not.
test("listing the topics again reads no guide that has not changed, at a few guides or a hundred large ones", IO_COUNTED, async t => {
  const guideText = (i, filler) => `# Task ${i}\n\nShort introduction.\n\n${"Detail line for the guide body.\n".repeat(filler)}`;
  async function repeatListingBytes(count) {
    const { directory, usage } = await fixture(t);
    for (let i = 0; i < count; i++) await writeFile(path.join(directory, `topic-${String(i).padStart(3, "0")}.md`), guideText(i, 400));
    await usage.topics();
    const before = bytesRead();
    const again = await usage.topics({ query: "detail" });
    const read = bytesRead() - before;
    assert.equal(again.total, count);
    return { directory, read, usage };
  }
  const few = await repeatListingBytes(5);
  const many = await repeatListingBytes(100);
  const oneGuide = Buffer.byteLength(guideText(0, 400));
  t.diagnostic(`repeat listing read ${few.read} bytes at 5 guides, ${many.read} at 100 (one guide is ${oneGuide} bytes)`);
  assert.ok(many.read - few.read < oneGuide,
    `a repeat listing read ${many.read} bytes at 100 guides and ${few.read} at 5: it grows with the guides' contents`);
  // A changed guide is read again.
  await writeFile(path.join(many.directory, "topic-007.md"), "# Changed task\n\nNew introduction.\n");
  const changed = (await many.usage.topics({ query: "changed" })).topics;
  assert.deepEqual(changed.map(topic => [topic.topicId, topic.title, topic.summary]), [["topic-007", "Changed task", "New introduction."]]);
});

test("guide lookup reads a complete Unicode document and refreshes documentation edits", async t => {
  const { directory, usage } = await fixture(t);
  const filename = path.join(directory, "preview.md");
  const text = "# Preview 🐈\n\nOpen Preview.\n\nChoose **Run**.\n";
  await writeFile(filename, text);
  assert.deepEqual(await usage.guide({ topicId: "preview" }), {
    ok: true, topicId: "preview", title: "Preview 🐈", summary: "Open Preview.", text
  });
  await writeFile(filename, text.replace("Run", "Restart preview"));
  assert.match((await usage.guide({ topicId: "preview" })).text, /Restart preview/u);
});

test("topic IDs cannot read outside released Markdown guides or follow links", async t => {
  const { directory, usage } = await fixture(t);
  const outside = path.join(directory, "private.txt");
  await writeFile(outside, "private sentinel");
  await symlink(outside, path.join(directory, "linked.md"));
  await mkdir(path.join(directory, "nested.md"));
  for (const topicId of ["../private", "/tmp/private", "preview.md", "nested/file", "", "a".repeat(65)]) {
    await assert.rejects(usage.guide({ topicId }), /topic ID/u);
  }
  const linked = await usage.guide({ topicId: "linked" });
  assert.equal(linked.ok, false);
  assert.doesNotMatch(JSON.stringify(linked), /private sentinel/u);
  assert.deepEqual((await usage.topics()).topics, []);
  assert.equal((await usage.guide({ topicId: "missing" })).ok, false);
});

test("missing releases and malformed or oversized guides give actionable failures", async t => {
  const { directory, usage } = await fixture(t);
  assert.equal((await createColleagueUsageKnowledge({ directory: path.join(directory, "missing") }).topics()).ok, false);
  await writeFile(path.join(directory, "large.md"), "# Large\n\n" + "x".repeat(maxGuideBytes));
  assert.match((await usage.guide({ topicId: "large" })).error, /too large/u);
  assert.equal((await usage.guide({ topicId: "large" })).ok, false);
  await writeFile(path.join(directory, "large.md"), "# Large\n\n" + "x".repeat(maxGuideCharacters));
  assert.deepEqual(await usage.guide({ topicId: "large" }), { ok: false, topicId: "large",
    error: "The large usage guide is longer than the 48,000 characters Colleague reads whole. Its application release needs a higher limit." });
  await writeFile(path.join(directory, "untitled.md"), "No heading\n");
  assert.deepEqual(await usage.guide({ topicId: "untitled" }), { ok: false, topicId: "untitled",
    error: "This usage guide has no title. Its release documentation needs correction." });
});

// The owner raised Colleague's complete guide read from 24,000 characters on 30 Nov 2026, so that guides keep their
// detail instead of being trimmed or split to fit it, and it rose again to 48,000 on 11 Dec 2026, when a host's test
// machines guide passed 32,000. A guide of 48,000 characters is read whole, even one written in three-byte characters,
// and one character more is refused.
test("a guide of up to 48,000 characters is read whole, whatever its bytes, and a longer one is refused", async t => {
  const { directory, usage } = await fixture(t);
  const text = "# Whole\n\n" + "→".repeat(48000 - "# Whole\n\n".length);
  await writeFile(path.join(directory, "whole.md"), text);
  const guide = await usage.guide({ topicId: "whole" });
  assert.equal(guide.text, text);
  assert.equal(Array.from(guide.text).length, 48000);
  await writeFile(path.join(directory, "whole.md"), `${text}→`);
  assert.deepEqual(await usage.guide({ topicId: "whole" }),
    { ok: false, topicId: "whole",
      error: "The whole usage guide is longer than the 48,000 characters Colleague reads whole. Its application release needs a higher limit." },
    "the refusal asks for the limit to be raised, never for the guide to be split or trimmed");
});

// Root reads a file of mode 0 like any other, so as root the unreadable guide is left out and the rest still runs.
const RUNS_AS_ROOT = process.getuid?.() === 0;

test("an oversized, untitled or unreadable guide is listed as unavailable without hiding the other topics", async t => {
  const { directory, usage } = await fixture(t);
  await writeFile(path.join(directory, "alpha.md"), "# Alpha\n\nOpen Alpha.\n");
  await writeFile(path.join(directory, "huge.md"), "# Huge\n\n" + "x".repeat(maxGuideCharacters));
  if (!RUNS_AS_ROOT) await writeFile(path.join(directory, "locked.md"), "# Locked\n\nlocked sentinel\n", { mode: 0 });
  await writeFile(path.join(directory, "untitled.md"), "No heading\n");
  await writeFile(path.join(directory, "zulu.md"), "# Zulu\n\nOpen Zulu.\n");
  const warnings = [];
  t.mock.method(console, "warn", warning => warnings.push(warning));
  const huge = { topicId: "huge",
    error: "The huge usage guide is longer than the 48,000 characters Colleague reads whole. Its application release needs a higher limit." };
  const locked = RUNS_AS_ROOT ? [] : [{ topicId: "locked", error: "This usage guide could not be read in this application release." }];
  assert.deepEqual(await usage.topics(), { ok: true, total: 4 + locked.length, hasMore: false, topics: [
    { topicId: "alpha", title: "Alpha", summary: "Open Alpha." },
    huge,
    ...locked,
    { topicId: "untitled", error: "This usage guide has no title. Its release documentation needs correction." },
    { topicId: "zulu", title: "Zulu", summary: "Open Zulu." }
  ] });
  assert.deepEqual((await usage.topics({ query: "huge" })).topics, [huge]);
  assert.equal((await usage.topics({ query: "x".repeat(20) })).total, 0);
  assert.deepEqual(warnings, [
    `Colleague usage guide ${path.join(directory, "huge.md")} (${maxGuideCharacters + 8} bytes, ${maxGuideCharacters + 8} characters)`
      + ` is unavailable: ${huge.error}`,
    ...(RUNS_AS_ROOT ? [] : [`Colleague usage guide ${path.join(directory, "locked.md")} (size unknown) is unavailable: EACCES: permission denied, open '${path.join(directory, "locked.md")}'`]),
    `Colleague usage guide ${path.join(directory, "untitled.md")} (11 bytes, 11 characters) is unavailable: This usage guide has no title. Its release documentation needs correction.`
  ], "each refused guide is logged once, however often the list is read");
  assert.deepEqual(await usage.guide({ topicId: "huge" }), { ok: false, topicId: "huge", error: huge.error },
    "the guide the list shows as unavailable is read as unavailable, with the same reason, never as an internal failure");
});

test("usage actions share native authentication, require no project and validate all inputs", async t => {
  const { directory, usage } = await fixture(t);
  await writeFile(path.join(directory, "preview.md"), "# Preview\n\nChoose Run.\n");
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  let user = { uid: "member-1", username: "member", role: "member" };
  registerVibe64ActionContext(actions, { resolveUser: async () => user,
    authorizeProject: () => { assert.fail("Usage lookup must not open or authorize a project."); } });
  const definitions = createColleagueActions({ colleague: {}, usage, navigationPanes: NO_HOST_PANES }).filter(definition => definition.id.includes(".usage."));
  assert.equal(definitions.length, 2);
  assert.ok(definitions.every(definition => definition.kind === "query"));
  actions.register({ contributorId: "usage-proof", domain: "vibe64", actions: definitions.map(definition => ({
    channels: ["api", "automation"], surfaces: ["app"], ...definition
  })) });
  const execute = (operation, input = {}, context = {}) => actions.execute({
    actionId: `vibe64.colleague.usage.${operation}.read`, input, context: { surface: "app", channel: "automation", ...context }
  });
  await writeFile(path.join(directory, "untitled.md"), "No heading\n");
  t.mock.method(console, "warn", () => {});
  assert.deepEqual((await execute("topics")).topics, [{ topicId: "preview", title: "Preview", summary: "Choose Run." },
    { topicId: "untitled", error: "This usage guide has no title. Its release documentation needs correction." }]);
  assert.equal((await execute("guide", { topicId: "preview" })).text, "# Preview\n\nChoose Run.\n");
  for (const input of [{ limit: 21 }, { offset: -1 }, { query: "x".repeat(201) }]) await assert.rejects(execute("topics", input));
  await assert.rejects(execute("guide"));
  await assert.rejects(execute("topics", {}, { vibe64Action: { user } }), /authority is resolved/u);
  user = null;
  await assert.rejects(execute("topics"), /Log in/u);
  await assert.rejects(execute("guide", { topicId: "preview" }), /Log in/u);
});

test("all shipped public usage topics are discoverable and fit a complete bounded read", async () => {
  const directory = new URL("../../docs/colleague-usage/", import.meta.url);
  const usage = createColleagueUsageKnowledge({ directory: fileURLToPath(directory) });
  const filenames = (await readdir(directory)).filter(name => name.endsWith(".md")).sort();
  for (const filename of filenames) {
    const characters = Array.from(await readFile(new URL(filename, directory), "utf8")).length;
    assert.ok(characters <= maxGuideCharacters,
      `${filename} has ${characters} characters, more than the ${maxGuideCharacters} Colleague reads whole: raise maxGuideCharacters `
      + "in usageKnowledge.js with room to grow, as the owner decided on 30 Nov 2026, rather than trimming the guide or moving its "
      + "detail out.");
  }
  const topics = [];
  let offset = 0;
  for (;;) {
    const page = await usage.topics({ offset });
    topics.push(...page.topics);
    if (!page.hasMore) break;
    offset = page.nextOffset;
  }
  assert.deepEqual(topics.map(topic => `${topic.topicId}.md`), filenames);
  assert.deepEqual(topics.filter(topic => topic.error), [], "every shipped guide must be readable");
  for (const topic of topics) {
    const guide = await usage.guide({ topicId: topic.topicId });
    assert.equal(guide.ok, true);
    assert.ok(guide.text.length > 40);
  }
  const authoring = await usage.topics({ query: "author lesson publish" });
  assert.ok(authoring.topics.some(topic => topic.topicId === "lesson-authoring"));
});

// Onboarding lists the pinned Genesis template catalogue as it is, so the starter guide Colleague answers from names
// each JSKIT starter it offers, by the name onboarding shows without its technology's prefix.
test("the starter guide names every JSKIT starter the pinned Genesis catalogue offers", async () => {
  const catalogue = JSON.parse(await readFile(createRequire(import.meta.url).resolve("genesis-stack/genesis.templates.json"), "utf8"));
  const guide = await readFile(new URL("../../docs/colleague-usage/starter-apps.md", import.meta.url), "utf8");
  const starters = catalogue.templates.filter(template => template.technology === "jskit");
  assert.ok(starters.length > 0, "the pinned catalogue offers JSKIT starters");
  for (const { name } of starters) {
    const shown = name.replace(/^JSKIT · /u, "");
    assert.ok(guide.includes(`**${shown}**`), `docs/colleague-usage/starter-apps.md names the JSKIT starter **${shown}**`);
  }
});
