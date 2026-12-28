import path from "node:path";

import {
  runtimeConfigKeyIsVibe64Reserved
} from "@local/vibe64-core/server/runtimeConfig";
import {
  rejectCallerEnvPolicy
} from "@local/vibe64-execution/server";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";
import { vibe64Error } from "@local/vibe64-core/server/core";
import {
  BUCKET_RESOURCE_KIND,
  resourceKindIsPersonSupplied,
  resourceRequiredInDevelopment
} from "@local/vibe64-genesis/shared/resourceKinds";
import { codedError } from "./codedError.js";

/** @typedef {import("./types.js").ProjectResourceEnvironment} ProjectResourceEnvironment */

const RESOURCE_ENVIRONMENT_CONTRACT = "vibe64.resource-environment.v2";
// A composed host that prepares the project's declared resources provides them
// through this token.
const PROJECT_RESOURCE_ENVIRONMENT_TOKEN = "vibe64.project.resource-environment";
const DATABASE_TOOL_ENVIRONMENT_CONTRACT = "vibe64.database-tool-environment.v1";
const DATABASE_RESOURCE_KINDS = new Set(["mysql", "postgresql", "sqlite"]);
const DATABASE_TEST_BINDINGS = Object.freeze({ browserTestDatabase: "BROWSER_TEST_DB_NAME", testDatabase: "TEST_DB_NAME" });
// The host's extra test user, which a database's tests may grant and revoke on their own test databases: companions
// of the test binding that a host may supply for a resource that binds `testDatabase`, under fixed names with no Stack
// declaration. Its password is a secret, as every semantic ending in Password is.
const DATABASE_TEST_COMPANION_BINDINGS = Object.freeze({
  testGranteePassword: "TEST_DB_GRANTEE_PASSWORD",
  testGranteeUser: "TEST_DB_GRANTEE_USER"
});
// Redis: what an application's servers share live updates and other short-lived
// state through. A host may serve one.
const REDIS_RESOURCE_KIND = "redis";
// A secrets store: where an application keeps its secrets, an OpenBao (or
// Vault) KV version 2 engine mounted at `mount`, under its own `path`, at `url`,
// and its own transit key `transitKey` of the transit engine at `transitMount`
// (encryption as a service: encrypt, decrypt and rewrap with a derived key and
// a context). The application signs in by AppRole (`roleId` and `secretId`) for
// a token that reaches its own path and key alone. A store whose TLS uses a
// private CA also gives `caCertificate`, that CA's certificate as PEM (several
// lines, not a secret), which the application trusts for `url`; a store on
// plain http or a public CA's TLS gives none, and the name is written empty
// where the Stack allows it empty, else stays unset (servedBindingValue). A
// host may serve one.
const SECRETS_RESOURCE_KIND = "secrets";
// What a bucket's optional `driver` binding receives: the API every bucket speaks.
const BUCKET_STORAGE_DRIVER = "s3";
// The semantics a kind's preferred alternative binds: every required one, and
// the optional ones it may add. Other alternatives stay the application's own.
// `mayStayUnset` are the optional ones a resource is served without, its name
// then empty where the Stack allows it empty, else unset (servedBindingValue):
// a secrets store's CA, which only a private CA's TLS has (a bucket's driver,
// once bound, always has its value).
const RESOURCE_KIND_BINDINGS = Object.freeze({
  [BUCKET_RESOURCE_KIND]: Object.freeze({
    example: "`\"bucket\": \"STORAGE_BUCKET\"`",
    mayStayUnset: Object.freeze([]),
    optional: Object.freeze(["driver"]),
    required: Object.freeze(["bucket", "region", "endpoint", "accessKeyId", "secretAccessKey"])
  }),
  [REDIS_RESOURCE_KIND]: Object.freeze({
    example: "`\"url\": \"REDIS_URL\"`",
    mayStayUnset: Object.freeze([]),
    optional: Object.freeze([]),
    required: Object.freeze(["url"])
  }),
  [SECRETS_RESOURCE_KIND]: Object.freeze({
    example: "`\"url\": \"SECRETS_URL\", \"mount\": \"SECRETS_MOUNT\", \"path\": \"SECRETS_PATH\", \"roleId\": \"SECRETS_ROLE_ID\", "
      + "\"secretId\": \"SECRETS_SECRET_ID\", \"transitMount\": \"SECRETS_TRANSIT_MOUNT\", \"transitKey\": \"SECRETS_TRANSIT_KEY\"`",
    mayStayUnset: Object.freeze(["caCertificate"]),
    optional: Object.freeze(["caCertificate"]),
    required: Object.freeze(["url", "mount", "path", "roleId", "secretId", "transitMount", "transitKey"])
  })
});
const DATABASE_CONNECTION_SEMANTICS = new Set([
  "database",
  "host",
  "password",
  "port",
  "url",
  "username"
]);
const SECRET_RESOURCE_SEMANTICS = new Set(["password", "url", "accessTokenFile", "secretId"]);
const SECRET_RESOURCE_SEMANTIC_SUFFIX = /[a-z0-9](Secret|Token|Password|Key)$/;
// A secrets store's transit key is the key's name, never its material, which never leaves the store; its CA
// certificate is public.
const PLAIN_RESOURCE_SEMANTICS = new Set(["transitKey", "caCertificate"]);
const FORBIDDEN_RESOURCE_ENVIRONMENT_NAMES = new Set(["NODE_OPTIONS"]);
const RESOURCE_PROVIDER_RESULT_KEYS = new Set([
  "contract",
  "databaseToolEnvironment",
  "ok",
  "prepared",
  "resourcePreparation",
  "requiredUnits",
  "resourceValues"
]);

