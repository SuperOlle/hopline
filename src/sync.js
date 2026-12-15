"use strict";
// Sync (Phase 11): one action that reads GitHub, merges (src/sync_merge.js), saves the result
// on this device and writes it back to GitHub. It runs by itself on start, a few seconds after
// a saved change, when Hopline comes back to the foreground or online, and every 5 minutes.
// Changes made offline stay on this device (local differs from base) until a sync gets
// through. Before a sync changes this device's entries, and before Resync or a restore, the
// vault's entries are kept as a snapshot: the snapshot lists the same encrypted vault files,
// so it costs no extra copy (src/vault.js stores them).

const syncDelayMs = 4000, syncEveryMs = 5 * 60000, syncForegroundGapMs = 30000, syncSnapshotLimit = 10;
const deviceNameKey = "hopline-device-name";
const syncStates = new Map();
let syncChain = Promise.resolve(), syncTimer, syncRunning = false, syncApplying = false;
let lastSyncAttempt = 0, deviceNameDefault = "", syncNotice;
const queuedSyncs = new Set();
const linkedIdentityCounts = new Map();
const activeSyncAborts = new Map();
const removingVaults = new Set();

function syncBlockedByDialog() {
  return Boolean(
    $("editor")?.open || $("identity-editor")?.open || $("snippet-editor")?.open ||
    $("install-key-dialog")?.open || $("ssh-import-dialog")?.open ||
    $("resync-warning")?.open || $("remove-vault-warning")?.open || $("device-key-dialog")?.open
  );
}

function currentDeviceKeyToken() {
  return (typeof deviceKeyGeneration === "number" ? deviceKeyGeneration : 0) + ":" +
    (typeof deviceProtection !== "undefined" ? (deviceProtection?.keyId || "") : "");
}

async function cancelVaultSync(repo) {
  if (!repo) return;
  removingVaults.add(repo);
  queuedSyncs.delete(repo);
  if (!queuedSyncs.size) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  const ctrl = activeSyncAborts.get(repo);
  if (ctrl) ctrl.abort();
  await syncChain;
}

function releaseVaultRemoval(repo) {
  removingVaults.delete(repo);
}

// ---- Device name ---------------------------------------------------------------------------
function deviceName() {
  return (localStorage.getItem(deviceNameKey) || "").trim() || deviceNameDefault || "another device";
}
async function loadDeviceName() {
  try { deviceNameDefault = String(await platform.deviceName?.() || "").trim().slice(0, 40); }
  catch { deviceNameDefault = ""; }
  if (!deviceNameDefault) deviceNameDefault = platform.capabilities.nativeBack ? "Android phone" : "This computer";
  $("device-name").placeholder = deviceNameDefault;
  $("device-name").value = localStorage.getItem(deviceNameKey) || "";
}
$("device-name").onchange = () => {
  if (typeof recordSettingsSnapshot === "function") recordSettingsSnapshot();
  const name = $("device-name").value.trim().slice(0, 40);
  if (name) localStorage.setItem(deviceNameKey, name);
  else localStorage.removeItem(deviceNameKey);
  $("device-name").value = name;
  if (typeof renderSettingsHistory === "function") renderSettingsHistory();
  signal($("device-name-status") ? "device-name-status" : "snapshot-status",
    "Conflict copies made here will say “" + deviceName() + "”.", "success");
};

// ---- Comparing and reusing saved entries ----------------------------------------------------
const portableIdentities = new WeakMap();
function portableIdentity(row) {
  if (!portableIdentities.has(row)) portableIdentities.set(row, portableVaultIdentity(row));
  return portableIdentities.get(row);
}
const vaultEntryJson = row => stableJson(row);
const sameRows = (a = [], b = []) => a.length === b.length && a.every((row, index) => row === b[index]);

// Entries equal to one already saved on this device keep that saved object, so the device
// vault rewrites only files whose contents changed.
function reuseEntries(entries, pools) {
  const known = new Map();
  for (const row of pools.flat()) if (row) known.set(vaultEntryJson(row), row);
  return entries.map(entry => known.get(vaultEntryJson(entry)) || entry);
}
async function sealedIdentities(entries, rows) {
  const known = new Map();
  await Promise.all(rows.map(async row => known.set(vaultEntryJson(await portableIdentity(row)), row)));
  return Promise.all(entries.map(async entry => {
    const row = known.get(vaultEntryJson(entry));
    if (row) return row.relay && !row.deviceOnly ? row : (({ deviceOnly, ...rest }) => ({ ...rest, relay: true }))(row);
    const sealed = { ...await prepareIdentity(entry.id, entry.name, entry.user, entry), relay: true };
    portableIdentities.set(sealed, Promise.resolve(entry));
    return sealed;
  }));
}

// ---- GitHub access ---------------------------------------------------------------------------
async function openRemoteVault(repo, { enteredToken = "", enteredRelayKey = "", requestSignal } = {}) {
  const state = workspace(repo);
  const tokenId = "github-token:" + repo, relayKeyId = "relay-vault:" + repo;
  let token = enteredToken;
  if (!token && state.accessToken) {
    try { token = await readDeviceSecret(tokenId, state.accessToken); }
    catch { throw Error("Hopline could not open the saved GitHub token. Paste your token again."); }
  }
  if (!token) throw Error("Enter a GitHub access token in Hopline.");
  let relayKeyContents = enteredRelayKey;
  if (!relayKeyContents && state.relayVaultKey) {
    try { relayKeyContents = await readDeviceSecret(relayKeyId, state.relayVaultKey); }
    catch { throw Error("Hopline could not open the saved Hopline vault key. Paste your backup key."); }
  }
  if (!relayKeyContents) throw Error("Create or enter a Hopline vault key to sync.");
  const relayKey = await importRelayVaultKey(relayKeyContents);
  const git = github(repo, token, undefined, requestSignal);
  const branch = await git.settings();
  const access = {
    accessToken: enteredToken ? await sealDeviceSecret(tokenId, enteredToken) : state.accessToken,
    relayVaultKey: enteredRelayKey ? await sealDeviceSecret(relayKeyId, enteredRelayKey) : state.relayVaultKey
  };
  return { git, branch, relayKey, access };
}

function vaultSnapshot(repo, reason, state = workspace(repo)) {
  return { id: crypto.randomUUID(), repo, at: Date.now(), reason, device: deviceName(),
    state: { local: state.local || [], relayIdentities: state.relayIdentities || [],
      deviceIdentities: state.deviceIdentities || [], snippets: state.snippets || [],
      trash: state.trash || [], deviceTrash: state.deviceTrash || [] } };
}
function baseVaultState(state) {
  return {
    local: state.base || [],
    relayIdentities: state.baseIdentities || [],
    deviceIdentities: state.deviceIdentities || [],
    snippets: state.baseSnippets || [],
    trash: state.baseTrash || [],
    deviceTrash: state.deviceTrash || []
  };
}
const snapshotsWith = snapshot => keepSnapshots(data.snapshots || [], snapshot, syncSnapshotLimit);

// ---- One sync --------------------------------------------------------------------------------
async function portableTrashList(items = []) {
  return Promise.all(items.map(async item => ({
    ...item,
    entry: item.kind === "identities" ? await portableIdentity(item.entry) : item.entry
  })));
}
async function sealTrashList(items = [], pools = [], identityRows = []) {
  const known = new Map();
  for (const row of pools.flat()) if (row) known.set(vaultEntryJson(row), row);
  const sealed = await sealedIdentities(
    items.filter(item => item.kind === "identities").map(item => item.entry),
    identityRows
  );
  const byId = new Map(sealed.map(row => [row.id, row]));
  return items.map(item => ({
    ...item,
    entry: item.kind === "identities" ? (byId.get(item.id) || item.entry) : (known.get(vaultEntryJson(item.entry)) || item.entry)
  }));
}
const sameTrashRows = (a = [], b = []) => a.length === b.length && a.every((item, index) =>
  item.id === b[index].id && item.kind === b[index].kind && item.deletedAt === b[index].deletedAt &&
  item.deletedBy === b[index].deletedBy && item.entry === b[index].entry);

