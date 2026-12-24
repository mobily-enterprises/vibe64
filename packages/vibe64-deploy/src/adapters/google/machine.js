// A service that needs whole machines of its own (a sandbox allowance, or reached at each instance) runs on Google Cloud
// as a regional managed instance group of Compute Engine machines, each booting Container-Optimized OS and running the
// service's image with Docker from this startup script. The instance template's metadata names the settings: plain
// ones (`vibe64-env`, NAME=base64 lines) and secret ones (`vibe64-secrets`, NAME=<Secret Manager version> lines, read at
// boot with the machine's own service account). The script gives the instance facts from the metadata server
// (V64_INSTANCE_ID its name, V64_PRIVATE_ADDRESS, V64_WORK_DIR on the machine's disk and, reached at each instance,
// V64_INSTANCE_URL its internal DNS name) and runs the image with what its sandbox allowances need: user namespaces
// (gVisor's rootless runsc makes its own) need Docker's seccomp and AppArmor profiles lifted, a FUSE mount /dev/fuse.

const OS_IMAGE = "projects/cos-cloud/global/images/family/cos-stable";
// Docker's flags each machine feature needs (mobilynet's machineFeatures: fuse, userns).
const FEATURE_FLAGS = Object.freeze({
  fuse: Object.freeze(["--device", "/dev/fuse", "--cap-add", "SYS_ADMIN"]),
  userns: Object.freeze(["--security-opt", "seccomp=unconfined", "--security-opt", "apparmor=unconfined"])
});
const WORK_DIR = "/srv/work";
// The machine's own folder, on Container-Optimized OS's writable home (its root is read-only): Docker's credentials and
// the service's work folder.
const HOST_ROOT = "/home/vibe64";
const HOST_WORK_DIR = `${HOST_ROOT}/work`;
// The user the image's service runs as (image.js).
const APP_USER = "10001:10001";

/** The Docker flags a service's machine features need, each once, in a fixed order. @param {string[]} features */
function featureFlags(features) {
  const unknown = features.filter((feature) => !Object.hasOwn(FEATURE_FLAGS, feature));
  if (unknown.length > 0) throw new TypeError(`No machine feature ${unknown.join(", ")} on Google Cloud.`);
  return Object.keys(FEATURE_FLAGS).filter((feature) => features.includes(feature)).flatMap((feature) => FEATURE_FLAGS[feature]);
}

/**
 * The startup script of a service's machines.
 * @param {{ image: string, region: string, port: number, reached: "any" | "each", machineFeatures: string[] }} service
 */