/**
 * The person's own resources: nothing is prepared for them, and the project
 * reports their declared database servers.
 * @type {ProjectResourceEnvironment}
 */
const LOCAL_PROJECT_RESOURCES = Object.freeze({ managedDevelopmentDatabase: false });

/** @param {ProjectResourceEnvironment} provider */
function managesProjectResources(provider) {
  return provider !== LOCAL_PROJECT_RESOURCES;
}

/** @param {unknown} provider */
function assertResourceEnvironmentProvider(provider) {
  if (
    provider &&
    // readable-check: allow method-probe - input validation: a host's resource environment provider is checked when it is received
    (typeof provider !== "object" || typeof provider.environmentForResources !== "function")
  ) {
    throw new TypeError("Vibe64 resource environment provider must expose environmentForResources() or be null.");
  }
}

/**
 * Whether a resource semantic names a secret value: the fixed connection
 * secrets (a secrets store's `secretId` among them), and any camelCase semantic ending in Secret, Token, Password or Key
 * (clientSecret, registrationToken, refreshToken, apiKey), but a secrets store's `transitKey`, a key's name, and its
 * `caCertificate`, a public certificate.
 */
function resourceSemanticIsSecret(semantic) {
  const name = typeof semantic === "string" ? semantic : "";
  if (PLAIN_RESOURCE_SEMANTICS.has(name)) return false;
  return SECRET_RESOURCE_SEMANTICS.has(name) || SECRET_RESOURCE_SEMANTIC_SUFFIX.test(name);
}

/**
 * Whether a resource of this kind is served without this bound semantic, its name then unset (RESOURCE_KIND_BINDINGS
 * `mayStayUnset`): an alternative is satisfied, and a host's values complete, without it.
 * @param {string} kind @param {string} semantic
 */
function bindingMayStayUnset(kind = "", semantic = "") {
  return Object.hasOwn(RESOURCE_KIND_BINDINGS, kind) && RESOURCE_KIND_BINDINGS[kind].mayStayUnset.includes(semantic);
}

/**
 * The value a host's resource gives a semantic its alternative binds: its own, when the resource has one. One it is
 * served without (bindingMayStayUnset) is "" where the alternative allows it empty, since Genesis's check before a
 * Preview starts takes an allowed-empty name as given only when it is set (case #219: a secrets store on plain http, the
 * workspace's own OpenBao, gives no CA); else undefined, the name left unset. Never a value the resource lacks.
 * @param {string} kind @param {string} semantic @param {Record<string, string>} values @param {string[]} [allowEmpty]
 * @returns {string | undefined}
 */
function servedBindingValue(kind, semantic, values, allowEmpty = []) {
  if (Object.hasOwn(values, semantic)) return values[semantic];
  return bindingMayStayUnset(kind, semantic) && allowEmpty.includes(semantic) ? "" : undefined;
}

function objectRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : null;
}

function declarationIdentity(component = "", resource = {}) {
  return `${toText(component)}\u0000${toText(resource.id)}\u0000${toText(resource.kind)}`;
}

function normalizedSemanticValues(value = {}) {
  const record = objectRecord(value);
  if (!record) {
    throw codedError("A resource provider returned invalid semantic values.", "vibe64_resource_environment_invalid");
  }
  return Object.fromEntries(Object.entries(record).map(([semantic, entry]) => {
    const name = toText(semantic);
    if (!/^[a-z][A-Za-z0-9]*$/u.test(name) || !["number", "string"].includes(typeof entry)) {
      throw codedError("A resource provider returned an invalid semantic value.", "vibe64_resource_environment_semantic_value_invalid");
    }
    return [name, String(entry)];
  }));
}

