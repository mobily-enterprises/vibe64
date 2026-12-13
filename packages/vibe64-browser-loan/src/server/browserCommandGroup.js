// `vibe64-helper browser`: the session's AI drives the browser a person lent to this session (browserLoan.js), through
// the relay to the Vibe64 extension (browserLoanRelay.js). It is one of vibe64-helper's own groups, which
// Vibe64BrowserLoanFeature.js registers with Terminals (registerBuiltInHelperCommandGroup), so the session is the one
// the session control admitted (helperCommandGroups.js), never one the caller names, and only a request the lender
// sent may use it.
//
// A helper group's request carries its words and folder, not its standard input, so the JavaScript of `eval` and the
// parameters of `cdp` come as a word or from a file in the session's own folders. A file's folder is checked before
// the file is opened, so nothing outside is ever opened, and the file again where it really is once it is open
// (/proc/self/fd), so no link or rename between a check and its use can point it elsewhere. A CDP method the
// extension refuses (its own rule, extension/protocol.js's cdpRefusal) is refused here, before it is sent.
import { constants } from "node:fs";
import { open, readlink, realpath } from "node:fs/promises";
import path from "node:path";

import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { pathInsideOrEqual } from "@local/vibe64-core/server/core";
import { sessionTempPath } from "@local/vibe64-core/server/sessionSourcePath";

import { cdpRefusal as extensionCdpRefusal } from "../../extension/protocol.js";

const TIMEOUT_DEFAULT_SECONDS = 30;
const TIMEOUT_MAX_SECONDS = 120;
const OUTPUT_MAX_BYTES = 256 * 1024;
const INPUT_MAX_BYTES = 64 * 1024;
const USAGE_EXIT = 2;
// A refusal: no loan for this session, its browser is not connected, another person's request, or the browser refused.
const REFUSED_EXIT = 77;
const TIMED_OUT_EXIT = 124;
const BROWSER_GROUP_HELP = `Usage: vibe64-helper browser [--timeout <seconds>] <command> [arguments...]

Drives the browser a person lent to this session (for the time they chose, or until they stop it, shown in the
session's banner; they can stop it at any time). You act only in the "Vibe64" tab group of their own browser, and
their browser asks them before you use each new site, unless they turned that off.

  status                               whether a browser is lent to this session, until when, and if it is connected
  tabs                                 the tabs of the Vibe64 group, with their ids
  open <url>                           opens an http or https address in a new tab of the group
  navigate <tabId> <url>               sends that tab to an http or https address
  close <tabId>                        closes that tab
  eval <tabId> <javascript>            runs JavaScript in the tab and prints its value as JSON
  eval <tabId> --file <path>           the same, the JavaScript read from a file
  screenshot <tabId> -                 writes the tab as a PNG to standard output
  screenshot <tabId> <file>            saves the tab as a PNG to a file in this session's source or TMPDIR
  cdp <tabId> <Domain.method> [json]   sends one Chrome DevTools Protocol command, its parameters a JSON object
  cdp <tabId> <Domain.method> --file <path>   the same, the parameters read from a file

--timeout  seconds to wait for the browser (default ${TIMEOUT_DEFAULT_SECONDS}, at most ${TIMEOUT_MAX_SECONDS}); the wait is longer
           while the browser asks the person who lent it. It goes before the command's arguments.
Files you name are read from or written to this session's source or its TMPDIR only; JavaScript and parameters are at
most ${INPUT_MAX_BYTES / 1024} KiB. Output is cut at ${OUTPUT_MAX_BYTES / 1024} KiB, with a note saying so.

Use the lent browser only for what the person asked of you. Never type a password and never pay for anything. Never
read or print private data the work doesn't need: the browser is signed in as the person who lent it.
When the browser says they declined something, that is their answer: don't retry it another way.

Exit status: ${REFUSED_EXIT} when no browser is lent to this session, it is not connected, this request was sent by someone other
than the person who lent it, or the browser refused (said plainly); ${TIMED_OUT_EXIT} when the browser did not answer in
time; ${USAGE_EXIT} for a command used wrongly; 1 when the browser's answer was not what the command expects.`;

