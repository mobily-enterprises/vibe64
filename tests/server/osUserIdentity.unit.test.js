import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  listOsUsers,
  osUserEligibility,
  resolveOsUser
} from "../../packages/vibe64-core/src/server/osUserIdentity.js";
import { __testables } from "../../packages/vibe64-execution/src/server/osUserIdentity.js";

const { parsePasswdLine } = __testables;

test("OS user identity parses passwd records without inventing Vibe64 identity", () => {
  assert.deepEqual(parsePasswdLine("ada:x:1001:1001:Ada Lovelace:/home/ada:/bin/bash"), {
    displayName: "Ada Lovelace",
    gid: 1001,
    home: "/home/ada",
    shell: "/bin/bash",
    uid: 1001,
    username: "ada"
  });
  assert.equal(parsePasswdLine("ada:x::1001:Ada:/home/ada:/bin/bash"), null);
  assert.equal(parsePasswdLine("ada:x:1001:0x10:Ada:/home/ada:/bin/bash"), null);
});

test("OS user resolver uses getent passwd for the named OS user", async () => {
  const user = await resolveOsUser("ada", {
    platform: "linux",
    readFileFn: async () => "",
    async execFileFn(command, args) {
      assert.equal(command, "getent");
      assert.deepEqual(args, ["passwd", "ada"]);
      return {
        stdout: "ada:x:1001:1001:Ada Lovelace:/home/ada:/bin/bash\n"
      };
    }
  });

  assert.equal(user.username, "ada");
  assert.equal(user.home, "/home/ada");
});

