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

function makeFakeGithub(repo, token, { intercept } = {}) {
  const standIn = fs.readFileSync(path.join(__dirname, "github_stand_in.js"), "utf8");
  const ctx = vm.createContext({
    Response, TextEncoder, TextDecoder, URLSearchParams, atob, btoa, Date, Map, Set, Math, JSON, Number, String, Boolean, Array, Object, Error, TypeError,
    fetch: async () => { throw Error("Unexpected network fetch"); }
  });
  const server = vm.runInContext(standIn + `\nfakeGithub(${JSON.stringify(repo)}, ${JSON.stringify(token)}, { online: true });`, ctx);
  const baseFetch = ctx.fetch;
  const wrappedFetch = async (url, options = {}) => {
    if (intercept) {
      const override = await intercept(url, options, baseFetch);
      if (override !== undefined) return override;
    }
    return baseFetch(url, options);
  };
  return { server, fetch: wrappedFetch };
}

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
    async function prepareIdentity(id, n, u, vals) {
      return {
        id, name: n.trim(), user: (u || "").trim(),
        credentials: await sealIdentity(id, { password: vals.password || "", key: vals.key || "" }),
        passwordReady: Boolean(vals.password), keyReady: Boolean(vals.key)
      };
    }
    ({
      syncVault, syncNow, runSync, planSync, moveToTrash, restoreFromTrash, vaultTrash, purgeExpiredTrash,
      loadVaultHistoryCommits, restoreVaultToCommit, cancelVaultSync, releaseVaultRemoval,
      sealDeviceSecret, readDeviceSecret, readIdentity, sealIdentity,
      github, profile, validateVaultIdentity, validateVaultSnippet,
      setData: next => { data = next; },
      getData: () => data,
      getSyncRunning: () => syncRunning,
      bumpDeviceKeyGen: () => { deviceKeyGeneration++; },
      setDeviceProtectionChanging: v => { deviceProtectionChanging = v; },
      setWorkspace, updateData,
      el: $,
      setDeviceKey: async () => { identityStorageKey = await identityStorageKey; }
    });
  `, {
    AbortSignal, AbortController, Response, Intl, fetch: fetchFn, localStorage: storage,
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
    deviceKeyGeneration: 0,
    deviceProtection: { keyId: "key-1" },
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

  return {
    api, storage, disk,
    get state() { return api.getData().workspaces[repo]; },
    get snapshots() { return api.getData().snapshots || []; },
    async sync() { return api.syncVault(repo); }
  };
}

test("empty/recreated repo bootstrap never writes an empty hopline-vault.json if interrupted mid-push", async () => {
  const repo = "acme/recreated", token = "ghp_recreate";
  let failNextTreePost = false;
  let fake = makeFakeGithub(repo, token, {
    intercept: async (url, options) => {
      if (failNextTreePost && options.method === "POST" && url.endsWith("/git/trees")) {
        failNextTreePost = false;
        throw new TypeError("Simulated network drop after bootstrap");
      }
    }
  });
  const { createRelayVaultKey } = load(["identities.js"], "({ createRelayVaultKey })");
  const vaultKey = createRelayVaultKey();

  // Dynamic fetch router so we can simulate recreating the GitHub repo completely empty.
  let currentFetch = fake.fetch;
  const router = (url, opts) => currentFetch(url, opts);

  const laptop = await makeDevice({ name: "Laptop", repo, token, vaultKeyText: vaultKey, fetchFn: router });
  const phone = await makeDevice({ name: "Phone", repo, token, vaultKeyText: vaultKey, fetchFn: router });
  await laptop.sync();
  const box = laptop.api.profile({ id: "c1", name: "Prod", host: "prod.example", port: 22 });
  await laptop.api.setWorkspace({ ...laptop.state, local: [box] }, repo);
  await laptop.sync();
  await phone.sync();
  assert.equal(phone.state.local.length, 1);

  // Recreate the GitHub repository empty and interrupt Laptop's re-push right after bootstrap!
  fake = makeFakeGithub(repo, token, {
    intercept: async (url, options) => {
      if (failNextTreePost && options.method === "POST" && url.endsWith("/git/trees")) {
        failNextTreePost = false;
        throw new TypeError("Simulated network drop after bootstrap");
      }
    }
  });
  currentFetch = fake.fetch;
  failNextTreePost = true;
  await assert.rejects(() => laptop.sync(), /Simulated network drop/);

  // The intermediate repo must NOT have hopline-vault.json (only .hopline-init).
  assert.ok(!fake.server.files().includes("hopline-vault.json"), "Bootstrap wrote hopline-vault.json: " + fake.server.files());
  assert.ok(fake.server.files().includes(".hopline-init"), "Expected .hopline-init placeholder");

  // Phone syncing during the interrupted window must NOT wipe its entries!
  await phone.sync();
  assert.equal(phone.state.local.length, 1);
  assert.equal(phone.state.local[0].name, "Prod");
  assert.ok(fake.server.files().includes("hopline-vault.json"), "Phone completed the recreated vault");
  assert.ok(!fake.server.files().includes(".hopline-init"), ".hopline-init was not cleaned up: " + fake.server.files());

  // Laptop syncing afterward still keeps Prod intact.
  await laptop.sync();
  assert.equal(laptop.state.local.length, 1);
  assert.equal(laptop.state.local[0].name, "Prod");
});

test("restoreVaultToCommit rejects unseen remote commits, never mutates local state on failed push, and preserves displaced entries in Trash", async () => {
  const repo = "acme/restore-safe", token = "ghp_rsafe";
  let failNextPatch = false;
  const { server, fetch } = makeFakeGithub(repo, token, {
    intercept: async (url, options) => {
      if (failNextPatch && options.method === "PATCH" && url.includes("/git/refs/heads/")) {
        failNextPatch = false;
        throw new TypeError("Simulated push failure");
      }
    }
  });
  const { createRelayVaultKey } = load(["identities.js"], "({ createRelayVaultKey })");
  const vaultKey = createRelayVaultKey();

  const desktop = await makeDevice({ name: "Desktop", repo, token, vaultKeyText: vaultKey, fetchFn: fetch });
  const phone = await makeDevice({ name: "Phone", repo, token, vaultKeyText: vaultKey, fetchFn: fetch });
  await desktop.sync();
  const a = desktop.api.profile({ id: "a", name: "Server A", host: "a.example", port: 22 });
  await desktop.api.setWorkspace({ ...desktop.state, local: [a] }, repo);
  await desktop.sync();
  const commit1Sha = server.head();

  const b = desktop.api.profile({ id: "b", name: "Server B", host: "b.example", port: 22 });
  await desktop.api.setWorkspace({ ...desktop.state, local: [a, b] }, repo);
  await desktop.sync();
  await phone.sync();

  // Desktop loads vault history at Commit 2.
  const history = await desktop.api.loadVaultHistoryCommits(repo, 20);
  const target1 = history.find(c => c.sha === commit1Sha);
  assert.ok(target1 && target1.headSha === server.head());

  // Phone pushes Commit 3 (Server C) BEFORE Desktop confirms restore!
  const c = phone.api.profile({ id: "c", name: "Server C", host: "c.example", port: 22 });
  await phone.api.setWorkspace({ ...phone.state, local: [...phone.state.local, c] }, repo);
  await phone.sync();

  // Desktop's restore using the stale history must FAIL without overwriting Server C or mutating local state.
  await assert.rejects(() => desktop.api.restoreVaultToCommit(repo, target1), /New commits arrived on GitHub/);
  assert.equal(desktop.state.local.length, 2, "Desktop local state was mutated on aborted restore");

  // Reload history after syncing, then fail the push: local state and snapshots must stay untouched.
  await desktop.sync();
  assert.equal(desktop.state.local.length, 3);
  const freshHistory = await desktop.api.loadVaultHistoryCommits(repo, 20);
  const freshTarget1 = freshHistory.find(item => item.sha === commit1Sha);
  const snapsBeforeFail = desktop.snapshots.length;
  failNextPatch = true;
  await assert.rejects(() => desktop.api.restoreVaultToCommit(repo, freshTarget1), /Simulated push failure/);
  assert.equal(desktop.state.local.length, 3, "Local state mutated even though push failed");
  assert.equal(desktop.snapshots.length, snapsBeforeFail, "Snapshot recorded even though push failed");

  // Now allow push to succeed: Server A is restored and displaced Server B & C are preserved in synced 30-day Trash!
  const res = await desktop.api.restoreVaultToCommit(repo, freshTarget1);
  assert.equal(res.pushed, true);
  assert.deepEqual(canonical(desktop.state.local.map(r => r.id)), ["a"]);
  const trashedIds = canonical(desktop.state.trash.map(t => t.id).sort());
  assert.deepEqual(trashedIds, ["b", "c"], "Displaced entries should be preserved in synced Trash");
  await phone.sync();
  assert.deepEqual(canonical(phone.state.local.map(r => r.id)), ["a"]);
  assert.deepEqual(canonical(phone.state.trash.map(t => t.id).sort()), ["b", "c"]);
});

test("background sync defers while editor/import/install dialogs are open and mergeOpenedEdit preserves concurrent changes", async () => {
  const repo = "acme/editor-defer", token = "ghp_ed";
  const { fetch } = makeFakeGithub(repo, token);
  const { createRelayVaultKey } = load(["identities.js"], "({ createRelayVaultKey })");
  const vaultKey = createRelayVaultKey();
  const dev = await makeDevice({ name: "Laptop", repo, token, vaultKeyText: vaultKey, fetchFn: fetch });
  await dev.sync();

  // Opening #editor, #install-key-dialog, or #ssh-import-dialog defers background runSync.
  for (const dialogId of ["editor", "identity-editor", "snippet-editor", "install-key-dialog", "ssh-import-dialog"]) {
    dev.api.el(dialogId).open = true;
    const res = await dev.api.runSync(repo, { manual: false });
    assert.equal(res, null, "Background sync should defer while #" + dialogId + " is open");
    dev.api.el(dialogId).open = false;
  }

  // mergeOpenedEdit merges untouched remote fields with user edits, and re-creates when deleted concurrently.
  const { mergeOpenedEdit, profile } = load(["connections.js", "sync_merge.js"], "({ mergeOpenedEdit, profile })");
  const opened = profile({ id: "c1", name: "Prod", host: "10.0.0.1", port: 22, user: "ops" });
  const remoteLatest = profile({ id: "c1", name: "Prod", host: "10.0.0.99", port: 22, user: "ops",
    forwards: [{ localPort: 5432, remoteHost: "localhost", remotePort: 5432 }] });
  const userEdited = profile({ id: "c1", name: "Prod", host: "10.0.0.1", port: 2222, user: "ops" });
  const merged = mergeOpenedEdit(opened, userEdited, remoteLatest, { kind: "connections", finish: profile });
  assert.equal(merged.host, "10.0.0.99", "Untouched remote host edit must be preserved");
  assert.equal(merged.port, 2222, "User port edit must apply");
  assert.equal(merged.forwards.length, 1, "Untouched remote tunnel must be preserved");

  const recreated = mergeOpenedEdit(opened, userEdited, null, { kind: "connections", finish: profile });
  assert.equal(recreated.id, "c1");
  assert.equal(recreated.port, 2222);
});

test("device-key rotation blocks manual/MCP sync and aborts in-flight sync before writing stale-key ciphertexts", async () => {
  const repo = "acme/rot-race", token = "ghp_rot";
  let onSnapshot;
  const { fetch } = makeFakeGithub(repo, token, {
    intercept: async (url, options) => {
      if (onSnapshot && options.method === "GET" && url.includes("/branches/")) {
        const hook = onSnapshot;
        onSnapshot = null;
        hook();
      }
    }
  });
  const { createRelayVaultKey } = load(["identities.js"], "({ createRelayVaultKey })");
  const vaultKey = createRelayVaultKey();
  const dev = await makeDevice({ name: "Laptop", repo, token, vaultKeyText: vaultKey, fetchFn: fetch });
  await dev.sync();

  // Manual sync (e.g. MCP) is refused while deviceProtectionChanging or #device-key-dialog is open.
  dev.api.setDeviceProtectionChanging(true);
  await assert.rejects(() => dev.api.runSync(repo, { manual: true }), /device key protection/i);
  dev.api.setDeviceProtectionChanging(false);

  dev.api.el("device-key-dialog").open = true;
  await assert.rejects(() => dev.api.runSync(repo, { manual: true }), /device key protection/i);
  dev.api.el("device-key-dialog").open = false;

  // If device key rotates mid-sync, syncVault aborts before writing old-key access/base ciphertexts.
  onSnapshot = () => dev.api.bumpDeviceKeyGen();
  await assert.rejects(() => dev.sync(), /device key changed during sync/i);
});

test("concurrent jump-host replacements produce a conflict copy and cross-connection cycles are flagged for review", () => {
  const { mergeVaultEntries, flagJumpTopologyIssues, profile } = load(["connections.js", "sync_merge.js"],
    "({ mergeVaultEntries, flagJumpTopologyIssues, profile })");
  const base = profile({ id: "app", name: "App", host: "app.example", port: 22, jumpHostId: "j1" });
  const local = profile({ id: "app", name: "App", host: "app.example", port: 22, jumpHostId: "j2" });
  const remote = profile({ id: "app", name: "App", host: "app.example", port: 22, jumpHostId: "j3" });
  const merged = mergeVaultEntries([base], [local], [remote], {
    kind: "connections", device: "Laptop", newId: () => "app-copy", finish: profile
  });
  assert.equal(merged.conflicts.length, 1, "Replacing J1 with J2 vs J3 must conflict");
  assert.equal(merged.entries.length, 2);
  assert.equal(merged.entries[0].jumpHostId, "j3");
  assert.equal(merged.entries[1].jumpHostId, "j2");

  // Starting from direct ([]), adding J2 vs J3 concurrently must also conflict.
  const directBase = profile({ id: "app", name: "App", host: "app.example", port: 22 });
  const mergedDirect = mergeVaultEntries([directBase], [local], [remote], {
    kind: "connections", device: "Laptop", newId: () => "app-copy-2", finish: profile
  });
  assert.equal(mergedDirect.conflicts.length, 1, "Adding J2 vs J3 from direct must conflict");

  // Cross-connection mutual cycle & indirect hop are flagged with needsReview.
  const c1 = profile({ id: "c1", name: "One", host: "1.example", port: 22, jumpHostId: "c2" });
  const c2 = profile({ id: "c2", name: "Two", host: "2.example", port: 22, jumpHostId: "c1" });
  const flagged = flagJumpTopologyIssues([c1, c2]);
  assert.equal(flagged.warnings.length, 2);
  assert.equal(flagged.entries[0].needsReview, true);
  assert.equal(flagged.entries[1].needsReview, true);
});

test("offline device returning after 30+ days keeps deletion in synced Trash for a full 30-day window instead of hard-deleting", async () => {
  const repo = "acme/offline30", token = "ghp_off30";
  const { fetch } = makeFakeGithub(repo, token);
  const { createRelayVaultKey } = load(["identities.js"], "({ createRelayVaultKey })");
  const vaultKey = createRelayVaultKey();

  const laptop = await makeDevice({ name: "Laptop", repo, token, vaultKeyText: vaultKey, fetchFn: fetch });
  const phone = await makeDevice({ name: "Phone", repo, token, vaultKeyText: vaultKey, fetchFn: fetch });
  await laptop.sync();
  const prod = laptop.api.profile({ id: "prod", name: "Prod", host: "prod.example", port: 22 });
  await laptop.api.setWorkspace({ ...laptop.state, local: [prod] }, repo);
  await laptop.sync();
  await phone.sync();

  // Phone deletes Prod offline on Day 1 (35 days ago!).
  const thirtyFiveDaysAgo = Date.now() - 35 * 24 * 60 * 60 * 1000;
  await phone.api.moveToTrash("connections", phone.state.local[0], repo);
  await phone.api.setWorkspace({
    ...phone.state,
    trash: phone.state.trash.map(item => ({ ...item, deletedAt: thirtyFiveDaysAgo }))
  }, repo);

  // Startup purgeExpiredTrash on Phone must NOT purge the unsynced trash item before it reaches GitHub.
  await phone.api.purgeExpiredTrash(Date.now());
  assert.equal(phone.state.trash.length, 1, "Unsynced trash entry should not be purged before syncing");

  // Phone comes back online on Day 35 and syncs -> Prod moves to synced Trash with a fresh 30-day window!
  const beforeSync = Date.now();
  await phone.sync();
  assert.equal(phone.state.local.length, 0);
  assert.equal(phone.state.trash.length, 1);
  assert.ok(phone.state.trash[0].deletedAt >= beforeSync - 1000, "Synced deletion must refresh deletedAt for full 30-day window");

  // Laptop syncs -> sees Prod in Recently Deleted (NOT silently vanished!) and can restore it.
  await laptop.sync();
  assert.equal(laptop.state.local.length, 0);
  assert.equal(laptop.state.trash.length, 1);
  assert.equal(laptop.state.trash[0].entry.name, "Prod");
  assert.equal(await laptop.api.restoreFromTrash("connections", "prod", repo), true);
  assert.equal(laptop.state.local.length, 1);
});

test("removing a vault while sync is in flight cannot be undone when the in-flight sync resolves", async () => {
  const repo = "acme/remove-race", token = "ghp_rem";
  let releaseSnapshot;
  const snapshotStarted = new Promise(resolve => { releaseSnapshot = resolve; });
  let continueSnapshot;
  const holdSnapshot = new Promise(resolve => { continueSnapshot = resolve; });
  let holdOnce = true;

  const { fetch } = makeFakeGithub(repo, token, {
    intercept: async (url, options) => {
      if (holdOnce && options.method === "GET" && url.includes("/branches/")) {
        holdOnce = false;
        releaseSnapshot();
        await holdSnapshot;
      }
    }
  });
  const { createRelayVaultKey } = load(["identities.js"], "({ createRelayVaultKey })");
  const vaultKey = createRelayVaultKey();
  const dev = await makeDevice({ name: "Laptop", repo, token, vaultKeyText: vaultKey, fetchFn: fetch });
  holdOnce = false;
  await dev.sync();
  holdOnce = true;

  // Start a background sync that pauses mid-network call.
  const inflight = dev.api.syncNow(repo, { manual: false });
  await snapshotStarted;

  // User removes the vault while sync is in flight.
  const removeTask = (async () => {
    await dev.api.cancelVaultSync(repo);
    const nextWorkspaces = { ...dev.api.getData().workspaces };
    delete nextWorkspaces[repo];
    await dev.api.updateData({ ...dev.api.getData(), repo: "", workspaces: nextWorkspaces });
    dev.api.releaseVaultRemoval(repo);
  })();
  continueSnapshot();
  await Promise.all([inflight.catch(() => {}), removeTask]);

  assert.equal(Object.hasOwn(dev.api.getData().workspaces, repo), false, "Removed vault was resurrected by in-flight sync!");
});

test("saveConnection re-creates an entry deleted concurrently and missing identityId is preserved", () => {
  const { profile, validateConnectionJump } = load(["connections.js"], "({ profile, validateConnectionJump })");
  let list = [];
  const saveConnection = (row, previous) => {
    validateConnectionJump(row, list);
    const exists = previous && list.some(item => item.id === previous.id);
    list = exists ? list.map(item => item.id === previous.id ? row : item) : [...list, row];
  };
  const opened = profile({ id: "c-gone", name: "Prod", host: "10.0.0.1", port: 22, identityId: "id-other-device" });
  // Entry was deleted from list while editor was open, then user saves edited port while keeping missing identityId.
  const edited = profile({ ...opened, port: 2222 });
  saveConnection(edited, opened);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "c-gone");
  assert.equal(list[0].port, 2222);
  assert.equal(list[0].identityId, "id-other-device");
});

test("legacy android-connections.json repo migrates to hopline-vault.json v2 on first sync and refuses downgrade thereafter", async () => {
  const repo = "acme/legacy-mobile", token = "ghp_leg";
  const { createRelayVaultKey, importRelayVaultKey, encryptIdentity, relayVaultContext } = load(["identities.js"],
    "({ createRelayVaultKey, importRelayVaultKey, encryptIdentity, relayVaultContext })");
  const vaultKey = createRelayVaultKey();
  const key = await importRelayVaultKey(vaultKey);
  const legacyPayload = {
    version: 2,
    ciphertext: await encryptIdentity(key, JSON.stringify({
      version: 1,
      connections: [{ id: "leg-1", name: "Legacy Box", host: "10.0.0.9", port: 22, user: "ops" }]
    }), relayVaultContext)
  };

  const { server, fetch } = makeFakeGithub(repo, token);
  const b64 = text => btoa(Array.from(new TextEncoder().encode(text), n => String.fromCharCode(n)).join(""));
  // Seed repository with ONLY android-connections.json (legacy encrypted v2 format).
  const seedRes = await fetch("https://api.github.com/repos/" + repo + "/contents/android-connections.json", {
    method: "PUT",
    headers: { Authorization: "Bearer " + token },
    body: JSON.stringify({ message: "Legacy mobile sync", content: b64(JSON.stringify(legacyPayload) + "\n") })
  });
  assert.equal(seedRes.status, 201);
  assert.deepEqual(canonical(server.files()), ["android-connections.json"]);

  const dev = await makeDevice({ name: "Laptop", repo, token, vaultKeyText: vaultKey, fetchFn: fetch });
  // First sync pulls legacy connection AND immediately pushes hopline-vault.json v2 + deletes android-connections.json.
  const first = await dev.sync();
  assert.equal(first.pushed, true, "First sync on legacy repo must migrate GitHub immediately");
  assert.equal(dev.state.local.length, 1);
  assert.equal(dev.state.local[0].name, "Legacy Box");
  assert.equal(dev.state.manifestSynced, true);
  assert.equal(dev.state.hashedManifestSeen, true);
  assert.ok(server.files().includes("hopline-vault.json"), "hopline-vault.json must exist after migration");
  assert.ok(!server.files().includes("android-connections.json"), "android-connections.json must be deleted after migration");
  const exported = server.export();
  const objMap = new Map(exported.objects);
  const headTreeFiles = new Map(objMap.get(objMap.get(exported.head).tree).files);
  const manifestBlob = JSON.parse(objMap.get(headTreeFiles.get("hopline-vault.json")).content);
  assert.equal(manifestBlob.version, 2, "Pushed manifest must use version 2");

  // Subsequent local edit and sync must succeed (NOT refused as downgrade!).
  const added = dev.api.profile({ id: "new-2", name: "Second", host: "10.0.0.10", port: 22 });
  await dev.api.setWorkspace({ ...dev.state, local: [...dev.state.local, added] }, repo);
  const second = await dev.sync();
  assert.equal(second.pushed, true);
  assert.equal(dev.state.local.length, 2);

  // Now simulate a repository downgrade back to android-connections.json -> MUST be refused!
  const legacyTreeRes = await fetch("https://api.github.com/repos/" + repo + "/git/trees", {
    method: "POST",
    headers: { Authorization: "Bearer " + token },
    body: JSON.stringify({ tree: [{ path: "android-connections.json", mode: "100644", type: "blob", content: JSON.stringify(legacyPayload) + "\n" }] })
  });
  const legacyTree = await legacyTreeRes.json();
  const downCommitRes = await fetch("https://api.github.com/repos/" + repo + "/git/commits", {
    method: "POST",
    headers: { Authorization: "Bearer " + token },
    body: JSON.stringify({ message: "Downgrade", tree: legacyTree.sha, parents: [server.head()] })
  });
  const downCommit = await downCommitRes.json();
  await fetch("https://api.github.com/repos/" + repo + "/git/refs/heads/main", {
    method: "PATCH",
    headers: { Authorization: "Bearer " + token },
    body: JSON.stringify({ sha: downCommit.sha, force: false })
  });
  await assert.rejects(() => dev.sync(), /downgraded/i);
});

test("offline >30-day trash survives other trash operations and preserves local pre-delete edits on sync", async () => {
  const repo = "acme/offline-retain", token = "ghp_ret";
  const { fetch } = makeFakeGithub(repo, token);
  const { createRelayVaultKey } = load(["identities.js"], "({ createRelayVaultKey })");
  const vaultKey = createRelayVaultKey();

  const laptop = await makeDevice({ name: "Laptop", repo, token, vaultKeyText: vaultKey, fetchFn: fetch });
  const phone = await makeDevice({ name: "Phone", repo, token, vaultKeyText: vaultKey, fetchFn: fetch });
  await laptop.sync();
  const prod = laptop.api.profile({ id: "prod", name: "Prod", host: "old.example", port: 22 });
  const staging = laptop.api.profile({ id: "staging", name: "Staging", host: "staging.example", port: 22 });
  await laptop.api.setWorkspace({ ...laptop.state, local: [prod, staging] }, repo);
  await laptop.sync();
  await phone.sync();

  // Phone edits Prod locally to host="edited-before-delete.example", then deletes Prod offline 35 days ago.
  const editedProd = phone.api.profile({ ...phone.state.local[0], host: "edited-before-delete.example" });
  await phone.api.moveToTrash("connections", editedProd, repo);
  const thirtyFiveDaysAgo = Date.now() - 35 * 24 * 60 * 60 * 1000;
  await phone.api.setWorkspace({
    ...phone.state,
    trash: phone.state.trash.map(item => ({ ...item, deletedAt: thirtyFiveDaysAgo }))
  }, repo);

  // Performing another local Trash action (deleting Staging) on Day 35 MUST NOT strip Prod!
  await phone.api.moveToTrash("connections", phone.state.local.find(r => r.id === "staging"), repo);
  assert.ok(phone.state.trash.some(item => item.id === "prod"), "Unsynced >30d trash item must survive moveToTrash");
  assert.ok(phone.api.vaultTrash(repo).some(item => item.id === "prod"), "vaultTrash must retain unsynced >30d item");

  // Phone syncs: Prod must arrive in synced Trash with LOCAL pre-delete version (edited-before-delete.example)!
  await phone.sync();
  const trashedProd = phone.state.trash.find(item => item.id === "prod");
  assert.ok(trashedProd, "Prod must remain in synced Trash");
  assert.equal(trashedProd.entry.host, "edited-before-delete.example", "Trash refresh must keep local pre-delete version, not GitHub stale v1");
});

test("restoreVaultToCommit preserves headSnap.trash, rejects .hopline-init/empty commits and unsynced changes, and hides .hopline-init in history", async () => {
  const repo = "acme/restore-guards", token = "ghp_rg";
  const { server, fetch } = makeFakeGithub(repo, token);
  const { createRelayVaultKey } = load(["identities.js"], "({ createRelayVaultKey })");
  const vaultKey = createRelayVaultKey();

  const dev = await makeDevice({ name: "Laptop", repo, token, vaultKeyText: vaultKey, fetchFn: fetch });
  const a = dev.api.profile({ id: "a", name: "A", host: "a.example", port: 22 });
  await dev.api.setWorkspace({ ...dev.state, local: [a] }, repo);
  await dev.sync();
  const commit1Sha = server.head();
  const commit1Tree = new Map(server.export().objects).get(commit1Sha).tree;

  // Add B, sync, then move B to Trash and sync (so headSnap.trash holds B).
  const b = dev.api.profile({ id: "b", name: "B", host: "b.example", port: 22 });
  await dev.api.setWorkspace({ ...dev.state, local: [a, b] }, repo);
  await dev.sync();
  await dev.api.moveToTrash("connections", b, repo);
  await dev.sync();
  const headSha = server.head();

  // Vault history must hide the .hopline-init bootstrap commit.
  const history = await dev.api.loadVaultHistoryCommits(repo, 20);
  assert.ok(history.length >= 3);
  assert.ok(!history.some(c => c.message === "Initialize Hopline vault"), ".hopline-init bootstrap commit must be hidden from Vault history");

  // Restoring to an empty/.hopline-init commit must be refused.
  const initEntry = server.export().objects.find(([, obj]) => obj.kind === "commit" && obj.message === "Initialize Hopline vault");
  assert.ok(initEntry, "bootstrap commit exists in git history");
  await assert.rejects(
    () => dev.api.restoreVaultToCommit(repo, { sha: initEntry[0], treeSha: initEntry[1].tree }, { expectedHeadSha: headSha }),
    /does not contain a Hopline vault/i
  );

  // Restoring without expectedHeadSha must be refused.
  await assert.rejects(
    () => dev.api.restoreVaultToCommit(repo, { sha: commit1Sha, treeSha: commit1Tree }, { expectedHeadSha: "" }),
    /New commits arrived/i
  );

  // Restoring while unsynced local changes exist must be refused.
  const unsynced = dev.api.profile({ id: "u", name: "Unsynced", host: "u.example", port: 22 });
  await dev.api.setWorkspace({ ...dev.state, local: [a, unsynced] }, repo);
  await assert.rejects(
    () => dev.api.restoreVaultToCommit(repo, { sha: commit1Sha, treeSha: commit1Tree }, { expectedHeadSha: headSha }),
    /Sync your local changes/i
  );

  // Revert unsynced local edit, then restore Commit 1 -> headSnap.trash (B) must be preserved!
  await dev.api.setWorkspace({ ...dev.state, local: [a] }, repo);
  await dev.api.restoreVaultToCommit(repo, { sha: commit1Sha, treeSha: commit1Tree }, { expectedHeadSha: headSha });
  assert.ok(dev.state.trash.some(item => item.id === "b"), "headSnap.trash entry B must survive restore to Commit 1");
});
