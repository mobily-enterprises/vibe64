// How Production's neutral needs (the engine's needs.js) become mobilynet's: each resource a need of the release, by
// the interface mobilynet's hosted services provide, naming the settings its link fills.

// A resource kind is one of mobilynet's interfaces, which a hosted service provides and an app's release declares as a
// need (`needs: [{ interface, as, settings }]` in its mobilynet.json); linking the hosted service to the App Service
// gives every process of the app the fields its need's `settings` names, under those names (mobilynet's
// docs/stages/app-environment.md, "A need's settings"): a resource's bindings, each semantic the field of its name
// (NEED_FIELDS), a URL the interface's derived `url` (each part percent-encoded). A bucket's driver is no field of a
// link: the release fixes it at s3 (resourceValues). The steps link each hosted service under the same `as`.

/** mobilynet's interface for each resource kind Production runs. */
const MOBILYNET_INTERFACES = Object.freeze({ mysql: "mysql", postgresql: "postgresql", redis: "redis", bucket: "s3", secrets: "secrets" });
const AS_MAX = 24;
// The field of mobilynet's interface each binding semantic (needs.js NEED_KINDS) is filled from.
const NEED_FIELDS = Object.freeze({
  database: Object.freeze({ host: "host", port: "port", database: "database", username: "user", password: "password", url: "url" }),
  redis: Object.freeze({ url: "url" }),
  bucket: Object.freeze({ bucket: "bucket", region: "region", endpoint: "endpoint", accessKeyId: "accessKeyId", secretAccessKey: "secretAccessKey" }),
  // mobilynet's secrets interface (an OpenBao, openbao-2): its address, the KV engine's mount, the consumer's own path
  // in it, the link's AppRole role id and secret id, the transit engine's mount and the consumer's own key, and the PEM
  // of the private CA its TLS uses, each the field of the same name.
  secrets: Object.freeze({
    url: "url", mount: "mount", path: "path", roleId: "roleId", secretId: "secretId", transitMount: "transitMount", transitKey: "transitKey",
    caCertificate: "caCertificate"
  })
});
// What a bucket's driver binding is: the release's value, as Production's buckets are S3's.
const BUCKET_DRIVER = "s3";

/**
 * A resource's need name (`as`) at mobilynet: V64_ and its id in capitals, so it never meets a setting of the app's own.
 * @param {string} resourceId
 */
function needAs(resourceId) {
  return `V64_${String(resourceId).toUpperCase().replace(/[^A-Z0-9]/gu, "_")}`.slice(0, AS_MAX);
}

/**
 * The field of mobilynet's interface a binding semantic is filled from (`host`, `user`, a URL's `url`...), or null for
 * a bucket's `driver`, which its release fixes, or a kind Production doesn't make.
 * @param {string} kind the resource's kind @param {string} semantic
 */
function needFieldOf(kind, semantic) {
  const group = kind === "mysql" || kind === "postgresql" ? "database" : kind;
  return NEED_FIELDS[group]?.[semantic] ?? null;
}

/** A resource's need's settings: each binding by the field it is filled from. @param {{ kind: string, bindings: Record<string, string> }} resource */
function needSettingsOf(resource) {
  return Object.fromEntries(Object.entries(resource.bindings)
    .map(([semantic, name]) => [needFieldOf(resource.kind, semantic), name])
    .filter(([field]) => field));
}

/** The release declaration's needs. @param {{ resources: Array<{ id: string, kind: string, bindings: Record<string, string> }> }} needs */
function declarationNeeds(needs) {
  return needs.resources.map((resource) => ({ interface: MOBILYNET_INTERFACES[resource.kind], as: needAs(resource.id), settings: needSettingsOf(resource) }));
}

/**
 * The settings a release fixes for its resources: a bucket's driver, for one mobilynet runs and one kept outside it
 * (sources.js), whose other settings the person enters.
 * @param {{ resources: Array<{ kind: string, bindings: Record<string, string> }>, supplied?: Array<{ kind: string, outside?: boolean, bindings?: Record<string, string> }> }} needs
 */
function resourceValues(needs) {
  return Object.fromEntries([...needs.resources, ...(needs.supplied ?? []).filter((resource) => resource.outside === true)]
    .filter((resource) => resource.kind === "bucket" && resource.bindings?.driver)
    .map((resource) => [resource.bindings.driver, { type: "string", value: BUCKET_DRIVER }]));
}

/**
 * Why a resource's need would name no setting, as mobilynet refuses one, or null: its bindings give none of its link's
 * fields (a bucket bound by its driver alone).
 * @param {{ resources: Array<{ id: string, kind: string, bindings: Record<string, string> }> }} needs
 */
function unnamedNeedProblem(needs) {
  const resource = needs.resources.find((one) => Object.keys(needSettingsOf(one)).length === 0);
  if (!resource) return null;
  const fields = Object.keys(NEED_FIELDS[resource.kind === "mysql" || resource.kind === "postgresql" ? "database" : resource.kind] ?? {});
  const given = Object.values(resource.bindings);
  return {
    code: "vibe64_app_package_need_unnamed",
    message: `Resource ${resource.id} names no setting its mobilynet link fills: its bindings in genesis/stack.md give `
      + `${given.length > 0 ? `only ${given.join(", ")}${resource.bindings.driver ? `, which its release fixes at ${BUCKET_DRIVER}` : ""}` : "nothing"}. `
      + `Bind at least one of ${fields.slice(0, -1).join(", ")} or ${fields.at(-1)} to a setting the app reads (the coding agent can do this), Save, then deploy to production.`
  };
}

export {
  MOBILYNET_INTERFACES, declarationNeeds, needAs, needFieldOf, needSettingsOf, resourceValues, unnamedNeedProblem
};
