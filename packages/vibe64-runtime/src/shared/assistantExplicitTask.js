// The pass a person's message starts by itself: the Genesis task its sender
// named, "Deslop" alone, a typed UI pass or Master pass message, and the Senior purpose
// each such pass runs under. In a chat whose passes live in its plan (main
// chat's own requests) such a message adds the pass to the plan instead.

// "UI pass" alone, or with a scope after a colon, a dash, "on", "of" or "for".
const UI_PASS_MESSAGE = /^\s*ui[\s-]?pass(?:(?:\s*[:–—-]\s*|\s+(?:on|of|for)\s+)([^?]+?))?\s*[.!]?\s*$/iu;
const UI_PASS_CHANGES = /^(?:(?:the|this|my|your(?:\s+own)?)\s+)?(?:(?:current|last)\s+)?(?:task(?:['’]s)?\s+)?changes(?:\s+(?:the|this)\s+task\s+made|\s+for\s+the\s+current\s+task)?$/iu;
const UI_PASS_APP = /^(?:the\s+)?(?:whole|entire|full)\s+app(?:lication)?$/iu;

/**
 * What a typed UI pass message names: the changes the current task made (no
 * scope), the whole app, or a named section of the app.
 * @param {string} message
 * @returns {{ scope: "changes" | "whole" | "section", section?: string } | null} null for any other message
 */
function uiPassScope(message) {
  const match = UI_PASS_MESSAGE.exec(String(message || ""));
  if (!match) return null;
  const scope = (match[1] || "").trim().replace(/[.!]+$/u, "").trim();
  if (!scope || UI_PASS_CHANGES.test(scope)) return { scope: "changes" };
  if (UI_PASS_APP.test(scope)) return { scope: "whole" };
  return { scope: "section", section: scope };
}

/**
 * The request Genesis's ui-pass task receives for a typed UI pass message.
 * @param {string} message
 * @returns {string} the request, or "" for any other message
 */
function uiPassRequest(message) {
  const named = uiPassScope(message);
  if (!named) return "";
  if (named.scope === "changes") return "Run the UI pass on the changes the current task made.";
  if (named.scope === "whole") return "Run the UI pass on the whole app.";
  return `Run the UI pass on this section of the app: ${named.section}.`;
}

// A typed Master pass: "Master pass", "Run a Master pass", "/master-pass", optionally "on the whole app" (or "the full
// codebase"); nothing else, so a message that only mentions the Master pass, or master, is ordinary.
const MASTER_PASS_MESSAGE = /^\s*(?:\/master-pass|(?:(?:please\s+)?(?:run|start|do)\s+(?:a|the)\s+)?master[\s-]pass(?:\s+(?:(?:on|over)\s+)?(?:the\s+)?(whole\s+app|full\s+codebase))?)\s*[.!]?\s*$/iu;

/**
 * The run a typed Master pass message asks for: the whole app when it says so, otherwise since its last completed run
 * (the whole app when it has none), as the Passes list's Run defaults.
 * @param {string} message
 * @returns {"whole" | "since-last" | null} null for any other message
 */
function masterPassScope(message) {
  const match = MASTER_PASS_MESSAGE.exec(String(message || ""));
  if (!match) return null;
  return match[1] ? "whole" : "since-last";
}

// The purposes of the passes a person starts in their own Senior turn: Deslop and the UI pass have
// their own, and every other pass is a "pass" (admission accepts only a pass Genesis lists).
const ASSISTANT_TASK_PURPOSES = Object.freeze({ deslop: "deslop", "ui-pass": "ui_pass" });
const assistantTaskPurpose = (task) => !task ? "" : Object.hasOwn(ASSISTANT_TASK_PURPOSES, task) ? ASSISTANT_TASK_PURPOSES[task] : "pass";

/**
 * The pass a message starts explicitly: the Genesis task its sender named,
 * "Deslop" alone, a Master pass message or a UI pass message.
 */
function assistantExplicitTask(input = {}) {
  if (typeof input.genesisTask === "string" && input.genesisTask.trim()) return input.genesisTask.trim();
  if (/^\s*deslop[.!]?\s*$/iu.test(String(input.message || ""))) return "deslop";
  if (masterPassScope(input.message)) return "master-pass";
  return uiPassRequest(input.message) ? "ui-pass" : "";
}

export {
  ASSISTANT_TASK_PURPOSES,
  assistantExplicitTask,
  assistantTaskPurpose,
  masterPassScope,
  uiPassRequest,
  uiPassScope
};
