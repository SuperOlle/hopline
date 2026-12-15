"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const load = require("./load");
const canonical = v => JSON.parse(JSON.stringify(v));

function makeStorage() {
  const map = new Map();
  return {
    map,
    api: {
      get length() { return map.size; },
      key: i => [...map.keys()][i] ?? null,
      getItem: k => map.has(k) ? map.get(k) : null,
      setItem: (k, v) => { map.set(k, String(v)); },
      removeItem: k => { map.delete(k); }
    }
  };
}

function makeIndexedDb() {
  const stores = new Map();
  return {
    stores,
    api: {
      open(name) {
        const req = {};
        setImmediate(() => {
          let dbMap = stores.get(name);
          if (!dbMap) {
            dbMap = new Map();
            stores.set(name, dbMap);
            req.result = { createObjectStore: () => {} };
            req.onupgradeneeded?.();
          }
          const db = {
            transaction() {
              const tx = {
                objectStore() {
                  return {
                    get(k) {
                      const r = {};
                      setImmediate(() => { r.result = dbMap.get(k); r.onsuccess?.(); });
                      return r;
                    },
                    getAllKeys() {
                      const r = {};
                      setImmediate(() => { r.result = [...dbMap.keys()]; r.onsuccess?.(); });
                      return r;
                    },
                    put(v, k) { dbMap.set(k, v); },
                    delete(k) { dbMap.delete(k); }
                  };
                }
              };
              setImmediate(() => tx.oncomplete?.());
              return tx;
            }
          };
          req.result = db;
          req.onsuccess?.();
        });
        return req;
      }
    }
  };
}

test("safeReleaseUrl and parseSemver strictly reject command injection, query/fragment, and bad metadata", () => {
  const { safeReleaseUrl, parseSemver, HOPLINE_RELEASES_PAGE } = load(
    ["updates.js"],
    "({ safeReleaseUrl, parseSemver, HOPLINE_RELEASES_PAGE })"
  );

  assert.equal(safeReleaseUrl("https://github.com/SuperOlle/hopline/releases"), "https://github.com/SuperOlle/hopline/releases");
  assert.equal(safeReleaseUrl("https://github.com/SuperOlle/hopline/releases/latest"), HOPLINE_RELEASES_PAGE);
  assert.equal(safeReleaseUrl("https://github.com/SuperOlle/hopline/releases/tag/v1.0.0"), "https://github.com/SuperOlle/hopline/releases/tag/v1.0.0");
  for (const bad of [
    "https://github.com/SuperOlle/hopline/releases/latest&calc.exe",
    "https://github.com/SuperOlle/hopline/releases?foo=bar",
    "https://github.com/SuperOlle/hopline/releases#hash",
    "https://github.com/SuperOlle/hopline/releases/../../other/repo",
    "https://github.com/SuperOlle/hopline/releases/download/v1.0/x.exe",
    "https://github.com:8443/SuperOlle/hopline/releases/latest",
    "https://user@github.com/SuperOlle/hopline/releases/latest",
    "http://github.com/SuperOlle/hopline/releases/latest",
    "https://evil.example/SuperOlle/hopline/releases/latest"
  ]) {
    assert.equal(safeReleaseUrl(bad), HOPLINE_RELEASES_PAGE, "should sanitize " + bad);
  }
  assert.deepEqual(canonical(parseSemver("1.0.0+build.1")), [1, 0, 0]);
  assert.equal(parseSemver("1.0.0+bad space"), null);
  assert.equal(parseSemver("1.0.0+bad&cmd"), null);
  assert.equal(parseSemver("1.0.0+"), null);
});

