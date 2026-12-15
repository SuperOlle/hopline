"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const load = require("./load");
const indexedDbFixture = require("./indexeddb");

const scripts = ["identities.js", "device_key.js", "vault.js", "key_rotation.js"];
const repo = "someone/vault";
const hostKey = "hopline-host-key-server.example:22";
const canonical = value => JSON.parse(JSON.stringify(value));

function memoryStorage() {
  const values = new Map();
  const storage = {
    failOn: null,
    getItem: key => values.get(key) ?? null,
    setItem(key, value) {
      if (storage.failOn === key) {
        storage.failOn = null;
        throw Error("Simulated crash while writing " + key);
      }
      values.set(key, String(value));
    },
    removeItem: key => values.delete(key),
    key: index => [...values.keys()][index] ?? null,
    get length() { return values.size; }
  };
  return { storage, values };
}

async function fixture({ password = "" } = {}) {
  const disk = new Map(), databases = new Map();
  const { storage, values } = memoryStorage();
  const io = { failWrite: null };
  const api = load(scripts, `
    deviceVaultFile = async (action, path, text) => vaultIo(action, path, text);
    listDeviceVaultFiles = async () => vaultIo("list");
    deviceVaultIndex = null;
    ({ protectDeviceKey, unprotectDeviceKey, importDeviceKey, unlockDeviceKey, loadDeviceVault, writeDeviceVault,
      sealDeviceSecret, readDeviceSecret, saveHostTrust, readHostTrust, rotateDeviceKey, finishDeviceKeyRotation,
      credentialRecords, deviceKeyCipher, sealIdentity, sealVaultFile, pruneDeviceVaultFiles,
      // A crashed process never runs its cleanup.
      crash: () => { const cleanup = abandonRotation; abandonRotation = async () => { abandonRotation = cleanup; }; },
      setKey: key => { identityStorageKey = key; },
      hostTrustStorageKey,
      restart: () => { identityStorageKey = undefined; deviceKeyRotation = null; deviceVaultFiles = new Map(); cachedMetaSalt = null; } });
  `, {
    indexedDB: indexedDbFixture(databases),
    localStorage: storage,
    vaultIo: async (action, path, text) => {
      if (action === "read") {
        if (!disk.has(path)) throw Error("Missing vault file " + path);
        return disk.get(path);
      }
      if (action === "remove") return disk.delete(path);
      if (action === "list") return [...disk.keys()].filter(path => /^(connections|identities|snippets)\/[a-f0-9-]{36}\.json$/.test(path));
      if (io.failWrite?.(path)) throw Error("Simulated write failure");
      disk.set(path, text);
    }
  });
  const wrappingKey = await api.importDeviceKey(crypto.getRandomValues(new Uint8Array(32)));
  const adapter = {
    secureStore: {
      async wrap(bytes) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, wrappingKey, bytes);
        return new Uint8Array(Buffer.concat([iv, Buffer.from(cipher)]));
      },
      async unwrap(blob) {
        return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: blob.subarray(0, 12) },
          wrappingKey, blob.subarray(12)));
      }
    }
  };

  // A pre-rotation profile: the wrapped key has no keyId, like keys migrated in 1.44.
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const record = await api.protectDeviceKey(bytes, adapter.secureStore, { usePlatform: true, password });
  databases.set("hopline-identities", new Map([["protected-device-key-v1", record]]));
  const oldKey = await api.importDeviceKey(bytes);
  api.setKey(oldKey);

  const identity = { id: "4d9a3f0e-8a6c-4a51-9b7c-2f7d1e0c9a11", name: "Admin", user: "root" };
  identity.credentials = await api.sealIdentity(identity.id, { password: "server password", key: "" });
  const shared = { id: "b2a7c3d4-1111-4222-8333-944455556666", name: "Deploy", user: "deploy" };
  shared.credentials = await api.sealIdentity(shared.id, { password: "", key: "-----BEGIN OPENSSH PRIVATE KEY-----" });
  const connections = Array.from({ length: 12 }, (_, i) => ({
    id: crypto.randomUUID(), name: "Server " + i, host: "10.0.0." + i, port: 22, user: "", identityId: identity.id
  }));
  const snippet = { id: crypto.randomUUID(), name: "Disk", script: "df -h" };
  await api.writeDeviceVault({
    repo, nativeVaultsOnly: true, identitiesScoped: true,
    scratch: connections.slice(0, 8), localIdentities: [identity], localSnippets: [snippet],
    workspaces: { [repo]: {
      local: connections.slice(8), base: connections.slice(8), relayIdentities: [shared], baseIdentities: [shared],
      snippets: [], baseSnippets: [], pulled: true,
      accessToken: await api.sealDeviceSecret("github-token:" + repo, "github_pat_example"),
      relayVaultKey: await api.sealDeviceSecret("relay-vault:" + repo, "hopline-v1-" + "A".repeat(43))
    } }
  });
  await api.saveHostTrust(hostKey, { fingerprint: "SHA256:example", algorithm: "ssh-ed25519" });
  storage.setItem("mcp-access-token", JSON.stringify(await api.sealDeviceSecret("mcp-access-token", "m".repeat(43))));

  // Everything a user can see, decrypted with whichever key is unlocked.
  async function snapshot() {
    const vault = await api.loadDeviceVault({}, { verifyOnly: true });
    const state = vault.workspaces[repo];
    const identities = [...vault.localIdentities, ...state.relayIdentities];
    return canonical({
      connections: [...vault.scratch, ...state.local].map(({ name, host, identityId }) => ({ name, host, identityId })),
      identities: await Promise.all(identities.map(async row =>
        ({ name: row.name, ...await api.readDeviceSecret(row.id, row.credentials) }))),
      snippets: vault.localSnippets.map(({ name, script }) => ({ name, script })),
      token: await api.readDeviceSecret("github-token:" + repo, state.accessToken),
      vaultKey: await api.readDeviceSecret("relay-vault:" + repo, state.relayVaultKey),
      mcp: await api.readDeviceSecret("mcp-access-token", JSON.parse(storage.getItem("mcp-access-token"))),
      host: await api.readHostTrust(hostKey)
    });
  }
  const verify = () => api.loadDeviceVault({}, { verifyOnly: true });
  const before = await snapshot();
  assert.equal(before.connections.length, 12);
  return { api, adapter, databases, disk, values, storage, io, oldKey, record, snapshot, verify, before, password };
}

