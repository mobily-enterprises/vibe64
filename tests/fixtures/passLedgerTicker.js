// A writer or reader of a pass's ledger in a process of its own, as each helper's `pass tick` and a restarted editor
// are. `tick <plan folder> <pass> <agent> <paths JSON>` prints "ready", waits for "go" on its input so every writer
// starts at once, then ticks the first half of its paths one append each (with the path `shared.js` every writer
// ticks) and the rest in one append. `read <plan folder> <pass>` prints the ledger as a new process folds it.
import { createInterface } from "node:readline";

import { appendPassTicks, readPassLedger } from "../../packages/vibe64-terminals/src/server/passLedger.js";

const [mode, planFolder, pass, agent, pathsJson] = process.argv.slice(2);

if (mode === "read") {
  const ledger = await readPassLedger(planFolder, pass);
  process.stdout.write(JSON.stringify({ ...ledger, files: [...ledger.files] }));
} else {
  const paths = JSON.parse(pathsJson);
  const input = createInterface({ input: process.stdin });
  const go = new Promise((resolve) => input.once("line", resolve));
  process.stdout.write("ready\n");
  await go;
  input.close();
  const tick = (file) => ({ path: file, at: new Date().toISOString(), agent, transcript: `${agent}.jsonl` });
  const half = Math.ceil(paths.length / 2);
  for (const file of [...paths.slice(0, half), "shared.js"]) await appendPassTicks(planFolder, pass, [tick(file)]);
  await appendPassTicks(planFolder, pass, paths.slice(half).map(tick));
}
