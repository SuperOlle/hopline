"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const load = require("./load");

const canonical = value => JSON.parse(JSON.stringify(value));
const { mergeVaultEntries, vaultDifferences, syncStatusText, keepSnapshots, profile } =
  load(["connections.js", "sync_merge.js"], "({ mergeVaultEntries, vaultDifferences, syncStatusText, keepSnapshots, profile })");
let ids = 0;
const options = { kind: "connections", device: "Laptop", newId: () => "copy-" + ++ids, finish: profile };
const server = { id: "server", name: "Server", host: "server.example", user: "admin", port: 22 };
const names = entries => canonical(entries.map(entry => entry.name));

test("different fields changed on each device merge without a conflict", () => {
  const local = [{ ...server, port: 2222 }];
  const remote = [{ ...server, user: "deploy" }];
  const result = mergeVaultEntries([server], local, remote, options);
  assert.deepEqual(canonical(result.entries), [{ ...server, user: "deploy", port: 2222 }]);
  assert.deepEqual(canonical(result.conflicts), []);
  assert.equal(result.changedLocal, true);
});

test("the same field changed differently keeps GitHub's version and saves a conflict copy", () => {
  ids = 0;
  const local = [{ ...server, host: "laptop.example" }];
  const remote = [{ ...server, host: "phone.example" }];
  const result = mergeVaultEntries([server], local, remote, options);
  assert.deepEqual(canonical(result.entries), [
    { ...server, host: "phone.example" },
    { ...server, id: "copy-1", name: "Server (conflict from Laptop)", host: "laptop.example" }
  ]);
  assert.deepEqual(canonical(result.conflicts), [{ kind: "connections", id: "server", name: "Server",
    copyId: "copy-1", copyName: "Server (conflict from Laptop)" }]);
});

test("an entry edited on one side and deleted on the other is kept with the edit", () => {
  const other = { ...server, id: "other", name: "Other" };
  const editedHere = mergeVaultEntries([server, other], [{ ...server, port: 2200 }, other], [other], options);
  assert.deepEqual(names(editedHere.entries), ["Server", "Other"]);
  assert.equal(editedHere.entries[0].port, 2200);
  assert.deepEqual(canonical(editedHere.keptEdits), [{ kind: "connections", id: "server", name: "Server", deletedOn: "GitHub" }]);
  const editedThere = mergeVaultEntries([server, other], [other], [other, { ...server, port: 2300 }], options);
  assert.deepEqual(names(editedThere.entries), ["Other", "Server"]);
  assert.equal(editedThere.keptEdits[0].deletedOn, "this device");
  // A deletion on one side with no edit on the other still deletes.
  assert.deepEqual(names(mergeVaultEntries([server, other], [other], [server, other], options).entries), ["Other"]);
});

test("jump hosts and tunnels merge item by item", () => {
  const web = { localPort: 8080, remoteHost: "web", remotePort: 80 };
  const db = { localPort: 5432, remoteHost: "db", remotePort: 5432 };
  const base = { ...server, jumpHostId: "bastion", forwards: [web] };
  const local = { ...base, jumpHostIds: ["bastion", "inner"], forwards: [web, db] };
  delete local.jumpHostId;
  const remote = { ...base, forwards: [{ ...web, remotePort: 8000 }] };
  const result = mergeVaultEntries([base], [local], [remote], options);
  assert.deepEqual(canonical(result.conflicts), []);
  assert.deepEqual(canonical(result.entries[0].jumpHostIds), ["bastion", "inner"]);
  assert.deepEqual(canonical(result.entries[0].forwards), [{ ...web, remotePort: 8000 }, db]);
  // Jump hosts added on both sides land after their neighbours.
  const both = mergeVaultEntries([{ ...server, jumpHostIds: ["a", "b"] }], [{ ...server, jumpHostIds: ["a", "x", "b"] }],
    [{ ...server, jumpHostIds: ["a", "b", "y"] }], options);
  assert.deepEqual(canonical(both.entries[0].jumpHostIds), ["a", "x", "b", "y"]);
  // The same tunnel changed differently on both sides is a real conflict.
  const clash = mergeVaultEntries([base], [{ ...base, forwards: [{ ...web, remotePort: 81 }] }],
    [{ ...base, forwards: [{ ...web, remotePort: 82 }] }], options);
  assert.equal(clash.conflicts.length, 1);
  assert.equal(clash.entries[0].forwards[0].remotePort, 82);
  assert.equal(clash.entries[1].forwards[0].remotePort, 81);
});

