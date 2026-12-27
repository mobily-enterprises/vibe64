import { readVoiceCatalogue } from "@jskit-ai/assistant-voice/server";

/** @typedef {import("@jskit-ai/kernel/server/types").ActionCatalogue} ActionCatalogue */
/** @typedef {import("./types.js").VoiceProxyConfig} VoiceProxyConfig */

/**
 * The voices whose id, label or language hold every word of the search, or all of them without one.
 * @param {{ voices?: unknown }} catalogue
 * @param {string} [search]
 */
function voicesMatching(catalogue, search = "") {
  const words = search.toLowerCase().split(/\s+/u).filter(Boolean);
  if (!words.length || !Array.isArray(catalogue?.voices)) return catalogue;
  const voices = catalogue.voices.filter((voice) => {
    const text = ["id", "label", "language"].map((key) => typeof voice?.[key] === "string" ? voice[key] : "").join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  });
  return { ...catalogue, voices };
}

/**
 * The voice capability: the speech service's voice catalogue, read for Colleague.
 * @param {object} dependencies
 * @param {ActionCatalogue} dependencies.actionCatalogue
 * @param {VoiceProxyConfig} dependencies.proxyConfig
 */
function createVoice({ actionCatalogue, proxyConfig }) {
  /**
   * The installed voices, once the Colleague read has authorized the original request afresh. Its contributor
   * rejects a resolved grant carried over from the catalogue action, so the grant is left out. A search keeps the voices
   * whose id, label or language hold each of its words.
   * @param {object} context
   * @param {{ search?: string }} [input]
   */
  async function readCatalogueForColleague(context, { search } = {}) {
    const recheckContext = { ...context };
    delete recheckContext.vibe64Action;
    await actionCatalogue.execute({
      actionId: "vibe64.colleague.state.read",
      input: {},
      context: recheckContext
    });
    return voicesMatching(await readVoiceCatalogue(proxyConfig), search);
  }

  return Object.freeze({
    readCatalogueForColleague
  });
}

export { createVoice };
