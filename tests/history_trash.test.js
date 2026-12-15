"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const load = require("./load");

const canonical = value => JSON.parse(JSON.stringify(value));
const activeTimers = new Set();

function trackedSetTimeout(fn, ms, ...args) {
  const handle = setTimeout((...a) => {
    activeTimers.delete(handle);
    return fn(...a);
  }, ms, ...args);
  activeTimers.add(handle);
  return handle;
}

function trackedClearTimeout(handle) {
  activeTimers.delete(handle);
  return clearTimeout(handle);
}

test.afterEach(() => {
  for (const handle of activeTimers) clearTimeout(handle);
  activeTimers.clear();
});

function memoryStorage() {
  const values = new Map();
  return {
    values,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
    key: index => [...values.keys()][index] ?? null,
    get length() { return values.size; }
  };
}

function makeFakeGithub(repo, token) {
  const standIn = fs.readFileSync(path.join(__dirname, "github_stand_in.js"), "utf8");
  const ctx = vm.createContext({
    Response, TextEncoder, TextDecoder, URLSearchParams, atob, btoa, Date, Map, Set, Math, JSON, Number, String, Boolean, Array, Object, Error, TypeError,
    fetch: async () => { throw Error("Unexpected network fetch"); }
  });
  const server = vm.runInContext(standIn + `\nfakeGithub(${JSON.stringify(repo)}, ${JSON.stringify(token)}, { online: true });`, ctx);
  return { server, fetch: ctx.fetch };
}

