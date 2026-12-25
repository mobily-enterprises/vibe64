import { constants } from "node:fs";
import { access, mkdir, mkdtemp, open, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import {
  checkLocalTools,
  GIT_IDENTITY_COMMANDS,
  isFallbackGitIdentityEmail,
  isValidPlaywrightBrowserLaunchOutput,
  isValidPlaywrightRuntimeOutput,
  playwrightBrowserLaunchCommandArgs,
  playwrightRuntimeVersionCommandArgs,
  localToolInstall,
  runtimePackRoot,
  runVibe64Command,
  summarizePlaywrightBrowserLaunchOutput,
  summarizePlaywrightRuntimeOutput
} from "@local/vibe64-execution/server";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import {
  genesisPackageBinDirectory
} from "@local/vibe64-genesis/server";
import { codexAttachmentHostRoot } from "@local/vibe64-runtime/server/codexAttachmentPaths";

/** @typedef {import("@local/vibe64-accounts/server/types").ConnectionsService} ConnectionsService */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

const COMMAND_TIMEOUT_MS = 20_000;

function passedCheck({ id, label, group, expected, observed, explanation }) {
  return {
    id,
    label,
    group,
    expected,
    observed: compactOutput(observed),
    explanation,
    status: "pass"
  };
}

function failedCheck({ id, label, group, expected, observed, explanation }) {
  return {
    id,
    label,
    group,
    expected,
    observed: compactOutput(observed) || "Unavailable.",
    explanation,
    status: "fail"
  };
}

function compactOutput(value = "") {
  return String(value || "")
    .trim()
    .split(/\r?\n/u)
    .filter(Boolean)
    .slice(0, 4)
    .join("\n");
}

async function commandCheck({
  args = [],
  command,
  expected,
  explanation,
  group = "Runtime",
  id,
  isValid = (output) => Boolean(compactOutput(output)),
  label,
  plainExit = false,
  runCommand,
  runtimes = [],
  summarize = compactOutput,
  studioRoot
}) {
  const result = await runCommand({
    actor: "app",
    args,
    command,
    cwd: studioRoot,
    mode: "capture",
    purpose: "health",
    runtimes,
    timeout: COMMAND_TIMEOUT_MS
  });
  // For the person's own tools, a plain non-zero exit shows the tool's own words,
  // not the command line that produced them.
  const plainFailure = plainExit && result?.output && /^Command failed with exit code \d+:/u.test(String(result?.error || ""));
  const observed = result?.ok
    ? result.output || ""
    : plainFailure ? result.output : [result?.error, result?.output].filter(Boolean).join("\n");
  const check = {
    id,
    label,
    group,
    expected,
    observed,
    explanation
  };
  return result?.ok && isValid(observed)
    ? passedCheck({ ...check, observed: summarize(observed) })
    : failedCheck(check);
}

/**
 * The Genesis row. A Genesis that Vibe64 cannot locate fails this row, never the whole screen.
 * @param {(definition: object) => Promise<object>} check
 * @param {() => string} genesisBinDirectory
 * @param {object} definition the row's command check, without its command
 */
function genesisCommandCheck(check, genesisBinDirectory, definition) {
  let bin;
  try {
    bin = genesisBinDirectory();
  } catch (error) {
    return failedCheck({ ...definition, observed: error.message });
  }
  return check({ ...definition, command: path.join(bin, "genesis") });
}

/**
 * The Node.js major version Vibe64 declares in its package.json engines field.
 */
async function requiredNodeMajor(studioRoot) {
  try {
    const { engines } = JSON.parse(await readFile(path.join(studioRoot, "package.json"), "utf8"));
    return /^\D*(\d+)/u.exec(String(engines?.node || ""))?.[1] || "";
  } catch {
    return "";
  }
}

const AI_TOOLS = ["claude", "codex", "opencode"];
// The session helpers' folder (VIBE64_CODEX_ATTACHMENTS_ROOT): every command an AI session runs, Claude Code's and
// Codex's, starts through a helper Vibe64 writes there for the session (its PreToolUse hook makes each command
// "$VIBE64_WRAPPER" and the command). Where programs may not start, as on a noexec mount, the kernel refuses each one
// (exit 126, "Permission denied") before it runs. The row writes one such helper beside the sessions' own and starts
// it as a session's shell starts its helper, through the same command path as Health's other commands. Sessions may
// write there, so the helper never goes to a fixed name: each check makes a fresh folder of its own (mkdtemp, 0700),
// creates the helper in it exclusively and never through a link, sets its mode on the open file, and removes the folder
// after. A file or link a session left at a name of its choosing is never written, changed or started.
const AI_COMMAND_FOLDER = "codex-git-command";
const AI_COMMAND_CHECK_PREFIX = "health-check-";
const AI_COMMAND_HELPER = "vibe64-command-check";
const AI_COMMAND_ANSWER = "AI commands start here.";

/** Linux's mount table for this process; elsewhere reading it fails. */
function readMountTable() {
  return readFile("/proc/self/mountinfo", "utf8");
}

/**
 * The mount point holding `folder`, when that mount refuses to start programs (noexec), else "": also where there is
 * no mount table to read.
 * @param {string} folder
 * @param {() => Promise<string>} mountTable
 */
async function noexecMount(folder, mountTable) {
  let real;
  let table;
  try {
    real = await realpath(folder);
    table = await mountTable();
  } catch {
    return "";
  }
  let holder = null;
  for (const line of table.split("\n")) {
    const fields = line.split(" ");
    if (fields.length < 6) continue;
    const point = fields[4].replace(/\\([0-7]{3})/gu, (_, octal) => String.fromCharCode(Number.parseInt(octal, 8)));
    if (real !== point && !real.startsWith(point === "/" ? "/" : `${point}/`)) continue;
    // A later mount at the same point is the one on top.
    if (!holder || point.length >= holder.point.length) holder = { point, options: fields[5].split(",") };
  }
  return holder?.options.includes("noexec") ? holder.point : "";
}

/**
 * Whether a command an AI session runs can start here: a helper written in the session helpers' folder, started as
 * the session's shell starts its own. A failure shows the exit, the shell's own words, and the mount that refuses
 * programs, when one does.
 */
async function aiCommandCheck(dependencies) {
  return { ...await aiCommandRow(dependencies), need: "needed" };
}

/**
 * Writes the check's helper in a folder made for this check alone below the session helpers' folder: created
 * exclusively (never through a link, never over a file already there), its mode set on the open file.
 * @param {string} root the session helpers' folder
 * @returns {Promise<{ folder: string, helper: string }>}
 */
async function writeCommandCheckHelper(root) {
  const parent = path.join(root, AI_COMMAND_FOLDER);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const folder = await mkdtemp(path.join(parent, AI_COMMAND_CHECK_PREFIX));
  const helper = path.join(folder, AI_COMMAND_HELPER);
  try {
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
    const handle = await open(helper, flags, 0o700);
    try {
      await handle.writeFile(`#!/bin/sh\necho "${AI_COMMAND_ANSWER}"\n`);
      await handle.chmod(0o755);
    } finally {
      await handle.close();
    }
  } catch (error) {
    await removeTree(folder);
    throw error;
  }
  return { folder, helper };
}

async function aiCommandRow({ env, mountTable, runCommand, studioRoot }) {
  const root = codexAttachmentHostRoot({ env });
  const check = {
    id: "ai-commands",
    label: "AI commands",
    group: "AI tools",
    expected: "A command an AI session runs starts here.",
    explanation: `Every command your AI runs starts through a small Vibe64 helper in ${root}.`
  };
  let written;
  try {
    written = await writeCommandCheckHelper(root);
  } catch (error) {
    return failedCheck({ ...check, observed: `Vibe64 cannot write its helper in ${root}: ${error.message}` });
  }
  let result;
  try {
    result = await runCommand({
      actor: "app",
      args: ["-c", '"$0"', written.helper],
      command: "sh",
      cwd: studioRoot,
      mode: "capture",
      purpose: "health",
      runtimes: [],
      timeout: COMMAND_TIMEOUT_MS
    });
  } finally {
    await removeTree(written.folder);
  }
  const output = compactOutput(result?.output);
  if (result?.ok && output === AI_COMMAND_ANSWER) {
    return passedCheck({ ...check, observed: `A command started from ${root}.` });
  }
  const mount = await noexecMount(root, mountTable);
  const said = output.split("\n").at(-1) || result?.error || "It did not start.";
  return failedCheck({
    ...check,
    observed: [`exit ${result?.exitCode ?? "unknown"} … ${said}`,
      mount ? `${root} is on a noexec mount (${mount}): no program starts there.` : ""].filter(Boolean).join("\n"),
    explanation: mount
      ? `Every command your AI runs starts through a Vibe64 helper in ${root}, so none can run. That folder (VIBE64_CODEX_ATTACHMENTS_ROOT) must be on a mount where programs may start.`
      : check.explanation
  });
}

// Without packs these help but are never required; signing in to GitHub too.
const OPTIONAL_CHECKS = new Set(["git-identity", "github-auth", "playwright", "playwright-browser"]);
const LOCAL_TOOL_CHECKS = Object.freeze({
  node: { need: "needed", explanation: "Vibe64 and your projects run on it." },
  git: { need: "needed", explanation: "Vibe64 keeps every change in Git." },
  gh: { id: "github-cli", need: "optional", explanation: "Only needed for projects on GitHub." },
  ripgrep: { need: "optional", explanation: "Makes searching your code faster." }
});

function playwrightTool() {
  return {
    name: "Playwright browser",
    status: "missing",
    guideUrl: "https://playwright.dev/docs/browsers",
    install: localToolInstall("playwright", { family: process.platform === "darwin" ? "brew" : "apt" })
  };
}

function notInstalledVerb(name = "") {
  return /s$/u.test(name) ? "aren't" : "isn't";
}

/**
 * A tool from the shared check, as a Health row: what was found, or one
 * sentence and the command that installs it.
 */
function localToolRow(tool, { group, id = tool.id, need, explanation }) {
  const found = [tool.version && `${tool.name} ${tool.version}`, tool.path].filter(Boolean).join(" · ");
  const observed = {
    ready: found,
    broken: `${tool.name} is at ${tool.path} but didn't start.`,
    missing: `${tool.name} ${notInstalledVerb(tool.name)} installed on this computer.`
  }[tool.status];
  return {
    id,
    label: tool.name,
    group,
    need,
    explanation,
    expected: `${tool.name} runs on this computer.`,
    observed,
    status: tool.status === "ready" ? "pass" : need === "needed" ? "fail" : "warn",
    tool
  };
}

/**
 * Without packs: Node, Git and one AI tool are needed; everything else is optional.
 */
async function inspectLocalTools({ env, nodeMajor, runCommand, studioRoot }) {
  const { tools } = await checkLocalTools(["node", "git", ...AI_TOOLS, "gh", "ripgrep"], { cwd: studioRoot, env, runCommand });
  const byId = Object.fromEntries(tools.map((tool) => [tool.id, tool]));
  const rows = Object.entries(LOCAL_TOOL_CHECKS).map(([id, options]) => localToolRow(byId[id], { group: "Tools", ...options }));
  const node = rows[0];
  if (node.status === "pass" && nodeMajor && !String(byId.node.version).startsWith(`${nodeMajor}.`)) {
    Object.assign(node, {
      status: "fail",
      observed: `Node.js ${byId.node.version} is installed; Vibe64 needs Node.js ${nodeMajor}.`,
      tool: { ...byId.node, status: "broken", install: localToolInstall("node", { family: "", mise: false }) }
    });
  }
  const ai = AI_TOOLS.map((id) => byId[id]);
  const ready = ai.filter((tool) => tool.status === "ready");
  const aiRow = {
    id: "ai-tool",
    label: "An AI tool",
    group: "AI tools",
    need: "needed",
    expected: "At least one of Claude Code, Codex or opencode runs on this computer.",
    explanation: "One is enough. Choose and connect it in AI setup.",
    observed: ready.length ? ready.map((tool) => `${tool.name} ${tool.version}`.trim()).join(", ")
      : "No AI tool is installed on this computer yet.",
    status: ready.length ? "pass" : "fail"
  };
  const aiRows = ai.map((tool) => localToolRow(tool, {
    group: "AI tools",
    need: "optional",
    explanation: `Another AI tool Vibe64 can use.`
  }));
  return [...rows.slice(0, 2), aiRow, ...rows.slice(2), ...aiRows];
}

/**
 * The name and email commits actually get here: git reports the identity the
 * command env resolved. Nothing is blocked on a stand-in; the person is told how
 * to set their own. A missing Git is already the Git row's failure.
 */
async function gitIdentityCheck({ runCommand, studioRoot }) {
  const result = await runCommand({
    actor: "app",
    args: ["var", "GIT_AUTHOR_IDENT"],
    command: "git",
    cwd: studioRoot,
    mode: "capture",
    purpose: "health",
    runtimes: ["git"],
    timeout: COMMAND_TIMEOUT_MS
  });
  const match = /^(.*?) <([^>]*)>/u.exec(String(result?.stdout || result?.output || "").trim());
  if (result?.ok !== true || !match) return null;
  const [, name, email] = match;
  const check = { id: "git-identity", label: "Your name in Git", group: "Tools" };
  if (!isFallbackGitIdentityEmail(email)) {
    return passedCheck({
      ...check,
      expected: "Commits carry your name and email.",
      observed: `${name} <${email}>`,
      explanation: "Taken from your Git settings."
    });
  }
  return {
    ...check,
    command: GIT_IDENTITY_COMMANDS,
    expected: "Commits carry your name and email.",
    observed: `Git doesn't know your name and email yet, so commits are saved as “${name}”.`,
    explanation: "Run this once in a terminal to use your own:",
    status: "warn"
  };
}

async function inspectWorkspace({ packs, project, studioRoot }) {
  try {
    await access(path.join(studioRoot, "package.json"));
    const catalog = await project.listProjects();
    if (catalog?.ok === false) {
      throw new Error(catalog.error || catalog.errors?.[0]?.message || "Project catalog is unavailable.");
    }
    const projectCount = Array.isArray(catalog?.projects) ? catalog.projects.length : 0;
    if (!packs) {
      return passedCheck({
        id: "workspace",
        label: "Vibe64",
        group: "Studio",
        expected: "Vibe64 can read its own files and your projects.",
        observed: `Ready, with ${projectCount} project${projectCount === 1 ? "" : "s"}.`,
        explanation: ""
      });
    }
    return passedCheck({
      id: "workspace",
      label: "Workspace services",
      group: "Studio",
      expected: "The Vibe64 installation and project catalog are readable.",
      observed: `${studioRoot}\n${projectCount} project${projectCount === 1 ? "" : "s"} visible.`,
      explanation: "Chat needs a readable Vibe64 installation and project catalog; technology guidance comes from Genesis Stack."
    });
  } catch (error) {
    return failedCheck({
      id: "workspace",
      label: "Workspace services",
      group: "Studio",
      expected: "The Vibe64 installation and project catalog are readable.",
      observed: error?.message || error,
      explanation: "This is a platform failure, not a project setup decision."
    });
  }
}

// Without packs the person fixes these themselves, so each says where.
const LOCAL_ACCOUNT_HINTS = Object.freeze({
  github: "Only needed for projects on GitHub. Connect it in Account settings.",
  default: ""
});

async function inspectAccounts({ connections, input, packs }) {
  try {
    const result = await connections.getStatus(input);
    if (result?.ok === false) throw new Error(result.error || result.blockedReason || "Account status could not be read.");
    const accountConnections = Array.isArray(result?.connections) ? result.connections : [];
    if (!accountConnections.length) throw new Error("The account service returned no connection status.");
    return accountConnections.map((account) => {
      const label = account.label || (account.id === "github" ? "GitHub authentication" : "AI connection");
      const check = {
        id: `${account.id}-auth`,
        label,
        group: "Credentials",
        expected: `${label} is connected.`,
        observed: account.message || account.observed || account.status || "No status was returned.",
        explanation: packs ? "Account readiness is inspected by the account service; Studio Health does not attempt a repair."
          : LOCAL_ACCOUNT_HINTS[account.id] || LOCAL_ACCOUNT_HINTS.default
      };
      return account.connected === true || account.required === false ? passedCheck(check) : failedCheck(check);
    });
  } catch (error) {
    return [failedCheck({
      id: "accounts-auth",
      label: "Account readiness",
      group: "Credentials",
      expected: "The account service returns an explicit connection state.",
      observed: error?.message || error,
      explanation: "Studio Health could not inspect accounts and does not infer their state."
    })];
  }
}

const ENGINE_LABELS = Object.freeze({ codex: "Codex", claude: "Claude Code", opencode: "OpenCode" });

/**
 * One optional row per saved custom model endpoint: whether its server
 * answers now. A stopped server warns; it never blocks a project. Saved
 * endpoints that cannot be read (a damaged or unreadable file) warn in one
 * optional row of their own, never failing the rest of Health.
 */
async function inspectCustomEndpoints({ connections }) {
  let endpoints;
  try {
    endpoints = await connections.checkCustomEndpoints();
  } catch (error) {
    return [{
      ...failedCheck({
        id: "custom-endpoints",
        label: "Custom endpoints",
        group: "Credentials",
        expected: "Vibe64 can read the custom model endpoints saved in AI Accounts.",
        observed: `Vibe64 could not read the saved custom endpoints: ${error?.message || error}`,
        explanation: "Until it can, Health cannot say whether their model servers answer. Nothing else depends on this row."
      }),
      need: "optional"
    }];
  }
  return endpoints.map(({ engineId, baseUrl, model, answers }) => {
    const check = {
      id: `custom-endpoint-${engineId}`,
      label: `Custom endpoint · ${ENGINE_LABELS[engineId] || engineId}`,
      group: "Credentials",
      expected: `The model server at ${baseUrl} answers.`,
      observed: answers ? `It answers. ${ENGINE_LABELS[engineId] || engineId} uses ${model} there.`
        : `Nothing answers at ${baseUrl}.`,
      explanation: "Start your model server, then refresh Health. Vibe64 never starts it."
    };
    return { ...(answers ? passedCheck(check) : failedCheck(check)), need: "optional" };
  });
}

/**
 * The pinned runtime packs' own tools, checked only when the packs exist.
 */
function packCommandChecks(check, { runCommand, studioRoot }) {
  return [
    check({
      id: "node",
      label: "Node.js",
      command: "node",
      args: ["--version"],
      runtimes: ["node26"],
      runCommand,
      studioRoot,
      expected: "The pinned Node.js 26 runtime pack is available.",
      isValid: (output) => /^v26\./u.test(compactOutput(output)),
      explanation: "Vibe64 itself runs on its pinned Node.js runtime."
    }),
    check({
      id: "git",
      label: "Git",
      command: "git",
      args: ["--version"],
      runtimes: ["git"],
      runCommand,
      studioRoot,
      expected: "The managed Git runtime pack is available.",
      isValid: (output) => /^git version\s+/u.test(compactOutput(output)),
      explanation: "Vibe64 owns Git credentials and repository operations."
    }),
    check({
      id: "github-cli",
      label: "GitHub CLI",
      command: "gh",
      args: ["--version"],
      runtimes: ["gh"],
      runCommand,
      studioRoot,
      expected: "The managed GitHub CLI runtime pack is available.",
      isValid: (output) => /^gh version\s+/u.test(compactOutput(output)),
      explanation: "Vibe64 uses its pinned GitHub CLI for authenticated GitHub operations."
    }),
    check({
      id: "ripgrep",
      label: "ripgrep",
      command: "rg",
      args: ["--version"],
      runtimes: ["ripgrep"],
      runCommand,
      studioRoot,
      expected: "The managed ripgrep runtime pack is available.",
      isValid: (output) => /^ripgrep\s+/u.test(compactOutput(output)),
      explanation: "Codex uses ripgrep for fast local source discovery."
    }),
    check({
      id: "codex",
      label: "Codex CLI",
      command: "codex",
      args: ["--version"],
      runtimes: ["operator-clis", "node26"],
      runCommand,
      studioRoot,
      expected: "The managed operator CLI pack exposes Codex.",
      isValid: (output) => /codex/iu.test(compactOutput(output)),
      explanation: "Direct chat delegates project work to the pinned Codex command."
    })
  ];
}

/**
 * @param {object} dependencies
 * @param {ConnectionsService} dependencies.connections
 * @param {RuntimeEnv} dependencies.env the environment the person's tools are checked with
 * @param {typeof genesisPackageBinDirectory} [dependencies.genesisBinDirectory]
 * @param {() => Promise<string>} [dependencies.mountTable] the mount table, as /proc/self/mountinfo reads
 * @param {ProjectService} dependencies.project
 * @param {typeof runVibe64Command} [dependencies.runCommand]
 * @param {string} dependencies.studioRoot
 */
function createService({
  connections,
  env,
  genesisBinDirectory = genesisPackageBinDirectory,
  mountTable = readMountTable,
  project,
  runCommand = runVibe64Command,
  studioRoot
}) {
  async function inspect(input) {
    const packs = Boolean(runtimePackRoot());
    const nodeMajor = packs ? "26" : await requiredNodeMajor(studioRoot);
    const check = (definition) => commandCheck({ plainExit: !packs, ...definition });
    // With packs every row is needed, exactly as before; without them the
    // person's own tools come from the shared check.
    const commandChecks = [
      ...(packs ? [] : [gitIdentityCheck({ runCommand, studioRoot })]),
      ...(packs ? packCommandChecks(check, { runCommand, studioRoot }) : []),
      aiCommandCheck({ env, mountTable, runCommand, studioRoot }),
      genesisCommandCheck(check, genesisBinDirectory, {
        id: "genesis",
        label: "Genesis",
        group: "Runtime",
        args: ["--help"],
        runtimes: ["node26"],
        runCommand,
        studioRoot,
        expected: "The installed genesis-compiler package exposes the Genesis CLI.",
        explanation: packs ? "Genesis supplies project context, prompts, Stack guidance, Program descriptions, and Cities."
          : "Part of Vibe64: it helps the AI understand how your projects are built.",
        isValid: (output) => compactOutput(output).startsWith("Usage:"),
        summarize: () => "Genesis is ready."
      }),
      check({
        id: "playwright",
        label: "Playwright runtime",
        group: "Browser",
        command: playwrightRuntimeVersionCommandArgs()[0],
        args: playwrightRuntimeVersionCommandArgs().slice(1),
        runtimes: ["node26", "playwright"],
        runCommand,
        studioRoot,
        expected: packs ? "The managed Playwright CLI matches the active pinned runtime." : "Playwright is installed on this computer.",
        explanation: packs ? "Vibe64 owns browser automation versions instead of allowing project installs to download Chrome."
          : "Browser checks of your app use the Playwright installed on this computer.",
        isValid: isValidPlaywrightRuntimeOutput,
        summarize: summarizePlaywrightRuntimeOutput
      }),
      check({
        id: "playwright-browser",
        label: packs ? "Pinned browser" : "Playwright browser",
        group: "Browser",
        command: playwrightBrowserLaunchCommandArgs()[0],
        args: playwrightBrowserLaunchCommandArgs().slice(1),
        runtimes: ["node26", "playwright"],
        runCommand,
        studioRoot,
        expected: packs ? "The managed Chromium paths exist and its headless shell launches."
          : "Playwright's Chromium is installed and its headless shell launches.",
        explanation: packs ? "Browser verification launches Vibe64's pinned Chromium headless shell without downloading a project-local browser."
          : "Browser checks launch the Chromium headless shell that Playwright installed on this computer.",
        isValid: isValidPlaywrightBrowserLaunchOutput,
        summarize: summarizePlaywrightBrowserLaunchOutput
      })
    ];

    const [workspace, accounts, endpoints, local, commands] = await Promise.all([
      inspectWorkspace({ packs, project, studioRoot }),
      inspectAccounts({ connections, input, packs }),
      inspectCustomEndpoints({ connections }),
      packs ? [] : inspectLocalTools({ env, nodeMajor, runCommand, studioRoot }),
      Promise.all(commandChecks)
    ]);
    // Without packs the person's own tools lead; Vibe64's own parts follow.
    const ordered = packs ? [workspace, ...accounts, ...endpoints, ...commands]
      : [...local, ...accounts, ...endpoints, workspace, ...commands];
    // One Playwright row is enough: the browser can't run without Playwright.
    const playwrightMissing = !packs && ordered.some((entry) => entry?.id === "playwright" && entry.status !== "pass");
    const checks = ordered.filter((entry) => entry && !(playwrightMissing && entry.id === "playwright-browser")).map((entry) => {
      if (packs && !entry.need) return { ...entry, need: "needed" };
      const need = entry.need || (OPTIONAL_CHECKS.has(entry.id) ? "optional" : "needed");
      const optionalMiss = need === "optional" && entry.status === "fail";
      return {
        ...entry,
        need,
        status: optionalMiss ? "warn" : entry.status,
        ...(optionalMiss && entry.id.startsWith("playwright") ? { tool: playwrightTool() } : {})
      };
    });
    const needed = checks.filter((entry) => entry.need === "needed");
    const failed = needed.filter((entry) => entry.status !== "pass").length;
    return {
      ok: true,
      healthy: failed === 0,
      checks,
      summary: {
        failed,
        passed: needed.length - failed,
        total: needed.length,
        optionalMissing: checks.filter((entry) => entry.need === "optional" && entry.status !== "pass").length
      },
      updatedAt: new Date().toISOString()
    };
  }

  /**
   * The rows a screen shows for named tools: run now, nothing remembered.
   */
  async function checkTools(input) {
    const ids = String(input.ids || "").split(",").map((id) => id.trim()).filter(Boolean);
    return checkLocalTools(ids, { cwd: studioRoot, env, runCommand });
  }

  return Object.freeze({
    inspect,
    checkTools
  });
}

export {
  createService
};
