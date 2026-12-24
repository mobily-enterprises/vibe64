import { ref, toValue } from "vue";
import { saveBlobAsFile } from "@/lib/vibe64AttachmentDownload.js";

/**
 * Saves an environment's .env file, whose text readContent() fetches from the owner-only download action; null or
 * undefined means no file (a stale or refused request). A failure stays in downloadError until the next attempt.
 * @param {{
 *   fileName: import("vue").MaybeRefOrGetter<string>,
 *   readContent: () => Promise<string | null | undefined>
 * }} options
 */
function useRuntimeConfigDotenvDownload({ fileName, readContent }) {
  const downloadBusy = ref(false);
  const downloadError = ref("");

  async function downloadDotenv() {
    if (downloadBusy.value) {
      return false;
    }
    downloadBusy.value = true;
    downloadError.value = "";
    // Named before the read: the text belongs to the project and environment asked for, even if the page moves on.
    const name = String(toValue(fileName));
    try {
      const content = await readContent();
      if (typeof content !== "string") {
        return false;
      }
      saveBlobAsFile(new Blob([content], { type: "text/plain;charset=utf-8" }), name);
      return true;
    } catch (error) {
      downloadError.value = String(error?.message || "The .env file could not be downloaded.");
      return false;
    } finally {
      downloadBusy.value = false;
    }
  }

  return {
    downloadBusy,
    downloadDotenv,
    downloadError
  };
}

export {
  useRuntimeConfigDotenvDownload
};
