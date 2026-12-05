import { vibe64ApiResponseError } from "@/lib/vibe64ApiResponses.js";

// Saves a blob as a file named fileName through a temporary blob link.
function saveBlobAsFile(blob, fileName) {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = fileName;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

// Attachments are fetched directly with the same cookie authentication and saved through a blob link: a refusal
// keeps the server's words in any of their shapes, and a successful answer that is not an attachment is refused.
async function downloadAttachment(url, fileName, fallbackMessage = "Download failed.") {
  // readable-check: allow no-raw-network - platform object: fetch for a file answer whose refusal words (errors[0], an error text or object, message) and Content-Disposition this code reads, which the HTTP client's file answer drops
  const response = await fetch(url, { credentials: "include" });
  if (!response.ok || !response.headers.get("content-disposition")?.startsWith("attachment;")) {
    throw new Error(vibe64ApiResponseError(await response.json().catch(() => ({})), fallbackMessage));
  }
  saveBlobAsFile(await response.blob(), fileName);
}

export { downloadAttachment, saveBlobAsFile };
