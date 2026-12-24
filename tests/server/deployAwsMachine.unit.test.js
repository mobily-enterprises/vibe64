import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { NAMES_IMAGE, specPlaceOf, userDataOf } from "../../packages/vibe64-deploy/src/adapters/aws/machine.js";

// A machine's user data at AWS, run for real with bash: the script reads its spec from where its user data names (the
// releases bucket, checked against its SHA-256), gives
// the service's container every setting, each secret read from Secrets Manager at its version, and the instance facts,
// runs it with the machine's network (privileged only for a sandbox), keeps the machine in the private names through a
// container Docker restarts, and says the machine is ready once the service answers. Stand-in commands record what
// the script asked of dnf, Docker, the AWS CLI and the metadata service.

const run = promisify(execFile);
const SECRET_ARN = "arn:aws:secretsmanager:us-east-1:123456789012:secret:vibe64/dep_x/services/workers-AbCdEf";
const WHOLE_ARN = "arn:aws:secretsmanager:us-east-1:123456789012:secret:vibe64/dep_x/secrets/STRIPE_KEY-GhIjKl";

/** A spec, privileged or not. */
function specFor(privileged) {
  return {
    service: "workers", name: "shop-workers", region: "us-east-1", image: "123456789012.dkr.ecr.us-east-1.amazonaws.com/v64-x/shop-workers:abc", version: "abc",
    size: "m7i.xlarge", port: 3000, healthPath: "/api/health", logGroup: "/vibe64/shop/production/x", privileged, namesService: "srv-0123456789abcdef",
    namesImage: NAMES_IMAGE, group: "v64-x-service-workers",
    // A value ending in newlines (a PEM key) reaches the container whole, as AWS's own services pass it.
    env: { MODE: "jobs", GREETING: "hello world = yes", PEM: "-----BEGIN KEY-----\nabc\n-----END KEY-----\n\n" },
    secrets: { TOKEN: { arn: SECRET_ARN, key: "token", versionId: "v-2" }, V64_DATABASE_PASSWORD: { arn: SECRET_ARN, key: "password", versionId: null } }
  };
}

const SPEC_URI = "s3://v64-x-releases/specs/workers/spec.json";
/** The place a spec is kept, as the adapter names it. */
const placeOf = (body) => `${SPEC_URI} ${createHash("sha256").update(body).digest("hex")}`;

/**
 * Runs a machine's user data with stand-in commands (S3 holding `kept`, the spec unless given, and `stubs`' commands
 * by name, each a script's body); what each was asked.
 */
