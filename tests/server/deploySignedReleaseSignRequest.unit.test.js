import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createMobilynetAdapter } from "../../packages/vibe64-deploy/src/adapters/mobilynet/index.js";
import { createMobilynetClient } from "../../packages/vibe64-deploy/src/adapters/mobilynet/client.js";
import { openRequestOf, signedRelease } from "../../packages/vibe64-deploy/src/signedRelease.js";
import { MACHINE_SCOPES, OLD_VERSION, machineWorld, prebuiltRelease, releaseKey, sha256 } from "./vibe64DeployPrebuiltHelpers.js";
import { AT, plainTarOf } from "./vibe64DeployStandInHelpers.js";

// A signed release whose host's key may file sign requests (`signRequests`): once its build waits for the signature,
// the engine asks the release key's holder through a mobilynet sign request, so the holder approves it on their own
// device by the code the card shows, instead of downloading the manifest and pasting what signing it prints. Each call
// reads the request again: approved, it hands the app the release with the signature the device made, with no paste;
// refused, wrong-coded or expired, it says so and asks again only when told (`askAgain`); and a pasted signature still
// works, cancelling a request still open. No signer, or a key that can't file one, keeps the paste. mobilynet's
// stand-in plays the requests, the organisation's signers and the device's picks.

const SIGNED = Object.freeze({ name: "Control plane release", argv: ["sh", "release/signed-release.sh"] });
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const NEXT_COMMIT = "fedcba9876543210fedcba9876543210fedcba98";
const SIGN_SCOPES = Object.freeze([...MACHINE_SCOPES, "signatures:request"]);
// A match code as mobilynet makes it (its docs/sign-requests.md, "Match code"): a number from 10 to 99, as text.
const CODE = /^[1-9][0-9]$/u;
// A time as the events carry it (`at`, the real clock's, and a request's `expiresAt`).
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/u;
/**
 * Whether any text of the events carries the code as a word of its own (a 2-digit code is part of many hex ids), their
 * times left out, whose month, day, hours or minutes can be any code.
 */
const carriesCode = (events, code) => new RegExp(`\\b${code}\\b`, "u")
  .test(JSON.stringify(events, (_key, value) => (typeof value === "string" && TIME.test(value) ? undefined : value)));

/**
 * The stand-in with the shop's machine and release key, a signer of that key online unless `signer` is false, a key of
 * the project with `scopes`, and the host's parts: the runner that leaves the shop's release, the record's store (kept
 * through JSON, as a restarted editor reads it), the report, and `signRequests` on.
 * @param {import("node:test").TestContext} t
 * @param {{ scopes?: ReadonlyArray<string>, signer?: boolean, now?: () => Date, fetch?: (fetch: typeof globalThis.fetch) => typeof globalThis.fetch }} [options]
 */
