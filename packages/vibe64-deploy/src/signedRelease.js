import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { backoffPauses, deployError, retryable } from "./failures.js";
import { reporterOf } from "./report.js";

// A Production the Stack releases as a signed release (its Deployment's `- Signed release `name`: `command`...` line):
// one signed prebuilt release of an app a provider's machine already runs, for a project whose Production its own
// Production can't build, such as a provider's control plane. Nothing of it is an App Service: the Plan refuses it
// (needsOfStack.js), and this is all it does at the provider.
//
// A release goes building → signature → releasing → following → live, or failed (or replaced, by a new start while it
// waited for its signature). Building runs the line's command at the saved commit through the host's runner, which
// gives it V64_COMMIT, V64_RELEASE_KEY (the fingerprint of the release key the person chose), V64_RELEASE_SETTINGS (the
// plain settings the release sends, the Production Env's: one JSON object of names and text, `{}` for none) and
// V64_RELEASE_DIR (a folder of its own), and must leave there output.tar and manifest.json, which are checked against
// each other and the key. A release that sends settings must fix each in its own declaration at exactly the value given
// (the provider's releaseSettingsProblem), so the release key signs them with the rest; a secret, or a setting the
// provider's installation's operator alone sets, is refused before anything is built and again in the release built,
// by the provider's own marks, naming where the provider sets it (the owner's decision of 30 Nov 2026: every secret is
// set at the provider, never in Vibe64). Then it waits for the key's holder to sign the manifest where the key is:
// Vibe64 never holds the key. Where the
// host's key may (`signRequests`), the engine asks the holder through the provider's sign request (the adapter's
// fileSignRequest), which they approve on their own device by picking the code the host shows; each call reads the
// request again (readSignRequest), and an approved one's signature is taken as a pasted one is, with no paste. A
// request that ends without one (refused on the device, the wrong code picked, its 10 minutes past, cancelled) says
// why and is asked again only when the person says (`askAgain`). The holder can always sign by hand and paste the
// signature instead, which cancels a request still open. Its record (`save`) keeps each step, the request with it, so a
// restarted editor, given the record again, waits again or goes on where it was. The signature, once it looks like one,
// is sent with the manifest and the output as one prebuilt release of the chosen app (the adapter's releasePrebuilt);
// one the provider refuses fails the release in its words, and one it doesn't answer is sent again, the same output
// answering the release it made. Then the app is read until it runs the release, or its host switches it back to the
// version it ran, saying why.

const SIGNED_RELEASE_RECORD_FORMAT = "vibe64.signed-release-record.v1";
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const FINGERPRINT = /^[0-9a-f]{64}$/u;
// An Ed25519 signature in base64: 64 bytes, 88 characters.
const SIGNATURE = /^[A-Za-z0-9+/]{86}==$/u;
const MANIFEST_FILE = "manifest.json";
const OUTPUT_FILE = "output.tar";
// The most of a manifest.json that is read: a provider's manifest is a few hundred bytes of JSON, so a larger file is
// not one, and is refused unread.
const MANIFEST_MAX_BYTES = 64 * 1024;
// The release's folder and its two files are opened as what they are named, never through a link (the folder is in the
// project's own, which the project's commands, sessions and agents write), and a file is never waited on as a FIFO.
const FOLDER_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
// A setting's name, as the provider's declarations take one, and how many one release sends at most (a declaration
// holds at most 100).
const SETTING_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;
const SETTINGS_MAX = 100;
// A record keeps its newest releases, never the whole history.
const RELEASES_KEPT = 20;
// How many times a release the provider doesn't answer is sent in one call before the call returns, still releasing.
const SEND_TRIES = 5;
// How many times the app is read in one call before the call returns, still following (with a 5-second pause, 30 min).
const FOLLOW_READS = 360;
const GONE = "The release's files are gone from the machine that built it: build it again.";
// A sign request's states while its key's holder may still approve it.
const OPEN_REQUEST = new Set(["waiting", "chosen"]);
// Why a sign request ended without a signature, as the key's holder reads it, by the provider's reason.
const REQUEST_ENDED = Object.freeze({
  refused: "You refused it on your device: nothing was signed.",
  wrong_code: "The code picked on your device wasn't the one shown here: nothing was signed.",
  digest_mismatch: "Your device found the manifest it downloaded isn't the one built here, and refused it: nothing was signed.",
  subject_refused: "Your device refused the manifest as not a release it signs: nothing was signed.",
  signature_invalid: "The signature your device sent doesn't verify with the key its signer registered: nothing was signed.",
  expired: "Nobody approved it on your device within its 10 minutes: nothing was signed.",
  cancelled: "The sign request was cancelled: nothing was signed."
});

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * Opens `name` in the release's folder as the regular file it is named, never through a link, a FIFO or a device:
 * `{ handle, size, path }`, `path` naming the file opened (on Linux through its open handle, so whatever is at its name
 * later is never read in its place), or `{ problem: "missing" | "not_file" }`. The caller closes the handle.
 * @param {string} releaseDir @param {string} name
 * @returns {Promise<{ handle: import("node:fs/promises").FileHandle, size: number, path: string } | { problem: string, handle?: undefined }>}
 */
