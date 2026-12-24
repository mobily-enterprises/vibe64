import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

function terminalErrorCode(source = {}) {
  if (!source || typeof source !== "object") {
    return "";
  }
  return normalizeText(source.code || source.errors?.[0]?.code || source.cause?.code);
}

function terminalErrorText(source = {}) {
  if (!source || typeof source !== "object") {
    return normalizeText(source);
  }
  return normalizeText(
    source.error ||
    source.message ||
    source.errors?.[0]?.message ||
    source.cause?.message
  );
}

function terminalSessionMissingError(message = "") {
  return /terminal session not found/iu.test(String(message || ""));
}

function vibe64TerminalErrorMessage(source = {}, fallback = "Terminal action failed.") {
  // The GitHub refusals the server sends: its own message, or what to do when it has none.
  const code = terminalErrorCode(source);
  if (code === "vibe64_github_reconnect_required" || code === "vibe64_user_required") {
    return terminalErrorText(source) || "Connect GitHub before using this terminal.";
  }
  return terminalErrorText(source) || fallback;
}

export {
  terminalErrorCode,
  terminalErrorText,
  terminalSessionMissingError,
  vibe64TerminalErrorMessage
};
