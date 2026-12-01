import { randomUUID } from "node:crypto";
import path from "node:path";
import { VIBE64_ASSISTANT_ENGINE_IDS } from "@local/vibe64-runtime/shared";
import {
  openCodeAssistantCapabilities,
  openCodeConfiguredAssistantCapabilities,
  openCodeHasConnection
} from "./agent/providers/opencodeAssistantCatalog.js";
import { openCodeError } from "./terminalShared.js";
import { requireOpenCodeConnection } from "./openCodeHostPreparation.js";
import { normalizeObject, toText } from "@jskit-ai/kernel/shared/support/normalize";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("./types.js").OpenCodeMainMessagePreparation} OpenCodeMainMessagePreparation */
/** @typedef {import("./types.js").CreateOpenCodeServerProcess} CreateOpenCodeServerProcess */
/** @typedef {import("./types.js").OpenCodeHostPreparation} OpenCodeHostPreparation */
/** @typedef {import("./types.js").ListAssistantConnections} ListAssistantConnections */
/** @typedef {import("./types.js").ResolveAssistantConnection} ResolveAssistantConnection */

const OPENCODE_CATALOG_CACHE_MS = 10 * 60 * 1000;
// OpenCode Zen's current model list is read beside the catalogue, and only Zen's models need it. When it cannot be
// read (JSKIT's read has already tried again), the catalogue is kept without it: the other providers stay on offer,
// Zen's models show unavailable with this reason, and the list is read again on the first use a minute later.
// Platform release 19's canary (1 Dec 2026) could not connect DeepSeek while Zen's list went unread.
const OPENCODE_ZEN_UNREAD_RETRY_MS = 60 * 1000;
const OPENCODE_ZEN_UNREAD_MESSAGE = "OpenCode Zen's current model list could not be read just now, so its models " +
  "cannot be chosen. Try again in a minute.";

/**
 * Application account visibility and catalogue policy use the existing native probes.
 * @param {object} dependencies
 * @param {string} dependencies.command
 * @param {CreateOpenCodeServerProcess} dependencies.createServerProcess
 * @param {RuntimeEnv} dependencies.env
 * @param {ListAssistantConnections} dependencies.listConnections
 * @param {typeof import("./opencodeServerProcess.js").readOpenCodeCatalog} dependencies.readCatalogCommand
 * @param {typeof import("./opencodeServerProcess.js").readOpenCodeZenModelIds} dependencies.readZenModelsCommand
 * @param {OpenCodeHostPreparation["sharedRoots"]} dependencies.sharedRoots
 * @param {typeof import("./opencodeServerProcess.js").verifyOpenCodeApiKey} dependencies.verifyConnectionCommand
 * @param {OpenCodeMainMessagePreparation} dependencies.mainMessagePreparation
 * @param {ResolveAssistantConnection} dependencies.resolveConnection
 * @param {() => number} [dependencies.now] The clock the catalogue's ages are read on.
 */
