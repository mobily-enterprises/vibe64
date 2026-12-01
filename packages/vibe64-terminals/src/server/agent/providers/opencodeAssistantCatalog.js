import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { CUSTOM_AI_PROVIDER_ID } from "@jskit-ai/assistant-core/shared/native-providers";

import {
  VIBE64_ASSISTANT_ENGINE_IDS,
  VIBE64_ASSISTANT_TRANSPORT_IDS
} from "@local/vibe64-runtime/shared";
import { normalizeObject, toText } from "@jskit-ai/kernel/shared/support/normalize";

const OPENCODE_CAPABILITY_PAGE_LIMIT = 25;
const OPENCODE_CAPABILITY_PAGE_LIMIT_MAXIMUM = 100;
const OPENCODE_ZEN_PROVIDER_ID = "opencode";
// Zen's free model is never offered, even to an account with a Zen key.
const RETIRED_ZEN_MODEL_ID = "big-pickle";

function modelTokenLimit(value) {
  const limit = Number(value);
  return Number.isSafeInteger(limit) ? limit : 0;
}

function pageLimit(value) {
  const parsed = Number.parseInt(String(value || ""), 10);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.min(parsed, OPENCODE_CAPABILITY_PAGE_LIMIT_MAXIMUM)
    : OPENCODE_CAPABILITY_PAGE_LIMIT;
}

function decodedCursor(value = "", kind = "providers", modelProviderId = "") {
  const cursor = toText(value);
  if (!cursor) {
    return 0;
  }
  try {
    const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      decoded?.kind !== kind ||
      toText(decoded?.modelProviderId) !== toText(modelProviderId) ||
      !Number.isSafeInteger(decoded?.offset) ||
      decoded.offset < 0
    ) {
      throw new Error("cursor mismatch");
    }
    return decoded.offset;
  } catch {
    throw new AppError(400, "The assistant catalog cursor is invalid for this request.", { code: "vibe64_assistant_catalog_cursor_invalid" });
  }
}

function encodedCursor(offset = 0, kind = "providers", modelProviderId = "") {
  return Buffer.from(JSON.stringify({
    kind,
    modelProviderId: toText(modelProviderId),
    offset
  })).toString("base64url");
}

function normalizedConnections(value = null) {
  const rows = Array.isArray(value) ? value : Array.isArray(value?.connections) ? value.connections : [];
  return rows
    .map((connection) => typeof connection === "string"
      ? {
          accessLabel: "",
          billingLabel: "",
          connected: true,
          defaultModelId: "",
          fingerprint: "",
          id: toText(connection),
          label: toText(connection),
          modelAccess: null,
          preferred: false,
          providerRevision: ""
        }
      : {
          accessLabel: toText(connection?.accessLabel),
          billingLabel: toText(connection?.billingLabel),
          connected: connection?.connected !== false,
          defaultModelId: toText(connection?.defaultModelId),
          fingerprint: toText(connection?.fingerprint),
          id: toText(connection?.modelProviderId || connection?.providerId || connection?.id),
          label: toText(connection?.productLabel || connection?.label),
          modelAccess: normalizeObject(connection?.modelAccess),
          preferred: connection?.preferred === true,
          providerRevision: toText(connection?.providerRevision)
        })
    .filter((connection) => connection.id);
}

function openCodeHasConnection(connections = []) {
  return normalizedConnections(connections).some((connection) => connection.connected);
}

/** A connected provider with only its saved default model, as a read that starts no OpenCode server lists it. */
function configuredProviderRow(connection) {
  return {
    apiKeyCompatible: true,
    connected: true,
    connectionMessage: "",
    connectionStatus: "connected",
    defaultModelId: connection.defaultModelId,
    definitionRevision: connection.providerRevision,
    description: [connection.billingLabel, connection.accessLabel].filter(Boolean).join(" · "),
    id: connection.id,
    label: connection.label || connection.id,
    modelAccess: connection.modelAccess,
    models: [{
      capabilities: {},
      description: "Saved default model",
      id: connection.defaultModelId,
      label: connection.defaultModelId,
      status: "available",
      variants: []
    }],
    preferred: connection.preferred
  };
}

