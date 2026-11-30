import { createHash, createPublicKey, randomInt } from "node:crypto";

import { verifiedBy } from "./releases.js";

// mobilynet's sign requests in the stand-in (its docs/sign-requests.md and openApiSignRequests.js, main 78b4c5079): a
// requester holding `signatures:request` files a release's manifest for the signature of one of its project's release
// keys (`POST /v1/sign-requests`, `{ kind: "release-manifest", key, project, subject, sha256, name? }`), reads it
// (`GET /v1/sign-requests/{id}?wait=`, its `signature` once approved) and cancels it (`POST …/cancel`). mobilynet
// answers its id, its 6-character match code (from 23456789ABCDEFGHJKMNPQRSTVWXYZ) and how many of the organisation's
// signers hold the key and are online. A request is `waiting` until the key's holder picks a code on their device:
// the right one makes it `chosen`, any other ends it `refused` (`wrong_code`); a chosen one's signature is checked
// against the signer's registered key before it is `approved`, one that doesn't verify ends it `refused`
// (`signature_invalid`); the device's own refusal ends it `refused` with its reason; 10 minutes from filing it reads
// `expired`; a cancel ends it `cancelled`. An ended request drops its bytes. A project key files and reads its own
// project's requests alone (another's answer `404`), and the manifest must name the key and the key be one of the
// project's release keys (`422 validation_failed` under `subject` or `key`), its bytes at most 1 MiB and their SHA-256
// the one sent (`subject`, `sha256`). Each change is an event of the project's.
// The key's holder and their device are the stand-in's controls (`signers`, `requests`): a signer registered for a
// public key, online or not, and a request's pick, signature and refusal, as `mn signer run` sends them.
// STAND-IN ONLY: `wait` answers at once, whatever it asks; no list of requests, no signers' API (registration, the
// long poll, the subject's download), no base's request; `signers:manage` reads nothing here.

const MATCH_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 6;
const EXPIRES_MS = 10 * 60_000;
const MOST_SUBJECT_BYTES = 1024 * 1024;
const MOST_WAIT_SECONDS = 25;
const HEX64 = /^[0-9a-f]{64}$/u;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u;
const OPEN = Object.freeze(["waiting", "chosen"]);
const DEVICE_REASONS = Object.freeze(["refused", "digest_mismatch", "subject_refused"]);

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const randomCode = () => Array.from({ length: CODE_LENGTH }, () => MATCH_ALPHABET[randomInt(MATCH_ALPHABET.length)]).join("");

/** A match code and the three codes a signer shows, the two others fresh, in a random order. */
function matchCodes() {
  const matchCode = randomCode();
  const codes = new Set([matchCode]);
  while (codes.size < 3) codes.add(randomCode());
  const choices = [...codes];
  for (let at = choices.length - 1; at > 0; at -= 1) {
    const other = randomInt(at + 1);
    [choices[at], choices[other]] = [choices[other], choices[at]];
  }
  return { matchCode, choices };
}

/**
 * @param {any} world the stand-in's (standIn.js)
 * @param {{ releaseKeysOf: (projectId: string) => ReadonlyArray<{ fingerprint: string, publicKey: string }>, projectName: (projectId: string) => string }} parts
 */
