// The names a setting may take at mobilynet (its packages/apps settingNames.js): every process of an app gets its
// settings as its environment, through the base's mobilynet-env (its docs/stages/app-environment.md, "What every process
// sees"), so a setting's name is an environment variable's, and none is a name mobilynet gives every process itself or
// one bash holds read-only. The engine refuses each before anything changes (declaration.js servicePackagesProblem), as
// mobilynet refuses it; the stand-in refuses it as mobilynet does, in a release (declaredNameProblem: standIn/releases.js
// and declaredSettings.js) and in a service's settings (standIn/serviceEngine.js undeclaredErrors).

const SETTING_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;
// What `{ "mobilynet": "<fact>" }` names, and the name mobilynet-env gives each fact in every process of every app.
const MOBILYNET_FACTS = Object.freeze({
  region: "MOBILYNET_REGION",
  projectId: "MOBILYNET_PROJECT_ID",
  machineId: "MOBILYNET_MACHINE_ID",
  hostname: "MOBILYNET_HOSTNAME",
  privateAddress: "MOBILYNET_PRIVATE_ADDRESS",
  internalName: "MOBILYNET_INTERNAL_NAME",
  internalUrl: "MOBILYNET_INTERNAL_URL",
  instanceId: "MOBILYNET_INSTANCE_ID",
  service: "MOBILYNET_SERVICE"
});
// The names mobilynet gives every process of an app beside its settings, each one by one, never as a prefix:
// mobilynet.json declares settings named MOBILYNET_… of its own, which mobilynet leaves open.
const RUNTIME_NAMES = Object.freeze([
  "PATH", "HOME", "LANG", "GIT_CONFIG_COUNT", "CREDENTIALS_DIRECTORY", "MOBILYNET_HOST_SESSION",
  "MOBILYNET_APP", "MOBILYNET_APP_VERSION", "MOBILYNET_APP_DIR", "MOBILYNET_APP_RUN", "MOBILYNET_APP_USES", "MOBILYNET_EDGE_ADDRESSES",
  ...Object.values(MOBILYNET_FACTS)
]);
const RUNTIME_PREFIXES = Object.freeze(["GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_"]);
// The names bash holds read-only in every shell: mobilynet-env can neither set nor unset one, so the app would never start.
const SHELL_READ_ONLY = Object.freeze(["BASHOPTS", "BASH_VERSINFO", "EUID", "PPID", "SHELLOPTS", "UID"]);

/**
 * Whether mobilynet gives every process of an app a name itself: the prefix it starts with or the name itself, else "".
 * @param {string} name
 */
function runtimeSets(name) {
  return RUNTIME_PREFIXES.find((prefix) => name.startsWith(prefix)) ?? (RUNTIME_NAMES.includes(name) ? name : "");
}

/** Whether bash holds a name read-only in every process, so no setting can take it. @param {string} name */
function shellReadOnly(name) {
  return SHELL_READ_ONLY.includes(name);
}

/**
 * Why a release may not declare, or a need give, a setting of this name, or "", in mobilynet's words (its
 * settingNames.js declaredNameProblem). @param {unknown} name
 */
function declaredNameProblem(name) {
  if (typeof name !== "string" || !SETTING_NAME.test(name)) return "A setting's name: a letter, then up to 63 letters, digits and underscores.";
  if (runtimeSets(name)) return `MobilyNet sets ${name} itself in every app's environment: name the setting otherwise.`;
  return shellReadOnly(name) ? `bash holds ${name} read-only in every app's environment: name the setting otherwise.` : "";
}

export { MOBILYNET_FACTS, SETTING_NAME, declaredNameProblem, runtimeSets, shellReadOnly };