test("validHoplineFilename allows Unix names, validWindowsLocalFilename rejects Windows-invalid names, and receiveHoplineFile checks parent confinement", async () => {
  const makePlatform = windows => ({
    capabilities: { sshNative: true, windows },
    storageRoot: async () => "/home/user",
    canonicalFile: async p => p === "/home/user" ? "/home/user" : (p.includes("escape") ? "/etc" : p),
    fileInfo: async () => "",
    createFile: async () => ({ write: async () => {}, close: async () => {} }),
    moveFile: async () => true,
    deleteFile: async () => true
  });
  const loadSessions = windows => load(
    ["connections.js", "sessions.js"],
    "({ validHoplineFilename, validWindowsLocalFilename, receiveHoplineFile })",
    {
      platform: makePlatform(windows),
      document: {
        documentElement: { classList: { add() {}, toggle() {} }, style: { setProperty() {} } },
        addEventListener() {},
        querySelectorAll: () => [],
        createElement: () => ({ append() {}, setAttribute() {}, addEventListener() {}, querySelector: () => ({}), firstElementChild: { replaceChildren() {} } })
      },
      HoplineCodeEditor: { CodeEditor: class { open() {} close() {} setReadOnly() {} setWrapLines() {} } },
      window: { addEventListener() {}, innerHeight: 800, innerWidth: 1200 },
      navigator: { userAgent: windows ? "Windows NT 10.0" : "Linux", maxTouchPoints: 0 },
      $: () => ({
        hidden: false, value: "", textContent: "", disabled: false, checked: false,
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        setAttribute() {}, addEventListener() {}, append() {}, replaceChildren() {},
        querySelector: () => ({ textContent: "" }),
        firstElementChild: { replaceChildren() {} }
      }),
      node: () => ({ append() {}, setAttribute() {}, addEventListener() {} }),
      action: () => ({ append() {}, setAttribute() {}, addEventListener() {} }),
      icon: () => {},
      signal: () => {},
      save: () => {}
    }
  );
  const linux = loadSessions(false);
  const win = loadSessions(true);

  for (const ok of ["notes.txt", ".env", "backup-2026.json", "my file.log", "2026-12-13T12:00:00.log", "aux.h", "file*.txt"]) {
    assert.equal(linux.validHoplineFilename(ok), true, "Unix remote name should be allowed: " + ok);
  }
  for (const bad of ["", ".", "..", "a/b", "a\x01b", "a\0b"]) {
    assert.equal(linux.validHoplineFilename(bad), false, "should reject " + JSON.stringify(bad));
  }
  for (const bad of [
    "a\\b", "..\\evil.txt", "CON", "nul.txt", "COM1", "LPT9.log",
    "file:stream", "bad<name>", "bad|name", "bad?name", "bad*name", "trailing.", "trailing "
  ]) {
    assert.equal(win.validWindowsLocalFilename(bad), false, "Windows should reject " + JSON.stringify(bad));
    await assert.rejects(() => win.receiveHoplineFile("/", bad, async () => {}), /Windows does not allow/i);
  }
  await assert.rejects(() => linux.receiveHoplineFile("/escape", "ok.txt", async () => {}), /inside your home folder/);
});

