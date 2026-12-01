import { declaredNameProblem } from "../settingNames.js";
import { releaseNameProblem } from "./environment.js";

// mobilynet's app secrets and a machine app's secrets as its stand-in answers them (the shape the deploy engine asks
// mobilynet for, being built: its docs/stages/app-secrets.md):
//
// - An app secret is a secret of one app of a project, held once, which every App Service taking that app's secrets
//   (its `secretsApp`, its own app when unset; only those it names, `appSecretNames`, when it names some) takes as it
//   is when a release or settings refresh starts: its instances
//   start with it, the service keeps that copy once the refresh succeeded (its `appSecrets` names each with its
//   revision), and a restart, a replaced instance or a scale-out uses the copy taken (services.js, serviceEngine.js).
//   `GET /v1/projects/{p}/apps/{app}/secrets` lists at most 100 by name (`services:read`), never a value; `PUT …/{name}`
//   `{ value }` sets one (`services:manage`, with an Idempotency-Key), each set a new revision (`asr_…`); `DELETE`
//   removes it (`services:manage`), `404` when none; `GET …/{name}` reads one value (`secrets:read`, the read rule
//   below), `Cache-Control: no-store`. A name the release of a service taking them fixes or a link fills is refused
//   `422` under `name`, as is a name mobilynet sets itself; a value empty, past 4096 characters or with a NUL under
//   `value`. An app holds at most 100 (mobilynet's requireRoom): a new name past them is refused `422` under `name`
//   with the field code `app_secrets_full`, nothing written, so a list and a refresh's take hold every one.
// - A machine app's secrets (mobilynet's vpsAppSecrets.js): the values it holds under the names its release declares
//   secret, neither fixed by the release nor filled by a link. `GET /v1/vps/{v}/apps/{app}/secrets` (`vps:read`) lists
//   them, each with whether its declaration requires it and marks it restore only (mobilynet's `operatorOnly`), and
//   none held under another name; `GET …/{name}` reads one (`secrets:read`), `404` for a name the list doesn't show
//   before the read rule uses a code; `PUT …/{name}` sets one (`vps:manage`), which the app takes at once (its start
//   and check run again), answering as mobilynet's PATCH of the app does, `202 { app, operation }`, with the secret's
//   `{ name, setAt }` beside them; it is refused in mobilynet's order: a malformed name or one mobilynet sets under
//   `name`, `409 setting_restore_only`, then under `value`, then under `name` a name the app doesn't declare, declares
//   but not as a secret, or its release fixes. The existing `DELETE /v1/vps/{v}/apps/{app}/settings/{name}`
//   (`vps:manage`) removes one, `202 { app, operation }`, refusing in mobilynet's order (machineApps.js deleteSetting)
//   a restore-only one `422` under its name with the field code `setting_restore_only`, then one the app doesn't hold
//   `404`, then a required one `422` under its name. Only a restore writes a restore-only one (the stand-in's `restore`
//   control). A refusal's `details.fieldCodes` names mobilynet's code of each field that has one, there only then.
//
// The read rule (the design's "owner present"): beside `secrets:read`, a key a person made (a creator) needs that
// person's fresh authenticator code in `MobilyNet-Authenticator-Code`, each code good for one read, as mobilynet's
// release keys prove one (`403 authenticator_code_required`; `403 authenticator_code_refused` with `details.reason`
// `wrong` or `used`; after five wrong codes `429 authenticator_locked` with `retryAfterSeconds`); a key no person made
// reads only when it was minted holding `secrets:read` alone and living at most 10 minutes (`403
// secret_read_key_refused`).
// A project reads at most 60 values an hour (`429 rate_limited`). Every set, removal and read is an event of the
// project naming the app, the secret, the key and who proved the read, never a value.
// A machine app's marks are the settings its release declares, as the stand-in's machines hold them (machines.js
// `declaredSettings`, each with its marks and the `value` a release fixes): one model of them, never a second here.
// STAND-IN ONLY: those settings are the ones the machines' `addApp` control gave, kept through its releases, never read
// from a release it is handed.

