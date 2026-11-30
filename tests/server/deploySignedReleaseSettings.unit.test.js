import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createMobilynetAdapter } from "../../packages/vibe64-deploy/src/adapters/mobilynet/index.js";
import { createMobilynetClient } from "../../packages/vibe64-deploy/src/adapters/mobilynet/client.js";
import { ENGINE_SCOPES, createMobilynetStandIn } from "../../packages/vibe64-deploy/src/adapters/mobilynet/standIn.js";
import { signedRelease } from "../../packages/vibe64-deploy/src/signedRelease.js";
import { MACHINE_SCOPES, OLD_VERSION, prebuiltDeclaration, prebuiltRelease, releaseKey } from "./vibe64DeployPrebuiltHelpers.js";
import { AT } from "./vibe64DeployStandInHelpers.js";

// A signed release sends the app's plain settings, the Production Env's, with each release (the owner's decision of 30
// Nov 2026): the host gives the release's command V64_RELEASE_SETTINGS, which writes each into the release's own
// declaration as a `value`, so the release key signs them with the rest of the release and mobilynet takes them as the
// release's alone. Every secret is set only at mobilynet: mobilynet's own marks decide which names are, and the release
// refuses each, before anything is built (by the marks of the release the app runs) and after (by the built release's),
// naming where it is set; a name the built release doesn't declare, or doesn't fix at the value given, fails it before
// anyone is asked to sign.

const SIGNED = Object.freeze({ name: "Shop release", argv: ["sh", "release/signed-release.sh"] });
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
// The shop's settings as mobilynet reports them on its app: two plain ones, an ordinary secret, and a root key its
// installation's operator alone sets.
const DECLARED = Object.freeze([
  { name: "SHOP_BANNER", type: "string", required: true, description: "The banner." },
  { name: "SHOP_LIMIT", type: "integer", description: "How many at once." },
  { name: "SHOP_API_KEY", type: "string", secret: true, description: "The payment provider's key." },
  { name: "SHOP_ROOT_KEY", type: "string", secret: true, operatorOnly: true, description: "Seals what the shop keeps." },
  { name: "SHOP_OWNERS", type: "string", operatorOnly: true, description: "Who owns the shop." }
]);
const SETTINGS = Object.freeze({ SHOP_LIMIT: "5", SHOP_BANNER: "Winter sale" });

/** The shop's declaration with each setting as `DECLARED` has it, and `fixed` as the values its release fixes. */
function declarationFixing(fixed, declared = DECLARED) {
  const settings = Object.fromEntries(declared.map(({ name, type, secret, required, description, operatorOnly }) => [name, {
    type, ...(secret ? { secret } : {}), ...(required && !Object.hasOwn(fixed, name) ? { required } : {}), description,
    ...(operatorOnly ? { operatorOnly } : {}), ...(Object.hasOwn(fixed, name) ? { value: fixed[name] } : {})
  }]));
  return { ...prebuiltDeclaration("shop"), settings };
}

/** What mobilynet's release command does with V64_RELEASE_SETTINGS: each value, of its declared type, the release fixes. */
function fixedOf(env, declared = DECLARED) {
  const given = JSON.parse(env.V64_RELEASE_SETTINGS);
  const typeOf = new Map(declared.map((one) => [one.name, one.type]));
  return Object.fromEntries(Object.entries(given).map(([name, text]) => [name, typeOf.get(name) === "integer" ? Number(text) : text]));
}

/**
 * The stand-in with one machine running the shop's app, whose release declares DECLARED, the project's release key,
 * and the host's parts: a runner whose release writes its declaration as `declare` makes it from the command's
 * environment (mobilynet's, by default: fixing what V64_RELEASE_SETTINGS gives), the record's store and the report.
 * @param {import("node:test").TestContext} t @param {{ declare?: (env: any) => object }} [options]
 */
