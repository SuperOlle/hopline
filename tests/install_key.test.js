"use strict";

const assert = require("node:assert/strict");
const { execSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const load = require("./load");

function loadBuildInstallKeyCommand() {
  const elements = new Map();
  const makeEl = () => ({
    hidden: false,
    checked: false,
    disabled: false,
    value: "",
    textContent: "",
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    style: { setProperty() {} },
    addEventListener() {},
    setAttribute() {},
    removeAttribute() {},
    replaceChildren() {},
    querySelectorAll() { return []; },
    querySelector() { return makeEl(); },
  });
  const api = load(["sessions.js"], "({ buildInstallKeyCommand })", {
    $: id => {
      if (!elements.has(id)) elements.set(id, makeEl());
      return elements.get(id);
    },
    window: { addEventListener() {}, visualViewport: { addEventListener() {}, height: 800, offsetTop: 0 }, innerHeight: 800 },
    document: { addEventListener() {}, querySelectorAll() { return []; }, fonts: { addEventListener() {} }, documentElement: { classList: { add() {} }, style: { setProperty() {} } }, activeElement: null },
    navigator: { userAgent: "" },
    HoplineCodeEditor: { CodeEditor: class {} },
    recentConnections() { return []; },
    all() { return []; },
    terminalSessions: [],
  });
  return api.buildInstallKeyCommand;
}

const buildInstallKeyCommand = loadBuildInstallKeyCommand();

test("buildInstallKeyCommand generates POSIX-safe sh/awk script without dash or gawk pitfalls", () => {
  const pub = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey1234567890 hopline-test";
  const cmd = buildInstallKeyCommand(pub);
  assert.ok(cmd.startsWith("sh -c '"), cmd);
  // $(( without a space is parsed as arithmetic expansion in dash and fails at parse time.
  assert.ok(!cmd.includes("$(("), "Install script must not contain $((");
  // IGNORECASE is a gawk-only extension ignored by mawk/nawk/busybox awk.
  assert.ok(!cmd.includes("IGNORECASE"), "Install script must not rely on gawk IGNORECASE");
  assert.ok(cmd.length < 4096, "Install command must stay under ssh_exec 4096-byte limit: " + cmd.length);

  assert.throws(() => buildInstallKeyCommand(""), /Invalid SSH public key/);
  assert.throws(() => buildInstallKeyCommand("ssh-ed25519 AAAA\necho pwn"), /Invalid SSH public key/);
});

test("buildInstallKeyCommand handles UTF-8 comments, installs idempotently, preserves existing keys, and sets permissions", (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX sh execution test runs on Unix hosts");
    return;
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hopline-install-key-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const key1 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyOne1234567890 café-host";
  const key2 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyTwo9876543210 second-host";
  const run = (pub) => execSync(buildInstallKeyCommand(pub), {
    env: { PATH: process.env.PATH, HOME: home },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  // 1) Fresh home with no ~/.ssh directory -> creates ~/.ssh (0700) and authorized_keys (0600).
  const out1 = run(key1);
  assert.match(out1, /^HOPLINE_OK:ADDED$/m);
  const sshDir = path.join(home, ".ssh");
  const ak = path.join(sshDir, "authorized_keys");
  assert.equal(fs.statSync(sshDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(ak).mode & 0o777, 0o600);
  assert.deepEqual(fs.readFileSync(ak, "utf8").trim().split("\n"), [key1]);

  // 2) Second install of same key (even with a different comment) -> idempotent ALREADY_PRESENT.
  const out2 = run("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyOne1234567890 other-comment");
  assert.match(out2, /^HOPLINE_OK:ALREADY_PRESENT$/m);
  assert.deepEqual(fs.readFileSync(ak, "utf8").trim().split("\n"), [key1]);

  // 3) Existing file without trailing newline -> adds newline before appending second key.
  fs.writeFileSync(ak, key1, { mode: 0o600 });
  const out3 = run(key2);
  assert.match(out3, /^HOPLINE_OK:ADDED$/m);
  assert.deepEqual(fs.readFileSync(ak, "utf8").trim().split("\n"), [key1, key2]);

  // 4) Non-writable authorized_keys reports HOPLINE_ERR:PERM instead of failing silently.
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    fs.chmodSync(ak, 0o400);
    try {
      const out4 = run("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyThree11111111 third");
      assert.match(out4, /^HOPLINE_ERR:PERM:/m);
    } finally {
      fs.chmodSync(ak, 0o600);
    }
  }
});
