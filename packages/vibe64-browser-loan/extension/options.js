// The extension's settings: the always-allowed sites of each workspace this browser was lent to, each with Remove. A
// removed site asks again before the AI's next action on it for that workspace.
import { MESSAGE_TYPES } from "./protocol.js";

const chrome = globalThis.chrome;
const byId = (id) => document.getElementById(id);

// The worker's answer to one message, or null when it did not answer at all.
async function ask(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch {
    return null;
  }
}

// A failure is said where the list is and leaves the list as it was: an answer that did not come is not an empty list.
function showError(message) {
  byId("error").textContent = message;
  byId("error").hidden = !message;
}

function siteItem(workspace, site) {
  const item = document.createElement("li");
  const name = document.createElement("span");
  name.textContent = site;
  const remove = document.createElement("button");
  remove.type = "button";
  remove.textContent = "Remove";
  remove.setAttribute("aria-label", `Remove ${site} for ${workspace}`);
  remove.addEventListener("click", async () => {
    if (remove.disabled) return;
    remove.disabled = true;
    try {
      const response = await ask({ type: MESSAGE_TYPES.removeAllowedSite, workspace, origin: site });
      if (response?.ok === true && response.sites) render(response.sites);
      else showError(`Couldn't remove ${site} for ${workspace}, so it is still always allowed. Try again.`);
    } finally {
      remove.disabled = false;
    }
  });
  item.append(name, remove);
  return item;
}

// sites: { [workspace host]: origins }.
function render(sites) {
  showError("");
  const workspaces = Object.keys(sites).sort();
  byId("workspaces").replaceChildren(
    ...workspaces.map((workspace) => {
      const section = document.createElement("section");
      const heading = document.createElement("h2");
      heading.textContent = workspace;
      const list = document.createElement("ul");
      list.append(...sites[workspace].map((site) => siteItem(workspace, site)));
      section.append(heading, list);
      return section;
    })
  );
  byId("empty").hidden = workspaces.length > 0;
}

const response = await ask({ type: MESSAGE_TYPES.allowedSites });
if (response?.ok === true && response.sites) render(response.sites);
else showError("The always-allowed sites couldn't be read. Close this page and open it again.");