/** The test binding's companions a database resource takes from its host: all of them when it binds `testDatabase`. */
function databaseTestCompanionBindings(resource = {}) {
  return DATABASE_RESOURCE_KINDS.has(resource.kind) && Object.hasOwn(objectRecord(resource.optionalBindings) || {}, "testDatabase")
    ? DATABASE_TEST_COMPANION_BINDINGS
    : {};
}

function declaredSemantics(resource = {}) {
  return new Set([
    ...(Array.isArray(resource.environmentAlternatives)
      ? resource.environmentAlternatives.flatMap((alternative) => Object.keys(alternative?.bindings || {}))
      : []),
    ...Object.keys(objectRecord(resource.optionalBindings) || {}),
    ...Object.keys(databaseTestCompanionBindings(resource))
  ]);
}

function assertSafeResourceEnvironmentName(name = "") {
  const key = toText(name);
  rejectCallerEnvPolicy({ [key]: "value" });
  if (runtimeConfigKeyIsVibe64Reserved(key) || FORBIDDEN_RESOURCE_ENVIRONMENT_NAMES.has(key)) {
    throw vibe64Error(
      `Managed resource binding cannot target reserved environment variable ${key}.`,
      "vibe64_resource_environment_name_reserved"
    );
  }
}

function validateVoiceResource(resource, bindings, values) {
  if (resource.kind !== "voice") return;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(resource.id || "")) {
    throw vibe64Error("A voice resource id must use letters, numbers, underscores or hyphens.", "vibe64_voice_resource_id_invalid");
  }
  if (Object.keys(bindings || {}).sort().join(",") !== "accessTokenFile,endpoint" || Object.keys(resource.optionalBindings || {}).length) {
    throw vibe64Error(
      "A voice resource requires endpoint and accessTokenFile bindings.",
      "vibe64_voice_resource_bindings_invalid"
    );
  }
  if (!values) return;
  let endpoint;
  try {
    endpoint = new URL(values.endpoint);
  } catch { /* Report the same safe setup error below. */ }
  if (!endpoint || !["ws:", "wss:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash ||
      !path.isAbsolute(values.accessTokenFile || "") || /[\0\r\n]/u.test(values.accessTokenFile)) {
    throw vibe64Error(
      "Voice requires a ws:// or wss:// endpoint without credentials and an absolute accessTokenFile path.",
      "vibe64_voice_resource_values_invalid"
    );
  }
}

/**
 * A redis, bucket or secrets resource's preferred alternative binds every
 * semantic its kind requires and may bind its optional ones, and none of them
 * takes optional bindings; the refusal names each missing and each unknown
 * semantic.
 */
function validateBindingKind(resource = {}, bindings = {}) {
  const kind = RESOURCE_KIND_BINDINGS[resource.kind];
  if (!kind) return;
  const bound = Object.keys(objectRecord(bindings) || {});
  const missing = kind.required.filter((semantic) => !bound.includes(semantic));
  const unknown = bound.filter((semantic) => !kind.required.includes(semantic) && !kind.optional.includes(semantic));
  const optionalBindings = Object.keys(objectRecord(resource.optionalBindings) || {});
  if (missing.length === 0 && unknown.length === 0 && optionalBindings.length === 0) return;
  const named = (semantics) => semantics.map((semantic) => `\`${semantic}\``).join(", ");
  throw vibe64Error([
    `The ${resource.kind} resource ${toText(resource.id) || "(unknown)"} binds`,
    `${named(kind.required)}${kind.optional.length ? ` and may bind ${named(kind.optional)}` : ""}`,
    `in its preferred alternative, for example ${kind.example}.`,
    missing.length ? `It is missing ${named(missing)}.` : "",
    unknown.length ? `It binds ${named(unknown)}, which a ${resource.kind} resource does not take.` : "",
    optionalBindings.length ? `A ${resource.kind} resource takes no optionalBindings.` : ""
  ].filter(Boolean).join(" "), `vibe64_${resource.kind}_resource_bindings_invalid`);
}

// A database's test databases bind only to the names test runners read: another (TEST_DB_NAMES) is opened by no test.
function validateDatabaseTestBindings(resource = {}) {
  const refused = !DATABASE_RESOURCE_KINDS.has(resource.kind) ? [] : Object.entries(objectRecord(resource.optionalBindings) || {})
    .filter(([semantic, name]) => !Object.hasOwn(DATABASE_TEST_BINDINGS, semantic) || DATABASE_TEST_BINDINGS[semantic] !== name);
  if (refused.length === 0) return;
  const message = `The ${resource.kind} resource ${toText(resource.id) || "(unknown)"} binds ${refused.map(([semantic, name]) =>
    `\`${semantic}\` to \`${toText(name)}\``).join(", ")}. A database resource's optionalBindings binds only \`testDatabase\` ` +
    "to `TEST_DB_NAME` and `browserTestDatabase` to `BROWSER_TEST_DB_NAME`, the names the test runners read.";
  throw vibe64Error(message, "vibe64_database_resource_test_bindings_invalid");
}