// Creates an isolated simulated Hopline device connected to a shared fake GitHub server.
async function makeDevice({ name, repo, token, vaultKeyText, fetchFn }) {
  const storage = memoryStorage();
  storage.setItem("hopline-device-name", name);
  const disk = new Map();
  const elements = new Map();
  const el = id => {
    if (!elements.has(id)) {
      elements.set(id, {
        id, value: "", textContent: "", hidden: false, disabled: false, open: false,
        placeholder: "", title: "", className: "", children: [],
        addEventListener() {}, setAttribute() {}, removeAttribute() {},
        replaceChildren(...items) { this.children = items; },
        append(...items) { this.children.push(...items); },
        showModal() { this.open = true; }, close() { this.open = false; },
        focus() {}, select() {}, click() { this.onclick?.(); }, reset() {}
      });
    }
    return elements.get(id);
  };
  const files = ["connections.js", "sync_merge.js", "identities.js", "device_key.js", "vault.js", "sync.js"];
  const api = load(files, `
    identityStorageKey = crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    deviceVaultFile = async (action, path, text) => {
      if (action === "read") return disk.get(path);
      if (action === "remove") { disk.delete(path); return; }
      disk.set(path, text);
    };
    listDeviceVaultFiles = async () => [...disk.keys()];
    deviceVaultIndex = null;
    function workspace(targetRepo = data.repo) {
      return data.workspaces[targetRepo] || { local: [], base: [], pulled: false };
    }
    async function updateData(next) {
      data = await writeDeviceVault(next);
    }
    async function setWorkspace(value, targetRepo = data.repo) {
      await updateData({ ...data, workspaces: { ...data.workspaces, [targetRepo]: value } });
    }
    function all(targetRepo = data.repo) { return data.workspaces[targetRepo]?.local || []; }
    function allIdentities(targetRepo = data.repo) {
      return [...(data.workspaces[targetRepo]?.relayIdentities || []), ...(data.workspaces[targetRepo]?.deviceIdentities || [])];
    }
    function allSnippets(targetRepo = data.repo) { return data.workspaces[targetRepo]?.snippets || []; }
    async function setSnippets(snippets, targetRepo = data.repo) {
      await setWorkspace({ ...workspace(targetRepo), snippets }, targetRepo);
    }
    async function saveConnection(row, previous, targetRepo = data.repo) {
      const state = workspace(targetRepo);
      const local = previous ? state.local.map(item => item.id === previous.id ? row : item) : [...(state.local || []), row];
      await setWorkspace({ ...state, local }, targetRepo);
    }
    async function saveIdentity(identity, targetRepo = data.repo) {
      const state = workspace(targetRepo);
      const list = state.relayIdentities || [];
      const relayIdentities = list.some(item => item.id === identity.id)
        ? list.map(item => item.id === identity.id ? identity : item) : [...list, identity];
      await setWorkspace({ ...state, relayIdentities }, targetRepo);
    }
    async function prepareIdentity(id, n, u, vals) {
      return {
        id, name: n.trim(), user: (u || "").trim(),
        credentials: await sealIdentity(id, { password: vals.password || "", key: vals.key || "" }),
        passwordReady: Boolean(vals.password), keyReady: Boolean(vals.key)
      };
    }
    ({
      syncVault, planSync, moveToTrash, restoreFromTrash, deleteFromTrash, vaultTrash, purgeExpiredTrash,
      loadEntryHistory, restoreEntryVersion, loadVaultHistoryCommits, restoreVaultToCommit, restoreSnapshot,
      sealDeviceSecret, readDeviceSecret, readIdentity, sealIdentity, importRelayVaultKey, createRelayVaultKey,
      github, profile, validateVaultIdentity, validateVaultSnippet,
      setData: next => { data = next; },
      getData: () => data,
      setWorkspace, updateData,
      setDeviceKey: async () => { identityStorageKey = await identityStorageKey; }
    });
  `, {
    AbortSignal, Response, Intl, fetch: fetchFn, localStorage: storage,
    navigator: { onLine: true },
    document: { visibilityState: "visible", addEventListener() {} },
    window: { addEventListener() {} },
    setTimeout: trackedSetTimeout, clearTimeout: trackedClearTimeout, setInterval: () => 0,
    $: el,
    node: (tag, cls, text) => ({ tag, className: cls, textContent: text || "", children: [], append(...a) { this.children.push(...a); } }),
    action: (text, cls, onclick) => ({ textContent: text, className: cls, onclick, setAttribute() {} }),
    signal: () => {}, toast: () => {}, render: () => {}, updateSyncFields: () => {}, finishSync: () => {},
    editAvailable: () => true,
    identityName: s => s.trim(),
    identityUser: s => s.trim(),
    updateSyncWarnings: async () => {},
    unsyncedVaults: new Map(),
    vaultReady: Promise.resolve(false),
    busy: false, vaultSwitching: false, backupRunning: false, deviceLocking: false, deviceProtectionChanging: false,
    setupStep: 0,
    data: { repo, workspaces: {}, scratch: [], localIdentities: [], localSnippets: [], localTrash: [], snapshots: [] },
    disk
  });

  await api.setDeviceKey();
  const state = {
    local: [], base: [], relayIdentities: [], baseIdentities: [], deviceIdentities: [],
    snippets: [], baseSnippets: [], trash: [], baseTrash: [], deviceTrash: [], pulled: false,
    accessToken: await api.sealDeviceSecret("github-token:" + repo, token),
    relayVaultKey: await api.sealDeviceSecret("relay-vault:" + repo, vaultKeyText)
  };
  await api.updateData({ repo, workspaces: { [repo]: state }, scratch: [], localIdentities: [], localSnippets: [], localTrash: [], snapshots: [] });

  // Sync wrapper that keeps VM's `data` and outer `data` identical.
  return {
    api, storage, disk,
    get state() { return api.getData().workspaces[repo]; },
    get snapshots() { return api.getData().snapshots || []; },
    async sync() { return api.syncVault(repo); }
  };
}

