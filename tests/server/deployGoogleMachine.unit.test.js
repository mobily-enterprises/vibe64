import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { envOfMetadata, featureFlags, metadataOf, startupScript } from "../../packages/vibe64-deploy/src/adapters/google/machine.js";
import { engineLabels, googleLabels, itemLabel, itemOfLabel } from "../../packages/vibe64-deploy/src/adapters/google/names.js";
import { LABEL } from "../../packages/vibe64-deploy/src/record.js";

// The parts of a Google Cloud deployment that aren't calls: the labels in Google's form, and the startup script a
// group's machines run, run here for real with bash, its metadata server, Secret Manager and Docker stand-ins on PATH.

test("an item label is written in Google's form and read back the same; one Google can't hold is refused", () => {
  for (const item of ["service.web", "resource.files", "service.api-v2", "resource.Files", "service.a--b"]) {
    assert.match(itemLabel(item), /^[a-z0-9_-]{1,63}$/u);
    assert.equal(itemOfLabel(itemLabel(item)), item);
  }
  assert.equal(itemLabel("service.api-v2"), "service_api--v2");
  assert.throws(() => itemLabel(`service.${"x".repeat(60)}`), /too long for a Google Cloud label \(63 characters\)/u);
  const labels = { [LABEL.deployment]: "dep_abc", [LABEL.app]: "shop", [LABEL.environment]: "production", [LABEL.item]: "service.web" };
  assert.deepEqual(engineLabels(googleLabels(labels)), labels);
  // A label that isn't an item is dropped when read, so nothing passes for an item it isn't.
  assert.deepEqual(engineLabels({ [LABEL.item]: "web" }), {});
  assert.throws(() => googleLabels({ [LABEL.app]: "Shop" }), /isn't one Google Cloud takes/u);
});

test("settings become metadata lines and back: plain ones base64, secret ones a Secret Manager version", () => {
  const env = [{ name: "MODE", value: "jobs = on" }, { name: "TOKEN", valueSource: { secretKeyRef: { secret: "shop-web-TOKEN", version: "3" } } }];
  const metadata = metadataOf(env, "shop-standin");
  assert.deepEqual(metadata, { env: `MODE=${Buffer.from("jobs = on").toString("base64")}`, secrets: "TOKEN=projects/shop-standin/secrets/shop-web-TOKEN/versions/3" });
  assert.deepEqual(envOfMetadata(metadata), env);
  assert.deepEqual(featureFlags(["userns", "fuse"]), ["--device", "/dev/fuse", "--cap-add", "SYS_ADMIN", "--security-opt", "seccomp=unconfined", "--security-opt", "apparmor=unconfined"]);
  assert.throws(() => featureFlags(["kvm"]), /No machine feature kvm/u);
});

test("the startup script runs the image with every setting, the secrets read with the machine's token, the instance facts and the sandbox's flags", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "google-machine-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  await mkdir(bin);
  // Values whose base64 ends in = and ==, with spaces and an =, so each line splits at its first = only; and values
  // ending in newlines (a PEM key), which reach the container whole, as Cloud Run passes them.
  const values = { MODE: "jobs", GREETING: "hello world = yes", SHORT: "ab", PEM: "-----BEGIN KEY-----\nabc\n-----END KEY-----\n\n" };
  const secret = "s3cr=t value\n";
  const env = metadataOf([...Object.entries(values).map(([name, value]) => ({ name, value })), { name: "TOKEN", valueSource: { secretKeyRef: { secret: "shop-workers-TOKEN", version: "2" } } }], "shop-standin");
  await writeFile(path.join(root, "env.txt"), env.env);
  await writeFile(path.join(root, "secrets.txt"), env.secrets);
  const stub = (name, body) => writeFile(path.join(bin, name), `#!/bin/bash\n${body}\n`).then(() => chmod(path.join(bin, name), 0o755));
  await stub("curl", [
    `root=${JSON.stringify(root)}`,
    "url=\"${@: -1}\"; auth=''",
    "for arg in \"$@\"; do case \"$arg\" in Authorization:*) auth=\"$arg\";; esac; done",
    "case \"$url\" in",
    "  */instance/service-accounts/default/token) printf '{\"access_token\": \"ya29.machine\",\\n \"expires_in\": 3599}';;",
    "  */instance/attributes/vibe64-env) cat \"$root/env.txt\";;",
    "  */instance/attributes/vibe64-secrets) cat \"$root/secrets.txt\";;",
    "  */instance/name) printf shop-workers-x1y2;;",
    "  */instance/zone) printf projects/123456789012/zones/us-central1-b;;",
    "  */instance/network-interfaces/0/ip) printf 10.64.0.7;;",
    "  */project/project-id) printf shop-standin;;",
    `  https://secretmanager.googleapis.com/v1/projects/shop-standin/secrets/shop-workers-TOKEN/versions/2:access)`,
    "    [ \"$auth\" = 'Authorization: Bearer ya29.machine' ] || exit 22",
    `    printf '{"name": "x", "payload": {"data": "${Buffer.from(secret).toString("base64")}"}}';;`,
    "  *) exit 22;;",
    "esac"
  ].join("\n"));
  await stub("docker", `root=${JSON.stringify(root)}\nprintf '%s\\n' "$*" >> "$root/docker.log"\nif [ "$1" = run ]; then prev=''; for arg in "$@"; do [ "$prev" = -e ] && printf '%s=%s\\0' "$arg" "\${!arg}" >> "$root/run-env.txt"; prev="$arg"; done; fi`);
  await stub("docker-credential-gcr", `printf '%s HOME=%s\\n' "$*" "$HOME" >> ${JSON.stringify(path.join(root, "credential.log"))}`);
  await stub("chown", "exit 0");

  const image = "us-central1-docker.pkg.dev/shop-standin/vibe64/shop-workers:r-1";
  const script = startupScript({ image, region: "us-central1", port: 3000, reached: "each", machineFeatures: ["fuse", "userns"] }).replaceAll("/home/vibe64", path.join(root, "host"));
  await writeFile(path.join(root, "startup.sh"), script);
  const ran = spawnSync("bash", [path.join(root, "startup.sh")], { env: { PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);

  // NUL-separated, so a value's own newlines stay its own.
  const runEnv = Object.fromEntries((await readFile(path.join(root, "run-env.txt"), "utf8")).split("\0").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  assert.deepEqual(runEnv, {
    ...values, TOKEN: secret, V64_INSTANCE_ID: "shop-workers-x1y2", V64_PRIVATE_ADDRESS: "10.64.0.7", V64_WORK_DIR: "/srv/work",
    V64_INSTANCE_URL: "http://shop-workers-x1y2.us-central1-b.c.shop-standin.internal:3000"
  });
  const docker = (await readFile(path.join(root, "docker.log"), "utf8")).trim().split("\n");
  assert.deepEqual(docker.slice(0, 2), ["rm -f app", `pull ${image}`]);
  assert.match(docker[2], new RegExp(`^run -d --name app --restart=always --network=host --log-driver=gcplogs -v ${root}/host/work:/srv/work -e MODE .* --device /dev/fuse --cap-add SYS_ADMIN --security-opt seccomp=unconfined --security-opt apparmor=unconfined ${image}$`, "u"));
  assert.equal(await readFile(path.join(root, "credential.log"), "utf8"), `configure-docker --registries=us-central1-docker.pkg.dev HOME=${root}/host\n`);

  // Reached at any instance, with no sandbox: no instance address and no extra flags.
  const plain = startupScript({ image, region: "us-central1", port: 3000, reached: "any", machineFeatures: [] });
  assert.doesNotMatch(plain, /V64_INSTANCE_URL|--device|--security-opt/u);
});

// Each setting used to be exported into the startup script's own shell: HOME was replaced by the script's, PATH lost
// curl and docker, DOCKER_* sent Docker's commands elsewhere, a `token` replaced the machine's bearer token, and an
// `instance` the metadata's own value.
test("a setting named as one of the startup script's own words reaches the container alone, never the script or Docker", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "google-machine-own-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  await mkdir(bin);
  const values = { HOME: "/app", PATH: "/nowhere", DOCKER_CONFIG: "/elsewhere", DOCKER_HOST: "tcp://127.0.0.1:2375", DOCKER_CONTEXT: "sandbox",
    token: "app-token", instance: "app-instance", zone: "app-zone", address: "app-address", args: "app-args", MODE: "jobs" };
  const secret = "s3cr=t";
  const env = metadataOf([...Object.entries(values).map(([name, value]) => ({ name, value })), { name: "TOKEN", valueSource: { secretKeyRef: { secret: "shop-workers-TOKEN", version: "2" } } }], "shop-standin");
  await writeFile(path.join(root, "env.txt"), env.env);
  await writeFile(path.join(root, "secrets.txt"), env.secrets);
  const stub = (name, body) => writeFile(path.join(bin, name), `#!/bin/bash\nroot=${JSON.stringify(root)}\n${body}\n`).then(() => chmod(path.join(bin, name), 0o755));
  await stub("curl", [
    "url=\"${@: -1}\"; auth=''",
    "for arg in \"$@\"; do case \"$arg\" in Authorization:*) auth=\"$arg\";; esac; done",
    "case \"$url\" in",
    "  */instance/service-accounts/default/token) printf '{\"access_token\": \"ya29.machine\"}';;",
    "  */instance/attributes/vibe64-env) cat \"$root/env.txt\";;",
    "  */instance/attributes/vibe64-secrets) cat \"$root/secrets.txt\";;",
    "  */instance/name) printf shop-workers-x1y2;;",
    "  */instance/zone) printf projects/123456789012/zones/us-central1-b;;",
    "  */instance/network-interfaces/0/ip) printf 10.64.0.7;;",
    "  https://secretmanager.googleapis.com/v1/projects/shop-standin/secrets/shop-workers-TOKEN/versions/2:access)",
    "    [ \"$auth\" = 'Authorization: Bearer ya29.machine' ] || exit 22",
    `    printf '{"payload": {"data": "${Buffer.from(secret).toString("base64")}"}}';;`,
    "  *) exit 22;;",
    "esac"
  ].join("\n"));
  // Docker reads its own settings from its environment, as the real CLI does: a DOCKER_* there points it at another
  // daemon, which fails here as it fails there. What run gives the container: its env files, then each -e NAME's value.
  // Bash's own commands only: run's PATH is the container's.
  await stub("docker", [
    "printf '%s HOME=%s\\n' \"$1\" \"$HOME\" >> \"$root/docker.log\"",
    "for name in $(compgen -e); do case \"$name\" in DOCKER_*) echo \"Cannot connect to the Docker daemon ($name=${!name}).\" >&2; exit 1;; esac; done",
    "if [ \"$1\" = run ]; then",
    "  prev=''; for arg in \"$@\"; do",
    "    if [ \"$prev\" = --env-file ]; then while IFS= read -r line || [ -n \"$line\" ]; do [ -z \"$line\" ] || printf '%s\\0' \"$line\"; done < \"$arg\" >> \"$root/run-env.txt\"; fi",
    "    [ \"$prev\" = -e ] && printf '%s=%s\\0' \"$arg\" \"${!arg}\" >> \"$root/run-env.txt\"",
    "    prev=\"$arg\"",
    "  done",
    "fi"
  ].join("\n"));
  await stub("docker-credential-gcr", "printf 'HOME=%s\\n' \"$HOME\" >> \"$root/credential.log\"");
  await stub("chown", "exit 0");
  const script = startupScript({ image: "us-central1-docker.pkg.dev/shop-standin/vibe64/shop-workers:r-1", region: "us-central1", port: 3000, reached: "any", machineFeatures: [] })
    .replaceAll("/home/vibe64", path.join(root, "host"));
  await writeFile(path.join(root, "startup.sh"), script);
  const ran = spawnSync("bash", [path.join(root, "startup.sh")], { env: { PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  const runEnv = Object.fromEntries((await readFile(path.join(root, "run-env.txt"), "utf8")).split("\0").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  assert.deepEqual(runEnv, { ...values, TOKEN: secret, V64_INSTANCE_ID: "shop-workers-x1y2", V64_PRIVATE_ADDRESS: "10.64.0.7", V64_WORK_DIR: "/srv/work" });
  // Docker's sign-in and pull ran in the machine's own home.
  assert.equal(await readFile(path.join(root, "credential.log"), "utf8"), `HOME=${root}/host\n`);
  const docker = (await readFile(path.join(root, "docker.log"), "utf8")).trim().split("\n");
  assert.deepEqual(docker.filter((line) => !line.startsWith("run ")), ["rm HOME=" + `${root}/host`, `pull HOME=${root}/host`]);
});

test("a machine whose instance fact, setting or work folder can't be had starts no container, and fails", async (t) => {
  // Each read inside `export NAME="$(…)"`, and the work folder's mkdir left of an &&, lost its failure: the container
  // started without the fact, with an empty setting, or with no work folder.
  const root = await mkdtemp(path.join(tmpdir(), "google-machine-fails-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  await mkdir(bin);
  const stub = (name, body) => writeFile(path.join(bin, name), `#!/bin/bash\n${body}\n`).then(() => chmod(path.join(bin, name), 0o755));
  const machine = async (failing) => {
    await rm(path.join(root, "docker.log"), { force: true });
    await stub("curl", [
      `root=${JSON.stringify(root)}`,
      "url=\"${@: -1}\"",
      "case \"$url\" in",
      "  */instance/service-accounts/default/token) printf '{\"access_token\": \"ya29.machine\"}';;",
      `  */instance/attributes/vibe64-env) printf '%s\\n' ${failing === "setting" ? "'MODE=not*base64'" : "\"MODE=$(printf jobs | base64)\""};;`,
      "  */instance/attributes/vibe64-secrets) ;;",
      "  */instance/name) printf shop-workers-x1y2;;",
      "  */instance/zone) printf projects/123456789012/zones/us-central1-b;;",
      `  */instance/network-interfaces/0/ip) ${failing === "address" ? "echo 'curl: (22) The requested URL returned error: 503' >&2; exit 22" : "printf 10.64.0.7"};;`,
      `  */project/project-id) ${failing === "project" ? "echo 'curl: (22) The requested URL returned error: 503' >&2; exit 22" : "printf shop-standin"};;`,
      "  *) exit 22;;",
      "esac"
    ].join("\n"));
    await stub("mkdir", failing === "folder" ? "echo 'mkdir: cannot create directory: Read-only file system' >&2; exit 1" : 'exec /bin/mkdir "$@"');
    await stub("docker", `printf '%s\\n' "$*" >> ${JSON.stringify(path.join(root, "docker.log"))}`);
    await stub("docker-credential-gcr", "exit 0");
    await stub("chown", "exit 0");
    const script = startupScript({ image: "us-central1-docker.pkg.dev/shop-standin/vibe64/shop-workers:r-1", region: "us-central1", port: 3000, reached: "each", machineFeatures: [] })
      .replaceAll("/home/vibe64", path.join(root, "host"));
    await writeFile(path.join(root, "startup.sh"), script);
    const ran = spawnSync("bash", [path.join(root, "startup.sh")], { env: { PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
    const docker = await readFile(path.join(root, "docker.log"), "utf8").catch(() => "");
    return { status: ran.status, stderr: ran.stderr, docker };
  };
  const fine = await machine(null);
  assert.equal(fine.status, 0, fine.stderr);
  assert.match(fine.docker, /^run /mu);
  for (const failing of ["address", "project", "setting", "folder"]) {
    const ran = await machine(failing);
    assert.notEqual(ran.status, 0, `${failing}: ${ran.stderr}`);
    assert.doesNotMatch(ran.docker, /^(pull|run) /mu, failing);
  }
});