// What this device's entries become, and what GitHub should hold, for one GitHub snapshot.
async function planSync(state, remote, { includeLinked = false, now = Date.now() } = {}) {
  const linkedIds = new Set((state.local || []).map(row => row.identityId));
  const linked = (state.deviceIdentities || []).filter(row => linkedIds.has(row.id));
  const shared = includeLinked ? linked : [];
  const relayRows = [...(state.relayIdentities || []), ...shared];
  const baseRows = state.baseIdentities || [];
  const [baseIdentities, localIdentities, baseTrashPortable, rawLocalTrashPortable] = await Promise.all([
    Promise.all(baseRows.map(portableIdentity)),
    Promise.all(relayRows.map(portableIdentity)),
    portableTrashList(state.baseTrash || []),
    portableTrashList(state.trash || [])
  ]);
  const localTrashPortable = pruneTrash(rawLocalTrashPortable, now);
  const rawLocalTrashByKey = new Map(rawLocalTrashPortable.map(item => [trashKey(item), item]));
  // A vault that is missing on GitHub (deleted, or a new repository) is written again from
  // this device instead of removing everything here.
  const present = remote.present || !state.pulled;
  const remoteTrash = pruneTrash(remote.trash || [], now);
  const theirs = present ? { ...remote, trash: remoteTrash } : {
    mobile: (state.base || []).map(profile), relayIdentities: baseIdentities,
    snippets: state.baseSnippets || [], trash: baseTrashPortable
  };
  const device = deviceName();
  const rawConnections = mergeVaultEntries(state.base || [], state.local || [], theirs.mobile,
    { kind: "connections", device, finish: profile });
  const topology = flagJumpTopologyIssues(rawConnections.entries);
  const connections = { ...rawConnections, entries: topology.entries };
  const identities = mergeVaultEntries(baseIdentities, localIdentities, theirs.relayIdentities,
    { kind: "identities", device, finish: validateVaultIdentity });
  const snippets = mergeVaultEntries(state.baseSnippets || [], state.snippets || [], theirs.snippets,
    { kind: "snippets", device, finish: validateVaultSnippet });

  const activeKeys = new Set([
    ...connections.entries.map(row => "connections:" + row.id),
    ...identities.entries.map(row => "identities:" + row.id),
    ...snippets.entries.map(row => "snippets:" + row.id)
  ]);
  const trashMerge = mergeTrashEntries(baseTrashPortable, localTrashPortable, theirs.trash || [],
    { active: activeKeys, now });
  // Ensure offline deletions that remove an active remote entry ALWAYS get a full 30-day
  // synced Trash window starting now (even if the deleting device was offline for >30 days),
  // while keeping this device's local pre-delete version (prior.entry) rather than GitHub's stale copy.
  if (present) {
    const mergedTrashKeys = new Map(trashMerge.entries.map((item, idx) => [trashKey(item), idx]));
    const remoteActiveSets = [
      ["connections", theirs.mobile, new Set((state.base || []).map(r => r.id))],
      ["identities", theirs.relayIdentities, new Set(baseIdentities.map(r => r.id))],
      ["snippets", theirs.snippets, new Set((state.baseSnippets || []).map(r => r.id))]
    ];
    for (const [kind, remoteList, baseIds] of remoteActiveSets) {
      for (const entry of remoteList) {
        const key = kind + ":" + entry.id;
        if (activeKeys.has(key) || !baseIds.has(entry.id)) continue;
        const prior = rawLocalTrashByKey.get(key);
        if (!prior) continue;
        const localEntry = prior.entry ?? entry;
        const expiredOrOffline = !mergedTrashKeys.has(key) || (now - (prior.deletedAt || 0)) >= 60 * 1000;
        const nextDeletedAt = expiredOrOffline ? Math.max(prior.deletedAt || 0, now) : (prior.deletedAt || now);
        const refreshed = validateTrashEntry({
          id: entry.id, kind,
          deletedAt: nextDeletedAt,
          deletedBy: prior.deletedBy || device,
          entry: localEntry
        });
        if (mergedTrashKeys.has(key)) {
          const idx = mergedTrashKeys.get(key);
          if (expiredOrOffline && (trashMerge.entries[idx].deletedAt || 0) < nextDeletedAt) {
            trashMerge.entries[idx] = refreshed;
          }
        } else {
          mergedTrashKeys.set(key, trashMerge.entries.length);
          trashMerge.entries.push(refreshed);
        }
      }
    }
    trashMerge.entries.sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));
  }

  const ownRows = [...relayRows, ...baseRows,
    ...(state.trash || []).filter(item => item.kind === "identities").map(item => item.entry),
    ...(state.baseTrash || []).filter(item => item.kind === "identities").map(item => item.entry)];
  const local = reuseEntries(connections.entries, [state.local || [], state.base || []]);
  const relayIdentities = await sealedIdentities(identities.entries, ownRows);
  const snippetRows = reuseEntries(snippets.entries, [state.snippets || [], state.baseSnippets || []]);
  const base = reuseEntries(theirs.mobile, [local, state.base || []]);
  const baseIdentityRows = await sealedIdentities(theirs.relayIdentities, [...relayIdentities, ...ownRows]);
  const baseSnippets = reuseEntries(theirs.snippets, [snippetRows, state.baseSnippets || []]);
  const entryPools = [local, state.local || [], state.base || [], snippetRows, state.snippets || [], state.baseSnippets || [],
    (state.trash || []).map(item => item.entry), (state.baseTrash || []).map(item => item.entry)];
  const trashRows = await sealTrashList(trashMerge.entries, entryPools, [...relayIdentities, ...ownRows]);
  const baseTrashRows = await sealTrashList(theirs.trash || [], entryPools, [...relayIdentities, ...ownRows]);
  const synced = new Set([...relayIdentities, ...baseIdentityRows].map(row => row.id));
  const deviceIdentities = (state.deviceIdentities || []).filter(row => !synced.has(row.id));
  const deviceTrash = pruneTrash(state.deviceTrash || [], now);
  const manifestSynced = Boolean(state.manifestSynced || (remote.present && !remote.legacy));
  const hashedManifestSeen = Boolean(state.hashedManifestSeen || remote.hashedManifest);
  const next = { ...state, local, relayIdentities, deviceIdentities, snippets: snippetRows, trash: trashRows, deviceTrash,
    base, baseIdentities: baseIdentityRows, baseSnippets, baseTrash: baseTrashRows, pulled: true,
    manifestSynced, hashedManifestSeen };
  const changedLocal = !sameRows(local, state.local) || !sameRows(relayIdentities, state.relayIdentities) ||
    !sameRows(snippetRows, state.snippets) || !sameRows(deviceIdentities, state.deviceIdentities) ||
    !sameTrashRows(trashRows, state.trash || []) || !sameTrashRows(deviceTrash, state.deviceTrash || []);
  const changedBase = !sameRows(base, state.base) || !sameRows(baseIdentityRows, state.baseIdentities) ||
    !sameRows(baseSnippets, state.baseSnippets) || !sameTrashRows(baseTrashRows, state.baseTrash || []);
  const upload = { connections: local.map(profile), identities: identities.entries.map(validateVaultIdentity),
    snippets: snippets.entries.map(validateVaultSnippet), trash: trashMerge.entries.map(validateTrashEntry) };
  const expected = { connections: remote.mobile, identities: remote.relayIdentities, snippets: remote.snippets,
    trash: (remote.trash || []).map(validateTrashEntry) };
  return { next, changedLocal, changedBase, upload, expected, recreated: !remote.present && state.pulled,
    conflicts: [...connections.conflicts, ...identities.conflicts, ...snippets.conflicts],
    keptEdits: [...connections.keptEdits, ...identities.keptEdits, ...snippets.keptEdits],
    topologyWarnings: topology.warnings,
    omittedIdentities: includeLinked ? 0 : linked.length,
    pulled: { connections: theirs.mobile.length, identities: theirs.relayIdentities.length, snippets: theirs.snippets.length } };
}

function vaultChangedError(error) {
  return /The vault changed/.test(error?.message || "");
}

// Writes this vault's state in the device vault's write order, from the latest data (a pure
// update of what GitHub holds, so it never collides with an edit).
function updateWorkspaceLatest(repo, change) {
  const saving = deviceVaultWrites.then(async () => {
    if (!Object.hasOwn(data.workspaces, repo)) return;
    data = await writeDeviceVault({ ...data, workspaces: { ...data.workspaces, [repo]: change(data.workspaces[repo]) } });
    await updateSyncWarnings();
  });
  deviceVaultWrites = saving.catch(() => {});
  return saving;
}