const savedRecord = databases => databases.get("hopline-identities").get("protected-device-key-v1");

test("rotation re-encrypts every device item and reopens with the new key after restart", async () => {
  const { api, adapter, databases, disk, values, record, snapshot, verify, before } = await fixture();
  const oldFiles = new Map(disk);
  const rotated = await api.rotateDeviceKey(adapter, record);
  assert.equal(typeof rotated.keyId, "string");
  assert.deepEqual(savedRecord(databases), rotated);
  assert.equal(databases.get("hopline-identities").has("pending-device-key-v1"), false);
  assert.equal(values.has("hopline-key-rotation"), false);
  assert.equal(disk.size, oldFiles.size);
  for (const path of oldFiles.keys()) assert.equal(disk.has(path), false, "old file " + path + " was deleted");
  assert.deepEqual(await snapshot(), before);

  api.restart();
  await api.unlockDeviceKey(adapter, {}, verify);
  assert.equal(await api.finishDeviceKeyRotation(savedRecord(databases)), "none");
  assert.deepEqual(await snapshot(), before);
});

test("after rotation the old key cannot decrypt any current file or stored secret", async () => {
  const { api, adapter, disk, values, oldKey, record, snapshot } = await fixture();
  await api.rotateDeviceKey(adapter, record);
  const old = api.deviceKeyCipher(oldKey);
  let checked = 0;
  for (const [path, text] of disk) {
    const file = JSON.parse(text);
    await assert.rejects(old.open("Relay vault file:" + JSON.stringify([path, file.name]), file.ciphertext));
    checked++;
  }
  await assert.rejects(old.open("hopline-vault-index", values.get("hopline-vault-index")));
  await assert.rejects(old.open("mcp-access-token", JSON.parse(values.get("mcp-access-token"))));
  assert.equal(values.has(hostKey), false, "plaintext host key name must not be stored");
  const hashedHostKey = await api.hostTrustStorageKey(hostKey);
  await assert.rejects(old.open(hashedHostKey, values.get(hashedHostKey).slice("encrypted:".length)));
  const state = (await api.loadDeviceVault({}, { verifyOnly: true })).workspaces[repo];
  await assert.rejects(old.open("github-token:" + repo, state.accessToken));
  await assert.rejects(old.open("relay-vault:" + repo, state.relayVaultKey));
  for (const row of state.relayIdentities) await assert.rejects(old.open(row.id, row.credentials));
  assert.equal(checked, 15);
  api.setKey(oldKey);
  await assert.rejects(snapshot());
});

