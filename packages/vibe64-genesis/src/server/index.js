import { VIBE64_CONNECTED_DEVELOPMENT_SECTION, vibe64ConnectedDevelopmentInspection } from "./connectedDevelopment.js";
import {
  readArchitecturePreviewLocator,
  vibe64ArchitectureInspection,
  VIBE64_ARCHITECTURE_INSPECTION_SECTION
} from "./architectureInspection.js";
import { vibe64ArchitectureLayout, VIBE64_ARCHITECTURE_LAYOUT_SECTION } from "./architectureLayout.js";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

import {
  GENESIS_STACK_PATH,
  GENESIS_STACK_SECTION_AMBIGUOUS,
  genesisProjectContractNeedsAttention,
  genesisProjectFileDiagnostic,
  genesisProjectFileUnreadable
} from "./projectContractAttention.js";
import * as genesisCompiler from "genesis-compiler";
import { readFileBeneath, readdirBeneath, statBeneath } from "@local/vibe64-execution/server/filesBeneath";
import { checkGenesisGit, genesisProcessStarter, withGenesisGitRefusals } from "./genesisProcessStarter.js";
import { createVibe64HostContextRegistry } from "./hostContextRegistry.js";
import { normalizeText } from "./text.js";
import { GENESIS_PASS_HOST_ENV } from "./passLedgerGuidance.js";
import { runGenesisPassCommand } from "./genesisPassCommands.js";

import {
  VIBE64_APPLICATION_DEPLOYMENT_CONTRACT, VIBE64_APPLICATION_DEPLOYMENT_SECTION, VIBE64_APPLICATION_DEPLOYMENT_V1_CONTRACT,
  parseVibe64DeploymentLines, vibe64DeploymentInspection
} from "./applicationDeployment.js";
import {
  VIBE64_PACKAGING_CONTRACT,
  VIBE64_PACKAGING_SECTION,
  parseVibe64PackagingLines,
  resolveVibe64PackagingEnvironment,
  vibe64PackagingInspection
} from "./packaging.js";
import {
  VIBE64_OUTPUTS_SECTION,
  VIBE64_PREVIEW_IDENTITY_COMMAND_PROTOCOL,
  parseVibe64OutputsLines,
  resolveVibe64OutputParameters,
  vibe64OutputsInspection
} from "./outputs.js";
import { VIBE64_PROJECT_SERVICES_SECTION, parseVibe64ProjectServicesLines, vibe64ProjectServicesInspection } from "./projectServices.js";
import { VIBE64_BROWSER_SUITES_SECTION, vibe64BrowserSuitesInspection } from "./browserSuites.js";
import { VIBE64_STAGING_DATA_SECTION, vibe64StagingDataInspection } from "./stagingData.js";
import { failedOnly, failedOnlyRun } from "./testFileFailures.js";
import { RESULTS_READERS, fixResults, fixVerdict, listingLoadFailures, readTestResults, resultsReader } from "./testFileResults.js";
import { expandShards, namedFilesPlan, runnerOf, runsWholeSuite } from "./testFileRunners.js";
import {
  VIBE64_TEST_FILES_SECTION, parseVibe64TestFilesLines, shardedVerification, verificationLints, vibe64TestFilesInspection
} from "./testFiles.js";
import {
  VIBE64_WORKSPACE_SETUP_SECTION,
  connectedSetupInput,
  parseVibe64WorkspaceSetupLines,
  vibe64WorkspaceSetupInspection
} from "./workspaceSetup.js";
import { vibe64Driver } from "./promptContext.js";
import {
  VIBE64_RESOURCE_ESTIMATES_SECTION,
  parseVibe64ResourceEstimatesLines,
  vibe64ResourceEstimatesInspection
} from "./resourceEstimates.js";
import { VIBE64_INTEGRATION_SETUP_SECTION, parseVibe64IntegrationSetupLines, vibe64IntegrationSetupInspection } from "./integrationSetup.js";
import { VIBE64_CHECKED_STACK_SECTIONS, vibe64StackSectionProblemText, vibe64StackSectionProblems } from "./stackSectionCheck.js";
import { assertMatchingStackInspections } from "./stackOperation.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("./types.js").GenesisPass} GenesisPass */
/** @typedef {import("./types.js").GenesisMasterPass} GenesisMasterPass */

const require = createRequire(import.meta.url);
// readable-check: allow no-process-state - per-process: one hook-binding registry per runtime folder, loaded from its file once, for the AI engine processes this process runs
const hostContextRegistries = new Map();

async function vibe64HostContextRegistry(runtimeRoot) {
  if (!path.isAbsolute(runtimeRoot || "")) throw new TypeError("Genesis host context requires an absolute runtime root.");
  const directory = path.join(runtimeRoot, "genesis-context");
  if (!hostContextRegistries.has(directory)) {
    const pending = createVibe64HostContextRegistry(directory).catch((error) => {
      hostContextRegistries.delete(directory);
      throw error;
    });
    hostContextRegistries.set(directory, pending);
  }
  return hostContextRegistries.get(directory);
}

const {
  GENESIS_CONTRACTS,
  HOST_CONTEXT_RESOLVER_DATA_ENV,
  HOST_CONTEXT_RESOLVER_ENV,
  PROMPT_TASKS,
  addStack,
  applyTemplate,
  generatePrompt,
  indexCodebase,
  initialize,
  inspectChanges,
  inspectCollaboration,
  inspectDerivedArtifacts,
  inspectEngineering,
  inspectEnvironment,
  inspectPassRun,
  inspectPasses,
  inspectProject,
  inspectProjectFormat,
  inspectAgentIntegrations,
  inspectSkills,
  inspectStackSection,
  inspectStackSections,
  inspectSubsystems,
  inspectTests,
  inspectVerification,
  listStackPieces,
  listTemplates,
  parserEnvironment: genesisParserEnvironment,
  setCollaboration,
  setEngineeringProfile,
  syncAgentIntegrations,
  syncSkills,
  withTrustedGitRepository,
  SOURCE_EXPLANATION_PROMPT_VERSION,
  sourceExplanationGuidance,
  validateArchitectureFacts,
  mergeArchitectureObservations,
  validateCityDocument,
  validateCallWeb,
  CALL_WEB_SCHEMA,
  MACHINE_CITY_SCHEMA,
  PROGRAM_CITY_SCHEMA,
  CITY_SCHEMA_VERSION
} = genesisCompiler;

// Genesis's commands (Git above all, several per inspection) start as this process's own do: from the editor's spawner
// once it has one, so they never fork the editor's heap (commandSpawner.js). Its Git keeps the editor's Git rules on a
// repository a session can change, and runs no program that repository names (genesisProcessStarter.js).
genesisCompiler.setProcessStarter(genesisProcessStarter);

async function vibe64HostContextEnvironment(runtimeRoot) {
  const registry = await vibe64HostContextRegistry(runtimeRoot);
  return {
    [HOST_CONTEXT_RESOLVER_ENV]: vibe64HostContextResolverPath(),
    [HOST_CONTEXT_RESOLVER_DATA_ENV]: JSON.stringify({ registryPath: registry.registryPath }),
    GENESIS_TURN_CONTEXT_ENABLED: "0"
  };
}