/** A declared resource's one preferred alternative, its bindings checked for its kind. */
function preferredAlternative(resource = {}) {
  const alternatives = Array.isArray(resource.environmentAlternatives) ? resource.environmentAlternatives : [];
  const preferred = alternatives.filter((alternative) => alternative?.preferred === true);
  if (preferred.length !== 1 || !objectRecord(preferred[0].bindings)) {
    throw vibe64Error(
      `Genesis resource ${toText(resource.id) || "(unknown)"} has no unambiguous preferred semantic binding.`,
      "vibe64_resource_bindings_required"
    );
  }
  validateVoiceResource(resource, preferred[0].bindings);
  validateBindingKind(resource, preferred[0].bindings);
  validateDatabaseTestBindings(resource);
  return preferred[0];
}

/**
 * Why declared resources refuse their bindings, as `{ code, message }`
 * diagnostics, one per refused declaration; none when all are valid.
 * @param {Array<{ component?: string, resource?: object }>} resources
 */
function resourceDeclarationDiagnostics(resources = []) {
  const diagnostics = [];
  for (const declaration of Array.isArray(resources) ? resources : []) {
    try {
      preferredAlternative(declaration?.resource || {});
    } catch (error) {
      diagnostics.push({ code: toText(error?.code) || "vibe64_resource_bindings_invalid", message: String(error?.message || error) });
    }
  }
  return diagnostics;
}

/**
 * Each declared bucket's Env names, from its preferred alternative: `driver`,
 * the name that receives BUCKET_STORAGE_DRIVER when the bucket binds one ("" when
 * not), and `settings`, the names the person enters, each with whether it may
 * stay empty and whether it holds a secret.
 * @param {Array<{ component?: string, resource?: object }>} resources
 */
function bucketDeclarations(resources = []) {
  return (Array.isArray(resources) ? resources : [])
    .filter((declaration) => declaration?.resource?.kind === BUCKET_RESOURCE_KIND)
    .map(({ component, resource }) => {
      const preferred = preferredAlternative(resource);
      const allowEmpty = Array.isArray(preferred.allowEmpty) ? preferred.allowEmpty : [];
      return {
        component: toText(component),
        driver: toText(preferred.bindings.driver),
        id: toText(resource.id),
        settings: RESOURCE_KIND_BINDINGS[BUCKET_RESOURCE_KIND].required.map((semantic) => ({
          name: preferred.bindings[semantic],
          optional: allowEmpty.includes(semantic),
          secret: resourceSemanticIsSecret(semantic),
          semantic
        }))
      };
    });
}

function bindingValuePresent(environment = {}, semantic = "", name = "", allowEmpty = []) {
  if (!Object.hasOwn(environment, name) || typeof environment[name] !== "string") {
    return false;
  }
  const value = environment[name].trim();
  if (value === `$${name}` || value === `\${${name}}`) {
    return false;
  }
  return value.length > 0 || allowEmpty.includes(semantic);
}

function satisfiedAlternative(resource = {}, environment = {}) {
  const alternatives = Array.isArray(resource.environmentAlternatives)
    ? resource.environmentAlternatives
    : [];
  for (const alternative of alternatives) {
    const bindings = objectRecord(alternative?.bindings);
    const allowEmpty = Array.isArray(alternative?.allowEmpty) ? alternative.allowEmpty : [];
    if (bindings && Object.entries(bindings).every(([semantic, name]) => (
      bindingValuePresent(environment, semantic, name, allowEmpty) || bindingMayStayUnset(resource.kind, semantic)
    ))) {
      validateVoiceResource(
        resource,
        bindings,
        Object.fromEntries(Object.entries(bindings).map(([semantic, name]) => [semantic, environment[name]]))
      );
      return alternative;
    }
  }
  return null;
}

/**
 * The alternative a resource still needs: none when one is already satisfied,
 * otherwise the one with the most bindings present, preferred first.
 */
function requiredAlternative(resource = {}, environment = {}) {
  const alternatives = Array.isArray(resource.environmentAlternatives)
    ? resource.environmentAlternatives
    : [];
  if (satisfiedAlternative(resource, environment)) {
    return null;
  }
  return alternatives
    .map((alternative, index) => ({
      alternative,
      index,
      preferred: alternative.preferred === true,
      present: Object.entries(alternative.bindings || {}).filter(([semantic, name]) => (
        bindingValuePresent(environment, semantic, name, alternative.allowEmpty || [])
      )).length
    }))
    .sort((left, right) => (
      right.present - left.present ||
      Number(right.preferred) - Number(left.preferred) ||
      left.index - right.index
    ))[0]?.alternative || preferredAlternative(resource);
}

