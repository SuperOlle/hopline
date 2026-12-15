"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const load = require("./load");

const row = { id: "server", name: "Server", host: "localhost", user: "", port: 22 };
const files = ["connections.js", "identities.js", "device_key.js", "vault.js", "workspace.js"];
const canonical = value => JSON.parse(JSON.stringify(value));
const newFields = {
  forwards: [{ localPort: 8080, remoteHost: "web.internal", remotePort: 80 }],
  laterField: { setting: [1, "two"] },
};

test("vault files round-trip, bind the cleartext name and reject tampering or the wrong key", async () => {
  const { createRelayVaultKey, importRelayVaultKey, remoteVaultCipher, sealVaultFile, openVaultFile } =
    load(files, "({ createRelayVaultKey, importRelayVaultKey, remoteVaultCipher, sealVaultFile, openVaultFile })");
  const cipher = remoteVaultCipher(await importRelayVaultKey(createRelayVaultKey()));
  const other = remoteVaultCipher(await importRelayVaultKey(createRelayVaultKey()));
  const path = "connections/server.json";
  const sealed = await sealVaultFile(path, row, cipher.seal);
  assert.deepEqual(canonical(await openVaultFile(path, sealed, cipher.open)), row);
  const bytes = Buffer.from(sealed.ciphertext, "base64");
  bytes[bytes.length - 1] ^= 1;
  await assert.rejects(openVaultFile(path, { ...sealed, ciphertext: bytes.toString("base64") }, cipher.open), /vault key/);
  await assert.rejects(openVaultFile(path, { ...sealed, name: "Changed" }, cipher.open), /vault key/);
  await assert.rejects(openVaultFile(path, sealed, other.open), /Check your Hopline vault key/);
});

test("encrypted backup imports with the right passphrase and rejects the wrong one", async () => {
  let imported;
  const identity = { id: "identity", name: "Login", user: "test", password: "example", key: "" };
  const snippet = { id: "snippet", name: "Status", script: "uptime" };
  const jump = { ...row, id: "jump", name: "Bastion", host: "bastion.example" };
  const { exportWorkspace, importWorkspace, sealIdentity } = load(files, `
    identityStorageKey = crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    ({ exportWorkspace, importWorkspace, sealIdentity });
  `, {
    all: () => [{ ...row, identityId: identity.id, jumpHostId: jump.id, ...newFields }, jump],
    allIdentities: () => [identity], allSnippets: () => [snippet],
    prepareIdentity: async (id, name, user, values) => ({ ...values, id, name, user }),
    busy: false, syncApplying: false, vaultSwitching: false, data: { scratch: [], localIdentities: [] },
    updateData: async value => { imported = value; }, render() {},
  });
  identity.credentials = await sealIdentity(identity.id, identity);
  const passphrase = "a different password";
  const backup = await exportWorkspace(passphrase, "");
  await assert.rejects(importWorkspace(backup, "wrong passphrase", ""), /Check the passphrase/);
  assert.equal(imported, undefined);
  assert.deepEqual(canonical(await importWorkspace(backup, passphrase, "")), {
    connections: 2, identities: 1, snippets: 1,
  });
  assert.equal(imported.scratch[0].host, row.host);
  assert.equal(imported.scratch[0].identityId, imported.localIdentities[0].id);
  assert.equal(imported.scratch[0].jumpHostId, imported.scratch[1].id);
  assert.deepEqual(canonical(imported.scratch[0].forwards), newFields.forwards);
  assert.deepEqual(canonical(imported.scratch[0].laterField), newFields.laterField);
  assert.notEqual(imported.scratch[1].id, jump.id);
  assert.equal(imported.localIdentities[0].password, identity.password);
  assert.equal(imported.localSnippets[0].script, snippet.script);
});

test("connection fields from newer versions survive the sync file, merging and saving", () => {
  const { profile, validateMobile, mergeProfiles } =
    load(["connections.js"], "({ profile, validateMobile, mergeProfiles })");
  const later = { ...row, ...newFields, jumpHostIds: ["hop-1", "hop-2"] };
  const [read] = validateMobile({ version: 1, connections: [later] });
  assert.deepEqual(canonical(read), canonical(later));
  assert.deepEqual(canonical(profile(read)), canonical(read));
  const edited = { ...read, name: "Edited here" };
  assert.deepEqual(canonical(mergeProfiles([read], [edited], [read]).merged), [canonical(edited)]);
  // One jump host stays in the field every release reads; a chain uses jumpHostIds.
  assert.deepEqual(canonical(profile({ ...row, jumpHostIds: ["hop-1"] })), { ...row, jumpHostId: "hop-1" });
  assert.equal(profile({ ...row, jumpHostId: "hop-1" }).jumpHostIds, undefined);
  assert.throws(() => profile({ ...row, jumpHostIds: ["a", "b", "c", "d", "e"] }), /at most 4/);
  assert.throws(() => profile({ ...row, jumpHostIds: ["a", "a"] }), /once/);
  assert.throws(() => profile({ ...row, forwards: [{ localPort: 80, remoteHost: "web", remotePort: 80 }] }), /1024/);
  assert.throws(() => profile({ ...row, forwards: [newFields.forwards[0], newFields.forwards[0]] }), /once/);
  assert.throws(() => profile({ ...row, "bad key": 1 }), /extra data/);
});