const GENESIS_BLUEPRINT_PATH = "genesis/blueprint.md";
const GENESIS_SUBSYSTEMS_PATH = "genesis/subsystems.md";
// Stack pieces new-project onboarding does not offer: Vue and every PostgreSQL piece.
const VIBE64_HIDDEN_ONBOARDING_STACK_PIECES = Object.freeze([
  "vue",
  "django-postgresql",
  "jskit-postgresql",
  "postgresql",
  "rails-postgresql",
  "spring-boot-postgresql"
]);
const VIBE64_STACK_PACKAGES = Object.freeze(["genesis-stack"]);
const GENESIS_PROMPT_FALLBACK_TASKS = Object.freeze({ BLUEPRINT_INVALID: "blueprint", BLUEPRINT_REQUIRED: "start" });
// Every prompt task Genesis renders, its passes' tasks among them, as Genesis lists them.
if (!Array.isArray(PROMPT_TASKS)) throw new Error("This genesis-compiler lists no prompt tasks. Update it to the release Vibe64 declares.");
const GENESIS_PROMPT_TASKS = new Set(PROMPT_TASKS);
// Genesis on a person's path, such as an AI message, answers within this
// deadline or the path goes on without it.
const GENESIS_USER_PATH_TIMEOUT_MS = 15_000;

/**
 * Runs a Genesis operation on a person's path within a deadline; past it the
 * returned promise rejects with code vibe64_genesis_timeout. Genesis offers no
 * way to cancel the operation, so it runs on and its late result is dropped.
 * @template T
 * @param {() => Promise<T>} operation
 * @param {number} [timeoutMs]
 * @returns {Promise<T>}
 */
function withinGenesisDeadline(operation, timeoutMs = GENESIS_USER_PATH_TIMEOUT_MS) {
  let timer;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(
      new Error(`Genesis did not answer within ${timeoutMs} ms.`),
      { code: "vibe64_genesis_timeout" }
    )), timeoutMs);
  });
  return Promise.race([Promise.resolve().then(operation), deadline]).finally(() => clearTimeout(timer));
}

function assertGenesisPromptTask(value, options = {}) {
  const {
    required = false
  } = options;
  const task = normalizeText(value);
  if (!task && !required) {
    return "";
  }
  if (!GENESIS_PROMPT_TASKS.has(task)) {
    throw new TypeError(task
      ? `Unknown Genesis prompt task: ${task}.`
      : "Genesis prompt actions require an explicit task.");
  }
  return task;
}

function genesisPromptTask(action = {}) {
  return assertGenesisPromptTask(action.genesisTask) || "work";
}

function genesisPromptRequest(input = {}, action = {}) {
  const candidates = [
    input.conversationRequest,
    input.feedback,
    input.request,
    input.plan,
    input.description,
    action.label
  ];
  return candidates.map(normalizeText).find(Boolean) || "Continue the requested project work.";
}

function genesisPackageBinDirectory() {
  const nodeModulesRoot = (require.resolve.paths("genesis-compiler") || [])
    .find((candidate) => (
      existsSync(path.join(candidate, "genesis-compiler")) &&
      existsSync(path.join(candidate, ".bin", "genesis"))
    ));
  if (!nodeModulesRoot) {
    throw new Error("The installed Genesis compiler executable could not be located.");
  }
  return path.join(nodeModulesRoot, ".bin");
}

function genesisCommandShimDirectory() {
  const serverEntrypoint = require.resolve("@local/vibe64-genesis/server");
  return path.resolve(path.dirname(serverEntrypoint), "../../bin");
}

function vibe64HostContextResolverPath() {
  return path.resolve(genesisCommandShimDirectory(), "vibe64-genesis-host-context");
}

function withGenesisCommandShim(shimDirectories = []) {
  const bin = genesisCommandShimDirectory();
  const compilerBin = genesisPackageBinDirectory();
  const directories = Array.isArray(shimDirectories) ? shimDirectories : [];
  return [
    ...directories.filter((directory) => ![bin, compilerBin].includes(normalizeText(directory))),
    bin
  ];
}

function withVibe64StackCatalog(stackOptions = {}, options = {}) {
  const {
    prompt = false
  } = options;
  return {
    ...stackOptions,
    ...(prompt ? { hiddenStackPieces: VIBE64_HIDDEN_ONBOARDING_STACK_PIECES } : {}),
    stackPackages: VIBE64_STACK_PACKAGES
  };
}

function addGenesisStack(options = {}) {
  return runGenesisOperation(addStack, options);
}

/** The Stack catalogue (Vibe64's and the project's), each piece with its Requires, Conflicts and resourceDeclarations. */
async function listGenesisStackPieces(options = {}) {
  const pieces = await inspectGenesis(listStackPieces, options);
  if (pieces.every((piece) => Array.isArray(piece?.resourceDeclarations))) return pieces;
  throw new Error("This genesis-compiler lists no Stack resource declarations. Update it to the release Vibe64 declares.");
}

function initializeGenesisProject(options = {}) {
  return runGenesisOperation(initialize, options);
}

function inspectGenesisSkills(options = {}) {
  return inspectGenesis(inspectSkills, options);
}

function syncGenesisSkills(options = {}) {
  return runGenesisOperation(syncSkills, options);
}

function syncGenesisAgentIntegrations(options = {}) {
  return runGenesisOperation(syncAgentIntegrations, options);
}

function inspectGenesisAgentIntegrations(options = {}) {
  return inspectGenesis(inspectAgentIntegrations, options);
}

function inspectGenesisSubsystems(options = {}) {
  return inspectGenesis(inspectSubsystems, options);
}

async function inspectVibe64ArchitectureInspection(options = {}) {
  return vibe64ArchitectureInspection(await inspectGenesisStackSection(VIBE64_ARCHITECTURE_INSPECTION_SECTION, options));
}

async function inspectVibe64ArchitectureLayout(options = {}) {
  return vibe64ArchitectureLayout(await inspectGenesisStackSection(VIBE64_ARCHITECTURE_LAYOUT_SECTION, options));
}

function refreshGenesisCities(options = {}) {
  return runGenesisOperation(indexCodebase, options);
}

function inspectGenesisDerivedArtifacts() {
  const result = inspectDerivedArtifacts();
  if (result?.contract !== GENESIS_CONTRACTS.derivedArtifacts) {
    throw new Error(`Genesis returned ${result?.contract || "no contract identity"}; expected ${GENESIS_CONTRACTS.derivedArtifacts}.`);
  }
  const artifacts = Array.isArray(result.artifacts) ? result.artifacts : [];
  if (!artifacts.length || artifacts.some((artifact) => !normalizeText(artifact?.path))) {
    throw new Error("Genesis returned an invalid derived-artifact contract.");
  }
  return {
    ...result,
    artifacts: artifacts.map((artifact) => ({ ...artifact }))
  };
}