function resourceKindIsDatabase(kind = "") {
  return DATABASE_RESOURCE_KINDS.has(kind);
}

function absoluteFilename(value) {
  return typeof value === "string" && path.isAbsolute(value) && !value.includes("\0");
}

function normalizedConnectionEndpoint(value = {}, kind = "") {
  const endpoint = objectRecord(value);
  if (!endpoint) {
    throw codedError("Database tool connection endpoint is invalid.", "vibe64_database_tool_endpoint_invalid");
  }
  if (kind === "sqlite") {
    const database = toText(endpoint.database);
    // roots: the folders a file the session chose must lie inside (its source); the sqlite worker holds the file's
    // path and real path to them as it opens it. A host's own file (managed SQLite in its service data) carries none.
    const roots = endpoint.roots === undefined ? [] : endpoint.roots;
    if (!absoluteFilename(database) || typeof endpoint.readOnly !== "boolean" ||
        !Array.isArray(roots) || roots.some((root) => !absoluteFilename(root)) ||
        Object.keys(endpoint).some((name) => !["database", "readOnly", "roots"].includes(name))) {
      throw codedError("SQLite requires an absolute database filename and an explicit access mode.", "vibe64_database_tool_sqlite_endpoint_invalid");
    }
    return {
      database: path.normalize(database),
      readOnly: endpoint.readOnly,
      ...(roots.length ? { roots: Object.freeze(roots.map((root) => path.normalize(root))) } : {})
    };
  }
  const url = toText(endpoint.url);
  if (url) {
    if (Object.keys(endpoint).some((name) => name !== "url")) {
      throw codedError("Database tool URL connections cannot mix structured fields.", "vibe64_database_tool_url_mixed");
    }
    return { url };
  }
  const port = Number(endpoint.port);
  const normalized = {
    database: toText(endpoint.database),
    host: toText(endpoint.host),
    password: String(endpoint.password ?? ""),
    port,
    username: toText(endpoint.username)
  };
  if (
    !normalized.database ||
    !normalized.host ||
    !normalized.username ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    Object.keys(endpoint).some((name) => !["database", "host", "password", "port", "username"].includes(name))
  ) {
    throw vibe64Error(
      `The ${kind || "database"} tool connection is incomplete.`,
      "vibe64_database_tool_connection_incomplete"
    );
  }
  return normalized;
}

function normalizeDatabaseToolEnvironment(value = {}, options = {}) {
  const {
    requireDistinctReader = false
  } = options;
  const environment = objectRecord(value);
  const kind = toText(environment?.kind);
  if (
    environment?.contract !== DATABASE_TOOL_ENVIRONMENT_CONTRACT ||
    !DATABASE_RESOURCE_KINDS.has(kind) ||
    Object.keys(environment).some((name) => !["contract", "kind", "read", "write"].includes(name))
  ) {
    throw codedError(
      "The database tool environment contract is invalid.",
      "vibe64_database_tool_environment_invalid"
    );
  }
  const read = normalizedConnectionEndpoint(environment.read, kind);
  const write = normalizedConnectionEndpoint(environment.write, kind);
  if (kind === "sqlite") {
    if (read.database !== write.database || String(read.roots || "") !== String(write.roots || "") ||
        !read.readOnly || write.readOnly) {
      throw codedError(
        "SQLite inspection requires a read-only connection to the same database.",
        "vibe64_database_tool_sqlite_reader_required"
      );
    }
  } else if (requireDistinctReader) {
    if (
      read.url ||
      write.url ||
      read.host !== write.host ||
      read.port !== write.port ||
      read.database !== write.database ||
      read.username === write.username ||
      read.password === write.password
    ) {
      throw codedError(
        "A managed database tool requires a distinct reader for the same development database.",
        "vibe64_database_tool_reader_required"
      );
    }
  }
  return Object.freeze({
    contract: DATABASE_TOOL_ENVIRONMENT_CONTRACT,
    kind,
    read: Object.freeze(read),
    write: Object.freeze(write)
  });
}