async function syncVault(repo, { includeLinked = false, enteredToken = "", enteredRelayKey = "", requestSignal,
  activate = false } = {}) {
  const startKeyToken = currentDeviceKeyToken();
  const checkKeyAndVault = () => {
    if (currentDeviceKeyToken() !== startKeyToken) throw Error("The device key changed during sync. Sync will run again.");
    if (!activate && (removingVaults.has(repo) || !Object.hasOwn(data.workspaces, repo))) return false;
    return true;
  };
  const emptyResult = () => ({ pushed: false, conflicts: [], keptEdits: [], topologyWarnings: [],
    pulled: { connections: 0, identities: 0, snippets: 0 }, omittedIdentities: 0, recreated: false, changedLocal: false, aborted: true });
  const abortController = typeof AbortController === "function" ? new AbortController() : null;
  const combinedSignal = abortController
    ? (requestSignal && typeof AbortSignal?.any === "function"
      ? AbortSignal.any([requestSignal, abortController.signal])
      : abortController.signal)
    : requestSignal;
  if (abortController) activeSyncAborts.set(repo, abortController);
  try {
    await deviceVaultWrites;
    if (!checkKeyAndVault()) return emptyResult();
    const { git, branch, relayKey, access } = await openRemoteVault(repo, { enteredToken, enteredRelayKey, requestSignal: combinedSignal });
    if (!checkKeyAndVault()) return emptyResult();
    for (let attempt = 1; ; attempt++) {
      const currentWs = workspace(repo);
      const allowLegacy = !currentWs.manifestSynced;
      const requireHashed = Boolean(currentWs.hashedManifestSeen);
      const remote = await git.snapshot(branch, relayKey, { allowLegacy, requireHashed });
      combinedSignal?.throwIfAborted();
      await deviceVaultWrites;
      if (!checkKeyAndVault()) return emptyResult();
      // A vault being set up has no stored state yet; workspace() then makes a fresh default.
      const stored = data.workspaces[repo], state = workspace(repo);
      const plan = await planSync(state, remote, { includeLinked });
      combinedSignal?.throwIfAborted();
      if (!checkKeyAndVault()) return emptyResult();
      if (data.workspaces[repo] !== stored) {
        if (attempt < 4) continue;
        throw Error("The vault kept changing during sync. Hopline will try again.");
      }
      const next = { ...plan.next, ...access };
      const willPush = Boolean(remote.legacy) || stableJson(plan.upload) !== stableJson(plan.expected);
      // Snapshot before any sync that changes local entries OR pushes local edits/deletes.
      const snapshotSource = plan.changedLocal ? state : willPush ? baseVaultState(state) : null;
      const snapshot = snapshotSource && state.pulled && vaultSnapshot(repo, "sync", snapshotSource);
      const write = plan.changedLocal || plan.changedBase || Boolean(snapshot) || !state.pulled ||
        Boolean(next.manifestSynced) !== Boolean(state.manifestSynced) ||
        Boolean(next.hashedManifestSeen) !== Boolean(state.hashedManifestSeen) ||
        enteredToken || enteredRelayKey || (activate && data.repo !== repo);
      if (write) {
        syncApplying = true;
        try {
          await updateData({ ...data, ...(activate ? { repo } : {}), workspaces: { ...data.workspaces, [repo]: next },
            ...(snapshot ? { snapshots: snapshotsWith(snapshot) } : {}) }, { fromSync: true });
        } catch (error) {
          if (vaultChangedError(error) && attempt < 4) continue;
          throw error;
        } finally { syncApplying = false; }
        if (plan.changedLocal) render();
      }
      let pushed = false;
      if (willPush) {
        try {
          pushed = await git.push(branch, plan.upload, plan.expected, relayKey, async () => {
            combinedSignal?.throwIfAborted();
            if (!checkKeyAndVault()) throw Object.assign(Error("Vault removed."), { name: "AbortError" });
          }, { device: deviceName(), allowLegacy: !state.manifestSynced, requireHashed: Boolean(state.hashedManifestSeen) });
        } catch (error) {
          if (error.code === "remote-changed" && attempt < 4) continue;
          throw error;
        }
        if (!checkKeyAndVault()) return emptyResult();
        await updateWorkspaceLatest(repo, current => ({ ...current, base: next.local,
          baseIdentities: next.relayIdentities, baseSnippets: next.snippets, baseTrash: next.trash,
          manifestSynced: true, hashedManifestSeen: true }));
      }
      linkedIdentityCounts.set(repo, plan.omittedIdentities);
      return { pushed, conflicts: plan.conflicts, keptEdits: plan.keptEdits, topologyWarnings: plan.topologyWarnings || [],
        pulled: plan.pulled, omittedIdentities: plan.omittedIdentities, recreated: plan.recreated, changedLocal: plan.changedLocal };
    }
  } finally {
    if (abortController && activeSyncAborts.get(repo) === abortController) activeSyncAborts.delete(repo);
  }
}

// ---- When syncs run --------------------------------------------------------------------------
const offlineError = error => ["TypeError", "TimeoutError"].includes(error?.name);
const syncReady = repo => {
  const state = data.workspaces[repo];
  return Boolean(state?.pulled && state.accessToken && state.relayVaultKey);
};

function setSyncState(repo, value) {
  syncStates.set(repo, { ...syncStates.get(repo), ...value });
  renderSyncStatus();
}

// Runs one sync after any running one. Errors are shown in the status line; callers that
// started it themselves (Sync now, setup, MCP) also get them.
function syncNow(repo, options = {}) {
  const run = syncChain.then(() => runSync(repo, options));
  syncChain = run.catch(() => {});
  return run;
}

async function runSync(repo, options = {}) {
  queuedSyncs.delete(repo);
  const manual = Boolean(options.manual);
  if (deviceLocking || deviceProtectionChanging || $("device-key-dialog")?.open) {
    if (manual) throw Error("Wait for device key protection to finish, then try again.");
    scheduleSync([repo], 5000);
    return null;
  }
  if (!manual) {
    if (!syncReady(repo) || removingVaults.has(repo)) return null;
    if (navigator.onLine === false) { setSyncState(repo, { state: "offline" }); return null; }
    if (busy || vaultSwitching || backupRunning || syncBlockedByDialog()) {
      scheduleSync([repo], 5000);
      return null;
    }
  }
  lastSyncAttempt = Date.now();
  syncRunning = true;
  setSyncState(repo, { state: "syncing" });
  updateSyncFields();
  try {
    const result = await syncVault(repo, options);
    if (result?.aborted) return null;
    setSyncState(repo, { state: "ok", syncedAt: Date.now(), error: "" });
    if (result.conflicts.length || result.keptEdits.length || result.topologyWarnings?.length) showSyncNotice(repo, result);
    if (result.recreated) toast("The vault was missing on GitHub. Hopline saved this device’s copy there again.");
    render();
    return result;
  } catch (error) {
    if (removingVaults.has(repo) || (!options.activate && !Object.hasOwn(data.workspaces, repo))) return null;
    const state = offlineError(error) || error.name === "AbortError" ? "offline" : "error";
    setSyncState(repo, { state, error: syncErrorMessage(error) });
    throw error;
  } finally {
    syncRunning = false;
    updateSyncFields();
    renderSyncStatus();
  }
}

function scheduleSync(repos, delay = syncDelayMs) {
  for (const repo of repos) if (repo) queuedSyncs.add(repo);
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    for (const repo of [...queuedSyncs]) syncNow(repo).catch(() => {});
  }, delay);
}
const syncAllSoon = (delay = 0) => scheduleSync(Object.keys(data.workspaces).filter(syncReady), delay);

// Called by updateData after each saved change that did not come from a sync.
function noteVaultChange(previous, current) {
  const changed = Object.keys(current.workspaces).filter(repo => current.workspaces[repo] !== previous.workspaces[repo]);
  if (changed.length) scheduleSync(changed.filter(syncReady));
}

function startAutoSync() {
  syncAllSoon(0);
  setInterval(() => syncAllSoon(0), syncEveryMs);
  setInterval(renderSyncStatus, 30000);
  const foreground = () => {
    if (document.visibilityState !== "hidden" && Date.now() - lastSyncAttempt > syncForegroundGapMs) syncAllSoon(500);
  };
  document.addEventListener("visibilitychange", foreground);
  window.addEventListener("focus", foreground);
  window.addEventListener("online", () => syncAllSoon(0));
  window.addEventListener("offline", () => {
    for (const repo of Object.keys(data.workspaces).filter(syncReady)) setSyncState(repo, { state: "offline" });
  });
}

