"use strict";

async function passwordEncryptionKey(password, salt) {
  const material = await crypto.subtle.importKey("raw", identityEncoder.encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 600000, hash: "SHA-256" },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

const protectedDeviceKeyId = "protected-device-key-v1";
const stagedDeviceKeyId = "pending-device-key-v1";
// The localStorage items a committed rotation re-encrypted, kept until a later start reads
// them back from disk (WebViews write localStorage to disk a few seconds after a change).
const rotatedStorageId = "rotated-storage-v1";
const deviceKeyDatabase = "hopline-identities";
const defaultDeviceIdleMinutes = 15;

function deviceKeyBase64(bytes) {
  return btoa(String.fromCharCode(...bytes));
}

function newDeviceKeyId() {
  return deviceKeyBase64(crypto.getRandomValues(new Uint8Array(16)));
}

function sameDeviceBytes(a, b) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

function importDeviceKey(bytes) {
  if (bytes.length !== 32) throw Error("Invalid device key length.");
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

function hasDevicePassword(record) {
  return Boolean(record && record.protection !== "platform");
}

function deviceIdleMinutes(value) {
  if (!Number.isInteger(value) || value < 1 || value > 1440)
    throw Error("Choose a lock time between 1 and 1440 minutes.");
  return value;
}

function passwordWrapOptions(protection, idleMinutes, iv) {
  return { name: "AES-GCM", iv,
    additionalData: identityEncoder.encode("Hopline device key v1 " + protection + " " + idleMinutes) };
}

async function protectDeviceKey(bytes, secureStore, { usePlatform, password, idleMinutes = defaultDeviceIdleMinutes, keyId }) {
  const protection = usePlatform ? (password ? "both" : "platform") : "password";
  if (!usePlatform && !password) throw Error("Set a master password to protect this device.");
  deviceIdleMinutes(idleMinutes);
  const inner = usePlatform ? await secureStore.wrap(bytes) : bytes;
  // keyId names this key; a fresh key and every rotation get a new one.
  const generation = keyId ? { keyId } : {};
  if (!password) return { version: 1, protection, payload: deviceKeyBase64(inner), idleMinutes, ...generation };
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await passwordEncryptionKey(password, salt);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(passwordWrapOptions(protection, idleMinutes, iv), key, inner));
  const payload = new Uint8Array(iv.length + encrypted.length);
  payload.set(iv);
  payload.set(encrypted, iv.length);
  return { version: 1, protection, salt: deviceKeyBase64(salt), payload: deviceKeyBase64(payload), idleMinutes, ...generation };
}

async function unprotectDeviceKey(record, secureStore, password) {
  const { version, protection, salt, idleMinutes } = record;
  if (version !== 1 || !["platform", "password", "both"].includes(protection)) throw Error("Invalid device-key record.");
  deviceIdleMinutes(idleMinutes);
  let payload = identityBytes(record.payload);
  if (hasDevicePassword(record)) {
    if (!password) throw Error("Enter your master password.");
    try {
      const saltBytes = identityBytes(salt);
      if (saltBytes.length !== 16 || payload.length < 29) throw Error();
      const key = await passwordEncryptionKey(password, saltBytes);
      payload = new Uint8Array(await crypto.subtle.decrypt(
        passwordWrapOptions(protection, idleMinutes, payload.subarray(0, 12)), key, payload.subarray(12)));
    } catch { throw Error("The master password is incorrect or the protected device key is damaged."); }
  }
  if (protection !== "password") payload = await secureStore.unwrap(payload);
  if (payload.length !== 32) {
    payload.fill(0);
    throw Error("Invalid device key length.");
  }
  return payload;
}

async function credentialRecords() {
  const db = await openCredentialStorage(deviceKeyDatabase, true);
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("keys", "readonly");
    const keys = transaction.objectStore("keys");
    const wrapped = keys.get(protectedDeviceKeyId), staged = keys.get(stagedDeviceKeyId);
    const rotated = keys.get(rotatedStorageId);
    transaction.oncomplete = () => {
      db.close();
      resolve({ wrapped: wrapped.result, staged: staged.result, rotated: rotated.result });
    };
    transaction.onabort = () => { db.close(); reject(transaction.error); };
  });
}