function normalizeResourceEnvironment(resources, provided, options = {}) {
  const {
    allowUnprepared = false,
    requireDatabaseTool = true
  } = options;
  if (
    provided?.contract !== RESOURCE_ENVIRONMENT_CONTRACT ||
    (provided.prepared !== undefined && typeof provided.prepared !== "boolean") ||
    !Array.isArray(provided.resourceValues) ||
    Object.keys(objectRecord(provided) || {}).some((name) => !RESOURCE_PROVIDER_RESULT_KEYS.has(name))
  ) {
    throw codedError(
      `The host must return ${RESOURCE_ENVIRONMENT_CONTRACT}.`,
      "vibe64_resource_environment_contract_invalid"
    );
  }
  const declarations = new Map((Array.isArray(resources) ? resources : []).map((declaration) => [
    declarationIdentity(declaration.component, declaration.resource),
    declaration
  ]));
  const preparation = provided.resourcePreparation;
  if (preparation !== undefined && (!objectRecord(preparation) ||
      Object.keys(preparation).some(key => !["identity", "preserved"].includes(key)) ||
      typeof preparation.identity !== "string" || !/^[a-f0-9]{64}$/u.test(preparation.identity) ||
      typeof preparation.preserved !== "boolean")) {
    throw codedError(
      "The host returned invalid resource preparation evidence.",
      "vibe64_resource_environment_evidence_invalid"
    );
  }
  const entries = new Map();
  for (const providedResource of provided.resourceValues) {
    const descriptor = objectRecord(providedResource?.declaration);
    if (
      !descriptor ||
      Object.keys(objectRecord(providedResource) || {}).some((name) => !["declaration", "values"].includes(name)) ||
      Object.keys(descriptor).some((name) => !["component", "id", "kind"].includes(name))
    ) {
      throw codedError(
        "A resource provider returned an invalid resource declaration.",
        "vibe64_resource_environment_declaration_invalid"
      );
    }
    const identity = declarationIdentity(descriptor?.component, {
      id: descriptor?.id,
      kind: descriptor?.kind
    });
    if (!declarations.has(identity) || entries.has(identity)) {
      throw codedError(
        "The host returned an unknown or duplicate resource declaration.",
        "vibe64_resource_environment_declaration_mismatch"
      );
    }
    if (resourceKindIsPersonSupplied(descriptor.kind)) {
      throw codedError(
        `A host never supplies the ${descriptor.kind} resource ${toText(descriptor.id)}: its values are the person's own.`,
        "vibe64_resource_environment_person_supplied"
      );
    }
    const values = normalizedSemanticValues(providedResource.values);
    const declaration = declarations.get(identity);
    const semantics = declaredSemantics(declaration.resource);
    if (Object.keys(values).some((semantic) => !semantics.has(semantic))) {
      throw codedError(
        `The host returned an undeclared semantic value for resource ${declaration.resource.id}.`,
        "vibe64_resource_environment_semantic_undeclared"
      );
    }
    entries.set(identity, values);
  }

  const environment = {};
  const secretKeys = new Set();
  const sources = {};
  const managedDatabases = [];
  // Declared resources the host has not created yet; it creates them when the session's commands first need them.
  const pendingResources = [];
  for (const [identity, declaration] of declarations) {
    // The person's own Env supplies a bucket; the host has nothing to add.
    if (resourceKindIsPersonSupplied(declaration.resource?.kind)) {
      preferredAlternative(declaration.resource);
      continue;
    }
    const values = entries.get(identity);
    if (!values) {
      if (allowUnprepared && provided.prepared === false) {
        pendingResources.push({ component: declaration.component, id: declaration.resource.id });
        continue;
      }
      throw codedError(
        `The host did not satisfy managed resource ${declaration.resource.id}.`,
        DATABASE_RESOURCE_KINDS.has(declaration.resource.kind)
          ? "vibe64_managed_database_resource_missing"
          : "vibe64_managed_resource_missing"
      );
    }
    const alternative = preferredAlternative(declaration.resource);
    validateVoiceResource(declaration.resource, alternative.bindings, values);
    const allowEmpty = Array.isArray(alternative.allowEmpty) ? alternative.allowEmpty : [];
    const bindings = {
      ...alternative.bindings,
      ...Object.fromEntries(Object.entries({
        ...objectRecord(declaration.resource.optionalBindings),
        ...databaseTestCompanionBindings(declaration.resource)
      }).filter(([semantic]) => Object.hasOwn(values, semantic)))
    };
    for (const [semantic, name] of Object.entries(bindings)) {
      assertSafeResourceEnvironmentName(name);
      const unset = bindingMayStayUnset(declaration.resource.kind, semantic);
      const value = servedBindingValue(declaration.resource.kind, semantic, values, allowEmpty);
      if (unset && value === undefined) continue;
      if (value === undefined || (!value && !allowEmpty.includes(semantic) && !unset)) {
        throw codedError(
          `The host did not supply ${semantic} for resource ${declaration.resource.id}.`,
          "vibe64_resource_environment_value_missing"
        );
      }
      if (Object.hasOwn(environment, name) && environment[name] !== value) {
        throw codedError(
          `Managed resources assign conflicting values to ${name}.`,
          "vibe64_resource_environment_collision"
        );
      }
      environment[name] = value;
      sources[name] = `vibe64-host:managed-resource:${declaration.resource.kind}:${declaration.resource.id}`;
      if (resourceSemanticIsSecret(semantic)) {
        secretKeys.add(name);
      }
    }
    if (DATABASE_RESOURCE_KINDS.has(declaration.resource.kind)) {
      managedDatabases.push({ declaration, values });
    }
  }

  if (managedDatabases.length > 1) {
    throw vibe64Error(
      "The session declares more than one managed database.",
      "vibe64_managed_database_ambiguous"
    );
  }
  if (!requireDatabaseTool && provided.databaseToolEnvironment != null) {
    throw codedError(
      "Deployment resource provisioning must not return database-tool credentials.",
      "vibe64_database_tool_environment_forbidden"
    );
  }
  const databaseToolEnvironment = managedDatabases.length === 0 || !requireDatabaseTool ||
    (allowUnprepared && provided.prepared === false && provided.databaseToolEnvironment == null)
    ? null
    : normalizeDatabaseToolEnvironment(provided.databaseToolEnvironment, {
      requireDistinctReader: true
    });
  if (databaseToolEnvironment && databaseToolEnvironment.kind !== managedDatabases[0].declaration.resource.kind) {
    throw codedError(
      "The database tool kind does not match the managed resource.",
      "vibe64_database_tool_resource_mismatch"
    );
  }
  const writer = databaseToolEnvironment?.write;
  const values = managedDatabases[0]?.values;
  if (writer && !writer.url && [
    ["database", writer.database],
    ["host", writer.host],
    ["password", writer.password],
    ["port", String(writer.port)],
    ["username", writer.username]
  ].some(([semantic, expected]) => Object.hasOwn(values, semantic) && values[semantic] !== expected)) {
    throw codedError(
      "The database tool writer does not match the application resource credential.",
      "vibe64_database_tool_writer_mismatch"
    );
  }

  return {
    databaseToolEnvironment,
    ...(preparation ? { resourcePreparation: { ...preparation } } : {}),
    environment,
    pendingResources,
    secretKeys,
    sources
  };
}