// ---- Status ----------------------------------------------------------------------------------
function waitingChanges(repo) {
  const changes = unsyncedVaults.get(repo);
  if (!changes) return 0;
  const active = changes.connections.size + changes.identities.size + changes.snippets.size;
  let trashOnly = 0;
  for (const key of changes.trash || []) {
    const [kind, id] = key.split(":");
    if (!changes[kind]?.has(id)) trashOnly++;
  }
  return active + trashOnly;
}
function syncStatusFor(repo) {
  const known = syncStates.get(repo) || {};
  const state = known.state || (syncReady(repo) ? "ok" : "no-access");
  return syncStatusText({ ...known, state, waiting: waitingChanges(repo) });
}
function renderSyncStatus() {
  const repo = data.repo;
  const known = syncStates.get(repo) || {};
  const text = repo ? syncStatusFor(repo) : "";
  $("sync-state").textContent = text;
  $("sync-state").hidden = !repo || Boolean(setupStep);
  const short = { syncing: "Syncing", offline: "Offline", error: "Paused" }[known.state];
  const waiting = repo ? waitingChanges(repo) : 0;
  const navDot = $("nav-indicator");
  if (navDot) {
    navDot.textContent = short || (waiting && !known.syncedAt ? "Unsynced" : "");
    navDot.title = text;
  }
  const omitted = repo ? linkedIdentityCounts.get(repo) || 0 : 0;
  $("sync-linked").hidden = !omitted || Boolean(setupStep);
  $("sync-linked-text").textContent = omitted === 1 ?
    "1 identity used by synced connections is saved only on this device. Other devices see the connection without it." :
    omitted + " identities used by synced connections are saved only on this device. Other devices see the connections without them.";
}

const vaultKindLabels = { connections: "connection", identities: "identity", snippets: "snippet" };
function showSyncNotice(repo, { conflicts = [], keptEdits = [], topologyWarnings = [] }) {
  syncNotice = { repo, conflicts, keptEdits, topologyWarnings };
  const box = $("sync-notice");
  const items = [
    ...conflicts.map(item => node("li", "", item.name + " (" + vaultKindLabels[item.kind] + "): changed on both devices. " +
      "GitHub’s version is kept; this device’s version is saved as “" + item.copyName + "”.")),
    ...keptEdits.map(item => node("li", "", item.name + " (" + vaultKindLabels[item.kind] + "): deleted on " +
      item.deletedOn + " but edited " + (item.deletedOn === "GitHub" ? "on this device" : "on another device") +
      ", so it was kept with the edit.")),
    ...topologyWarnings.map(item => node("li", "", item.name + " (connection): marked for review because it " + item.reason + "."))];
  const list = node("ul");
  list.append(...items);
  box.replaceChildren(node("p", "", "In " + repo + ", " + (items.length === 1 ? "1 entry needs attention" : items.length + " entries need attention") +
    " after sync. Nothing was discarded."), list,
    action("Dismiss", "text-button", () => { syncNotice = undefined; box.hidden = true; }));
  box.hidden = repo !== data.repo;
  toast(conflicts.length ? "Sync kept both versions of " + conflicts.length + " changed " +
    (conflicts.length === 1 ? "entry" : "entries") + ". See Vault."
    : topologyWarnings.length ? "Sync flagged jump-host conflicts for review. See Vault."
    : "Sync kept entries that were edited and deleted. See Vault.");
}

// ---- Snapshots, undo and restore -------------------------------------------------------------
const snapshotReasons = { sync: "Before sync", resync: "Before Resync", restore: "Before restoring a snapshot",
  "vault-restore": "Before restoring from GitHub history" };
const snapshotTime = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });
function renderSnapshots() {
  const repo = data.repo;
  const snapshots = (data.snapshots || []).filter(item => item.repo === repo);
  $("undo-sync").disabled = !snapshots.some(item => item.reason === "sync");
  $("vault-history-section").hidden = !repo;
  if (!repo) {
    $("vault-history-list").replaceChildren();
    signal("vault-history-status", "");
  }
  $("snapshot-help").textContent = repo ? "Hopline keeps the last " + syncSnapshotLimit + " versions of " + repo +
    " from before a sync, Resync or restore. Restoring one brings its entries back; the next sync sends them to GitHub." :
    "Snapshots are kept for GitHub vaults. Open one to see them.";
  if (!snapshots.length) {
    $("snapshot-list").replaceChildren(...(repo
      ? [node("li", "field-help", "No snapshots saved yet for this vault.")]
      : []));
    return;
  }
  $("snapshot-list").replaceChildren(...snapshots.map(item => {
    const row = node("li", "snapshot-row");
    const plural = (n, one, many) => n + " " + (n === 1 ? one : many);
    const count = plural(item.state.local.length, "connection", "connections") + ", " +
      plural(item.state.relayIdentities.length, "identity", "identities") + ", " +
      plural(item.state.snippets.length, "snippet", "snippets");
    const label = (snapshotReasons[item.reason] || "Snapshot") + " · " +
      snapshotTime.format(item.at) + " · " + count;
    const text = node("span", "", label);
    const restore = action("Restore", "secondary", async () => {
      if (typeof confirmAction === "function" && !await confirmAction({
        title: "Restore this snapshot?",
        object: label,
        description: "Replaces " + repo + " on this device with this snapshot (keeping your current state as a new snapshot first). The next sync sends the restored version to GitHub.",
        action: "Restore snapshot"
      })) return;
      await restoreSnapshot(item.id);
    });
    restore.setAttribute("aria-label", "Restore " + label);
    row.append(text, restore);
    return row;
  }));
}

async function restoreSnapshot(id) {
  const snapshot = (data.snapshots || []).find(item => item.id === id);
  if (!snapshot || !Object.hasOwn(data.workspaces, snapshot.repo)) return false;
  if (busy || vaultSwitching || syncApplying) {
    signal("snapshot-status", "Wait for sync to finish, then try again.", "error");
    return false;
  }
  try {
    await syncChain;
    await deviceVaultWrites;
    const repo = snapshot.repo, state = workspace(repo);
    const before = vaultSnapshot(repo, "restore", state);
    await updateData({ ...data, workspaces: { ...data.workspaces, [repo]: { ...state, ...snapshot.state } },
      snapshots: snapshotsWith(before) });
    render();
    renderSnapshots();
    signal("snapshot-status", "Restored " + repo + " to " + snapshotTime.format(snapshot.at) +
      ". The next sync sends this version to GitHub; the replaced version is kept as a snapshot.", "success");
    return true;
  } catch (error) {
    signal("snapshot-status", error.message, "error");
    return false;
  }
}

$("undo-sync").onclick = async () => {
  const last = (data.snapshots || []).find(item => item.repo === data.repo && item.reason === "sync");
  if (!last) return;
  if (typeof confirmAction === "function" && !await confirmAction({
    title: "Undo last sync?",
    object: data.repo + " · " + snapshotTime.format(last.at),
    description: "Replaces your current local vault with the snapshot saved right before the last sync (keeping a snapshot of your current state first).",
    action: "Undo last sync"
  })) return;
  await restoreSnapshot(last.id);
};

// ---- Resync ----------------------------------------------------------------------------------
let resyncPlan;
async function openResync() {
  const repo = data.repo;
  if (!repo || busy || vaultSwitching) return;
  resyncPlan = undefined;
  $("resync-title").textContent = "Replace " + repo + " on this device with GitHub’s version?";
  $("resync-name-label").textContent = repo;
  $("resync-name").value = "";
  $("resync-confirm").disabled = true;
  $("resync-losses").replaceChildren();
  signal("resync-status", "Checking GitHub…");
  if (typeof openDialog === "function") openDialog($("resync-warning"), $("resync-name"));
  else $("resync-warning").showModal();
  try {
    await syncChain;
    await deviceVaultWrites;
    const state = workspace(repo);
    const { relayKey, git, branch } = await openRemoteVault(repo);
    const remote = await git.snapshot(branch, relayKey, {
      allowLegacy: !state.manifestSynced,
      requireHashed: Boolean(state.hashedManifestSeen)
    });
    const identities = await Promise.all((state.relayIdentities || []).map(portableIdentity));
    const losses = [
      ...vaultDifferences(state.local || [], remote.mobile, { kind: "connections" }),
      ...vaultDifferences(identities, remote.relayIdentities, { kind: "identities" }),
      ...vaultDifferences(state.snippets || [], remote.snippets, { kind: "snippets" })];
    if (!$("resync-warning").open || data.repo !== repo) return;
    resyncPlan = { repo, state, remote };
    const describe = item => item.name + " (" + vaultKindLabels[item.kind] + "): " + (item.change === "removed" ?
      "only on this device, it will be removed" : item.change === "returns" ? "deleted on this device, it comes back" :
      "this device’s changes to " + item.fields.join(", ") + " will be lost");
    $("resync-losses").replaceChildren(...losses.map(item => node("li", item.change === "returns" ? "" : "loss", describe(item))));
    signal("resync-status", losses.length ? "This device matches GitHub except for:" :
      "This device already matches GitHub. Nothing will be lost.");
    updateResyncConfirm();
  } catch (error) {
    signal("resync-status", syncErrorMessage(error), "error");
  }
}
function updateResyncConfirm() {
  $("resync-confirm").disabled = !resyncPlan || $("resync-name").value.trim() !== resyncPlan.repo;
}
$("resync-name").oninput = updateResyncConfirm;