function usage(stderr, message) {
  stderr(`${message}\n\n${BROWSER_GROUP_HELP}\n`);
  return { exit: USAGE_EXIT };
}

function refused(stderr, message) {
  stderr(`${message}\n`);
  return { exit: REFUSED_EXIT };
}

class UsageError extends Error {}

function timeoutOf(value) {
  const seconds = Number(value);
  if (value === undefined || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > TIMEOUT_MAX_SECONDS) {
    throw new UsageError(`--timeout takes 1 to ${TIMEOUT_MAX_SECONDS} seconds.`);
  }
  return seconds;
}

/** `--timeout` before the command and before its arguments; the command and its arguments. */
function parse(args) {
  let timeoutSeconds = TIMEOUT_DEFAULT_SECONDS;
  let command = "";
  const words = [];
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index];
    if (!words.length && (word === "--timeout" || word.startsWith("--timeout="))) {
      timeoutSeconds = timeoutOf(word === "--timeout" ? args[(index += 1)] : word.slice("--timeout=".length));
    } else if (!command) {
      if (word.startsWith("-")) throw new UsageError(`browser takes only --timeout before its command: ${JSON.stringify(word)} is not one.`);
      command = word;
    } else {
      words.push(word);
    }
  }
  if (!command) throw new UsageError("browser needs a command.");
  return { timeoutSeconds, command, words };
}

function tabIdOf(word) {
  const tabId = Number(word);
  if (!/^\d+$/u.test(String(word)) || !Number.isSafeInteger(tabId)) {
    throw new UsageError(`A tab id is a whole number from browser tabs: ${JSON.stringify(word ?? "")} is not one.`);
  }
  return tabId;
}