function openCodeConfiguredAssistantCapabilities({ connections = [] } = {}) {
  const providers = normalizedConnections(connections)
    .filter((connection) => connection.connected && connection.defaultModelId)
    .sort((left, right) => Number(right.preferred) - Number(left.preferred) ||
      left.label.localeCompare(right.label) || left.id.localeCompare(right.id))
    .map(configuredProviderRow);
  const defaultProvider = providers[0] || null;
  const revision = `sha256:${createHash("sha256").update(JSON.stringify(
    normalizedConnections(connections).map((connection) => ({
      defaultModelId: connection.defaultModelId,
      fingerprint: connection.fingerprint,
      id: connection.id,
      modelAccess: connection.modelAccess,
      preferred: connection.preferred,
      providerRevision: connection.providerRevision
    }))
  )).digest("hex")}`;
  return {
    agents: [{
      description: "OpenCode coding agent",
      id: "build",
      label: "Build",
      mode: "primary"
    }],
    authentication: {
      management: "account-owner",
      modes: ["api-key"]
    },
    defaults: {
      agentId: defaultProvider ? "build" : "",
      modelId: defaultProvider?.defaultModelId || "",
      modelProviderId: defaultProvider?.id || "",
      variantId: ""
    },
    engineId: VIBE64_ASSISTANT_ENGINE_IDS.OPENCODE,
    health: {
      message: defaultProvider ? "" : "Connect an OpenCode AI before starting a session.",
      status: defaultProvider ? "ready" : "unavailable"
    },
    label: "OpenCode",
    modelProviders: providers,
    page: {
      cursor: "",
      hasMore: false,
      kind: "providers",
      limit: providers.length,
      nextCursor: "",
      search: "",
      total: providers.length
    },
    revision,
    transportId: VIBE64_ASSISTANT_TRANSPORT_IDS.OPENCODE_SERVER
  };
}

function modelVariants(model = {}) {
  return Object.keys(normalizeObject(model.variants))
    .filter(Boolean)
    .sort((left, right) => left.localeCompare(right))
    .map((id) => ({
      id,
      label: id.replaceAll("-", " ").replace(/^./u, (character) => character.toUpperCase())
    }));
}

function normalizedModel(model = {}) {
  const id = toText(model.id);
  const status = toText(model.status);
  return {
    capabilities: {
      attachment: model.capabilities?.attachment === true,
      contextWindow: modelTokenLimit(model.limit?.context),
      input: { ...normalizeObject(model.capabilities?.input) },
      maxOutputTokens: modelTokenLimit(model.limit?.output),
      output: { ...normalizeObject(model.capabilities?.output) },
      reasoning: model.capabilities?.reasoning === true,
      toolcall: model.capabilities?.toolcall === true
    },
    description: [toText(model.family), toText(model.release_date)].filter(Boolean).join(" · "),
    id,
    label: toText(model.name) || id,
    status: status === "deprecated" ? "unavailable" : "available",
    variants: modelVariants(model)
  };
}