function createOpenCodeConversationAccounts({
  command,
  createServerProcess,
  env,
  listConnections,
  readCatalogCommand,
  readZenModelsCommand,
  sharedRoots,
  verifyConnectionCommand,
  mainMessagePreparation,
  resolveConnection,
  now = () => Date.now()
}) {
  const { contextFor } = mainMessagePreparation;
  let catalogRead = null;
  let catalogSnapshot = null;

  /** Zen's current model ids, or `zenUnread` when they could not be read; another failure fails the read. */
  async function readZen() {
    try {
      return { zenModelIds: await readZenModelsCommand(), zenReadAt: now(), zenUnread: false };
    } catch (error) {
      if (error?.code !== "vibe64_opencode_zen_catalog_unavailable") throw error;
      return { zenModelIds: null, zenReadAt: now(), zenUnread: true };
    }
  }

  async function readCatalog() {
    const current = catalogSnapshot && now() - catalogSnapshot.readAt < OPENCODE_CATALOG_CACHE_MS;
    if (current && !(catalogSnapshot.zenUnread && now() - catalogSnapshot.zenReadAt >= OPENCODE_ZEN_UNREAD_RETRY_MS)) {
      return catalogSnapshot;
    }
    if (catalogRead) {
      return catalogRead;
    }
    catalogRead = Promise.resolve().then(async () => {
      if (current) {
        // The providers and agents are current: only Zen's list, unread a minute ago, is read again.
        catalogSnapshot = { ...catalogSnapshot, ...await readZen() };
        return catalogSnapshot;
      }
      const roots = sharedRoots();
      // The managed process changes model defaults and output limits. Always
      // fingerprint the same credential-free catalogue used during connection setup.
      const [catalog, zen] = await Promise.all([
        readCatalogCommand({
          cacheRoot: roots.cacheRoot,
          command,
          createServerProcess,
          env,
          privateRoot: path.join(roots.root, `catalog-${randomUUID()}`),
          workdir: roots.workdir
        }),
        readZen()
      ]);
      catalogSnapshot = {
        agents: catalog.agents,
        providers: catalog.providers,
        readAt: now(),
        ...zen
      };
      return catalogSnapshot;
    });
    try {
      return await catalogRead;
    } finally {
      catalogRead = null;
    }
  }

  async function capabilities(input = {}, options = {}) {
    const listed = listConnections({
      engineId: VIBE64_ASSISTANT_ENGINE_IDS.OPENCODE,
      vibe64User: options.vibe64User || null
    });
    // The live catalogue starts a temporary `opencode serve`; a connected-only
    // read has nothing to offer without a connection, so it never starts one.
    if (toText(input.configuredOnly).toLowerCase() === "true" ||
        toText(input.connectedOnly).toLowerCase() === "true" && !openCodeHasConnection(await listed)) {
      return openCodeConfiguredAssistantCapabilities({ connections: await listed });
    }
    const [catalog, connections] = await Promise.all([readCatalog(), listed]);
    return openCodeAssistantCapabilities({
      agents: catalog.agents,
      connections,
      input,
      providers: catalog.providers,
      zenModelIds: catalog.zenModelIds,
      zenUnreadMessage: catalog.zenUnread ? OPENCODE_ZEN_UNREAD_MESSAGE : ""
    });
  }

  async function verifyConnection(input = {}) {
    if (toText(input.engineId) !== VIBE64_ASSISTANT_ENGINE_IDS.OPENCODE) {
      throw openCodeError(
        "vibe64_assistant_engine_invalid",
        "OpenCode connection verification requires the OpenCode engine.",
        { engineId: toText(input.engineId) },
        400
      );
    }
    const modelProviderId = toText(input.modelProviderId);
    const modelId = toText(input.modelId);
    const catalog = await readCatalog();
    const provider = (Array.isArray(catalog.providers?.all) ? catalog.providers.all : [])
      .find((candidate) => toText(candidate?.id) === modelProviderId);
    const providerModels = normalizeObject(provider?.models);
    const model = Object.hasOwn(providerModels, modelId) ? providerModels[modelId] : null;
    if (modelProviderId === "opencode" && catalog.zenUnread) {
      const unread = openCodeError(
        "vibe64_opencode_zen_catalog_unavailable",
        OPENCODE_ZEN_UNREAD_MESSAGE,
        { modelId, modelProviderId },
        503
      );
      unread.retryable = true;
      throw unread;
    }
    const currentZenModelIds = new Set(Array.isArray(catalog.zenModelIds)
      ? catalog.zenModelIds
      : []);
    const currentZenModel = modelProviderId === "opencode" && currentZenModelIds.has(modelId);
    if (
      !provider ||
      (modelProviderId === "opencode"
        ? !currentZenModel
        : !model || toText(model.status) === "deprecated")
    ) {
      throw openCodeError(
        "vibe64_assistant_catalog_stale",
        "The selected OpenCode provider model is no longer available. Refresh the provider catalogue and try again.",
        { modelId, modelProviderId },
        409
      );
    }
    const roots = sharedRoots();
    return verifyConnectionCommand({
      apiKey: String(input.apiKey || ""),
      cacheRoot: roots.cacheRoot,
      command,
      env,
      modelId,
      modelProviderId,
      privateRoot: path.join(roots.root, `verify-${randomUUID()}`),
      workdir: roots.workdir
    });
  }

  async function describeProvider(sessionId, options = {}) {
    const context = await contextFor(sessionId, options);
    const connection = requireOpenCodeConnection(await resolveConnection({
      engineId: VIBE64_ASSISTANT_ENGINE_IDS.OPENCODE,
      modelProviderId: context.selection.modelProviderId,
      sessionId: context.sessionId,
      vibe64User: options.vibe64User || null
    }), context.selection.modelProviderId);
    return {
      accountIdentitySignature: connection.fingerprint,
      providerId: VIBE64_ASSISTANT_ENGINE_IDS.OPENCODE,
      transportId: "opencode_server"
    };
  }

  return Object.freeze({
    capabilities,
    describeProvider,
    verifyConnection
  });
}

export { createOpenCodeConversationAccounts };
