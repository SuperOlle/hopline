"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const load = require("./load");
const indexedDbFixture = require("./indexeddb");

const scripts = ["identities.js", "device_key.js", "vault.js"];
const password = "the correct master password";
const keyFile = "connections/7e29b7be-f739-417d-9cf9-7bed08305e86.json";

// A device with Hopline's IndexedDB, vault files and secure store, all in memory.
async function fixture() {
  const values = new Map(), disk = new Map(), databases = new Map();
  const api = load(scripts, `
    deviceVaultFile = async (action, path) => getFile(action, path);
    ({ protectDeviceKey, unprotectDeviceKey, importDeviceKey, unlockDeviceKey, updateDeviceProtection,
      credentialRecords, loadDeviceVault, sealVaultFile, sealDeviceSecret,
      setKey: key => { identityStorageKey = key; } });
  `, {
    indexedDB: indexedDbFixture(databases),
    localStorage: { getItem: key => values.get(key) ?? null },
    getFile: async (action, path) => { assert.equal(action, "read"); return disk.get(path); }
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
  const row = { name: "Existing connection", host: "localhost", port: 22 };
  // Saves one connection with the unlocked key, as Hopline does after the first start.
  const store = async () => {
    disk.set(keyFile, JSON.stringify(await api.sealVaultFile(keyFile, row)));
    values.set("hopline-vault-index", await api.sealDeviceSecret("hopline-vault-index", {
      scratch: [keyFile], localIdentities: [], workspaces: {}, nativeVaultsOnly: true, identitiesScoped: true
    }));
  };
  const verify = async () => {
    const vault = await api.loadDeviceVault({ workspaces: {}, scratch: [], localIdentities: [] }, { verifyOnly: true });
    if (values.has("hopline-vault-index")) assert.equal(vault.scratch[0].host, row.host);
  };
  const keys = () => [...(databases.get("hopline-identities")?.keys() ?? [])];
  return { api, adapter, store, verify, keys };
}

test("device-key wrappers round-trip and reject wrong passwords or tampered blobs", async () => {
  const { api, adapter } = await fixture();
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  for (const [usePlatform, secret] of [[true, ""], [false, password], [true, password]]) {
    const record = await api.protectDeviceKey(bytes, adapter.secureStore, { usePlatform, password: secret });
    assert.deepEqual(await api.unprotectDeviceKey(record, adapter.secureStore, secret), bytes);
    if (secret) await assert.rejects(api.unprotectDeviceKey(record, adapter.secureStore, "incorrect password"), /incorrect/);
    const tampered = Buffer.from(record.payload, "base64");
    tampered[tampered.length - 1] ^= 1;
    await assert.rejects(api.unprotectDeviceKey({ ...record, payload: tampered.toString("base64") }, adapter.secureStore, secret));
  }
});

test("a new device gets a wrapped key with a key id that reopens the vault after restart", async () => {
  const { api, adapter, store, verify, keys } = await fixture();
  const first = await api.unlockDeviceKey(adapter, { usePlatform: true }, verify);
  assert.equal(first.protection, "platform");
  assert.ok(first.keyId);
  assert.deepEqual(keys(), ["protected-device-key-v1"]);
  await store();
  api.setKey(undefined);
  assert.equal(JSON.stringify(await api.unlockDeviceKey(adapter, {}, verify)), JSON.stringify(first));
  await verify();
});

test("changing or disabling a master password requires the current password", async () => {
  const { api, adapter, store, verify } = await fixture();
  const first = await api.unlockDeviceKey(adapter, { usePlatform: false, password }, verify);
  await store();
  await assert.rejects(api.updateDeviceProtection(adapter, first, "wrong", { usePlatform: true }), /incorrect/);
  const disabled = await api.updateDeviceProtection(adapter, first, password, { usePlatform: true });
  assert.equal(disabled.protection, "platform");
  assert.equal(disabled.keyId, first.keyId);
  api.setKey(undefined);
  await api.unlockDeviceKey(adapter, {}, verify);
  await verify();
});

test("a failed read-back of the first key saves no device key and can retry", async () => {
  const { api, adapter, verify, keys } = await fixture();
  const unwrap = adapter.secureStore.unwrap;
  let calls = 0;
  adapter.secureStore.unwrap = async value => {
    if (++calls === 2) throw Error("Readback failed");
    return unwrap(value);
  };
  await assert.rejects(api.unlockDeviceKey(adapter, { usePlatform: true }, verify), /Readback failed/);
  assert.equal(keys().includes("protected-device-key-v1"), false);
  await api.unlockDeviceKey(adapter, { usePlatform: true }, verify);
  assert.deepEqual(keys(), ["protected-device-key-v1"]);
});