async function confirmResync() {
  const plan = resyncPlan;
  if (!plan || $("resync-name").value.trim() !== plan.repo) return;
  $("resync-confirm").disabled = true;
  try {
    await syncChain;
    await deviceVaultWrites;
    const { repo, state, remote } = plan;
    if (data.workspaces[repo] !== state) throw Error("The vault changed while this window was open. Close it and choose Resync again.");
    const local = reuseEntries(remote.mobile, [state.local || [], state.base || []]);
    const relayIdentities = await sealedIdentities(remote.relayIdentities,
      [...(state.relayIdentities || []), ...(state.baseIdentities || [])]);
    const snippets = reuseEntries(remote.snippets, [state.snippets || [], state.baseSnippets || []]);
    const trash = await sealTrashList(pruneTrash(remote.trash || []),
      [local, snippets, (state.trash || []).map(item => item.entry)],
      [...relayIdentities, ...(state.relayIdentities || []), ...(state.trash || []).filter(i => i.kind === "identities").map(i => i.entry)]);
    const synced = new Set(relayIdentities.map(row => row.id));
    const next = { ...state, local, base: local, relayIdentities, baseIdentities: relayIdentities, snippets,
      baseSnippets: snippets, trash, baseTrash: trash, pulled: true,
      manifestSynced: Boolean(state.manifestSynced || (remote.present && !remote.legacy)),
      hashedManifestSeen: Boolean(state.hashedManifestSeen || remote.hashedManifest),
      deviceIdentities: (state.deviceIdentities || []).filter(row => !synced.has(row.id)) };
    await updateData({ ...data, workspaces: { ...data.workspaces, [repo]: next },
      snapshots: snapshotsWith(vaultSnapshot(repo, "resync", state)) }, { fromSync: true });
    $("resync-warning").close();
    resyncPlan = undefined;
    syncNotice = undefined;
    $("sync-notice").hidden = true;
    setSyncState(repo, { state: "ok", syncedAt: Date.now() });
    render();
    signal("sync-status", "Resynced from GitHub: " + local.length + " connections, " + relayIdentities.length +
      " vault identities and " + snippets.length + " snippets. The earlier version is kept as a snapshot in Workspace settings.",
    "success");
  } catch (error) {
    signal("resync-status", error.message, "error");
    updateResyncConfirm();
  }
}
$("resync").onclick = openResync;
$("resync-cancel").onclick = () => { resyncPlan = undefined; $("resync-warning").close(); };
$("resync-confirm").onclick = confirmResync;

// ---- Sync now, setup and linked identities -----------------------------------------------------
async function syncFromPage({ includeLinked = false } = {}) {
  if (busy || vaultSwitching) return;
  let repo;
  try { repo = repoName($("repository").value); }
  catch (error) { signal("sync-status", error.message, "error"); return; }
  const firstSync = !syncReady(repo) || repo !== data.repo;
  const enteredToken = $("token").value.trim(), enteredRelayKey = $("hopline-key").value.trim();
  if (firstSync) setSyncBusy(true);
  signal("sync-status", "Syncing with GitHub…");
  try {
    const result = await syncNow(repo, { manual: true, includeLinked, enteredToken, enteredRelayKey, activate: true });
    finishSync(repo);
    render();
    const parts = [];
    if (firstSync) parts.push("Synced " + result.pulled.connections + " connections, " + result.pulled.identities +
      " vault identities, and " + result.pulled.snippets + " snippets.");
    else parts.push(result.pushed || result.changedLocal ? "Synced with GitHub." : "Everything is up to date.");
    if (result.conflicts.length) parts.push("Both versions of " + result.conflicts.length + " changed " +
      (result.conflicts.length === 1 ? "entry were" : "entries were") + " kept.");
    signal("sync-status", parts.join(" "), "success");
  } catch (error) {
    signal("sync-status", syncErrorMessage(error), "error");
  } finally {
    if (firstSync) setSyncBusy(false);
    renderSyncStatus();
  }
}

$("sync-linked-include").onclick = async () => {
  const repo = data.repo, state = workspace(repo);
  const linkedIds = new Set((state.local || []).map(row => row.identityId));
  const linked = (state.deviceIdentities || []).filter(row => linkedIds.has(row.id));
  if (!linked.length) return;
  if (await choosePushIdentities(linked, repo) !== "include") return;
  await syncFromPage({ includeLinked: true });
};

function choosePushIdentities(identities, repo) {
  const dialog = $("push-identities");
  $("push-identities-description").textContent =
    "Save these identities and their encrypted sign-in details to " + repo + "? Your other devices can then use them.";
  $("push-identity-list").replaceChildren(...identities.map(identity => node("li", "", identity.name)));
  dialog.returnValue = "cancel";
  return new Promise(resolve => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue), { once: true });
    if (typeof openDialog === "function") openDialog(dialog, $("push-identities-confirm") || dialog.querySelector(".primary"));
    else dialog.showModal();
  });
}

// ---- Recently deleted (per-vault 30-day trash) -----------------------------------------------
function unsyncedBaseKeys(state) {
  return new Set([
    ...(state?.base || []).map(row => "connections:" + row.id),
    ...(state?.baseIdentities || []).map(row => "identities:" + row.id),
    ...(state?.baseSnippets || []).map(row => "snippets:" + row.id)
  ]);
}

function retainWorkspaceTrash(state, items, now = Date.now()) {
  const unsynced = unsyncedBaseKeys(state);
  return (items || []).filter(item =>
    item && typeof item.deletedAt === "number" &&
    (now - item.deletedAt < trashRetentionMs || unsynced.has(trashKey(item))));
}

function vaultTrash(repo = data.repo, now = Date.now()) {
  if (!repo) return pruneTrash(data.localTrash || [], now);
  const state = workspace(repo);
  return [...retainWorkspaceTrash(state, state.trash || [], now), ...pruneTrash(state.deviceTrash || [], now)]
    .sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));
}

async function moveToTrash(kind, entry, repo = data.repo) {
  const item = { id: entry.id, kind, deletedAt: Date.now(), deletedBy: deviceName(), entry };
  const dropSame = (list, state = null) => (state ? retainWorkspaceTrash(state, list || []) : pruneTrash(list || []))
    .filter(row => !(row.kind === kind && row.id === entry.id));
  if (!repo) {
    const next = { ...data, localTrash: [item, ...dropSame(data.localTrash)] };
    if (kind === "connections") next.scratch = (data.scratch || []).filter(row => row.id !== entry.id);
    else if (kind === "identities") next.localIdentities = (data.localIdentities || []).filter(row => row.id !== entry.id);
    else if (kind === "snippets") next.localSnippets = (data.localSnippets || []).filter(row => row.id !== entry.id);
    return updateData(next);
  }
  const state = workspace(repo);
  const nextState = { ...state };
  if (kind === "connections") nextState.local = (state.local || []).filter(row => row.id !== entry.id);
  else if (kind === "identities") {
    const field = entry.deviceOnly ? "deviceIdentities" : "relayIdentities";
    nextState[field] = (state[field] || []).filter(row => row.id !== entry.id);
  } else if (kind === "snippets") nextState.snippets = (state.snippets || []).filter(row => row.id !== entry.id);
  if (kind === "identities" && entry.deviceOnly) {
    nextState.deviceTrash = [item, ...dropSame(state.deviceTrash)];
  } else {
    nextState.trash = [item, ...dropSame(state.trash, state)];
  }
  return setWorkspace(nextState, repo);
}