const GENESIS_DERIVED_ARTIFACT_CONTRACT = inspectGenesisDerivedArtifacts();
const GENESIS_DERIVED_ARTIFACT_PATHS = Object.freeze(
  GENESIS_DERIVED_ARTIFACT_CONTRACT.artifacts.map((artifact) => artifact.path)
);
const GENESIS_DERIVED_ARTIFACTS_BY_ID = new Map(
  GENESIS_DERIVED_ARTIFACT_CONTRACT.artifacts.map((artifact) => [artifact.id, artifact])
);
const GENESIS_MACHINE_CITY_PATH = GENESIS_DERIVED_ARTIFACTS_BY_ID.get("machine-city")?.path;
const GENESIS_PROGRAM_CITY_PATH = GENESIS_DERIVED_ARTIFACTS_BY_ID.get("program-city")?.path;
if (!GENESIS_MACHINE_CITY_PATH || !GENESIS_PROGRAM_CITY_PATH) {
  throw new Error("Genesis did not declare both City projection artifacts.");
}
const GENESIS_CALL_WEB_PATH = GENESIS_DERIVED_ARTIFACTS_BY_ID.get("call-web")?.path;
if (!GENESIS_CALL_WEB_PATH) {
  throw new Error("Genesis did not declare its call-web artifact.");
}

// The largest genesis/stack.md Vibe64 hands to Genesis; a session writes it, and every inspection reads it whole.
const GENESIS_STACK_MAX_BYTES = 1024 * 1024;

/**
 * Genesis reads the project's Stack and its Stack customizations by path, through any link, and writes the Stack the
 * same way. The project is often a session's source, which the session writes: each is read here first by
 * filesBeneath's rule, so one that is a link out of the project (or passes through one) is refused before Genesis reads
 * or writes anything, as is a Stack past GENESIS_STACK_MAX_BYTES. A missing one is Genesis's to answer.
 */
async function refuseGenesisFilesOutside(projectRoot) {
  const beneath = { area: "the project" };
  const allowMissing = (error) => {
    if (!missingFileError(error)) throw error;
    return [];
  };
  await readFileBeneath(projectRoot, GENESIS_STACK_PATH, { ...beneath, maxBytes: GENESIS_STACK_MAX_BYTES }).catch(allowMissing);
  const customizations = await readdirBeneath(projectRoot, GENESIS_STACK_CUSTOMIZATION_FOLDER, beneath).catch(allowMissing);
  for (const name of customizations) {
    await statBeneath(projectRoot, `${GENESIS_STACK_CUSTOMIZATION_FOLDER}/${name}`, beneath).catch(allowMissing);
  }
}

/**
 * The options projectRootInspection read as their repository's top (isOwnRepositoryTop) instead of letting Genesis ask
 * Git where it is, with that real root: the operation still gets the editor's check of the repository that Genesis's
 * discovery command had before it ran (refuseGenesisDiscoveryRepository), so an operation that starts no other git is
 * refused where it was. Keyed on the options object itself, which only that one operation receives.
 * @type {WeakMap<object, string>}
 */
const repositoryChecksOwed = new WeakMap();

/**
 * The editor's check of the repository at `root` (checkGenesisGit, gitRepositoryConfigCheck.js) exactly as
 * genesisProcessStarter.js runs it before Genesis's discovery (genesis-compiler's gitContext: `rev-parse
 * --show-toplevel` in the real root, with the options and environment Genesis's runGit gives every git command, the
 * root trusted as withTrustedGitRepository trusts it), without starting the command: the same config and layout reads,
 * kept on the same terms, and the same refusal.
 * @param {string} root the project's real path
 */
async function refuseGenesisDiscoveryRepository(root) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const args = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", "-c", "core.fsmonitor=false",
    "-c", `safe.directory=${root}`, "rev-parse", "--show-toplevel"];
  const gitEnv = {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    LC_ALL: "C"
  };
  await checkGenesisGit(args, { cwd: root, env: gitEnv }).checked;
}

async function runGenesisOperation(operation, options = {}, catalogOptions = {}) {
  const projectRoot = normalizeText(options.projectRoot);
  if (!projectRoot || !path.isAbsolute(projectRoot)) {
    throw new TypeError("Genesis operations require an explicit absolute projectRoot.");
  }
  await refuseGenesisFilesOutside(projectRoot);
  const owedCheck = repositoryChecksOwed.get(options);
  if (owedCheck) await refuseGenesisDiscoveryRepository(owedCheck);
  // Each git command Genesis starts is read first (genesisProcessStarter.js); Genesis reads a Git command that failed as
  // an answer (a refused `rev-parse` reads as no commit), so the operation is refused with the first refusal, in its own
  // words. An operation that starts no git starts nothing to check it.
  return withGenesisGitRefusals(() => withTrustedGitRepository(
    projectRoot,
    () => operation(withVibe64StackCatalog(options, catalogOptions))
  ));
}

/**
 * One `genesis pass …` command line, run in the editor's own process as a guarded Genesis operation (its Git through
 * the command spawner), so it reaches the pass state in the editor's private state, which only the editor's account
 * reaches (genesisPassCommands.js). Genesis's pass commands read the host's variables from `process.env`.
 * @param {{ projectRoot: string, args: string[] }} input
 */
function runGenesisPass({ projectRoot, args }) {
  Object.assign(process.env, GENESIS_PASS_HOST_ENV);
  // The session's source is read as the folder it is (projectRootInspection), as inspections read it.
  return runGenesisPassCommand({
    projectRoot,
    args,
    runOperation: async (operation, options) => runGenesisOperation(operation, await projectRootInspection(options))
  });
}

// A caller that does not log why Genesis is unavailable.
function ignoreGenesisUnavailable() {
  return undefined;
}

function genesisGuidanceUnavailableNote(error) {
  const reason = normalizeText(error?.message || error).replace(/\s+/gu, " ").slice(0, 300);
  return `Genesis project guidance is unavailable for this conversation (${reason || "no reason given"}). ` +
    "Work from the repository itself, where the genesis/ files still describe the project when present, " +
    "and tell the user that Genesis guidance did not load if it matters to the request.";
}

/**
 * Applications own the prompt; the conversation runtime owns its native delivery.
 * Nothing Genesis does stops the conversation: when Genesis fails, does not
 * answer within the deadline or answers without guidance, the conversation gets
 * Vibe64's own contribution and a note that Genesis's guidance is missing.
 * Genesis's warning that it cut Vibe64's part to its bound goes to `onHostGuidanceCut`.
 * @param {object} request
 * @param {object} request.promptContext
 * @param {string} request.workdir
 * @param {object} [options]
 * @param {(error: Error) => void} [options.onGenesisUnavailable] reports why Genesis's guidance is missing
 * @param {(warning: { code: string, message: string }) => void} [options.onHostGuidanceCut] reports Genesis's cut
 * @param {number} [options.timeoutMs]
 */
