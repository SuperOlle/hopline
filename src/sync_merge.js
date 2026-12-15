"use strict";
// Sync's three-way merge (Phase 11). For each vault entry it compares this device's version
// (local), GitHub's (remote) and the version both last agreed on (base, from the last sync).
// Fields changed on one side are taken from that side; lists of jump hosts and tunnels merge
// item by item. When both sides changed the same thing differently, nothing is dropped: the
// entry keeps GitHub's version and this device's version is saved beside it as a copy named
// "<name> (conflict from <device>)". An entry edited on one side and deleted on the other is
// kept with the edit. Plain functions, no page state, so tests can run them directly.

const syncNameLimits = { connections: 90, identities: 90, snippets: 120 };

function stableJson(value) {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value && typeof value === "object")
    return "{" + Object.keys(value).filter(key => value[key] !== undefined).sort()
      .map(key => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
  return value === undefined ? "null" : JSON.stringify(value);
}
const syncSame = (a, b) => (a === undefined) === (b === undefined) && stableJson(a) === stableJson(b);

// A connection with its jump hosts always as jumpHostIds and its tunnels always as a list,
// so a single jump host and a chain compare alike. profile() turns it back.
function syncConnectionFields(row) {
  if (!row) return row;
  const { jumpHostId, jumpHostIds, forwards, ...rest } = row;
  return { ...rest, jumpHostIds: jumpHostIds ? [...jumpHostIds] : jumpHostId ? [jumpHostId] : [],
    forwards: forwards ? forwards.map(item => ({ ...item })) : [] };
}

// An ordered list of ids (jump hosts, nearest first): removals from either side apply, the
// order changed on one side wins, and items added on either side go after their neighbour.
// Concurrent non-identical additions at the same anchor position (e.g. replacing J1 with J2 vs J3)
// conflict instead of silently concatenating into a multi-hop chain.
function mergeOrderedIds(base, local, remote) {
  const removed = new Set(base.filter(id => !local.includes(id) || !remote.includes(id)));
  const kept = list => list.filter(id => base.includes(id) && !removed.has(id));
  const [keptBase, keptLocal, keptRemote] = [base, local, remote].map(kept);
  let result;
  if (syncSame(keptLocal, keptRemote) || syncSame(keptRemote, keptBase)) result = keptLocal;
  else if (syncSame(keptLocal, keptBase)) result = keptRemote;
  else return null;
  const keptSet = new Set(result);
  const additionsByAnchor = list => {
    const map = new Map();
    let anchor = null;
    for (const id of list) {
      if (keptSet.has(id)) { anchor = id; continue; }
      if (base.includes(id)) continue;
      if (!map.has(anchor)) map.set(anchor, []);
      map.get(anchor).push(id);
    }
    return map;
  };
  const localAdds = additionsByAnchor(local);
  const remoteAdds = additionsByAnchor(remote);
  for (const [anchor, localItems] of localAdds) {
    const remoteItems = remoteAdds.get(anchor);
    if (remoteItems && !syncSame(localItems, remoteItems)) return null;
  }
  result = [...result];
  for (const source of [local, remote]) {
    source.forEach((id, index) => {
      if (base.includes(id) || result.includes(id)) return;
      let at = 0;
      for (let before = index - 1; before >= 0; before--) {
        const found = result.indexOf(source[before]);
        if (found >= 0) { at = found + 1; break; }
      }
      result.splice(at, 0, id);
    });
  }
  return result;
}

// Merges an editor save against the snapshot opened in the dialog and the latest stored entry.
// Fields untouched by the user keep the latest stored value; fields edited by the user win.
function mergeOpenedEdit(opened, edited, current, { kind = "connections", finish = row => row } = {}) {
  if (!opened || !current) return finish(edited);
  const normalize = kind === "connections" ? syncConnectionFields : row => row;
  const base = normalize(opened), mine = normalize(edited), latest = normalize(current);
  const merged = {};
  for (const field of new Set([...Object.keys(base), ...Object.keys(mine), ...Object.keys(latest)])) {
    const b = base[field], m = mine[field], l = latest[field];
    let value;
    if (syncSame(m, b)) value = l;
    else if (syncSame(l, b) || syncSame(m, l)) value = m;
    else if (syncListMergers[field]) {
      const combined = syncListMergers[field](b, m, l);
      value = combined !== null ? combined : m;
    } else value = m;
    if (value !== undefined) merged[field] = value;
  }
  return finish(merged);
}