test("a merge that would not be valid becomes a conflict instead of failing", () => {
  const base = { ...server, jumpHostIds: ["a", "b"] };
  const result = mergeVaultEntries([base], [{ ...base, jumpHostIds: ["a", "b", "c"] }],
    [{ ...base, jumpHostIds: ["a", "b", "d", "e"] }], options);
  assert.equal(result.conflicts.length, 1);
  assert.deepEqual(canonical(result.entries[0].jumpHostIds), ["a", "b", "d", "e"]);
  assert.deepEqual(canonical(result.entries[1].jumpHostIds), ["a", "b", "c"]);
});

test("new entries from both sides and unchanged entries pass through", () => {
  const mine = { ...server, id: "mine", name: "Mine" }, theirs = { ...server, id: "theirs", name: "Theirs" };
  const result = mergeVaultEntries([server], [server, mine], [server, theirs], options);
  assert.deepEqual(names(result.entries), ["Server", "Mine", "Theirs"]);
  assert.equal(result.entries[0], server);
  assert.equal(mergeVaultEntries([server], [server], [server], options).changedLocal, false);
});

test("snippets and identities merge by field with their own name limits", () => {
  const snippet = { id: "s", name: "Status", script: "uptime" };
  const merged = mergeVaultEntries([snippet], [{ ...snippet, name: "Load" }], [{ ...snippet, script: "w" }],
    { kind: "snippets", device: "Phone" });
  assert.deepEqual(canonical(merged.entries), [{ id: "s", name: "Load", script: "w" }]);
  const identity = { id: "i", name: "x".repeat(90), user: "root", password: "", key: "a" };
  const result = mergeVaultEntries([identity], [{ ...identity, key: "b" }], [{ ...identity, key: "c" }],
    { kind: "identities", device: "A very long device name that goes on and on and on", newId: () => "copy" });
  assert.equal(result.entries[1].key, "b");
  assert.ok(result.entries[1].name.length <= 90 && result.entries[1].name.endsWith(")"), result.entries[1].name);
});

test("Resync lists exactly what this device would lose", () => {
  const other = { ...server, id: "other", name: "Other" };
  const gone = { ...server, id: "gone", name: "Gone" };
  const changes = vaultDifferences([{ ...server, port: 2222, jumpHostIds: ["j1"], offerSudoPassword: true }, other], [server, gone], { kind: "connections" });
  assert.deepEqual(canonical(changes), [
    { kind: "connections", name: "Server", change: "changed", fields: ["port", "sudo password fill", "jump hosts"] },
    { kind: "connections", name: "Other", change: "removed" },
    { kind: "connections", name: "Gone", change: "returns" }
  ]);
});

test("the sync line is short and says what waits", () => {
  const now = Date.UTC(2026, 11, 7, 12);
  assert.equal(syncStatusText({ state: "ok", syncedAt: now - 70000 }, now), "Synced 1 min ago");
  assert.equal(syncStatusText({ state: "ok", syncedAt: now - 5000 }, now), "Synced just now");
  assert.equal(syncStatusText({ state: "offline", waiting: 2 }, now), "Offline, 2 changes waiting");
  assert.equal(syncStatusText({ state: "offline", waiting: 1 }, now), "Offline, 1 change waiting");
  assert.equal(syncStatusText({ state: "syncing" }, now), "Syncing…");
});

test("each vault keeps its ten newest snapshots", () => {
  let list = [];
  for (let n = 0; n < 12; n++) list = keepSnapshots(list, { repo: "a/b", n });
  list = keepSnapshots(list, { repo: "c/d", n: 99 });
  assert.equal(list.filter(item => item.repo === "a/b").length, 10);
  assert.deepEqual(canonical(list.map(item => item.n).slice(0, 3)), [99, 11, 10]);
  assert.equal(list.at(-1).n, 2);
});
