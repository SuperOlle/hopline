"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const load = require("./load");
const canonical = v => JSON.parse(JSON.stringify(v));

const api = load(["connections.js", "ssh_config.js"], "({ parseSshConfig, tokenizeSshConfigLine, parseProxyJumpHop, parseLocalForwardArgs })");

test("tokenizeSshConfigLine handles comments, quotes, equals, and multiple tokens", () => {
  assert.deepEqual(canonical(api.tokenizeSshConfigLine("  # full line comment")), []);
  assert.deepEqual(canonical(api.tokenizeSshConfigLine('Host "my box" web-01 # inline comment')), ["Host", "my box", "web-01"]);
  assert.deepEqual(canonical(api.tokenizeSshConfigLine('IdentityFile="~/.ssh/my key"')), ["IdentityFile", "~/.ssh/my key"]);
  assert.deepEqual(canonical(api.tokenizeSshConfigLine("Port = 2222")), ["Port", "2222"]);
  assert.deepEqual(canonical(api.tokenizeSshConfigLine("LocalForward 127.0.0.1:8080 10.0.0.5:80")), ["LocalForward", "127.0.0.1:8080", "10.0.0.5:80"]);
});

test("parseSshConfig supports Include, wildcards/negation with first-value-wins, and skips Match blocks", () => {
  const bundle = {
    rootPath: "/home/u/.ssh/config",
    files: [
      {
        path: "/home/u/.ssh/config",
        text: [
          "Include conf.d/*.conf",
          "",
          "Host prod-web",
          "  HostName 10.0.1.10",
          "  Port 2222",
          "",
          "Host prod-* !prod-db",
          "  User deploy",
          "  Port 2200",
          "  ForwardAgent yes",
          "",
          "Host prod-db",
          "  HostName 10.0.1.20",
          "",
          "Match host *.internal",
          "  User matchuser",
          "",
          "Host *",
          "  User fallback",
          "  ServerAliveInterval 60"
        ].join("\n")
      },
      {
        path: "/home/u/.ssh/conf.d/01-included.conf",
        text: [
          "Host included-box",
          "  HostName 10.0.9.9",
          "  User incuser"
        ].join("\n")
      }
    ],
    includes: {
      "/home/u/.ssh/config::conf.d/*.conf": ["/home/u/.ssh/conf.d/01-included.conf"]
    },
    keyFiles: {}
  };

  const { entries, unsupportedOptions } = api.parseSshConfig(bundle);
  assert.deepEqual(canonical(entries.map(e => e.alias)), ["included-box", "prod-web", "prod-db"]);

  const inc = entries.find(e => e.alias === "included-box");
  assert.equal(inc.host, "10.0.9.9");
  assert.equal(inc.user, "incuser");
  assert.equal(inc.port, 22);

  // prod-web declared Port 2222 first, so prod-*'s Port 2200 must NOT override it (first value wins),
  // while User deploy from prod-* DOES apply before Host *'s fallback.
  const web = entries.find(e => e.alias === "prod-web");
  assert.equal(web.host, "10.0.1.10");
  assert.equal(web.port, 2222);
  assert.equal(web.user, "deploy");

  // prod-db is excluded by !prod-db, so it gets Host *'s User fallback.
  const db = entries.find(e => e.alias === "prod-db");
  assert.equal(db.user, "fallback");

  assert.ok(unsupportedOptions.includes("ForwardAgent"));
  assert.ok(unsupportedOptions.includes("ServerAliveInterval"));
  assert.ok(unsupportedOptions.includes("Match"));
});

test("parseSshConfig handles ProxyJump chains (aliases and user@host:port), LocalForward forms, and existing vault duplicates", () => {
  const text = [
    "Host bastion",
    "  HostName 192.0.2.1",
    "  User ops",
    "",
    "Host app",
    "  HostName 10.0.0.5",
    "  User deploy",
    "  Port 2202",
    "  ProxyJump bastion, admin@192.0.2.2:2222",
    "  LocalForward 8080 127.0.0.1:80",
    "  LocalForward 127.0.0.1:5432 db.internal:5432",
    "  LocalForward *:9090 localhost:9090",
    "  LocalForward [::1]:3000 [::1]:3000",
    "  LocalForward /tmp/sock /var/run/sock"
  ].join("\n");

  const existing = [{ id: "old-1", name: "Existing Bastion", host: "192.0.2.1", port: 22, user: "ops" }];
  const { entries, unsupportedOptions } = api.parseSshConfig(text, existing);

  const bastion = entries.find(e => e.alias === "bastion");
  assert.equal(bastion.alreadyInVault, true);
  assert.equal(bastion.selected, false);

  const synth = entries.find(e => e.isJumpTarget);
  assert.ok(synth, "Expected synthetic jump target for admin@192.0.2.2:2222");
  assert.equal(synth.host, "192.0.2.2");
  assert.equal(synth.port, 2222);
  assert.equal(synth.user, "admin");

  const app = entries.find(e => e.alias === "app");
  assert.equal(app.alreadyInVault, false);
  assert.equal(app.selected, true);
  assert.deepEqual(canonical(app.jumpRefs), ["bastion", synth.alias]);
  assert.deepEqual(canonical(app.forwards), [
    { localPort: 8080, remoteHost: "127.0.0.1", remotePort: 80 },
    { localPort: 5432, remoteHost: "db.internal", remotePort: 5432 },
    { localPort: 9090, remoteHost: "localhost", remotePort: 9090 },
    { localPort: 3000, remoteHost: "::1", remotePort: 3000 }
  ]);
  assert.ok(unsupportedOptions.some(w => w.includes("Unix socket")));
});