// Detects cross-connection jump-host cycles or indirect hops introduced by concurrent edits,
// flagging affected connections with needsReview: true instead of silently breaking them.
function flagJumpTopologyIssues(entries) {
  const byId = new Map(entries.map(row => [row.id, row]));
  const warnings = [];
  const next = entries.map(row => {
    const jumps = connectionJumpIds(row);
    if (!jumps.length) return row;
    let problem = "";
    for (const hopId of jumps) {
      if (hopId === row.id) { problem = "uses itself as a jump host"; break; }
      const hop = byId.get(hopId);
      if (!hop) continue;
      const hopJumps = connectionJumpIds(hop);
      if (hopJumps.includes(row.id)) { problem = "forms a jump-host cycle with " + hop.name; break; }
      if (hopJumps.length) { problem = "uses " + hop.name + " as a jump host, which itself uses a jump host"; break; }
    }
    if (!problem) return row;
    warnings.push({ kind: "connections", id: row.id, name: row.name, reason: problem });
    return row.needsReview ? row : profile({ ...row, needsReview: true });
  });
  return { entries: next, warnings };
}

// A list of items with a key (tunnels by local port): each item merges on its own.
function mergeKeyedItems(base, local, remote, key) {
  const [b, l, r] = [base, local, remote].map(list => new Map(list.map(item => [key(item), item])));
  const result = [];
  for (const id of new Set([...l.keys(), ...r.keys()])) {
    const previous = b.get(id), here = l.get(id), there = r.get(id);
    let chosen;
    if (syncSame(here, there) || syncSame(there, previous)) chosen = here;
    else if (syncSame(here, previous)) chosen = there;
    else return null;
    if (chosen) result.push(chosen);
  }
  return result;
}

const syncListMergers = {
  jumpHostIds: (b, l, r) => mergeOrderedIds(b || [], l || [], r || []),
  forwards: (b, l, r) => mergeKeyedItems(b || [], l || [], r || [], item => item.localPort)
};

// Field by field; null when the same field changed differently on both sides.
function mergeEntryFields(base, local, remote) {
  const merged = {};
  for (const field of new Set([...Object.keys(local), ...Object.keys(remote), ...Object.keys(base)])) {
    const previous = base[field], here = local[field], there = remote[field];
    let value;
    if (syncSame(here, there) || syncSame(there, previous)) value = here;
    else if (syncSame(here, previous)) value = there;
    else if (syncListMergers[field]) {
      value = syncListMergers[field](previous, here, there);
      if (value === null) return null;
    } else return null;
    if (value !== undefined) merged[field] = value;
  }
  return merged;
}

function conflictCopyName(name, device, kind) {
  const limit = syncNameLimits[kind] || 90;
  const suffix = " (conflict from " + (device || "another device").slice(0, 40).trim() + ")";
  return name.slice(0, Math.max(1, limit - suffix.length)).trimEnd() + suffix;
}

// base, local and remote are lists of entries with ids. Options:
//   kind      "connections", "identities" or "snippets"
//   device    this device's name, for conflict copies
//   newId     makes the id of a conflict copy
//   same      compares two entries (default: same fields and values)
//   finish    turns a merged entry into a saved one; throws when it is not valid
// Returns { entries, conflicts, keptEdits, changedLocal }: entries in this device's order with
// GitHub's new entries after them, each conflict copy right after its entry.
function mergeVaultEntries(base, local, remote, {
  kind = "connections", device = "", newId = () => crypto.randomUUID(), same = syncSame, finish = entry => entry
} = {}) {
  const fields = kind === "connections" ? syncConnectionFields : entry => entry;
  const [b, l, r] = [base, local, remote].map(list => new Map(list.map(entry => [entry.id, entry])));
  const entries = [], conflicts = [], keptEdits = [];
  const sameEntry = (x, y) => (x === undefined) === (y === undefined) && (x === undefined || same(x, y));
  for (const id of new Set([...l.keys(), ...r.keys()])) {
    const previous = b.get(id), here = l.get(id), there = r.get(id);
    if (sameEntry(here, there) || sameEntry(there, previous)) { if (here) entries.push(here); continue; }
    if (sameEntry(here, previous)) { if (there) entries.push(there); continue; }
    // Both sides changed this entry, and differently.
    if (previous && !here) { entries.push(there); keptEdits.push({ kind, id, name: there.name, deletedOn: "this device" }); continue; }
    if (previous && !there) { entries.push(here); keptEdits.push({ kind, id, name: here.name, deletedOn: "GitHub" }); continue; }
    if (previous) {
      const merged = mergeEntryFields(fields(previous), fields(here), fields(there));
      if (merged) {
        try { entries.push(finish(merged)); continue; }
        catch { /* The combination is not valid (a duplicate tunnel port, too many jump hosts). */ }
      }
    }
    const name = conflictCopyName(here.name, device, kind);
    const copy = finish({ ...fields(here), id: newId(), name });
    entries.push(there, copy);
    conflicts.push({ kind, id, name: there.name, copyId: copy.id, copyName: name });
  }
  const changedLocal = entries.length !== local.length || entries.some((entry, index) => entry !== local[index]);
  return { entries, conflicts, keptEdits, changedLocal };
}