test("delete moves entries to synced 30-day trash and another device can restore them (with decrypted credentials)", async () => {
  const repo = "acme/vault", token = "ghp_test_token";
  const { server, fetch } = makeFakeGithub(repo, token);
  const { createRelayVaultKey } = load(["identities.js"], "({ createRelayVaultKey })");
  const vaultKey = createRelayVaultKey();

  const laptop = await makeDevice({ name: "Laptop", repo, token, vaultKeyText: vaultKey, fetchFn: fetch });
  const phone = await makeDevice({ name: "Phone", repo, token, vaultKeyText: vaultKey, fetchFn: fetch });

  // Initial sync on both devices.
  await laptop.sync();
  await phone.sync();

  // Laptop creates a connection, identity (with password + key), and snippet, and syncs.
  const secretPass = "super-secret-password-42";
  const secretKey = "-----BEGIN OPENSSH PRIVATE KEY-----\nTESTKEYMATERIAL\n-----END OPENSSH PRIVATE KEY-----";
  const identity = {
    id: "id-1", name: "Prod SSH", user: "deploy", relay: true,
    credentials: await laptop.api.sealIdentity("id-1", { password: secretPass, key: secretKey }),
    passwordReady: true, keyReady: true
  };
  const connection = laptop.api.profile({ id: "conn-1", name: "App Server", host: "app.example", port: 2222, user: "deploy", identityId: "id-1" });
  const snippet = laptop.api.validateVaultSnippet({ id: "snip-1", name: "Restart", script: "systemctl restart app" });
  await laptop.api.setWorkspace({
    ...laptop.state, local: [connection], relayIdentities: [identity], snippets: [snippet]
  }, repo);
  await laptop.sync();
  await phone.sync();
  assert.equal(phone.state.local.length, 1);
  assert.equal(phone.state.relayIdentities.length, 1);
  assert.equal(phone.state.snippets.length, 1);

  // Laptop deletes all three -> they move to Recently deleted (not permanent delete) and sync.
  await laptop.api.moveToTrash("connections", laptop.state.local[0], repo);
  await laptop.api.moveToTrash("identities", laptop.state.relayIdentities[0], repo);
  await laptop.api.moveToTrash("snippets", laptop.state.snippets[0], repo);
  assert.equal(laptop.state.local.length, 0);
  assert.equal(laptop.api.vaultTrash(repo).length, 3);
  await laptop.sync();

  // Phone syncs: active entries are gone, all three are in phone's synced trash.
  await phone.sync();
  assert.equal(phone.state.local.length, 0);
  assert.equal(phone.state.relayIdentities.length, 0);
  assert.equal(phone.state.snippets.length, 0);
  const phoneTrash = phone.api.vaultTrash(repo);
  assert.equal(phoneTrash.length, 3);
  assert.equal(phoneTrash[0].deletedBy, "Laptop");

  // Phone restores all three from trash and syncs!
  assert.equal(await phone.api.restoreFromTrash("connections", "conn-1", repo), true);
  assert.equal(await phone.api.restoreFromTrash("identities", "id-1", repo), true);
  assert.equal(await phone.api.restoreFromTrash("snippets", "snip-1", repo), true);
  assert.equal(phone.api.vaultTrash(repo).length, 0);
  await phone.sync();

  // Verify credentials decrypt on Phone AND Laptop after sync!
  const phoneCreds = await phone.api.readIdentity(phone.state.relayIdentities[0]);
  assert.equal(phoneCreds.password, secretPass);
  assert.equal(phoneCreds.key, secretKey);

  await laptop.sync();
  assert.equal(laptop.state.local.length, 1);
  assert.equal(laptop.state.local[0].host, "app.example");
  assert.equal(laptop.state.snippets[0].script, "systemctl restart app");
  assert.equal(laptop.api.vaultTrash(repo).length, 0);
  const laptopCreds = await laptop.api.readIdentity(laptop.state.relayIdentities[0]);
  assert.equal(laptopCreds.password, secretPass);
  assert.equal(laptopCreds.key, secretKey);

  // Deleting permanently from trash removes it from GitHub and from the other device.
  await laptop.api.moveToTrash("snippets", laptop.state.snippets[0], repo);
  await laptop.sync();
  await phone.sync();
  assert.equal(phone.api.vaultTrash(repo).length, 1);
  assert.equal(await phone.api.deleteFromTrash("snippets", "snip-1", repo), true);
  await phone.sync();
  await laptop.sync();
  assert.equal(laptop.api.vaultTrash(repo).length, 0);
  assert.equal(laptop.state.snippets.length, 0);

  // Never force-pushes.
  assert.equal(server.forcePushes, 0);
  assert.ok(server.refUpdates.length > 0 && server.refUpdates.every(u => u.force === false));
});

test("30-day trash retention expires old items and merge excludes active entries", () => {
  const { pruneTrash, mergeTrashEntries, trashRetentionMs } = load(["connections.js", "sync_merge.js"],
    "({ pruneTrash, mergeTrashEntries, trashRetentionMs })");
  const now = Date.UTC(2026, 11, 12);
  const fresh = { id: "a", kind: "connections", deletedAt: now - 5 * 86400000, deletedBy: "Laptop", entry: { id: "a", name: "Fresh" } };
  const expired = { id: "b", kind: "connections", deletedAt: now - trashRetentionMs - 1000, deletedBy: "Laptop", entry: { id: "b", name: "Old" } };
  assert.deepEqual(canonical(pruneTrash([fresh, expired], now).map(i => i.id)), ["a"]);
  // Active entry is dropped from trash even if remote still had it in trash.
  const merged = mergeTrashEntries([], [], [fresh, expired], { active: new Set(["connections:a"]), now });
  assert.deepEqual(canonical(merged.entries), []);
});