function createStandInSignRequests(world, { releaseKeysOf, projectName }) {
  const { answer, failure, nextId, at, now, notFound } = world;
  /** @type {Map<string, any>} each request, by id */
  const requests = new Map();
  /** @type {Map<string, { id: string, name: string, fingerprint: string, publicKey: string, online: boolean, revoked: boolean }>} each signer, by id */
  const signers = new Map();

  const invalid = (fieldErrors) => failure(422, "validation_failed", `Check ${Object.keys(fieldErrors).join(", ")}.`, { fieldErrors });
  /** A request's state now: an open one past its 10 minutes is expired. @param {any} row */
  const stateNow = (row) => (OPEN.includes(row.state) && now().getTime() >= Date.parse(row.expiresAt) ? "expired" : row.state);
  const signersOf = (fingerprint) => {
    const live = [...signers.values()].filter((one) => one.fingerprint === fingerprint && !one.revoked);
    return { registered: live.length, online: live.filter((one) => one.online).length };
  };

  /** A request as mobilynet answers its filer: its match code, its signature once approved, its signers while open. */
  function view(row) {
    const state = stateNow(row);
    return {
      id: row.id,
      kind: row.kind,
      key: row.fingerprint,
      state,
      reason: state === "expired" ? "expired" : row.reason,
      matchCode: row.matchCode,
      subject: { name: row.name, sha256: row.sha256, bytes: row.bytes },
      project: { id: row.projectId, name: projectName(row.projectId) },
      requestedBy: { kind: "key", name: row.requestedBy },
      requestedAt: row.requestedAt,
      expiresAt: row.expiresAt,
      chosenAt: row.chosenAt,
      endedAt: row.endedAt,
      signer: row.signerId ? { id: row.signerId, name: signers.get(row.signerId)?.name ?? null } : null,
      ...(state === "approved" ? { signature: row.signature } : {}),
      ...(OPEN.includes(state) ? { signers: signersOf(row.fingerprint) } : {})
    };
  }

  /** Ends an open request, dropping its bytes, with its event. @param {any} row @param {string} state @param {string} reason */
  function end(row, state, reason) {
    Object.assign(row, { state, reason, subjectBytes: null, endedAt: at() });
    world.emitIn(row.projectId, `sign_request.${state}`, { kind: "sign_request", id: row.id }, { reason });
  }

  /** `POST /v1/sign-requests`. */
  function file(body, caller) {
    const given = body && typeof body === "object" ? body : {};
    if (given.kind !== "release-manifest") return invalid({ kind: "release-manifest: a release's manifest, as mng control sign writes one." });
    if (typeof given.project !== "string" || given.project === "") return invalid({ project: "The project the release is for, by its id." });
    if (!world.reaches(caller, given.project)) return notFound("project");
    if (given.name !== undefined && given.name !== null && (typeof given.name !== "string" || given.name.trim() === "" || given.name.length > 128)) {
      return invalid({ name: "What the requester calls it: 1 to 128 characters." });
    }
    const errors = {};
    if (!HEX64.test(String(given.key ?? ""))) errors.key = "The key's fingerprint: the SHA-256 of its SPKI DER, 64 hexadecimal digits, as a release's manifest names it.";
    const text = typeof given.subject === "string" ? given.subject : "";
    const bytes = BASE64.test(text) && text.length % 4 === 0 ? Buffer.from(text, "base64") : Buffer.alloc(0);
    if (bytes.length === 0 || bytes.length > MOST_SUBJECT_BYTES || bytes.toString("base64") !== text) {
      errors.subject = `The bytes to sign, base64: 1 byte to ${MOST_SUBJECT_BYTES} bytes.`;
    } else if (String(given.sha256 ?? "").toLowerCase() !== sha256(bytes)) {
      errors.sha256 = "The bytes' SHA-256, in hex: this isn't it, so they changed on the way.";
    }
    if (Object.keys(errors).length > 0) return invalid(errors);
    let manifest = null;
    try {
      manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      // Refused below.
    }
    if (manifest?.format !== "mobilynet-release-manifest-1" || !HEX64.test(String(manifest.output?.sha256 ?? ""))) {
      return invalid({ subject: "A release-manifest request carries a release's manifest: JSON of format mobilynet-release-manifest-1, naming its output's SHA-256." });
    }
    if (manifest.key !== given.key) return invalid({ key: `The manifest names the key ${String(manifest.key).slice(0, 64)}, not ${given.key}.` });
    if (!releaseKeysOf(given.project).some((one) => one.fingerprint === given.key)) {
      return invalid({ key: `${given.key} isn't one of project ${projectName(given.project)}'s release keys: an owner or admin adds it first (mn release-keys add, or the project's Settings, Release keys).` });
    }
    const { matchCode, choices } = matchCodes();
    const row = {
      id: nextId("sgr"),
      kind: "release-manifest",
      projectId: given.project,
      fingerprint: given.key,
      name: given.name?.trim() || `release ${manifest.output.sha256.slice(0, 12)}`,
      sha256: sha256(bytes),
      bytes: bytes.length,
      subjectBytes: bytes,
      matchCode,
      choices,
      state: "waiting",
      reason: null,
      signature: null,
      signerId: null,
      requestedBy: caller.name,
      requestedAt: at(),
      expiresAt: new Date(now().getTime() + EXPIRES_MS).toISOString(),
      chosenAt: null,
      endedAt: null
    };
    requests.set(row.id, row);
    world.emitIn(row.projectId, "sign_request.filed", { kind: "sign_request", id: row.id }, { sha256: row.sha256, bytes: row.bytes });
    return answer(201, { signRequest: view(row) });
  }

  /** A request the caller reaches, or null. @param {any} caller @param {string} id */
  const requestOf = (caller, id) => {
    const row = requests.get(id);
    return row && world.reaches(caller, row.projectId) ? row : null;
  };

  /**
   * Answers a request about sign requests, or null when it is none of them.
   * @param {{ method: string, path: string, params: URLSearchParams, body: any, caller: any }} request
   */
  function request({ method, path, params, body, caller }) {
    if (path === "/v1/sign-requests") return method === "POST" ? file(body, caller) : null;
    const one = /^\/v1\/sign-requests\/([^/]+)(\/cancel)?$/u.exec(path);
    if (!one) return null;
    const row = requestOf(caller, decodeURIComponent(one[1]));
    if (one[2]) {
      if (method !== "POST") return null;
      if (!row) return notFound("sign request");
      const state = stateNow(row);
      if (state === "expired") return failure(409, "sign_request_expired", "This sign request has expired: file it again.");
      if (!OPEN.includes(state)) return failure(409, "invalid_state", `This sign request is ${state}.`, { state });
      end(row, "cancelled", "cancelled");
      return answer(200, { signRequest: view(row) });
    }
    if (method !== "GET") return null;
    const wait = params.get("wait");
    if (wait !== null && wait !== "" && !(/^\d+$/u.test(wait) && Number(wait) <= MOST_WAIT_SECONDS)) {
      return invalid({ wait: `A whole number of seconds from 0 to ${MOST_WAIT_SECONDS}.` });
    }
    return row ? answer(200, { signRequest: view(row) }) : notFound("sign request");
  }

  /** A request by id for a control, open unless `ended` is allowed. @param {string} id */
  const rowNamed = (id) => {
    const row = requests.get(id);
    if (!row) throw new Error(`The stand-in has no sign request ${id}.`);
    return row;
  };
  /** The device's act on an open request: refused once it isn't open. @param {any} row @param {string[]} states */
  const openIn = (row, states) => {
    const state = stateNow(row);
    if (!states.includes(state)) throw new Error(`The sign request ${row.id} is ${state}: a signer can't act on it.`);
  };

  const controls = Object.freeze({
    /**
     * A signer of the organisation for an Ed25519 public key (the base64 of its SPKI DER), as `mn signer add` registers
     * one; answers its id. @param {{ publicKey: string, name?: string, online?: boolean }} signer
     */
    add: ({ publicKey, name = "release laptop", online = true }) => {
      const der = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" }).export({ format: "der", type: "spki" });
      const id = nextId("sgn");
      signers.set(id, { id, name, fingerprint: sha256(der), publicKey: der.toString("base64"), online, revoked: false });
      return id;
    },
    /** A signer polling, or no longer. @param {string} id @param {boolean} online */
    setOnline: (id, online) => {
      const signer = signers.get(id);
      if (!signer) throw new Error(`The stand-in has no signer ${id}.`);
      signer.online = online;
    },
    /** Revokes a signer: nothing is offered to it, and it counts no longer. @param {string} id */
    revoke: (id) => {
      const signer = signers.get(id);
      if (!signer) throw new Error(`The stand-in has no signer ${id}.`);
      signer.revoked = true;
    }
  });

  const requestControls = Object.freeze({
    /** Every request as its filer reads it, oldest first, with the three codes a signer shows. */
    all: () => [...requests.values()].map((row) => ({ ...view(row), choices: [...row.choices] })),
    /** The bytes an open request asks to be signed, as a signer downloads them. @param {string} id */
    subject: (id) => {
      const row = rowNamed(id);
      openIn(row, OPEN);
      return Buffer.from(row.subjectBytes);
    },
    /**
     * The person's pick on their device, by the first signer online for the key: the right code makes it `chosen`, any
     * other ends it refused, `wrong_code`. Answers whether it was the right one. @param {string} id @param {string} code
     */
    choose: (id, code) => {
      const row = rowNamed(id);
      openIn(row, ["waiting"]);
      const signer = [...signers.values()].find((one) => one.fingerprint === row.fingerprint && !one.revoked && one.online);
      if (!signer) throw new Error(`No signer online holds the key ${row.fingerprint.slice(0, 12)}.`);
      if (code !== row.matchCode) {
        end(row, "refused", "wrong_code");
        return false;
      }
      Object.assign(row, { state: "chosen", signerId: signer.id, chosenAt: at() });
      world.emitIn(row.projectId, "sign_request.chosen", { kind: "sign_request", id: row.id }, { signer: signer.id });
      return true;
    },
    /**
     * The device's signature of a chosen request, checked against the key its signer registered: `approved`, or ended
     * refused, `signature_invalid`. Answers whether it verified. @param {string} id @param {string} signature base64
     */
    sign: (id, signature) => {
      const row = rowNamed(id);
      openIn(row, ["chosen"]);
      const signer = signers.get(row.signerId);
      const checked = verifiedBy(row.subjectBytes.toString("utf8"), String(signature), { publicKey: signer.publicKey, fingerprint: signer.fingerprint });
      if (!checked.fields) {
        end(row, "refused", "signature_invalid");
        return false;
      }
      row.signature = String(signature);
      end(row, "approved", null);
      return true;
    },
    /** The device's refusal: the person's Refuse, or its own of the bytes. @param {string} id @param {string} [reason] */
    refuse: (id, reason = "refused") => {
      if (!DEVICE_REASONS.includes(reason)) throw new Error(`A device refuses as ${DEVICE_REASONS.join(", ")}.`);
      const row = rowNamed(id);
      openIn(row, OPEN);
      end(row, "refused", reason);
    }
  });

  return Object.freeze({ request, signers: controls, requests: requestControls });
}

export { MATCH_ALPHABET, createStandInSignRequests };
