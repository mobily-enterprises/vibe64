import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";

import { deployError } from "../../failures.js";

// A signed prebuilt release of an app a machine of the mobilynet project runs, as mobilynet's own tools make and send
// one (its docs/self-hosting.md B3, prebuiltRelease.js, metal/hostd/lib/releaseSignature.js, mn's app release
// --prebuilt): an output built elsewhere (output.tar, its mobilynet.json first), a manifest naming the output's SHA-256
// and size, its declaration's SHA-256 and the release key's fingerprint, and the key's Ed25519 signature of the
// manifest, which the key's holder makes where the key is: asked for through a mobilynet sign request (its
// docs/sign-requests.md), which the holder approves on their own device by the code the requester shows, or pasted by
// hand. mobilynet checks the signature against each of
// the project's release keys and the output against the manifest at once, refusing `422` under its field, and moves the
// app to the release, its host switching it back to the version it ran when the release's check fails.
// What this module holds: the upload's body (a plain tar of manifest.json, manifest.sig and output.tar, in that order,
// each member written as mn's tarMember writes it, the output read from its file as it is sent), the manifest's reading,
// the output's declaration's reading, the settings a release may send, and the adapter's calls, which a host's
// Production of a signed release (signedRelease.js) makes, the sign request's among them.
//
// A release's settings (the owner's decision of 30 Nov 2026): a signed release sends the app's plain settings, the
// Production Env's, each fixed in the release's own declaration as a `value`, which mobilynet takes as the release's
// alone (its docs/stages/app-environment.md, "The settings": no settings call may change one), so the release key signs
// them with the rest of the release (the manifest names the declaration's SHA-256). Every secret is set only at mobilynet:
// an ordinary one in the app's settings, one the installation's operator keeps (`operatorOnly`) through mng control
// restore --env. mobilynet's own marks on each setting decide which is which (releaseSettingsProblem); Vibe64 lists none.

const BLOCK = 512;
const MANIFEST_FORMAT = "mobilynet-release-manifest-1";
const HEX64 = /^[0-9a-f]{64}$/u;
const MANIFEST_WORDS = `A prebuilt release's manifest is JSON of format ${MANIFEST_FORMAT}, naming its key's fingerprint, its output's `
  + "SHA-256 and size in bytes, and its declaration's SHA-256: { \"format\", \"key\", \"output\": { \"sha256\", \"bytes\" }, \"declaration\": { \"sha256\" } }.";
// A prebuilt output's declaration: its first entry after its root folder, the file its manifest's declaration.sha256
// names (mobilynet's prebuiltRelease.js declarationOf), a few KB, never over mobilynet's 1 MiB.
const DECLARATION_FILE = "mobilynet.json";
const DECLARATION_MAX_BYTES = 1024 * 1024;
const DECLARATION_WORDS = `A prebuilt release's output holds its ${DECLARATION_FILE} first, after its root folder: the JSON object its manifest's `
  + "declaration.sha256 names.";

const sha256Of = (bytes) => createHash("sha256").update(bytes).digest("hex");
const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
/** A tar header's field as text, up to its first NUL. @param {Buffer} header @param {number} at @param {number} length */
const fieldOf = (header, at, length) => header.subarray(at, at + length).toString("utf8").replace(/\0[\s\S]*$/u, "");
/** A fixed value as the app's process reads it (a string as is, a number or true/false as its text), or null for none. */
const valueText = (value) => (typeof value === "string" ? value : ["number", "boolean"].includes(typeof value) ? String(value) : null);

/** A tar member's header as mn's tarMember writes one: ustar, mode 0644, owner 0, time 0. @param {string} name @param {number} size */
function memberHeader(name, size) {
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, "ascii");
  header.write("0000000\0", 108, "ascii");
  header.write("0000000\0", 116, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  header.write("00000000000\0", 136, "ascii");
  header.write("        ", 148, "ascii");
  header.write("0", 156, "ascii");
  header.write("ustar\0" + "00", 257, "ascii");
  header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return header;
}

const padding = (size) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