test("entry history lists commits without exposing secrets and restores older connection & identity versions", async () => {
  const repo = "acme/history", token = "ghp_hist_token";
  const { server, fetch } = makeFakeGithub(repo, token);
  const { createRelayVaultKey } = load(["identities.js"], "({ createRelayVaultKey })");
  const vaultKey = createRelayVaultKey();

  const dev = await makeDevice({ name: "Workstation", repo, token, vaultKeyText: vaultKey, fetchFn: fetch });
  await dev.sync();

  // Version 1
  const oldPass = "OLD-TOP-SECRET-PASS-111";
  const newPass = "NEW-TOP-SECRET-PASS-999";
  const oldKey = "-----BEGIN OPENSSH PRIVATE KEY-----\nOLD-SECRET-KEY-BODY\n-----END OPENSSH PRIVATE KEY-----";
  const newKey = "-----BEGIN OPENSSH PRIVATE KEY-----\nNEW-SECRET-KEY-BODY\n-----END OPENSSH PRIVATE KEY-----";

  const idV1 = {
    id: "id-hist", name: "Deploy", user: "ops", relay: true,
    credentials: await dev.api.sealIdentity("id-hist", { password: oldPass, key: oldKey }),
    passwordReady: true, keyReady: true
  };
  const connV1 = dev.api.profile({ id: "conn-hist", name: "Web", host: "v1.example", port: 22, user: "ops" });
  await dev.api.setWorkspace({ ...dev.state, local: [connV1], relayIdentities: [idV1] }, repo);
  await dev.sync();

  // Version 2: edit host, port, identity password & SSH key
  const idV2 = {
    id: "id-hist", name: "Deploy", user: "admin", relay: true,
    credentials: await dev.api.sealIdentity("id-hist", { password: newPass, key: newKey }),
    passwordReady: true, keyReady: true
  };
  const connV2 = dev.api.profile({ id: "conn-hist", name: "Web", host: "v2.example", port: 2222, user: "admin" });
  await dev.api.setWorkspace({ ...dev.state, local: [connV2], relayIdentities: [idV2] }, repo);
  await dev.sync();

  // Inspect connection history (field labels only, never clear-text values)
  const connHistory = await dev.api.loadEntryHistory(repo, "connections", "conn-hist");
  assert.equal(connHistory.length, 2);
  assert.equal(connHistory[0].commit.device, "Workstation");
  const connDiffText = connHistory[0].changes.map(c => c.text).join("; ");
  assert.match(connDiffText, /Host: changed/);
  assert.match(connDiffText, /Port: changed/);
  assert.ok(!connDiffText.includes("v1.example") && !connDiffText.includes("v2.example") && !connDiffText.includes("2222"),
    "Entry history must list field labels only, not values: " + connDiffText);
  assert.equal(connHistory[1].changes[0].text, "Created");

  // Inspect identity history — MUST NEVER show secrets!
  const idHistory = await dev.api.loadEntryHistory(repo, "identities", "id-hist");
  assert.equal(idHistory.length, 2);
  const renderedChanges = JSON.stringify(idHistory.map(v => v.changes));
  assert.match(renderedChanges, /Password: changed/);
  assert.match(renderedChanges, /Key: changed/);
  for (const secret of [oldPass, newPass, oldKey, newKey, "OLD-SECRET", "NEW-SECRET", "TOP-SECRET"]) {
    assert.ok(!renderedChanges.includes(secret), "History leaked secret: " + secret);
  }

  // Restore older version (v1) of both connection and identity!
  await dev.api.restoreEntryVersion(repo, "connections", connHistory[1].entry);
  await dev.api.restoreEntryVersion(repo, "identities", idHistory[1].entry);
  assert.equal(dev.state.local[0].host, "v1.example");
  assert.equal(dev.state.local[0].port, 22);
  const restoredCreds = await dev.api.readIdentity(dev.state.relayIdentities[0]);
  assert.equal(restoredCreds.password, oldPass);
  assert.equal(restoredCreds.key, oldKey);

  // Restored edits sync cleanly as a new normal commit (never force-pushed).
  const commitsBefore = server.commits();
  await dev.sync();
  assert.ok(server.commits() > commitsBefore);
  assert.equal(server.forcePushes, 0);
});

