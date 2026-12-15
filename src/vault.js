"use strict";

const vaultIndexKey = "hopline-vault-index";
const vaultFields = {
  local: "connections", base: "connections", relayIdentities: "identities",
  baseIdentities: "identities", deviceIdentities: "identities", snippets: "snippets", baseSnippets: "snippets"
};
const vaultFilePattern = /^(connections|identities|snippets)\/[a-f0-9-]{36}\.json$/;
let deviceVaultIndex, deviceVaultFiles = new Map();
let deviceVaultWrites = Promise.resolve();

async function sealVaultFile(path, row, seal = sealDeviceSecret) {
  const { name, ...details } = row;
  return { name, ciphertext: await seal("Relay vault file:" + JSON.stringify([path, name]), details) };
}

async function openVaultFile(path, file, open = readDeviceSecret) {
  if (typeof file?.name !== "string" || typeof file.ciphertext !== "string") throw Error("Invalid vault file.");
  const details = await open("Relay vault file:" + JSON.stringify([path, file.name]), file.ciphertext);
  return { ...details, name: file.name };
}

async function deviceVaultFile(action, path, text) {
  if (!vaultFilePattern.test(path)) throw Error("Invalid device vault path.");
  if (platform.capabilities.vaultFiles) {
    if (action === "remove") return platform.removeVaultFile(path);
    return useVaultStream(await platform.openVaultFile(path, action === "write"), action, text);
  }
  const [folder, filename] = path.split("/");
  const root = await navigator.storage.getDirectory();
  const directory = await root.getDirectoryHandle(folder, { create: action === "write" });
  if (action === "remove") return directory.removeEntry(filename);
  const file = await directory.getFileHandle(filename, { create: action === "write" });
  if (action === "read") return (await file.getFile()).text();
  const output = await file.createWritable();
  await output.write(text);
  await output.close();
}

// Every vault-file path on this device, whether or not the index refers to it.
async function listDeviceVaultFiles() {
  let paths = [];
  if (platform.capabilities.vaultFiles) paths = await platform.listVaultFiles();
  else {
    const root = await navigator.storage.getDirectory();
    for (const folder of ["connections", "identities", "snippets"]) {
      let directory;
      try { directory = await root.getDirectoryHandle(folder); }
      catch (error) { if (error.name === "NotFoundError") continue; throw error; }
      for await (const [name, handle] of directory.entries())
        if (handle.kind === "file") paths.push(folder + "/" + name);
    }
  }
  return paths.filter(path => vaultFilePattern.test(path));
}

async function useVaultStream(stream, action, text) {
  try {
    if (action === "write") {
      const bytes = identityEncoder.encode(text);
      for (let offset = 0; offset < bytes.length; offset += 24576)
        await stream.write(bytes.subarray(offset, offset + 24576));
      return;
    }
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let contents = "";
    for (let bytes; (bytes = await stream.read()) !== null;) contents += decoder.decode(bytes, { stream: true });
    return contents + decoder.decode();
  } finally {
    if (await stream.close() === false && action === "write") throw Error("Could not close the vault file.");
  }
}

// The encrypted index is published only after all new files are closed.
async function transformVaultData(value, transform) {
  const convert = async (kind, rows) => {
    const entries = Object.entries(rows);
    const converted = [];
    for (let start = 0; start < entries.length; start += 6) {
      converted.push(...await Promise.all(entries.slice(start, start + 6).map(async ([id, row]) =>
        [id, row === null ? null : await transform(kind, row)])));
    }
    return Array.isArray(rows) ? converted.map(([, row]) => row) : Object.fromEntries(converted);
  };
  const convertTrash = async items => {
    const converted = [];
    for (let start = 0; start < items.length; start += 6) {
      converted.push(...await Promise.all(items.slice(start, start + 6).map(async item =>
        ({ ...item, entry: await transform(item.kind, item.entry) }))));
    }
    return converted;
  };
  const { scratch, localIdentities, localSnippets, localTrash, workspaces, snapshots, ...metadata } = value;
  const repos = {};
  for (const [repo, state] of Object.entries(workspaces)) {
    const next = { ...state };
    for (const [field, kind] of Object.entries(vaultFields)) {
      if (state[field]) next[field] = await convert(kind, state[field]);
    }
    for (const field of ["trash", "baseTrash", "deviceTrash"]) {
      if (state[field]) next[field] = await convertTrash(state[field]);
    }
    repos[repo] = next;
  }
  const next = { ...metadata, workspaces: repos, scratch: await convert("connections", scratch),
    localIdentities: await convert("identities", localIdentities) };
  if (localSnippets) next.localSnippets = await convert("snippets", localSnippets);
  if (localTrash) next.localTrash = await convertTrash(localTrash);
  // Snapshots (src/sync.js) list the same vault files as the entries they kept.
  if (snapshots) next.snapshots = await Promise.all(snapshots.map(async snapshot => {
    const state = {};
    for (const [field, rows] of Object.entries(snapshot.state)) {
      if (field === "trash" || field === "deviceTrash") state[field] = await convertTrash(rows);
      else state[field] = await convert(vaultFields[field], rows);
    }
    return { ...snapshot, state };
  }));
  return next;
}