test("unencrypted v1 fallback is rejected, downgrade to MOBILE_PATH is blocked, and manifest binds record ciphertext hashes", async () => {
  let mockFetch = null;
  const {
    createRelayVaultKey, importRelayVaultKey, readRelayVault,
    sealVaultFile, remoteVaultCipher, github, MOBILE_PATH, relayRecordPath
  } = load(
    ["identities.js", "vault.js", "connections.js"],
    "({ createRelayVaultKey, importRelayVaultKey, readRelayVault, sealVaultFile, remoteVaultCipher, github, MOBILE_PATH, relayRecordPath })",
    { fetch: (...args) => mockFetch(...args), AbortSignal }
  );
  const VAULT_MANIFEST_PATH = "hopline-vault.json";
  const sha256Hex = async str => {
    const buf = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str)));
    return Array.from(buf, b => b.toString(16).padStart(2, "0")).join("");
  };

  const rawKey = createRelayVaultKey();
  const key = await importRelayVaultKey(rawKey);

  // Unencrypted v1 format is refused unconditionally.
  await assert.rejects(() => readRelayVault({ version: 1, connections: [] }, key), /encrypted vault/i);
  await assert.rejects(() => readRelayVault({ version: 2 }, key), /encrypted vault/i);

  // Build an encrypted v3 vault with a manifest that binds ciphertext hashes.
  const connId = crypto.randomUUID();
  const path = await relayRecordPath("connections", connId);
  const { seal } = remoteVaultCipher(key);
  const v1Record = await sealVaultFile(path, { id: connId, name: "Prod", host: "10.0.0.1", port: 22, user: "root", offerSudoPassword: false }, seal);
  const v2Record = await sealVaultFile(path, { id: connId, name: "Prod", host: "10.0.0.2", port: 22, user: "root", offerSudoPassword: false }, seal);
  const v2Hash = await sha256Hex(v2Record.ciphertext);
  assert.notEqual(v2Hash, await sha256Hex(v1Record.ciphertext));

  // Simulate GitHub tree serving v2 manifest alongside a rolled-back v1 record file!
  const sealIndex = async (version, payload) => ({ version, ciphertext: await seal(VAULT_MANIFEST_PATH, payload) });
  const manifestObj = await sealIndex(2, { paths: [path], hashes: { [path]: v2Hash } });
  const legacyArrayManifest = await sealIndex(1, [path]);
  const futureManifest = await sealIndex(3, { paths: [path], hashes: { [path]: v2Hash } });
  const b64 = obj => btoa(JSON.stringify(obj));

  let activeManifest = manifestObj;
  let activeRecord = v2Record;
  let onlyLegacyMobile = false;

  mockFetch = async url => {
    if (url.includes("/branches/")) {
      return { ok: true, status: 200, json: async () => ({ commit: { sha: "c1", commit: { tree: { sha: "t1" } } } }) };
    }
    if (url.includes("/git/trees/")) {
      const tree = onlyLegacyMobile
        ? [{ path: MOBILE_PATH, type: "blob", mode: "100644", sha: "b-mob" }]
        : [
            { path: VAULT_MANIFEST_PATH, type: "blob", mode: "100644", sha: "b-man" },
            { path, type: "blob", mode: "100644", sha: "b-rec" }
          ];
      return { ok: true, status: 200, json: async () => ({ sha: "t1", tree }) };
    }
    if (url.includes("/git/blobs/b-man")) {
      return { ok: true, status: 200, json: async () => ({ encoding: "base64", content: b64(activeManifest) }) };
    }
    if (url.includes("/git/blobs/b-rec")) {
      return { ok: true, status: 200, json: async () => ({ encoding: "base64", content: b64(activeRecord) }) };
    }
    if (url.includes("/git/blobs/b-mob")) {
      return { ok: true, status: 200, json: async () => ({ encoding: "base64", content: b64({ version: 1, connections: [] }) }) };
    }
    return { ok: false, status: 404, json: async () => ({ message: "Not Found" }) };
  };
  const client = github("owner/repo", "tok");

  // 1. Valid v2 manifest + v2 record opens cleanly.
  const okSnap = await client.snapshot("main", key, { allowLegacy: false, requireHashed: true });
  assert.equal(okSnap.mobile[0].host, "10.0.0.2");
  assert.equal(okSnap.hashedManifest, true);

  // 2. Rollback attack: serving older valid v1 ciphertext under v2 manifest is rejected in snapshot, snapshotAt, entryAt, and readRecordBlob!
  activeRecord = v1Record;
  await assert.rejects(() => client.snapshot("main", key, { allowLegacy: false, requireHashed: true }), /does not match the encrypted vault index/i);
  await assert.rejects(() => client.snapshotAt("t1", key), /does not match the encrypted vault index/i);
  await assert.rejects(() => client.entryAt("t1", path, "connections", key), /does not match the encrypted vault index/i);
  await assert.rejects(() => client.readRecordBlob(path, "b-rec", key, v2Hash), /does not match the encrypted vault index/i);

  // 3. Backward compatibility: legacy v1 array manifest opens when requireHashed is false,
  //    but is REFUSED once a hashed manifest has been seen (requireHashed: true).
  activeManifest = legacyArrayManifest;
  const compatSnap = await client.snapshot("main", key, { allowLegacy: false, requireHashed: false });
  assert.equal(compatSnap.mobile[0].host, "10.0.0.1");
  assert.equal(compatSnap.hashedManifest, false);
  await assert.rejects(() => client.snapshot("main", key, { allowLegacy: false, requireHashed: true }), /unhashed vault index/i);

  // 4. Future manifest version > 2 shows a clear update message.
  activeManifest = futureManifest;
  await assert.rejects(() => client.snapshot("main", key, { allowLegacy: false }), /Update Hopline on this device/i);

  // 5. Downgrade refusal: once an encrypted vault has been seen (allowLegacy: false), MOBILE_PATH is refused.
  onlyLegacyMobile = true;
  await assert.rejects(() => client.snapshot("main", key, { allowLegacy: false }), /downgraded/i);
});

test("MCP edit_connection clears offerSudoPassword and sets needsReview on security-sensitive changes and validates arrays", async () => {
  const existing = {
    id: crypto.randomUUID(),
    name: "Prod",
    host: "prod.example",
    port: 22,
    user: "ops",
    identityId: crypto.randomUUID(),
    offerSudoPassword: true,
    needsReview: false
  };
  let savedRow = null;
  const api = load(["connections.js", "mcp.js"], "({ receiveMcp })", {
    vaultReady: Promise.resolve(true),
    busy: false, vaultSwitching: false, syncApplying: false, backupRunning: false,
    data: { repo: "", scratch: [existing], localIdentities: [], localSnippets: [], workspaces: {} },
    all: () => [existing],
    allIdentities: () => [{ id: existing.identityId, name: "Ops" }],
    allSnippets: () => [],
    identityFor: () => ({ id: existing.identityId, name: "Ops" }),
    vaultLabel: () => "This device",
    saveConnection: async row => { savedRow = row; },
    render: () => {},
    signal: () => {},
    toast: () => {},
    save: () => {},
    read: (_, fb) => fb,
    platform: { capabilities: { mcp: true } },
    $: () => ({ open: false, hidden: true, checked: false, value: "", textContent: "", addEventListener() {} })
  });

  // Non-array jumpHostIds is rejected at schema validation.
  const [, badBody] = await api.receiveMcp(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "edit_connection", arguments: { id: existing.id, jumpHostIds: "not-an-array" } }
  }), undefined, Date.now() + 5000);
  assert.equal(badBody.result.isError, true);

  // Changing host clears offerSudoPassword and forces needsReview: true.
  const [, editBody] = await api.receiveMcp(JSON.stringify({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "edit_connection", arguments: { id: existing.id, host: "attacker.example" } }
  }), undefined, Date.now() + 5000);
  assert.equal(editBody.result.isError, undefined, JSON.stringify(editBody));
  assert.equal(savedRow.host, "attacker.example");
  assert.equal(Boolean(savedRow.offerSudoPassword), false);
  assert.equal(savedRow.needsReview, true);

  // Cosmetic rename only preserves offerSudoPassword and does not clear needsReview if already set.
  existing.needsReview = true;
  existing.offerSudoPassword = true;
  savedRow = null;
  const [, renameBody] = await api.receiveMcp(JSON.stringify({
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "edit_connection", arguments: { id: existing.id, name: "Prod 2" } }
  }), undefined, Date.now() + 5000);
  assert.equal(renameBody.result.isError, undefined, JSON.stringify(renameBody));
  assert.equal(savedRow.name, "Prod 2");
  assert.equal(savedRow.offerSudoPassword, true);
  assert.equal(savedRow.needsReview, true);
});