/**
 * The upload's body, made anew for each request: manifest.json, manifest.sig (the signature, one line) and output.tar
 * read from its file, then the archive's two zero blocks. An output whose file isn't `size` bytes as it is read ends
 * the upload with an error rather than sending a broken archive.
 * @param {{ manifest: Buffer, signature: string, output: { path: string }, size: number }} release
 */
async function* prebuiltTar({ manifest, signature, output, size }) {
  const sig = Buffer.from(`${String(signature).trim()}\n`, "utf8");
  for (const [name, data] of [["manifest.json", manifest], ["manifest.sig", sig]]) {
    yield memberHeader(name, data.length);
    yield data;
    yield padding(data.length);
  }
  yield memberHeader("output.tar", size);
  let sent = 0;
  for await (const chunk of createReadStream(output.path)) {
    sent += chunk.length;
    if (sent > size) break;
    yield chunk;
  }
  if (sent !== size) throw new Error(`${output.path} changed while it was sent: it was ${size} bytes.`);
  yield padding(size);
  yield Buffer.alloc(2 * BLOCK);
}

/**
 * A prebuilt release's manifest as mobilynet names its parts: `{ key, output: { sha256, bytes }, declaration: { sha256 } }`,
 * or a `prebuilt_manifest_invalid` error saying what one is.
 * @param {Buffer | string} bytes
 */
function readReleaseManifest(bytes) {
  let parsed = null;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    parsed = null;
  }
  const valid = parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.format === MANIFEST_FORMAT
    && HEX64.test(String(parsed.key ?? "")) && HEX64.test(String(parsed.output?.sha256 ?? ""))
    && Number.isSafeInteger(parsed.output?.bytes) && parsed.output.bytes > 0 && HEX64.test(String(parsed.declaration?.sha256 ?? ""));
  if (!valid) throw deployError("prebuilt_manifest_invalid", MANIFEST_WORDS, 422);
  return { key: parsed.key, output: { sha256: parsed.output.sha256, bytes: parsed.output.bytes }, declaration: { sha256: parsed.declaration.sha256 } };
}

/**
 * A prebuilt output's declaration, read from the start of its file: the first entry after its root folder, which must
 * be mobilynet.json, a JSON object whose SHA-256 is the one its manifest names; else a `prebuilt_declaration_invalid`
 * error saying what it must be.
 * @param {string} file the output's @param {string} sha256 the manifest's declaration.sha256
 */
