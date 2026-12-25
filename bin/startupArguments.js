// What `vibe64` accepts when it starts the server: one project folder, `--project`, and the browser-open flags. The
// launcher checks them before it opens a terminal window; the server reads them again to start.

// Every accepted browser-open spelling: true opens, false suppresses.
const OPEN_FLAGS = new Map([
  ["--open", true],
  ["--open=true", true],
  ["--open=1", true],
  ["--no-open", false],
  ["--open=false", false],
  ["--open=0", false]
]);

const STARTUP_USAGE = [
  "Usage:",
  "  vibe64 [<project folder>] [--open | --no-open]",
  "  vibe64 --project <project folder> [--open | --no-open]",
  "  vibe64 spec | timeline | training ...",
  "",
  "With no folder, Vibe64 starts in the current folder. --open and --no-open choose whether it opens your browser.",
  "vibe64 --help prints this."
].join("\n");

function unsupportedStartupArg(arg = "") {
  const error = new Error(`Unsupported Vibe64 startup argument: ${String(arg || "").trim()}`);
  error.code = "vibe64_invalid_startup_argument";
  return error;
}

function readRequiredArg(args, index, optionName) {
  const value = String(args[index + 1] || "").trim();
  if (!value) {
    throw unsupportedStartupArg(optionName);
  }
  return value;
}

// The project folder the arguments name, as typed, or "" when they name none. An argument Vibe64 does not accept
// throws an error with the code vibe64_invalid_startup_argument that names it.
function startupTargetArg(args = []) {
  let target = "";
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index] || "").trim();
    if (!arg) {
      continue;
    }
    const normalized = arg.toLowerCase();
    if (OPEN_FLAGS.has(normalized)) {
      continue;
    }
    if (normalized === "--project") {
      const targetArg = readRequiredArg(args, index, arg);
      if (target) {
        throw unsupportedStartupArg(targetArg);
      }
      target = targetArg;
      index += 1;
      continue;
    }
    if (normalized.startsWith("--project=")) {
      const targetArg = arg.slice("--project=".length).trim();
      if (!targetArg || target) {
        throw unsupportedStartupArg(arg);
      }
      target = targetArg;
      continue;
    }
    if (arg.startsWith("-") || target) {
      throw unsupportedStartupArg(arg);
    }
    target = arg;
  }
  return target;
}

// What a person is told of an unsupported startup argument: the refusal and the usage. "" for any other error.
function startupArgumentRefusalText(error) {
  return error?.code === "vibe64_invalid_startup_argument" ? `${error.message}\n\n${STARTUP_USAGE}` : "";
}

export {
  OPEN_FLAGS,
  STARTUP_USAGE,
  startupArgumentRefusalText,
  startupTargetArg,
  unsupportedStartupArg
};