test("sync merges independent edits and deletions and reports edit or deletion conflicts", () => {
  const merge = load(["connections.js"], "mergeProfiles");
  const local = { ...row, name: "Local edit" };
  const remote = { ...row, name: "Remote edit" };
  const result = (here, there) => canonical(merge([row], here, there));
  assert.deepEqual(result([local], [row]), { merged: [local], conflicts: [] });
  assert.deepEqual(result([row], [remote]), { merged: [remote], conflicts: [] });
  assert.deepEqual(result([local], [remote]), {
    merged: [], conflicts: [{ id: row.id, name: local.name, remote }],
  });
  assert.deepEqual(result([], [row]), { merged: [], conflicts: [] });
  assert.deepEqual(result([row], []), { merged: [], conflicts: [] });
  assert.deepEqual(result([], []), { merged: [], conflicts: [] });
  assert.deepEqual(result([local], []), { merged: [], conflicts: [{ id: row.id, name: local.name }] });
});

test("a repository GitHub cannot open is named in the error, so a typo shows", async () => {
  const { github, repoName } = load(["connections.js"], "({ github, repoName })", { AbortSignal, Response });
  const missing = async () => new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  const repo = repoName("https://github.com/Someone/Wrong-Repo.git");
  await assert.rejects(github(repo, "token", missing).settings(),
    { message: "GitHub could not open the repository someone/wrong-repo. Check the spelling and that the token is approved for this repository." });
});

test("jump chains name each hop, refuse cycles and hops that use jump hosts", () => {
  const { profile, connectionJumpChain, validateConnectionJump } =
    load(["connections.js"], "({ profile, connectionJumpChain, validateConnectionJump })");
  const hops = ["one", "two", "three"].map(id => ({ ...row, id, name: id }));
  const target = profile({ ...row, jumpHostIds: hops.map(hop => hop.id) });
  assert.deepEqual(canonical(connectionJumpChain(target, [target, ...hops]).map(hop => hop.id)), ["one", "two", "three"]);
  assert.throws(() => connectionJumpChain(target, hops.slice(1)), /unavailable/);
  assert.throws(() => connectionJumpChain({ ...target, jumpHostIds: ["one", target.id] }, [target, ...hops]), /itself/);
  const indirect = { ...hops[1], jumpHostId: "one" };
  assert.throws(() => connectionJumpChain(target, [target, hops[0], indirect, hops[2]]), /connect directly/);
  assert.throws(() => validateConnectionJump(target, [target, ...hops, { ...row, id: "four", jumpHostId: target.id }]),
    /must connect directly/);
});

test("jump hosts must be in the same vault and connect directly", () => {
  const { profile, connectionJumpHost, validateConnectionJump } =
    load(["connections.js"], "({ profile, connectionJumpHost, validateConnectionJump })");
  const jump = { ...row, id: "jump", name: "Jump" };
  const target = profile({ ...row, jumpHostId: jump.id });
  assert.equal(target.jumpHostId, jump.id);
  assert.equal(connectionJumpHost(target, [target, jump]), jump);
  assert.throws(() => connectionJumpHost(target, []), /unavailable/);
  const cycle = { ...jump, jumpHostId: target.id };
  assert.throws(() => connectionJumpHost(target, [cycle]), /itself/);
  assert.throws(() => connectionJumpHost(target, [{ ...jump, jumpHostId: "third" }]), /connect directly/);
  assert.throws(() => validateConnectionJump({ ...jump, jumpHostId: "third" },
    [target, { ...row, id: "third" }]), /must connect directly/);
});

test("the encrypted vault index reopens its files without rewriting them", async () => {
  const values = new Map();
  const localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
  const path = "connections/7e29b7be-f739-417d-9cf9-7bed08305e86.json";
  const disk = new Map();
  const index = {
    scratch: [path], localIdentities: [], workspaces: {}, nativeVaultsOnly: true, identitiesScoped: true,
  };
  const api = load(files, `
    identityStorageKey = crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    deviceVaultFile = async (action, path) => getFile(action, path);
    ({ sealVaultFile, sealDeviceSecret, readDeviceSecret, loadDeviceVault });
  `, {
    localStorage,
    getFile: (action, path) => {
      assert.equal(action, "read");
      return disk.get(path);
    },
  });
  const stored = JSON.stringify(await api.sealVaultFile(path, row));
  disk.set(path, stored);
  const sealed = await api.sealDeviceSecret("hopline-vault-index", index);
  values.set("hopline-vault-index", sealed);
  assert.deepEqual(canonical((await api.loadDeviceVault({})).scratch), [row]);
  assert.equal(values.get("hopline-vault-index"), sealed);
  assert.deepEqual(canonical(await api.readDeviceSecret("hopline-vault-index", sealed)), index);
  assert.equal(disk.get(path), stored);
});

test("a tunnel saved with an empty host reaches localhost, and errors name the field", () => {
  const { profile } = load(["connections.js"], "({ profile })");
  const saved = profile({ ...row, forwards: [{ localPort: "8080", remoteHost: "  ", remotePort: "80" }] });
  assert.deepEqual(canonical(saved.forwards), [{ localPort: 8080, remoteHost: "localhost", remotePort: 80 }]);
  assert.deepEqual(canonical(profile({ ...row, forwards: [{ localPort: 8080, remotePort: 80 }] }).forwards)[0].remoteHost, "localhost");
  const fails = (forwards, index, field, message) => assert.throws(() => profile({ ...row, forwards }),
    error => { assert.match(error.message, message); assert.deepEqual(canonical(error.forward), { index, field }); return true; });
  // Ports have no default: empty is an error on that field, never port 0.
  fails([{ localPort: "", remoteHost: "", remotePort: "80" }], 0, "localPort", /local port/);
  fails([{ localPort: "8080", remoteHost: "", remotePort: "" }], 0, "remotePort", /remote port/);
  fails([{ localPort: "8080", remoteHost: "bad host!", remotePort: "80" }], 0, "remoteHost", /remote host/);
  fails([{ localPort: 8080, remotePort: 80 }, { localPort: 8080, remotePort: 81 }], 1, "localPort", /once \(tunnel 2\)/);
});