test("vault restore saves a local snapshot first and pushes as a new commit without force-pushing", async () => {
  const repo = "acme/vault-hist", token = "ghp_vhist";
  const { server, fetch } = makeFakeGithub(repo, token);
  const { createRelayVaultKey } = load(["identities.js"], "({ createRelayVaultKey })");
  const vaultKey = createRelayVaultKey();

  const dev = await makeDevice({ name: "Desktop", repo, token, vaultKeyText: vaultKey, fetchFn: fetch });
  await dev.sync();

  // Commit 1: add Server A
  const a = dev.api.profile({ id: "a", name: "Server A", host: "a.example", port: 22 });
  await dev.api.setWorkspace({ ...dev.state, local: [a] }, repo);
  await dev.sync();
  const commit1Head = server.head();

  // Commit 2: add Server B
  const b = dev.api.profile({ id: "b", name: "Server B", host: "b.example", port: 22 });
  await dev.api.setWorkspace({ ...dev.state, local: [a, b] }, repo);
  await dev.sync();

  // Commit 3: modify Server A and delete Server B
  const aEdited = dev.api.profile({ id: "a", name: "Server A", host: "changed.example", port: 2200 });
  await dev.api.setWorkspace({ ...dev.state, local: [aEdited] }, repo);
  await dev.sync();
  const headBeforeRestore = server.head();

  // Also check: local snapshots were taken before every push!
  assert.ok(dev.snapshots.filter(s => s.reason === "sync").length >= 3,
    "Expected local snapshots before each pushed sync, got " + dev.snapshots.length);

  // Load vault history commits
  const history = await dev.api.loadVaultHistoryCommits(repo, 20);
  assert.ok(history.length >= 3);
  const target = history.find(c => c.sha === commit1Head);
  assert.ok(target, "Commit 1 not found in vault history");
  assert.equal(target.device, "Desktop");
  assert.deepEqual(canonical(target.counts), { added: 1, changed: 0, deleted: 0 });

  // Restore vault to commit 1
  const snapsBefore = dev.snapshots.length;
  const result = await dev.api.restoreVaultToCommit(repo, target);
  assert.equal(result.pushed, true);

  // 1) Local snapshot of commit 3 state was taken FIRST
  assert.equal(dev.snapshots.length, snapsBefore + 1);
  assert.equal(dev.snapshots[0].reason, "vault-restore");
  assert.equal(dev.snapshots[0].state.local[0].host, "changed.example");

  // 2) Active vault matches commit 1
  assert.equal(dev.state.local.length, 1);
  assert.equal(dev.state.local[0].host, "a.example");
  assert.equal(dev.state.local[0].port, 22);

  // 3) Pushed as a brand-new commit whose parent is headBeforeRestore (history NOT rewritten!)
  const afterHistory = await dev.api.loadVaultHistoryCommits(repo, 20);
  assert.equal(afterHistory[0].parentSha, headBeforeRestore);
  assert.equal(afterHistory[0].restoredFrom, commit1Head.slice(0, 7));
  assert.ok(afterHistory.some(c => c.sha === headBeforeRestore), "Earlier commit disappeared from history!");
  assert.equal(server.forcePushes, 0);
  assert.ok(server.refUpdates.every(u => u.force === false));
});

