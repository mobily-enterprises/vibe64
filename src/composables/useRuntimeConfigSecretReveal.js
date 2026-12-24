import { ref } from "vue";

// A secret is named by its key, or by the record that holds it.
function runtimeConfigSecretKey(value = {}) {
  return String(typeof value === "string" ? value : value.key || "").trim();
}

/**
 * Reveals and hides an Env value's secret; revealValue() reads it from the owner-only reveal action, and null or
 * undefined means nothing to reveal. clearRevealedSecrets() also drops a reveal still being read, whose answer
 * belongs to the Env shown before it (another project or session, or the values before a reload): its read is told
 * so through isLeft(), and its answer or failure is dropped. The reveal action reads one secret at a time, so a reveal
 * pressed after a clear waits for the read the clear left, then reads its own.
 * @param {{
 *   revealValue: (key: string, record: string | { key?: string }, read: { isLeft: () => boolean }) => Promise<unknown>
 * }} options
 */
function useRuntimeConfigSecretReveal({ revealValue }) {
  const revealedSecrets = ref({});
  const secretRevealBusyKey = ref("");
  // Counts the clears: a reveal keeps its answer only when none came while it was read.
  let clears = 0;
  // The read in flight, which a clear leaves running until it settles.
  let reading = null;

  async function revealSecret(record = {}) {
    const key = runtimeConfigSecretKey(record);
    if (!key || secretRevealBusyKey.value) {
      return false;
    }
    const clearsAtStart = clears;
    const isLeft = () => clears !== clearsAtStart;
    secretRevealBusyKey.value = key;
    try {
      while (reading) {
        await reading.then(() => {}, () => {});
      }
      if (isLeft()) {
        return false;
      }
      const read = Promise.resolve(revealValue(key, record, { isLeft }));
      reading = read;
      let value;
      try {
        value = await read;
      } catch (error) {
        if (isLeft()) return false;
        throw error;
      } finally {
        if (reading === read) reading = null;
      }
      if (value === undefined || value === null || isLeft()) {
        return false;
      }
      revealedSecrets.value = {
        ...revealedSecrets.value,
        [key]: String(value)
      };
      return true;
    } finally {
      if (!isLeft()) secretRevealBusyKey.value = "";
    }
  }

  function hideSecret(record = {}) {
    const key = runtimeConfigSecretKey(record);
    if (!key || !Object.hasOwn(revealedSecrets.value, key)) {
      return false;
    }
    const next = { ...revealedSecrets.value };
    delete next[key];
    revealedSecrets.value = next;
    return true;
  }

  function clearRevealedSecrets() {
    clears += 1;
    revealedSecrets.value = {};
    secretRevealBusyKey.value = "";
  }

  return {
    clearRevealedSecrets,
    hideSecret,
    revealedSecrets,
    revealSecret,
    secretRevealBusyKey
  };
}

export {
  useRuntimeConfigSecretReveal
};
