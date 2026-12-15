"use strict";

// Device data-key rotation. Every device-encrypted item is re-encrypted with a new
// random key into new files or a journal first. The wrapped key record in IndexedDB is
// the single commit point: until it changes, the old key and old files stay
// authoritative; after it changes, startup finishes the journal. See PLATFORM.md.
const keyRotationJournalKey = "hopline-key-rotation";
const hostTrustStoragePrefix = "hopline-host-key-";
const mcpTokenStorageKey = "mcp-access-token";
let deviceKeyRotation = null;

function deviceStorageKeys() {
  const keys = [];
  for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i));
  return keys;
}

function readRotationJournal() {
  const text = localStorage.getItem(keyRotationJournalKey);
  if (text === null) return null;
  const journal = JSON.parse(text);
  if (journal?.version !== 1 || typeof journal.keyId !== "string" || !Array.isArray(journal.created))
    throw Error("The device-key rotation journal is damaged.");
  return journal;
}

function deviceKeyCipher(key) {
  return {
    seal: (id, secret) => encryptIdentity(key, JSON.stringify(secret), identityEncoder.encode(id)),
    open: async (id, encrypted) => JSON.parse(await decryptIdentity(key, encrypted, identityEncoder.encode(id))),
    async reseal(id, encrypted, to) {
      const text = await decryptIdentity(key, encrypted, identityEncoder.encode(id));
      return encryptIdentity(to, text, identityEncoder.encode(id));
    }
  };
}

// The localStorage items encrypted with the device key, as [storage key, value, reseal].
function deviceKeyStorageItems() {
  const items = [];
  const index = localStorage.getItem(vaultIndexKey);
  if (index !== null) items.push([vaultIndexKey, index]);
  const mcp = localStorage.getItem(mcpTokenStorageKey);
  if (mcp !== null) items.push([mcpTokenStorageKey, mcp]);
  const salt = typeof metaSaltStorageKey !== "undefined" ? localStorage.getItem(metaSaltStorageKey) : null;
  if (salt?.startsWith(encryptedHostTrust)) items.push([metaSaltStorageKey, salt]);
  for (const key of deviceStorageKeys().sort()) {
    const value = localStorage.getItem(key);
    if ((key.startsWith(hostTrustStoragePrefix) || (typeof metaVaultIndexPrefix !== "undefined" && key.startsWith(metaVaultIndexPrefix))) &&
        value?.startsWith(encryptedHostTrust)) items.push([key, value]);
  }
  return items;
}

async function resealStorageItem(key, value, from, to) {
  if (key === mcpTokenStorageKey) return JSON.stringify(await from.reseal(key, JSON.parse(value), to));
  if (key.startsWith(hostTrustStoragePrefix) ||
      (typeof metaSaltStorageKey !== "undefined" && key === metaSaltStorageKey) ||
      (typeof metaVaultIndexPrefix !== "undefined" && key.startsWith(metaVaultIndexPrefix)))
    return encryptedHostTrust + await from.reseal(key, value.slice(encryptedHostTrust.length), to);
  throw Error("Unknown device-encrypted item.");
}

async function verifyStorageItem(key, value, cipher) {
  if (key === vaultIndexKey) return cipher.open(key, value);
  if (key === mcpTokenStorageKey) return cipher.open(key, JSON.parse(value));
  return cipher.open(key, value.slice(encryptedHostTrust.length));
}

async function deleteStagedDeviceKey() {
  const db = await openCredentialStorage(deviceKeyDatabase, false);
  if (!db) return;
  await new Promise((resolve, reject) => {
    const transaction = db.transaction("keys", "readwrite");
    transaction.objectStore("keys").delete(stagedDeviceKeyId);
    transaction.oncomplete = () => { db.close(); resolve(); };
    transaction.onabort = () => { db.close(); reject(transaction.error); };
  });
}

async function applyRotationJournal(journal) {
  for (const [key, value] of Object.entries(journal.storage || {})) localStorage.setItem(key, value);
  if (typeof deviceVaultIndex !== "undefined" && journal.storage?.[vaultIndexKey])
    deviceVaultIndex = journal.storage[vaultIndexKey];
  await Promise.allSettled((journal.obsolete || []).map(path => deviceVaultFile("remove", path)));
  localStorage.removeItem(keyRotationJournalKey);
}