function settingsWorld(t, { declare = (env) => declarationFixing(fixedOf(env)) } = {}) {
  const standIn = createMobilynetStandIn({ now: () => AT });
  const { projectId } = standIn;
  const vps = standIn.machines.add(projectId, { name: "web1" });
  standIn.machines.addApp(vps, { name: "shop", version: OLD_VERSION, declaredSettings: DECLARED });
  const key = releaseKey();
  standIn.addReleaseKey(projectId, { name: "Release key", publicKey: key.publicKey });
  const token = standIn.addKey({ projectId, scopes: [...ENGINE_SCOPES, ...MACHINE_SCOPES] });
  const adapter = createMobilynetAdapter({ client: createMobilynetClient({ baseUrl: standIn.baseUrl, credential: token, fetch: standIn.fetch }), project: projectId });
  const folder = mkdtempSync(path.join(tmpdir(), "vibe64-signed-settings-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const builds = [];
  const releases = [];
  const build = async ({ argv, commit, env }) => {
    builds.push({ argv, commit, env: { ...env } });
    const releaseDir = mkdtempSync(path.join(folder, "release-"));
    const made = prebuiltRelease({ key: env.V64_RELEASE_KEY, release: commit, declaration: declare(env) });
    releases.push(made);
    writeFileSync(path.join(releaseDir, "output.tar"), made.output);
    writeFileSync(path.join(releaseDir, "manifest.json"), made.manifest);
    return { releaseDir };
  };
  const kept = { record: null };
  const save = (record) => {
    kept.record = JSON.parse(JSON.stringify(record));
  };
  const parts = { adapter, release: SIGNED, save, build, report: () => {}, pause: () => standIn.advance() };
  return { standIn, vps, key, builds, releases, kept, parts, start: { commit: COMMIT, target: { vps, app: "shop" }, key: key.fingerprint } };
}

/** What the engine asked mobilynet to change: every request but a read. */
const writes = (standIn) => standIn.requests().filter((one) => one.method !== "GET").map((one) => [one.method, one.path, one.status]);

/** Awaits a call the engine must refuse, answering the refusal. */
async function refused(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return assert.fail("the engine went on where it should refuse");
}

test("a signed release gives its command the Production Env's plain settings, and the release that fixes each at its value is signed and handed over with them", async (t) => {
  const { standIn, vps, key, builds, releases, kept, parts, start } = settingsWorld(t);

  const built = await signedRelease({ ...parts, record: null, start, settings: SETTINGS });
  assert.equal(built.outcome, "signature");
  // The command is given them as one JSON object, by name, beside the commit and the key.
  assert.deepEqual(builds.map((one) => one.env), [{
    V64_COMMIT: COMMIT, V64_RELEASE_KEY: key.fingerprint, V64_RELEASE_SETTINGS: JSON.stringify({ SHOP_BANNER: "Winter sale", SHOP_LIMIT: "5" })
  }]);
  // The record keeps the names the release sends, never their values.
  assert.deepEqual(kept.record.releases.at(-1).settings, ["SHOP_BANNER", "SHOP_LIMIT"]);
  assert.doesNotMatch(JSON.stringify(kept.record), /Winter sale/u);

  // Signed and handed over: the output mobilynet takes is the one whose declaration fixes them.
  const live = await signedRelease({ ...parts, record: kept.record, signature: key.sign(releases[0].manifest) });
  assert.equal(live.outcome, "live");
  assert.deepEqual(writes(standIn), [["POST", `/v1/vps/${vps}/apps/shop/releases`, 202]]);

  // A release that sends none gives its command an empty object, and checks nothing of its declaration.
  const none = settingsWorld(t, { declare: () => prebuiltDeclaration("shop") });
  assert.equal((await signedRelease({ ...none.parts, record: null, start: none.start })).outcome, "signature");
  assert.equal(none.builds[0].env.V64_RELEASE_SETTINGS, "{}");
  assert.deepEqual(none.kept.record.releases.at(-1).settings, []);
});

test("a secret or a root key in the Production Env is refused before anything is built, naming where mobilynet sets it", async (t) => {
  const { standIn, vps, builds, kept, parts, start } = settingsWorld(t);
  const refusal = async (settings) => {
    const error = await refused(signedRelease({ ...parts, record: null, start, settings }));
    assert.deepEqual([error.code, error.status], ["production_signed_release_settings_refused", 422]);
    return error.message;
  };

  // An ordinary secret: the app's settings at mobilynet.
  assert.equal(await refusal({ ...SETTINGS, SHOP_API_KEY: "sk_live_x" }),
    `SHOP_API_KEY is a secret of shop: set it at mobilynet, in the app's settings (mn app set ${vps} shop --secret SHOP_API_KEY=…), never in the Production Env.`);
  // A root key, secret or not: the installation's operator's alone. Each name in its own sentence, by name.
  assert.equal(await refusal({ SHOP_ROOT_KEY: "x", SHOP_OWNERS: "owner@example.com" }),
    "SHOP_OWNERS is the installation operator's alone at mobilynet: it is set only through mng control restore --env, never in the Production Env. "
      + "SHOP_ROOT_KEY is the installation operator's alone at mobilynet: it is set only through mng control restore --env, never in the Production Env.");
  // The values given never reach the refusal.
  assert.doesNotMatch(await refusal({ SHOP_API_KEY: "sk_live_x" }), /sk_live_x/u);

  // Settings that aren't names with text are refused too.
  for (const wrong of [{ "1BAD": "x" }, { SHOP_LIMIT: 5 }, ["SHOP_BANNER"], "SHOP_BANNER=x"]) {
    const error = await refused(signedRelease({ ...parts, record: null, start, settings: wrong }));
    assert.deepEqual([error.code, error.status], ["production_signed_release_settings_invalid", 422], JSON.stringify(wrong));
  }

  assert.equal(builds.length, 0, "nothing is built");
  assert.equal(kept.record, null, "nothing is recorded");
  assert.deepEqual(writes(standIn), [], "nothing is asked of mobilynet");
});

test("a name the built release doesn't declare, marks secret, or doesn't fix at the value given fails the release before anyone signs it", async (t) => {
  /** A release built as `declare` makes it, sending `settings`: it fails with `words(world)`, before anyone signs it. */
  const fails = async (declare, settings, words) => {
    const world = settingsWorld(t, { declare });
    const ended = await signedRelease({ ...world.parts, record: null, start: world.start, settings });
    assert.deepEqual([ended.outcome, ended.message], ["failed", typeof words === "function" ? words(world) : words]);
    assert.equal(world.kept.record.releases.at(-1).state, "failed");
    assert.equal(world.builds.length, 1, "it was built");
    assert.deepEqual(writes(world.standIn), [], "nothing is handed over, and nobody is asked to sign");
  };
  const notFixed = (name) => `The release doesn't fix ${name} at the value the Production Env gives: its command must write `
    + "V64_RELEASE_SETTINGS into the release's mobilynet.json.";

  // An unknown name: neither the app's release nor the one built declares it.
  await fails(() => declarationFixing({}), { SHOP_COLOUR: "blue" },
    "SHOP_COLOUR isn't a setting shop's release declares: remove it from the Production Env.");
  // A command that ignores V64_RELEASE_SETTINGS (a release script from before it) leaves the declaration as the commit
  // has it: a setting it declares isn't fixed, and one it doesn't declare isn't there.
  await fails(() => declarationFixing({}), { SHOP_BANNER: "Winter sale" }, notFixed("SHOP_BANNER"));
  await fails(() => prebuiltDeclaration("shop"), { SHOP_BANNER: "Winter sale" },
    "SHOP_BANNER isn't a setting shop's release declares: remove it from the Production Env.");
  // A value the release fixes otherwise, or as text other than the one given.
  await fails(() => declarationFixing({ SHOP_LIMIT: 50 }), { SHOP_LIMIT: "5" }, notFixed("SHOP_LIMIT"));
  await fails(() => declarationFixing({ SHOP_LIMIT: 5 }), { SHOP_LIMIT: "05" }, notFixed("SHOP_LIMIT"));
  // The new release makes a plain setting a secret, or keeps one for the installation's operator: its own marks refuse it.
  const marked = (name, mark) => DECLARED.map((one) => (one.name === name ? { ...one, ...mark } : one));
  await fails((env) => declarationFixing(fixedOf(env), marked("SHOP_BANNER", { secret: true })), { SHOP_BANNER: "Winter sale" },
    ({ vps }) => `SHOP_BANNER is a secret of shop: set it at mobilynet, in the app's settings (mn app set ${vps} shop --secret SHOP_BANNER=…), never in the Production Env.`);
  await fails((env) => declarationFixing(fixedOf(env), marked("SHOP_LIMIT", { operatorOnly: true })), { SHOP_LIMIT: "5" },
    "SHOP_LIMIT is the installation operator's alone at mobilynet: it is set only through mng control restore --env, never in the Production Env.");
});

test("a name the new release adds is sent once the release built declares and fixes it, though the app's release doesn't declare it yet", async (t) => {
  const added = [...DECLARED, { name: "SHOP_COLOUR", type: "string", description: "The shop's colour." }];
  const { builds, kept, parts, start } = settingsWorld(t, { declare: (env) => declarationFixing(fixedOf(env, added), added) });
  const built = await signedRelease({ ...parts, record: null, start, settings: { SHOP_COLOUR: "blue" } });
  assert.equal(built.outcome, "signature");
  assert.equal(builds[0].env.V64_RELEASE_SETTINGS, JSON.stringify({ SHOP_COLOUR: "blue" }));
  assert.deepEqual(kept.record.releases.at(-1).settings, ["SHOP_COLOUR"]);
});

test("a release that sends settings fails, naming it, when its output's declaration isn't the one its manifest names", async (t) => {
  const { kept, parts, start } = settingsWorld(t);
  // The output's mobilynet.json changed after its manifest was written.
  const broken = {
    ...parts,
    build: async (run) => {
      const { releaseDir } = await parts.build(run);
      const made = prebuiltRelease({ key: run.env.V64_RELEASE_KEY, release: run.commit, declaration: declarationFixing(fixedOf(run.env)) });
      const other = prebuiltRelease({ key: run.env.V64_RELEASE_KEY, release: run.commit, declaration: declarationFixing({ SHOP_BANNER: "Other" }) });
      writeFileSync(path.join(releaseDir, "manifest.json"), Buffer.from(made.manifest.toString("utf8")
        .replace(made.outputSha256, other.outputSha256).replace(/"bytes": \d+/u, `"bytes": ${other.output.length}`)));
      writeFileSync(path.join(releaseDir, "output.tar"), other.output);
      return { releaseDir };
    }
  };
  const ended = await signedRelease({ ...broken, record: null, start, settings: { SHOP_BANNER: "Winter sale" } });
  assert.equal(ended.outcome, "failed");
  assert.match(ended.message, /^The output's mobilynet\.json has the SHA-256 [0-9a-f]{64}; its manifest names [0-9a-f]{64}\.$/u);
  assert.equal(kept.record.releases.at(-1).state, "failed");
});