test("local OS identity stays fresh without spawning a process, including after atomic replacement", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-os-identity-"));
  try {
    const passwd = path.join(root, "passwd");
    await writeFile(path.join(root, "nsswitch.conf"), "passwd: files systemd\n");
    await writeFile(passwd, "ada:x:1001:1001:Ada Lovelace:/home/ada:/bin/bash\n");
    let spawns = 0;
    const options = {
      platform: "linux",
      readFileFn: (file, encoding) => readFile(path.join(root, path.basename(file)), encoding),
      statFn: (file, statOptions) => stat(path.join(root, path.basename(file)), statOptions),
      execFileFn: async () => {
        spawns += 1;
        return { stdout: "" };
      }
    };
    const users = await Promise.all(Array.from({ length: 40 }, () => resolveOsUser("ada", options)));
    assert.ok(users.every((user) => user.uid === 1001));
    assert.equal(spawns, 0);
    await writeFile(`${passwd}.new`, "ada:x:2001:2002:Updated:/srv/ada:/bin/zsh\n");
    await rename(`${passwd}.new`, passwd);
    assert.deepEqual(await resolveOsUser("ada", options), {
      displayName: "Updated", gid: 2002, home: "/srv/ada", shell: "/bin/zsh", uid: 2001, username: "ada"
    });
    assert.equal(spawns, 0);
    await writeFile(`${passwd}.new`, "");
    await rename(`${passwd}.new`, passwd);
    await assert.rejects(resolveOsUser("ada", options), { code: "vibe64_os_user_not_found" });
    assert.equal(spawns, 1);
    await writeFile(passwd, "ada:x:2001:2002:Updated:/srv/ada:/bin/zsh\n");
    await writeFile(path.join(root, "nsswitch.conf"), "passwd: sss files\n");
    await assert.rejects(resolveOsUser("ada", options), { code: "vibe64_os_user_not_found" });
    assert.equal(spawns, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a workspace account in the extra users database resolves without a fork, its files read once until they change", async () => {
  // A host keeps its workspace accounts in libnss-extrausers ("passwd: files extrausers"), not in /etc/passwd: each
  // request resolves the account, so a fork per lookup ran about 20 times a second on a busy workspace.
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-os-identity-"));
  try {
    const files = {
      "/etc/nsswitch.conf": path.join(root, "nsswitch.conf"),
      "/etc/passwd": path.join(root, "passwd"),
      "/var/lib/extrausers/passwd": path.join(root, "extrausers-passwd")
    };
    await writeFile(files["/etc/nsswitch.conf"], "passwd:         files extrausers\ngroup:          files extrausers\n");
    await writeFile(files["/etc/passwd"], "root:x:0:0:root:/root:/bin/bash\n");
    await writeFile(files["/var/lib/extrausers/passwd"], "shop_owner:x:2001:2001:Shop:/home/shop_owner:/bin/bash\n");
    let spawns = 0;
    const reads = {};
    const options = {
      platform: "linux",
      readFileFn: (file, encoding) => {
        reads[file] = (reads[file] || 0) + 1;
        return readFile(files[file], encoding);
      },
      statFn: (file, statOptions) => stat(files[file], statOptions),
      execFileFn: async () => {
        spawns += 1;
        return { stdout: "shop_owner:x:2001:2001:Shop:/home/shop_owner:/bin/bash\n" };
      }
    };
    for (const count of [1, 200]) {
      const users = await Promise.all(Array.from({ length: count }, () => resolveOsUser("shop_owner", options)));
      assert.ok(users.every((user) => user.uid === 2001 && user.home === "/home/shop_owner"));
    }
    assert.equal(spawns, 0, "no lookup forks getent");
    assert.deepEqual(reads, { "/etc/nsswitch.conf": 1, "/etc/passwd": 1, "/var/lib/extrausers/passwd": 1 },
      "201 lookups read each file once");
    // useradd --extrausers replaces the file: the next lookup reads the new one, once.
    await writeFile(`${files["/var/lib/extrausers/passwd"]}.new`,
      "shop_owner:x:2001:2001:Shop:/home/shop_owner:/bin/bash\nada:x:2002:2002:Ada:/home/ada:/bin/bash\n");
    await rename(`${files["/var/lib/extrausers/passwd"]}.new`, files["/var/lib/extrausers/passwd"]);
    assert.equal((await resolveOsUser("ada", options)).uid, 2002);
    assert.equal((await resolveOsUser("ada", options)).uid, 2002);
    assert.equal(reads["/var/lib/extrausers/passwd"], 2);
    // An account in neither file is not found, as NSS answers after its last source, without a fork.
    await assert.rejects(resolveOsUser("nobody-here", options), { code: "vibe64_os_user_not_found" });
    assert.equal(spawns, 0);
    // A source this process cannot read still goes to NSS once the files before it lack the account.
    await writeFile(files["/etc/nsswitch.conf"], "passwd: files extrausers sss\n");
    assert.equal((await resolveOsUser("ada", options)).uid, 2002);
    assert.equal(spawns, 0);
    await assert.rejects(resolveOsUser("nobody-here", { ...options, execFileFn: async () => {
      spawns += 1;
      throw Object.assign(new Error("no such key"), { code: 2 });
    } }), { code: "vibe64_os_user_not_found" });
    assert.equal(spawns, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OS lookup preserves NSS precedence and actions instead of overriding them with a local record", async () => {
  for (const config of [
    "passwd: sss files\n",
    "passwd: compat\n",
    "passwd: files [SUCCESS=continue] systemd\n",
    "passwd: files [!NOTFOUND=continue] systemd\n",
    "passwd: files\\\n [SUCCESS=continue] systemd\n",
    "passwd: files\npasswd: sss\n",
    "# passwd: files\n"
  ]) {
    let spawns = 0;
    const user = await resolveOsUser("ada", {
      platform: "linux",
      readFileFn: async (file) => file === "/etc/nsswitch.conf"
        ? config : "ada:x:1001:1001:Local:/home/local:/bin/bash\n",
      execFileFn: async () => {
        spawns += 1;
        return { stdout: "ada:x:3001:3002:Directory:/home/directory:/bin/bash\n" };
      }
    });
    assert.equal(user.uid, 3001, config);
    assert.equal(spawns, 1, config);
  }
});

test("OS lookup delegates absent users, unavailable files, and non-Linux systems to getent", async () => {
  for (const scenario of ["absent", "bad-record", "config-error", "passwd-error", "non-linux"]) {
    let spawns = 0;
    const user = await resolveOsUser("ada", {
      platform: scenario === "non-linux" ? "freebsd" : "linux",
      readFileFn: async (file) => {
        assert.notEqual(scenario, "non-linux");
        if ((scenario === "config-error" && file === "/etc/nsswitch.conf") ||
            (scenario === "passwd-error" && file === "/etc/passwd")) throw new Error("unreadable");
        if (file === "/etc/nsswitch.conf") return "passwd: files systemd\n";
        return scenario === "bad-record" ? "ada:x:invalid:1001:Ada:/home/ada:/bin/bash\n" : "";
      },
      execFileFn: async (command, args) => {
        assert.equal(command, "getent");
        assert.deepEqual(args, ["passwd", "ada"]);
        spawns += 1;
        return { stdout: "ada:x:3001:3002:Directory:/home/ada:/bin/bash\n" };
      }
    });
    assert.equal(user.uid, 3001, scenario);
    assert.equal(spawns, 1, scenario);
  }
});

test("a user NSS does not know is not found, as getent answers with its exit status 2; any other failure stays one", async () => {
  // getent(1): a key the database lacks exits 2, with nothing on standard output. The command is the test's own, as the
  // host's getent would ask the host's directory services and is missing where getent is not installed.
  const lookups = [];
  await assert.rejects(resolveOsUser("v64-no-such-user-0b8d1f", {
    platform: "linux",
    readFileFn: async () => "",
    execFileFn: async (command, args) => {
      lookups.push([command, ...args]);
      throw Object.assign(new Error(`Command failed: ${command} ${args.join(" ")}\n`), {
        code: 2, killed: false, signal: null, stderr: "", stdout: ""
      });
    }
  }), { code: "vibe64_os_user_not_found", message: "OS user was not found: v64-no-such-user-0b8d1f" });
  assert.deepEqual(lookups, [["getent", "passwd", "v64-no-such-user-0b8d1f"]]);
  const broken = Object.assign(new Error("Command failed: getent passwd ada"), { code: 1 });
  await assert.rejects(resolveOsUser("ada", {
    platform: "linux",
    readFileFn: async () => "",
    execFileFn: async () => { throw broken; }
  }), (error) => error === broken);
});

test("numeric lookup keys keep getent's UID interpretation", async () => {
  await assert.rejects(resolveOsUser("1001", {
    platform: "linux",
    readFileFn: async () => { throw new Error("must use NSS"); },
    execFileFn: async () => ({ stdout: "ada:x:1001:1001:Ada:/home/ada:/bin/bash\n" })
  }), { code: "vibe64_os_user_not_found" });
});

test("OS user listing sorts parsed passwd records", async () => {
  const users = await listOsUsers({
    platform: "linux",
    async execFileFn(command, args) {
      assert.equal(command, "getent");
      assert.deepEqual(args, ["passwd"]);
      return {
        stdout: [
          "grace:x:1002:1002:Grace Hopper:/home/grace:/bin/bash",
          "ada:x:1001:1001:Ada Lovelace:/home/ada:/bin/bash"
        ].join("\n")
      };
    }
  });

  assert.deepEqual(users.map((user) => user.username), ["ada", "grace"]);
});

const DSCACHEUTIL_USERS = [
  "name: grace",
  "password: ********",
  "uid: 502",
  "gid: 20",
  "dir: /Users/grace",
  "shell: /bin/zsh",
  "gecos: Grace Hopper",
  "",
  "name: ada",
  "password: ********",
  "uid: 501",
  "gid: 20",
  "dir: /Users/ada",
  "shell: /bin/zsh",
  "gecos: Ada Lovelace",
  ""
].join("\n");

test("macOS resolves the current user from the process and others through dscacheutil", async () => {
  const calls = [];
  const options = {
    platform: "darwin",
    readFileFn: async () => { throw new Error("macOS must not read passwd files"); },
    userInfo: () => ({ gid: 20, homedir: "/Users/ada", shell: "/bin/zsh", uid: 501, username: "ada" }),
    async execFileFn(command, args) {
      calls.push([command, ...args]);
      return { stdout: DSCACHEUTIL_USERS.split("\n\n")[0] + "\n" };
    }
  };
  assert.deepEqual(await resolveOsUser("ada", options), {
    displayName: "ada", gid: 20, home: "/Users/ada", shell: "/bin/zsh", uid: 501, username: "ada"
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(await resolveOsUser("grace", options), {
    displayName: "Grace Hopper", gid: 20, home: "/Users/grace", shell: "/bin/zsh", uid: 502, username: "grace"
  });
  assert.deepEqual(calls, [["dscacheutil", "-q", "user", "-a", "name", "grace"]]);
  await assert.rejects(resolveOsUser("nobody-here", { ...options, execFileFn: async () => ({ stdout: "" }) }), {
    code: "vibe64_os_user_not_found"
  });
});

test("macOS lists users through dscacheutil", async () => {
  const users = await listOsUsers({
    platform: "darwin",
    async execFileFn(command, args) {
      assert.equal(command, "dscacheutil");
      assert.deepEqual(args, ["-q", "user"]);
      return { stdout: DSCACHEUTIL_USERS };
    }
  });
  assert.deepEqual(users.map((user) => [user.username, user.uid, user.home]), [
    ["ada", 501, "/Users/ada"],
    ["grace", 502, "/Users/grace"]
  ]);
});

test("OS user eligibility rejects obvious service accounts without treating UID as identity", () => {
  assert.deepEqual(osUserEligibility({
    home: "/home/deploybot",
    shell: "/bin/bash",
    uid: 1003,
    username: "deploybot"
  }), {
    eligible: true,
    reasons: []
  });

  assert.deepEqual(osUserEligibility({
    home: "/nonexistent",
    shell: "/usr/sbin/nologin",
    uid: 1003,
    username: "www-data"
  }), {
    eligible: false,
    reasons: ["non_login_shell", "obvious_service_account"]
  });
});
