import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { readVibe64CrashRecords } from "@local/vibe64-core/server/crashRecords";
import { readEnvUserValues } from "@local/vibe64-core/server/envUserValues";
import { currentProjectRequestContext, projectSessionKey } from "@local/vibe64-core/server/projectRequestContext";
import {
  PROBLEM_REPORT_CHAT_KINDS,
  PROBLEM_REPORT_LIMITS,
  PROBLEM_REPORT_SCHEMA,
  maskProblemReport,
  maskProblemText,
  withProblemReportNote
} from "@local/vibe64-core/shared/problemReport";
import { problemLink } from "../../shared/problemConsents.js";

// Report a problem (vibe64-core/shared/problemReport.js holds the bundle's definition and masking): `collect` reads
// what the editor saw around the person's problem into one masked bundle, kept as a draft for that person alone while
// they review it; `send` hands exactly that draft, with their note, to the host's delivery. Download and Copy need
// nothing from here: the page has the reviewed bundle. A draft lives in this server's memory only, for DRAFT_MS.
// `raise` is a session's AI raising a problem it can't fix itself (vibe64-helper raise-problem): its session's report,
// never its chat's words, goes at once with the AI's words as the note, for the person it works for, with no consents.
// The host's answer may ask the person a question about the problem: in a session, problemConsentsService.js shows it.

const DRAFT_MS = 30 * 60 * 1000;
const DRAFTS_PER_PERSON = 5;
const DRAFTS_LIMIT = 50;
// The page's own errors, as the page sends them: bounded here whatever it sends.
const CLIENT_ERROR_FIELDS = Object.freeze(["at", "source", "code", "message"]);
// An Env value is looked for, wherever it might appear, when it is marked secret, its name says it is one, or it is
// long enough to be a key or a password.
const SECRET_ENV_NAME = /(?:TOKEN|SECRET|PASSWORD|PASS|PASSPHRASE|KEY|CREDENTIAL|DSN|DATABASE_URL|PRIVATE|AUTH|COOKIE|SESSION|SALT|SIGNING|WEBHOOK)/iu;
const LONG_ENV_VALUE = 20;
// A problem's title: one line the host lists it by.
const TITLE_CHARACTERS = 300;
// The AI's words, within the note's PROBLEM_REPORT_LIMITS.noteCharacters with the line that says who raised it.
const PROBLEM_DETAILS_CHARACTERS = 3600;
const DELIVERY_UNAVAILABLE = "The editor could not check where this report can be sent. Download or copy it, or check again to offer Send.";
const NOWHERE = "This computer has nowhere to send problems: tell the person what is wrong and what you need.";
const WORDS_REQUIRED = "Give the problem a title and say what is wrong, what you tried and what you need.";
const NO_PERSON = "No person is on this session's request to raise it for: tell the person what is wrong and what you need.";
const MODULE_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
// How many problems an AI raises in RAISE_WINDOW_MS: each raise gathers a report and reaches the host at once, so a
// session's AI in a loop would flood the host under the person's name. The same title and details again within the
// window are the same problem, raised already.
const RAISE_WINDOW_MS = 60 * 60 * 1000;
const RAISES_PER_SESSION = 5;
const RAISES_PER_PERSON = 10;

function refusal(status, code, message) {
  return new AppError(status, message, { code });
}

// A person as the action context names them (uid and username); a draft is theirs alone.
function personKey(actor) {
  return `${actor.uid ?? actor.id ?? ""}:${actor.username}`;
}

/** @param {any} actor */
function requirePerson(actor) {
  if (!actor || typeof actor.username !== "string" || !actor.username) {
    throw refusal(401, "vibe64_problem_report_person_required", "Sign in to report a problem.");
  }
  return actor;
}

// readable-check: allow no-process-state - per-process: installed package versions, read from disk once
const versions = new Map();
/** A package's installed version, found from this file up through node_modules, or null. */
function installedVersion(name) {
  if (versions.has(name)) return versions.get(name);
  let version = null;
  for (let directory = MODULE_DIRECTORY; ; directory = path.dirname(directory)) {
    const file = path.join(directory, "node_modules", ...name.split("/"), "package.json");
    if (existsSync(file)) {
      try {
        version = String(JSON.parse(readFileSync(file, "utf8")).version || "") || null;
      } catch {
        version = null;
      }
      break;
    }
    if (path.dirname(directory) === directory) break;
  }
  versions.set(name, version);
  return version;
}