// Commit against the record that was verified. With finishStaged, the staged copy is
// removed in the same durable transaction that makes it the device key; `rotated` (a
// rotation's re-encrypted localStorage items) is saved in that transaction too.
async function commitDeviceKey(wrapped, expected, { stage = false, finishStaged = false, rotated } = {}) {
  const db = await openCredentialStorage(deviceKeyDatabase, true);
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("keys", "readwrite", { durability: "strict" });
    const keys = transaction.objectStore("keys");
    const lookup = keys.get(protectedDeviceKeyId);
    const pending = finishStaged ? keys.get(stagedDeviceKeyId) : null;
    let conflict;
    const commit = () => {
      if (JSON.stringify(lookup.result) !== JSON.stringify(expected) ||
          (pending && JSON.stringify(pending.result) !== JSON.stringify(wrapped))) {
        conflict = Error("The device key changed in another Hopline window. Reopen Hopline.");
        transaction.abort();
        return;
      }
      keys.put(wrapped, stage ? stagedDeviceKeyId : protectedDeviceKeyId);
      if (finishStaged) keys.delete(stagedDeviceKeyId);
      if (rotated) keys.put(rotated, rotatedStorageId);
    };
    (pending || lookup).onsuccess = commit;
    transaction.oncomplete = () => { db.close(); resolve(); };
    transaction.onabort = () => { db.close(); reject(conflict || transaction.error); };
  });
}

async function verifiedDeviceKey(bytes, adapter, options) {
  const wrapped = await protectDeviceKey(bytes, adapter.secureStore, options);
  const check = await unprotectDeviceKey(wrapped, adapter.secureStore, options.password);
  try {
    if (!sameDeviceBytes(bytes, check)) throw Error("The protected device key did not match the existing key.");
    return { wrapped, key: await importDeviceKey(check) };
  } finally { check.fill(0); }
}

// Proves two AES-GCM keys are the same key without exporting either.
async function verifySameDeviceKey(first, key) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const algorithm = { name: "AES-GCM", iv };
  const proof = await crypto.subtle.encrypt(algorithm, first, new Uint8Array(1));
  await crypto.subtle.decrypt(algorithm, key, proof);
}

async function unlockDeviceKey(adapter, options, verifyVault) {
  const current = await credentialRecords();
  if (current.wrapped) {
    const bytes = await unprotectDeviceKey(current.wrapped, adapter.secureStore, options.password);
    try { identityStorageKey = await importDeviceKey(bytes); }
    finally { bytes.fill(0); }
    return current.wrapped;
  }

  // First start on this device: a new random key, staged, read back, then committed.
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  try {
    const { wrapped, key } = await verifiedDeviceKey(bytes, adapter, { ...options, keyId: newDeviceKeyId() });
    identityStorageKey = key;
    await verifyVault();
    await commitDeviceKey(wrapped, undefined, { stage: true });
    const saved = (await credentialRecords()).staged;
    const readback = await unprotectDeviceKey(saved, adapter.secureStore, options.password);
    try {
      if (!sameDeviceBytes(bytes, readback)) throw Error("Hopline could not verify the saved device key.");
    } finally { readback.fill(0); }
    await commitDeviceKey(saved, undefined, { finishStaged: true });
    return wrapped;
  } catch (error) {
    identityStorageKey = undefined;
    throw error;
  } finally { bytes.fill(0); }
}

async function updateDeviceProtection(adapter, current, currentPassword, options) {
  const bytes = await unprotectDeviceKey(current, adapter.secureStore, currentPassword);
  try {
    const { wrapped } = await verifiedDeviceKey(bytes, adapter, { ...options, keyId: current.keyId });
    await commitDeviceKey(wrapped, current);
    return wrapped;
  } finally { bytes.fill(0); }
}