test("local snapshot before push lets Undo revert a local edit, and local settings keep last 10 versions with Undo", async () => {
  const repo = "acme/push-snap", token = "ghp_snap";
  const { server, fetch } = makeFakeGithub(repo, token);
  const { createRelayVaultKey } = load(["identities.js"], "({ createRelayVaultKey })");
  const vaultKey = createRelayVaultKey();

  const dev = await makeDevice({ name: "Desk", repo, token, vaultKeyText: vaultKey, fetchFn: fetch });
  await dev.sync();
  const s1 = dev.api.profile({ id: "s1", name: "Box", host: "orig.example", port: 22 });
  await dev.api.setWorkspace({ ...dev.state, local: [s1] }, repo);
  await dev.sync();

  // Edit locally and push (no remote change!)
  await dev.api.setWorkspace({ ...dev.state, local: [{ ...s1, host: "mistake.example" }] }, repo);
  await dev.sync();
  assert.equal(dev.state.local[0].host, "mistake.example");

  // Undo last sync restores the pre-edit snapshot!
  const lastSyncSnap = dev.snapshots.find(s => s.repo === repo && s.reason === "sync");
  assert.ok(lastSyncSnap, "Expected a sync snapshot before push");
  assert.equal(lastSyncSnap.state.local[0].host, "orig.example");
  await dev.api.restoreSnapshot(lastSyncSnap.id);
  assert.equal(dev.state.local[0].host, "orig.example");
  assert.equal(server.forcePushes, 0);

  // Local workspace settings history keeps last 10 versions with Undo and stores no secrets.
  const storage = memoryStorage();
  const ws = load(["sync_merge.js", "workspace.js"], `
    ({ readLocalSettings, recordSettingsSnapshot, getSettingsHistory, undoLocalSetting });
  `, {
    localStorage: storage,
    read: (k, fb) => { try { return JSON.parse(storage.getItem(k)) ?? fb; } catch { return fb; } },
    save: (k, v) => storage.setItem(k, JSON.stringify(v)),
    identityEncoder: new TextEncoder(),
    signal: () => {}
  });
  for (let i = 1; i <= 12; i++) {
    ws.recordSettingsSnapshot();
    storage.setItem("hopline-device-name", "Device-" + i);
  }
  assert.equal(ws.getSettingsHistory().length, 10);
  assert.equal(storage.getItem("hopline-device-name"), "Device-12");
  assert.equal(ws.undoLocalSetting(), true);
  assert.equal(storage.getItem("hopline-device-name"), "Device-11");
  assert.equal(ws.undoLocalSetting(), true);
  assert.equal(storage.getItem("hopline-device-name"), "Device-10");
  const rawHistory = storage.getItem("hopline-settings-history");
  assert.ok(!rawHistory.includes("token") && !rawHistory.includes("password"), "Settings history should not contain secrets");
});

test("diffVaultSnapshots covers add, delete, rename, field change, credential change, trash move and restore without leaking values", () => {
  const { diffVaultSnapshots } = load(["connections.js", "sync_merge.js"], "({ diffVaultSnapshots })");
  const secretPw1 = "SUPER-SECRET-PW-OLD-111";
  const secretPw2 = "SUPER-SECRET-PW-NEW-222";
  const secretKey1 = "-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET-KEY-AAA\n-----END OPENSSH PRIVATE KEY-----";
  const secretKey2 = "-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET-KEY-BBB\n-----END OPENSSH PRIVATE KEY-----";

  const prev = {
    connections: [
      { id: "c-edit", name: "Proxmox", host: "10.0.0.10", port: 22, user: "root" },
      { id: "c-rename", name: "Old Pi", host: "10.0.0.11", port: 22, user: "pi" },
      { id: "c-trash", name: "Staging", host: "10.0.0.12", port: 22, user: "ops" },
      { id: "c-del", name: "Legacy", host: "10.0.0.13", port: 22, user: "ops" }
    ],
    identities: [
      { id: "i-cred", name: "Homelab admin", user: "admin", password: secretPw1, key: secretKey1 }
    ],
    snippets: [
      { id: "s-keep", name: "Uptime", script: "uptime" }
    ],
    trash: [
      { id: "c-restore", kind: "connections", deletedAt: 1000, deletedBy: "Desk",
        entry: { id: "c-restore", name: "NAS", host: "10.0.0.20", port: 22, user: "admin" } }
    ]
  };

  const curr = {
    connections: [
      { id: "c-edit", name: "Proxmox", host: "10.0.0.10", port: 2222, user: "root", jumpHostId: "c-restore" },
      { id: "c-rename", name: "Pi-hole2", host: "10.0.0.11", port: 22, user: "pi" },
      { id: "c-add", name: "Docker host", host: "10.0.0.30", port: 22, user: "ops" },
      { id: "c-restore", name: "NAS", host: "10.0.0.20", port: 22, user: "admin" }
    ],
    identities: [
      { id: "i-cred", name: "Homelab admin", user: "admin", password: secretPw2, key: secretKey2 }
    ],
    snippets: [
      { id: "s-keep", name: "Uptime", script: "uptime" },
      { id: "s-add", name: "Disk usage", script: "df -h" }
    ],
    trash: [
      { id: "c-trash", kind: "connections", deletedAt: 2000, deletedBy: "Desk",
        entry: { id: "c-trash", name: "Staging", host: "10.0.0.12", port: 22, user: "ops" } }
    ]
  };

  const diff = diffVaultSnapshots(prev, curr);
  assert.deepEqual(canonical(diff.counts), { added: 3, changed: 3, deleted: 2 });
  assert.deepEqual(canonical(diff.added.map(e => e.text)), ["Disk usage (snippet)", "Docker host (connection)"]);
  assert.deepEqual(canonical(diff.restored.map(e => e.text)), ["NAS (connection)"]);
  assert.deepEqual(canonical(diff.trashed.map(e => e.text)), ["Staging (connection)"]);
  assert.deepEqual(canonical(diff.deleted.map(e => e.text)), ["Legacy (connection)"]);
  assert.deepEqual(canonical(diff.changed.map(e => e.text)), [
    "Homelab admin (identity): password, key",
    "Pi-hole2 (connection) (renamed from Old Pi)",
    "Proxmox (connection): port, jump hosts"
  ]);

  const serialized = JSON.stringify(diff);
  for (const forbidden of [secretPw1, secretPw2, secretKey1, secretKey2, "SECRET-KEY", "10.0.0.10", "2222", "df -h"]) {
    assert.ok(!serialized.includes(forbidden), "Vault diff leaked value/secret: " + forbidden);
  }
});