const SECRET_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;
const MAX_SECRET = 4096;
// An app's secrets at most (mobilynet's LIST_MOST): a set of a new name past them is refused, so a list holds every one.
const LIST_MAX = 100;
const READS_AN_HOUR = 60;
const HOUR_MS = 60 * 60 * 1000;
// A key no person made reads a secret only when it lives at most this long.
const READ_KEY_SECONDS = 600;
const NO_STORE = Object.freeze({ "cache-control": "no-store" });

/** Why mobilynet refuses a secret's value, or "". @param {unknown} value */
function valueProblem(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_SECRET) return `Text of 1 to ${MAX_SECRET} characters.`;
  return value.includes("\u0000") ? "An environment variable can't hold a NUL character: give the value without one." : "";
}

/** Why mobilynet refuses a secret's name, or "". @param {string} name */
function nameProblem(name) {
  if (!SECRET_NAME.test(name)) return "A setting's name: a letter, then up to 63 letters, digits and underscores.";
  return declaredNameProblem(name);
}

/**
 * @param {any} world the stand-in's world (standIn.js)
 * @param {object} parts
 * @param {(projectId: string, app: string, name: string) => any[]} parts.declarationsTaking the releases the App Services
 *   taking an app's secret of that name run or move to (services.js), whose names a link fills or the release fixes
 * @param {(caller: any, vpsId: string, app: string) => { machine: any, app: any } | null} parts.machineApp a machine's
 *   app the caller reaches (machines.js appOf)
 */