function askingWorld(t, { scopes = SIGN_SCOPES, signer = true, now = () => AT, fetch: wrap = (fetch) => fetch } = {}) {
  const world = machineWorld({ now });
  const { standIn, projectId, key } = world;
  const signerId = signer ? standIn.signers.add({ publicKey: key.publicKey }) : null;
  const sent = [];
  const fetch = wrap(async (url, init = {}) => {
    let { body } = init;
    if (typeof body?.[Symbol.asyncIterator] === "function") {
      const parts = [];
      for await (const chunk of body) parts.push(Buffer.from(chunk));
      body = Buffer.concat(parts);
      sent.push({ path: new URL(String(url)).pathname, body });
    }
    return standIn.fetch(url, { ...init, body });
  });
  const token = standIn.addKey({ projectId, scopes });
  const adapter = createMobilynetAdapter({ client: createMobilynetClient({ baseUrl: standIn.baseUrl, credential: token, fetch }), project: projectId });
  const folder = mkdtempSync(path.join(tmpdir(), "vibe64-signed-ask-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const releases = [];
  const build = async ({ commit, env }) => {
    const releaseDir = mkdtempSync(path.join(folder, "release-"));
    const made = prebuiltRelease({ key: env.V64_RELEASE_KEY, release: commit });
    releases.push(made);
    writeFileSync(path.join(releaseDir, "output.tar"), made.output);
    writeFileSync(path.join(releaseDir, "manifest.json"), made.manifest);
    return { releaseDir };
  };
  const kept = { record: null, saves: 0 };
  const save = (record) => {
    kept.saves += 1;
    kept.record = JSON.parse(JSON.stringify(record));
  };
  const events = [];
  const parts = { adapter, release: SIGNED, save, build, report: (event) => events.push(event), pause: () => standIn.advance(), signRequests: true };
  const start = (commit = COMMIT) => signedRelease({ ...parts, record: kept.record, start: { commit, target: { vps: world.vps, app: "shop" }, key: key.fingerprint } });
  /** The device's approval: the person picks the code the card shows, and the signer signs the bytes it downloaded. */
  const approve = (request) => {
    assert.equal(standIn.signRequests.choose(request.id, request.matchCode), true);
    assert.equal(standIn.signRequests.sign(request.id, key.sign(standIn.signRequests.subject(request.id))), true);
  };
  return { ...world, signerId, adapter, sent, releases, kept, events, parts, start, approve };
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

// Each event the engine reports carries the real clock's time (`at`), whose month, day, hours or minutes can be the
// code: on 1 Dec 2026 a code of 12 matched "2026-12-01T06:30:39.503Z" and one of 30 its minutes, failing the check below.
test("the code check reads the events' words, not their times", () => {
  const at = "2026-12-01T06:30:39.503Z";
  assert.equal(carriesCode([{ kind: "wait", for: "signer", at }], "12"), false);
  assert.equal(carriesCode([{ kind: "wait", for: "signer", at, expiresAt: at }], "30"), false);
  assert.equal(carriesCode([{ kind: "wait", for: "signer", at, message: "Pick 12 on your device" }], "12"), true);
});

test("a release waiting for its signature files a sign request for its manifest, and the device's approval hands the app the release with no paste", async (t) => {
  const { standIn, projectId, vps, key, sent, releases, kept, events, parts, start, approve } = askingWorld(t);

  const built = await start();
  const [made] = releases;
  assert.equal(built.outcome, "signature");
  // One request: the manifest's bytes, for the chosen key, in the machine's project, named after the release and commit.
  const [filed] = standIn.signRequests.all();
  assert.deepEqual([filed.kind, filed.key, filed.project.id, filed.subject, filed.state], [
    "release-manifest", key.fingerprint, projectId, { name: `${SIGNED.name} ${COMMIT.slice(0, 12)}`, sha256: made.manifestSha256, bytes: made.manifest.length }, "waiting"
  ]);
  assert.match(filed.matchCode, CODE);
  // The record keeps the request: its id, the code to show, when it ends, and the key's signers.
  const request = kept.record.releases.at(-1).request;
  assert.deepEqual(request, {
    id: filed.id, state: "waiting", reason: null, matchCode: filed.matchCode, expiresAt: filed.expiresAt, signers: { registered: 1, online: 1 }, message: ""
  });
  assert.deepEqual(built.waiting.request, request);
  assert.deepEqual(openRequestOf(kept.record), request);
  assert.deepEqual(writes(standIn), [["POST", "/v1/sign-requests", 201]], "only the request: nothing reaches the machine");
  assert.ok(events.some((one) => one.kind === "wait" && one.for === "signer"), "it said it asked the signer");
  assert.ok(!carriesCode(events, filed.matchCode), "the report never carries the code");

  // A read while nobody has picked yet: still waiting, nothing saved for it.
  const saves = kept.saves;
  const still = await signedRelease({ ...parts, record: kept.record });
  assert.deepEqual([still.outcome, still.waiting.request.state, kept.saves], ["signature", "waiting", saves]);

  // The person picks the code on their device, which signs; the next read hands the app the release with that
  // signature, and follows it until it runs it.
  approve(filed);
  const handed = await signedRelease({ ...parts, record: kept.record });
  assert.equal(handed.outcome, "live");
  const entry = kept.record.releases.at(-1);
  assert.deepEqual([entry.state, entry.request.state, entry.request.matchCode, openRequestOf(kept.record)], ["live", "approved", filed.matchCode, null]);
  const signature = key.sign(made.manifest);
  assert.equal(entry.signature, signature, "Ed25519 signs deterministically: the device's signature is the paste's");
  assert.deepEqual(sent, [{
    path: `/v1/vps/${vps}/apps/shop/releases`,
    body: plainTarOf({ "manifest.json": made.manifest, "manifest.sig": `${signature}\n`, "output.tar": made.output })
  }]);
  assert.equal(standIn.machines.app(vps, "shop").version, entry.version);
  assert.deepEqual(writes(standIn), [["POST", "/v1/sign-requests", 201], ["POST", `/v1/vps/${vps}/apps/shop/releases`, 202]]);
});

test("a request the device refuses, picks the wrong code of, or lets expire releases nothing and says so; asked again, it files a new one, and a pasted signature still works", async (t) => {
  let clock = AT;
  const { standIn, vps, key, releases, kept, parts, start } = askingWorld(t, { now: () => clock });
  await start();
  const ended = async (act, words) => {
    const [first] = standIn.signRequests.all().filter((one) => one.state === "waiting");
    act(first);
    const read = await signedRelease({ ...parts, record: kept.record });
    assert.equal(read.outcome, "signature");
    const { request } = kept.record.releases.at(-1);
    assert.deepEqual([request.id, request.message], [first.id, words]);
    assert.equal(openRequestOf(kept.record), null, "no request open");
    assert.equal(standIn.machines.app(vps, "shop").version, OLD_VERSION, "nothing released");
    // A read once it ended asks nothing again by itself.
    await signedRelease({ ...parts, record: kept.record });
    assert.equal(standIn.signRequests.all().length, standIn.signRequests.all().filter((one) => one.state !== "waiting").length);
    // Asked again: a new request, a new code.
    const again = await signedRelease({ ...parts, record: kept.record, askAgain: true });
    assert.equal(again.outcome, "signature");
    assert.notEqual(kept.record.releases.at(-1).request.id, first.id);
    assert.equal(kept.record.releases.at(-1).request.state, "waiting");
    return request;
  };

  const refusedRequest = await ended((one) => standIn.signRequests.refuse(one.id), "You refused it on your device: nothing was signed.");
  assert.deepEqual([refusedRequest.state, refusedRequest.reason], ["refused", "refused"]);
  const wrong = await ended((one) => standIn.signRequests.choose(one.id, one.choices.find((code) => code !== one.matchCode)),
    "The code picked on your device wasn't the one shown here: nothing was signed.");
  assert.deepEqual([wrong.state, wrong.reason], ["refused", "wrong_code"]);
  const mismatch = await ended((one) => standIn.signRequests.refuse(one.id, "digest_mismatch"),
    "Your device found the manifest it downloaded isn't the one built here, and refused it: nothing was signed.");
  assert.equal(mismatch.reason, "digest_mismatch");
  const expired = await ended(() => {
    clock = new Date(clock.getTime() + 10 * 60_000);
  }, "Nobody approved it on your device within its 10 minutes: nothing was signed.");
  assert.deepEqual([expired.state, expired.reason], ["expired", "expired"]);

  // Asking again while one is open is refused; so is asking with nothing waiting.
  const asking = await refused(signedRelease({ ...parts, record: kept.record, askAgain: true }));
  assert.deepEqual([asking.code, asking.status], ["production_signed_release_asking", 409]);

  // The paste still works while a request is open: it cancels the request, then releases.
  const open = openRequestOf(kept.record);
  const live = await signedRelease({ ...parts, record: kept.record, signature: key.sign(releases[0].manifest) });
  assert.equal(live.outcome, "live");
  assert.deepEqual([kept.record.releases.at(-1).request.state, kept.record.releases.at(-1).request.message], ["cancelled", "Signed by hand instead."]);
  assert.equal(standIn.signRequests.all().find((one) => one.id === open.id).state, "cancelled");
  const nothing = await refused(signedRelease({ ...parts, record: kept.record, askAgain: true }));
  assert.deepEqual([nothing.code, nothing.status], ["production_signed_release_nothing", 409]);

  // A new build while a request is open cancels it with the release it replaces.
  await start(NEXT_COMMIT);
  const first = openRequestOf(kept.record);
  await start(COMMIT);
  assert.deepEqual(kept.record.releases.slice(-2).map((one) => [one.state, one.request.state]), [["replaced", "cancelled"], ["signature", "waiting"]]);
  assert.equal(standIn.signRequests.all().find((one) => one.id === first.id).state, "cancelled");
});

test("no signer online, no signer of the key, a key that can't file sign requests, and a host that asks none each keep the paste, saying which", async (t) => {
  // The key's only signer is offline: the request is filed and waits, saying none polls; it is taken once it does.
  const offline = askingWorld(t);
  offline.standIn.signers.setOnline(offline.signerId, false);
  await offline.start();
  assert.deepEqual(offline.kept.record.releases.at(-1).request.signers, { registered: 1, online: 0 });
  offline.standIn.signers.setOnline(offline.signerId, true);
  await signedRelease({ ...offline.parts, record: offline.kept.record });
  assert.deepEqual(offline.kept.record.releases.at(-1).request.signers, { registered: 1, online: 1 }, "a signer come online is saved");

  // No signer holds the key: filed all the same (one registered within its 10 minutes takes it), saying so.
  const none = askingWorld(t, { signer: false });
  await none.start();
  assert.deepEqual(none.kept.record.releases.at(-1).request.signers, { registered: 0, online: 0 });

  // A key without signatures:request: mobilynet refuses the request, the release waits for the paste, and the
  // record says why in mobilynet's words.
  const unscoped = askingWorld(t, { scopes: MACHINE_SCOPES });
  const built = await unscoped.start();
  assert.equal(built.outcome, "signature");
  const { request } = unscoped.kept.record.releases.at(-1);
  assert.deepEqual([request.id, request.state, request.reason, request.matchCode], [null, "failed", "scope_missing", null]);
  assert.equal(request.message, "mobilynet didn't take the sign request: This needs the signatures:request scope.");
  assert.equal(openRequestOf(unscoped.kept.record), null);
  assert.deepEqual(writes(unscoped.standIn), [["POST", "/v1/sign-requests", 403]]);
  const pasted = await signedRelease({ ...unscoped.parts, record: unscoped.kept.record, signature: unscoped.key.sign(unscoped.releases[0].manifest) });
  assert.equal(pasted.outcome, "live");

  // A host whose key can't ask (signRequests off): nothing is filed, as before sign requests.
  const host = askingWorld(t);
  const quiet = await signedRelease({ ...host.parts, signRequests: false, record: null, start: { commit: COMMIT, target: { vps: host.vps, app: "shop" }, key: host.key.fingerprint } });
  assert.deepEqual([quiet.outcome, host.kept.record.releases.at(-1).request, quiet.waiting.request], ["signature", null, null]);
  assert.deepEqual(writes(host.standIn), []);
  const cannot = await refused(signedRelease({ ...host.parts, signRequests: false, record: host.kept.record, askAgain: true }));
  assert.deepEqual([cannot.code, cannot.status], ["production_signed_release_cannot_ask", 409]);
});

test("a read of the request that mobilynet doesn't answer, or that the host ends early, changes nothing; a request gone from mobilynet ends, to be asked again", async (t) => {
  const world = askingWorld(t, {
    fetch: (fetch) => async (url, init) => {
      if (init?.signal?.aborted) throw init.signal.reason;
      return fetch(url, init);
    }
  });
  await world.start();
  const saves = world.kept.saves;
  world.standIn.faults.down = true;
  const unanswered = await signedRelease({ ...world.parts, record: world.kept.record });
  assert.deepEqual([unanswered.outcome, unanswered.waiting.request.state, world.kept.saves], ["signature", "waiting", saves]);
  world.standIn.faults.down = false;

  // The host ends the wait (a paste or a new build came): the call answers still waiting, saving nothing.
  const abort = new AbortController();
  abort.abort();
  const ended = await signedRelease({ ...world.parts, record: world.kept.record, wait: 20, signal: abort.signal });
  assert.deepEqual([ended.outcome, ended.waiting.request.state, world.kept.saves], ["signature", "waiting", saves]);
  const read = world.standIn.requests().filter((one) => one.method === "GET" && one.path.startsWith("/v1/sign-requests/"));
  assert.deepEqual(read, [], "neither the unanswered read nor the aborted wait reached mobilynet");

  // A wait mobilynet holds: asked as `wait`.
  await signedRelease({ ...world.parts, record: world.kept.record, wait: 20 });
  assert.deepEqual(world.standIn.requests().at(-1).query, { wait: ["20"] });

  // A request mobilynet no longer has (another key of the project can't see it either): it ends, to be asked again.
  const gone = structuredClone(world.kept.record);
  gone.releases.at(-1).request.id = "sgr_gone";
  const lost = await signedRelease({ ...world.parts, record: gone });
  assert.equal(lost.outcome, "signature");
  assert.deepEqual([world.kept.record.releases.at(-1).request.state, world.kept.record.releases.at(-1).request.message],
    ["failed", "The sign request is gone from mobilynet: nothing was signed."]);
});

test("mobilynet's stand-in files, reads and cancels sign requests as mobilynet does: its project, its release keys, the manifest's key and bytes, and a device's pick and signature", async () => {
  const { standIn, projectId, key } = machineWorld();
  const made = prebuiltRelease({ key: key.fingerprint });
  const asker = standIn.addKey({ projectId, scopes: SIGN_SCOPES });
  const file = (body, token = asker) => standIn.fetch(`${standIn.baseUrl}/v1/sign-requests`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body)
  }).then(async (answer) => [answer.status, await answer.json()]);
  const body = { kind: "release-manifest", key: key.fingerprint, project: projectId, subject: made.manifest.toString("base64"), sha256: made.manifestSha256 };

  // The scope, the project, the key and the bytes, refused in mobilynet's words before anything is filed.
  assert.deepEqual((await file(body, standIn.addKey({ projectId, scopes: MACHINE_SCOPES })))[1].error.code, "scope_missing", "the machine key holds no signatures:request");
  const other = standIn.addProject("Other");
  assert.deepEqual((await file({ ...body, project: other }))[0], 404, "another project's");
  const fieldOf = async (changed) => {
    const [status, answer] = await file({ ...body, ...changed });
    assert.equal(status, 422);
    return Object.keys(answer.error.details.fieldErrors);
  };
  const stranger = releaseKey();
  assert.deepEqual(await fieldOf({ key: stranger.fingerprint }), ["key"], "the manifest names another key");
  const unknownManifest = prebuiltRelease({ key: stranger.fingerprint }).manifest;
  assert.deepEqual(await fieldOf({ key: stranger.fingerprint, subject: unknownManifest.toString("base64"), sha256: sha256(unknownManifest) }), ["key"], "not a release key");
  assert.deepEqual(await fieldOf({ sha256: "0".repeat(64) }), ["sha256"]);
  assert.deepEqual(await fieldOf({ subject: Buffer.from("not a manifest").toString("base64"), sha256: sha256(Buffer.from("not a manifest")) }), ["subject"]);
  assert.deepEqual(await fieldOf({ kind: "base" }), ["kind"]);
  assert.deepEqual(standIn.signRequests.all(), []);

  // Filed: its code, its 10 minutes, its signers; read with its signature once the device approves.
  const signerOf = standIn.signers.add({ publicKey: key.publicKey });
  const [status, { signRequest }] = await file({ ...body, name: "Shop release" });
  assert.equal(status, 201);
  assert.deepEqual([signRequest.state, signRequest.subject.name, signRequest.signers, signRequest.expiresAt], [
    "waiting", "Shop release", { registered: 1, online: 1 }, new Date(AT.getTime() + 10 * 60_000).toISOString()
  ]);
  assert.match(signRequest.matchCode, CODE);
  const [shown] = standIn.signRequests.all();
  assert.deepEqual([shown.choices.length, new Set(shown.choices).size, shown.choices.every((code) => CODE.test(code))], [6, 6, true],
    `six different numbers from 10 to 99: ${shown.choices.join(" ")}`);
  assert.ok(shown.choices.includes(signRequest.matchCode));
  assert.deepEqual(standIn.signRequests.subject(signRequest.id), made.manifest);
  // Another project's key sees none of it.
  const outsider = standIn.addKey({ projectId: other, scopes: SIGN_SCOPES });
  const outsiderClient = createMobilynetClient({ baseUrl: standIn.baseUrl, credential: outsider, fetch: standIn.fetch });
  assert.equal(await outsiderClient.readSignRequest(signRequest.id), null);

  const askerClient = createMobilynetClient({ baseUrl: standIn.baseUrl, credential: asker, fetch: standIn.fetch });
  assert.equal(standIn.signRequests.choose(signRequest.id, signRequest.matchCode), true);
  assert.equal((await askerClient.readSignRequest(signRequest.id)).state, "chosen");
  // A signature the signer's key didn't make ends it refused.
  assert.equal(standIn.signRequests.sign(signRequest.id, stranger.sign(made.manifest)), false);
  const invalid = await askerClient.readSignRequest(signRequest.id);
  assert.deepEqual([invalid.state, invalid.reason, invalid.signature, invalid.signers], ["refused", "signature_invalid", undefined, undefined]);

  const [, { signRequest: second }] = await file(body);
  standIn.signRequests.choose(second.id, second.matchCode);
  assert.equal(standIn.signRequests.sign(second.id, key.sign(made.manifest)), true);
  const approved = await askerClient.readSignRequest(second.id, { wait: 25 });
  assert.deepEqual([approved.state, approved.signature, approved.signer.id], ["approved", key.sign(made.manifest), signerOf]);
  assert.throws(() => standIn.signRequests.subject(second.id), /approved/u, "an ended request's bytes are gone");

  // Cancel: an open one ends cancelled; an ended one is refused.
  const [, { signRequest: third }] = await file(body);
  assert.equal((await askerClient.cancelSignRequest(third.id)).state, "cancelled");
  await assert.rejects(askerClient.cancelSignRequest(third.id), (error) => error.code === "invalid_state" && error.status === 409);
  // A wait beyond 25 seconds is refused.
  await assert.rejects(askerClient.readSignRequest(third.id, { wait: 26 }), (error) => error.code === "validation_failed");
  assert.deepEqual(standIn.events().filter((one) => one.type.startsWith("sign_request.")).map((one) => one.type), [
    "sign_request.filed", "sign_request.chosen", "sign_request.refused", "sign_request.filed", "sign_request.chosen", "sign_request.approved",
    "sign_request.filed", "sign_request.cancelled"
  ]);
});