async function readReleaseDeclaration(file, sha256) {
  const handle = await open(file, "r");
  try {
    let offset = 0;
    for (;;) {
      const header = Buffer.alloc(BLOCK);
      const { bytesRead } = await handle.read(header, 0, BLOCK, offset);
      if (bytesRead < BLOCK || header.every((byte) => byte === 0)) break;
      const size = Number.parseInt(fieldOf(header, 124, 12).trim() || "0", 8);
      const name = fieldOf(header, 0, 100).replace(/^\.?\//u, "");
      const type = fieldOf(header, 156, 1) || "0";
      if (type === "5" && (name === "" || name === ".")) {
        offset += BLOCK;
        continue;
      }
      if (name !== DECLARATION_FILE || type !== "0" || !Number.isSafeInteger(size) || size > DECLARATION_MAX_BYTES) break;
      const bytes = Buffer.alloc(size);
      if ((await handle.read(bytes, 0, size, offset + BLOCK)).bytesRead !== size) break;
      if (sha256Of(bytes) !== sha256) {
        throw deployError("prebuilt_declaration_invalid", `The output's ${DECLARATION_FILE} has the SHA-256 ${sha256Of(bytes)}; its manifest names ${sha256}.`, 422);
      }
      let parsed = null;
      try {
        parsed = JSON.parse(bytes.toString("utf8"));
      } catch {
        parsed = null;
      }
      if (!isRecord(parsed)) break;
      return parsed;
    }
  } finally {
    await handle.close();
  }
  throw deployError("prebuilt_declaration_invalid", DECLARATION_WORDS, 422);
}

/**
 * Why a signed release can't send these settings, every name in one sentence each, or "": by mobilynet's marks, one
 * its installation's operator keeps (`operatorOnly`) is set only through mng control restore --env and a secret one in
 * the app's settings at mobilynet, never in the Production Env. Before a build, the marks are those of the release the
 * app runs (its `declaredSettings`), so a name the new release adds isn't refused there; after it, they are the built
 * release's own (`declaration`), which must also declare each name and fix it at exactly the value given, as its
 * command writes V64_RELEASE_SETTINGS into it.
 * @param {{ vps: string, app: { name: string, declaredSettings?: ReadonlyArray<{ name: string, secret?: boolean, operatorOnly?: boolean }> },
 *   settings: Record<string, string>, declaration?: Record<string, any> | null }} input
 */
function releaseSettingsProblem({ vps, app, settings, declaration = null }) {
  const declared = declaration
    ? new Map(Object.entries(isRecord(declaration.settings) ? declaration.settings : {}))
    : new Map((app.declaredSettings ?? []).map((setting) => [setting.name, setting]));
  const problems = [];
  for (const [name, value] of Object.entries(settings)) {
    const setting = declared.get(name) ?? null;
    if (setting?.operatorOnly === true) {
      problems.push(`${name} is the installation operator's alone at mobilynet: it is set only through mng control restore --env, never in the Production Env.`);
    } else if (setting?.secret === true) {
      problems.push(`${name} is a secret of ${app.name}: set it at mobilynet, in the app's settings (mn app set ${vps} ${app.name} --secret ${name}=…), never in the Production Env.`);
    } else if (declaration && !setting) {
      problems.push(`${name} isn't a setting ${app.name}'s release declares: remove it from the Production Env.`);
    } else if (declaration && valueText(setting.value) !== value) {
      problems.push(`The release doesn't fix ${name} at the value the Production Env gives: its command must write V64_RELEASE_SETTINGS into the release's ${DECLARATION_FILE}.`);
    }
  }
  return problems.join(" ");
}

/**
 * A machine's app as a host reads it: what it runs, what it moves to, why it last failed, and the settings the release
 * it runs (or moves to) declares, each with mobilynet's marks: whether it is secret, and whether the installation's
 * operator alone sets it (`operatorOnly`). @param {any} app
 */
const appOf = (app) => ({
  name: app.name,
  package: app.package ?? null,
  version: app.version ?? null,
  wantedVersion: app.wantedVersion ?? null,
  previousVersion: app.previousVersion ?? null,
  state: app.state,
  lastFailure: app.lastFailure ?? null,
  changedAt: app.changedAt ?? null,
  declaredSettings: (Array.isArray(app.declaredSettings) ? app.declaredSettings : []).map((setting) => ({
    name: String(setting.name), secret: setting.secret === true, operatorOnly: setting.operatorOnly === true
  }))
});

/**
 * A sign request as the engine keeps it: its id, state and reason, the code its key's holder picks, when it expires, how
 * many signers hold its key and poll (while it is open, else null), and its signature once approved.
 * @param {any} request mobilynet's
 */
const signRequestOf = (request) => ({
  id: String(request.id),
  state: String(request.state),
  reason: request.reason ?? null,
  matchCode: request.matchCode ?? null,
  expiresAt: request.expiresAt ?? null,
  signers: request.signers ? { registered: Number(request.signers.registered) || 0, online: Number(request.signers.online) || 0 } : null,
  signature: request.signature ?? null
});

/** Each machine's apps of the project, one machine after another: what a mobilynet before its list of them answers. */
async function appsByMachine({ client, calls }) {
  const listed = [];
  for (const vps of await calls.listVpses()) {
    for (const app of await client.listVpsApps(vps.id)) listed.push({ vps, app });
  }
  return listed;
}

/**
 * The adapter's calls for a signed release, over the client and the mobilynet project's calls.
 * @param {{ client: any, calls: any }} parts
 */
function createPrebuiltCalls({ client, calls }) {
  return Object.freeze({
    readReleaseManifest,
    readReleaseDeclaration,
    releaseSettingsProblem,
    /**
     * Hands a machine's app one signed prebuilt release (`vps:manage`): `{ version, app }`, the release's version and
     * the app moving to it. A release mobilynet refuses is a `prebuilt_refused` error carrying mobilynet's `field` and
     * its words for it, never tried again; anything else is mobilynet's error as it came.
     * @param {{ vps: string, app: string, output: { path: string, sha256: string }, manifest: Buffer, signature: string }} release
     */
    async releasePrebuilt({ vps, app, output, manifest, signature }) {
      try {
        const answered = await client.releasePrebuilt(vps, app, { manifest, signature, output });
        return { version: answered.release.version, app: appOf(answered.app) };
      } catch (error) {
        const fieldErrors = error?.status === 422 ? error.details?.fieldErrors : null;
        if (!fieldErrors || Object.keys(fieldErrors).length === 0) throw error;
        const [[field, words], ...others] = Object.entries(fieldErrors);
        // Every field mobilynet refused is said, so a person fixes them in one go: each retry uploads the whole output.
        const also = others.map(([name, why]) => `“${name}” ${String(why).trim().replace(/[.\s]+$/u, "")}`);
        const message = also.length > 0 ? `${String(words).trim()} Also refused: ${also.join("; ")}.` : String(words);
        throw Object.assign(deployError("prebuilt_refused", message, 422, error.details), { field, retryable: false, cause: error });
      }
    },
    /** A machine's app (`vps:read`), or null when the machine or the app is none of the project's. @param {{ vps: string, app: string }} where */
    async readVpsApp({ vps, app }) {
      const found = await client.readVpsApp(vps, app);
      return found ? appOf(found) : null;
    },
    /**
     * Every app of the project's releases on each of its machines not destroyed (`vps:read`), by machine and app name:
     * `{ vps: { id, name, state, region }, app: { name, version, state } }`. A catalogue package's app takes none. Read
     * as mobilynet's one list of them, a request a page of 100 apps; a mobilynet before it is read as each machine's
     * (appsByMachine), one request for its machines and one a machine.
     */
    async listVpsApps() {
      const listed = (await calls.listVpsApps()) ?? await appsByMachine({ client, calls });
      return listed.filter(({ app }) => !app.package)
        .map(({ vps, app }) => ({ vps: { id: vps.id, name: vps.name, state: vps.state, region: vps.region }, app: { name: app.name, version: app.version ?? null, state: app.state } }))
        .sort((one, other) => one.vps.name.localeCompare(other.vps.name) || one.vps.id.localeCompare(other.vps.id) || one.app.name.localeCompare(other.app.name));
    },
    /**
     * Asks the release key's holder to sign a manifest on their own device, through a sign request of the project's
     * (`signatures:request`): the request (signRequestOf), `waiting`, with the code its holder picks. A refusal is
     * mobilynet's error as it came.
     * @param {{ key: string, manifest: Buffer, name: string }} request the key's fingerprint, the manifest's bytes, what to call it
     */
    async fileSignRequest({ key, manifest, name }) {
      return signRequestOf(await calls.fileSignRequest({ key, manifest, name }));
    },
    /**
     * A sign request (`signatures:request`), or null when mobilynet has none by that id; `wait` seconds while it is open
     * for it to change, `signal` ending the wait early. @param {string} id @param {{ wait?: number, signal?: AbortSignal }} [options]
     */
    async readSignRequest(id, { wait = 0, signal } = {}) {
      const found = await client.readSignRequest(id, { wait, signal });
      return found ? signRequestOf(found) : null;
    },
    /** Cancels an open sign request (`signatures:request`): nothing is signed. @param {string} id */
    async cancelSignRequest(id) {
      return signRequestOf(await client.cancelSignRequest(id));
    },
    /** The project's release keys (`vps:read`): `{ name, fingerprint, publicKey, createdBy, createdAt }`, oldest first. */
    async listReleaseKeys() {
      return (await calls.listReleaseKeys()).map(({ name, fingerprint, publicKey, createdBy, createdAt }) => ({ name, fingerprint, publicKey, createdBy, createdAt }));
    }
  });
}

export { createPrebuiltCalls, prebuiltTar, readReleaseManifest };
