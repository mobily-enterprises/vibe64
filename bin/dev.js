#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import {
  LOCALHOST_CHECK_BYPASS_ENV,
  assertLocalhostCheckBypassAllowed,
  isLocalhostCheckBypassEnabled,
  launchHostArg,
  stripLocalhostCheckBypassArgs
} from "@local/vibe64-core/server/localhostCheckBypass";

import { fileURLToPath } from "node:url";
import { runSourceDevelopment, sourceDevelopmentSelected } from "../tooling/development/run.mjs";

if (sourceDevelopmentSelected()) {
  process.exitCode = await runSourceDevelopment({
    publicRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
    command: process.execPath, args: ["bin/dev.js", ...process.argv.slice(2)], watch: true
  });
} else {
  const require = createRequire(import.meta.url);
  const viteBin = path.join(path.dirname(require.resolve("vite/package.json")), "bin", "vite.js");
  const rawArgs = process.argv.slice(2);
  const env = {
    ...process.env,
    // A development launch, unless its environment already names one (a session's, a test run's).
    APP_ENV: String(process.env.APP_ENV || "").trim() || "development"
  };
  const bypassLocalhostCheck = isLocalhostCheckBypassEnabled({ argv: rawArgs, env });
  const viteArgs = stripLocalhostCheckBypassArgs(rawArgs);

  if (bypassLocalhostCheck) {
    assertLocalhostCheckBypassAllowed({ host: launchHostArg(viteArgs) });
    env[LOCALHOST_CHECK_BYPASS_ENV] = "1";
  }

  const child = spawn(process.execPath, [viteBin, ...viteArgs], {
    env,
    stdio: "inherit"
  });

  let forwardedSignal = false;

  function forwardSignal(signal) {
    if (forwardedSignal) {
      return;
    }
    forwardedSignal = true;
    child.kill(signal);
  }

  const forwardSigint = () => forwardSignal("SIGINT");
  const forwardSigterm = () => forwardSignal("SIGTERM");
  process.once("SIGINT", forwardSigint);
  process.once("SIGTERM", forwardSigterm);

  child.on("exit", (code, signal) => {
    if (signal) {
      // End as Vite ended: with the forwarding handlers still listening, the signal would run them instead.
      process.off("SIGINT", forwardSigint);
      process.off("SIGTERM", forwardSigterm);
      process.kill(process.pid, signal);
      return;
    }
    process.exitCode = Number(code || 0);
  });
}