async function abandonRotation(journal) {
  if (journal) await Promise.allSettled(journal.created.map(path => deviceVaultFile("remove", path)));
  localStorage.removeItem(keyRotationJournalKey);
  await deleteStagedDeviceKey().catch(() => {});
}

// Run at startup after unlocking: finish a committed rotation or discard an uncommitted one.
async function finishDeviceKeyRotation(record) {
  const restored = await restoreRotatedStorage(record);
  const journal = readRotationJournal();
  if (!journal) return restored ? "restored" : "none";
  if (journal.keyId === record.keyId && journal.storage) {
    await applyRotationJournal(journal);
    await deleteStagedDeviceKey().catch(() => {});
    return "finished";
  }
  await abandonRotation(journal);
  return "discarded";
}

// The key commit is durable at once, localStorage is not: if Hopline stopped before
// localStorage reached the disk, items still sealed with the old key come back from the
// copy committed with the key. Once a start finds every item readable, the copy goes.
async function restoreRotatedStorage(record) {
  const { rotated } = await credentialRecords();
  if (!rotated) return false;
  let restored = false;
  if (rotated.keyId === record.keyId) {
    const current = deviceKeyCipher(identityStorageKey);
    for (const [key, value] of Object.entries(rotated.storage || {})) {
      // A missing item was removed on purpose (a forgotten host, a revoked token); only items
      // still sealed with the old key are stale.
      const stored = localStorage.getItem(key);
      if (stored === null || await verifyStorageItem(key, stored, current).then(() => true, () => false)) continue;
      localStorage.setItem(key, value);
      restored = true;
    }
  }
  if (!restored) await deleteRotatedStorage();
  return restored;
}

async function deleteRotatedStorage() {
  const db = await openCredentialStorage(deviceKeyDatabase, false);
  if (!db) return;
  await new Promise((resolve, reject) => {
    const transaction = db.transaction("keys", "readwrite");
    transaction.objectStore("keys").delete(rotatedStorageId);
    transaction.oncomplete = () => { db.close(); resolve(); };
    transaction.onabort = () => { db.close(); reject(transaction.error); };
  });
}

async function confirmCurrentDeviceKey(record, adapter, password, oldKey) {
  const bytes = await unprotectDeviceKey(record, adapter.secureStore, password);
  try { await verifySameDeviceKey(oldKey, await importDeviceKey(bytes)); }
  catch { throw Error("The device key could not be confirmed. Nothing was changed."); }
  finally { bytes.fill(0); }
}

