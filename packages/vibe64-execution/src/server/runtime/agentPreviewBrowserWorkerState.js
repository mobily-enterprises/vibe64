// The browser worker program's state: its browser, the process groups it
// started and tracks, its metadata file, the sign-in it keeps and the
// browser's lifecycle. Text of the program agentPreviewBrowserWorkerSource
// writes, not code run here.
import { writeFileAtomic } from "@local/vibe64-atomic-file";
import { embeddedFunctions } from "../../shared/embeddedFunctions.js";
import { linuxProcessStat, processEnded } from "./processEnded.js";

/**
 * The preview browser's launch options. Playwright starts Chromium with --disable-dev-shm-usage, which puts Chrome's
 * shared memory in TMPDIR, on the disk: gigabytes written an hour while a page is open. Where /dev/shm has room,
 * the browser keeps it there, in memory. The worker program embeds this function's text, so it uses only its
 * argument.
 * @param {(path: string) => { bavail: number, bsize: number }} statfs fs.statfsSync, or a stand-in
 * @returns {{ headless: true, ignoreDefaultArgs?: string[] }}
 */
function previewBrowserLaunchOptions(statfs) {
  // A headless page's shared memory stays far below 512 MiB; a smaller /dev/shm (Docker gives 64 MB) can make
  // Chrome crash when it runs out, which is why Playwright moves it to disk by default.
  const SHARED_MEMORY_MINIMUM_BYTES = 512 * 1024 * 1024;
  try {
    const { bavail, bsize } = statfs("/dev/shm");
    if (Number(bavail) * Number(bsize) >= SHARED_MEMORY_MINIMUM_BYTES) {
      return { headless: true, ignoreDefaultArgs: ["--disable-dev-shm-usage"] };
    }
  } catch {
    // No /dev/shm (macOS) or no way to read it: Playwright's default.
  }
  return { headless: true };
}