function webAddress(word) {
  let url;
  try {
    url = new URL(String(word ?? ""));
  } catch {
    throw new UsageError(`${JSON.stringify(word ?? "")} is not a web address.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UsageError(`The browser opens only http and https addresses: ${JSON.stringify(word)} is not one.`);
  }
  return url.href;
}

function exactly(words, count, shape) {
  if (words.length !== count) throw new UsageError(`Use it as: browser ${shape}`);
}

/**
 * @param {{ cwd: string, sourceRoot: string }} request
 * @param {(sourceRoot: string) => string} tempFolderOf
 */
async function sessionFolders(request, tempFolderOf) {
  const folders = [request.sourceRoot, tempFolderOf(request.sourceRoot)].filter(Boolean);
  return (await Promise.all(folders.map((folder) => realpath(folder).catch(() => "")))).filter(Boolean);
}

function outsideFolders(file) {
  return new UsageError(`${file} is not in this session's source or its TMPDIR: name a file there.`);
}

/** An open handle's real path, as the kernel has it: no link or rename since it was opened changes it. */
function openPath(handle) {
  return readlink(`/proc/self/fd/${handle.fd}`);
}

/** The handle, when what it opened is in the session's source or TMPDIR; it is closed, and refused, otherwise. */
async function insideSession(request, handle, file, tempFolderOf) {
  const [opened, roots] = await Promise.all([openPath(handle), sessionFolders(request, tempFolderOf)]);
  if (roots.some((root) => pathInsideOrEqual(root, opened))) return handle;
  await handle.close();
  throw outsideFolders(file);
}

/**
 * The folder of a file the session named to write, open, and checked to be its source or TMPDIR or inside one; the
 * folder itself may not be a link. Opened again when the file is written, so a folder swapped meanwhile is refused.
 */
async function openWritableFolder(request, file, tempFolderOf) {
  const target = path.resolve(request.cwd, file);
  const name = path.basename(target);
  if (!name || name === "." || name === "..") throw new UsageError(`${file} does not name a file.`);
  let handle;
  try {
    handle = await open(path.dirname(target), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch {
    throw new UsageError(`${path.dirname(target)} is not a folder in this session.`);
  }
  return { folder: await insideSession(request, handle, file, tempFolderOf), name };
}

// Why a screenshot could not be written, as the AI is told it; the open folder's /proc path is never said.
const WRITE_FAILURES = Object.freeze({
  EISDIR: "a folder has that name",
  ENAMETOOLONG: "its name is too long",
  EACCES: "the folder may not be written",
  EPERM: "the folder may not be written",
  EROFS: "the folder is read-only",
  ENOSPC: "the disk is full",
  EDQUOT: "the disk quota is full"
});

/**
 * Writes the PNG into the open, checked folder, named through its handle (/proc/self/fd), so a folder swapped since it
 * was checked is never written: the atomic writer's new file renamed into place, so a link at the name is replaced.
 */
async function writeScreenshot(request, file, png, tempFolderOf) {
  const { folder, name } = await openWritableFolder(request, file, tempFolderOf);
  try {
    await writeFileAtomic(`/proc/self/fd/${folder.fd}/${name}`, png, { createDirectory: false, createMode: 0o664, durable: false });
    return path.join(await openPath(folder), name);
  } catch (error) {
    const code = String(error?.code || "");
    throw new UsageError(`${file} could not be saved: ${WRITE_FAILURES[code] || `the write failed${code ? ` (${code})` : ""}`}.`);
  } finally {
    await folder.close();
  }
}

/** At most INPUT_MAX_BYTES of an open file: one byte more refuses it, even when it grew after it was checked. */
async function readBounded(handle, file) {
  const buffer = Buffer.alloc(INPUT_MAX_BYTES + 1);
  let size = 0;
  while (size < buffer.length) {
    const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
    if (!bytesRead) break;
    size += bytesRead;
  }
  if (size > INPUT_MAX_BYTES) throw new UsageError(`${file} is longer than ${INPUT_MAX_BYTES / 1024} KiB.`);
  return buffer.subarray(0, size).toString("utf8");
}

/**
 * A file the session named to read, at most INPUT_MAX_BYTES: its folder checked where it really is before it is
 * opened, then the open file checked again. A missing file and one outside get the same words, so neither tells what
 * exists outside the session.
 */
async function readSessionFile(request, file, tempFolderOf) {
  const target = path.resolve(request.cwd, file);
  const [folder, roots] = await Promise.all([realpath(path.dirname(target)).catch(() => ""), sessionFolders(request, tempFolderOf)]);
  if (!folder || !roots.some((root) => pathInsideOrEqual(root, folder))) throw outsideFolders(file);
  let handle;
  try {
    handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY);
  } catch (error) {
    throw error?.code === "ENOENT" ? outsideFolders(file) : new UsageError(`${file} could not be read: ${error.message}`);
  }
  await insideSession(request, handle, file, tempFolderOf);
  try {
    if (!(await handle.stat()).isFile()) throw new UsageError(`${file} is not a file.`);
    return await readBounded(handle, file);
  } catch (error) {
    throw new UsageError(error instanceof UsageError ? error.message : `${file} could not be read: ${error.message}`);
  } finally {
    await handle.close();
  }
}

/** A word, or `--file <path>` read only once the loan and its driver are checked (resolveInput). */
function inputOf(words, what) {
  if (words[0] === "--file") {
    if (words.length !== 2) throw new UsageError(`Give ${what} as one word, or --file and the file that holds it.`);
    return { what, file: words[1] };
  }
  if (words.length !== 1) throw new UsageError(`Give ${what} as one word, or --file and the file that holds it.`);
  return { what, text: words[0] };
}

/** The input's text, at most INPUT_MAX_BYTES. */
async function resolveInput(request, input, tempFolderOf) {
  const text = input.file === undefined ? input.text : await readSessionFile(request, input.file, tempFolderOf);
  if (Buffer.byteLength(text, "utf8") > INPUT_MAX_BYTES) throw new UsageError(`${input.what} is longer than ${INPUT_MAX_BYTES / 1024} KiB.`);
  return text;
}

function cdpParams(text) {
  let params;
  try {
    params = JSON.parse(text);
  } catch {
    throw new UsageError("The CDP parameters are not JSON.");
  }
  if (!params || typeof params !== "object" || Array.isArray(params)) throw new UsageError("The CDP parameters are one JSON object.");
  return params;
}

/** Why the extension refuses a CDP method, in its own words, or "" when a lent tab takes it. */
function cdpRefusal(method) {
  const refusal = extensionCdpRefusal(method);
  return refusal ? `The Vibe64 extension refuses that command: ${refusal}` : "";
}

function personName(actor) {
  return String(actor?.preferredName || actor?.username || "").trim() || "someone else";
}

/**
 * @param {object} dependencies
 * @param {{ current: () => object | null }} dependencies.browserLoan
 * @param {{ send: (command: { loanId: string, op: string, params: object, timeoutMs: number, signal?: AbortSignal }) => Promise<unknown> }} dependencies.relay
 * @param {(sourceRoot: string) => string} [dependencies.tempFolderOf] the session's TMPDIR from its source
 */
function createBrowserCommandGroup({ browserLoan, relay, tempFolderOf = sessionTempPath }) {
  /** The loan of this session and request, or the refusal to print. */
  function loanFor(request) {
    const loan = browserLoan.current();
    if (!loan || loan.sessionId !== request.sessionId || loan.projectSlug !== request.projectSlug) {
      return { refusal: "No browser is lent to this session: ask the person to lend theirs from the session's page if the work needs it." };
    }
    // Only the person who lent the browser drives it: a request another person sent in this session never reaches it.
    if (!request.actor?.username || request.actor.username !== loan.lentBy) {
      const refusal = `${loan.lentByName} lent the browser to this session, but this request was sent by ${personName(request.actor)}: ` +
        `the browser takes only ${loan.lentByName}'s own requests.`;
      return { loan, refusal };
    }
    return { loan };
  }

  /**
   * The command the words name, as the relay sends it, without touching a file: a screenshot with the file it goes to
   * (`-` for standard output), and the input `--file` names, read once the loan is checked.
   */
  function commandOf(command, words) {
    switch (command) {
      case "tabs":
        exactly(words, 0, "tabs");
        return { op: "tabs", params: {} };
      case "open":
        exactly(words, 1, "open <url>");
        return { op: "open", params: { url: webAddress(words[0]) } };
      case "navigate":
        exactly(words, 2, "navigate <tabId> <url>");
        return { op: "navigate", params: { tabId: tabIdOf(words[0]), url: webAddress(words[1]) } };
      case "close":
        exactly(words, 1, "close <tabId>");
        return { op: "close", params: { tabId: tabIdOf(words[0]) } };
      case "eval": {
        if (words.length < 2) throw new UsageError("Use it as: browser eval <tabId> <javascript>, or eval <tabId> --file <path>");
        const tabId = tabIdOf(words[0]);
        return { op: "eval", params: { tabId }, input: inputOf(words.slice(1), "The JavaScript"), inputParam: "expression" };
      }
      case "screenshot": {
        exactly(words, 2, "screenshot <tabId> <file | ->");
        return { op: "screenshot", params: { tabId: tabIdOf(words[0]) }, file: words[1] };
      }
      case "cdp": {
        if (words.length < 2) throw new UsageError("Use it as: browser cdp <tabId> <Domain.method> [<params JSON> | --file <path>]");
        const tabId = tabIdOf(words[0]);
        const method = words[1];
        if (!/^[A-Za-z]+\.[A-Za-z]+$/u.test(method)) throw new UsageError(`A CDP method is named Domain.method: ${JSON.stringify(method)} is not one.`);
        const rest = words.slice(2);
        // Parameters given as a word are checked now, a file's once it is read.
        const input = rest.length ? inputOf(rest, "The CDP parameters") : null;
        if (input?.text !== undefined) cdpParams(input.text);
        return { op: "cdp", params: { tabId, method, params: {} }, ...(input ? { input, inputParam: "params" } : {}) };
      }
      default:
        throw new UsageError(`browser has no ${JSON.stringify(command)} command.`);
    }
  }

  function status(request, { stdout, stderr }) {
    const { loan, refusal } = loanFor(request);
    if (!loan) return refused(stderr, refusal);
    const connected = loan.connected ? "it is connected" : "it is not connected yet: the lender's browser pairs with the loan";
    // A loan without an end time lasts until its lender stops it.
    const until = loan.endsAt ? `until ${loan.endsAt}` : "until they stop it";
    stdout(`${loan.lentByName} lent their browser to this session ${until}; ${connected}.\n`);
    if (refusal) stdout(`${refusal}\n`);
    return { exit: 0 };
  }

  function failure(error, loan, stderr) {
    const code = String(error?.code || "");
    if (code === "vibe64_browser_timed_out") {
      stderr(`${error.message} Raise --timeout (at most ${TIMEOUT_MAX_SECONDS} seconds) if the page needs longer.\n`);
      return { exit: TIMED_OUT_EXIT };
    }
    if (code === "vibe64_browser_declined") {
      const said = error.details?.message ? ` (${error.details.message})` : "";
      return refused(stderr, `${loan.lentByName} declined this in the browser${said}: that is their answer; don't retry it another way.`);
    }
    if (code.startsWith("vibe64_browser_")) return refused(stderr, error.message);
    stderr(`${error?.message || "The browser command failed."}\n`);
    return { exit: 1 };
  }

  function print(stdout, stderr, value) {
    const text = Buffer.from(`${JSON.stringify(value ?? null, null, 2)}\n`, "utf8");
    stdout(text.subarray(0, OUTPUT_MAX_BYTES));
    if (text.length > OUTPUT_MAX_BYTES) stderr(`\n… output cut at ${OUTPUT_MAX_BYTES / 1024} KiB (${text.length} bytes in all)\n`);
  }

  /** The command's input read and put in its parameters, and a screenshot's folder checked, before the browser is asked. */
  async function prepare(request, command) {
    if (command.input) {
      const text = await resolveInput(request, command.input, tempFolderOf);
      command.params = { ...command.params, [command.inputParam]: command.op === "cdp" ? cdpParams(text) : text };
    }
    if (command.op === "screenshot" && command.file !== "-") {
      const { folder } = await openWritableFolder(request, command.file, tempFolderOf);
      await folder.close();
    }
  }

  async function screenshot(request, command, value, { stdout, stderr }) {
    // The extension answers a screenshot as { format: "png", data } (background.js), data the PNG in base64.
    const data = value?.format === "png" ? value.data : null;
    if (typeof data !== "string" || !data) {
      stderr("The browser answered no image.\n");
      return { exit: 1 };
    }
    const png = Buffer.from(data, "base64");
    if (command.file === "-") {
      stdout(png);
      return { exit: 0 };
    }
    try {
      const written = await writeScreenshot(request, command.file, png, tempFolderOf);
      stdout(`${written} (${png.length} bytes)\n`);
      return { exit: 0 };
    } catch (error) {
      if (error instanceof UsageError) return usage(stderr, error.message);
      throw error;
    }
  }

  async function run(request, { stdout, stderr }) {
    let parsed;
    let command;
    try {
      parsed = parse(request.args);
      if (parsed.command === "status") {
        exactly(parsed.words, 0, "status");
        return status(request, { stdout, stderr });
      }
      command = commandOf(parsed.command, parsed.words);
    } catch (error) {
      if (error instanceof UsageError) return usage(stderr, error.message);
      throw error;
    }
    // The loan and who drives it come before any file the words name is read or checked.
    const { loan, refusal } = loanFor(request);
    if (refusal) return refused(stderr, refusal);
    const methodRefusal = command.op === "cdp" ? cdpRefusal(command.params.method) : "";
    if (methodRefusal) return refused(stderr, methodRefusal);
    try {
      await prepare(request, command);
    } catch (error) {
      if (error instanceof UsageError) return usage(stderr, error.message);
      throw error;
    }
    let value;
    try {
      value = await relay.send({
        loanId: loan.id,
        op: command.op,
        params: command.params,
        timeoutMs: parsed.timeoutSeconds * 1000,
        signal: request.signal
      });
    } catch (error) {
      return failure(error, loan, stderr);
    }
    if (command.op === "screenshot") return screenshot(request, command, value, { stdout, stderr });
    print(stdout, stderr, value);
    return { exit: 0 };
  }

  return Object.freeze({
    name: "browser",
    // vibe64-helper --help lists its own groups with their lines in agentHelperCommand.js: this is browser's line there.
    summary: "Use the browser the person lent to this session (only while it is lent)",
    help: BROWSER_GROUP_HELP,
    run
  });
}

export { REFUSED_EXIT, TIMED_OUT_EXIT, USAGE_EXIT, createBrowserCommandGroup };