// What Resync would change on this device: entries only here (removed), entries changed here
// (their changed fields are lost) and entries deleted here (they come back).
function vaultDifferences(local, remote, { kind = "connections", same = syncSame } = {}) {
  const fields = kind === "connections" ? syncConnectionFields : entry => entry;
  const labels = entryFieldLabels[kind] || {};
  const there = new Map(remote.map(entry => [entry.id, entry]));
  const here = new Map(local.map(entry => [entry.id, entry]));
  const changes = [];
  for (const entry of local) {
    const other = there.get(entry.id);
    if (!other) changes.push({ kind, name: entry.name, change: "removed" });
    else if (!same(entry, other)) {
      const [a, b] = [fields(entry), fields(other)];
      const changed = [...new Set([...Object.keys(a), ...Object.keys(b)])]
        .filter(field => !syncSame(a[field], b[field]))
        .map(field => labels[field] || field);
      changes.push({ kind, name: entry.name, change: "changed", fields: changed.length ? [...new Set(changed)] : ["sign-in details"] });
    }
  }
  for (const entry of remote) if (!here.has(entry.id)) changes.push({ kind, name: entry.name, change: "returns" });
  return changes;
}

// The quiet sync line: "Synced 1 min ago", "Offline, 2 changes waiting"...
function syncStatusText({ state, syncedAt, waiting = 0, error = "" }, now = Date.now()) {
  const changes = waiting === 1 ? "1 change waiting" : waiting + " changes waiting";
  if (state === "syncing") return "Syncing…";
  if (state === "offline") return waiting ? "Offline, " + changes : "Offline";
  if (state === "error") return "Sync paused: " + error;
  if (state === "no-access") return "Sync is off on this device: enter the access token and vault key.";
  if (!syncedAt) return waiting ? changes : "Not synced yet";
  const minutes = Math.floor((now - syncedAt) / 60000);
  const when = minutes < 1 ? "just now" : minutes < 60 ? minutes + " min ago" :
    minutes < 1440 ? Math.floor(minutes / 60) + " h ago" : "on " + new Date(syncedAt).toLocaleDateString("en");
  return "Synced " + when + (waiting ? ", " + changes : "");
}

// Keeps the newest `limit` snapshots of each vault (newest first).
function keepSnapshots(snapshots, added, limit = 10) {
  const same = snapshots.filter(item => item.repo === added.repo).slice(0, limit - 1);
  return [added, ...same, ...snapshots.filter(item => item.repo !== added.repo)];
}

// ---- Per-vault trash (30 days) --------------------------------------------------------------
const trashRetentionMs = 30 * 24 * 60 * 60 * 1000;
const trashKey = item => item.kind + ":" + item.id;

function pruneTrash(trash = [], now = Date.now()) {
  return trash.filter(item => item && typeof item.deletedAt === "number" && now - item.deletedAt < trashRetentionMs);
}

// Three-way merge for synced trash entries. Any entry active in the merged vault is dropped
// from trash, and expired items (> 30 days) are pruned.
function mergeTrashEntries(base = [], local = [], remote = [], {
  active = new Set(), now = Date.now(), same = syncSame
} = {}) {
  const [b, l, r] = [base, local, remote].map(list => new Map(list.map(item => [trashKey(item), item])));
  const sameItem = (x, y) => (x === undefined) === (y === undefined) && (x === undefined || same(x, y));
  const merged = [];
  for (const key of new Set([...l.keys(), ...r.keys()])) {
    if (active.has(key)) continue;
    const previous = b.get(key), here = l.get(key), there = r.get(key);
    let chosen;
    if (sameItem(here, there) || sameItem(there, previous)) chosen = here;
    else if (sameItem(here, previous)) chosen = there;
    else if (here && there) chosen = (here.deletedAt || 0) >= (there.deletedAt || 0) ? here : there;
    else chosen = here || there;
    if (chosen && typeof chosen.deletedAt === "number" && now - chosen.deletedAt < trashRetentionMs) {
      merged.push(chosen);
    }
  }
  merged.sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));
  const changedLocal = merged.length !== local.length || merged.some((item, index) => item !== local[index]);
  return { entries: merged, changedLocal };
}