function createStandInSecrets(world, { declarationsTaking, machineApp }) {
  const { answer, failure, nextId, at, now, once } = world;
  /** @type {Map<string, Map<string, { id: string, value: string, setAt: string, setBy: string }>>} by project and app */
  const appSecrets = new Map();
  /** @type {Map<string, Map<string, { value: string, setAt: string | null }>>} by machine and app */
  const machineSecrets = new Map();
  /** Each value read, by project, for the hourly limit. @type {Array<{ projectId: string, at: number }>} */
  const reads = [];

  // A refusal of fields, with mobilynet's code of each that has one (`fieldCodes`, only then).
  const invalid = (fieldErrors, fieldCodes = null) => failure(422, "validation_failed", `Check ${Object.keys(fieldErrors).join(", ")}.`, {
    fieldErrors, ...(fieldCodes ? { fieldCodes } : {})
  });
  const appKey = (projectId, app) => `${projectId}\u0000${app}`;
  const heldOf = (store, key) => {
    if (!store.has(key)) store.set(key, new Map());
    return store.get(key);
  };
  const restoreOnlyRefusal = (name) => failure(409, "setting_restore_only", `${name} is restore only: only a restore writes it.`, { name });
  // A restore-only setting's removal, in mobilynet's words (appSettings.js operatorOnlyProblem).
  const operatorOnlyProblem = (name) => `${name} is the installation operator's alone: it is set only through mng control restore --env, never by an API call.`;

  /**
   * The read rule (the design's §2.4), or null when the caller may read a value of the project: a creator's fresh code,
   * or a short-lived key holding secrets:read alone; then at most 60 values an hour. The route asked secrets:read.
   * @param {any} caller @param {string} projectId @param {string | undefined} code
   * @returns {{ refusal: any } | { provedBy: string }}
   */
  function readRule(caller, projectId, code) {
    if (caller.creator) {
      if (!code) return { refusal: failure(403, "authenticator_code_required", "Send your authenticator's code as MobilyNet-Authenticator-Code: a secret's value is read with it.") };
      const proved = caller.creator.prove(String(code));
      if (proved === "locked") return { refusal: failure(429, "authenticator_locked", "Too many wrong codes: wait, then send the code your authenticator shows then.", { retryAfterSeconds: 30 }) };
      if (proved === "used") return { refusal: failure(403, "authenticator_code_refused", "That code was used already: send the next one.", { reason: "used" }) };
      if (proved !== "proved") return { refusal: failure(403, "authenticator_code_refused", "That isn't your authenticator's code now.", { reason: "wrong" }) };
    } else {
      const lives = caller.expiresAt && caller.createdAt ? (Date.parse(caller.expiresAt) - Date.parse(caller.createdAt)) / 1000 : Infinity;
      if (caller.scopes.size !== 1 || lives > READ_KEY_SECONDS) {
        return { refusal: failure(403, "secret_read_key_refused", "A key no person made reads a secret only when it holds secrets:read alone and lives at most 10 minutes.") };
      }
    }
    const since = now().getTime() - HOUR_MS;
    if (reads.filter((one) => one.projectId === projectId && one.at > since).length >= READS_AN_HOUR) {
      return { refusal: failure(429, "rate_limited", `A project reads at most ${READS_AN_HOUR} secrets' values an hour.`, { retryAfterSeconds: 60 }) };
    }
    reads.push({ projectId, at: now().getTime() });
    return { provedBy: caller.creator ? caller.creator.person : caller.mintedBy ?? caller.id };
  }

  /** An event of the project, naming no value. */
  const emit = (projectId, type, resource, details) => world.emitIn(projectId, type, resource, details);

  /** `…/projects/{p}/apps/{app}/secrets(/{name})`. */
  function appRequest({ method, projectId, app, name, body, idempotencyKey, caller, authenticatorCode }) {
    const key = appKey(projectId, app);
    const held = heldOf(appSecrets, key);
    const resource = { kind: "app", id: app };
    if (name === null) {
      if (method !== "GET") return null;
      const items = [...held].sort(([one], [other]) => (one < other ? -1 : 1)).slice(0, LIST_MAX)
        .map(([named, one]) => ({ name: named, setAt: one.setAt, setBy: one.setBy, revision: one.id }));
      return answer(200, { items, next: null });
    }
    if (method === "GET") {
      const ruled = readRule(caller, projectId, authenticatorCode);
      if (ruled.refusal) return ruled.refusal;
      const one = held.get(name);
      if (!one) return world.notFound("secret");
      emit(projectId, "app.secret_read", resource, { app, name, keyId: caller.id, provedBy: ruled.provedBy });
      return { ...answer(200, { secret: { name, value: one.value, setAt: one.setAt, revision: one.id } }), headers: NO_STORE };
    }
    if (method === "PUT") {
      return once(idempotencyKey, `${key} secret ${name} ${JSON.stringify(body)}`, () => {
        const why = nameProblem(name) || releaseNameProblem(name, declarationsTaking(projectId, app, name));
        if (why) return invalid({ name: why });
        const valued = valueProblem(body?.value);
        if (valued) return invalid({ value: valued });
        if (!held.has(name) && held.size >= LIST_MAX) {
          return invalid({ name: `An app holds at most ${LIST_MAX} secrets: remove one first.` }, { name: "app_secrets_full" });
        }
        const made = { id: nextId("asr"), value: body.value, setAt: at(), setBy: caller.id };
        held.set(name, made);
        emit(projectId, "app.secret_set", resource, { app, name, keyId: caller.id });
        return answer(200, { secret: { name, setAt: made.setAt, revision: made.id } });
      });
    }
    if (method === "DELETE") {
      if (!held.has(name)) return world.notFound("secret");
      held.delete(name);
      emit(projectId, "app.secret_removed", resource, { app, name, keyId: caller.id });
      return answer(200, { name, removed: true });
    }
    return null;
  }

  /**
   * A machine app's marks on a setting, from the settings its release declares (machines.js): whether it requires it,
   * and whether it is restore only (mobilynet's `operatorOnly`, a setting the installation's operator alone sets).
   * @param {any} app @param {string} name
   */
  function marksOf(app, name) {
    const setting = app.declaredSettings.find((one) => one.name === name);
    return { required: setting?.required === true, restoreOnly: setting?.operatorOnly === true };
  }

  /** A machine app's release as a declaration, the settings it declares by name: which names it fixes. @param {any} app */
  const declarationOf = (app) => ({ settings: Object.fromEntries(app.declaredSettings.map((setting) => [setting.name, setting])) });

  /**
   * Why a machine app takes no secret under a name, in mobilynet's words (vpsAppSecrets.js set), or "": its release
   * fixes it, it declares no such setting, or declares it but not as a secret. A held value under such a name is not
   * one of its secrets (heldSecrets): never listed, never read.
   * @param {any} app @param {string} name
   */
  function machineSecretNameProblem(app, name) {
    const setting = app.declaredSettings.find((one) => one.name === name) ?? null;
    return releaseNameProblem(name, [declarationOf(app)])
      || (!setting ? "The app declares no such setting." : "")
      || (setting.secret !== true ? "Not a secret: give it in the app's settings (PATCH /v1/vps/{vpsId}/apps/{app})." : "");
  }

  /** `/v1/vps/{v}/apps/{app}/secrets(/{name})` and `DELETE /v1/vps/{v}/apps/{app}/settings/{name}`. */
  function machineRequest({ method, vpsId, appName, name, settings, body, caller, authenticatorCode }) {
    const reached = machineApp(caller, vpsId, appName);
    if (!reached) return world.notFound("app");
    const { machine, app, view } = reached;
    const held = heldOf(machineSecrets, appKey(machine.id, app.name));
    const resource = { kind: "vps", id: machine.id };
    const marks = (named) => marksOf(app, named);
    if (name === null) {
      if (method !== "GET") return null;
      const items = [...held].filter(([named]) => !machineSecretNameProblem(app, named)).sort(([one], [other]) => (one < other ? -1 : 1))
        .map(([named, one]) => ({ name: named, setAt: one.setAt, required: marks(named).required, restoreOnly: marks(named).restoreOnly }));
      return answer(200, { items });
    }
    // The operation a change starts: the app's start and check run again (mobilynet's operationView).
    const operation = () => ({ id: nextId("op"), kind: "app", state: "queued", vpsId: machine.id, error: null, createdAt: at(), finishedAt: null });
    if (settings) {
      if (method !== "DELETE") return null;
      if (marks(name).restoreOnly) return invalid({ [name]: operatorOnlyProblem(name) }, { [name]: "setting_restore_only" });
      if (!held.has(name)) return world.notFound("setting");
      if (marks(name).required) return invalid({ [name]: "The app requires it: give it a new value instead." });
      held.delete(name);
      emit(machine.projectId, "vps.app_secret_removed", resource, { vpsId: machine.id, app: app.name, name, keyId: caller.id });
      return answer(202, { app: view(), operation: operation() });
    }
    if (marks(name).restoreOnly) return restoreOnlyRefusal(name);
    if (method === "GET") {
      // A name the list doesn't show is none, before a code is used.
      const one = machineSecretNameProblem(app, name) ? null : held.get(name);
      if (!one) return world.notFound("secret");
      const ruled = readRule(caller, machine.projectId, authenticatorCode);
      if (ruled.refusal) return ruled.refusal;
      emit(machine.projectId, "vps.app_secret_read", resource, { vpsId: machine.id, app: app.name, name, keyId: caller.id, provedBy: ruled.provedBy });
      return { ...answer(200, { secret: { name, value: one.value, setAt: one.setAt } }), headers: NO_STORE };
    }
    if (method === "PUT") {
      // mobilynet's order: a malformed name (one restore only never is), restore only (above), the value, then the
      // name by the release: one writer per name, a name the release fixes being the release's alone.
      const malformed = nameProblem(name);
      if (malformed) return invalid({ name: malformed });
      const valued = valueProblem(body?.value);
      if (valued) return invalid({ value: valued });
      const why = machineSecretNameProblem(app, name);
      if (why) return invalid({ name: why });
      const setAt = at();
      held.set(name, { value: body.value, setAt });
      emit(machine.projectId, "vps.app_secret_set", resource, { vpsId: machine.id, app: app.name, name, keyId: caller.id });
      return answer(202, { app: view(), operation: operation(), secret: { name, setAt } });
    }
    return null;
  }

  const APP_PATH = /^\/v1\/projects\/([^/]+)\/apps\/([^/]+)\/secrets(?:\/([^/]+))?$/u;
  const MACHINE_PATH = /^\/v1\/vps\/([^/]+)\/apps\/([^/]+)\/(secrets|settings)(?:\/([^/]+))?$/u;

  /**
   * Answers a request about secrets, or null when it is none of them.
   * @param {{ method: string, path: string, body: any, idempotencyKey?: string, caller: any, authenticatorCode?: string }} request
   */
  function request({ method, path, body, idempotencyKey, caller, authenticatorCode }) {
    const ofApp = APP_PATH.exec(path);
    if (ofApp) {
      const projectId = decodeURIComponent(ofApp[1]);
      if (!world.reaches(caller, projectId)) return world.notFound("project");
      return appRequest({
        method, projectId, app: decodeURIComponent(ofApp[2]), name: ofApp[3] === undefined ? null : decodeURIComponent(ofApp[3]),
        body, idempotencyKey, caller, authenticatorCode
      });
    }
    const ofMachine = MACHINE_PATH.exec(path);
    if (!ofMachine || (ofMachine[3] === "settings" && ofMachine[4] === undefined)) return null;
    return machineRequest({
      method, vpsId: decodeURIComponent(ofMachine[1]), appName: decodeURIComponent(ofMachine[2]), settings: ofMachine[3] === "settings",
      name: ofMachine[4] === undefined ? null : decodeURIComponent(ofMachine[4]), body, caller, authenticatorCode
    });
  }

  /**
   * The app secrets an App Service takes as a refresh starts: each name with its value and revision.
   * @param {string} projectId @param {string} app @returns {Record<string, { value: string, revision: string }>}
   */
  function takenOf(projectId, app) {
    return Object.fromEntries([...(appSecrets.get(appKey(projectId, app)) ?? new Map())].map(([name, one]) => [name, { value: one.value, revision: one.id }]));
  }

  /**
   * The apps of a project holding secrets, by name, whose lists a project's overview reads (overview.js).
   * @param {string} projectId @returns {string[]}
   */
  function appsOf(projectId) {
    const prefix = appKey(projectId, "");
    return [...appSecrets].filter(([key, held]) => key.startsWith(prefix) && held.size > 0).map(([key]) => key.slice(prefix.length)).sort();
  }

  const controls = Object.freeze({
    /** A project's app secrets with their values, for tests. @param {string} projectId @param {string} app */
    app: (projectId, app) => Object.fromEntries([...(appSecrets.get(appKey(projectId, app)) ?? new Map())].map(([name, one]) => [name, { ...one }])),
    /** A machine app's secrets with their values, for tests. @param {string} vpsId @param {string} app */
    machine: (vpsId, app) => Object.fromEntries([...(machineSecrets.get(appKey(vpsId, app)) ?? new Map())].map(([name, one]) => [name, { ...one }])),
    /** A value a restore writes, restore-only ones too; `setAt` null as one written before set times were kept. */
    restore: (vpsId, app, name, value, { setAt = null } = {}) => heldOf(machineSecrets, appKey(vpsId, app)).set(name, { value, setAt })
  });

  return Object.freeze({ request, takenOf, appsOf, controls });
}

export { createStandInSecrets };
