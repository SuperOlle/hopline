"use strict";

const MOBILE_PATH = "android-connections.json";
const VAULT_PATH = "hopline-vault.json";
const LEGACY_VAULT_PATH = "relay-vault.json";
const EMPTY_GIT_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const relayRecordPattern = /^(?:connections|identities|snippets|trash\/(?:connections|identities|snippets))\/[a-f0-9]{64}\.json$/;
const identityIdPattern = /^[a-z0-9-]{1,80}$/i;
const sshUserPattern = /^[a-z0-9_][a-z0-9_.-]{0,63}$/i;

function profile(raw) {
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const host = typeof raw.host === "string" ? raw.host.trim() : "";
  const user = typeof raw.user === "string" ? raw.user.trim() : "";
  const port = Number(raw.port == null || raw.port === "" ? 22 : raw.port);
  if (!name || name.length > 90) throw Error("Enter a name up to 90 characters.");
  if (!hostPattern.test(host))
    throw Error("Enter a host name, IPv4 address or unbracketed IPv6 address.");
  if (user && !sshUserPattern.test(user))
    throw Error("Enter a valid SSH user name.");
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("Enter a port between 1 and 65535.");
  const row = { id: raw.id, name, host, user, port };
  if (typeof raw.identityId === "string" && identityIdPattern.test(raw.identityId)) row.identityId = raw.identityId;
  // One jump host is stored as jumpHostId, as every release reads it; a longer chain as
  // jumpHostIds (Phase 9), nearest hop first.
  const jumps = Array.isArray(raw.jumpHostIds) ? raw.jumpHostIds
    : raw.jumpHostId != null && raw.jumpHostId !== "" ? [raw.jumpHostId] : [];
  if (jumps.length > maxJumpHosts) throw Error("Use at most " + maxJumpHosts + " jump hosts.");
  if (jumps.some(id => typeof id !== "string" || !identityIdPattern.test(id)))
    throw Error("Choose a valid jump host connection.");
  if (new Set(jumps).size !== jumps.length) throw Error("Use each jump host once.");
  if (jumps.length === 1) row.jumpHostId = jumps[0];
  else if (jumps.length) row.jumpHostIds = [...jumps];
  if (raw.forwards != null) {
    const forwards = portForwards(raw.forwards);
    if (forwards.length) row.forwards = forwards;
  }
  if (raw.needsReview === true) row.needsReview = true;
  if (raw.offerSudoPassword === true) row.offerSudoPassword = true;
  // Fields from newer versions stay with the row, so syncing or a backup never drops them.
  const extra = Object.keys(raw).filter(key => !profileFields.has(key)).sort();
  if (extra.length > 32 || extra.some(key => !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key)) ||
      JSON.stringify(extra.map(key => raw[key])).length > 32768)
    throw Error("The connection " + name + " carries extra data Hopline cannot keep.");
  for (const key of extra) if (raw[key] !== undefined) row[key] = JSON.parse(JSON.stringify(raw[key]));
  return row;
}

const maxJumpHosts = 4;
const profileFields = new Set(["id", "name", "host", "user", "port", "identityId", "jumpHostId", "jumpHostIds",
  "forwards", "needsReview", "offerSudoPassword"]);
const hostPattern = /^(?:[a-z0-9][a-z0-9.-]{0,252}|[a-f0-9:]+:[a-f0-9:]+)$/i;

// The host a tunnel reaches when its remote host is left empty: the server itself, as the
// editor's placeholder shows. Ports have no default; their placeholders are labels.
const defaultForwardHost = "localhost";

// An error about one field of one tunnel, so the editor can mark that field.
function forwardError(message, index, field) {
  return Object.assign(Error(message), { forward: { index, field } });
}