function normalizedProvider(
  provider = {},
  connectionById = new Map(),
  defaultModelId = "",
  currentModelIds = null,
  unreadMessage = ""
) {
  const id = toText(provider.id);
  const connection = connectionById.get(id);
  const modelAccess = normalizeObject(connection?.modelAccess);
  const recommendedModelId = toText(modelAccess.recommendedModelId);
  const accessRestricted = ["recommended", "verified"].includes(toText(modelAccess.mode));
  const enabledModelIds = new Set((Array.isArray(modelAccess.enabledModelIds)
    ? modelAccess.enabledModelIds
    : []).map(toText).filter(Boolean));
  if (recommendedModelId) {
    enabledModelIds.add(recommendedModelId);
  }
  const upstreamModels = Object.values(normalizeObject(provider.models))
    .map(normalizedModel)
    .filter((model) => model.id && !(id === OPENCODE_ZEN_PROVIDER_ID && model.id === RETIRED_ZEN_MODEL_ID))
    .sort((left, right) => left.label.localeCompare(right.label) || left.id.localeCompare(right.id));
  const upstreamModelById = new Map(upstreamModels.map((model) => [model.id, model]));
  const currentModels = currentModelIds instanceof Set
    ? [...currentModelIds].filter((modelId) => !(id === OPENCODE_ZEN_PROVIDER_ID && modelId === RETIRED_ZEN_MODEL_ID))
        .map((modelId) => upstreamModelById.get(modelId) || normalizedModel({
          id: modelId,
          name: modelId,
          status: "active"
        }))
        .sort((left, right) => left.label.localeCompare(right.label) || left.id.localeCompare(right.id))
    : upstreamModels;
  // Zen's models, its current list unread: none can be chosen, and the provider's message says why.
  const models = currentModels.map((model) => (unreadMessage ? { ...model, status: "unavailable" } : model)).map((model) => (
    accessRestricted && !enabledModelIds.has(model.id) && model.status === "available"
      ? {
          ...model,
          lockMessage: toText(modelAccess.warning) || "This model needs additional provider access.",
          status: "locked"
        }
      : model
  ));
  const upstreamDefaultModelId = toText(defaultModelId);
  const configuredDefaultModelId = toText(connection?.defaultModelId);
  const requestedDefaultModelId = accessRestricted
    ? recommendedModelId
    : configuredDefaultModelId || upstreamDefaultModelId;
  const resolvedDefaultModelId = models.some((model) => (
    model.id === requestedDefaultModelId && model.status === "available"
  )) ? requestedDefaultModelId : "";
  const definitionDefaultModelId = upstreamModels.some((model) => (
    model.id === upstreamDefaultModelId && model.status === "available"
  )) ? upstreamDefaultModelId : "";
  const definitionRevision = `sha256:${createHash("sha256").update(JSON.stringify({
    apiKeyCompatible: provider.apiKeyCompatible === true,
    defaultModelId: definitionDefaultModelId,
    id,
    models: upstreamModels.map((model) => ({
      capabilities: model.capabilities,
      id: model.id,
      status: model.status,
      variants: model.variants.map((variant) => variant.id)
    }))
  })).digest("hex")}`;
  const stale = Boolean(
    connection &&
    id !== OPENCODE_ZEN_PROVIDER_ID &&
    connection.providerRevision !== definitionRevision
  );
  return {
    apiKeyCompatible: provider.apiKeyCompatible === true,
    connected: Boolean(connection) && !stale,
    connectionMessage: stale
      ? "This provider changed since its key was confirmed. Reconfirm the connection before use."
      : unreadMessage,
    connectionStatus: stale ? "reconfirmation-required" : connection ? "connected" : "disconnected",
    defaultModelId: resolvedDefaultModelId,
    definitionRevision,
    description: "OpenCode provider",
    id,
    label: toText(provider.name) || id,
    modelAccess,
    models,
    preferred: connection?.preferred === true
  };
}

function normalizedAgent(agent = {}) {
  const mode = toText(agent.mode);
  if (agent.hidden === true || !["all", "primary"].includes(mode)) {
    return null;
  }
  return {
    description: toText(agent.description),
    id: toText(agent.name),
    label: toText(agent.name).replaceAll("-", " ").replace(/^./u, (character) => character.toUpperCase()),
    mode,
    modelId: toText(agent.model?.modelID),
    modelProviderId: toText(agent.model?.providerID),
    variantId: toText(agent.variant)
  };
}

function searchable(value = "", search = "") {
  return !search || String(value || "").toLocaleLowerCase().includes(search);
}