async function openReleaseFile(releaseDir, name) {
  const linux = process.platform === "linux";
  let folder = null;
  let handle = null;
  try {
    folder = await open(releaseDir, FOLDER_FLAGS);
    handle = await open(linux ? `/proc/self/fd/${folder.fd}/${name}` : path.join(releaseDir, name), FILE_FLAGS);
    const found = await handle.stat();
    if (!found.isFile()) throw Object.assign(new Error(`${name} is not a file`), { code: "EFTYPE" });
    return { handle, size: found.size, path: linux ? `/proc/self/fd/${handle.fd}` : path.join(releaseDir, name) };
  } catch (error) {
    await handle?.close();
    return { problem: error?.code === "ENOENT" ? "missing" : "not_file" };
  } finally {
    await folder?.close();
  }
}

/** Runs `perform` with `name` opened as openReleaseFile opens it, closing it after. @template T */
async function withReleaseFile(releaseDir, name, /** @type {(opened: any) => Promise<T> | T} */ perform) {
  const opened = await openReleaseFile(releaseDir, name);
  try {
    return await perform(opened);
  } finally {
    await opened.handle?.close();
  }
}

/** An opened manifest's bytes, or its problem: one larger than MANIFEST_MAX_BYTES is refused unread. @param {any} opened */
async function manifestBytesOf(opened) {
  if (!opened.handle) return { problem: opened.problem };
  if (opened.size > MANIFEST_MAX_BYTES) return { problem: "too_large" };
  const buffer = Buffer.alloc(MANIFEST_MAX_BYTES + 1);
  let total = 0;
  for (let read = 1; read && total < buffer.length; total += read) {
    ({ bytesRead: read } = await opened.handle.read(buffer, total, buffer.length - total, total));
  }
  return total > MANIFEST_MAX_BYTES ? { problem: "too_large" } : { bytes: buffer.subarray(0, total) };
}

/** An opened file's SHA-256, read as a stream from its start. @param {import("node:fs/promises").FileHandle} handle */
async function sha256Of(handle) {
  const hash = createHash("sha256");
  for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) hash.update(chunk);
  return hash.digest("hex");
}

/** What the release's command left wrong at `name`, in words. @param {string} name @param {string} problem */
function leftProblem(name, problem) {
  if (problem === "missing") return `The release's command left no ${name} in V64_RELEASE_DIR.`;
  if (problem === "too_large") return `The release's command left a ${name} larger than ${MANIFEST_MAX_BYTES} bytes in V64_RELEASE_DIR: it is no release's manifest.`;
  return `The release's command left ${name} in V64_RELEASE_DIR as a link or something other than a file, which is never followed.`;
}

/**
 * The settings a release sends, by name in order, or null when they aren't settings' names with text, at most 100.
 * @param {unknown} given
 * @returns {Record<string, string> | null}
 */
function sentSettings(given) {
  if (!given || typeof given !== "object" || Array.isArray(given)) return null;
  const entries = Object.entries(given);
  if (entries.length > SETTINGS_MAX || entries.some(([name, value]) => !SETTING_NAME.test(name) || typeof value !== "string")) return null;
  return Object.fromEntries(entries.sort(([one], [other]) => (one < other ? -1 : 1)));
}

/**
 * What a release's command left, checked: `{ manifest, output }`, each `{ sha256, bytes }`, or the problem in words.
 * A release that sends settings must fix each in its declaration at the value given, by the provider's marks.
 * @param {any} adapter @param {string} releaseDir @param {string} key the release key the person chose
 * @param {{ vps: string, app: string, settings: Record<string, string> }} sends what it sends, and to which app
 */
