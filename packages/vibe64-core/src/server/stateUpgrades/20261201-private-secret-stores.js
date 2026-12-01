import { moveFormerStores } from "../privateStores.js";

// The stores that may hold secrets (AI connection keys, Development Env values, Colleague's transcripts, the state
// upgrades' backups and finished project archives) were below the state root, where every session, agent and Preview
// reads and writes as the editor's own account. Each moves into its own folder in the editor's private state by rename
// on the same filesystem (privateStores.js): the backups' folder and each finished bundle whole, the AI keys, Env values
// and Colleague transcripts gathered once into a fixed-name folder that is renamed into place whole. Nothing is read,
// hashed or copied, and no old copy is kept: the runner records this upgrade as begun before its first change, which
// every earlier release refuses, and an apply stopped part way is finished by the next. Its cost follows the stores'
// entries (one lstat and one rename each), never their size. The apply reuses its check's plan when nothing it read has
// changed. Nothing is changed in place, so no backup is needed. The editor's start does the same for a local
// installation whose ledger has every upgrade before this one.
export default {
  id: "20261201-private-secret-stores",
  async run({ systemRoot, apply, report, plan = null, backupRoot, privateStoresStep = async () => {} }) {
    const kept = apply && plan ? plan.take(backupRoot) : null;
    const { moved, planned } = await moveFormerStores(systemRoot, { apply, report, planned: kept?.planned ?? null,
      afterStep: privateStoresStep });
    if (!apply && plan) await plan.keep(backupRoot, { planned });
    if (apply) report("info", `${moved} item(s) moved into the editor's private state by rename; nothing was copied.`);
  }
};