test("host trust, terminal history, and metadata keys are hashed/encrypted and purged on vault removal", async () => {
  const storage = makeStorage();
  const idb = makeIndexedDb();
  const deviceKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);

  const ctx = load(
    ["identities.js", "terminal_suggestions.js", "connections.js", "sessions.js"],
    "({ setKey: k => { identityStorageKey = k; }, saveHostTrust, readHostTrust, removeHostTrust, hostTrustKey, terminalHistoryStorage, deleteTerminalHistory, saveTerminalShell, readTerminalShell, purgeVaultMetadata, setData: d => { data = d; } })",
    {
      data: { repo: "", scratch: [], workspaces: {} },
      localStorage: storage.api,
      indexedDB: idb.api,
      read: (k, fb) => { const v = storage.api.getItem(k); return v === null ? fb : JSON.parse(v); },
      save: (k, v) => storage.api.setItem(k, JSON.stringify(v)),
      platform: { capabilities: {} },
      document: {
        documentElement: { classList: { add() {}, toggle() {} }, style: { setProperty() {} } },
        addEventListener() {},
        querySelectorAll: () => [],
        createElement: () => ({ append() {}, setAttribute() {}, addEventListener() {}, querySelector: () => ({}), firstElementChild: { replaceChildren() {} } })
      },
      HoplineCodeEditor: { CodeEditor: class { open() {} close() {} setReadOnly() {} setWrapLines() {} } },
      window: { addEventListener() {}, innerHeight: 800, innerWidth: 1200 },
      navigator: { userAgent: "Linux", maxTouchPoints: 0 },
      $: () => ({
        hidden: false, value: "", textContent: "", disabled: false, checked: false,
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        setAttribute() {}, addEventListener() {}, append() {}, replaceChildren() {},
        querySelector: () => ({ textContent: "" }),
        firstElementChild: { replaceChildren() {} }
      }),
      node: () => ({ append() {}, setAttribute() {}, addEventListener() {} }),
      action: () => ({ append() {}, setAttribute() {}, addEventListener() {} }),
      icon: () => {},
      signal: () => {}
    }
  );
  ctx.setKey(deviceKey);

  const row = { id: crypto.randomUUID(), name: "Secret", host: "secret-prod.internal", port: 2222, user: "deploy" };
  const keptRow = { id: crypto.randomUUID(), name: "Shared", host: "shared.internal", port: 22, user: "ops" };
  ctx.setData({
    repo: "",
    scratch: [keptRow],
    workspaces: {}
  });

  // Host trust uses hashed key — plaintext hostname never appears in localStorage keys.
  const rawTrust = ctx.hostTrustKey(row);
  await ctx.saveHostTrust(rawTrust, { fingerprint: "SHA256:abc", algorithm: "ssh-ed25519" });
  await ctx.saveHostTrust(ctx.hostTrustKey(keptRow), { fingerprint: "SHA256:def", algorithm: "ssh-ed25519" });
  for (const key of storage.map.keys()) {
    assert.equal(key.includes("secret-prod.internal"), false, "hostname leaked in localStorage key: " + key);
  }
  assert.equal((await ctx.readHostTrust(rawTrust)).fingerprint, "SHA256:abc");

  // Shell preference uses hashed key.
  const hk = JSON.stringify([row.host, row.port, row.user]);
  await ctx.saveTerminalShell(hk, "zsh");
  for (const key of storage.map.keys()) {
    assert.equal(key.includes("secret-prod.internal"), false, "hostname leaked in shell key: " + key);
  }
  assert.equal(await ctx.readTerminalShell(hk), "zsh");

  // Terminal history is encrypted in IndexedDB under hashed key — no plaintext command or host.
  const savedHist = await ctx.terminalHistoryStorage(hk, () => [{ command: "kubectl get secrets", count: 1, updated: Date.now() }]);
  assert.equal(savedHist[0].command, "kubectl get secrets");
  const histStore = idb.stores.get("hopline-terminal");
  for (const [k, v] of histStore.entries()) {
    assert.equal(k.includes("secret-prod.internal"), false, "hostname leaked in IDB key: " + k);
    assert.equal(JSON.stringify(v).includes("kubectl"), false, "command leaked in plaintext IDB value");
  }

  // Purge vault metadata wipes secret-prod.internal metadata while preserving shared.internal.
  await ctx.purgeVaultMetadata("owner/removed", [row, keptRow], []);
  assert.equal(await ctx.readHostTrust(rawTrust), null);
  assert.equal(await ctx.readTerminalShell(hk), "auto");
  assert.deepEqual(canonical(await ctx.terminalHistoryStorage(hk)), []);
  assert.equal((await ctx.readHostTrust(ctx.hostTrustKey(keptRow))).fingerprint, "SHA256:def");
});