async function runMachine(t, spec, kept = JSON.stringify(spec), stubs = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "aws-machine-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  await mkdir(bin);
  const userData = Buffer.from(userDataOf(placeOf(JSON.stringify(spec))), "base64").toString("utf8");
  await writeFile(path.join(root, "user-data"), userData);
  await writeFile(path.join(root, "spec.json"), kept);
  const stub = (name, body) => writeFile(path.join(bin, name), `#!/bin/bash\nroot=${JSON.stringify(root)}\n${body}\n`).then(() => chmod(path.join(bin, name), 0o755));
  const searched = `${bin}:${process.env.PATH}`;
  // Each call's own files, named by when it ran (a pipeline's two sides run at once), and the environment it was given,
  // its PATH as given though the stand-in finds its own commands on the test's; NUL-separated, so a value's own
  // newlines stay its own.
  const record = `given_path="$PATH"; PATH=${JSON.stringify(searched)}; n="$(date +%s%N)-$$"; printf "%s\\0" "$(basename "$0")" "$@" > "$root/call-$n"; env -0 PATH="$given_path" > "$root/env-$n"`;
  await stub("curl", [
    record,
    'url="${@: -1}"',
    'case "$url" in',
    "  */latest/api/token) printf tok;;",
    '  */latest/user-data) cat "$root/user-data";;',
    "  */latest/meta-data/instance-id) printf i-0abc;;",
    "  */latest/meta-data/local-ipv4) printf 10.64.0.7;;",
    "  */latest/meta-data/placement/region) printf us-east-1;;",
    "  http://127.0.0.1:3000/api/health) exit 0;;",
    "  *) exit 22;;",
    "esac"
  ].join("\n"));
  await stub("aws", [
    record,
    'case "$1 $2" in',
    "  'secretsmanager get-secret-value')",
    '    case " $* " in',
    "      *' --version-id v-2 '*) printf '%s\\n' '{\"token\": \"t0k=en value\\n\", \"password\": \"old\"}';;",
    "      *' --version-id v-whole '*) printf '%s\\n' 'wh0le = {\"not\": \"a key\"}' '';;",
    "      *' --version-id '*) exit 254;;",
    "      *) printf '%s\\n' '{\"token\": \"old\", \"password\": \"s3cr=t pass\"}';;",
    "    esac;;",
    "  'ecr get-login-password') printf pw;;",
    `  's3 cp') [ "$3 $4 $5 $6" = "${SPEC_URI} - --region us-east-1" ] && cat "$root/spec.json";;`,
    "esac"
  ].join("\n"));
  // docker login reads its password from its input, as Docker does. Its run reads its own settings from its environment
  // as the real CLI does: a DOCKER_* there (DOCKER_HOST, DOCKER_CONTEXT, DOCKER_TLS_VERIFY) points it at another daemon,
  // which fails here as it fails there. Each env file it is given is kept, with the call's own files.
  await stub("docker", [
    record,
    'case " $* " in *" --password-stdin "*) cat >/dev/null;; esac',
    'if [ "$1" = run ]; then',
    '  for name in $(compgen -e); do case "$name" in DOCKER_*) echo "Cannot connect to the Docker daemon (${name}=${!name})." >&2; exit 1;; esac; done',
    '  prev=""; for arg in "$@"; do [ "$prev" = --env-file ] && cat "$arg" >> "$root/envfile-$n"; prev="$arg"; done',
    "fi"
  ].join("\n"));
  for (const name of ["dnf", "systemctl", "chown"]) await stub(name, record);
  for (const [name, body] of Object.entries(stubs)) await stub(name, body);
  const script = userData.replaceAll("/srv/work", path.join(root, "work"));
  // The machine's own environment is the test's alone: no Docker or AWS setting, and no credential, of the shell that runs
  // it reaches the script, nor the files its stand-ins write.
  const ran = await run("bash", ["-c", script], { env: { PATH: searched, LANG: "C", HOME: root } }).then(() => null, (error) => error);
  const calls = [];
  const pairs = (text, separator) => Object.fromEntries(text.split(separator).filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  for (const file of (await readdir(root)).filter((name) => name.startsWith("call-")).sort()) {
    const args = (await readFile(path.join(root, file), "utf8")).split("\0").slice(0, -1);
    const env = pairs(await readFile(path.join(root, file.replace("call-", "env-")), "utf8"), "\0");
    const envFile = pairs(await readFile(path.join(root, file.replace("call-", "envfile-")), "utf8").catch(() => ""), "\n");
    calls.push({ command: args[0], args: args.slice(1), env, envFile });
  }
  return { root, calls, failed: ran };
}

/** What a docker run gives its container, as Docker reads it: its env files' settings, then each -e NAME's value. */
function containerEnv(call) {
  const named = call.args.flatMap((flag, index) => (flag === "-e" ? [call.args[index + 1]] : []));
  return { ...call.envFile, ...Object.fromEntries(named.filter((name) => Object.hasOwn(call.env, name)).map((name) => [name, call.env[name]])) };
}

test("a machine's user data names where its spec is on its second line, read back from it, and holds no setting", () => {
  const place = placeOf(JSON.stringify(specFor(true)));
  const userData = Buffer.from(userDataOf(place), "base64").toString("utf8");
  assert.deepEqual(userData.split("\n").slice(0, 2), ["#!/bin/bash", `# vibe64-spec ${place}`]);
  assert.equal(specPlaceOf(userDataOf(place)), place);
  assert.equal(specPlaceOf(Buffer.from("#!/bin/bash\necho hi\n").toString("base64")), null);
  assert.equal(["MODE", "GREETING", "TOKEN", "jobs"].some((word) => userData.includes(word)), false);
});

test("the machine runs the image with every setting, each secret read at its version, the instance facts, then joins the names and is ready", async (t) => {
  const { root, calls, failed } = await runMachine(t, specFor(true));
  assert.equal(failed, null);
  const of = (command, first) => calls.filter((one) => one.command === command && (!first || one.args[0] === first));
  assert.deepEqual(of("dnf")[0].args, ["install", "-y", "-q", "docker", "jq"]);
  // The spec, from the releases bucket in the machine's region.
  assert.deepEqual(of("aws", "s3")[0].args, ["s3", "cp", SPEC_URI, "-", "--region", "us-east-1"]);
  // Secrets Manager: the token at its version, the password at the current one; the login to the deployment's ECR.
  assert.deepEqual(of("aws", "secretsmanager").map((one) => one.args.slice(one.args.indexOf("--secret-id"), one.args.indexOf("--query"))),
    [["--secret-id", SECRET_ARN, "--version-id", "v-2"], ["--secret-id", SECRET_ARN]]);
  assert.deepEqual(of("docker", "login")[0].args, ["login", "--username", "AWS", "--password-stdin", "123456789012.dkr.ecr.us-east-1.amazonaws.com"]);

  // The service's container: the machine's network, privileged for its sandbox, every setting by name only, its logs to
  // CloudWatch; the values are in the environment Docker reads them from, never on its command line.
  const [app, names] = of("docker", "run");
  const flags = app.args;
  assert.deepEqual([flags.slice(0, 7), flags.at(-1)], [["run", "-d", "--name", "app", "--restart", "unless-stopped", "--network"], specFor(true).image]);
  assert.ok(flags.includes("--privileged"));
  const named = flags.flatMap((flag, index) => (flag === "-e" ? [flags[index + 1]] : []));
  assert.deepEqual(named.sort(), ["GREETING", "MODE", "PEM", "TOKEN", "V64_DATABASE_PASSWORD", "V64_INSTANCE_ID", "V64_INSTANCE_URL", "V64_PRIVATE_ADDRESS", "V64_WORK_DIR"]);
  assert.deepEqual([app.env.MODE, app.env.GREETING, app.env.PEM, app.env.TOKEN, app.env.V64_DATABASE_PASSWORD],
    ["jobs", "hello world = yes", "-----BEGIN KEY-----\nabc\n-----END KEY-----\n\n", "t0k=en value\n", "s3cr=t pass"]);
  assert.deepEqual([app.env.V64_INSTANCE_ID, app.env.V64_PRIVATE_ADDRESS, app.env.V64_INSTANCE_URL, app.env.V64_WORK_DIR], ["i-0abc", "10.64.0.7", "http://10.64.0.7:3000", path.join(root, "work")]);
  assert.equal(calls.some((one) => one.args.some((arg) => arg.includes("t0k=en value") || arg.includes("s3cr=t pass"))), false);
  assert.ok(flags.includes("awslogs-group=/vibe64/shop/production/x") && flags.includes("awslogs-stream=workers/i-0abc"));

  // The names container: AWS's CLI image, restarted by Docker, registering once the port answers, deregistering at stop.
  assert.deepEqual(names.args.slice(0, 12), ["run", "-d", "--name", "names", "--restart", "unless-stopped", "--stop-timeout", "30", "--network", "host", "--entrypoint", "/bin/bash"]);
  assert.equal(names.args[12], NAMES_IMAGE);
  const job = names.args[14];
  assert.match(job, /^until \(exec 3<>\/dev\/tcp\/127\.0\.0\.1\/3000\)/u);
  assert.match(job, /\naws servicediscovery register-instance --region us-east-1 --service-id srv-0123456789abcdef --instance-id i-0abc --attributes AWS_INSTANCE_IPV4=10\.64\.0\.7,AWS_INSTANCE_PORT=3000 \|\| exit\n/u);
  assert.match(job, /\ntrap 'aws servicediscovery deregister-instance --region us-east-1 --service-id srv-0123456789abcdef --instance-id i-0abc; exit \$\?' TERM\n/u);
  // Ready only after the health path answered (after the service started), and last.
  const health = calls.findIndex((one) => one.command === "curl" && one.args.at(-1) === "http://127.0.0.1:3000/api/health");
  const started = calls.indexOf(app);
  const ready = calls.findIndex((one) => one.command === "aws" && one.args[0] === "autoscaling");
  assert.ok(started >= 0 && health > started && ready > health, JSON.stringify({ started, health, ready }));
  assert.deepEqual(calls.at(-1).args, ["autoscaling", "complete-lifecycle-action", "--region", "us-east-1", "--auto-scaling-group-name", "v64-x-service-workers",
    "--lifecycle-hook-name", "vibe64-ready", "--instance-id", "i-0abc", "--lifecycle-action-result", "CONTINUE"]);
  // Nothing is written outside Docker but the work folder: no unit, no file in a system folder.
  assert.equal(calls.some((one) => one.command === "systemctl" && one.args[0] !== "enable"), false);
});

test("a setting named as one of the script's own words reaches the container alone: the spec's image, port and region run, and the AWS CLI signs in with the machine's role", async (t) => {
  // Before, each setting was exported into the script's own shell: image or port ran another image or waited on another
  // port, PATH lost jq and aws, and the app's own AWS key signed the machine's calls.
  // The Docker CLI's own settings (a sandbox's daemon, a context, TLS) sent docker run itself elsewhere.
  const own = { image: "elsewhere/other:1", port: "9999", region: "eu-west-9", group: "theirs", name: "n", value: "v", pair: "p", PATH: "/nowhere",
    AWS_ACCESS_KEY_ID: "AKIAAPPKEY", AWS_SECRET_ACCESS_KEY: "app-secret", AWS_PROFILE: "app", HOME: "/app",
    DOCKER_HOST: "tcp://127.0.0.1:2375", DOCKER_CONTEXT: "sandbox", DOCKER_CONFIG: "/elsewhere", DOCKER_TLS_VERIFY: "1" };
  const spec = { ...specFor(false), env: { ...specFor(false).env, ...own } };
  // A wait that never ends fails at once.
  const { calls, failed } = await runMachine(t, spec, undefined, { sleep: "exit 1" });
  assert.equal(failed, null, failed?.stderr);
  const app = calls.find((one) => one.command === "docker" && one.args[0] === "run");
  assert.equal(app.args.at(-1), specFor(false).image);
  assert.ok(calls.some((one) => one.command === "curl" && one.args.at(-1) === "http://127.0.0.1:3000/api/health"));
  for (const call of calls.filter((one) => one.command === "aws")) {
    // The machine's role signs its calls: no AWS setting of the spec (its own key, secret or profile) is in their environment.
    assert.deepEqual(Object.keys(call.env).filter((name) => name.startsWith("AWS_")), [], call.args.join(" "));
    if (call.args.includes("--region")) assert.equal(call.args[call.args.indexOf("--region") + 1], "us-east-1", call.args.join(" "));
  }
  assert.deepEqual(calls.at(-1).args.slice(0, 6), ["autoscaling", "complete-lifecycle-action", "--region", "us-east-1", "--auto-scaling-group-name", "v64-x-service-workers"]);
  // The container gets every one of them, by name, never on docker's command line.
  const given = containerEnv(app);
  for (const [key, value] of Object.entries(own)) assert.equal(given[key], value, key);
  assert.equal(app.args.some((arg) => arg.includes("tcp://127.0.0.1:2375")), false);
});

test("a machine without a sandbox allowance runs its container unprivileged", async (t) => {
  const { calls } = await runMachine(t, specFor(false));
  const app = calls.find((one) => one.command === "docker" && one.args[0] === "run");
  assert.equal(app.args.includes("--privileged"), false);
});

test("a machine whose kept spec isn't the one its user data names runs nothing", async (t) => {
  const { calls, failed } = await runMachine(t, specFor(false), JSON.stringify({ ...specFor(false), image: "elsewhere/other:1" }));
  assert.match(failed?.stderr ?? "", /^The spec at s3:\/\/v64-x-releases\/specs\/workers\/spec\.json is not the one this machine's user data names\.$/mu);
  assert.equal(calls.some((one) => one.command === "docker" || (one.command === "aws" && one.args[0] !== "s3")), false);
});

test("a Production secret, its key empty, is read whole at its version, beside those read by their key", async (t) => {
  const spec = { ...specFor(false), secrets: { ...specFor(false).secrets, STRIPE_KEY: { arn: WHOLE_ARN, key: "", versionId: "v-whole" } } };
  const { calls, failed } = await runMachine(t, spec);
  assert.equal(failed, null);
  const reads = calls.filter((one) => one.command === "aws" && one.args[0] === "secretsmanager");
  assert.deepEqual(reads.map((one) => one.args.slice(one.args.indexOf("--secret-id"), one.args.indexOf("--query"))),
    [["--secret-id", SECRET_ARN, "--version-id", "v-2"], ["--secret-id", SECRET_ARN], ["--secret-id", WHOLE_ARN, "--version-id", "v-whole"]]);
  const app = calls.find((one) => one.command === "docker" && one.args[0] === "run");
  assert.deepEqual([app.env.STRIPE_KEY, app.env.TOKEN, app.env.V64_DATABASE_PASSWORD], ['wh0le = {"not": "a key"}\n', "t0k=en value\n", "s3cr=t pass"]);
  assert.equal(calls.some((one) => one.args.some((arg) => arg.includes("wh0le"))), false);
});

test("a machine whose work folder can't be made, or whose spec's settings can't be listed, starts no container, and fails", async (t) => {
  // The work folder's mkdir left of an &&, and the settings' list read as a loop's < <( ), lost their failure: the
  // container started without its work folder, or without its settings.
  const isRun = (one) => one.command === "docker" && one.args[0] === "run";
  const folder = await runMachine(t, specFor(false), undefined, { mkdir: "echo 'mkdir: cannot create directory: Read-only file system' >&2; exit 1" });
  assert.notEqual(folder.failed, null);
  assert.equal(folder.calls.some(isRun), false);
  const settings = await runMachine(t, { ...specFor(false), env: null });
  assert.match(settings.failed?.stderr ?? "", /null \(null\) has no keys/u);
  assert.equal(settings.calls.some(isRun), false);
});

test("the names job ends when its registration fails, so Docker starts it again, and a stop whose deregistration fails ends with that failure", async (t) => {
  const { root, calls } = await runMachine(t, specFor(false));
  const job = calls.filter((one) => one.command === "docker" && one.args[0] === "run")[1].args[14];
  // The service's port answers; the job's aws records a registration and fails each call its variable names; its sleep
  // is short, so a job that runs on is ended by the time limit, leaving nothing behind.
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const opened = job.replace("/dev/tcp/127.0.0.1/3000", `/dev/tcp/127.0.0.1/${server.address().port}`);
  const bin = path.join(root, "names-bin");
  await mkdir(bin);
  const registered = path.join(root, "registered");
  await writeFile(path.join(bin, "aws"), `#!/bin/bash\ncase "$2" in\n  register-instance) : > ${JSON.stringify(registered)}; exit "\${REGISTER:-0}";;\n  deregister-instance) exit "\${DEREGISTER:-0}";;\nesac\n`);
  await writeFile(path.join(bin, "sleep"), "#!/bin/bash\nPATH=/usr/bin:/bin exec sleep 0.2\n");
  await Promise.all(["aws", "sleep"].map((name) => chmod(path.join(bin, name), 0o755)));
  const env = (extra) => ({ PATH: `${bin}:${process.env.PATH}`, ...extra });

  // Before, a refused registration went on to wait for Docker's stop as if registered, and ended 0.
  const refused = await run("bash", ["-c", opened], { env: env({ REGISTER: "254" }), timeout: 10_000 }).then(() => null, (error) => error);
  assert.equal(refused?.code, 254, `${refused?.signal}`);

  // Registered, then stopped as Docker stops it (SIGTERM): before, its trap ended 0 whatever the deregistration did.
  await rm(registered, { force: true });
  const stopped = spawn("bash", ["-c", opened], { env: env({ DEREGISTER: "254" }), stdio: "ignore" });
  t.after(() => { if (stopped.exitCode === null && stopped.signalCode === null) stopped.kill("SIGKILL"); });
  const exited = once(stopped, "exit");
  // The job registers, or ends first: a job that ended without registering fails naming how it ended.
  let ended = null;
  exited.then(([code, signal]) => { ended = { code, signal }; });
  while (!(await stat(registered).catch(() => null))) {
    assert.equal(ended, null, `the names job ended before it registered: ${JSON.stringify(ended)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  stopped.kill("SIGTERM");
  const [code] = await exited;
  assert.equal(code, 254);
});

test("a machine whose spec field can't be read starts no container, and fails", async (t) => {
  // Read as an argument (the log group, the health path, the names job's image), jq's failure was an empty value and the
  // machine went on: its container ran with an empty log group.
  const isRun = (one) => one.command === "docker" && one.args[0] === "run";
  const failed = await runMachine(t, specFor(false), undefined, {
    jq: 'case " $* " in *" logGroup "*) echo "jq: error: cannot allocate memory" >&2; exit 5;; esac\nPATH="${PATH#*:}" exec jq "$@"'
  });
  assert.notEqual(failed.failed, null);
  assert.match(failed.failed?.stderr ?? "", /cannot allocate memory/u);
  assert.equal(failed.calls.some(isRun), false);
});
