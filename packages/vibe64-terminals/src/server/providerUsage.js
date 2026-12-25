import { curatedCodexProvider } from "@local/vibe64-core/shared/curatedCodexProviders";
import { vibe64AssistantSelectionFromMetadata } from "@local/vibe64-runtime/shared";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";

/** @typedef {import("./types.js").ResolveAssistantConnection} ResolveAssistantConnection */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

const PROVIDERS = {
  deepseek: {
    url: "https://api.deepseek.com/user/balance",
    managementUrl: "https://platform.deepseek.com/top_up"
  },
  zai: {
    url: "https://api.z.ai/api/biz/account/query-customer-account-report",
    managementUrl: "https://z.ai/manage-apikey/billing"
  },
  "zai-coding-plan": {
    url: "https://api.z.ai/api/monitor/usage/quota/limit",
    managementUrl: "https://z.ai/subscribe"
  }
};

function normalizeUsage(providerId, value) {
  if (providerId === "zai") {
    // The console endpoint can return authentication errors under HTTP 200.
    const amount = value?.data?.balance;
    const valid = value?.success === true && !(Number(value.code) >= 400) &&
      (typeof amount === "number" || (typeof amount === "string" && /^-?\d+(?:\.\d+)?$/u.test(amount))) &&
      Number.isFinite(Number(amount));
    const balances = valid ? [{ currency: "USD", amount: String(amount) }] : [];
    return { status: balances.length ? "available" : "unavailable", kind: "balance", balances, windows: [] };
  }
  if (providerId === "deepseek") {
    const balances = (Array.isArray(value?.balance_infos) ? value.balance_infos : []).flatMap((balance) => {
      if (
        !["USD", "CNY"].includes(balance?.currency) || typeof balance.total_balance !== "string" ||
        !/^-?\d+(?:\.\d+)?$/u.test(balance.total_balance) || !Number.isFinite(Number(balance.total_balance))
      ) return [];
      return [{ currency: balance.currency, amount: balance.total_balance }];
    });
    return { status: balances.length ? "available" : "unavailable", kind: "balance", balances, windows: [] };
  }
  const limits = value?.success !== false && Array.isArray(value?.data?.limits) ? value.data.limits : [];
  const windows = limits.flatMap((limit, index) => {
    if (
      !["TOKENS_LIMIT", "CREDIT_LIMIT"].includes(limit?.type) || !Number.isFinite(limit.percentage) ||
      limit.percentage < 0 || limit.percentage > 100
    ) return [];
    let windowDurationMins = null;
    if (limit.unit === 3 && limit.number === 5) windowDurationMins = 300;
    else if (limit.unit === 6 && limit.number === 1) windowDurationMins = 10080;
    const resetsAt = Number.isSafeInteger(limit.nextResetTime) && limit.nextResetTime > 0
      ? limit.nextResetTime / 1000 : null;
    return [{ id: String(index), remainingPercent: 100 - limit.percentage, windowDurationMins, resetsAt }];
  });
  return { status: windows.length ? "available" : "unavailable", kind: "quota", windows };
}

// A provider's balance or quota is its key's account, the same for every session of that key, and changes only as the
// key spends it: one read serves them all, and one key's reads begin at least READ_EVERY_MS apart. A turn's start or end
// sooner after the last read asks for one more read once that time is up, however many sessions' turns asked, so the
// reading after the last turn is read within READ_EVERY_MS of it; each session that asked hears of the read after its ask.
const READ_EVERY_MS = 30_000;

/**
 * Account snapshots are optional and memory-only. Turn execution never awaits a
 * balance request, and the HTTP read never makes an upstream request of its own.
 * @param {object} dependencies
 * @param {RuntimeLogger} dependencies.logger
 * @param {ResolveAssistantConnection} dependencies.resolveConnection
 * @param {typeof fetch} [dependencies.fetchImpl]
 * @param {number} [dependencies.readEveryMs] how long one key's reads begin apart at least (READ_EVERY_MS; a test's own)
 */