function portForwards(list) {
  if (!Array.isArray(list) || list.length > 16) throw Error("Add at most 16 port forwards.");
  const seen = new Set();
  const port = value => typeof value === "string" && !value.trim() ? NaN : Number(value ?? NaN);
  return list.map((raw, index) => {
    const localPort = port(raw?.localPort), remotePort = port(raw?.remotePort);
    const remoteHost = (typeof raw?.remoteHost === "string" ? raw.remoteHost.trim() : "") || defaultForwardHost;
    const tunnel = list.length > 1 ? " (tunnel " + (index + 1) + ")" : "";
    if (!Number.isInteger(localPort) || localPort < 1024 || localPort > 65535)
      throw forwardError("Choose a local port between 1024 and 65535" + tunnel + ".", index, "localPort");
    if (!hostPattern.test(remoteHost))
      throw forwardError("Enter the forward's remote host name or address" + tunnel + ".", index, "remoteHost");
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535)
      throw forwardError("Choose a remote port between 1 and 65535" + tunnel + ".", index, "remotePort");
    if (seen.has(localPort)) throw forwardError("Use each local port once" + tunnel + ".", index, "localPort");
    seen.add(localPort);
    return { localPort, remoteHost, remotePort };
  });
}

// The jump hosts of a connection, nearest first (jumpHostIds, or the single jumpHostId).
function connectionJumpIds(row) {
  return row?.jumpHostIds || (row?.jumpHostId ? [row.jumpHostId] : []);
}

// The saved connections a connection goes through, nearest first. Each hop is a saved
// connection that connects directly; the chain cannot include the connection itself.
function connectionJumpChain(row, connections) {
  return connectionJumpIds(row).map(id => {
    const jump = connections.find(saved => saved.id === id);
    if (!jump) throw Error("A jump host for " + row.name + " is unavailable in this vault.");
    if (jump.id === row.id || connectionJumpIds(jump).includes(row.id))
      throw Error("A connection cannot use itself as a jump host, directly or indirectly.");
    if (connectionJumpIds(jump).length) throw Error("Choose jump hosts that connect directly. " + jump.name + " uses a jump host.");
    return jump;
  });
}

// The first jump host, for callers that need only to know whether there is one.
function connectionJumpHost(row, connections) {
  return connectionJumpChain(row, connections)[0] || null;
}

function validateConnectionJump(row, connections) {
  const chain = connectionJumpChain(row, connections);
  if (chain.length && connections.some(other => other.id !== row.id && connectionJumpIds(other).includes(row.id)))
    throw Error("Other connections use " + row.name + " as a jump host. It must connect directly.");
}

// Primary metadata line for a connection row: user@host[:port] · Identity
function formatConnectionEndpoint(row, user, identity) {
  const endpoint = (user ? user + "@" : "") + row.host + (row.port === 22 ? "" : ":" + row.port);
  return endpoint + (row.identityId ? " · " + (identity?.name || "Identity unavailable") : "");
}

// Secondary topology line: via Proxmox → Internal · tunnel :8080, :5432 +1
function formatConnectionTopology(row, connections = []) {
  const parts = [];
  const jumps = connectionJumpIds(row);
  if (jumps.length) {
    const names = jumps.map(id => connections.find(item => item.id === id)?.name || "Unavailable");
    parts.push("via " + names.join(" → "));
  }
  const forwards = row.forwards || [];
  if (forwards.length) {
    const shown = forwards.slice(0, 3).map(f => ":" + f.localPort).join(", ");
    const extra = forwards.length > 3 ? " +" + (forwards.length - 3) : "";
    parts.push("tunnel " + shown + extra);
  }
  return parts.join(" · ");
}

// Fuzzy match for Quick Open: exact prefix > word boundary > substring > ordered subsequence.
function fuzzyMatch(query, text) {
  const q = String(query || "").trim().toLowerCase();
  const t = String(text || "").toLowerCase();
  if (!q) return { score: 0 };
  if (!t) return null;
  if (t === q) return { score: 1000 };
  if (t.startsWith(q)) return { score: 800 - (t.length - q.length) };
  const sub = t.indexOf(q);
  if (sub >= 0) {
    const boundary = sub === 0 || /[\s._/@:-]/.test(t[sub - 1]);
    return { score: (boundary ? 650 : 500) - sub };
  }
  let qi = 0, score = 200, streak = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      streak++;
      score += streak * 8 + (ti === 0 || /[\s._/@:-]/.test(t[ti - 1]) ? 15 : 0);
      qi++;
    } else {
      streak = 0;
      score -= 1;
    }
  }
  return qi === q.length ? { score } : null;
}

