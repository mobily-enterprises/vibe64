// The Python upload tools the PyPI destination runs (twine), installed only into the folder the caller names: a
// virtual environment made by the python3 the caller's PATH finds, each step with a throwaway home in the caller's own
// temporary folder and a time limit.
import path from "node:path";

import { publishError } from "../errors.js";
import { toolEnvironment, withToolHome } from "../destinations/registryCommon.js";
import { runOrFail } from "./download.js";

const TWINE_VERSION = "6.1.0";
const VENV_TIMEOUT_MS = 120_000;
const PIP_TIMEOUT_MS = 300_000;

/**
 * Makes a virtual environment at `directory` and installs twine TWINE_VERSION into it.
 * @param {object} input
 * @param {string} input.directory the environment's folder
 * @param {import("../stages.js").BaseEnvironment} input.baseEnvironment PATH (where python3 is found) and locale
 * @param {string} [input.tempRoot] the caller's own temporary folder, where the steps' home is made (else TMPDIR)
 * @param {{ runCommand?: typeof import("../stages.js").runPackagingTool }} [options]
 * @returns {Promise<{ python: string }>} the environment's python
 */
async function installTwine({ directory, baseEnvironment, tempRoot }, { runCommand } = {}) {
  if (typeof directory !== "string" || !path.isAbsolute(directory)) {
    throw publishError("VIBE64_PUBLISH_TWINE_FOLDER_INVALID", "The Python publishing tools need an absolute install folder.");
  }
  const python = path.join(directory, "bin", "python");
  await withToolHome(async (home) => {
    const env = toolEnvironment({ home, baseEnvironment, extra: { PIP_NO_INPUT: "1", PYTHONNOUSERSITE: "1" } });
    const step = (argv, label, timeoutMs) => runOrFail(argv, { cwd: home, env, label, signal: AbortSignal.timeout(timeoutMs), runCommand });
    // No python3, or one without venv, ends here: say what to install, keeping the tool's own words as the detail.
    await step(["python3", "-m", "venv", directory], "Making the Python publishing tools' environment", VENV_TIMEOUT_MS).catch((error) => {
      if (error?.code !== "VIBE64_PUBLISH_TOOLCHAIN_COMMAND_FAILED") throw error;
      throw publishError(
        "VIBE64_PUBLISH_TWINE_PYTHON_MISSING",
        "Python 3 with the venv module is needed to publish to PyPI. Install it and try again.",
        error.details
      );
    });
    const pip = [python, "-m", "pip", "install", "--quiet", "--disable-pip-version-check", `twine==${TWINE_VERSION}`];
    await step(pip, "Installing twine", PIP_TIMEOUT_MS);
  }, { tempRoot });
  return { python };
}

export { installTwine };