async function releaseFiles(adapter, releaseDir, key, sends) {
  const manifest = await withReleaseFile(releaseDir, MANIFEST_FILE, manifestBytesOf);
  if (!manifest.bytes) return { problem: leftProblem(MANIFEST_FILE, manifest.problem) };
  return withReleaseFile(releaseDir, OUTPUT_FILE, (outputFile) => (outputFile.handle
    ? checkedReleaseFiles(adapter, manifest.bytes, outputFile, key, sends)
    : { problem: leftProblem(OUTPUT_FILE, outputFile.problem) }));
}

/**
 * The manifest's bytes and the opened output, checked against each other, the key and the settings sent.
 * @param {any} adapter @param {Buffer} manifestBytes @param {{ handle: import("node:fs/promises").FileHandle, size: number, path: string }} outputFile
 * @param {string} key @param {{ vps: string, app: string, settings: Record<string, string> }} sends
 */
async function checkedReleaseFiles(adapter, manifestBytes, outputFile, key, { vps, app, settings }) {
  let named;
  try {
    named = adapter.readReleaseManifest(manifestBytes);
  } catch (error) {
    return { problem: error.message };
  }
  if (named.key !== key) return { problem: `The manifest names the key ${named.key.slice(0, 12)}, not the release key you chose (${key.slice(0, 12)}).` };
  const output = { sha256: await sha256Of(outputFile.handle), bytes: outputFile.size };
  if (output.bytes !== named.output.bytes || output.sha256 !== named.output.sha256) {
    return { problem: `${OUTPUT_FILE} is ${output.bytes} bytes with the SHA-256 ${output.sha256}; its manifest names ${named.output.bytes} bytes with ${named.output.sha256}.` };
  }
  if (Object.keys(settings).length > 0) {
    let declaration;
    try {
      declaration = await adapter.readReleaseDeclaration(outputFile.path, named.declaration.sha256);
    } catch (error) {
      return { problem: error.message };
    }
    const problem = adapter.releaseSettingsProblem({ vps, app: { name: app }, settings, declaration });
    if (problem) return { problem };
  }
  return { manifest: { sha256: sha256(manifestBytes), bytes: manifestBytes.length }, output };
}

/**
 * A release's files as it was built, its output held open (the caller closes `output.handle`): `{ manifest, output }`,
 * or null when they are gone, changed, or no longer files.
 * @param {any} entry
 */
async function keptRelease(entry) {
  const { bytes } = await withReleaseFile(entry.releaseDir, MANIFEST_FILE, manifestBytesOf);
  if (!bytes || sha256(bytes) !== entry.manifest.sha256) return null;
  const output = await openReleaseFile(entry.releaseDir, OUTPUT_FILE);
  if (output.handle && output.size === entry.output.bytes) return { manifest: bytes, output };
  await output.handle?.close();
  return null;
}

/** The manifest of a release as it was built, or null when its files are gone or changed. @param {any} entry */
async function keptManifest(entry) {
  const kept = await keptRelease(entry);
  await kept?.output.handle.close();
  return kept?.manifest ?? null;
}

/** A start's problem: a saved commit, a machine's app, a release key's fingerprint. @param {any} start */
function startValid(start) {
  return COMMIT.test(String(start?.commit ?? "")) && typeof start?.target?.vps === "string" && start.target.vps !== ""
    && typeof start.target.app === "string" && start.target.app !== "" && FINGERPRINT.test(String(start.key ?? ""));
}

/**
 * A sign request as the record keeps it: its id, state and reason, the code to show, when it ends, the key's signers
 * while it is open, and, once it ended without a signature, why in words (`message`).
 * @param {{ id: string, state: string, reason: string | null, matchCode: string | null, expiresAt: string | null, signers: any }} request the adapter's
 */
function keptRequest({ id, state, reason, matchCode, expiresAt, signers }) {
  const ended = !OPEN_REQUEST.has(state) && state !== "approved";
  return {
    id, state, reason: reason ?? null, matchCode: matchCode ?? null, expiresAt: expiresAt ?? null, signers: signers ? { ...signers } : null,
    message: ended ? REQUEST_ENDED[reason] ?? REQUEST_ENDED[state] ?? `The sign request ended ${state}: nothing was signed.` : ""
  };
}

/** A sign request that couldn't be filed or read, with why. @param {string} reason @param {string} message */
const failedRequest = (reason, message) => ({ id: null, state: "failed", reason, matchCode: null, expiresAt: null, signers: null, message });

