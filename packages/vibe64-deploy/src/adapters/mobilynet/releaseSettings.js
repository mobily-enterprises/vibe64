// The settings a release declares beside the Stack's (mobilynet's docs/stages/app-environment.md, "A setting's default
// and value"): the instance facts and a service's `- Setting` lines, each a `value` the release fixes, and Serve's
// defaults, each a `default` that stands while the service is given none. Every process of the app gets them as its
// environment.

/**
 * The instance-local folder a service's login writes and may run programs in: the work area mobilynet makes for each
 * declared login on the machine's data disk (`/srv/<login>`, mounted nosuid,nodev but not noexec), which goes with the
 * instance.
 * @param {string} login
 */
function workDirOf(login) {
  return `/srv/${login}`;
}

/**
 * The instance facts a release gives as settings with a value: mobilynet's own facts by Vibe64's names (V64_INSTANCE_ID
 * its hostname, V64_PRIVATE_ADDRESS, and for a build with a service reached at each instance V64_INSTANCE_URL, the
 * address the services that reach it ask this instance at) and its login's work folder.
 * @param {string} login @param {boolean} reachedEach
 */
function factSettings(login, reachedEach) {
  const fact = (name) => ({ type: "string", value: { mobilynet: name } });
  return {
    V64_INSTANCE_ID: fact("hostname"),
    V64_PRIVATE_ADDRESS: fact("privateAddress"),
    ...(reachedEach ? { V64_INSTANCE_URL: fact("internalUrl") } : {}),
    V64_WORK_DIR: { type: "string", value: workDirOf(login) }
  };
}

/**
 * Serve's defaults (the Stack's Environment defaults, Node's NODE_ENV) as settings with a default: the value while the
 * service is given none. None stands for a name with another writer: one the release declares or fixes (`declared`),
 * or one a need's link fills.
 * @param {Record<string, string>} defaults @param {Record<string, object>} declared
 * @param {ReadonlyArray<{ settings?: Record<string, string> }>} needs the declaration's
 */
function defaultSettings(defaults, declared, needs) {
  const linked = new Set(needs.flatMap((need) => Object.values(need.settings ?? {})));
  return Object.fromEntries(Object.entries(defaults)
    .filter(([name]) => !Object.hasOwn(declared, name) && !linked.has(name))
    .map(([name, value]) => [name, { type: "string", default: value }]));
}

/** A service's `- Setting` lines as the settings its release fixes. @param {Record<string, string>} serviceSettings */
const valueSettings = (serviceSettings) => Object.fromEntries(Object.entries(serviceSettings).map(([name, value]) => [name, { type: "string", value }]));

export { defaultSettings, factSettings, valueSettings, workDirOf };