async function restoreFromTrash(kind, id, repo = data.repo) {
  if (!editAvailable()) return false;
  const match = item => item.kind === kind && item.id === id;
  if (!repo) {
    const list = pruneTrash(data.localTrash || []);
    const item = list.find(match);
    if (!item) return false;
    const restTrash = list.filter(row => !match(row));
    const next = { ...data, localTrash: restTrash };
    const entry = item.entry;
    if (kind === "connections") {
      const exists = (data.scratch || []).some(row => row.id === entry.id);
      const restored = exists ? { ...entry, id: crypto.randomUUID() } : entry;
      next.scratch = [...(data.scratch || []), restored];
    } else if (kind === "identities") {
      const exists = (data.localIdentities || []).some(row => row.id === entry.id);
      const restored = exists ? await prepareIdentity(crypto.randomUUID(), entry.name, entry.user, await readIdentity(entry)) : entry;
      next.localIdentities = [...(data.localIdentities || []), restored];
    } else if (kind === "snippets") {
      const exists = (data.localSnippets || []).some(row => row.id === entry.id);
      const restored = exists ? { ...entry, id: crypto.randomUUID() } : entry;
      next.localSnippets = [...(data.localSnippets || []), restored];
    }
    await updateData(next);
    return true;
  }
  const state = workspace(repo);
  const syncedTrash = retainWorkspaceTrash(state, state.trash || []);
  const deviceTrash = pruneTrash(state.deviceTrash || []);
  const fromDevice = deviceTrash.find(match);
  const item = syncedTrash.find(match) || fromDevice;
  if (!item) return false;
  const nextState = {
    ...state,
    trash: syncedTrash.filter(row => !match(row)),
    deviceTrash: deviceTrash.filter(row => !match(row))
  };
  const entry = item.entry;
  if (kind === "connections") {
    const exists = (state.local || []).some(row => row.id === entry.id);
    const restored = exists ? { ...entry, id: crypto.randomUUID() } : entry;
    nextState.local = [...(state.local || []), restored];
  } else if (kind === "identities") {
    const field = fromDevice || entry.deviceOnly ? "deviceIdentities" : "relayIdentities";
    const existing = allIdentities(repo).some(row => row.id === entry.id);
    let restored = entry;
    if (existing) {
      restored = await prepareIdentity(crypto.randomUUID(), entry.name, entry.user, await readIdentity(entry));
      if (field === "deviceIdentities") restored.deviceOnly = true;
      else restored.relay = true;
    }
    nextState[field] = [...(state[field] || []), restored];
  } else if (kind === "snippets") {
    const exists = (state.snippets || []).some(row => row.id === entry.id);
    const restored = exists ? { ...entry, id: crypto.randomUUID() } : entry;
    nextState.snippets = [...(state.snippets || []), restored];
  }
  await setWorkspace(nextState, repo);
  return true;
}

async function deleteFromTrash(kind, id, repo = data.repo) {
  if (!editAvailable()) return false;
  const keep = item => !(item.kind === kind && item.id === id);
  if (!repo) {
    const before = data.localTrash || [];
    const after = pruneTrash(before).filter(keep);
    if (after.length === before.length) return false;
    await updateData({ ...data, localTrash: after });
    return true;
  }
  const state = workspace(repo);
  const afterSynced = retainWorkspaceTrash(state, state.trash || []).filter(keep);
  const afterDevice = pruneTrash(state.deviceTrash || []).filter(keep);
  if (afterSynced.length === (state.trash || []).length && afterDevice.length === (state.deviceTrash || []).length) return false;
  await setWorkspace({ ...state, trash: afterSynced, deviceTrash: afterDevice }, repo);
  return true;
}

async function purgeExpiredTrash(now = Date.now()) {
  let changed = false;
  const localTrash = pruneTrash(data.localTrash || [], now);
  if (localTrash.length !== (data.localTrash || []).length) changed = true;
  const workspaces = {};
  for (const [repo, state] of Object.entries(data.workspaces || {})) {
    const trash = retainWorkspaceTrash(state, state.trash || [], now);
    const deviceTrash = pruneTrash(state.deviceTrash || [], now);
    if (trash.length !== (state.trash || []).length || deviceTrash.length !== (state.deviceTrash || []).length) {
      changed = true;
      workspaces[repo] = { ...state, trash, deviceTrash };
    } else workspaces[repo] = state;
  }
  if (changed) await updateData({ ...data, localTrash, workspaces }, { fromSync: true });
}

function renderTrashButtons() {
  const count = vaultTrash(data.repo).length;
  const label = count ? "Recently deleted (" + count + ")" : "Recently deleted";
  for (const id of ["connections-trash", "identities-trash", "snippets-trash", "vault-trash"]) {
    const button = $(id);
    if (button) (button.querySelector?.(".menu-label") || button).textContent = label;
  }
}

function renderTrashDialog(repo = data.repo) {
  const items = vaultTrash(repo);
  $("trash-vault").textContent = vaultLabel(repo);
  $("trash-empty").hidden = items.length > 0;
  const now = Date.now();
  $("trash-list").replaceChildren(...items.map(item => {
    const row = node("li", "history-row");
    const head = node("div", "history-row-head");
    const kindName = vaultKindLabels[item.kind] || item.kind;
    head.append(node("strong", "", item.entry.name), node("span", "history-meta", kindName));
    const daysLeft = Math.max(1, Math.ceil((trashRetentionMs - (now - item.deletedAt)) / (24 * 60 * 60 * 1000)));
    const meta = node("div", "history-meta", "Deleted " + snapshotTime.format(item.deletedAt) +
      (item.deletedBy ? " on " + item.deletedBy : "") + " · " + daysLeft + (daysLeft === 1 ? " day left" : " days left"));
    const actions = node("div", "actions");
    const restore = action("Restore", "secondary", async () => {
      signal("trash-status", "");
      try {
        if (await restoreFromTrash(item.kind, item.id, repo)) {
          render();
          renderTrashDialog(repo);
          signal("trash-status", "Restored “" + item.entry.name + "”.", "success");
        }
      } catch (error) { signal("trash-status", error.message, "error"); }
    });
    const purge = action("Delete permanently", "danger", async () => {
      if (!await confirmAction({
        title: "Delete permanently?", object: item.entry.name,
        description: "This removes it from Recently deleted." +
          (repo ? " Earlier versions may still exist in GitHub commit history." : " It cannot be undone."),
        action: "Delete permanently"
      })) return;
      signal("trash-status", "");
      try {
        if (await deleteFromTrash(item.kind, item.id, repo)) {
          render();
          renderTrashDialog(repo);
          signal("trash-status", "Deleted “" + item.entry.name + "” permanently.", "success");
        }
      } catch (error) { signal("trash-status", error.message, "error"); }
    });
    actions.append(restore, purge);
    row.append(head, meta, actions);
    return row;
  }));
}

function openTrashDialog(repo = data.repo) {
  signal("trash-status", "");
  renderTrashDialog(repo);
  const firstAction = $("trash-list")?.querySelector("button");
  if (typeof openDialog === "function") openDialog($("trash-dialog"), firstAction || $("trash-close"));
  else $("trash-dialog").showModal();
}

for (const id of ["connections-trash", "identities-trash", "snippets-trash", "vault-trash"]) {
  if ($(id)) $(id).onclick = () => {
    closeConnectionMenu(true);
    openTrashDialog(data.repo);
  };
}
if ($("trash-close")) $("trash-close").onclick = () => $("trash-dialog").close();

// ---- Entry history (GitHub commits for one entry) --------------------------------------------
let entryHistoryRequest = 0;

async function loadEntryHistory(repo, kind, id) {
  const { git, branch, relayKey } = await openRemoteVault(repo);
  const path = await relayRecordPath(kind, id);
  const commits = await git.listCommits(branch, { path, limit: 20 });
  if (!commits.length) return [];
  const snapshots = [];
  for (const commit of commits) {
    const entry = await git.entryAt(commit.treeSha, path, kind, relayKey);
    snapshots.push({ commit, entry });
  }
  // Compute field diffs chronologically (oldest -> newest), then return newest first.
  const versions = [];
  for (let i = snapshots.length - 1; i >= 0; i--) {
    const older = i < snapshots.length - 1 ? snapshots[i + 1].entry : null;
    const current = snapshots[i].entry;
    const changes = diffEntryVersions(kind, older, current);
    versions.push({ commit: snapshots[i].commit, entry: current, changes });
  }
  return versions.reverse();
}

async function restoreEntryVersion(repo, kind, entry) {
  if (!editAvailable()) return false;
  if (kind === "connections") {
    const restored = profile(entry);
    const existing = all(repo).find(row => row.id === restored.id);
    await saveConnection(restored, existing, repo);
  } else if (kind === "identities") {
    const validated = validateVaultIdentity(entry);
    const sealed = { ...await prepareIdentity(validated.id, validated.name, validated.user, validated), relay: true };
    await saveIdentity(sealed, repo);
  } else if (kind === "snippets") {
    const validated = validateVaultSnippet(entry);
    const rows = allSnippets(repo);
    await setSnippets(rows.some(row => row.id === validated.id)
      ? rows.map(row => row.id === validated.id ? validated : row) : [...rows, validated], repo);
  }
  return true;
}

