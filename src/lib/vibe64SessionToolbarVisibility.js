const DEFAULT_VISIBLE_SESSION_LIMIT = 3;

function visibleVibe64ToolbarSessions({
  limit = DEFAULT_VISIBLE_SESSION_LIMIT,
  selectedSessionId = "",
  sessions = []
} = {}) {
  const items = Array.isArray(sessions) ? sessions : [];
  const boundedLimit = Math.max(0, Number(limit || 0));
  if (boundedLimit < 1 || items.length <= boundedLimit) {
    return items;
  }
  const selectedId = String(selectedSessionId || "").trim();
  const selectedIndex = items.findIndex((session) => session?.sessionId === selectedId);
  if (selectedIndex < 0 || selectedIndex < boundedLimit) {
    return items.slice(0, boundedLimit);
  }
  return [
    ...items.slice(0, Math.max(0, boundedLimit - 1)),
    items[selectedIndex]
  ];
}

// Session header actions after Save, highest priority first. Save is never
// listed: it always stays in the header. The last action moves into Session
// actions first when the header runs out of room.
const SESSION_HEADER_ACTION_PRIORITY = Object.freeze([
  "temporary-ai",
  "renew",
  "pin",
  "pull-request",
  "prepare-workspace"
]);

function splitVibe64SessionHeaderActions(available = [], slots = Infinity) {
  const ordered = SESSION_HEADER_ACTION_PRIORITY.filter((id) => available.includes(id));
  const count = Math.max(0, Math.floor(Number.isNaN(Number(slots)) ? 0 : Number(slots)));
  return { inline: ordered.slice(0, count), overflow: ordered.slice(count) };
}

/**
 * Which of the session header's status chips (messages waiting for approval, Need help, private values asked) and
 * actions stay in the header, and which move into Session actions, in `room` (the header's width after Save, in px).
 * Everything stays while everything fits at its full width. Otherwise Session actions takes one action's room; the
 * status chips stay whole, in the header's order, while each fits beside the session names at their smallest (each
 * cut to its first few letters), and the rest move into Session actions from the last; then the actions stay in
 * priority order while each fits beside the full names and the kept chips, as before. The names take what room is
 * left, each ending in an ellipsis where it must; the header's styles keep each tab at least as wide as its dot and
 * icons, so nothing runs past its edge or over its neighbour.
 * @param {{
 *   actionWidth: number,
 *   actions: string[],
 *   names: number,
 *   namesMinimum: number,
 *   room: number,
 *   statuses: { id: string, width: number }[]
 * }} layout `names` and `namesMinimum`: the name strip at full names and at its smallest; each status chip's full
 *   width
 */
function splitVibe64SessionHeader({ actionWidth, actions, names, namesMinimum, room, statuses }) {
  const full = statuses.reduce((total, status) => total + status.width, 0);
  if (room - names - full >= actions.length * actionWidth) {
    return {
      actions: splitVibe64SessionHeaderActions(actions, Infinity),
      statuses: { inline: statuses.map((status) => status.id), overflow: [] }
    };
  }
  const kept = [];
  let left = room - namesMinimum - actionWidth;
  for (const status of statuses) {
    if (status.width > left) break;
    kept.push(status);
    left -= status.width;
  }
  const keptWidth = kept.reduce((total, status) => total + status.width, 0);
  return {
    actions: splitVibe64SessionHeaderActions(actions, Math.floor((room - names - keptWidth - actionWidth) / actionWidth)),
    statuses: {
      inline: kept.map((status) => status.id),
      overflow: statuses.slice(kept.length).map((status) => status.id)
    }
  };
}

// Room the session name strip needs: each name chip at its full label width up
// to the chip's max-width, or with its label cut to `maxLabelWidth` (0: the
// chip's dot and icons alone), plus anything else in the strip, such as New
// session while it stays in the header.
function vibe64SessionNameStripWidth(elements = [], maxChipWidth = Infinity, maxLabelWidth = Infinity) {
  return [...elements].reduce((total, element) => {
    if (!element.classList?.contains("studio-ai-sessions__tab")) return total + element.offsetWidth + 6;
    const label = element.querySelector(".studio-ai-sessions__tab-label");
    const natural = element.offsetWidth - (label?.clientWidth || 0) + Math.min(label?.scrollWidth || 0, maxLabelWidth);
    return total + Math.min(natural, maxChipWidth) + 6;
  }, 0);
}

/**
 * A session header status chip's room with its whole label (`.studio-autopilot__status-label`), +2 for the gap after
 * it.
 * @param {HTMLElement} element
 */
function vibe64SessionHeaderStatusWidth(element) {
  const label = element.querySelector(".studio-autopilot__status-label");
  return element.offsetWidth - (label?.clientWidth || 0) + (label?.scrollWidth || 0) + 2;
}

export {
  DEFAULT_VISIBLE_SESSION_LIMIT,
  SESSION_HEADER_ACTION_PRIORITY,
  splitVibe64SessionHeader,
  splitVibe64SessionHeaderActions,
  vibe64SessionHeaderStatusWidth,
  vibe64SessionNameStripWidth,
  visibleVibe64ToolbarSessions
};