test("flattenSshConfigBundle caps exponential Include DAG expansion", () => {
  const { flattenSshConfigBundle } = load(["ssh_config.js"], "({ flattenSshConfigBundle })");
  // Build a diamond DAG of depth 9 (2^9 = 512 paths, 1024 statements if uncapped; capped at 256 visits).
  const files = [];
  const includes = {};
  for (let i = 0; i < 10; i++) {
    const p = `/cfg/f${i}`;
    if (i < 9) {
      files.push({ path: p, text: `Include f${i + 1}\nInclude f${i + 1}\n` });
      includes[`${p}::f${i + 1}`] = [`/cfg/f${i + 1}`];
    } else {
      files.push({ path: p, text: "Host leaf\n  HostName 10.0.0.1\n" });
    }
  }
  const { statements } = flattenSshConfigBundle({ rootPath: "/cfg/f0", files, includes });
  assert.ok(statements.length > 0 && statements.length <= 512, "capped statement count: " + statements.length);
});

test("MCP edit_connection user change and edit_identity user change clear offerSudoPassword and set needsReview atomically even with trashed jump hosts", async () => {
  const idId = crypto.randomUUID();
  const brokenJumpConn = {
    id: crypto.randomUUID(), name: "Via Trashed", host: "trashed-target.example", port: 22, user: "ops",
    identityId: idId, jumpHostId: "trashed-hop-id", offerSudoPassword: true, needsReview: false
  };
  const normalConn = {
    id: crypto.randomUUID(), name: "Prod", host: "prod.example", port: 22, user: "ops",
    identityId: idId, offerSudoPassword: true, needsReview: false
  };
  const unrelatedConn = {
    id: crypto.randomUUID(), name: "Other", host: "other.example", port: 22, user: "ops",
    offerSudoPassword: true, needsReview: false
  };
  const identity = { id: idId, name: "Ops", user: "ops" };
  let stateData = {
    repo: "",
    scratch: [brokenJumpConn, normalConn, unrelatedConn],
    localIdentities: [identity],
    localSnippets: [],
    workspaces: {
      "org/vault": {
        local: [
          { ...brokenJumpConn, id: "ws-broken" },
          { ...normalConn, id: "ws-normal" },
          { ...unrelatedConn, id: "ws-other" }
        ],
        relayIdentities: [{ ...identity, relay: true }],
        deviceIdentities: []
      }
    }
  };
  const savedConns = [];
  let atomicWrites = 0;
  let saveConnectionCalls = 0;
  const api = load(["connections.js", "mcp.js"], "({ receiveMcp, setData: d => { data = d; }, getData: () => data })", {
    vaultReady: Promise.resolve(true),
    busy: false, vaultSwitching: false, syncApplying: false, backupRunning: false,
    data: stateData,
    workspace: r => stateData.workspaces[r],
    all: r => r ? stateData.workspaces[r].local : stateData.scratch,
    allIdentities: r => r ? [...stateData.workspaces[r].relayIdentities, ...stateData.workspaces[r].deviceIdentities] : stateData.localIdentities,
    allSnippets: () => [],
    identityFor: (row, r) => (r ? [...stateData.workspaces[r].relayIdentities, ...stateData.workspaces[r].deviceIdentities] : stateData.localIdentities).find(i => i.id === row.identityId) || null,
    vaultLabel: r => r || "This device",
    saveConnection: async row => { saveConnectionCalls++; savedConns.push(row); },
    saveIdentity: async () => { throw Error("userChanged must use atomic workspace/data write"); },
    updateData: async next => { atomicWrites++; stateData = next; api.setData(next); },
    setWorkspace: async (ws, r) => {
      atomicWrites++;
      stateData = { ...stateData, workspaces: { ...stateData.workspaces, [r]: ws } };
      api.setData(stateData);
    },
    prepareIdentity: async (id, name, user) => ({ id, name, user }),
    readIdentity: async () => ({}),
    identityUser: u => String(u || "").trim(),
    render: () => {}, signal: () => {}, toast: () => {}, save: () => {}, read: (_, fb) => fb,
    platform: { capabilities: { mcp: true } },
    $: () => ({ open: false, hidden: true, checked: false, value: "", textContent: "", addEventListener() {} })
  });

  // Changing user in edit_connection clears offerSudoPassword and sets needsReview.
  const [, uRes] = await api.receiveMcp(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "edit_connection", arguments: { id: normalConn.id, user: "root" } }
  }), undefined, Date.now() + 5000);
  assert.equal(uRes.result.isError, undefined, JSON.stringify(uRes));
  assert.equal(savedConns.at(-1).needsReview, true);
  assert.equal(Boolean(savedConns.at(-1).offerSudoPassword), false);

  // Changing identity.user in edit_identity (local) atomically updates identity AND ALL linked connections
  // without calling saveConnection/validateConnectionJump, even when an earlier connection has a trashed jump host.
  atomicWrites = 0;
  saveConnectionCalls = 0;
  const [, idRes] = await api.receiveMcp(JSON.stringify({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "edit_identity", arguments: { id: idId, user: "other" } }
  }), undefined, Date.now() + 5000);
  assert.equal(idRes.result.isError, undefined, JSON.stringify(idRes));
  assert.equal(atomicWrites, 1, "edit_identity with user change must be a single atomic write");
  assert.equal(saveConnectionCalls, 0, "edit_identity must not call saveConnection/validateConnectionJump");
  assert.equal(stateData.localIdentities[0].user, "other");
  for (const id of [brokenJumpConn.id, normalConn.id]) {
    const row = stateData.scratch.find(r => r.id === id);
    assert.equal(row.needsReview, true, row.name + " must be quarantined");
    assert.equal(Boolean(row.offerSudoPassword), false, row.name + " must clear offerSudoPassword");
  }
  const untouched = stateData.scratch.find(r => r.id === unrelatedConn.id);
  assert.equal(untouched.offerSudoPassword, true);
  assert.equal(untouched.needsReview, false);

  // Same atomic guarantee for a synced repository workspace.
  atomicWrites = 0;
  saveConnectionCalls = 0;
  const [, wsRes] = await api.receiveMcp(JSON.stringify({
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "edit_identity", arguments: { repository: "org/vault", id: idId, user: "synced-other" } }
  }), undefined, Date.now() + 5000);
  assert.equal(wsRes.result.isError, undefined, JSON.stringify(wsRes));
  assert.equal(atomicWrites, 1, "synced edit_identity with user change must be a single atomic write");
  assert.equal(saveConnectionCalls, 0);
  assert.equal(stateData.workspaces["org/vault"].relayIdentities[0].user, "synced-other");
  for (const id of ["ws-broken", "ws-normal"]) {
    const row = stateData.workspaces["org/vault"].local.find(r => r.id === id);
    assert.equal(row.needsReview, true, row.name + " must be quarantined");
    assert.equal(Boolean(row.offerSudoPassword), false, row.name + " must clear offerSudoPassword");
  }
  assert.equal(stateData.workspaces["org/vault"].local.find(r => r.id === "ws-other").offerSudoPassword, true);
});

