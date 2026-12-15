"use strict";

const identityEncoder = new TextEncoder();
const identityDecoder = new TextDecoder("utf-8", { fatal: true });
let identityStorageKey;

function identityBytes(encoded) {
  return Uint8Array.from(atob(encoded.replace(/-/g, "+").replace(/_/g, "/")), char => char.charCodeAt(0));
}

async function decryptIdentity(key, encoded, additionalData) {
  const bytes = identityBytes(encoded);
  const cipher = { name: "AES-GCM", iv: bytes.subarray(0, 12) };
  if (additionalData) cipher.additionalData = additionalData;
  return identityDecoder.decode(await crypto.subtle.decrypt(cipher, key, bytes.subarray(12)));
}

function openCredentialStorage(name, create) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(name, 1);
    let absent = false;
    open.onupgradeneeded = () => {
      if (create) open.result.createObjectStore("keys");
      else {
        absent = true;
        open.transaction.abort();
      }
    };
    open.onerror = () => absent ? resolve(null) : reject(open.error);
    open.onsuccess = () => resolve(open.result);
    open.onblocked = () => reject(Error("Credential storage is blocked."));
  });
}

async function deviceIdentityKey() {
  // Wait for a running device-key rotation so new ciphertext uses the committed key.
  while (typeof deviceKeyRotation !== "undefined" && deviceKeyRotation) await deviceKeyRotation;
  if (!identityStorageKey) throw Error("Unlock Hopline to use the device vault.");
  return identityStorageKey;
}

async function sealIdentity(id, { password = "", key = "" }) {
  if (!password && !key) return null;
  return sealDeviceSecret(id, { password, key });
}

async function encryptIdentity(key, secret, additionalData) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = { name: "AES-GCM", iv, additionalData };
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(cipher, key, identityEncoder.encode(secret)));
  let binary = String.fromCharCode(...iv);
  for (const byte of encrypted) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function sealDeviceSecret(id, secret) {
  return encryptIdentity(await deviceIdentityKey(), JSON.stringify(secret), identityEncoder.encode(id));
}

const relayVaultContext = identityEncoder.encode("Relay connection vault v2");

function createRelayVaultKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return "hopline-v1-" + btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=$/, "");
}

async function importRelayVaultKey(contents) {
  const match = /^(?:hopline|relay)-v1-([A-Za-z0-9_-]{43})$/.exec(contents);
  if (!match) throw Error("Paste the full vault key.");
  return crypto.subtle.importKey("raw", identityBytes(match[1]), "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function readRelayVault(doc, key) {
  if (doc?.version !== 2 || typeof doc.ciphertext !== "string") {
    throw Error("This repository uses an unencrypted or unsupported sync file format. Hopline requires an encrypted vault.");
  }
  if (!key) throw Error("Paste the Hopline vault key from your other device to unlock this repository.");
  let contents;
  try { contents = await decryptIdentity(key, doc.ciphertext, relayVaultContext); }
  catch { throw Error("Hopline could not unlock this repository. Check your Hopline vault key."); }
  return validateMobile(JSON.parse(contents));
}

async function readIdentity(identity) {
  if (!identity?.credentials) return {};
  return readDeviceSecret(identity.id, identity.credentials);
}

async function readDeviceSecret(id, encrypted) {
  return JSON.parse(await decryptIdentity(await deviceIdentityKey(), encrypted, identityEncoder.encode(id)));
}


const encryptedHostTrust = "encrypted:";
const metaSaltStorageKey = "hopline-meta-salt-v1";
const metaVaultIndexPrefix = "hopline-vault-meta:";
let cachedMetaSalt = null;

async function deviceMetaSalt() {
  if (cachedMetaSalt) return cachedMetaSalt;
  if (typeof localStorage === "undefined") return "ephemeral";
  const stored = localStorage.getItem(metaSaltStorageKey);
  if (stored?.startsWith(encryptedHostTrust)) {
    try {
      cachedMetaSalt = await readDeviceSecret(metaSaltStorageKey, stored.slice(encryptedHostTrust.length));
      if (typeof cachedMetaSalt === "string" && cachedMetaSalt.length >= 16) return cachedMetaSalt;
    } catch { /* fall through to recreate */ }
  }
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const salt = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  if (identityStorageKey) {
    localStorage.setItem(metaSaltStorageKey, encryptedHostTrust + await sealDeviceSecret(metaSaltStorageKey, salt));
  }
  cachedMetaSalt = salt;
  return salt;
}

async function keyedMetaHash(domain, value) {
  const salt = await deviceMetaSalt();
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", identityEncoder.encode(salt + "\0" + domain + "\0" + value)));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

async function hostTrustStorageKey(rawKey) {
  if (rawKey.startsWith("hopline-host-key-h:")) return rawKey;
  return "hopline-host-key-h:" + await keyedMetaHash("host-trust", rawKey);
}

async function saveHostTrust(rawKey, value) {
  const hashed = await hostTrustStorageKey(rawKey);
  localStorage.setItem(hashed, encryptedHostTrust + await sealDeviceSecret(hashed, value));
  if (hashed !== rawKey) localStorage.removeItem(rawKey);
}

async function readHostTrust(rawKey) {
  const hashed = await hostTrustStorageKey(rawKey);
  const current = localStorage.getItem(hashed);
  if (current?.startsWith(encryptedHostTrust)) {
    return readDeviceSecret(hashed, current.slice(encryptedHostTrust.length));
  }
  // Transparent one-time migration from legacy plaintext host-key storage names.
  const legacy = hashed !== rawKey ? localStorage.getItem(rawKey) : null;
  if (!legacy?.startsWith(encryptedHostTrust)) return null;
  const value = await readDeviceSecret(rawKey, legacy.slice(encryptedHostTrust.length));
  await saveHostTrust(rawKey, value).catch(() => {});
  return value;
}

async function removeHostTrust(rawKey) {
  const hashed = await hostTrustStorageKey(rawKey);
  localStorage.removeItem(hashed);
  if (hashed !== rawKey) localStorage.removeItem(rawKey);
}