test("loadVaultHistoryCommits returns counts and named changes across sync commits", async () => {
  const repo = "acme/named-hist", token = "ghp_named_hist";
  const { fetch } = makeFakeGithub(repo, token);
  const { createRelayVaultKey } = load(["identities.js"], "({ createRelayVaultKey })");
  const vaultKey = createRelayVaultKey();

  const dev = await makeDevice({ name: "Desk", repo, token, vaultKeyText: vaultKey, fetchFn: fetch });
  await dev.sync();

  // Commit 1: add connection, identity, snippet
  const secret1 = "TOP-SECRET-INIT-123";
  const secret2 = "TOP-SECRET-ROTATED-456";
  const c1 = dev.api.profile({ id: "c1", name: "Pi-hole", host: "10.0.0.2", port: 22, user: "pi" });
  const i1 = {
    id: "i1", name: "Homelab admin", user: "admin", relay: true,
    credentials: await dev.api.sealIdentity("i1", { password: secret1, key: "" }),
    passwordReady: true, keyReady: false
  };
  const s1 = dev.api.validateVaultSnippet({ id: "s1", name: "Disk usage", script: "df -h" });
  await dev.api.setWorkspace({ ...dev.state, local: [c1], relayIdentities: [i1], snippets: [s1] }, repo);
  await dev.sync();

  // Commit 2: rename connection + change port, change identity password
  const c1v2 = dev.api.profile({ id: "c1", name: "Pi-hole2", host: "10.0.0.2", port: 2222, user: "pi" });
  const i1v2 = {
    id: "i1", name: "Homelab admin", user: "admin", relay: true,
    credentials: await dev.api.sealIdentity("i1", { password: secret2, key: "" }),
    passwordReady: true, keyReady: false
  };
  await dev.api.setWorkspace({ ...dev.state, local: [c1v2], relayIdentities: [i1v2] }, repo);
  await dev.sync();

  // Commit 3: move snippet to trash
  await dev.api.moveToTrash("snippets", s1, repo);
  await dev.sync();

  // Commit 4: restore snippet from trash
  await dev.api.restoreFromTrash("snippets", "s1", repo);
  await dev.sync();

  const commits = await dev.api.loadVaultHistoryCommits(repo, 20);
  assert.ok(commits.length >= 4);
  // Newest first: Commit 4 (restore), Commit 3 (trash), Commit 2 (edit/rename), Commit 1 (add)
  assert.deepEqual(canonical(commits[0].changes.restored.map(e => e.text)), ["Disk usage (snippet)"]);
  assert.deepEqual(canonical(commits[0].changes.added), []);
  assert.deepEqual(canonical(commits[1].changes.trashed.map(e => e.text)), ["Disk usage (snippet)"]);
  assert.deepEqual(canonical(commits[1].changes.deleted), []);
  assert.deepEqual(canonical(commits[2].changes.changed.map(e => e.text)), [
    "Homelab admin (identity): password",
    "Pi-hole2 (connection) (renamed from Pi-hole): port"
  ]);
  assert.deepEqual(canonical(commits[3].changes.added.map(e => e.text)), [
    "Disk usage (snippet)",
    "Homelab admin (identity)",
    "Pi-hole (connection)"
  ]);
  const dumped = JSON.stringify(commits);
  assert.ok(!dumped.includes(secret1) && !dumped.includes(secret2), "Vault history commits leaked secret");
});