function splitSharedIdentities(value) {
  const local = new Map(value.localIdentities.map(identity => [identity.id, identity]));
  const workspaces = Object.fromEntries(Object.entries(value.workspaces).map(([repo, state]) => {
    const owned = new Set([...(state.relayIdentities || []), ...(state.baseIdentities || []),
      ...(state.deviceIdentities || [])].map(row => row.id));
    const linked = new Set((state.local || []).map(row => row.identityId));
    // Keep existing links and their encrypted credentials, with a separate copy for each vault.
    const deviceIdentities = [...linked].filter(id => local.has(id) && !owned.has(id))
      .map(id => ({ ...local.get(id), deviceOnly: true }));
    return [repo, deviceIdentities.length ? { ...state, deviceIdentities: [...(state.deviceIdentities || []), ...deviceIdentities] } : state];
  }));
  return { ...value, workspaces, identitiesScoped: true };
}

function withoutImportedEntries(value) {
  const oldFields = ["desktop", "identities", "identityOverrides", "connectionOverrides", "vaultKey"];
  const workspaces = Object.fromEntries(Object.entries(value.workspaces).map(([repo, state]) =>
    [repo, Object.fromEntries(Object.entries(state).filter(([field]) => !oldFields.includes(field)))]));
  return { ...value, workspaces, nativeVaultsOnly: true };
}

// `current` is what the page holds; with no saved index yet (a new device) it stays as is.
async function loadDeviceVault(current, { verifyOnly = false } = {}) {
  deviceVaultIndex = localStorage.getItem(vaultIndexKey);
  if (!deviceVaultIndex) return splitSharedIdentities(withoutImportedEntries(current));
  const stored = await readDeviceSecret(vaultIndexKey, deviceVaultIndex);
  const index = stored.nativeVaultsOnly ? stored : withoutImportedEntries(stored);
  const loaded = new Map();
  const value = await transformVaultData(index, async (kind, path) => {
    if (!vaultFilePattern.test(path) || !path.startsWith(kind + "/")) throw Error("Invalid device vault index.");
    if (!loaded.has(path)) loaded.set(path, (async () => {
      const row = await openVaultFile(path, JSON.parse(await deviceVaultFile("read", path)));
      if (!verifyOnly) deviceVaultFiles.set(row, path);
      return row;
    })());
    return loaded.get(path);
  });
  if (verifyOnly) return value;
  if (!value.identitiesScoped) return writeDeviceVault(splitSharedIdentities(value));
  return stored === index ? value : writeDeviceVault(value);
}