async function vibe64ConversationInstructions({ workdir, promptContext }, {
  onGenesisUnavailable = ignoreGenesisUnavailable,
  onHostGuidanceCut = () => undefined,
  timeoutMs = GENESIS_USER_PATH_TIMEOUT_MS
} = {}) {
  const contribution = vibe64Driver(promptContext);
  if (promptContext.scope === "ephemeral") return contribution;
  let failure;
  try {
    const options = { projectRoot: workdir, hostDriver: vibe64Driver, hostDriverInput: promptContext };
    const result = await withinGenesisDeadline(() => runGenesisOperation(genesisCompiler.projectSessionContext, options), timeoutMs);
    if (typeof result?.output === "string" && result.output.trim()) {
      const cuts = Array.isArray(result.warnings) ? result.warnings.filter((warning) => warning?.code === "HOST_CONTEXT_TRUNCATED") : [];
      cuts.forEach((warning) => onHostGuidanceCut(warning));
      return result.output;
    }
    failure = new Error("Genesis returned no session guidance.");
  } catch (error) {
    failure = error;
  }
  onGenesisUnavailable(failure);
  return `${genesisGuidanceUnavailableNote(failure)}\n\n${contribution}`;
}

/**
 * A read-only Genesis inspection answers within the deadline, so a page, Preview, workspace setup or
 * message never waits on a Genesis that hangs: past it the inspection fails with vibe64_genesis_timeout,
 * as any other Genesis failure. Changes Genesis makes are not bounded; abandoning one part way would
 * release the locks it runs under while it still writes.
 */
function inspectGenesis(inspector, options = {}) {
  return withinGenesisDeadline(async () => runGenesisOperation(inspector, await projectRootInspection(options)));
}

async function hasGitEntry(folder) {
  try {
    await lstat(path.join(folder, ".git"));
    return true;
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
    throw error;
  }
}