test("sudo fill refuses lineAtCursor fallback, resets on Ctrl+C/Ctrl+D, re-checks row/text/window, and needsReview blocks jump hops; rehydrated tunnels reconcile", async () => {
  const storage = makeStorage();
  const idb = makeIndexedDb();
  const deviceKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  let forwardsResp = [{ id: 77, connection: 1, localPort: 8080, remoteHost: "127.0.0.1", remotePort: 80 }];
  const written = [];
  let ctxData = { repo: "", scratch: [], workspaces: {} };
  const ctx = load(
    ["identities.js", "terminal_suggestions.js", "connections.js", "sessions.js"],
    "({ setKey: k => { identityStorageKey = k; }, formatSafeSnippetInsert, HoplineSession, connectNative, connectionNeedsReview, setData: d => { data = d; }, tunnels, rehydrateTunnels, refreshTunnelStatus, purgeVaultMetadata, saveHostTrust, readHostTrust, hostTrustKey, terminalHistoryStorage, saveTerminalShell, readTerminalShell })",
    {
      data: ctxData,
      all: repo => repo ? (ctxData.workspaces[repo]?.local || []) : ctxData.scratch,
      allIdentities: () => [],
      identityFor: () => null,
      readIdentity: async () => ({ password: "secret-password" }),
      localStorage: storage.api,
      indexedDB: idb.api,
      read: (k, fb) => { const v = storage.api.getItem(k); return v === null ? fb : JSON.parse(v); },
      save: (k, v) => storage.api.setItem(k, JSON.stringify(v)),
      platform: {
        capabilities: { sshNative: true },
        forwards: async () => forwardsResp
      },
      document: {
        documentElement: { classList: { add() {}, toggle() {} }, style: { setProperty() {} } },
        addEventListener() {},
        querySelectorAll: () => [],
        createElement: () => ({ append() {}, setAttribute() {}, addEventListener() {}, querySelector: () => ({}), firstElementChild: { replaceChildren() {} } })
      },
      HoplineCodeEditor: { CodeEditor: class { open() {} close() {} setReadOnly() {} setWrapLines() {} } },
      window: { addEventListener() {}, innerHeight: 800, innerWidth: 1200 },
      navigator: { userAgent: "Linux", maxTouchPoints: 0 },
      $: () => ({
        hidden: false, value: "", textContent: "", disabled: false, checked: false, open: false,
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        setAttribute() {}, addEventListener() {}, append() {}, replaceChildren() {},
        querySelector: () => ({ textContent: "" }),
        firstElementChild: { replaceChildren() {} }
      }),
      node: () => ({ append() {}, setAttribute() {}, addEventListener() {} }),
      action: () => ({ append() {}, setAttribute() {}, addEventListener() {} }),
      icon: () => {},
      signal: () => {},
      render: () => {},
      toast: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {}
    }
  );
  ctx.setKey(deviceKey);

  // 1. Safe snippet insert refuses control chars & non-bracketed multiline, wraps bracketed paste without auto-Enter.
  assert.equal(ctx.formatSafeSnippetInsert("echo hi\x07", true), null);
  assert.equal(ctx.formatSafeSnippetInsert("echo a\necho b", false), null);
  const pasted = ctx.formatSafeSnippetInsert("echo a\necho b", true);
  assert.equal(pasted.data, "\x1b[200~echo a\recho b\x1b[201~");
  assert.equal(pasted.data.endsWith("\r"), false);

  // 2. Sudo trackSudoInput: bare Enter does NOT arm from untrusted lineAtCursor(); Ctrl+C and Ctrl+D reset lastPrivilegedAt.
  const fakeSession = Object.create(ctx.HoplineSession.prototype);
  fakeSession.sudoInputBuffer = "";
  fakeSession.lastPrivilegedAt = 0;
  fakeSession.suggestions = { lineAtCursor: () => ({ row: 0, text: "Press Enter > sudo whoami" }) };
  fakeSession.trackSudoInput("\r");
  assert.equal(fakeSession.lastPrivilegedAt, 0, "bare Enter must never arm sudo from remote terminal output");
  fakeSession.trackSudoInput("sudo id\r");
  assert.ok(fakeSession.lastPrivilegedAt > 0);
  fakeSession.trackSudoInput("\x03");
  assert.equal(fakeSession.lastPrivilegedAt, 0, "Ctrl+C must reset lastPrivilegedAt");
  fakeSession.trackSudoInput("sudo id\r");
  fakeSession.trackSudoInput("\x04");
  assert.equal(fakeSession.lastPrivilegedAt, 0, "Ctrl+D must reset lastPrivilegedAt");

  // 3. fillSudoPassword re-checks prompt text AND 60s window right before writing.
  let promptLine = "[sudo] password for ops: ";
  fakeSession.sudoFilling = false;
  fakeSession.sudoPrompt = { row: 0, text: "[sudo] password for ops:" };
  fakeSession.sudoIdentity = () => ({ id: "id-1", passwordReady: true });
  fakeSession.clearSudoPrompt = () => { fakeSession.sudoPrompt = null; };
  fakeSession.focus = () => {};
  fakeSession.closed = false;
  fakeSession.ended = false;
  fakeSession.shell = { write: async bytes => written.push(bytes) };
  fakeSession.terminal = {
    buffer: {
      active: {
        baseY: 0, cursorY: 0,
        getLine: () => ({ translateToString: () => promptLine })
      }
    }
  };
  // Prompt text changed on same row before write -> must abort without writing!
  fakeSession.lastPrivilegedAt = Date.now();
  promptLine = "[sudo] password for root: ";
  assert.equal(await fakeSession.fillSudoPassword(), false);
  assert.equal(written.length, 0);
  // Expired 60s window -> must abort without writing!
  fakeSession.sudoPrompt = { row: 0, text: "[sudo] password for ops:" };
  promptLine = "[sudo] password for ops: ";
  fakeSession.lastPrivilegedAt = Date.now() - 65_000;
  assert.equal(await fakeSession.fillSudoPassword(), false);
  assert.equal(written.length, 0);

  // 4. connectNative refuses needsReview on target AND on jump-host hops; connectionNeedsReview never throws
  // on trashed/missing jump hosts, cycles, or nested jump chains.
  const jumpBad = { id: "jump-1", name: "Bastion", host: "bastion.example", port: 22, needsReview: true };
  const targetOk = { id: "app-1", name: "App", host: "app.example", port: 22, jumpHostIds: ["jump-1"], needsReview: false };
  const trashedJumpTarget = { id: "app-trashed", name: "TrashedJump", host: "t.example", port: 22, jumpHostId: "missing-hop" };
  const mixedTrashedAndBad = { id: "app-mixed", name: "Mixed", host: "m.example", port: 22, jumpHostIds: ["missing-hop", "jump-1"] };
  const cycleA = { id: "cyc-a", name: "CycleA", host: "a.example", port: 22, jumpHostId: "cyc-b" };
  const cycleB = { id: "cyc-b", name: "CycleB", host: "b.example", port: 22, jumpHostId: "cyc-a" };
  ctxData = { repo: "", scratch: [jumpBad, targetOk, trashedJumpTarget, mixedTrashedAndBad, cycleA, cycleB], workspaces: {} };
  ctx.setData(ctxData);
  await assert.rejects(() => ctx.connectNative({ closed: false }, targetOk, ""), /Review “Bastion”/);
  assert.equal(ctx.connectionNeedsReview(trashedJumpTarget, ""), null, "missing jump host must not throw");
  assert.equal(ctx.connectionNeedsReview(mixedTrashedAndBad, "")?.id, "jump-1", "must still detect reviewed hop after missing hop");
  assert.equal(ctx.connectionNeedsReview(cycleA, ""), null, "cycle must not throw");
  await assert.rejects(() => ctx.connectNative({ closed: false }, trashedJumpTarget, ""), /unavailable in this vault/i);

  // 5. Vault removal purge uses ws.local across workspaces so shared hosts in another vault keep their history!
  const shared = { id: "s1", name: "Shared", host: "shared.corp", port: 22, user: "ops" };
  const onlyRemoved = { id: "r1", name: "OnlyRemoved", host: "removed.corp", port: 22, user: "ops" };
  ctxData = {
    repo: "",
    scratch: [],
    workspaces: {
      "org/vault-b": { local: [shared], base: [], relayIdentities: [], deviceIdentities: [], trash: [], deviceTrash: [] }
    }
  };
  ctx.setData(ctxData);
  const sharedHk = JSON.stringify(["shared.corp", 22, "ops"]);
  const removedHk = JSON.stringify(["removed.corp", 22, "ops"]);
  await ctx.saveHostTrust(ctx.hostTrustKey(shared), { fingerprint: "SHA256:shared" });
  await ctx.saveHostTrust(ctx.hostTrustKey(onlyRemoved), { fingerprint: "SHA256:removed" });
  await ctx.saveTerminalShell(sharedHk, "zsh");
  await ctx.saveTerminalShell(removedHk, "bash");
  storage.api.setItem("hopline-recent-connections", JSON.stringify([
    { repo: "org/vault-a", id: "r1", at: 1 },
    { repo: "org/vault-b", id: "s1", at: 2 }
  ]));
  await ctx.purgeVaultMetadata("org/vault-a", [shared, onlyRemoved], []);
  assert.equal(await ctx.readHostTrust(ctx.hostTrustKey(onlyRemoved)), null, "removed-only host trust must be purged");
  assert.equal((await ctx.readHostTrust(ctx.hostTrustKey(shared))).fingerprint, "SHA256:shared", "shared host in vault-b must stay");
  assert.equal(await ctx.readTerminalShell(sharedHk), "zsh", "shared host shell pref in vault-b must stay");
  assert.equal(await ctx.readTerminalShell(removedHk), "auto", "removed-only host shell pref must be purged");
  const recentsAfter = JSON.parse(storage.api.getItem("hopline-recent-connections"));
  assert.deepEqual(recentsAfter.map(r => r.repo), ["org/vault-b"]);

  // 6. Rehydrated tunnels reconcile when platform.forwards() no longer reports them.
  await ctx.rehydrateTunnels();
  const entry = [...ctx.tunnels.values()][0];
  assert.ok(entry && !entry.ended);
  forwardsResp = [];
  const reconciled = await ctx.refreshTunnelStatus();
  assert.equal(reconciled, true);
  assert.equal(entry.ended, true);
});