/** Minutes, at least one, until `ms` from now. @param {number} ms */
function minutesFrom(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

/** `value` as one line: its whitespace runs are one space. @param {unknown} value */
function oneLine(value) {
  return String(value ?? "").replace(/\s+/gu, " ").trim();
}


/** @param {any} errors what the page sent */
function clientErrors(errors) {
  return (Array.isArray(errors) ? errors : []).slice(-PROBLEM_REPORT_LIMITS.clientErrors).map((entry) => (
    Object.fromEntries(CLIENT_ERROR_FIELDS.map((field) => [field, typeof entry?.[field] === "string" ? entry[field] : ""]))
  ));
}

/** @param {any} section what the host said of one of its pages */
function hostSection(section) {
  const fields = section?.fields && typeof section.fields === "object" ? section.fields : {};
  return {
    id: String(section?.id || ""),
    title: String(section?.title || ""),
    state: typeof section?.state === "string" ? section.state : "",
    lastError: section?.lastError && typeof section.lastError === "object"
      ? { code: String(section.lastError.code || ""), message: String(section.lastError.message || ""), at: String(section.lastError.at || "") }
      : null,
    fields: Object.fromEntries(Object.entries(fields).slice(0, PROBLEM_REPORT_LIMITS.hostFields)
      .filter(([, value]) => ["string", "number", "boolean"].includes(typeof value) || value === null))
  };
}

/** The exact values the masking hides: the project's Env values that are, or may be, secrets. */
async function projectSecrets(projectRuntimeRoot) {
  if (!projectRuntimeRoot) return [];
  const { records } = await readEnvUserValues({ projectRuntimeRoot });
  return records
    .filter((record) => typeof record.value === "string" && record.value.trim())
    .filter((record) => record.secret === true || SECRET_ENV_NAME.test(record.key) || record.value.trim().length >= LONG_ENV_VALUE)
    .map((record) => record.value);
}

/**
 * Keeps the bundle within its size by leaving out the oldest of what is longest: timeline events, then turns, then
 * chat messages, halving each until it fits.
 * @param {any} bundle
 */
function withinSize(bundle) {
  const size = () => Buffer.byteLength(JSON.stringify(bundle));
  const lists = [["session", "events"], ["session", "turns"], ["chat", "messages"]];
  for (const [part, list] of lists) {
    while (size() > PROBLEM_REPORT_LIMITS.bundleBytes && Array.isArray(bundle[part]?.[list]) && bundle[part][list].length) {
      bundle[part][list] = bundle[part][list].slice(Math.ceil(bundle[part][list].length / 2));
      bundle.trimmed = true;
    }
  }
  return bundle;
}

/**
 * @param {object} dependencies
 * @param {ReturnType<typeof import("./problemReportSession.js").createProblemReportSessionReader>} dependencies.sessions
 * @param {import("./problemReportHost.js").ProblemReportHost} dependencies.host
 * @param {(user: object | null | undefined) => object | null} dependencies.reporter who reports: the signed-in person
 *   an action's input names (`vibe64User`), or whom the host's absence lets stand for this computer's person; null
 *   refuses
 * @param {string} [dependencies.systemRoot] the editor's system root, where its crash records are
 * @param {{ ask: (sessionId: string, consent: { id: unknown, question: unknown, reference: string, link: string })
 *   => Promise<unknown> }} dependencies.consents
 *   the session's cards for the host's questions
 * @param {(projectSlug: string, operation: () => Promise<unknown>) => Promise<unknown>} [dependencies.runInProject] runs
 *   an operation in a project's request context, as a session's card is written
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {string | null} [dependencies.appVersion] the app's version (studioAppVersion): its root's, as a release
 *   names it, never one read from this module's own place, which a release bundles where no package.json is
 * @param {() => number} [dependencies.now]
 */
function createProblemReportService({
  sessions,
  host,
  reporter,
  systemRoot = "",
  consents,
  runInProject = (_projectSlug, operation) => operation(),
  logger,
  appVersion = null,
  now = Date.now
}) {
  /** @type {Map<string, { person: string, bundle: any, secrets: string[], place: any, expiresAt: number }>} */
  const drafts = new Map();
  // The drafts a send is handing to the host right now: a second send of one waits for the first, so a report is never filed twice.
  const sending = new Set();
  /**
   * The raises of the last RAISE_WINDOW_MS, oldest first, each with its session by project and session
   * (projectSessionKey): a session's id is unique only within its project, so another project's session of the same id
   * never uses up this one's limit.
   * @type {{ at: number, session: string, person: string, problem: string, reference: string }[]}
   */
  const raises = [];

  function forget(at) {
    for (const [id, draft] of drafts) if (draft.expiresAt <= at) drafts.delete(id);
  }

  function keep(draft) {
    const mine = [...drafts].filter(([, entry]) => entry.person === draft.person);
    for (const [id] of mine.slice(0, Math.max(0, mine.length - DRAFTS_PER_PERSON + 1))) drafts.delete(id);
    while (drafts.size >= DRAFTS_LIMIT) drafts.delete(drafts.keys().next().value);
    const id = randomUUID();
    drafts.set(id, draft);
    return id;
  }

  // The editor's crashes in the window: when, what kind and the error's name and code. Never its message, which is the
  // whole server's and may hold any project's values, not only the ones this report knows to hide: the Crashes page
  // keeps it.
  async function crashes(since) {
    if (!systemRoot) return [];
    const { records = [] } = await readVibe64CrashRecords({ systemRoot }).catch(() => ({}));
    return records.filter((record) => Date.parse(record.at) >= since).slice(0, PROBLEM_REPORT_LIMITS.crashes).map((record) => ({
      id: String(record.id || ""),
      at: String(record.at || ""),
      kind: String(record.kind || ""),
      name: String(record.error?.name || ""),
      code: String(record.error?.code || "")
    }));
  }

  /**
   * One masked report of what the editor saw around a problem, for `person`: of the workspace's editor, or with
   * `project`, of that project and the session the input names.
   * @param {any} input `{ page, route, sessionId?, chat?, includeChat?, client? }`
   * @param {any} person
   * @param {{ projectSlug?: string, projectRuntimeRoot?: string }} project
   * @param {number} at
   */
  async function gather(input, person, { projectSlug = "", projectRuntimeRoot = "" }, at) {
    const since = at - PROBLEM_REPORT_LIMITS.windowMs;
    const sessionId = projectSlug ? String(input.sessionId || "") : "";
    const chatKind = PROBLEM_REPORT_CHAT_KINDS.includes(input.chat?.kind) ? input.chat.kind : "";
    const includeChat = Boolean(sessionId && chatKind && input.includeChat === true);
    const place = {
      page: String(input.page || ""),
      route: String(input.route || ""),
      projectSlug,
      sessionId,
      chat: sessionId && chatKind ? { kind: chatKind, id: String(input.chat?.id || "") } : null
    };
    const [session, serverCrashes, contribution, envSecrets] = await Promise.all([
      // A session this project can't read (gone, or never its own) is named as unreadable; the report still comes.
      sessionId
        ? sessions.read(sessionId, { since, until: at + 1, includeChat })
          .catch((error) => ({ sessionId, unreadable: String(error?.code || "vibe64_problem_report_session_unreadable") }))
        : null,
      crashes(since),
      host.contribute({ actor: person, place }).catch((error) => ({ unreadable: String(error?.code || "vibe64_problem_report_host_unreadable") })),
      projectSecrets(projectRuntimeRoot)
    ]);
    const chat = session?.chat || null;
    if (session) delete session.chat;
    const bundle = withinSize({
      schema: PROBLEM_REPORT_SCHEMA,
      reportId: randomUUID(),
      createdAt: new Date(at).toISOString(),
      window: { from: new Date(since).toISOString(), to: new Date(at).toISOString() },
      reporter: { username: String(person.username || ""), role: String(person.role || "") },
      place,
      note: "",
      versions: {
        app: appVersion,
        jskit: installedVersion("@jskit-ai/kernel"),
        genesis: installedVersion("genesis-compiler"),
        node: process.version,
        engine: session?.engine && !session.engine.unreadable ? session.engine : null,
        host: contribution?.versions && typeof contribution.versions === "object"
          ? Object.fromEntries(Object.entries(contribution.versions).filter(([, value]) => typeof value === "string"))
          : {}
      },
      client: {
        userAgent: String(input.client?.userAgent || ""),
        viewport: String(input.client?.viewport || ""),
        language: String(input.client?.language || ""),
        timeZone: String(input.client?.timeZone || ""),
        errors: clientErrors(input.client?.errors)
      },
      server: { crashes: serverCrashes },
      session,
      host: contribution?.unreadable
        ? [{ id: "host", title: "", state: "", lastError: { code: contribution.unreadable, message: "", at: "" }, fields: {} }]
        : (Array.isArray(contribution?.sections) ? contribution.sections : [])
            .slice(0, PROBLEM_REPORT_LIMITS.hostSections).map(hostSection),
      chat: includeChat ? { kind: chatKind, id: place.chat.id, messages: chat?.messages ?? [] } : null
    });
    const secrets = [...envSecrets, ...(Array.isArray(contribution?.secrets) ? contribution.secrets : [])];
    return { bundle: maskProblemReport(bundle, { secrets }), secrets, place };
  }

  /**
   * Hands a report to the host's delivery, and shows the question its answer may ask on the report's session.
   * @param {{ bundle: any, consents: Record<string, boolean>, person: any, raisedBy: "person" | "agent", title: string,
   *   place: any }} report
   */
  async function deliver({ bundle, consents: given, person, raisedBy, title, place }) {
    const answer = await host.deliver({ bundle, consents: given, actor: person, raisedBy, title });
    const reference = String(answer?.reference || "");
    const link = problemLink(answer?.link);
    if (answer?.consent && place.projectSlug && place.sessionId) {
      const { id, question } = answer.consent;
      // The problem is the host's already: a card that can't be shown never takes that back.
      await runInProject(place.projectSlug, () => consents.ask(place.sessionId, { id, question, reference, link }))
        .catch((error) => logger.warn({ err: error, sessionId: place.sessionId }, "A problem's question could not be shown on its session."));
    }
    return { reference, message: String(answer?.message || ""), link };
  }

  /**
   * Collects a report of what the editor saw around the person's problem, for them to review: of the workspace's
   * editor, or with `project`, of that project and the session it names.
   * @param {any} input `{ page, route, sessionId?, chat?, includeChat?, client?, vibe64User }`
   * @param {{ projectSlug?: string, projectRuntimeRoot?: string }} [project]
   */
  async function collect(input, project = {}) {
    const person = requirePerson(reporter(input.vibe64User));
    const at = now();
    forget(at);
    const { bundle: masked, secrets, place } = await gather(input, person, project, at);
    const draftId = keep({ person: personKey(person), bundle: masked, secrets, place, expiresAt: at + DRAFT_MS });
    // A host that cannot answer is not a host that sends nowhere: the review says it could not check, so a retry is offered.
    let deliveryError = "";
    const delivery = await host.delivery({ actor: person }).catch((error) => {
      logger.warn({ err: error }, "A problem report's delivery could not be looked up.");
      deliveryError = DELIVERY_UNAVAILABLE;
      return null;
    });
    return { ok: true, draftId, bundle: masked, delivery, ...(deliveryError ? { deliveryError } : {}) };
  }

  /**
   * Collects a report in the project the request is for (its route's).
   * @param {any} input as collect's
   */
  function collectInProject(input) {
    const project = currentProjectRequestContext();
    return collect(input, { projectSlug: String(project?.slug || ""), projectRuntimeRoot: String(project?.projectRuntimeRoot || "") });
  }

  /**
   * Sends the draft the person reviewed, with their note, through the host's delivery.
   * @param {any} input `{ draftId, note?, consents?, vibe64User }`
   */
  async function send(input) {
    const person = requirePerson(reporter(input.vibe64User));
    forget(now());
    const draftId = String(input.draftId || "");
    const draft = drafts.get(draftId);
    if (!draft || draft.person !== personKey(person)) {
      throw refusal(404, "vibe64_problem_report_draft_missing", "This report's review has expired. Open Report a problem again.");
    }
    if (sending.has(draftId)) {
      throw refusal(409, "vibe64_problem_report_sending", "This report is already being sent. Wait for its reference.");
    }
    sending.add(draftId);
    try {
      return await sendDraft({ input, person, draft, draftId });
    } finally {
      sending.delete(draftId);
    }
  }

  async function sendDraft({ input, person, draft, draftId }) {
    const delivery = await host.delivery({ actor: person });
    if (!delivery) {
      throw refusal(409, "vibe64_problem_report_no_delivery", "This editor sends problem reports nowhere: download or copy the report instead.");
    }
    const declared = new Set((Array.isArray(delivery.consents) ? delivery.consents : []).map((consent) => consent.id));
    const consents = Object.fromEntries([...declared].map((id) => [id, input.consents?.[id] === true]));
    const bundle = withProblemReportNote(draft.bundle, input.note || "", { secrets: draft.secrets });
    // The person's first line names it, or the page they reported from.
    const firstLine = String(input.note || "").split("\n").map(oneLine).find(Boolean) || `Problem on ${draft.place.page || "Vibe64"}`;
    const title = maskProblemText(firstLine, { secrets: draft.secrets, max: TITLE_CHARACTERS });
    const answer = await deliver({ bundle, consents, person, raisedBy: "person", title, place: draft.place });
    drafts.delete(draftId);
    return { ok: true, ...answer };
  }

  /**
   * Refuses a raise past this session's or this person's limit, or the same problem raised again within the window;
   * otherwise counts it, and returns its record.
   * @param {string} session the raising session, by project and session (projectSessionKey)
   * @param {string} person personKey's
   * @param {string} title
   * @param {string} details
   * @param {number} at
   */
  function admitRaise(session, person, title, details, at) {
    while (raises.length && raises[0].at <= at - RAISE_WINDOW_MS) raises.shift();
    const problem = createHash("sha256").update(JSON.stringify([person, title, details])).digest("hex");
    const same = raises.find((entry) => entry.problem === problem);
    if (same) {
      const message = `This problem was raised already${same.reference ? ` (reference ${same.reference})` : ""}, the same `
        + `title and details ${minutesFrom(at - same.at)} ago: tell the person in your reply. Raise it again only with `
        + "something new to say.";
      throw refusal(409, "vibe64_problem_raise_repeated", message);
    }
    for (const [mine, limit, whose] of [
      [raises.filter((entry) => entry.session === session), RAISES_PER_SESSION, "This session has"],
      [raises.filter((entry) => entry.person === person), RAISES_PER_PERSON, "The person has had"]
    ]) {
      if (mine.length >= limit) {
        const message = `${whose} ${limit} problems raised in the last hour, the most there may be. Nothing was sent: tell `
          + `the person what is wrong and what you need. Another can be raised in ${minutesFrom(mine[0].at + RAISE_WINDOW_MS - at)}.`;
        throw refusal(429, "vibe64_problem_raise_limited", message);
      }
    }
    const record = { at, session, person, problem, reference: "" };
    raises.push(record);
    return record;
  }

  /**
   * A session's AI raises a problem it can't fix itself, for the person it works for: its session's report (never its
   * chat's words) goes at once through the host's delivery with its words as the note, and no consents, which are the
   * person's alone. Every raise is new, within RAISES_PER_SESSION for its session and RAISES_PER_PERSON for its person
   * in RAISE_WINDOW_MS, and never the same title and details again in that window. Run in the session's project.
   * Without a delivery nothing is sent.
   * @param {{ sessionId: string, title: unknown, details: unknown, actor: unknown }} input
   */
  async function raise({ sessionId, title: rawTitle, details: rawDetails, actor }) {
    const title = oneLine(rawTitle);
    const details = String(rawDetails ?? "").trim();
    if (!title || !details) {
      throw refusal(400, "vibe64_problem_raise_words_required", WORDS_REQUIRED);
    }
    if (title.length > TITLE_CHARACTERS) {
      throw refusal(400, "vibe64_problem_raise_title_too_long", `Keep the title to ${TITLE_CHARACTERS} characters: it has ${title.length}.`);
    }
    if (details.length > PROBLEM_DETAILS_CHARACTERS) {
      const message = `Keep the details to ${PROBLEM_DETAILS_CHARACTERS} characters: they have ${details.length}.`;
      throw refusal(400, "vibe64_problem_raise_details_too_long", message);
    }
    const person = reporter(/** @type {any} */ (actor));
    if (!person || typeof person.username !== "string" || !person.username) {
      throw refusal(409, "vibe64_problem_raise_person_required", NO_PERSON);
    }
    const delivery = await host.delivery({ actor: person });
    if (!delivery) return { ok: true, sent: false, text: NOWHERE };
    const project = currentProjectRequestContext();
    const projectSlug = String(project?.slug || "");
    const at = now();
    const session = projectSessionKey(String(sessionId || ""), projectSlug);
    const record = admitRaise(session, personKey(person), title, details, at);
    const input = { page: "Session", route: "", sessionId, includeChat: false };
    const projectRuntimeRoot = String(project?.projectRuntimeRoot || "");
    let answer;
    try {
      const { bundle, secrets, place } = await gather(input, person, { projectSlug, projectRuntimeRoot }, at);
      const note = `Raised by the session's AI in session ${sessionId} of project ${projectSlug} for ${person.username}.\n\n${details}`;
      answer = await deliver({
        bundle: withProblemReportNote(bundle, note, { secrets }),
        consents: {},
        person,
        raisedBy: "agent",
        title: maskProblemText(title, { secrets, max: TITLE_CHARACTERS }),
        place
      });
    } catch (error) {
      // A raise that didn't go still counts toward the limits, but the same problem may be raised again.
      record.problem = "";
      throw error;
    }
    record.reference = answer.reference;
    return { ok: true, sent: true, label: String(delivery.label || ""), ...answer };
  }

  return Object.freeze({
    collect,
    collectInProject,
    raise,
    send
  });
}

export {
  DRAFT_MS, NOWHERE, PROBLEM_DETAILS_CHARACTERS, RAISES_PER_PERSON, RAISES_PER_SESSION, RAISE_WINDOW_MS, TITLE_CHARACTERS,
  createProblemReportService
};