async function rotateDeviceKey(adapter, current, password = "", { afterFile } = {}) {
  if (deviceKeyRotation) throw Error("The device key is already being rotated.");
  let finish;
  deviceKeyRotation = new Promise(resolve => { finish = resolve; });
  const oldKey = identityStorageKey;
  const newBytes = crypto.getRandomValues(new Uint8Array(32));
  const keyId = newDeviceKeyId();
  const journal = { version: 1, keyId, created: [] };
  let committed = false, journalWritten = false;
  const moved = new Map();
  let filesDone = 0;
  try {
    if (!oldKey) throw Error("Unlock Hopline to rotate the device key.");
    if (readRotationJournal()) throw Error("Restart Hopline to finish the previous device-key rotation.");
    await confirmCurrentDeviceKey(current, adapter, password, oldKey);
    const from = deviceKeyCipher(oldKey);
    const newKey = await importDeviceKey(newBytes);
    const to = deviceKeyCipher(newKey);
    const items = deviceKeyStorageItems();
    const before = JSON.stringify(items);
    localStorage.setItem(keyRotationJournalKey, JSON.stringify(journal));
    journalWritten = true;
    const storage = {}, obsolete = [];

    const indexText = localStorage.getItem(vaultIndexKey);
    if (indexText !== null) {
      const index = await from.open(vaultIndexKey, indexText);
      for (const [repo, state] of Object.entries(index.workspaces || {})) {
        if (state.accessToken) state.accessToken = await from.reseal("github-token:" + repo, state.accessToken, newKey);
        if (state.relayVaultKey) state.relayVaultKey = await from.reseal("relay-vault:" + repo, state.relayVaultKey, newKey);
      }
      const next = await transformVaultData(index, (kind, path) => {
        if (!vaultFilePattern.test(path) || !path.startsWith(kind + "/")) throw Error("Invalid device vault index.");
        if (!moved.has(path)) moved.set(path, (async () => {
          const row = await openVaultFile(path, JSON.parse(await deviceVaultFile("read", path)), from.open);
          if (kind === "identities" && row.credentials) row.credentials = await from.reseal(row.id, row.credentials, newKey);
          const target = kind + "/" + crypto.randomUUID() + ".json";
          journal.created.push(target);
          localStorage.setItem(keyRotationJournalKey, JSON.stringify(journal));
          const text = JSON.stringify(await sealVaultFile(target, row, to.seal)) + "\n";
          await deviceVaultFile("write", target, text);
          // Verify the stored file, not the in-memory copy.
          const check = await openVaultFile(target, JSON.parse(await deviceVaultFile("read", target)), to.open);
          if (JSON.stringify(check) !== JSON.stringify(row)) throw Error("A re-encrypted vault file did not verify.");
          if (kind === "identities" && check.credentials) await to.open(check.id, check.credentials);
          obsolete.push(path);
          await afterFile?.(++filesDone);
          return target;
        })());
        return moved.get(path);
      });
      for (const [repo, state] of Object.entries(next.workspaces || {})) {
        if (state.accessToken) await to.open("github-token:" + repo, state.accessToken);
        if (state.relayVaultKey) await to.open("relay-vault:" + repo, state.relayVaultKey);
      }
      storage[vaultIndexKey] = await to.seal(vaultIndexKey, next);
    }
    // Files no index refers to (left by earlier versions or interrupted writes) still hold
    // old-key data, so they are deleted with the old files.
    const created = new Set(journal.created);
    for (const path of await listDeviceVaultFiles())
      if (!moved.has(path) && !created.has(path)) obsolete.push(path);
    for (const [key, value] of items) {
      if (key !== vaultIndexKey) storage[key] = await resealStorageItem(key, value, from, newKey);
    }
    for (const [key, value] of Object.entries(storage)) await verifyStorageItem(key, value, to);

    const options = { usePlatform: current.protection !== "password", password: hasDevicePassword(current) ? password : "",
      idleMinutes: current.idleMinutes, keyId };
    const { wrapped } = await verifiedDeviceKey(newBytes, adapter, options);
    Object.assign(journal, { storage, obsolete });
    localStorage.setItem(keyRotationJournalKey, JSON.stringify(journal));
    await commitDeviceKey(wrapped, current, { stage: true });
    const saved = (await credentialRecords()).staged;
    const readback = await unprotectDeviceKey(saved, adapter.secureStore, options.password);
    try {
      if (!sameDeviceBytes(newBytes, readback)) throw Error("Hopline could not verify the new device key.");
    } finally { readback.fill(0); }
    if (JSON.stringify(deviceKeyStorageItems()) !== before)
      throw Error("Hopline data changed during rotation. Try again.");
    // Commit point: one IndexedDB transaction replaces the wrapped key.
    await commitDeviceKey(saved, current, { finishStaged: true, rotated: { keyId, storage } });
    committed = true;
    identityStorageKey = newKey;
    await applyRotationJournal(journal);
    if (typeof resealTerminalHistory === "function") await resealTerminalHistory(from, newKey);
    return saved;
  } catch (error) {
    if (!committed) {
      // Let files still being written finish so cleanup sees every new path.
      await Promise.allSettled(moved.values());
      if (journalWritten) await abandonRotation(journal);
      throw error;
    }
    // The new key is authoritative; startup finishes the journal.
    return (await credentialRecords()).wrapped;
  } finally {
    newBytes.fill(0);
    deviceKeyRotation = null;
    finish();
  }
}