async function openEntryHistory(repo, kind, id, name) {
  if (!repo || !id) return;
  const req = ++entryHistoryRequest;
  $("entry-history-title").textContent = "History — " + name;
  $("entry-history-subtitle").textContent = vaultLabel(repo);
  $("entry-history-list").replaceChildren();
  signal("entry-history-status", "Loading history from GitHub…");
  if (typeof openDialog === "function") openDialog($("entry-history-dialog"));
  else $("entry-history-dialog").showModal();
  try {
    const versions = await loadEntryHistory(repo, kind, id);
    if (req !== entryHistoryRequest || !$("entry-history-dialog").open) return;
    if (!versions.length) {
      signal("entry-history-status", "No earlier synced versions found on GitHub yet.");
      return;
    }
    signal("entry-history-status", "");
    $("entry-history-list").replaceChildren(...versions.map((item, index) => {
      const row = node("li", "history-row");
      const head = node("div", "history-row-head");
      const when = item.commit.date ? snapshotTime.format(new Date(item.commit.date)) : item.commit.sha.slice(0, 7);
      head.append(node("strong", "", when + (index === 0 ? " (latest on GitHub)" : "")),
        node("span", "history-meta", item.commit.device + " · " + item.commit.sha.slice(0, 7)));
      const changeList = node("ul", "history-changes");
      // Never renders clear-text secrets: diffEntryVersions marks password/key as "changed" only.
      changeList.append(...item.changes.map(change => node("li", "", change.text)));
      row.append(head, changeList);
      if (item.entry) {
        const actions = node("div", "actions");
        const restore = action("Restore this version", "secondary", async () => {
          if (typeof confirmAction === "function" && !await confirmAction({
            title: "Restore this version?",
            object: name + " (" + when + ")",
            description: "Replaces the current version on this device with this earlier version. It will sync to GitHub.",
            action: "Restore version"
          })) return;
          restore.disabled = true;
          signal("entry-history-status", "");
          try {
            if (!await restoreEntryVersion(repo, kind, item.entry)) {
              restore.disabled = false;
              return;
            }
            render();
            $("entry-history-dialog").close();
            if (kind === "connections" && $("editor").open) $("editor").close();
            if (kind === "identities" && $("identity-editor").open) $("identity-editor").close();
            if (kind === "snippets" && $("snippet-editor").open) $("snippet-editor").close();
            toast("Restored version. It will sync to GitHub.");
          } catch (error) {
            signal("entry-history-status", error.message, "error");
            restore.disabled = false;
          }
        });
        actions.append(restore);
        row.append(actions);
      }
      return row;
    }));
  } catch (error) {
    if (req === entryHistoryRequest) signal("entry-history-status", syncErrorMessage(error), "error");
  }
}

if ($("entry-history-close")) $("entry-history-close").onclick = () => $("entry-history-dialog").close();

// ---- Vault history (GitHub sync commits + restore vault to a commit) -------------------------
let vaultHistoryRequest = 0;

async function loadVaultHistoryCommits(repo, limit = 20) {
  const { git, branch, relayKey } = await openRemoteVault(repo);
  const fetched = await git.listCommits(branch, { limit: limit + 1 });
  const commits = fetched.slice(0, limit);
  const trees = new Map();
  const manifestHashesByTree = new Map();
  const decoded = new Map();
  const blobsFor = async treeSha => {
    if (!treeSha) return new Map();
    if (!trees.has(treeSha)) trees.set(treeSha, await git.treeBlobs(treeSha));
    return trees.get(treeSha);
  };
  const hashesFor = async treeSha => {
    if (!treeSha) return null;
    if (!manifestHashesByTree.has(treeSha)) {
      manifestHashesByTree.set(treeSha, typeof git.manifestHashes === "function"
        ? await git.manifestHashes(treeSha, relayKey).catch(() => null)
        : null);
    }
    return manifestHashesByTree.get(treeSha);
  };
  const decodePath = async (path, sha, expectedHash = "") => {
    const key = path + ":" + sha + ":" + expectedHash;
    if (!decoded.has(key)) decoded.set(key, await git.readRecordBlob(path, sha, relayKey, expectedHash).catch(() => null));
    return decoded.get(key);
  };
  const collectSnap = async (entries, hashes) => {
    const snap = { connections: [], identities: [], snippets: [], trash: [] };
    for (let start = 0; start < entries.length; start += 6) {
      await Promise.all(entries.slice(start, start + 6).map(async ([path, sha]) => {
        const expectedHash = hashes && typeof hashes[path] === "string" ? hashes[path] : "";
        const record = await decodePath(path, sha, expectedHash);
        if (!record) return;
        if (path.startsWith("trash/")) snap.trash.push(record);
        else snap[path.split("/")[0]].push(record);
      }));
    }
    return snap;
  };
  const bySha = new Map(fetched.map(c => [c.sha, c]));
  const branchHeadSha = commits[0]?.sha || "";
  const items = [];
  for (const commit of commits) {
    const currentBlobs = await blobsFor(commit.treeSha);
    // Hide bootstrap (.hopline-init) or pre-vault commits that contain no Hopline vault manifest.
    if (!currentBlobs.has(VAULT_PATH) && !currentBlobs.has(LEGACY_VAULT_PATH)) continue;
    const parentCommit = commit.parentSha ? bySha.get(commit.parentSha) : null;
    const parentBlobs = parentCommit ? await blobsFor(parentCommit.treeSha) : new Map();
    const counts = commit.counts || diffTreeCounts(parentBlobs, currentBlobs);
    const beforePairs = [], afterPairs = [];
    const paths = new Set([...parentBlobs.keys(), ...currentBlobs.keys()]);
    for (const path of paths) {
      if (!relayRecordPattern.test(path)) continue;
      const beforeSha = parentBlobs.get(path), afterSha = currentBlobs.get(path);
      if (beforeSha === afterSha) continue;
      if (beforeSha) beforePairs.push([path, beforeSha]);
      if (afterSha) afterPairs.push([path, afterSha]);
    }
    const [parentHashes, currentHashes] = await Promise.all([
      parentCommit ? hashesFor(parentCommit.treeSha) : Promise.resolve(null),
      hashesFor(commit.treeSha)
    ]);
    const [beforeSnap, afterSnap] = await Promise.all([
      collectSnap(beforePairs, parentHashes),
      collectSnap(afterPairs, currentHashes)
    ]);
    const changes = diffVaultSnapshots(beforeSnap, afterSnap);
    items.push({ ...commit, headSha: branchHeadSha, counts, changes });
  }
  return items;
}

function restoreVaultToCommit(repo, commit, options = {}) {
  const run = syncChain.then(() => runRestoreVaultToCommit(repo, commit, options));
  syncChain = run.catch(() => {});
  return run;
}

