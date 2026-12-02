#!/usr/bin/env node
// The engine units proof's stand-in for mobilynet's command line tool, `mn` (README.md beside this file), installed
// as `mn` on the PATH a session's commands get. It does what a session's `mn whoami` does with the keys a host lends
// the workspace: it reads the account's own mn settings, `${XDG_CONFIG_HOME:-$HOME/.config}/mn/config`, whose
// `MN_API_KEY=` lines are its keys and whose `MN_API_URL=` line is the API it asks (the proof's stand-in mobilynet),
// and asks `GET /v1/whoami` with each key, printing what each names. It exits 0 only when every key was answered.

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const [command] = process.argv.slice(2);
if (command !== "whoami") {
  process.stderr.write("mn (the engine units proof's stand-in) answers only `mn whoami`.\n");
  process.exit(2);
}
const home = process.env.HOME || os.homedir();
const configPath = path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "mn", "config");
let config;
try {
  config = readFileSync(configPath, "utf8");
} catch (error) {
  process.stderr.write(`mn: no keys: ${configPath} cannot be read (${error.code || error.message}). Run mn login.\n`);
  process.exit(1);
}
const url = /^MN_API_URL=(\S+)$/mu.exec(config)?.[1] || "";
const keys = [...config.matchAll(/^MN_API_KEY=(\S+)$/gmu)].map((match) => match[1]);
if (!url || keys.length === 0) {
  process.stderr.write(`mn: ${configPath} names no API and key.\n`);
  process.exit(1);
}
let failed = false;
for (const key of keys) {
  try {
    const response = await fetch(new URL("/v1/whoami", url), { headers: { authorization: `Bearer ${key}` } });
    const body = await response.json();
    if (!response.ok) {
      failed = true;
      process.stdout.write(`key ${key.slice(0, 8)}…: ${response.status} ${body?.error?.code || ""}\n`);
      continue;
    }
    process.stdout.write(`key ${body.key?.name || body.key?.id}: project ${body.project?.id || "(organisation)"}, ` +
      `organisation ${body.organisation?.id}, scopes ${(body.key?.scopes || []).join(" ")}\n`);
  } catch (error) {
    failed = true;
    process.stdout.write(`key ${key.slice(0, 8)}…: ${error.message}\n`);
  }
}
process.exit(failed ? 1 : 0);
