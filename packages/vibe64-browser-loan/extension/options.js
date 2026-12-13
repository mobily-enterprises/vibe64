// The extension's settings: the always-allowed sites of each workspace this browser was lent to, each with Remove. A
// removed site asks again before the AI's next action on it for that workspace.
import { MESSAGE_TYPES } from "./protocol.js";

const chrome = globalThis.chrome;
const byId = (id) => document.getElementById(id);

function siteItem(workspace, site) {
  const item = document.createElement("li");
  const name = document.createElement("span");
  name.textContent = site;
  const remove = document.createElement("button");
  remove.type = "button";
  remove.textContent = "Remove";
  remove.setAttribute("aria-label", `Remove ${site} for ${workspace}`);
  remove.addEventListener("click", async () => {
    const response = await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.removeAllowedSite, workspace, origin: site });
    render(response?.sites || {});
  });
  item.append(name, remove);
  return item;
}

// sites: { [workspace host]: origins }.
function render(sites) {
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

const response = await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.allowedSites });
render(response?.sites || {});