function startupScript({ image, region, port, reached, machineFeatures }) {
  const flags = featureFlags(machineFeatures).join(" ");
  return [
    "#!/bin/bash",
    "# Made by Vibe64: runs the service's image on this machine at each boot, with the settings its instance template names.",
    "set -euo pipefail",
    "md() { curl -fsS -H 'Metadata-Flavor: Google' \"http://metadata.google.internal/computeMetadata/v1/$1\"; }",
    "field() { tr -d '\\n' | sed -n \"s/.*\\\"$1\\\" *: *\\\"\\([^\\\"]*\\)\\\".*/\\1/p\"; }",
    "token=\"$(md instance/service-accounts/default/token | field access_token)\"",
    // What the container is given, each NAME=value: the settings, then the instance facts. They reach the container
    // alone, through env in front of its docker run, never this script's own shell: exported here, HOME was replaced by
    // the script's own, PATH lost curl and docker, a `token` replaced the machine's bearer token, and an `instance`,
    // `zone` or `address` the metadata's value.
    "given=()",
    // Each line NAME=<base64>, or NAME=<secret version>: split at its first =, as a base64 value can end in =.
    "while IFS= read -r line; do",
    "  [ -n \"$line\" ] || continue",
    "  name=\"${line%%=*}\"",
    // Each value is decoded into a variable first: a failure inside a $( ) given to a command is that command's
    // success, and the container started with what base64 made of it. $( ) drops a value's trailing newlines (a PEM
    // key's), which Cloud Run keeps: an x after a decoding that succeeded keeps them, and goes.
    "  value=\"$(printf '%s' \"${line#*=}\" | base64 -d && printf x)\"",
    "  given+=(\"$name=${value%x}\")",
    // Kept: a template whose service has no setting of a kind may hold no such attribute, which the metadata server
    // answers 404, read here as no lines.
    "done <<< \"$(md instance/attributes/vibe64-env || true)\"",
    "while IFS= read -r line; do",
    "  [ -n \"$line\" ] || continue",
    "  name=\"${line%%=*}\"",
    "  data=\"$(curl -fsS -H \"Authorization: Bearer $token\" \"https://secretmanager.googleapis.com/v1/${line#*=}:access\" | field data)\"",
    "  value=\"$(printf '%s' \"$data\" | base64 -d && printf x)\"",
    "  given+=(\"$name=${value%x}\")",
    "done <<< \"$(md instance/attributes/vibe64-secrets || true)\"",
    // Each fact is read into a variable first for the same reason.
    "instance=\"$(md instance/name)\"",
    "zone=\"$(md instance/zone)\"",
    "address=\"$(md instance/network-interfaces/0/ip)\"",
    `given+=("V64_INSTANCE_ID=$instance" "V64_PRIVATE_ADDRESS=$address" "V64_WORK_DIR=${WORK_DIR}")`,
    ...(reached === "each"
      ? [
        "project=\"$(md project/project-id)\"",
        `given+=("V64_INSTANCE_URL=http://$instance.\${zone##*/}.c.$project.internal:${port}")`
      ]
      : []),
    // Two lines, so a failed mkdir stops the script: left of an && set -e ignored it.
    `mkdir -p ${HOST_WORK_DIR}`,
    `chown ${APP_USER} ${HOST_WORK_DIR}`,
    // Container-Optimized OS keeps /root read-only: Docker's credentials live beside the work folder.
    `export HOME=${HOST_ROOT}`,
    `docker-credential-gcr configure-docker --registries=${region}-docker.pkg.dev`,
    // Kept: the first boot has no app container to remove.
    "docker rm -f app > /dev/null 2>&1 || true",
    `docker pull ${image}`,
    // The Docker CLI reads its own settings from its environment: there, a DOCKER_* of the container's (DOCKER_HOST for
    // its sandbox's daemon, DOCKER_CONTEXT, DOCKER_CONFIG) sent docker run to another daemon or context. Those reach the
    // container through an env file read from a pipe instead, never written to disk; it holds one line a setting, so one
    // whose value has a line break stays in the environment. Each other setting is named with -e, its value in docker
    // run's environment.
    "args=()",
    "passed=()",
    "own=()",
    "for pair in \"${given[@]}\"; do",
    "  if [[ \"$pair\" == DOCKER_* && \"${pair#*=}\" != *[$'\\n\\r']* ]]; then",
    "    own+=(\"$pair\")",
    "  else",
    "    passed+=(\"$pair\")",
    "    args+=(-e \"${pair%%=*}\")",
    "  fi",
    "done",
    // Docker found here, as a PATH among the settings is the container's.
    "docker=\"$(command -v docker)\"",
    `env -- "\${passed[@]}" "$docker" run -d --name app --restart=always --network=host --log-driver=gcplogs -v ${HOST_WORK_DIR}:${WORK_DIR} "\${args[@]}" --env-file <(printf '%s\\n' "\${own[@]}")${flags ? ` ${flags}` : ""} ${image}`,
    ""
  ].join("\n");
}

/**
 * The metadata lines a service's settings become: plain ones as NAME=base64, secret ones as NAME=<version>.
 * @param {Array<{ name: string, value?: string, valueSource?: { secretKeyRef: { secret: string, version: string } } }>} env
 * @param {string} project
 */
function metadataOf(env, project) {
  const plain = env.filter((entry) => typeof entry.value === "string").map((entry) => `${entry.name}=${Buffer.from(entry.value).toString("base64")}`);
  const secrets = env.filter((entry) => entry.valueSource).map(({ name, valueSource: { secretKeyRef } }) => (
    `${name}=projects/${project}/secrets/${secretKeyRef.secret}/versions/${secretKeyRef.version}`));
  return { env: plain.join("\n"), secrets: secrets.join("\n") };
}

/**
 * The environment a machine's metadata names, as Cloud Run's env (the inverse of metadataOf), so a service's settings
 * read the same whichever runs it.
 * @param {{ env?: string, secrets?: string }} metadata
 */
function envOfMetadata({ env = "", secrets = "" }) {
  const lines = (text) => text.split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]);
  return [
    ...lines(env).map(([name, value]) => ({ name, value: Buffer.from(value, "base64").toString("utf8") })),
    ...lines(secrets).map(([name, ref]) => {
      const [, secret, version] = /\/secrets\/([^/]+)\/versions\/([^/]+)$/u.exec(ref) ?? [];
      return { name, valueSource: { secretKeyRef: { secret, version } } };
    })
  ];
}

export { APP_USER, OS_IMAGE, WORK_DIR, envOfMetadata, featureFlags, metadataOf, startupScript };