const LOCAL_DATABASE_SERVER_KINDS = new Set(["mysql", "postgresql"]);
const LOCAL_DATABASE_FIELD_ORDER = ["host", "port", "database", "username", "password"];

const trimmedValue = (environment = {}, name = "") => typeof environment[name] === "string" ? environment[name].trim() : "";

/**
 * The database servers a Stack declares that the person runs themselves, as
 * the preferred Env names with the values that apply now. Secret values never
 * appear, only whether they are set. `endpoint` (server-side only) is what a
 * connection check uses: null until every required name has a value.
 */
function localDatabaseServerDeclarations(resources = [], options = {}) {
  const { environment = {} } = options;
  return (Array.isArray(resources) ? resources : [])
    .filter(({ resource }) => LOCAL_DATABASE_SERVER_KINDS.has(resource?.kind))
    .map(({ component, resource }) => {
      const preferred = preferredAlternative(resource);
      const allowEmpty = Array.isArray(preferred.allowEmpty) ? preferred.allowEmpty : [];
      const fields = Object.entries(preferred.bindings)
        .filter(([semantic]) => LOCAL_DATABASE_FIELD_ORDER.includes(semantic))
        .sort(([left], [right]) => LOCAL_DATABASE_FIELD_ORDER.indexOf(left) - LOCAL_DATABASE_FIELD_ORDER.indexOf(right))
        .map(([semantic, name]) => {
          const secret = resourceSemanticIsSecret(semantic);
          const value = trimmedValue(environment, name);
          return {
            name,
            optional: allowEmpty.includes(semantic),
            secret,
            semantic,
            set: Boolean(value),
            ...(secret ? {} : { value })
          };
        });
      const missing = fields.filter((field) => !field.set && !field.optional).map((field) => field.name);
      // A name that may be empty (a password) may also be absent.
      const satisfied = satisfiedAlternative(resource, environment) || (missing.length ? null : preferred);
      const values = satisfied
        ? Object.fromEntries(Object.entries(satisfied.bindings).map(([semantic, name]) => [semantic, String(environment[name] ?? "")]))
        : null;
      const testName = toText(objectRecord(resource.optionalBindings)?.testDatabase);
      return {
        component: toText(component),
        connectsWith: !values ? "" : values.url ? "url" : "fields",
        endpoint: !values ? null
          : values.url ? { url: values.url.trim() }
            : {
                database: toText(values.database),
                host: toText(values.host),
                password: values.password ?? "",
                port: Number(values.port),
                username: toText(values.username)
              },
        fields,
        id: toText(resource.id),
        kind: resource.kind,
        missing,
        ...(testName ? { testDatabase: { name: testName, value: trimmedValue(environment, testName) } } : {})
      };
    });
}