/**
 * The sign request of the release waiting for its signature while its key's holder may still approve it, as the record
 * keeps it, or null.
 * @param {any} record the signed release's record
 */
function openRequestOf(record) {
  const entry = record?.releases?.at(-1);
  return entry?.state === "signature" && OPEN_REQUEST.has(entry.request?.state) ? structuredClone(entry.request) : null;
}

/**
 * The manifest the key's holder signs, of the release waiting for its signature: `{ fileName, bytes, sha256 }`, or
 * null when none waits or its files are gone.
 * @param {any} record the signed release's record
 */
async function manifestOf(record) {
  const entry = record?.releases?.at(-1);
  if (entry?.state !== "signature") return null;
  const bytes = await keptManifest(entry);
  return bytes ? { fileName: `${entry.target.app}-${entry.commit.slice(0, 12)}.manifest.json`, bytes, sha256: entry.manifest.sha256 } : null;
}

/**
 * Builds, waits for, hands over or follows a Production's signed release, as far as it goes in one call.
 * @param {object} options
 * @param {any} options.adapter the provider's (its listReleaseKeys, readVpsApp, readReleaseManifest and releasePrebuilt)
 * @param {{ name: string, argv: string[] } | null} [options.release] the Stack's Signed release line (the inspection's
 *   `signedRelease`), needed to start one
 * @param {any} [options.record] the record saved before, or null
 * @param {(record: any) => unknown} [options.save] keeps the record, at each step
 * @param {(run: { argv: string[], commit: string, env: { V64_COMMIT: string, V64_RELEASE_KEY: string, V64_RELEASE_SETTINGS: string },
 *   log: (text: string) => void }) => Promise<{ releaseDir: string }>} [options.build]
 *   the host's runner: the command run at the commit in a checkout of its own, with V64_RELEASE_DIR a folder it made
 *   and answers
 * @param {{ commit: string, target: { vps: string, app: string }, key: string }} [options.start] a new release: built
 *   at the saved commit for a machine's app, with one of the project's release keys by its fingerprint
 * @param {Record<string, string>} [options.settings] the plain settings a new release sends, by name (the Production
 *   Env's): given to its command as V64_RELEASE_SETTINGS, each fixed in the release it builds; the record keeps their
 *   names, never their values
 * @param {string} [options.signature] the pasted signature of the manifest of the release waiting for it
 * @param {boolean} [options.signRequests] whether the host's key may file sign requests at the provider (the adapter's
 *   fileSignRequest, readSignRequest and cancelSignRequest): a release that comes to wait for its signature asks its
 *   key's holder through one, and each call reads an open one again
 * @param {boolean} [options.askAgain] asks the key's holder again, once the release's last request ended or couldn't
 *   be filed
 * @param {number} [options.wait] seconds a read of an open request may wait at the provider for it to change
 * @param {AbortSignal} [options.signal] ends that wait early (a paste or a new build came): the call answers as it was
 * @param {(event: any) => unknown} [options.report] told each step (`{ kind: "step", step: "build" | "sign" | "release" |
 *   "follow", phase: "start" | "done" | "refused", words }`), the build's output (`{ kind: "output", step: "build",
 *   text }`), each wait (`{ kind: "wait", for: "signature" | "signer" | "restart" | "provider", words }`) and the end;
 *   never a sign request's code
 * @param {() => Promise<void> | void} [options.pause] between reads of the app and sends the provider didn't answer
 * @param {number} [options.maxReads] how many times the app is read in this call
 * @returns {Promise<{ outcome: "signature" | "following" | "live" | "failed", record: any, message: string,
 *   waiting?: { kind: "signature", manifest: { sha256: string, bytes: number }, key: string, request: any } }>}
 */