async function writeDeviceVault(value) {
  const files = new Map(), staged = new Map(), created = new Set();
  try {
    const index = await transformVaultData(value, (kind, row) => {
      if (!staged.has(row)) staged.set(row, (async () => {
        let path = deviceVaultFiles.get(row);
        if (!path) {
          path = kind + "/" + crypto.randomUUID() + ".json";
          const file = await sealVaultFile(path, row);
          created.add(path);
          await deviceVaultFile("write", path, JSON.stringify(file) + "\n");
        }
        files.set(row, path);
        return path;
      })());
      return staged.get(row);
    });
    const encrypted = await sealDeviceSecret(vaultIndexKey, index);
    if (localStorage.getItem(vaultIndexKey) !== deviceVaultIndex)
      throw Error("The vault changed in another Hopline window. Reopen Hopline and try again.");
    localStorage.setItem(vaultIndexKey, encrypted);
    deviceVaultIndex = encrypted;
  } catch (error) {
    await Promise.allSettled(staged.values());
    await Promise.allSettled([...created].map(path => deviceVaultFile("remove", path)));
    throw error;
  }
  // Files the new index no longer needs stay until the next start: localStorage reaches
  // the disk a few seconds after a change, and until then the old index refers to them.
  deviceVaultFiles = files;
  return value;
}

// At startup, after the index was read from disk: remove vault files it does not refer to
// (left by earlier saves, or by writes that stopped half way).
async function pruneDeviceVaultFiles() {
  if (!deviceVaultIndex) return 0;
  const referenced = new Set(deviceVaultFiles.values());
  const unused = (await listDeviceVaultFiles()).filter(path => !referenced.has(path));
  await Promise.allSettled(unused.map(path => deviceVaultFile("remove", path)));
  return unused.length;
}

async function portableVaultIdentity(identity) {
  const { password = "", key = "" } = await readIdentity(identity);
  return { id: identity.id, name: identity.name, user: identity.user, password, key };
}

async function changedVaultRecords(local, base, same) {
  const saved = new Map(base.map(row => [row.id, row]));
  const changes = new Set(saved.keys());
  await Promise.all(local.map(async row => {
    const previous = saved.get(row.id);
    if (previous && (row === previous || await same(row, previous))) changes.delete(row.id);
    else changes.add(row.id);
  }));
  return changes;
}

async function sameSavedIdentity(row, previous) {
  if (row.name !== previous.name || row.user !== previous.user) return false;
  if (row.credentials === previous.credentials) return true;
  try {
    return sameVaultRecord(await portableVaultIdentity(row), await portableVaultIdentity(previous));
  } catch {
    return false;
  }
}

function sameSavedConnection(row, previous) {
  try {
    return sameVaultRecord(profile(row), profile(previous));
  } catch {
    return false;
  }
}

async function sameSavedTrash(row, previous) {
  if (row.kind !== previous.kind || row.id !== previous.id || row.deletedAt !== previous.deletedAt ||
      row.deletedBy !== previous.deletedBy) return false;
  if (row.entry === previous.entry) return true;
  if (row.kind === "connections") return sameSavedConnection(row.entry, previous.entry);
  if (row.kind === "identities") return sameSavedIdentity(row.entry, previous.entry);
  return sameVaultRecord(row.entry, previous.entry);
}

async function changedTrashRecords(local = [], base = []) {
  const key = item => item.kind + ":" + item.id;
  const saved = new Map(base.map(row => [key(row), row]));
  const changes = new Set(saved.keys());
  await Promise.all(local.map(async row => {
    const previous = saved.get(key(row));
    if (previous && (row === previous || await sameSavedTrash(row, previous))) changes.delete(key(row));
    else changes.add(key(row));
  }));
  return changes;
}

const vaultSyncChanges = new WeakMap();
function unsyncedVaultRecords(state) {
  if (!vaultSyncChanges.has(state)) {
    vaultSyncChanges.set(state, Promise.all([
      changedVaultRecords(state.local || [], state.base || [], sameSavedConnection),
      changedVaultRecords(state.relayIdentities || [], state.baseIdentities || [], sameSavedIdentity),
      changedVaultRecords(state.snippets || [], state.baseSnippets || [], sameVaultRecord),
      changedTrashRecords(state.trash || [], state.baseTrash || [])
    ]).then(([connections, identities, snippets, trash]) => ({ connections, identities, snippets, trash })));
  }
  return vaultSyncChanges.get(state);
}

async function mergeVaultIdentities(base, local, remote) {
  const records = new Map();
  await Promise.all([...new Set([...base, ...local, ...remote])].map(async row =>
    records.set(row, JSON.stringify(await portableVaultIdentity(row)))));
  return mergeProfiles(base, local, remote, (a, b) => records.get(a) === records.get(b));
}