test("rotation deletes leftover vault files that no index refers to", async () => {
  const { api, adapter, disk, oldKey, record, snapshot, before } = await fixture();
  // Old-key files from an earlier version or an interrupted write, not listed in the index.
  const leftovers = [];
  for (const kind of ["connections", "identities", "snippets"]) {
    const path = kind + "/" + crypto.randomUUID() + ".json";
    const row = { id: crypto.randomUUID(), name: "Leftover " + kind, host: "old.example" };
    disk.set(path, JSON.stringify(await api.sealVaultFile(path, row)) + "\n");
    leftovers.push(path);
  }
  disk.set("connections/notes.txt", "not a vault file");
  await api.rotateDeviceKey(adapter, record);
  for (const path of leftovers) assert.equal(disk.has(path), false, "leftover " + path + " was deleted");
  assert.equal(disk.get("connections/notes.txt"), "not a vault file");
  const old = api.deviceKeyCipher(oldKey);
  for (const [path, text] of disk) {
    if (!path.endsWith(".json")) continue;
    const file = JSON.parse(text);
    await assert.rejects(old.open("Relay vault file:" + JSON.stringify([path, file.name]), file.ciphertext));
  }
  assert.deepEqual(await snapshot(), before);
});

test("a rotation that fails after some files leaves the old key and vault authoritative", async () => {
  const { api, adapter, databases, disk, values, record, snapshot, before, verify } = await fixture();
  const oldFiles = new Map(disk), oldValues = new Map(values);
  await assert.rejects(api.rotateDeviceKey(adapter, record, "", {
    afterFile: count => { if (count === 3) throw Error("Simulated failure after 3 files"); }
  }), /after 3 files/);
  assert.deepEqual(savedRecord(databases), record);
  assert.deepEqual(disk, oldFiles);
  assert.deepEqual(values, oldValues);
  assert.deepEqual(await snapshot(), before);

  api.restart();
  await api.unlockDeviceKey(adapter, {}, verify);
  assert.deepEqual(await snapshot(), before);
});

test("a crash during rotation is discarded at startup and the old key still opens the vault", async () => {
  const { api, adapter, databases, disk, values, record, snapshot, before, verify } = await fixture();
  const oldFiles = new Map(disk);
  // The process stops after the fifth file and never cleans up.
  api.crash();
  await assert.rejects(api.rotateDeviceKey(adapter, record, "", {
    afterFile: count => { if (count === 5) throw Error("Process stopped"); }
  }), /Process stopped/);
  assert.ok(values.has("hopline-key-rotation"));
  assert.ok(disk.size > oldFiles.size);
  api.restart();
  await api.unlockDeviceKey(adapter, {}, verify);
  assert.equal(await api.finishDeviceKeyRotation(savedRecord(databases)), "discarded");
  assert.deepEqual(savedRecord(databases), record);
  assert.deepEqual(disk, oldFiles);
  assert.equal(values.has("hopline-key-rotation"), false);
  assert.deepEqual(await snapshot(), before);
});

test("a crash after the key switch is finished at startup", async () => {
  const { api, adapter, databases, disk, storage, values, record, snapshot, before, verify } = await fixture();
  const oldFiles = new Map(disk);
  storage.failOn = "hopline-vault-index";
  const rotated = await api.rotateDeviceKey(adapter, record);
  assert.equal(typeof rotated.keyId, "string");
  assert.ok(values.has("hopline-key-rotation"));
  api.restart();
  await api.unlockDeviceKey(adapter, {}, verify).catch(() => {});
  assert.equal(await api.finishDeviceKeyRotation(savedRecord(databases)), "finished");
  for (const path of oldFiles.keys()) assert.equal(disk.has(path), false);
  assert.deepEqual(await snapshot(), before);
});

