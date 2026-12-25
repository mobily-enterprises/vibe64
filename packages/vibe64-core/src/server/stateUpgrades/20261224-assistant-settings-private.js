import { moveRecordsIntoPrivateState } from "../privateStores.js";

// The workspace's assistant settings (assistant-settings.json, the Colleague name the owner sets for everyone) and each
// person's assistant preferences (assistant-preferences/<person>/<target>.json: voice, avatar, read aloud). Until this
// release a host kept them below the state root, where every session's AI, its commands and its Preview write as the
// editor's own account, so any session could rename Colleague for everyone, change another person's voice, or make every
// read fail with an invalid file. Since this release the host keeps them in the editor's private state, and here the file
// and the folder an earlier release left move there as they are, each by one rename, never by copy (privateStores.js,
// moveRecordsIntoPrivateState). Nothing is read or changed in place, so no backup is needed.
export default {
  id: "20261224-assistant-settings-private",
  async run({ systemRoot, apply, report }) {
    await moveRecordsIntoPrivateState(systemRoot, { apply, report, async collect({ take, takeFolder }) {
      await take("assistant-settings.json", "assistant-settings.json");
      await takeFolder("assistant-preferences", "assistant-preferences");
    } });
  }
};