// ---- Commit messages, tree counts and entry diffs (never exposing secrets) ------------------
function cleanCommitDevice(device) {
  return String(device || "").replace(/[\r\n]+/g, " ").trim().slice(0, 40) || "Hopline";
}

function formatCommitMessage({ device = "", added = 0, changed = 0, deleted = 0, restoredFrom = "" } = {}) {
  const who = cleanCommitDevice(device);
  const counts = "(+" + added + " ~" + changed + " -" + deleted + ")";
  if (restoredFrom) return "Restore Hopline vault to " + restoredFrom.slice(0, 12) + " from " + who + " " + counts;
  return "Sync Hopline vault from " + who + " " + counts;
}

function parseCommitMessage(message = "") {
  const line = String(message || "").split(/\r?\n/, 1)[0].trim();
  const match = /^(?:Restore Hopline vault to ([0-9a-f]{7,40})|Sync Hopline vault) from (.+?)(?: \(\+(\d+) ~(\d+) -(\d+)\))?$/.exec(line);
  if (!match) return { device: "", restoredFrom: "", counts: null };
  return {
    restoredFrom: match[1] || "",
    device: match[2].trim(),
    counts: match[3] !== undefined ? { added: Number(match[3]), changed: Number(match[4]), deleted: Number(match[5]) } : null
  };
}

// Compares active vault blob maps (path -> sha) between parent and commit.
function diffTreeCounts(parentBlobs, commitBlobs) {
  const active = /^(connections|identities|snippets)\/[a-f0-9]{64}\.json$/;
  const before = new Map([...(parentBlobs || new Map())].filter(([path]) => active.test(path)));
  const after = new Map([...(commitBlobs || new Map())].filter(([path]) => active.test(path)));
  let added = 0, changed = 0, deleted = 0;
  for (const [path, sha] of after) {
    if (!before.has(path)) added++;
    else if (before.get(path) !== sha) changed++;
  }
  for (const path of before.keys()) if (!after.has(path)) deleted++;
  return { added, changed, deleted };
}

const entryFieldLabels = {
  connections: { name: "name", host: "host", user: "username", port: "port", identityId: "identity",
    jumpHostIds: "jump hosts", forwards: "tunnels", offerSudoPassword: "sudo password fill" },
  identities: { name: "name", user: "username", password: "password", key: "key" },
  snippets: { name: "title", script: "script" }
};
const vaultKindSingular = { connections: "connection", identities: "identity", snippets: "snippet" };
const secretEntryFields = new Set(["password", "key"]);

// Lists which fields changed between two decrypted versions of an entry.
// Field labels only: NEVER includes clear-text field values or secrets (only old name on rename).
function diffEntryVersions(kind, previous, current) {
  if (!current) return [{ field: "entry", label: "deleted", secret: false, text: "Deleted" }];
  if (!previous) return [{ field: "entry", label: "created", secret: false, text: "Created" }];
  const normalize = kind === "connections" ? syncConnectionFields : row => row;
  const a = normalize(previous), b = normalize(current);
  const labels = entryFieldLabels[kind] || {};
  const keys = [...new Set([...Object.keys(labels), ...Object.keys(a), ...Object.keys(b)])]
    .filter(key => key !== "id" && key !== "needsReview");
  const changes = [];
  for (const field of keys) {
    if (syncSame(a[field], b[field])) continue;
    const label = labels[field] || field;
    const heading = label[0].toUpperCase() + label.slice(1);
    if (field === "name" && typeof a.name === "string" && a.name && a.name !== b.name) {
      changes.push({ field, label, secret: false, renamedFrom: a.name, text: "Renamed from " + a.name });
    } else {
      changes.push({ field, label, secret: secretEntryFields.has(field), text: heading + ": changed" });
    }
  }
  return changes.length ? changes : [{ field: "entry", label: "saved", secret: false, text: "Saved" }];
}