// A HEAD Git takes as a repository's: a symbolic ref below refs/, or an object id.
const GIT_HEAD = /^(?:ref: refs\/\S+|[0-9a-f]{40}|[0-9a-f]{64})\n?$/u;
// Config that can make Git's work tree another folder than the one holding `.git`, or none, or that this cannot read:
// a worktree key (core.worktree), a per-worktree config (extensions.worktreeConfig), a bare that is not false, an
// include. `git init` writes `bare = false`.
const GIT_CONFIG_MOVES_WORK_TREE =
  /^[ \t]*(?:worktree|worktreeconfig)[ \t]*=|^[ \t]*bare[ \t]*(?:=(?![ \t]*(?:false|no|off|0)[ \t]*(?:[#;].*)?$)|[#;]|$)|^[ \t]*\[[ \t]*include/imu;
// The largest repository config read for that; a larger one is unsure.
const GIT_CONFIG_READ_LIMIT = 1024 * 1024;

/**
 * Whether Git, discovering the repository from `root` (a real path), would find its `.git` folder and take `root` as
 * the work tree's top level: `.git` a folder (no link, no `gitdir:` file) with Git's HEAD, objects and refs, and a
 * config that names no core.worktree, no core.bare and no include. Anything else, or anything unreadable, is unsure.
 * @param {string} root
 */
async function isOwnRepositoryTop(root) {
  const gitFolder = path.join(root, ".git");
  try {
    if (!(await lstat(gitFolder)).isDirectory()) return false;
    const [head, objects, refs] = await Promise.all(["HEAD", "objects", "refs"].map((name) => lstat(path.join(gitFolder, name))));
    if (!head.isFile() || !objects.isDirectory() || !refs.isDirectory() || head.size > 1024) return false;
    if (!GIT_HEAD.test(await readFile(path.join(gitFolder, "HEAD"), "utf8"))) return false;
    const configFile = path.join(gitFolder, "config");
    const config = await lstat(configFile).catch((error) => {
      if (error?.code === "ENOENT") return null;
      throw error;
    });
    if (!config) return true;
    if (!config.isFile() || config.size > GIT_CONFIG_READ_LIMIT) return false;
    return !GIT_CONFIG_MOVES_WORK_TREE.test(await readFile(configFile, "utf8"));
  } catch {
    return false;
  }
}

/**
 * Genesis's default rootMode, "repository", reads the top level of the Git worktree around projectRoot
 * (genesis-compiler's inspectionRoot), so a project in a folder of a larger repository would be read as that
 * repository: its Stack, with the project's own paths. Vibe64's projectRoot is the project itself. One inside a
 * worktree that is not its top level (no `.git` of its own, one in a folder above) is read as exactly that folder,
 * Genesis's "directory" mode. A worktree's top level whose `.git` is its own repository's folder (isOwnRepositoryTop)
 * is read as that folder too when the caller names no mode: there Git's discovery could only answer the same folder,
 * and it was the one Git command of most inspections (3.2% of a live editor's main thread with the editor's check
 * before it, 26 Dec 2026, Preview's and Project settings' polls). The operation still gets that check, without the
 * command (refuseGenesisDiscoveryRepository), and every Git command it runs is checked as before. Any other top level
 * (a `.git` file, link or folder Git might not take as this folder's repository), a caller's explicit "repository", or
 * a folder in no worktree (which "repository" mode refuses) keeps the caller's mode.
 */
async function projectRootInspection(options) {
  const projectRoot = normalizeText(options.projectRoot);
  if (options.rootMode === "directory" || !path.isAbsolute(projectRoot)) return options;
  const root = await realpath(projectRoot).catch(() => "");
  if (!root) return options;
  if (await hasGitEntry(root)) {
    if (options.rootMode !== undefined || !await isOwnRepositoryTop(root)) return options;
    const inspection = { ...options, rootMode: "directory" };
    repositoryChecksOwed.set(inspection, root);
    return inspection;
  }
  for (let folder = path.dirname(root); ; folder = path.dirname(folder)) {
    if (await hasGitEntry(folder)) return { ...options, rootMode: "directory" };
    if (path.dirname(folder) === folder) return options;
  }
}

function exactGenesisContract(result, contract) {
  if (result?.contract !== contract) {
    throw new Error(`Genesis returned ${result?.contract || "no contract identity"}; expected ${contract}.`);
  }
  return result;
}

async function exactGenesisInspection(inspector, contract, options = {}) {
  return exactGenesisContract(await inspectGenesis(inspector, options), contract);
}

async function exactGenesisChange(operation, contract, options = {}) {
  return exactGenesisContract(await runGenesisOperation(operation, options), contract);
}

function inspectGenesisStackSection(name, options = {}) {
  return exactGenesisInspection(
    (inspectionOptions) => inspectStackSection({ ...inspectionOptions, name }),
    GENESIS_CONTRACTS.stackSection,
    options
  );
}

async function inspectGenesisStackSections(names, options = {}) {
  const sections = await inspectGenesis(
    (inspectionOptions) => inspectStackSections({ ...inspectionOptions, names }),
    options
  );
  if (!Array.isArray(sections) || sections.length !== names.length ||
      sections.some((section, index) => section?.contract !== GENESIS_CONTRACTS.stackSection || section.name !== names[index])) {
    throw new Error("Genesis returned an invalid Stack section inspection batch.");
  }
  return sections;
}

async function inspectGenesisStackComponents(options = {}) {
  const format = await inspectGenesisProjectFormat(options);
  if (format.status !== "current") {
    throw Object.assign(new Error("The project needs a current Genesis format before its Stack can be inspected."), {
      code: "vibe64_stack_format_required"
    });
  }
  // The compiler refuses a missing Stack itself (STACK_REQUIRED), but reads one
  // through any link. The Stack is a regular file inside the project, never one
  // a link out of it leads to, so it is read here first: a link is refused, and
  // a missing Stack fails naming stack.md.
  await readFileBeneath(options.projectRoot, GENESIS_STACK_PATH, { area: "the project" });
  const stack = await inspectGenesisStackSection(VIBE64_WORKSPACE_SETUP_SECTION, options);
  return { components: stack.components, stackHash: stack.stackHash };
}

// The inspection of a section read with the Stack's environment (its resources, Environment defaults), from one Stack.
function withGenesisEnvironment(sectionName, interpret) {
  return async (options = {}) => {
    const [section, environment] = await Promise.all([
      inspectGenesisStackSection(sectionName, options),
      exactGenesisInspection(inspectEnvironment, GENESIS_CONTRACTS.environment, options)
    ]);
    return interpret({ environment, section });
  };
}

const inspectVibe64Deployment = withGenesisEnvironment(VIBE64_APPLICATION_DEPLOYMENT_SECTION, vibe64DeploymentInspection);
const inspectVibe64Packaging = withGenesisEnvironment(VIBE64_PACKAGING_SECTION, vibe64PackagingInspection);
const inspectVibe64StagingData = withGenesisEnvironment(VIBE64_STAGING_DATA_SECTION, vibe64StagingDataInspection);

/**
 * Runs the project's own `## Verification` commands in projectRoot (a Git checkout), each through the caller's
 * `processRunner`: the project command gateway (checkCommandRunner), which confines project code as every project
 * command is confined. They are the project's code, and Genesis runs them without one as its own process, here the
 * editor itself, so a call without one is refused before Genesis reads anything.
 * @param {{ projectRoot: string, processRunner: Function }} options and Genesis verify's others
 */
async function verifyGenesisProject(options = {}) {
  // readable-check: allow required-collaborators - safety invariant: without one Genesis runs the commands as the editor
  if (typeof options.processRunner !== "function") {
    throw Object.assign(new Error("A Stack's Verification commands are the project's own code: Vibe64 runs them only " +
      "through the project command gateway, never as the editor, and this call named no runner."), {
      code: "vibe64_genesis_verification_runner_required"
    });
  }
  return runGenesisOperation(genesisCompiler.verify, options);
}

/**
 * The Stack's declared `## Verification` commands, each { label, argv } in order, and the Stack identity verify
 * records with them, from one Genesis Stack read that runs nothing: how a host recognises a declared check.
 * @param {{ projectRoot: string }} options
 * @returns {Promise<{ stackHash: string, commands: { label: string, argv: string[] }[] }>}
 */
async function inspectGenesisVerification(options = {}) {
  if (!inspectVerification) {
    throw new Error("This genesis-compiler cannot list the Stack's Verification commands. Update it to the release Vibe64 declares.");
  }
  const { stackHash, commands } = await exactGenesisInspection(inspectVerification, GENESIS_CONTRACTS.verificationInspection, options);
  return { stackHash, commands };
}

// readable-check: allow no-process-state - per-process: the most recently used environment inspections, at most ENVIRONMENT_INSPECTIONS_KEPT, reused while their inputs are unchanged
const environmentInspections = new Map();
// Production's plan inspects a fresh temporary project each time, so only the most recently used are kept.
const ENVIRONMENT_INSPECTIONS_KEPT = 32;
// The project's own files Genesis's environment inspection reads (traced): its Stack, its package.json (whose name
// says whether it is Genesis's own source) and its Stack customizations, and the record npm rewrites on every install
// or update of node_modules, where a Stack package may resolve from. The release's own Stack packages never change
// while this process runs.
const GENESIS_ENVIRONMENT_PROJECT_FILES = Object.freeze([GENESIS_STACK_PATH, "package.json", "node_modules/.package-lock.json"]);
const GENESIS_STACK_CUSTOMIZATION_FOLDER = "genesis/stack";
// Genesis's own source: its Stack packages are the project's working files, which no signature covers.
const GENESIS_OWN_PACKAGE_NAMES = new Set(["genesis-compiler", "genesis-stack"]);

function missingFileError(error) {
  return error?.code === "ENOENT" || error?.code === "ENOTDIR";
}

async function fileSignature(file) {
  try {
    const { ino, size, mtimeNs, ctimeNs } = await stat(file, { bigint: true });
    return `${ino}:${size}:${mtimeNs}:${ctimeNs}`;
  } catch (error) {
    if (missingFileError(error)) return "missing";
    throw error;
  }
}

// Each file the inspection reads, by its stat (a link's target, which is what Genesis reads), a missing one (or a link to
// none) as missing: a write, a rename into place or a new customization changes it.
async function environmentInputsSignature(projectRoot) {
  const customizations = await readdir(path.join(projectRoot, GENESIS_STACK_CUSTOMIZATION_FOLDER)).catch((error) => {
    if (missingFileError(error)) return [];
    throw error;
  });
  const files = [
    ...GENESIS_ENVIRONMENT_PROJECT_FILES,
    GENESIS_STACK_CUSTOMIZATION_FOLDER,
    ...customizations.sort().map((name) => `${GENESIS_STACK_CUSTOMIZATION_FOLDER}/${name}`)
  ];
  const signatures = await Promise.all(files.map((file) => fileSignature(path.join(projectRoot, file))));
  return files.map((file, index) => `${file}=${signatures[index]}`).join("\n");
}

async function isGenesisOwnSource(projectRoot) {
  try {
    return GENESIS_OWN_PACKAGE_NAMES.has(JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8"))?.name);
  } catch {
    return false;
  }
}

function sortedValue(value) {
  if (Array.isArray(value)) return value.map(sortedValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedValue(value[key])]));
}

function deepFrozen(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value).forEach(deepFrozen);
    Object.freeze(value);
  }
  return value;
}

function forgetEnvironmentInspection(key, entry) {
  if (environmentInspections.get(key) === entry) environmentInspections.delete(key);
}

// The cached inspection for its inputs' key, or a new one; either becomes the most recently used. The key is a
// sha256 of the inputs, so no Env value is held in memory by the cache's keys. An entry answers only calls by its own
// inspector: a test's stand-in never answers a real call, nor Genesis a stand-in's.
function environmentInspection(inspection, inputs, inspector) {
  const key = createHash("sha256").update(inputs).digest("hex");
  let entry = environmentInspections.get(key);
  environmentInspections.delete(key);
  if (entry?.inspector !== inspector) {
    entry = {
      key,
      inspector,
      result: runGenesisOperation(inspector, inspection)
        .then((result) => deepFrozen(exactGenesisContract(result, GENESIS_CONTRACTS.environment)))
    };
    entry.result.catch(() => forgetEnvironmentInspection(key, entry));
  }
  environmentInspections.set(key, entry);
  if (environmentInspections.size > ENVIRONMENT_INSPECTIONS_KEPT) {
    environmentInspections.delete(environmentInspections.keys().next().value);
  }
  return entry;
}

/**
 * The Stack's environment, as Genesis inspects it. Every command a session starts reads it, so one inspection per
 * set of inputs is reused, frozen, while its options and the project files it reads are unchanged; calls that arrive
 * while it runs share it, and one that fails or passes its caller's deadline is not kept, nor begun by a call already
 * past its deadline. Genesis's own source is inspected afresh every time.
 * @param {object} [options]
 * @param {{ timeoutMs?: number, inspector?: Function }} [testSeam] Tests only: a shorter deadline, and a stand-in
 *   for Genesis's inspection. Callers pass nothing.
 */
function inspectGenesisEnvironment(options = {}, { timeoutMs = GENESIS_USER_PATH_TIMEOUT_MS, inspector = inspectEnvironment } = {}) {
  const projectRoot = normalizeText(options.projectRoot);
  if (!path.isAbsolute(projectRoot)) return exactGenesisInspection(inspectEnvironment, GENESIS_CONTRACTS.environment, options);
  let entry;
  let abandoned = false;
  return withinGenesisDeadline(async () => {
    const inspection = await projectRootInspection(options);
    const ownSource = await isGenesisOwnSource(projectRoot);
    // Read before the inspection, so a change made while it runs is seen by the next call.
    const inputs = ownSource ? "" : `${JSON.stringify(sortedValue(inspection))}\n${await environmentInputsSignature(projectRoot)}`;
    // Its caller has gone: an inspection begun now would be kept with no deadline left to forget it.
    if (abandoned) return undefined;
    if (ownSource) {
      return deepFrozen(exactGenesisContract(await runGenesisOperation(inspector, inspection), GENESIS_CONTRACTS.environment));
    }
    entry = environmentInspection(inspection, inputs, inspector);
    return entry.result;
  }, timeoutMs).catch((error) => {
    // Past the deadline the inspection may never settle: the next call starts its own rather than joining it.
    if (error?.code === "vibe64_genesis_timeout") {
      abandoned = true;
      if (entry) forgetEnvironmentInspection(entry.key, entry);
    }
    throw error;
  });
}

function inspectGenesisProject(options = {}) {
  return exactGenesisInspection(inspectProject, GENESIS_CONTRACTS.projectInspection, options);
}

function listGenesisTemplates(options = {}) {
  return exactGenesisInspection(listTemplates, GENESIS_CONTRACTS.templates, options);
}

function applyGenesisTemplate(options = {}) {
  return exactGenesisChange(applyTemplate, GENESIS_CONTRACTS.templateApplication, options);
}

function inspectGenesisEngineering(options = {}) {
  return exactGenesisInspection(inspectEngineering, GENESIS_CONTRACTS.engineering, options);
}

function inspectGenesisCollaboration(options = {}) {
  return exactGenesisInspection(inspectCollaboration, GENESIS_CONTRACTS.collaboration, options);
}

/**
 * The passes Genesis offers for a project, in its order, each with its last completed run there and its runs, the
 * Master pass that runs them deeply in turn, and why the Genesis serving the project runs no pass (null when it runs them).
 * This is Vibe64's one reader of Genesis's pass list and its record of runs; a malformed record
 * fails it with Genesis's PASS_RECORD_INVALID, whose message names the file and the fix.
 * @param {{ projectRoot: string, connectedRoots?: string[] }} options connectedRoots: the session's connected copies
 * @returns {Promise<{ unavailable: string | null, passes: GenesisPass[], master: GenesisMasterPass }>}
 */
async function listGenesisPasses(options) {
  const { unavailable, passes, master } = await exactGenesisInspection(inspectPasses, GENESIS_CONTRACTS.passes, options);
  return { unavailable, passes, master };
}

/**
 * The project's test files as its Stack declares them (`## Test locations`): Genesis's `inspect tests`, the Git-visible
 * files at or below each entry, never a guess from names. `declared` is false, with no files, without the section, and
 * for a folder that is no Genesis project (no genesis/stack.md), which declares none.
 * @param {{ projectRoot: string, rootMode?: string }} options
 * @returns {Promise<{ declared: boolean, files: string[] }>}
 */
async function listGenesisProjectTests(options) {
  const result = await inspectGenesis(inspectTests, options).catch((error) => {
    if (error?.code === "STACK_REQUIRED") return { declared: false, files: [] };
    throw error;
  });
  if (typeof result?.declared !== "boolean" || !Array.isArray(result.files)) {
    throw new Error("Genesis did not say which files the project declares as tests.");
  }
  return { declared: result.declared, files: result.files };
}

/**
 * What a deep run since a commit reads, as Genesis lists it (`inspect changes --since <commit> [--pass review]`): each
 * changed source file's changed lines with their context, as ranges, and the share of the project's source lines they
 * change; `fallback` when that share reaches Genesis's threshold, and the run then covers the whole app instead; and
 * the source files the changes delete, which a pass's next run drops from its ledger (24 Dec 2026). The review's lists
 * leave out the project's declared test files, as its run does.
 * @param {{ projectRoot: string, since: string, pass?: string | null }} options
 * @returns {Promise<{ files: { path: string, ranges: { start: number, end: number }[] }[], deleted: string[],
 *   fallback: boolean, share: number }>}
 */
async function listGenesisProjectChanges({ projectRoot, since, pass = null }) {
  const result = await inspectGenesis(inspectChanges, { projectRoot, rootMode: "directory", since, ...(pass ? { pass } : {}) });
  const range = (entry) => Number.isInteger(entry?.start) && Number.isInteger(entry?.end) && entry.start >= 1 && entry.end >= entry.start;
  if (!Array.isArray(result?.files) || typeof result.fallback !== "boolean" || typeof result.share !== "number" ||
    !result.files.every((file) => normalizeText(file?.path) && Array.isArray(file.ranges) && file.ranges.every(range)) ||
    !Array.isArray(result.deleted) || !result.deleted.every((file) => typeof file === "string" && file !== "")) {
    throw new Error("Genesis did not list the changed ranges since that commit.");
  }
  return {
    files: result.files.map((file) => ({ path: file.path, ranges: file.ranges.map(({ start, end }) => ({ start, end })) })),
    deleted: [...result.deleted],
    fallback: result.fallback,
    share: result.share
  };
}

/**
 * A pass or Master pass's run status, as Genesis folds it from the run's log in the project's Git directory
 * (`inspect run`, schema genesis.pass-run.v1): `{ state: "none" }` while nothing is logged.
 * @param {{ projectRoot: string, run?: string }} options run: master-pass (the default) or a pass id
 */
async function inspectGenesisPassRun({ projectRoot, run = "master-pass" }) {
  const result = await inspectGenesis(inspectPassRun, { projectRoot, rootMode: "directory", run });
  if (typeof result?.state !== "string") throw new Error("Genesis did not say how the pass run stands.");
  return result;
}

async function inspectGenesisProjectFormat(options = {}) {
  const result = await inspectGenesis(inspectProjectFormat, options);
  if (!normalizeText(result?.status)) {
    throw new Error("Genesis did not return a project-format status.");
  }
  return { ...result };
}

function setGenesisEngineeringProfile(options = {}) {
  return exactGenesisChange(setEngineeringProfile, GENESIS_CONTRACTS.engineering, options);
}

function setGenesisCollaboration(options = {}) {
  return exactGenesisChange(setCollaboration, GENESIS_CONTRACTS.collaboration, options);
}

/**
 * resourcesPreparing (the host is still preparing resources it supplies) only
 * words the reason Preview cannot start; Genesis never sees it.
 */
async function inspectVibe64Outputs({ resourcesPreparing = false, ...options } = {}) {
  const [[section, resourceSection, workspaceSetupSection], environment] = await Promise.all([
    inspectGenesisStackSections([
      VIBE64_OUTPUTS_SECTION, VIBE64_RESOURCE_ESTIMATES_SECTION, VIBE64_WORKSPACE_SETUP_SECTION
    ], options),
    exactGenesisInspection(inspectEnvironment, GENESIS_CONTRACTS.environment, options)
  ]);
  const outputs = vibe64OutputsInspection({ environment, section, resourcesPreparing: resourcesPreparing === true });
  return {
    ...outputs,
    resourceEstimates: vibe64ResourceEstimatesInspection({
      section: resourceSection,
      outputsSection: section,
      workspaceSetupSection
    })
  };
}

async function inspectVibe64IntegrationSetup(options = {}) {
  const section = await inspectGenesisStackSection(VIBE64_INTEGRATION_SETUP_SECTION, options);
  return vibe64IntegrationSetupInspection({ section });
}

async function inspectVibe64ConnectedDevelopment(options = {}) {
  return vibe64ConnectedDevelopmentInspection(await inspectGenesisStackSection(VIBE64_CONNECTED_DEVELOPMENT_SECTION, options));
}

/**
 * The Stack's browser suites (browserSuites.js), each Target read against its Outputs.
 * @param {{ projectRoot: string }} options
 */
async function inspectVibe64BrowserSuites(options = {}) {
  const [section, outputsSection] = await inspectGenesisStackSections([
    VIBE64_BROWSER_SUITES_SECTION, VIBE64_OUTPUTS_SECTION
  ], options);
  return vibe64BrowserSuitesInspection({ section, outputsSection });
}

async function inspectVibe64ProjectServices(options = {}) {
  return vibe64ProjectServicesInspection(await inspectGenesisStackSection(VIBE64_PROJECT_SERVICES_SECTION, options));
}

/**
 * The Stack's `## Test files` entries: for a Verification label, the runner's own command that runs named files.
 * @param {{ projectRoot: string }} options
 */
async function inspectVibe64TestFiles(options = {}) {
  return vibe64TestFilesInspection(await inspectGenesisStackSection(VIBE64_TEST_FILES_SECTION, options));
}

async function inspectVibe64WorkspaceSetup(options = {}) {
  const [section, resourceSection, outputsSection] = await inspectGenesisStackSections([
    VIBE64_WORKSPACE_SETUP_SECTION, VIBE64_RESOURCE_ESTIMATES_SECTION, VIBE64_OUTPUTS_SECTION
  ], options);
  const setup = await vibe64WorkspaceSetupInspection({
    projectRoot: options.projectRoot,
    section
  });
  return {
    ...setup,
    resourceEstimates: vibe64ResourceEstimatesInspection({
      section: resourceSection,
      outputsSection,
      workspaceSetupSection: section
    })
  };
}

async function inspectVibe64ResourceEstimates(options = {}) {
  const [section, outputsSection, workspaceSetupSection] = await inspectGenesisStackSections([
    VIBE64_RESOURCE_ESTIMATES_SECTION, VIBE64_OUTPUTS_SECTION, VIBE64_WORKSPACE_SETUP_SECTION
  ], options);
  return vibe64ResourceEstimatesInspection({ section, outputsSection, workspaceSetupSection });
}

/**
 * The Stack check (stackSectionCheck.js): every Vibe64-owned section of the project's Stack read with its grammar, from
 * one Stack read (its Verification labels from Genesis's Verification inspection of the same Stack), and each problem
 * found with its file, section, line, entry and the grammar's own message.
 * @param {{ projectRoot: string, rootMode?: string }} options
 * @returns {Promise<{ stackHash: string, sections: readonly string[], problems: ReturnType<typeof vibe64StackSectionProblems> }>}
 */
async function checkVibe64StackSections(options = {}) {
  const [sections, environment, verification] = await Promise.all([
    inspectGenesisStackSections([...VIBE64_CHECKED_STACK_SECTIONS], options),
    exactGenesisInspection(inspectEnvironment, GENESIS_CONTRACTS.environment, options),
    // Test files labels name Verification entries.
    inspectGenesisVerification(options)
  ]);
  assertMatchingStackInspections(sections[0], verification, "Stack sections and Verification");
  // Only to give each project problem its line in the file: a Stack without the file has no project sections.
  const stackText = await readFileBeneath(options.projectRoot, GENESIS_STACK_PATH, {
    area: "the project", encoding: "utf8", maxBytes: GENESIS_STACK_MAX_BYTES
  })
    .catch((error) => {
      if (error?.code === "ENOENT") return "";
      throw error;
    });
  return {
    stackHash: sections[0].stackHash,
    sections: VIBE64_CHECKED_STACK_SECTIONS,
    problems: vibe64StackSectionProblems({ sections, environment, stackText, verification: verification.commands })
  };
}

/**
 * @param {object} request
 * @param {object} [request.action] the prompt task: its genesisTask, id and label
 * @param {string[]} [request.connectedRoots] the session's connected copies, which a pass over the whole app covers too
 * @param {RuntimeEnv} [request.environment] the Env the session's commands receive (resource inputs are checked against it)
 * @param {{ component: string, id: string }[]} [request.pendingResources] managed resources its first command creates
 * @param {object} [request.input] the request text and its options; automaticGenesisTask
 *   marks a task Vibe64 chose itself, which never falls back to the Blueprint's task
 * @param {(error: Error) => void} [request.onGenesisUnavailable] reports why the request goes as written
 * @param {string} request.projectRoot
 * @param {number} [request.timeoutMs]
 */
async function renderGenesisPrompt({
  action = {},
  connectedRoots = [],
  environment,
  input = {},
  onGenesisUnavailable = ignoreGenesisUnavailable,
  pendingResources = [],
  projectRoot,
  timeoutMs = GENESIS_USER_PATH_TIMEOUT_MS
}) {
  // A pass's prompt is Genesis's own, composed for this host: Genesis reads the host's variables from this process's
  // environment, and they never vary, so setting them again changes nothing.
  Object.assign(process.env, GENESIS_PASS_HOST_ENV);
  const requestedTask = genesisPromptTask(action);
  const request = genesisPromptRequest(input, action);
  const generate = (promptTask) => runGenesisOperation(generatePrompt, {
    connectedRoots, environment, pendingResources, projectRoot, request, sessionContextInstalled: true, task: promptTask
  }, { prompt: true });
  const compose = async () => {
    try {
      return { result: await generate(requestedTask), task: requestedTask };
    } catch (error) {
      // A missing or invalid Blueprint is answered by the task that writes one.
      const fallbackTask = Object.hasOwn(GENESIS_PROMPT_FALLBACK_TASKS, String(error?.code))
        ? GENESIS_PROMPT_FALLBACK_TASKS[error.code]
        : "";
      // A task Vibe64 chose itself, such as a plan's pass,
      // never becomes the Blueprint's: its request goes as written.
      if (!fallbackTask || fallbackTask === requestedTask || input.automaticGenesisTask === true) throw error;
      return { result: await generate(fallbackTask), task: fallbackTask };
    }
  };
  // Nothing Genesis does while composing the prompt stops the message: when it
  // fails, does not answer within the deadline or answers without a prompt, the
  // request goes as written. For a project file Genesis cannot read, the AI
  // reads Genesis's diagnostic in its session context.
  let composed;
  try {
    composed = await withinGenesisDeadline(compose, timeoutMs);
    if (typeof composed.result?.prompt !== "string" || !composed.result.prompt.trim()) {
      throw new Error("Genesis returned no prompt.");
    }
  } catch (error) {
    onGenesisUnavailable(error);
    return { prompt: request };
  }
  const { result, task } = composed;
  const effectiveTask = GENESIS_PROMPT_TASKS.has(normalizeText(result.task)) ? normalizeText(result.task) : task;
  return {
    context: {
      genesis: true,
      requestedTask,
      task: effectiveTask,
      verificationCommands: result.verificationCommands,
      warnings: result.warnings
    },
    originalPrompt: request,
    prompt: result.prompt,
    promptId: normalizeText(action.promptId || action.id) || effectiveTask
  };
}

export {
  GENESIS_PASS_HOST_ENV,
  runGenesisPass,
  GENESIS_STACK_PATH,
  GENESIS_STACK_SECTION_AMBIGUOUS,
  VIBE64_CHECKED_STACK_SECTIONS,
  checkVibe64StackSections,
  vibe64StackSectionProblemText,
  genesisProjectContractNeedsAttention,
  genesisProjectFileDiagnostic,
  genesisProjectFileUnreadable,
  inspectVibe64ConnectedDevelopment,
  inspectVibe64BrowserSuites,
  inspectVibe64ProjectServices,
  parseVibe64ProjectServicesLines,
  inspectVibe64TestFiles,
  expandShards,
  shardedVerification,
  verificationLints,
  namedFilesPlan,
  runnerOf,
  failedOnly,
  failedOnlyRun,
  readTestResults,
  resultsReader,
  fixVerdict,
  listingLoadFailures,
  fixResults,
  RESULTS_READERS,
  runsWholeSuite,
  parseVibe64TestFilesLines,
  inspectVibe64IntegrationSetup,
  parseVibe64IntegrationSetupLines,
  genesisParserEnvironment,
  GENESIS_BLUEPRINT_PATH,
  GENESIS_SUBSYSTEMS_PATH,
  GENESIS_CALL_WEB_PATH,
  GENESIS_DERIVED_ARTIFACT_PATHS,
  GENESIS_MACHINE_CITY_PATH,
  GENESIS_PROGRAM_CITY_PATH,
  GENESIS_USER_PATH_TIMEOUT_MS,
  VIBE64_APPLICATION_DEPLOYMENT_CONTRACT,
  VIBE64_APPLICATION_DEPLOYMENT_V1_CONTRACT,
  VIBE64_PACKAGING_CONTRACT,
  VIBE64_PREVIEW_IDENTITY_COMMAND_PROTOCOL,
  addGenesisStack,
  applyGenesisTemplate,
  assertGenesisPromptTask,
  genesisPackageBinDirectory,
  genesisCommandShimDirectory,
  genesisPromptRequest,
  genesisPromptTask,
  initializeGenesisProject,
  inspectGenesisCollaboration,
  inspectGenesisDerivedArtifacts,
  inspectGenesisEngineering,
  inspectGenesisProjectFormat,
  inspectGenesisProject,
  inspectGenesisAgentIntegrations,
  inspectGenesisSkills,
  listGenesisPasses,
  inspectGenesisPassRun,
  listGenesisProjectChanges,
  listGenesisProjectTests,
  listGenesisStackPieces,
  listGenesisTemplates,
  inspectGenesisStackComponents,
  inspectVibe64Deployment,
  inspectVibe64Packaging,
  inspectVibe64StagingData,
  verifyGenesisProject,
  inspectGenesisEnvironment,
  inspectGenesisVerification,
  inspectVibe64Outputs,
  inspectVibe64ResourceEstimates,
  inspectVibe64WorkspaceSetup,
  parseVibe64OutputsLines,
  resolveVibe64OutputParameters,
  parseVibe64ResourceEstimatesLines,
  parseVibe64DeploymentLines,
  parseVibe64PackagingLines,
  resolveVibe64PackagingEnvironment,
  connectedSetupInput,
  parseVibe64WorkspaceSetupLines,
  refreshGenesisCities,
  inspectVibe64ArchitectureInspection,
  readArchitecturePreviewLocator,
  inspectVibe64ArchitectureLayout,
  validateArchitectureFacts,
  validateCityDocument,
  validateCallWeb,
  CALL_WEB_SCHEMA,
  MACHINE_CITY_SCHEMA,
  PROGRAM_CITY_SCHEMA,
  CITY_SCHEMA_VERSION,
  SOURCE_EXPLANATION_PROMPT_VERSION,
  sourceExplanationGuidance,
  mergeArchitectureObservations,
  inspectGenesisSubsystems,
  renderGenesisPrompt,
  setGenesisCollaboration,
  setGenesisEngineeringProfile,
  syncGenesisAgentIntegrations,
  syncGenesisSkills,
  vibe64ConversationInstructions,
  vibe64Driver,
  vibe64HostContextResolverPath,
  vibe64HostContextEnvironment,
  vibe64HostContextRegistry,
  withGenesisCommandShim,
  withinGenesisDeadline
};
export { STAGING_DATA_ENTRY_FORMS, STAGING_DATA_MODES, VIBE64_STAGING_DATA_CONTRACT, VIBE64_STAGING_DATA_SECTION } from "./stagingData.js";
export { parseVibe64StagingDataLines, vibe64StagingDataInspection } from "./stagingData.js";
export { genesisSymbolRange } from "./genesisSymbolRange.js";
export {
  BROWSER_SUITE_DRIVERS, BROWSER_SUITES_ENTRY_FORMS, VIBE64_BROWSER_SUITES_CONTRACT, VIBE64_BROWSER_SUITES_SECTION,
  parseVibe64BrowserSuitesLines, vibe64BrowserSuitesInspection
} from "./browserSuites.js";