function recordRecentList(list = [], item, limit = 5) {
  if (!item?.id) return list.slice(0, limit);
  const key = (item.repo || "") + ":" + item.id;
  const filtered = list.filter(entry => entry && ((entry.repo || "") + ":" + entry.id) !== key);
  return [{ repo: item.repo || "", id: item.id, at: item.at || Date.now() }, ...filtered].slice(0, limit);
}

function repoName(value) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)?([\w-]+)\/([\w.-]+?)\/?$/i.exec(value.trim());
  if (!match) throw Error("Enter a GitHub repository URL or owner/repository.");
  const name = match[2].replace(/\.git$/i, "");
  if (!name || name === "." || name === "..") throw Error("Enter a valid repository name.");
  return (match[1] + "/" + name).toLowerCase();
}

function validateMobile(doc) {
  if (doc?.version !== 1 || !Array.isArray(doc.connections)) throw Error("The Hopline sync file has an unsupported format.");
  const seen = new Set();
  return doc.connections.map(raw => {
    if (!raw || typeof raw.id !== "string" || !/^[a-z0-9-]{1,80}$/i.test(raw.id) || seen.has(raw.id))
      throw Error("The Hopline sync file contains an invalid or repeated connection ID.");
    seen.add(raw.id);
    return profile(raw);
  });
}

function mergeProfiles(base, local, remote, same = sameVaultRecord) {
  const [b, l, r] = [base, local, remote].map(list => new Map(list.map(row => [row.id, row])));
  const merged = [];
  const conflicts = [];
  for (const id of new Set([...l.keys(), ...r.keys(), ...b.keys()])) {
    const previous = b.get(id), here = l.get(id), there = r.get(id);
    if (!same(here, there) && !same(here, previous) && !same(there, previous)) {
      conflicts.push({ id, name: (here || there || previous).name, remote: there });
      continue;
    }
    const row = same(here, previous) ? there : here;
    if (row) merged.push(row);
  }
  return { merged, conflicts };
}

const sameVaultRecord = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function relayRecordPath(kind, id) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", identityEncoder.encode(id)));
  return kind + "/" + Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("") + ".json";
}

async function relayTrashPath(kind, id) {
  return "trash/" + await relayRecordPath(kind, id);
}

function validateVaultIdentity(row) {
  if (!row || typeof row.id !== "string" || !identityIdPattern.test(row.id) ||
      ["name", "user", "password", "key"].some(field => typeof row[field] !== "string") ||
      row.password.length > 1024 || row.key.length > 65536)
    throw Error("The Hopline vault contains an invalid identity.");
  return { id: row.id, name: identityName(row.name), user: identityUser(row.user), password: row.password, key: row.key };
}

function validateVaultSnippet(row) {
  const name = typeof row?.name === "string" ? row.name.trim() : "";
  if (!row || typeof row.id !== "string" || !identityIdPattern.test(row.id) ||
      !name || name.length > 120 || typeof row.script !== "string" || !row.script.trim() || row.script.length > 10000)
    throw Error("A snippet needs a title up to 120 characters and a script up to 10,000 characters.");
  return { id: row.id, script: row.script, name };
}

const vaultRecordReaders = { connections: profile, identities: validateVaultIdentity, snippets: validateVaultSnippet };

function validateTrashEntry(raw) {
  const kind = raw?.kind;
  if (!raw || !Object.hasOwn(vaultRecordReaders, kind) || typeof raw.id !== "string" || !identityIdPattern.test(raw.id) ||
      typeof raw.deletedAt !== "number" || !Number.isFinite(raw.deletedAt))
    throw Error("The Hopline vault contains an invalid trashed entry.");
  const entry = vaultRecordReaders[kind](raw.entry);
  if (entry.id !== raw.id) throw Error("The Hopline vault contains a mismatched trashed entry.");
  const deletedBy = typeof raw.deletedBy === "string" ? raw.deletedBy.trim().slice(0, 40) : "";
  return { id: raw.id, kind, deletedAt: raw.deletedAt, deletedBy, entry };
}

function remoteVaultCipher(key) {
  return {
    seal: (context, details) => encryptIdentity(key, JSON.stringify(details), identityEncoder.encode(context)),
    async open(context, ciphertext) {
      try { return JSON.parse(await decryptIdentity(key, ciphertext, identityEncoder.encode(context))); }
      catch { throw Error("Hopline could not unlock the vault file. Check your Hopline vault key."); }
    }
  };
}