// Diffs two decrypted vault snapshots ({ connections, identities, snippets, trash } or
// { mobile, relayIdentities, snippets, trash }) into named change groups, reusing
// diffEntryVersions for field-level diffs. Never exposes field values or secrets.
function diffVaultSnapshots(previous = {}, current = {}) {
  const activeMap = snap => {
    const map = new Map();
    const lists = {
      connections: snap?.connections || snap?.mobile || [],
      identities: snap?.identities || snap?.relayIdentities || [],
      snippets: snap?.snippets || []
    };
    for (const kind of ["connections", "identities", "snippets"]) {
      for (const entry of lists[kind]) {
        if (entry?.id) map.set(kind + ":" + entry.id, { kind, entry });
      }
    }
    return map;
  };
  const trashMap = snap => {
    const map = new Map();
    for (const item of snap?.trash || []) {
      if (item?.kind && item?.id) map.set(item.kind + ":" + item.id, item);
    }
    return map;
  };
  const prevActive = activeMap(previous), currActive = activeMap(current);
  const prevTrash = trashMap(previous), currTrash = trashMap(current);
  const added = [], restored = [], changed = [], trashed = [], deleted = [];
  let activeDeleted = 0;

  for (const [key, { kind, entry }] of currActive) {
    const kindLabel = vaultKindSingular[kind] || kind;
    const prev = prevActive.get(key)?.entry;
    if (!prev) {
      const item = { kind, kindLabel, id: entry.id, name: entry.name, text: entry.name + " (" + kindLabel + ")" };
      if (prevTrash.has(key) && !currTrash.has(key)) restored.push(item);
      else added.push(item);
    } else if (!syncSame(kind === "connections" ? syncConnectionFields(prev) : prev,
                         kind === "connections" ? syncConnectionFields(entry) : entry)) {
      const diffs = diffEntryVersions(kind, prev, entry);
      const rename = diffs.find(d => d.renamedFrom);
      const fields = diffs.filter(d => d.field !== "name" && d.field !== "entry").map(d => d.label);
      const renamedFrom = rename?.renamedFrom || "";
      const base = entry.name + " (" + kindLabel + ")" + (renamedFrom ? " (renamed from " + renamedFrom + ")" : "");
      const text = fields.length ? base + ": " + fields.join(", ") : base;
      changed.push({ kind, kindLabel, id: entry.id, name: entry.name, renamedFrom, fields, text });
    }
  }

  for (const [key, { kind, entry }] of prevActive) {
    if (currActive.has(key)) continue;
    activeDeleted++;
    const kindLabel = vaultKindSingular[kind] || kind;
    const item = { kind, kindLabel, id: entry.id, name: entry.name, text: entry.name + " (" + kindLabel + ")" };
    if (currTrash.has(key)) trashed.push(item);
    else deleted.push(item);
  }

  // Permanent deletion from trash (removed from trash and not restored to active).
  for (const [key, item] of prevTrash) {
    if (currTrash.has(key) || currActive.has(key) || prevActive.has(key)) continue;
    const kind = item.kind;
    const kindLabel = vaultKindSingular[kind] || kind;
    const name = item.entry?.name || item.id;
    deleted.push({ kind, kindLabel, id: item.id, name, text: name + " (" + kindLabel + ")" });
  }

  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.kind.localeCompare(b.kind);
  for (const list of [added, restored, changed, trashed, deleted]) list.sort(byName);

  const counts = { added: added.length + restored.length, changed: changed.length, deleted: activeDeleted };
  const total = added.length + restored.length + changed.length + trashed.length + deleted.length;
  return { counts, added, restored, changed, trashed, deleted, total };
}

// Keeps the last `limit` distinct local settings versions (newest first).
function pushSettingsHistory(history = [], previous, limit = 10) {
  if (!previous || typeof previous !== "object") return history.slice(0, limit);
  if (history.length && syncSame(history[0].settings, previous)) return history.slice(0, limit);
  return [{ at: Date.now(), settings: previous }, ...history].slice(0, limit);
}

if (typeof module !== "undefined") module.exports = {
  mergeVaultEntries, mergeOpenedEdit, flagJumpTopologyIssues, vaultDifferences, syncStatusText, keepSnapshots,
  trashRetentionMs, trashKey, pruneTrash, mergeTrashEntries,
  formatCommitMessage, parseCommitMessage, diffTreeCounts, diffEntryVersions, diffVaultSnapshots, pushSettingsHistory
};