function applicationDatabaseToolEnvironment(resources = [], environment = {}, sourceRoot = "") {
  const databases = (Array.isArray(resources) ? resources : []).filter(({ resource }) => (
    DATABASE_RESOURCE_KINDS.has(resource?.kind)
  ));
  if (databases.length !== 1) {
    throw vibe64Error(
      databases.length > 1
        ? "The session declares more than one database."
        : "The session Stack does not declare a supported database. Declare a MySQL, PostgreSQL or SQLite database in the Stack to use the database tool.",
      databases.length > 1
        ? "vibe64_session_database_ambiguous"
        : "vibe64_session_database_undeclared"
    );
  }
  const { resource } = databases[0];
  const alternative = satisfiedAlternative(resource, environment);
  if (!alternative) {
    const needed = requiredAlternative(resource, environment);
    const missing = Object.entries(needed.bindings)
      .filter(([semantic, name]) => !bindingValuePresent(environment, semantic, name, needed.allowEmpty || []) &&
        !bindingMayStayUnset(resource.kind, semantic))
      .map(([, name]) => name);
    throw vibe64Error(
      `The session database environment is incomplete. Set ${missing.join(", ")} in the session's Env, then open the database tool again.`,
      "vibe64_session_database_environment_incomplete"
    );
  }
  const values = Object.fromEntries(Object.entries(alternative.bindings).map(([semantic, name]) => [
    semantic,
    environment[name]
  ]));
  const unsupported = Object.keys(values).filter((semantic) => !DATABASE_CONNECTION_SEMANTICS.has(semantic));
  let endpoint;
  if (unsupported.length > 0) {
    throw vibe64Error(
      `The database tool does not support connection semantics: ${unsupported.join(", ")}.`,
      "vibe64_database_tool_semantics_unsupported"
    );
  }
  if (resource.kind === "sqlite") {
    const database = toText(values.database);
    if (!database || database === ":memory:" || Object.keys(values).some((key) => key !== "database") ||
        !path.isAbsolute(sourceRoot)) {
      throw vibe64Error("SQLite database browsing requires a declared persistent database file.", "vibe64_session_database_file_required");
    }
    // The session chose this file and the editor's own process opens it, so it opens only inside the session's source:
    // neither an absolute path, ".." nor a folder linked out of the source reaches another file (sqliteWorker.js).
    const filename = path.resolve(sourceRoot, database);
    const roots = [path.resolve(sourceRoot)];
    return normalizeDatabaseToolEnvironment({
      contract: DATABASE_TOOL_ENVIRONMENT_CONTRACT,
      kind: "sqlite",
      read: { database: filename, readOnly: true, roots },
      write: { database: filename, readOnly: false, roots }
    });
  } else if (values.url) {
    endpoint = { url: values.url };
  } else {
    endpoint = normalizedConnectionEndpoint(values, resource.kind);
  }
  return normalizeDatabaseToolEnvironment({
    contract: DATABASE_TOOL_ENVIRONMENT_CONTRACT,
    kind: resource.kind,
    read: endpoint,
    write: endpoint
  });
}

const __testables = Object.freeze({ normalizeDatabaseToolEnvironment });

export {
  BUCKET_RESOURCE_KIND,
  BUCKET_STORAGE_DRIVER,
  DATABASE_TEST_COMPANION_BINDINGS,
  DATABASE_TOOL_ENVIRONMENT_CONTRACT,
  LOCAL_PROJECT_RESOURCES,
  PROJECT_RESOURCE_ENVIRONMENT_TOKEN,
  REDIS_RESOURCE_KIND,
  SECRETS_RESOURCE_KIND,
  RESOURCE_ENVIRONMENT_CONTRACT,
  applicationDatabaseToolEnvironment,
  assertResourceEnvironmentProvider,
  bindingMayStayUnset,
  bindingValuePresent,
  bucketDeclarations,
  localDatabaseServerDeclarations,
  managesProjectResources,
  normalizeResourceEnvironment,
  preferredAlternative,
  requiredAlternative,
  resourceDeclarationDiagnostics,
  resourceKindIsDatabase,
  resourceKindIsPersonSupplied,
  resourceRequiredInDevelopment,
  resourceSemanticIsSecret,
  satisfiedAlternative,
  servedBindingValue,
  trimmedValue,
  __testables
};