function base64(text) {
  return btoa(Array.from(new TextEncoder().encode(text), n => String.fromCharCode(n)).join(""));
}
function decodeText(file) {
  if (file.encoding !== "base64") throw Error("A vault file is too large or has an unsupported encoding.");
  return new TextDecoder().decode(Uint8Array.from(atob(file.content), char => char.charCodeAt(0)));
}
const decodeFile = file => JSON.parse(decodeText(file));

function github(repository, token, request = globalThis.fetch, signal) {
  const root = "https://api.github.com/repos/" + repository;
  async function api(path, options = {}) {
    const timeout = AbortSignal.timeout(25000);
    const response = await request(root + path, {
      method: options.method || "GET",
      headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28", ...(options.body ? { "Content-Type": "application/json" } : {}) },
      body: options.body && JSON.stringify(options.body), redirect: "error", cache: "no-store",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    if (response.status === 404 && options.optional) return null;
    if (response.status === 409 && options.emptyRepository) {
      const error = await response.json().catch(() => null);
      if (error?.message === "Git Repository is empty.") return null;
    }
    if (!response.ok) {
      const explanation = {
        401: "GitHub rejected the token.", 403: "GitHub denied access. Check the token’s repository permissions or try again later.",
        404: options.notFound || "GitHub could not find the requested repository data.",
        409: "GitHub reports a repository conflict. Sync again.",
        422: "GitHub rejected the update. Sync again and check the branch’s write permissions."
      };
      throw Error(explanation[response.status] || "GitHub returned HTTP " + response.status + ".");
    }
    return response.json();
  }

  async function settings() {
    const repo = await api("", {
      notFound: "GitHub could not open the repository " + repository +
        ". Check the spelling and that the token is approved for this repository."
    });
    if (!repo.private) throw Error("Choose a private repository to sync the vault.");
    return repo.default_branch;
  }

  async function readBlob(entry) {
    // Use the file ID from the same tree that listed the file.
    if (entry.size > 1024 * 1024) throw Error("A vault file is too large to read.");
    return api("/git/blobs/" + encodeURIComponent(entry.sha), {
      notFound: "GitHub listed the vault file “" + entry.path + "” but could not return it. Sync again."
    });
  }

  async function readTree(treeSha, fallbackBranch) {
    if (!treeSha || treeSha === EMPTY_GIT_TREE_SHA) return { tracked: new Map(), occupied: new Set() };
    let index = await api("/git/trees/" + encodeURIComponent(treeSha) + "?recursive=1", { optional: true });
    if (!index && fallbackBranch) {
      index = await api("/git/trees/" + encodeURIComponent(fallbackBranch) + "?recursive=1", {
        notFound: "GitHub could not list the default branch’s files. Check that the token has Contents read access and try again."
      });
      if (index.sha !== treeSha) throw Error("The default branch changed while Hopline was reading it. Try again.");
    }
    if (!index) throw Error("GitHub could not read the repository tree.");
    if (index.truncated) throw Error("The repository is too large to read the connection vault in one pass.");
    const tracked = new Map(index.tree.filter(item => item.type === "blob" && item.mode === "100644")
      .map(item => [item.path, item]));
    return { tracked, occupied: new Set(index.tree.map(item => item.path)) };
  }

  async function head(branch) {
    const branchPath = encodeURIComponent(branch);
    const branchInfo = await api("/branches/" + branchPath, { optional: true, emptyRepository: true });
    if (!branchInfo) {
      const branches = await api("/branches?per_page=1", {
        emptyRepository: true,
        notFound: "GitHub could open the repository but could not list its branches. Give the token Contents read access."
      });
      if (!branches?.length) return { tracked: new Map(), occupied: new Set() };
      throw Error("GitHub could not read the default branch “" + branch + "”. Check the branch in GitHub and try again.");
    }
    const { commit } = branchInfo;
    const treeSha = commit.commit.tree.sha;
    // GitHub can return 404 for Git's empty tree even when the branch has a commit.
    if (treeSha === EMPTY_GIT_TREE_SHA) return { commit, tracked: new Map(), occupied: new Set() };
    const { tracked, occupied } = await readTree(treeSha, branch);
    return { commit, treeSha, tracked, occupied };
  }

  async function readFiles(paths, tracked, visit) {
    for (let start = 0; start < paths.length; start += 6) {
      await Promise.all(paths.slice(start, start + 6).map(async path => {
        const file = await readBlob(tracked.get(path));
        await visit(path, decodeFile(file));
      }));
    }
  }

  async function ciphertextHash(ciphertext) {
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", identityEncoder.encode(String(ciphertext || ""))));
    return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  }

  async function readManifestFromTree(tracked, key) {
    const vaultPath = tracked.has(LEGACY_VAULT_PATH) ? LEGACY_VAULT_PATH : VAULT_PATH;
    if (!tracked.has(vaultPath)) return null;
    if (!key) throw Error("Paste the Hopline vault key from your other device to unlock this repository.");
    const { open } = remoteVaultCipher(key);
    const manifest = decodeFile(await readBlob(tracked.get(vaultPath)));
    if (typeof manifest?.version === "number" && manifest.version > 2) {
      throw Error("This Hopline vault was written by a newer version of Hopline. Update Hopline on this device to sync.");
    }
    if (manifest?.version !== 1 && manifest?.version !== 2) {
      throw Error("The Hopline vault has an unsupported format.");
    }
    const decodedIndex = await open(vaultPath, manifest.ciphertext);
    let paths, expectedHashes = null;
    if (manifest.version === 2) {
      if (decodedIndex && typeof decodedIndex === "object" && Array.isArray(decodedIndex.paths) &&
          decodedIndex.hashes && typeof decodedIndex.hashes === "object" && !Array.isArray(decodedIndex.hashes)) {
        paths = decodedIndex.paths;
        expectedHashes = decodedIndex.hashes;
      } else {
        throw Error("The Hopline vault index is invalid.");
      }
    } else if (Array.isArray(decodedIndex)) {
      // Backward-compatible read of legacy v1 path-only manifest.
      paths = decodedIndex;
    } else if (decodedIndex && typeof decodedIndex === "object" && Array.isArray(decodedIndex.paths)) {
      // Backward-compatible read of 1.54.0 v1 object manifest.
      paths = decodedIndex.paths;
      if (decodedIndex.hashes && typeof decodedIndex.hashes === "object" && !Array.isArray(decodedIndex.hashes)) {
        expectedHashes = decodedIndex.hashes;
      }
    } else {
      throw Error("The Hopline vault index is invalid.");
    }
    return { vaultPath, version: manifest.version, paths, expectedHashes };
  }

  async function readRemoteVault({ tracked, occupied }, key, { allowLegacy = true, requireHashed = false } = {}) {
    const vaultPath = tracked.has(LEGACY_VAULT_PATH) ? LEGACY_VAULT_PATH : VAULT_PATH;
    if (tracked.has(LEGACY_VAULT_PATH) && occupied.has(VAULT_PATH))
      throw Error("Both vault index paths are in use. Resolve this in GitHub before syncing.");
    if (!tracked.has(vaultPath)) {
      if (tracked.has(MOBILE_PATH)) {
        if (!allowLegacy) {
          throw Error("This repository was downgraded to an older sync file format after an encrypted vault was already synced. Refusing to sync.");
        }
        const mobile = await readRelayVault(decodeFile(await readBlob(tracked.get(MOBILE_PATH))), key);
        return { mobile, relayIdentities: [], snippets: [], trash: [], records: new Map(), hashes: new Map(), vaultPath, present: true, legacy: true, hashedManifest: false };
      }
      return { mobile: [], relayIdentities: [], snippets: [], trash: [], records: new Map(), hashes: new Map(), vaultPath, present: false, legacy: false, hashedManifest: false };
    }
    if (tracked.has(MOBILE_PATH)) throw Error("This repository has both vault formats. Move the older sync file out of the default branch before syncing.");
    const manifestInfo = await readManifestFromTree(tracked, key);
    const { paths, expectedHashes } = manifestInfo;
    if (requireHashed && !expectedHashes) {
      throw Error("This repository was downgraded to an unhashed vault index after a hashed manifest was already synced. Refusing to sync.");
    }
    if (new Set(paths).size !== paths.length ||
        paths.some(path => typeof path !== "string" || !relayRecordPattern.test(path) || !tracked.has(path)))
      throw Error("The Hopline vault index contains a missing or invalid file.");
    const { open } = remoteVaultCipher(key);
    const records = new Map();
    const hashes = new Map();
    await readFiles(paths, tracked, async (path, file) => {
      const digest = await ciphertextHash(file?.ciphertext);
      if (expectedHashes) {
        if (typeof expectedHashes[path] !== "string" || expectedHashes[path] !== digest) {
          throw Error("A vault file does not match the encrypted vault index. It may have been replaced or rolled back on GitHub.");
        }
      }
      const row = await openVaultFile(path, file, open);
      const isTrash = path.startsWith("trash/");
      const expectedPath = isTrash
        ? (typeof row.id === "string" && typeof row.kind === "string" ? await relayTrashPath(row.kind, row.id) : "")
        : (typeof row.id === "string" ? await relayRecordPath(path.split("/")[0], row.id) : "");
      if (expectedPath !== path)
        throw Error("The Hopline vault contains a misplaced file.");
      records.set(path, row);
      hashes.set(path, digest);
    });
    const mobile = validateMobile({ version: 1, connections: paths.filter(path => path.startsWith("connections/"))
      .map(path => records.get(path)) });
    const relayIdentities = paths.filter(path => path.startsWith("identities/")).map(path => validateVaultIdentity(records.get(path)));
    const snippets = paths.filter(path => path.startsWith("snippets/")).map(path => validateVaultSnippet(records.get(path)));
    const trash = paths.filter(path => path.startsWith("trash/")).map(path => validateTrashEntry(records.get(path)));
    return { mobile, relayIdentities, snippets, trash, records, hashes, vaultPath, present: true, legacy: false, hashedManifest: Boolean(expectedHashes) };
  }

  // `present` is false when the repository has no Hopline vault yet (or it was deleted).
  async function snapshot(branch, key, options = {}) {
    const current = await head(branch);
    const { mobile, relayIdentities, snippets, trash, present, legacy, hashedManifest } = await readRemoteVault(current, key, options);
    return { mobile, relayIdentities, snippets, trash, present, legacy, hashedManifest, commitSha: current.commit?.sha || "", treeSha: current.treeSha || "" };
  }

  async function snapshotAt(treeSha, key, options = {}) {
    const { mobile, relayIdentities, snippets, trash, present, legacy, hashedManifest } = await readRemoteVault(await readTree(treeSha), key, { allowLegacy: false, ...options });
    return { mobile, relayIdentities, snippets, trash, present, legacy, hashedManifest };
  }

  async function entryAt(treeSha, path, kind, key) {
    const { tracked } = await readTree(treeSha);
    const entry = tracked.get(path);
    if (!entry) return null;
    const manifestInfo = await readManifestFromTree(tracked, key);
    const file = decodeFile(await readBlob(entry));
    if (manifestInfo?.expectedHashes) {
      const digest = await ciphertextHash(file?.ciphertext);
      if (typeof manifestInfo.expectedHashes[path] !== "string" || manifestInfo.expectedHashes[path] !== digest) {
        throw Error("A vault file does not match the encrypted vault index. It may have been replaced or rolled back on GitHub.");
      }
    }
    const { open } = remoteVaultCipher(key);
    const row = await openVaultFile(path, file, open);
    return vaultRecordReaders[kind](row);
  }

  async function manifestHashes(treeSha, key) {
    if (!treeSha || treeSha === EMPTY_GIT_TREE_SHA) return null;
    const { tracked } = await readTree(treeSha);
    const manifestInfo = await readManifestFromTree(tracked, key);
    return manifestInfo?.expectedHashes || null;
  }

  async function listCommits(branch, { path = "", limit = 25 } = {}) {
    const query = "sha=" + encodeURIComponent(branch) + "&per_page=" + Math.max(1, Math.min(100, limit)) +
      (path ? "&path=" + encodeURIComponent(path) : "");
    const list = await api("/commits?" + query, { optional: true, emptyRepository: true });
    if (!Array.isArray(list)) return [];
    return list.map(item => {
      const msg = item?.commit?.message || "";
      const parsed = typeof parseCommitMessage === "function" ? parseCommitMessage(msg) : { device: "", restoredFrom: "", counts: null };
      const date = item?.commit?.committer?.date || item?.commit?.author?.date || "";
      const author = item?.commit?.author?.name || "";
      return {
        sha: item.sha,
        treeSha: item?.commit?.tree?.sha || "",
        parentSha: item?.parents?.[0]?.sha || "",
        date,
        message: msg,
        device: parsed.device || author || "Unknown device",
        restoredFrom: parsed.restoredFrom || "",
        counts: parsed.counts
      };
    });
  }

  async function readRecordBlob(path, sha, key, expectedHash = "") {
    if (!sha || !relayRecordPattern.test(path)) return null;
    const file = decodeFile(await readBlob({ sha }));
    if (expectedHash) {
      const digest = await ciphertextHash(file?.ciphertext);
      if (digest !== expectedHash) {
        throw Error("A vault file does not match the encrypted vault index. It may have been replaced or rolled back on GitHub.");
      }
    }
    const { open } = remoteVaultCipher(key);
    const row = await openVaultFile(path, file, open);
    if (path.startsWith("trash/")) return validateTrashEntry(row);
    return vaultRecordReaders[path.split("/")[0]](row);
  }

  async function treeBlobs(treeSha) {
    if (!treeSha || treeSha === EMPTY_GIT_TREE_SHA) return new Map();
    const { tracked } = await readTree(treeSha);
    return new Map([...tracked].map(([path, item]) => [path, item.sha]));
  }

  async function push(branch, local, expected, relayKey, saveAccess, { device = "", restoredFrom = "", allowLegacy = true, requireHashed = false } = {}) {
    if (!relayKey) throw Error("Create or enter a Hopline vault key to sync with GitHub.");
    const current = await head(branch);
    const { mobile, relayIdentities, snippets, trash, records, hashes, vaultPath } = await readRemoteVault(current, relayKey, { allowLegacy, requireHashed });
    if (current.occupied.has(vaultPath) && !current.tracked.has(vaultPath))
      throw Error("A file already uses the Hopline vault index path.");
    const expectedTrash = expected.trash ?? trash;
    if (!sameVaultRecord(mobile, expected.connections) || !sameVaultRecord(relayIdentities, expected.identities) ||
        !sameVaultRecord(snippets, expected.snippets) || !sameVaultRecord(trash, expectedTrash))
      // Another device wrote in between: Sync reads GitHub again and merges once more.
      throw Object.assign(Error("GitHub changed during sync. Sync again."), { code: "remote-changed" });
    const { seal } = remoteVaultCipher(relayKey);
    const index = async (paths, recordHashes) => JSON.stringify({
      version: 2, ciphertext: await seal(vaultPath, { paths, hashes: recordHashes })
    }) + "\n";
    const wanted = new Map();
    const wantedHashes = {};
    const tree = [];
    let added = 0, changed = 0, deleted = 0;
    for (const kind of ["connections", "identities", "snippets"]) {
      for (const row of local[kind] || []) {
        const path = await relayRecordPath(kind, row.id);
        wanted.set(path, row);
        if (!records.has(path) && current.occupied.has(path)) throw Error("A file already uses a Hopline vault path.");
        const previous = records.get(path);
        const canonical = previous && vaultRecordReaders[kind](previous);
        if (!previous) {
          added++;
          const sealed = await sealVaultFile(path, row, seal);
          wantedHashes[path] = await ciphertextHash(sealed.ciphertext);
          tree.push({ path, content: JSON.stringify(sealed) + "\n" });
        } else if (!sameVaultRecord(canonical, row)) {
          changed++;
          const sealed = await sealVaultFile(path, row, seal);
          wantedHashes[path] = await ciphertextHash(sealed.ciphertext);
          tree.push({ path, content: JSON.stringify(sealed) + "\n" });
        } else {
          wantedHashes[path] = hashes.get(path);
        }
      }
    }
    const localTrash = local.trash ?? trash;
    for (const item of localTrash) {
      const canonicalItem = validateTrashEntry(item);
      const path = await relayTrashPath(canonicalItem.kind, canonicalItem.id);
      wanted.set(path, canonicalItem);
      if (!records.has(path) && current.occupied.has(path)) throw Error("A file already uses a Hopline vault path.");
      const previous = records.get(path);
      const canonicalPrev = previous && validateTrashEntry(previous);
      if (!sameVaultRecord(canonicalPrev, canonicalItem)) {
        const sealed = await sealVaultFile(path, { ...canonicalItem, name: canonicalItem.entry.name }, seal);
        wantedHashes[path] = await ciphertextHash(sealed.ciphertext);
        tree.push({ path, content: JSON.stringify(sealed) + "\n" });
      } else {
        wantedHashes[path] = hashes.get(path);
      }
    }
    for (const path of records.keys()) {
      if (!wanted.has(path)) {
        if (!path.startsWith("trash/")) deleted++;
        tree.push({ path, sha: null });
      }
    }
    if (current.tracked.has(MOBILE_PATH)) tree.push({ path: MOBILE_PATH, sha: null });
    if (current.occupied.has(".hopline-init")) tree.push({ path: ".hopline-init", sha: null });
    if (!tree.length && current.tracked.has(vaultPath) &&
        sameVaultRecord(mobile, local.connections) && sameVaultRecord(relayIdentities, local.identities) &&
        sameVaultRecord(snippets, local.snippets) && sameVaultRecord(trash, localTrash)) return false;

    const message = typeof formatCommitMessage === "function" && (device || restoredFrom)
      ? formatCommitMessage({ device, added, changed, deleted, restoredFrom })
      : "Sync Hopline vault";
    const manifest = await index([...wanted.keys()], wantedHashes);
    let parentSha = current.commit?.sha;
    let baseTree = current.treeSha;
    if (!parentSha) {
      // Let GitHub create the default branch with the first commit. When the vault has entries,
      // bootstrap with a non-manifest placeholder (.hopline-init) and remove it atomically in the
      // tree commit so an interrupted push or concurrent sync never sees an empty hopline-vault.json.
      await saveAccess();
      if (!tree.length) {
        await api("/contents/" + vaultPath, {
          method: "PUT", body: { message, content: base64(manifest) },
          notFound: "GitHub could not create the first vault file. Give the token Contents read and write access."
        });
        return true;
      }
      const created = await api("/contents/.hopline-init", {
        method: "PUT", body: { message: "Initialize Hopline vault", content: base64("Hopline vault bootstrap\n") },
        notFound: "GitHub could not initialize the repository. Give the token Contents read and write access."
      });
      parentSha = created.commit.sha;
      baseTree = created.commit.tree.sha;
      tree.push({ path: ".hopline-init", sha: null });
    }
    tree.push({ path: vaultPath, content: manifest });
    const nextTree = await api("/git/trees", {
      method: "POST", body: {
        base_tree: baseTree, tree: tree.map(entry => ({ mode: "100644", type: "blob", ...entry }))
      },
      notFound: "GitHub could not prepare the vault changes. Check that the token has Contents read and write access."
    });
    const commit = await api("/git/commits", {
      method: "POST", body: { message, tree: nextTree.sha, parents: [parentSha] },
      notFound: "GitHub could not save the vault changes. Check that the token has Contents read and write access."
    });
    await saveAccess();
    await api("/git/refs/heads/" + branch.split("/").map(encodeURIComponent).join("/"), {
      method: "PATCH", body: { sha: commit.sha, force: false },
      notFound: "GitHub could not update the default branch “" + branch + "”. Sync again and check the token’s Contents write access."
    }).catch(error => {
      // Not a fast-forward: another device's commit landed first.
      if (/rejected the update/.test(error.message)) error.code = "remote-changed";
      throw error;
    });
    return true;
  }
  return { settings, snapshot, snapshotAt, entryAt, readRecordBlob, manifestHashes, listCommits, treeBlobs, push };
}

if (typeof module !== "undefined") module.exports = { profile, repoName, validateMobile, mergeProfiles, github,
  connectionJumpIds, connectionJumpChain, relayRecordPath, relayTrashPath, validateTrashEntry,
  formatConnectionEndpoint, formatConnectionTopology, fuzzyMatch, recordRecentList };