async function signedRelease({
  adapter, release = null, record = null, save = (kept) => kept, build, start, settings = {}, signature, signRequests = false, askAgain = false,
  wait = 0, signal, report = () => {}, pause = () => {}, maxReads = FOLLOW_READS
}) {
  const tell = reporterOf(report);
  const kept = record ? structuredClone(record) : { format: SIGNED_RELEASE_RECORD_FORMAT, releases: [] };
  const at = () => new Date().toISOString();
  const keep = async (entry, change) => {
    Object.assign(entry, change, { changedAt: at() });
    await save(kept);
  };
  const ended = (outcome, entry) => {
    tell({ kind: "end", outcome, ...(entry.message ? { words: entry.message } : {}) });
    const waiting = outcome === "signature"
      ? { waiting: { kind: "signature", manifest: { ...entry.manifest }, key: entry.key, request: entry.request ? structuredClone(entry.request) : null } }
      : {};
    return { outcome, record: kept, message: entry.message, ...waiting };
  };
  const fail = async (entry, step, message) => {
    await keep(entry, { state: "failed", message });
    tell({ kind: "step", step, phase: "refused", words: message });
    return ended("failed", entry);
  };
  const waitForSignature = (entry) => {
    tell({ kind: "wait", for: "signature", words: `Waiting for the manifest of ${entry.target.app} at ${entry.commit.slice(0, 12)} to be signed with the release key ${entry.key.slice(0, 12)}.` });
    return ended("signature", entry);
  };
  // Asks the release key's holder to sign the manifest on their own device; a request the provider doesn't take is
  // kept with its words, and the paste stays.
  const ask = async (entry, manifest) => {
    let request;
    try {
      request = keptRequest(await adapter.fileSignRequest({ key: entry.key, manifest, name: `${entry.name} ${entry.commit.slice(0, 12)}` }));
    } catch (error) {
      request = failedRequest(String(error?.code || "failed"), `${adapter.title} didn't take the sign request: ${error.message}`);
    }
    await keep(entry, { request });
    tell(request.state === "failed"
      ? { kind: "wait", for: "signature", words: `${request.message} Sign the manifest by hand.` }
      : { kind: "wait", for: "signer", words: `Asked the release key ${entry.key.slice(0, 12)}'s signer to approve the release on its holder's device.` });
  };
  // Cancels a release's open request, which a paste or a new build makes needless: what the provider answers changes
  // nothing here, since the request is never read again.
  const cancelOpen = async (entry, message) => {
    if (!OPEN_REQUEST.has(entry.request?.state)) return;
    try {
      await adapter.cancelSignRequest(entry.request.id);
    } catch {
      // Ended already, or unanswered: it ends by itself within its 10 minutes, and nothing reads it again.
    }
    entry.request = { ...entry.request, state: "cancelled", reason: "cancelled", message };
  };

  if (start !== undefined) {
    if (!release) throw deployError("production_signed_release_unconfigured", "genesis/stack.md's Deployment has no `- Signed release` line: Production isn't released as a signed release.", 409);
    if (!startValid(start)) {
      throw deployError("production_signed_release_start_invalid", "A signed release starts at a saved commit (its full hash), for a machine's app ({ vps, app }), with one of the project's release keys by its fingerprint.", 422);
    }
    const sends = sentSettings(settings);
    if (!sends) {
      throw deployError("production_signed_release_settings_invalid", `A signed release sends at most ${SETTINGS_MAX} settings, each a name (a letter, then up to 63 letters, digits and _) with text.`, 422);
    }
    const current = kept.releases.at(-1);
    if (current && ["releasing", "following"].includes(current.state)) {
      throw deployError("production_signed_release_busy", `The release of ${current.commit.slice(0, 12)} is being handed to ${current.target.app}: build another once it runs or fails.`, 409);
    }
    const keys = await adapter.listReleaseKeys();
    if (!keys.some((key) => key.fingerprint === start.key)) {
      throw deployError("production_signed_release_key_unknown", `The key ${start.key.slice(0, 12)} isn't one of the project's release keys at ${adapter.title}: choose one of them.`, 422);
    }
    const app = await adapter.readVpsApp(start.target);
    if (!app || app.package) {
      throw deployError("production_signed_release_target_missing", `No app ${start.target.app} of the project's releases runs on that machine: choose one it runs.`, 404);
    }
    // A secret, or a setting the provider's operator alone sets, by the marks of the release the app runs: refused
    // before anything is built (a name only the new release declares is judged once it is built).
    const refused = Object.keys(sends).length > 0 ? adapter.releaseSettingsProblem({ vps: start.target.vps, app, settings: sends }) : "";
    if (refused) throw deployError("production_signed_release_settings_refused", refused, 422);
    if (current?.state === "signature") await cancelOpen(current, "A new build replaced it: nothing was signed.");
    if (current?.state === "signature" || current?.state === "building") await keep(current, { state: "replaced" });
    const entry = {
      name: release.name, commit: start.commit, target: { vps: start.target.vps, app: start.target.app }, key: start.key, settings: Object.keys(sends),
      state: "building", releaseDir: null, manifest: null, output: null, signature: null, request: null, version: null, message: "", startedAt: at(),
      changedAt: at()
    };
    kept.releases = [...kept.releases, entry].slice(-RELEASES_KEPT);
    await save(kept);
    tell({ kind: "step", step: "build", phase: "start", words: `Building ${release.name} at ${start.commit.slice(0, 12)} for ${start.target.app}` });
    let releaseDir;
    try {
      ({ releaseDir } = await build({
        argv: [...release.argv], commit: start.commit, env: { V64_COMMIT: start.commit, V64_RELEASE_KEY: start.key, V64_RELEASE_SETTINGS: JSON.stringify(sends) },
        log: (text) => tell({ kind: "output", step: "build", text: String(text) })
      }));
    } catch (error) {
      return fail(entry, "build", `The release's command failed: ${error.message}`);
    }
    const files = await releaseFiles(adapter, releaseDir, start.key, { vps: start.target.vps, app: start.target.app, settings: sends });
    if (files.problem) {
      await keep(entry, { releaseDir });
      return fail(entry, "build", files.problem);
    }
    await keep(entry, { releaseDir, ...files, state: "signature" });
    tell({ kind: "step", step: "build", phase: "done", words: `Built ${release.name}: its manifest waits to be signed` });
    if (signRequests) await ask(entry, await keptManifest(entry));
    return waitForSignature(entry);
  }

  const entry = kept.releases.at(-1);
  if (signature !== undefined) {
    if (entry?.state !== "signature") throw deployError("production_signed_release_nothing", "No release waits for its signature: build one first.", 409);
    const pasted = String(signature).trim();
    if (!SIGNATURE.test(pasted)) {
      throw deployError("production_signed_release_signature_invalid", "The signature is one line of 88 base64 characters ending in ==, as signing the manifest with the release key prints it.", 422);
    }
    if (!(await keptManifest(entry))) return fail(entry, "release", GONE);
    await cancelOpen(entry, "Signed by hand instead.");
    await keep(entry, { signature: pasted, state: "releasing" });
  } else if (askAgain) {
    if (entry?.state !== "signature") throw deployError("production_signed_release_nothing", "No release waits for its signature: build one first.", 409);
    if (OPEN_REQUEST.has(entry.request?.state)) {
      throw deployError("production_signed_release_asking", "The release key's signer is being asked already: approve it on your device, or wait until it ends.", 409);
    }
    if (!signRequests) throw deployError("production_signed_release_cannot_ask", `This key can't file sign requests at ${adapter.title}: sign the manifest by hand.`, 409);
    const manifest = await keptManifest(entry);
    if (!manifest) return fail(entry, "release", GONE);
    await ask(entry, manifest);
    return waitForSignature(entry);
  } else if (entry?.state === "signature" && signRequests && OPEN_REQUEST.has(entry.request?.state)) {
    // The open request read again: approved, its signature is taken as a paste is; ended, it says why; still open, a
    // change of its signers is kept. An unanswered read, or a wait the host ended, changes nothing.
    let seen;
    try {
      seen = await adapter.readSignRequest(entry.request.id, { wait, signal });
    } catch (error) {
      if (signal?.aborted || retryable(error)) return ended("signature", entry);
      seen = { failed: error };
    }
    if (!seen || seen.failed) {
      const message = seen ? `${adapter.title} refused reading the sign request: ${seen.failed.message}` : `The sign request is gone from ${adapter.title}: nothing was signed.`;
      await keep(entry, { request: failedRequest(seen ? String(seen.failed.code || "failed") : "gone", message) });
      tell({ kind: "wait", for: "signature", words: `${message} Ask again, or sign the manifest by hand.` });
      return ended("signature", entry);
    }
    const now = keptRequest(seen);
    if (seen.state === "approved") {
      const signed = String(seen.signature ?? "").trim();
      if (!SIGNATURE.test(signed)) {
        await keep(entry, { request: { ...now, state: "failed", reason: "signature_invalid", message: `${adapter.title} answered the approved sign request without a signature: nothing was signed.` } });
        return ended("signature", entry);
      }
      if (!(await keptManifest(entry))) return fail(entry, "release", GONE);
      await keep(entry, { request: now, signature: signed, state: "releasing" });
      tell({ kind: "step", step: "sign", phase: "done", words: `The release key ${entry.key.slice(0, 12)}'s holder approved the release on their device` });
    } else {
      if (now.state !== entry.request.state || JSON.stringify(now.signers) !== JSON.stringify(entry.request.signers)) await keep(entry, { request: now });
      if (now.message) tell({ kind: "wait", for: "signature", words: `${now.message} Ask again, or sign the manifest by hand.` });
      return ended("signature", entry);
    }
  }
  if (!entry) throw deployError("production_signed_release_nothing", "No signed release was built yet: build one first.", 409);
  if (entry.state === "building") return fail(entry, "build", "The release's build was cut short: build it again.");
  if (entry.state === "signature") return (await keptManifest(entry)) ? waitForSignature(entry) : fail(entry, "release", GONE);
  if (entry.state === "live") return ended("live", entry);
  if (entry.state !== "releasing" && entry.state !== "following") return ended("failed", entry);

  if (entry.state === "releasing") {
    // The output sent is the file checked as it was built, held open while it is sent: never a link put at its name.
    const kept = await keptRelease(entry);
    if (!kept) return fail(entry, "release", GONE);
    try {
      tell({ kind: "step", step: "release", phase: "start", words: `Handing ${entry.target.app} the signed release of ${entry.commit.slice(0, 12)}` });
      for (let tries = 1; ; tries += 1) {
        try {
          const sent = await adapter.releasePrebuilt({
            vps: entry.target.vps, app: entry.target.app, manifest: kept.manifest, signature: entry.signature,
            output: { path: kept.output.path, sha256: entry.output.sha256, bytes: entry.output.bytes }
          });
          await keep(entry, { version: sent.version, state: "following", message: "" });
          tell({ kind: "step", step: "release", phase: "done", words: `${entry.target.app} takes ${sent.version}` });
          break;
        } catch (error) {
          if (!retryable(error)) return fail(entry, "release", `${adapter.title} refused the release: ${error.message}`);
          if (tries >= SEND_TRIES) {
            await keep(entry, { message: `${error.message.replace(/\.$/u, "")}. It is sent again when the release is next read.` });
            tell({ kind: "wait", for: "provider", words: entry.message });
            return ended("following", entry);
          }
          for (let one = 0; one < backoffPauses(tries); one += 1) await pause();
        }
      }
    } finally {
      await kept.output.handle.close();
    }
  }

  tell({ kind: "step", step: "follow", phase: "start", words: `Waiting for ${entry.target.app} to run ${entry.version}` });
  let restartSaid = false;
  let readSaid = false;
  // The words of the read that failed last, until a read answers: said once as it starts, and kept when the reads run out.
  let unread = "";
  for (let reads = 0; reads < maxReads; reads += 1) {
    if (reads > 0) await pause();
    let app;
    try {
      app = await adapter.readVpsApp(entry.target);
      unread = "";
    } catch (error) {
      // A read that fails is made again at the next pause; the call ends still following once its reads are spent.
      unread = `${adapter.title} could not read ${entry.target.app}: ${String(error?.message || "it gave no reason").replace(/\.$/u, "")}.`;
      if (!readSaid) {
        readSaid = true;
        tell({ kind: "wait", for: "provider", words: `${unread} Trying again.` });
      }
      continue;
    }
    if (!app) return fail(entry, "follow", `The app ${entry.target.app} is gone from its machine.`);
    if (app.version === entry.version && app.state === "running") {
      await keep(entry, { state: "live", message: "" });
      tell({ kind: "step", step: "follow", phase: "done", words: `${entry.target.app} runs ${entry.version}` });
      return ended("live", entry);
    }
    const why = app.lastFailure?.message ?? "its host gave no reason.";
    const moved = app.wantedVersion === entry.version || app.version === entry.version;
    if (!moved) return fail(entry, "follow", `Switched back to ${app.version}: ${why}`);
    if (app.state === "failed") return fail(entry, "follow", `${entry.target.app} failed on its machine: ${why}`);
    if (app.lastFailure?.code === "reboot_needed" && !restartSaid) {
      restartSaid = true;
      tell({ kind: "wait", for: "restart", words: `${entry.target.app}'s machine needs a restart before it runs the release: ${why}` });
    }
  }
  if (unread) await keep(entry, { message: `${unread} It is read again when the release is next read.` });
  return ended("following", entry);
}

export { SIGNED_RELEASE_RECORD_FORMAT, manifestOf, openRequestOf, signedRelease };
