function browserLocalStorage() {
  if (typeof window === "undefined" || !window.localStorage) {
    return null;
  }
  return window.localStorage;
}

function readLocalStorageJson(storageKey = "", fallback = null) {
  const key = String(storageKey || "");
  if (!key) {
    return fallback;
  }
  try {
    const value = browserLocalStorage()?.getItem(key);
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

function writeLocalStorageJson(storageKey = "", value = null) {
  const key = String(storageKey || "");
  const storage = browserLocalStorage();
  if (!key || !storage) {
    return;
  }
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // Browser storage can be unavailable in private or constrained contexts.
  }
}

// How many records of one family (one per session) a browser keeps.
const RECENT_LOCAL_STORAGE_RECORDS = 50;

// The family's records this browser kept before the family had an index: keys under `<family>:` with as many
// `:`-separated parts as the record being written, so the family's other keys (its index, or a per-project setting
// under the same prefix) are never taken for records.
function unindexedFamilyRecords(storage, family, recordKey) {
  const parts = recordKey.split(":").length;
  const records = [];
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (typeof key === "string" && key.startsWith(`${family}:`) && key !== `${family}:recent` && key.split(":").length === parts) {
        records.push(key);
      }
    }
  } catch {
    // Browser storage can be unavailable in private or constrained contexts.
  }
  return records;
}

/**
 * Writes one record of a family kept per session, or per anything else that comes and goes, and removes the family's
 * records written least recently beyond the last 50, so the family stays bounded by what is in use. The family's
 * index, under `<family>:recent`, lists its records' keys, the one written last at the end. The first write in a
 * browser with no index yet lists the records kept from before, as written least recently.
 * @param {string} family The prefix every record key of the family starts with.
 * @param {string} storageKey
 * @param {unknown} value
 */
function writeRecentLocalStorageJson(family = "", storageKey = "", value = null) {
  const key = String(storageKey || "");
  const storage = browserLocalStorage();
  if (!key || !storage) {
    return;
  }
  const indexKey = `${family}:recent`;
  const indexed = readLocalStorageJson(indexKey, null) ?? unindexedFamilyRecords(storage, family, key);
  writeLocalStorageJson(key, value);
  const recent = [...(Array.isArray(indexed) ? indexed.filter((item) => typeof item === "string" && item !== key) : []), key];
  for (const removed of recent.splice(0, Math.max(0, recent.length - RECENT_LOCAL_STORAGE_RECORDS))) {
    try {
      storage.removeItem(removed);
    } catch {
      // Browser storage can be unavailable in private or constrained contexts.
    }
  }
  writeLocalStorageJson(indexKey, recent);
}

function stableLocalStorageKeyPart(value = "") {
  const text = String(value || "");
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = (Math.imul(hash, 31) + text.charCodeAt(index)) >>> 0;
  }
  return hash.toString(36);
}

export {
  browserLocalStorage,
  readLocalStorageJson,
  stableLocalStorageKeyPart,
  writeLocalStorageJson,
  writeRecentLocalStorageJson
};