function createProviderUsage({ resolveConnection, logger, fetchImpl = fetch, readEveryMs = READ_EVERY_MS }) {
  const accounts = new Map();
  const turns = new Map();
  /**
   * Each account's reads, by its store and provider (accountKey): the key they read with, when the last began, the read
   * going on, the wait for the next, whether one more is asked, and the sessions to tell of the next.
   * @type {Map<string, { apiKey: string, selection: object, startedAt: number, pending: Promise<void> | null, timer: ReturnType<typeof setTimeout> | null, again: boolean, listeners: Map<string, { sessionId: string, onUpdated?: () => unknown }> }>}
   */
  const readers = new Map();

  function accountKey(selection) {
    return `${selection.engineId === "opencode" ? "opencode" : "native"}:${selection.modelProviderId}`;
  }

  /**
   * The provider's answer for a key, normalized; unavailable when it fails. `transient` says the failure may pass (a
   * timeout, a dropped connection, a busy or failing provider), unlike a key the provider refused.
   */
  async function usageOf(selection, apiKey) {
    const provider = PROVIDERS[selection.modelProviderId];
    let usage = { status: "unavailable", windows: [] };
    let transient = false;
    try {
      const response = await fetchImpl(provider.url, {
        headers: {
          Authorization: selection.modelProviderId === "zai-coding-plan" ? apiKey : `Bearer ${apiKey}`,
          Accept: "application/json"
        },
        redirect: "error",
        signal: AbortSignal.timeout(5_000)
      });
      if (response.ok) usage = normalizeUsage(selection.modelProviderId, await response.json());
      else transient = ![401, 403].includes(response.status);
    } catch {
      /* Usage is informational; failures never affect a turn. */
      transient = true;
    }
    return {
      ...usage,
      transient,
      checkedAt: Date.now(),
      providerLabel: curatedCodexProvider(selection.modelProviderId)?.shortLabel,
      managementUrl: provider.managementUrl
    };
  }

  /** Tells a session of a read, its own failure logged, never thrown. */
  function tell({ sessionId, onUpdated }) {
    if (!onUpdated) return;
    void Promise.resolve().then(onUpdated).catch((error) => logOperationalEvent(logger, "warn", {
      component: "vibe64.provider_usage",
      event: "vibe64.provider_usage.refresh_failed",
      sessionId,
      code: error?.code,
      error: error?.message
    }, "Provider usage could not be refreshed; the next turn refreshes it."));
  }

  /** Reads an account now, for the sessions that asked before; one asked meanwhile waits for READ_EVERY_MS to pass. */
  function readNow(key, reader) {
    reader.timer = null;
    reader.again = false;
    reader.startedAt = Date.now();
    const listeners = [...reader.listeners.values()];
    reader.listeners.clear();
    reader.pending = usageOf(reader.selection, reader.apiKey).then(({ transient, ...usage }) => {
      // A replaced key's read is let go: only its own key's reads replace a snapshot.
      if (readers.get(key) !== reader) return;
      // A read that failed for a moment never wipes the last good balance or quota of the same key: it stays, with the
      // time it was read (checkedAt), until a read succeeds or the provider refuses the key.
      const previous = accounts.get(key);
      const kept = transient && previous?.apiKey === reader.apiKey && previous.usage?.status === "available";
      if (!kept) accounts.set(key, { apiKey: reader.apiKey, usage });
      for (const listener of listeners) tell(listener);
    }).finally(() => {
      reader.pending = null;
      if (readers.get(key) === reader && reader.again) later(key, reader);
    });
  }

  /** The account's next read, once READ_EVERY_MS has passed since the last began. */
  function later(key, reader) {
    if (reader.timer || reader.pending) return;
    reader.timer = setTimeout(() => readNow(key, reader), Math.max(0, reader.startedAt + readEveryMs - Date.now()));
    reader.timer.unref();
  }

  /**
   * A session's turn boundary asks for its account's reading: read now when none was begun within READ_EVERY_MS of its
   * key, otherwise once that time is up, one read for every ask meanwhile. A replaced key starts its own reads.
   */
  async function refresh(selection, listener) {
    const key = accountKey(selection);
    const apiKey = (await resolveConnection(selection))?.apiKey;
    if (!apiKey) return tell(listener);
    let reader = readers.get(key);
    if (reader?.apiKey !== apiKey) {
      if (reader?.timer) clearTimeout(reader.timer);
      reader = { apiKey, selection, startedAt: -Infinity, pending: null, timer: null, again: false, listeners: new Map() };
      readers.set(key, reader);
    }
    reader.selection = selection;
    reader.listeners.set(listener.key, listener);
    if (!reader.pending && !reader.timer && Date.now() - reader.startedAt >= readEveryMs) return readNow(key, reader);
    reader.again = true;
    later(key, reader);
  }

  async function read(selection) {
    if (!Object.hasOwn(PROVIDERS, selection?.modelProviderId)) return null;
    try {
      const connection = await resolveConnection(selection);
      const cached = accounts.get(accountKey(selection));
      const usage = connection?.apiKey && cached?.apiKey === connection.apiKey
        ? cached.usage : { status: "unavailable", windows: [] };
      return { ...usage, engineId: selection.engineId, modelProviderId: selection.modelProviderId };
    } catch {
      return { status: "unavailable", windows: [] };
    }
  }

  function observe(scope, sessionId, event, onUpdated) {
    try {
      const run = event.payload?.agentRun;
      const selection = event.session
        ? vibe64AssistantSelectionFromMetadata(event.session.metadata, { required: false })
        : { engineId: run?.engineId, modelProviderId: run?.modelProviderId };
      if (
        !Object.hasOwn(PROVIDERS, selection?.modelProviderId) ||
        !["codex", "claude", "opencode"].includes(selection.engineId) || typeof run?.active !== "boolean"
      ) return;
      const turnId = run.outerTurnId || run.providerTurnId;
      if (!turnId) return;
      const key = `${scope}:${sessionId}`;
      const stage = `${selection.engineId}:${selection.modelProviderId}:${turnId}:${run.active}`;
      if (turns.get(key) === stage) return;
      turns.set(key, stage);
      const listener = { key, sessionId, onUpdated };
      void refresh(selection, listener).catch(() => tell(listener));
    } catch { /* Optional observation must not interrupt lifecycle publication. */ }
  }

  function forget(scope, sessionId) {
    const key = `${scope}:${sessionId}`;
    turns.delete(key);
    for (const reader of readers.values()) reader.listeners.delete(key);
  }

  return Object.freeze({
    read,
    observe,
    forget
  });
}

export { createProviderUsage };