const WORKER_STATE_SOURCE = `const state = Object.create(null);
let browser = null;
let context = null;
let page = null;
let previewUrl = "";
let previewInstance = "";
let applicationIdentity = null;
let commandQueue = Promise.resolve();
let closing = false;
let idleTimer = null;
let suspendTimer = null;
let controlHealthFailures = 0;
let shutdownPromise = null;
let browserProcessGroups = [];
// The browser's sign-in: its cookies and storage, and the application identity selected in it. A closing browser
// keeps it beside the worker's metadata and the next browser starts with it, so a new Preview instance (each Preview
// restart is one), close and the worker's exit leave the agent signed in. Only reset forgets it.
const signInPath = metadataPath + ".sign-in.json";

function safeUrl(value = "") {
  try {
    const url = new URL(String(value || ""));
    if (url.searchParams.has("vibe64_preview_token")) {
      url.searchParams.set("vibe64_preview_token", "[redacted]");
    }
    return url.toString();
  } catch {
    return "";
  }
}

function redact(text = "") {
  return String(text || "")
    .replace(/(vibe64_preview_token=)[^&\\s]+/gu, "$1[redacted]")
    .split(previewUrl).join(previewUrl ? "[managed preview URL redacted]" : "");
}

function jsonValue(value) {
  if (value === undefined) {
    return null;
  }
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

// Linux reads /proc. Elsewhere ps reports the same fields; lstart becomes
// whole seconds since the epoch, as in runtime/processStart.js.
function psLines(args) {
  try {
    return execFileSync("ps", args, {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"]
    }).split(/\\r?\\n/u);
  } catch (error) {
    return String(error?.stdout || "").split(/\\r?\\n/u);
  }
}

function psIdentity(line) {
  const match = /^\\s*(\\d+)\\s+(\\d+)\\s+(\\S+)\\s+(\\S.*\\S)\\s*$/u.exec(String(line || ""));
  const startedAt = match ? Date.parse(match[4]) : Number.NaN;
  return Number.isFinite(startedAt)
    ? {
        groupId: Number(match[2]),
        parentId: Number(match[1]),
        startTimeTicks: String(Math.floor(startedAt / 1000)),
        state: match[3].slice(0, 1)
      }
    : null;
}

// A process's start identity, read as runtime/processStart.js reads it:
// { status: "exact" | "absent" | "ambiguous", ... }. Only a process that is
// not there is absent; a read or a ps that failed is ambiguous.
function leaderIdentity(pid) {
  if (process.platform !== "linux") {
    let output = "";
    try {
      output = execFileSync("ps", ["-o", "ppid=,pgid=,stat=,lstart=", "-p", String(pid)], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
        stdio: ["ignore", "pipe", "ignore"]
      });
    } catch (error) {
      // ps exits 1 with no output when the process does not exist.
      return error?.status === 1 && !String(error?.stdout || "").trim() ? { status: "absent" } : { status: "ambiguous" };
    }
    const identity = psIdentity(output.split(/\\r?\\n/u)[0]);
    return identity ? { status: "exact", ...identity } : { status: "ambiguous" };
  }
  let stat = "";
  try {
    stat = readFileSync("/proc/" + pid + "/stat", "utf8");
  } catch (error) {
    return ["ENOENT", "ENOTDIR"].includes(error?.code) ? { status: "absent" } : { status: "ambiguous" };
  }
  const parsed = linuxProcessStat(stat);
  return parsed
    ? {
        status: "exact",
        groupId: parsed.groupId,
        parentId: parsed.parentId,
        startTimeTicks: parsed.startTimeTicks,
        state: parsed.state,
        threads: parsed.threads
      }
    : { status: "ambiguous" };
}

function processIdentity(pid) {
  const { status, ...identity } = leaderIdentity(pid);
  return status === "exact" ? identity : null;
}

// Every visible process with its identity, or null when the table is unreadable.
function processTable() {
  if (process.platform !== "linux") {
    const lines = psLines(["-ax", "-o", "pid=,ppid=,pgid=,stat=,lstart="]);
    const processes = [];
    for (const line of lines) {
      const match = /^\\s*(\\d+)\\s+(.*)$/u.exec(line);
      const identity = match && psIdentity(match[2]);
      if (identity) processes.push({ pid: Number(match[1]), ...identity });
    }
    return processes.length ? processes : null;
  }
  try {
    const processes = [];
    for (const entry of readdirSync("/proc", { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\\d+$/u.test(entry.name)) continue;
      const pid = Number(entry.name);
      const identity = processIdentity(pid);
      if (identity) processes.push({ pid, ...identity });
    }
    return processes;
  } catch {
    return null;
  }
}

function processGroupAlive(groupId) {
  if (!Number.isSafeInteger(groupId) || groupId <= 1) {
    return false;
  }
  const processes = processTable();
  if (processes) {
    return processes.some((entry) => entry.groupId === groupId && !processEnded(entry));
  }
  try {
    process.kill(-groupId, 0);
    return true;
  } catch (error) {
    // EPERM: the group is there, under another user.
    return error?.code === "EPERM";
  }
}

// Whether a process has ended, and the /proc stat reading it takes: the one
// rule every check of a process uses (processEnded.js beside it), and Vibe64's
// one atomic file writer, which writes the metadata file, as their text, bound
// by name since a minified release renames the functions themselves. Then the
// browser's launch options.
${embeddedFunctions({ linuxProcessStat, processEnded, writeFileAtomic, previewBrowserLaunchOptions })}
function normalizedBrowserProcessGroups(value = []) {
  const groups = new Map();
  for (const entry of Array.isArray(value) ? value : []) {
    const groupId = Number(entry?.groupId);
    const startTimeTicks = String(entry?.startTimeTicks || "");
    if (Number.isSafeInteger(groupId) && groupId > 1 && startTimeTicks) {
      groups.set(groupId, { groupId, startTimeTicks });
    }
  }
  return [...groups.values()].sort((left, right) => left.groupId - right.groupId);
}

function metadataSignature(metadata = {}) {
  return crypto.createHash("sha256")
    .update([
      workerToken,
      String(metadata.contractVersion || ""),
      String(metadata.executionId || ""),
      String(metadata.pid || ""),
      String(metadata.socketPath || ""),
      String(metadata.startTimeTicks || ""),
      String(metadata.startedAt || ""),
      String(metadata.workerScriptPath || ""),
      JSON.stringify(normalizedBrowserProcessGroups(metadata.browserProcessGroups))
    ].join("\\n"))
    .digest("hex");
}

async function createWorkerMetadata() {
  const identity = processIdentity(process.pid);
  const metadata = {
    browserProcessGroups: [],
    contractVersion,
    executionId,
    pid: process.pid,
    socketPath,
    startTimeTicks: String(identity?.startTimeTicks || ""),
    startedAt: new Date().toISOString(),
    workerScriptPath: path.resolve(process.argv[1] || "")
  };
  metadata.signature = metadataSignature(metadata);
  await writeFileAtomic(metadataPath, JSON.stringify(metadata) + "\\n", { createDirectory: false, durable: false, createMode: 0o600 });
}

async function writeWorkerMetadata() {
  let metadata;
  try {
    metadata = JSON.parse(await readFile(metadataPath, "utf8"));
  } catch {
    return false;
  }
  if (
    Number(metadata?.pid) !== process.pid ||
    metadata?.socketPath !== socketPath ||
    metadata?.contractVersion !== contractVersion ||
    metadata?.signature !== metadataSignature(metadata)
  ) {
    return false;
  }
  const nextMetadata = {
    ...metadata,
    browserProcessGroups: normalizedBrowserProcessGroups(browserProcessGroups)
  };
  nextMetadata.signature = metadataSignature(nextMetadata);
  await writeFileAtomic(metadataPath, JSON.stringify(nextMetadata) + "\\n", { createDirectory: false, durable: false, createMode: 0o600 });
  return true;
}

function descendantBrowserProcessGroups() {
  const processes = processTable();
  if (!processes) {
    return [];
  }
  const descendantIds = new Set([process.pid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of processes) {
      if (!descendantIds.has(entry.pid) && descendantIds.has(entry.parentId)) {
        descendantIds.add(entry.pid);
        changed = true;
      }
    }
  }
  // Group leaders come from the table already read, once per group.
  const processesById = new Map(processes.map((entry) => [entry.pid, entry]));
  const groups = new Map();
  for (const entry of processes) {
    if (!descendantIds.has(entry.pid) || entry.groupId === process.pid || groups.has(entry.groupId)) continue;
    const leader = processesById.get(entry.groupId);
    if (leader?.groupId === entry.groupId && leader.startTimeTicks) {
      groups.set(entry.groupId, {
        groupId: entry.groupId,
        startTimeTicks: leader.startTimeTicks
      });
    }
  }
  return normalizedBrowserProcessGroups([...groups.values()]);
}

// "alive", "gone" or "unknown". A leader that has exited, or whose id another
// process now holds, ends the group the worker tracked; a leader or process
// table that could not be read proves nothing.
function trackedProcessGroupState(entry = {}) {
  const groupId = Number(entry?.groupId);
  const leader = leaderIdentity(groupId);
  if (leader.status === "ambiguous") {
    return "unknown";
  }
  if (
    leader.status !== "exact" ||
    leader.groupId !== groupId ||
    leader.startTimeTicks !== String(entry?.startTimeTicks || "")
  ) {
    return "gone";
  }
  return processGroupAlive(groupId) ? "alive" : "gone";
}

// The tracked groups in the states wanted. Where ps supplies the table, one
// read answers for every group.
function trackedProcessGroupsIn(groups = [], wanted = () => false) {
  if (process.platform === "linux") {
    return groups.filter((entry) => wanted(trackedProcessGroupState(entry)));
  }
  const processes = processTable();
  const processesById = new Map((processes || []).map((entry) => [entry.pid, entry]));
  return groups.filter((entry) => {
    const groupId = Number(entry?.groupId);
    const leader = processesById.get(groupId);
    return wanted(!processes
      ? "unknown"
      : leader &&
        leader.groupId === groupId &&
        leader.startTimeTicks === String(entry?.startTimeTicks || "") &&
        processes.some((candidate) => candidate.groupId === groupId && !processEnded(candidate))
        ? "alive"
        : "gone");
  });
}

async function terminateBrowserProcessGroups() {
  const groups = normalizedBrowserProcessGroups(browserProcessGroups);
  const alive = (state) => state === "alive";
  const notGone = (state) => state !== "gone";
  for (const entry of trackedProcessGroupsIn(groups, alive)) {
    try {
      process.kill(-entry.groupId, "SIGTERM");
    } catch {
      // The browser process group already exited.
    }
  }
  for (let attempt = 0; attempt < 20 && trackedProcessGroupsIn(groups, notGone).length; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  for (const entry of trackedProcessGroupsIn(groups, alive)) {
    try {
      process.kill(-entry.groupId, "SIGKILL");
    } catch {
      // The browser process group exited before the fallback signal.
    }
  }
  // A group not proven gone stays recorded, so the server's Stop drains it
  // or reports it; it is never dropped unkilled.
  browserProcessGroups = trackedProcessGroupsIn(groups, notGone);
  await writeWorkerMetadata().catch(() => false);
}

function statusPayload() {
  return {
    browserProcessGroupCount: browserProcessGroups.length,
    contractVersion,
    connected: Boolean(browser?.isConnected?.()),
    contextReady: Boolean(context),
    executionId,
    applicationIdentity,
    pageReady: Boolean(page && !page.isClosed()),
    pid: process.pid,
    previewInstance,
    started: Boolean(browser),
    url: safeUrl(page && !page.isClosed() ? page.url() : previewUrl)
  };
}

// Once no command has run for suspendAfterMs, the browser's process groups are
// stopped, so a page that animates or renders WebGL uses no CPU until the next
// command. Chromium's page freezing cannot do this here: Playwright keeps each
// page focused, which keeps it visible, and Chromium does not freeze a visible
// page.
function signalBrowserProcessGroups(signal) {
  for (const entry of normalizedBrowserProcessGroups(browserProcessGroups)) {
    const leader = processIdentity(entry.groupId);
    if (leader?.groupId !== entry.groupId || leader.startTimeTicks !== entry.startTimeTicks) {
      continue;
    }
    try {
      process.kill(-entry.groupId, signal);
    } catch {
      // The browser process group already exited.
    }
  }
}

// A browser that can no longer answer leaves the sign-in kept last.
async function keepSignIn() {
  const storageState = context ? await context.storageState().catch(() => null) : null;
  if (!storageState) return;
  await writeFileAtomic(signInPath, JSON.stringify({ applicationIdentity, storageState }) + "\\n",
    { createDirectory: false, durable: false, createMode: 0o600 }).catch(() => null);
}

async function keptSignIn() {
  const kept = await readFile(signInPath, "utf8").then(JSON.parse).catch(() => null);
  return kept?.storageState && typeof kept.storageState === "object" ? kept : null;
}

async function closeBrowser({ forgetSignIn = false } = {}) {
  // A stopped browser cannot answer Playwright's close request.
  signalBrowserProcessGroups("SIGCONT");
  if (forgetSignIn) await rm(signInPath, { force: true }).catch(() => null);
  else await keepSignIn();
  const currentBrowser = browser;
  page = null;
  context = null;
  browser = null;
  applicationIdentity = null;
  previewInstance = "";
  previewUrl = "";
  if (currentBrowser) {
    await currentBrowser.close().catch(() => null);
  }
  await terminateBrowserProcessGroups();
}

async function ensureBrowser(url = "", {
  forgetSignIn = false,
  instance = "",
  reset = false
} = {}) {
  const requestedUrl = String(url || "").trim();
  const requestedInstance = String(instance || "").trim();
  if (!requestedUrl) {
    throw new Error("The managed preview URL is unavailable.");
  }
  if (
    reset ||
    !browser?.isConnected?.() ||
    !context ||
    !page ||
    page.isClosed() ||
    (requestedInstance && previewInstance && requestedInstance !== previewInstance)
  ) {
    await closeBrowser({ forgetSignIn });
    try {
      const kept = await keptSignIn();
      browser = await chromium.launch(previewBrowserLaunchOptions(statfsSync));
      browserProcessGroups = normalizedBrowserProcessGroups([...browserProcessGroups, ...descendantBrowserProcessGroups()]);
      await writeWorkerMetadata();
      context = await browser.newContext(kept ? { storageState: kept.storageState } : {});
      applicationIdentity = kept?.applicationIdentity || null;
      page = await context.newPage();
      previewUrl = requestedUrl;
      previewInstance = requestedInstance;
      await page.goto(requestedUrl, {
        waitUntil: "load"
      });
    } catch (error) {
      await closeBrowser();
      error.code = error.code || "vibe64_managed_browser_navigation_failed";
      throw error;
    }
  }
  return statusPayload();
}

`;

export { WORKER_STATE_SOURCE, previewBrowserLaunchOptions };