function openCodeAssistantCapabilities({
  agents: agentRows = [],
  connections = [],
  input = {},
  providers: providerResult,
  zenModelIds,
  zenUnreadMessage = ""
} = {}) {
  const normalizedConnectionRows = normalizedConnections(connections);
  const connectionById = new Map(normalizedConnectionRows.map((connection) => [connection.id, connection]));
  const currentZenModelIds = Array.isArray(zenModelIds)
    ? new Set(zenModelIds.map(toText).filter(Boolean))
    : null;
  const providers = (Array.isArray(providerResult?.all) ? providerResult.all : [])
    .map((provider) => normalizedProvider(
      provider,
      connectionById,
      providerResult?.default?.[toText(provider?.id)],
      toText(provider?.id) === "opencode" ? currentZenModelIds : null,
      toText(provider?.id) === "opencode" ? toText(zenUnreadMessage) : ""
    ))
    .filter((provider) => provider.id && provider.id !== CUSTOM_AI_PROVIDER_ID)
    .sort((left, right) => left.label.localeCompare(right.label) || left.id.localeCompare(right.id));
  // OpenCode's catalogue never lists the owner's own model server; its saved
  // connection names the one model, after every catalogue provider.
  const custom = normalizedConnectionRows.find((connection) =>
    connection.id === CUSTOM_AI_PROVIDER_ID && connection.connected && connection.defaultModelId);
  if (custom) providers.push(configuredProviderRow(custom));
  const agents = (Array.isArray(agentRows) ? agentRows : [])
    .map(normalizedAgent)
    .filter(Boolean)
    .sort((left, right) => left.label.localeCompare(right.label) || left.id.localeCompare(right.id));
  const requestedProviderId = toText(input.modelProviderId);
  const connectedOnly = toText(input.connectedOnly).toLowerCase() === "true";
  const search = toText(input.search).toLocaleLowerCase();
  const kind = requestedProviderId ? "models" : "providers";
  const limit = pageLimit(input.limit);
  const offset = decodedCursor(input.cursor, kind, requestedProviderId);
  const defaultProvider = providers.find((provider) => provider.connected && provider.preferred) ||
    providers.find((provider) => provider.connected) || null;
  const upstreamDefaultModelId = toText(defaultProvider?.defaultModelId);
  const defaultModel = defaultProvider?.models.find((model) => (
    model.id === upstreamDefaultModelId && model.status === "available"
  )) || defaultProvider?.models.find((model) => model.status === "available") || null;
  const defaultAgent = agents.find((agent) => (
    (!agent.modelProviderId || agent.modelProviderId === defaultProvider?.id) &&
    (!agent.modelId || agent.modelId === defaultModel?.id)
  )) || null;
  const selectableProviders = connectedOnly
    ? providers.filter((provider) => provider.connected)
    : providers;
  const hasConnectedProvider = providers.some((provider) => provider.connected);

  let pageProviders;
  let total;
  if (requestedProviderId) {
    const provider = selectableProviders.find((candidate) => candidate.id === requestedProviderId);
    const requestedModelId = toText(input.modelId);
    const filteredModels = (provider?.models || []).filter((model) => (
      (!requestedModelId || model.id === requestedModelId) &&
      searchable(`${model.label}\n${model.id}\n${model.description}`, search)
    ));
    total = filteredModels.length;
    pageProviders = provider ? [{
      ...provider,
      models: filteredModels.slice(offset, offset + limit)
    }] : [];
  } else {
    const filteredProviders = selectableProviders.filter((provider) => searchable(
      `${provider.label}\n${provider.id}\n${provider.description}`,
      search
    ));
    total = filteredProviders.length;
    pageProviders = filteredProviders.slice(offset, offset + limit).map((provider) => ({
      ...provider,
      models: provider.id === defaultProvider?.id ? provider.models.slice(0, limit) : []
    }));
  }

  const revisionSource = {
    agents,
    connections: normalizedConnectionRows
      .map((connection) => JSON.stringify({
        fingerprint: connection.fingerprint,
        id: connection.id,
        modelAccess: connection.modelAccess,
        preferred: connection.preferred,
        providerRevision: connection.providerRevision
      }))
      .sort(),
    providers: providers.map((provider) => ({
      apiKeyCompatible: provider.apiKeyCompatible,
      defaultModelId: provider.defaultModelId,
      id: provider.id,
      models: provider.models.map((model) => ({
        capabilities: model.capabilities,
        id: model.id,
        status: model.status,
        variants: model.variants.map((variant) => variant.id)
      }))
    }))
  };
  const revision = `sha256:${createHash("sha256").update(JSON.stringify(revisionSource)).digest("hex")}`;
  const nextOffset = offset + pageProviders.reduce((count, provider) => (
    count + (kind === "models" ? provider.models.length : 1)
  ), 0);
  const hasMore = nextOffset < total;
  return {
    agents,
    authentication: {
      management: "account-owner",
      modes: ["api-key"]
    },
    defaults: {
      agentId: defaultAgent?.id || "",
      modelId: defaultModel?.id || "",
      modelProviderId: defaultProvider?.id || "",
      variantId: defaultAgent?.variantId || ""
    },
    engineId: VIBE64_ASSISTANT_ENGINE_IDS.OPENCODE,
    health: {
      message: hasConnectedProvider
        ? ""
        : "Connect an API-key provider before starting an OpenCode session.",
      status: hasConnectedProvider ? "ready" : "unavailable"
    },
    label: "OpenCode",
    modelProviders: pageProviders,
    page: {
      cursor: toText(input.cursor),
      hasMore,
      kind,
      limit,
      nextCursor: hasMore ? encodedCursor(nextOffset, kind, requestedProviderId) : "",
      search: toText(input.search),
      total
    },
    revision,
    transportId: VIBE64_ASSISTANT_TRANSPORT_IDS.OPENCODE_SERVER
  };
}

export {
  openCodeAssistantCapabilities,
  openCodeConfiguredAssistantCapabilities,
  openCodeHasConnection
};