async function runRestoreVaultToCommit(repo, commit, { expectedHeadSha = commit?.headSha || "" } = {}) {
  if (busy || vaultSwitching || syncApplying || deviceProtectionChanging || deviceLocking) {
    throw Error("Wait for sync or device key update to finish, then try again.");
  }
  const startKeyToken = currentDeviceKeyToken();
  busy = true;
  syncRunning = true;
  setSyncState(repo, { state: "syncing" });
  updateSyncFields();
  try {
    await deviceVaultWrites;
    if (removingVaults.has(repo) || !Object.hasOwn(data.workspaces, repo)) {
      throw Error("This vault was removed from this device.");
    }
    const wsCheck = workspace(repo);
    const [baseIdsP, localIdsP, baseTrashP, localTrashP] = await Promise.all([
      Promise.all((wsCheck.baseIdentities || []).map(portableIdentity)),
      Promise.all((wsCheck.relayIdentities || []).map(portableIdentity)),
      portableTrashList(wsCheck.baseTrash || []),
      portableTrashList(wsCheck.trash || [])
    ]);
    const hasUnsynced =
      !sameVaultRecord((wsCheck.local || []).map(profile), (wsCheck.base || []).map(profile)) ||
      !sameVaultRecord(localIdsP, baseIdsP) ||
      !sameVaultRecord((wsCheck.snippets || []).map(validateVaultSnippet), (wsCheck.baseSnippets || []).map(validateVaultSnippet)) ||
      !sameVaultRecord(localTrashP.map(validateTrashEntry), baseTrashP.map(validateTrashEntry));
    if (hasUnsynced) {
      throw Error("Sync your local changes before restoring an earlier vault version.");
    }
    const { git, branch, relayKey } = await openRemoteVault(repo);
    const currentWs = workspace(repo);
    const requireHashed = Boolean(currentWs.hashedManifestSeen);
    const headSnap = await git.snapshot(branch, relayKey, { allowLegacy: false, requireHashed });
    if (headSnap.commitSha && (!expectedHeadSha || headSnap.commitSha !== expectedHeadSha)) {
      throw Error("New commits arrived on GitHub since history was loaded. Sync and reload history before restoring.");
    }
    const target = await git.snapshotAt(commit.treeSha, relayKey, { allowLegacy: false, requireHashed: false });
    if (!target.present) {
      throw Error("This commit does not contain a Hopline vault and cannot be restored.");
    }
    if (currentDeviceKeyToken() !== startKeyToken) {
      throw Error("The device key changed during restore. Try again.");
    }
    if (removingVaults.has(repo) || !Object.hasOwn(data.workspaces, repo)) {
      throw Error("This vault was removed from this device.");
    }
    const now = Date.now();
    const who = deviceName();
    const targetConnections = target.mobile.map(profile);
    const targetIdentities = target.relayIdentities.map(validateVaultIdentity);
    const targetSnippets = target.snippets.map(validateVaultSnippet);
    const activeKeys = new Set([
      ...targetConnections.map(row => "connections:" + row.id),
      ...targetIdentities.map(row => "identities:" + row.id),
      ...targetSnippets.map(row => "snippets:" + row.id)
    ]);
    const trashMap = new Map();
    for (const item of pruneTrash(target.trash || [], now)) {
      const clean = validateTrashEntry(item);
      if (!activeKeys.has(trashKey(clean))) trashMap.set(trashKey(clean), clean);
    }
    // Preserve unexpired 30-day Trash entries from headSnap so restoring never purges Trash.
    for (const item of pruneTrash(headSnap.trash || [], now)) {
      const clean = validateTrashEntry(item);
      const key = trashKey(clean);
      if (activeKeys.has(key)) continue;
      const existing = trashMap.get(key);
      if (!existing || (clean.deletedAt || 0) >= (existing.deletedAt || 0)) {
        trashMap.set(key, clean);
      }
    }
    // Preserve active entries present in headSnap but displaced by the restore in 30-day synced Trash.
    for (const [kind, list] of [
      ["connections", headSnap.mobile || []],
      ["identities", headSnap.relayIdentities || []],
      ["snippets", headSnap.snippets || []]
    ]) {
      for (const entry of list) {
        const key = kind + ":" + entry.id;
        if (activeKeys.has(key)) continue;
        trashMap.set(key, validateTrashEntry({ id: entry.id, kind, deletedAt: now, deletedBy: who, entry }));
      }
    }
    const uploadTrash = [...trashMap.values()].sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));
    const upload = {
      connections: targetConnections,
      identities: targetIdentities,
      snippets: targetSnippets,
      trash: uploadTrash
    };
    const expected = {
      connections: headSnap.mobile,
      identities: headSnap.relayIdentities,
      snippets: headSnap.snippets,
      trash: (headSnap.trash || []).map(validateTrashEntry)
    };
    // Push FIRST: never mutate local state before push succeeds, and never blindly overwrite
    // concurrent remote commits on remote-changed.
    let pushed = false;
    try {
      pushed = await git.push(branch, upload, expected, relayKey, async () => {
        if (currentDeviceKeyToken() !== startKeyToken) throw Error("The device key changed during restore. Try again.");
        if (removingVaults.has(repo) || !Object.hasOwn(data.workspaces, repo)) throw Error("This vault was removed from this device.");
      }, { device: who, restoredFrom: commit.sha.slice(0, 7), allowLegacy: false, requireHashed });
    } catch (error) {
      if (error.code === "remote-changed") {
        throw Error("New commits arrived on GitHub during restore. Sync and reload history before restoring.");
      }
      throw error;
    }

    await deviceVaultWrites;
    if (currentDeviceKeyToken() !== startKeyToken) {
      throw Error("The device key changed after restore pushed. Sync to update this device.");
    }
    if (removingVaults.has(repo) || !Object.hasOwn(data.workspaces, repo)) {
      return { pushed, snapshotId: "" };
    }
    const state = workspace(repo);
    const beforeSnapshot = vaultSnapshot(repo, "vault-restore", state);
    const local = reuseEntries(targetConnections, [state.local || [], state.base || []]);
    const relayIdentities = await sealedIdentities(targetIdentities,
      [...(state.relayIdentities || []), ...(state.baseIdentities || [])]);
    const snippets = reuseEntries(targetSnippets, [state.snippets || [], state.baseSnippets || []]);
    const trash = await sealTrashList(uploadTrash,
      [local, snippets, (state.trash || []).map(i => i.entry)],
      [...relayIdentities, ...(state.relayIdentities || [])]);
    const synced = new Set(relayIdentities.map(row => row.id));
    const next = {
      ...state, local, relayIdentities, snippets, trash,
      base: local, baseIdentities: relayIdentities, baseSnippets: snippets, baseTrash: trash,
      pulled: true, manifestSynced: true, hashedManifestSeen: true,
      deviceIdentities: (state.deviceIdentities || []).filter(row => !synced.has(row.id))
    };

    syncApplying = true;
    try {
      await updateData({
        ...data,
        workspaces: { ...data.workspaces, [repo]: next },
        snapshots: snapshotsWith(beforeSnapshot)
      }, { fromSync: true });
    } finally { syncApplying = false; }

    setSyncState(repo, { state: "ok", syncedAt: Date.now(), error: "" });
    render();
    renderSnapshots();
    return { pushed, snapshotId: beforeSnapshot.id };
  } finally {
    busy = false;
    syncRunning = false;
    updateSyncFields();
    renderSyncStatus();
  }
}

async function renderVaultHistory(repo = data.repo) {
  if (!repo) return;
  const req = ++vaultHistoryRequest;
  const button = $("load-vault-history");
  if (button) button.disabled = true;
  signal("vault-history-status", "Loading commit history from GitHub…");
  $("vault-history-list").replaceChildren();
  try {
    const commits = await loadVaultHistoryCommits(repo, 20);
    if (req !== vaultHistoryRequest) return;
    if (!commits.length) {
      signal("vault-history-status", "No sync commits found on GitHub yet.");
      return;
    }
    signal("vault-history-status", "");
    $("vault-history-list").replaceChildren(...commits.map((commit, index) => {
      const row = node("li", "history-row");
      const head = node("div", "history-row-head");
      const when = commit.date ? snapshotTime.format(new Date(commit.date)) : commit.sha.slice(0, 7);
      const counts = commit.counts || { added: 0, changed: 0, deleted: 0 };
      const summary = "+" + counts.added + " added · " + counts.changed + " changed · " + counts.deleted + " deleted";
      head.append(node("strong", "", when + (index === 0 ? " (current)" : "")),
        node("span", "history-meta", commit.device + " · " + commit.sha.slice(0, 7)));
      const detail = node("div", "history-meta", (commit.restoredFrom ? "Restored to " + commit.restoredFrom + " · " : "") + summary);
      row.append(head, detail);
      const changes = commit.changes;
      if (changes?.total > 0) {
        const details = node("details", "history-details");
        details.append(node("summary", "", "Show changes"));
        const groups = [
          ["Added", changes.added],
          ["Restored from trash", changes.restored],
          ["Changed", changes.changed],
          ["Moved to trash", changes.trashed],
          ["Deleted", changes.deleted]
        ];
        for (const [label, list] of groups) {
          if (!list?.length) continue;
          const section = node("div", "history-group");
          section.append(node("div", "history-group-title", label));
          const ul = node("ul", "history-changes");
          const shown = list.slice(0, 10);
          ul.append(...shown.map(entry => node("li", "", entry.text)));
          section.append(ul);
          if (list.length > 10) {
            const more = action("+" + (list.length - 10) + " more", "text-button history-more", () => {
              ul.append(...list.slice(10).map(entry => node("li", "", entry.text)));
              more.remove();
            });
            section.append(more);
          }
          details.append(section);
        }
        row.append(details);
      }
      if (index > 0) {
        const actions = node("div", "actions");
        const restore = action("Restore vault to this point", "secondary", async () => {
          if (!await confirmAction({
            title: "Restore vault to this commit?",
            object: repo + " · " + when,
            description: "Your current vault will be saved as a local snapshot first. The restored vault will be pushed as a new commit without rewriting Git history.",
            action: "Restore vault", destructive: false
          })) return;
          restore.disabled = true;
          signal("vault-history-status", "Restoring vault and pushing new commit…");
          try {
            await restoreVaultToCommit(repo, commit, { expectedHeadSha: commits[0]?.sha || "" });
            await renderVaultHistory(repo);
            signal("vault-history-status", "Restored " + repo + " to " + commit.sha.slice(0, 7) +
              " and pushed as a new commit. Previous state saved as a local snapshot.", "success");
          } catch (error) {
            signal("vault-history-status", syncErrorMessage(error), "error");
            restore.disabled = false;
          }
        });
        actions.append(restore);
        row.append(actions);
      }
      return row;
    }));
  } catch (error) {
    if (req === vaultHistoryRequest) signal("vault-history-status", syncErrorMessage(error), "error");
  } finally {
    if (button && req === vaultHistoryRequest) button.disabled = false;
  }
}

if ($("load-vault-history")) $("load-vault-history").onclick = () => renderVaultHistory(data.repo);

vaultReady.then(async ready => {
  await loadDeviceName();
  if (!ready) return;
  await purgeExpiredTrash().catch(() => {});
  renderTrashButtons();
  renderSyncStatus();
  startAutoSync();
});