test("localStorage writes lost after the key commit come back at the next start", async () => {
  const { api, adapter, databases, values, record, snapshot, before, verify } = await fixture();
  const onDisk = new Map(values);
  await api.rotateDeviceKey(adapter, record);
  // Android WebView writes localStorage to disk a few seconds after a change; the app was
  // stopped before that, so every item is back to its old-key value. The key commit was not lost.
  values.clear();
  for (const [key, value] of onDisk) values.set(key, value);
  // A host the person forgot after the rotation stays forgotten.
  const hashedHostKey = await api.hostTrustStorageKey(hostKey);
  values.delete(hashedHostKey);
  api.restart();
  await api.unlockDeviceKey(adapter, {}, verify);
  assert.equal(await api.finishDeviceKeyRotation(savedRecord(databases)), "restored");
  assert.deepEqual(await snapshot(), { ...before, host: null });
  assert.equal(values.has(hashedHostKey), false);
  assert.ok(databases.get("hopline-identities").has("rotated-storage-v1"), "kept until a start reads it back");

  api.restart();
  await api.unlockDeviceKey(adapter, {}, verify);
  assert.equal(await api.finishDeviceKeyRotation(savedRecord(databases)), "none");
  assert.equal(databases.get("hopline-identities").has("rotated-storage-v1"), false);
  assert.deepEqual(await snapshot(), { ...before, host: null });
});

test("a save keeps the files the old index uses until a start has read the new index", async () => {
  const { api, disk, values, oldKey, snapshot, before } = await fixture();
  const indexBefore = values.get("hopline-vault-index");
  const oldFiles = new Set(disk.keys());
  const vault = await api.loadDeviceVault({});
  const removed = vault.scratch.pop();
  await api.writeDeviceVault(vault);
  for (const path of oldFiles) assert.ok(disk.has(path), "old file " + path + " is kept for now");

  // The new index never reached the disk: the old one still opens, with all its files.
  values.set("hopline-vault-index", indexBefore);
  api.restart();
  api.setKey(oldKey);
  await api.loadDeviceVault({});
  assert.equal(await api.pruneDeviceVaultFiles(), 0);
  assert.deepEqual(await snapshot(), before);

  // Saved again and read back at the next start: the file of the removed connection goes.
  const again = await api.loadDeviceVault({});
  again.scratch = again.scratch.filter(row => row.id !== removed.id);
  await api.writeDeviceVault(again);
  const count = disk.size;
  api.restart();
  api.setKey(oldKey);
  await api.loadDeviceVault({});
  assert.equal(await api.pruneDeviceVaultFiles(), 1);
  assert.equal(disk.size, count - 1);
  assert.deepEqual((await snapshot()).connections.length, 11);
});

test("a write failure during rotation removes the new files and keeps the old ones", async () => {
  const { api, adapter, databases, disk, io, record, snapshot, before } = await fixture();
  const oldFiles = new Map(disk);
  let writes = 0;
  io.failWrite = () => ++writes === 7;
  await assert.rejects(api.rotateDeviceKey(adapter, record), /Simulated write failure/);
  assert.deepEqual(savedRecord(databases), record);
  assert.deepEqual(disk, oldFiles);
  assert.deepEqual(await snapshot(), before);
});

test("password-protected rotation requires the master password and keeps both protections", async () => {
  const password = "the correct master password";
  const { api, adapter, databases, record, snapshot, before, verify } = await fixture({ password });
  await assert.rejects(api.rotateDeviceKey(adapter, record, "wrong password"), /incorrect/);
  assert.deepEqual(savedRecord(databases), record);
  const rotated = await api.rotateDeviceKey(adapter, record, password);
  assert.equal(rotated.protection, "both");
  api.restart();
  await assert.rejects(api.unlockDeviceKey(adapter, { password: "wrong password" }, verify), /incorrect/);
  await api.unlockDeviceKey(adapter, { password }, verify);
  assert.deepEqual(await snapshot(), before);
});
