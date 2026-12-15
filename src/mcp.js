"use strict";

const mcpVersions = ["2025-03-26", "2025-06-18", "2025-11-25"];
const defaultMcpPort = 8765;
const mcpTokenKey = "mcp-access-token";
const mcpEnabledKey = "mcp-enabled";
const mcpRepository = { type: "string", maxLength: 300,
  description: "Saved GitHub repository from list_repositories. Omit for the active workspace. Use an empty string for the device workspace." };
const mcpName = { type: "string", minLength: 1, maxLength: 90 };
const mcpId = { type: "string", minLength: 1, maxLength: 90 };
const mcpUser = { type: "string", maxLength: 64 };
const mcpIdentityFields = {
  name: mcpName, user: mcpUser,
  password: { type: "string", maxLength: 1024, description: "SSH password. Use an empty string to clear it." },
  key: { type: "string", maxLength: 65536, description: "OpenSSH private key. Use an empty string to clear it." }
};
const mcpConnectionFields = {
  name: mcpName, host: { type: "string", minLength: 1, maxLength: 253 }, user: mcpUser,
  port: { type: "integer", minimum: 1, maximum: 65535 },
  jumpHostId: { ...mcpId, minLength: 0, maxLength: 80,
    description: "Saved connection ID in this vault. Use an empty string to connect directly." },
  jumpHostIds: { type: "array", maxItems: 4, items: { ...mcpId, maxLength: 80 },
    description: "Jump hosts in order, nearest first: saved connection IDs in this vault that connect directly. Use an empty list to connect directly. Use either jumpHostId or jumpHostIds." },
  forwards: { type: "array", maxItems: 16, description: "Local port forwards (ssh -L). Use an empty list to remove them.",
    items: { type: "object", additionalProperties: false, required: ["localPort", "remoteHost", "remotePort"], properties: {
      localPort: { type: "integer", minimum: 1024, maximum: 65535 }, remoteHost: { type: "string", minLength: 1, maxLength: 253 },
      remotePort: { type: "integer", minimum: 1, maximum: 65535 } } } },
  identityId: { ...mcpId, minLength: 0, description: "Saved identity ID or unique name. Use an empty string to remove the link." },
  identityName: { ...mcpName, description: "Unique saved identity name, matched without regard to case. Use either identityName or identityId." }
};

function mcpTool(name, description, properties = {}, required = []) {
  return { name, description, inputSchema: { type: "object", additionalProperties: false, required, properties } };
}
const mcpTools = [
  mcpTool("list_repositories", "List saved GitHub repositories and identify the active workspace."),
  mcpTool("list_connections", "List saved SSH connection profiles in a workspace.", {
    repository: mcpRepository,
    offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 0 },
    limit: { type: "integer", minimum: 1, maximum: 100, default: 50 }
  }),
  mcpTool("list_identities", "List the IDs, names, and SSH usernames of identities visible in a workspace.", {
    repository: mcpRepository
  }),
  mcpTool("add_identity", "Save an SSH identity in the selected vault. Returns its ID for add_connection.",
    { ...mcpIdentityFields, repository: mcpRepository }, ["name"]),
  mcpTool("edit_identity", "Update an identity in the selected vault by ID from list_identities. Omitted fields keep their current values.",
    { repository: mcpRepository, id: mcpId, ...mcpIdentityFields }, ["id"]),
  mcpTool("add_connection", "Save an SSH connection profile in a workspace. The default port is 22.",
    { repository: mcpRepository, ...mcpConnectionFields }, ["name", "host"]),
  mcpTool("edit_connection", "Update a connection by ID from list_connections. Omitted fields keep their current values.",
    { repository: mcpRepository, id: mcpId, ...mcpConnectionFields }, ["id"]),
  mcpTool("sync", "Sync a saved private GitHub vault: read GitHub, merge field by field, save on this device, and write the result back. " +
    "Entries changed differently on two devices are both kept (this device's as a conflict copy); nothing is discarded.",
    { repository: mcpRepository, includeLinkedDeviceIdentities: { type: "boolean",
      description: "Also sync this vault's device-only identities linked to synced connections, including their encrypted SSH credentials." } })
];
let mcpSession;

function resolveMcpRepository(repository = data.repo) {
  if (repository === "" || Object.hasOwn(data.workspaces, repository)) return repository;
  const repo = repoName(repository);
  if (!Object.hasOwn(data.workspaces, repo))
    throw Error("Set up this repository in Hopline first. Use list_repositories to see available repositories.");
  return repo;
}

function resolveMcpIdentity({ identityId, identityName }, repo) {
  if (identityId !== undefined && identityName !== undefined) throw Error("Use either identityId or identityName.");
  const reference = identityId ?? identityName;
  if (!reference) return reference;
  if (identityId && identityFor({ identityId }, repo)) return identityId;
  const name = reference.trim().toLowerCase();
  const matches = allIdentities(repo).filter(identity => identity.name.toLowerCase() === name);
  if (matches.length === 1) return matches[0].id;
  if (matches.length > 1) throw Error("Multiple saved identities have that name. Use list_identities to choose an identity ID.");
  throw Error("The specified identity is unavailable in this workspace. Use list_identities to see saved identities.");
}

function checkMcpWrite() {
  if (busy || vaultSwitching || syncApplying || (typeof syncRunning !== "undefined" && syncRunning) ||
      (typeof deviceProtectionChanging !== "undefined" && deviceProtectionChanging) ||
      (typeof deviceLocking !== "undefined" && deviceLocking))
    throw Error("Wait for GitHub sync, device key update, or the vault switch to finish, then try again.");
  if (backupRunning || $("editor")?.open || $("identity-editor")?.open || $("snippet-editor")?.open ||
      $("install-key-dialog")?.open || $("ssh-import-dialog")?.open || $("device-key-dialog")?.open ||
      $("resync-warning")?.open || $("remove-vault-warning")?.open || $("confirm-dialog")?.open)
    throw Error("Finish the open Hopline edit, backup, or confirmation before making changes.");
}

async function updateMcpIdentity(previous, args) {
  const { id } = previous;
  const identity = { ...previous, name: args.name === undefined ? previous.name : identityName(args.name),
    user: args.user === undefined ? previous.user : identityUser(args.user) };
  if (Object.hasOwn(args, "password") || Object.hasOwn(args, "key")) {
    const retained = Object.hasOwn(args, "password") && Object.hasOwn(args, "key") ? {} : await readIdentity(previous);
    Object.assign(identity, await prepareIdentityCredentials(id, { ...retained, ...args }));
  }
  return identity;
}

async function syncMcpRepository(repo, session, deadline, checkAccess, includeLinked) {
  if (!repo) throw Error("Choose a saved GitHub repository from list_repositories.");
  if (!syncReady(repo)) throw Error("Finish setting up " + repo + " in Hopline (token and vault key), then try again.");
  const remaining = Math.max(1, Math.min(60000, deadline - Date.now() - 500));
  const requestSignal = AbortSignal.any([session.controller.signal, AbortSignal.timeout(remaining)]);
  try {
    const result = await syncNow(repo, { manual: true, includeLinked: Boolean(includeLinked), requestSignal });
    checkAccess();
    toast("AI agent synced " + repo + " with GitHub.");
    const names = list => list.map(({ kind, name, copyName, deletedOn }) =>
      ({ kind, name, ...(copyName ? { copyName } : {}), ...(deletedOn ? { deletedOn } : {}) }));
    return { repository: repo, pushed: result.pushed, connections: all(repo).length,
      identities: allIdentities(repo).length, snippets: allSnippets(repo).length,
      conflicts: names(result.conflicts), keptEdits: names(result.keptEdits),
      ...(result.omittedIdentities ? { omittedIdentities: result.omittedIdentities } : {}) };
  } catch (error) {
    if (requestSignal.aborted) {
      checkAccess();
      throw Error("GitHub sync took too long. Try again.");
    }
    throw Error(syncErrorMessage(error));
  }
}

function validMcpValue(rule, value) {
  if (rule.type === "boolean") return typeof value === "boolean";
  if (rule.type === "integer") return Number.isInteger(value) && value >= rule.minimum && value <= rule.maximum;
  if (rule.type === "string") return typeof value === "string" && value.length >= (rule.minLength || 0) && value.length <= rule.maxLength;
  if (rule.type === "array") {
    if (!Array.isArray(value) || (rule.maxItems !== undefined && value.length > rule.maxItems)) return false;
    return value.every(item => validMcpValue(rule.items, item));
  }
  if (rule.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const req = rule.required || [];
    if (!req.every(k => Object.hasOwn(value, k))) return false;
    for (const [k, v] of Object.entries(value)) {
      if (rule.additionalProperties === false && !Object.hasOwn(rule.properties || {}, k)) return false;
      if (rule.properties?.[k] && !validMcpValue(rule.properties[k], v)) return false;
    }
    return true;
  }
  return false;
}

async function callMcpTool(params, session, deadline) {
  if (!await vaultReady) throw Error("Hopline could not open the local vault.");
  const tool = mcpTools.find(tool => tool.name === params?.name);
  const args = params?.arguments ?? {};
  if (!tool || typeof args !== "object" || Array.isArray(args)) throw Error("Choose a Hopline tool with valid arguments.");
  const { required, properties } = tool.inputSchema;
  if (!required.every(key => Object.hasOwn(args, key))) throw Error("A required field is missing.");
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) throw Error("The tool received an unknown field.");
    if (!validMcpValue(properties[key], value)) throw Error("A tool field has an invalid value.");
  }
  const checkAccess = () => {
    if (mcpSession !== session || Date.now() >= deadline) throw Error("MCP access has ended. Reconnect and try again.");
  };
  checkAccess();
  if (tool.name === "list_repositories") {
    return { activeRepository: data.repo, repositories: Object.keys(data.workspaces).sort() };
  }
  const repo = resolveMcpRepository(args.repository);
  switch (tool.name) {
    case "list_identities":
      return { identities: allIdentities(repo).map(({ id, name, user }) => ({ id, name, user })) };
    case "list_connections": {
      const { offset = 0, limit = 50 } = args;
      const rows = all(repo);
      const page = rows.slice(offset, offset + limit);
      return { repository: repo, connections: page.map(row => {
        const { id, name, host, user, port, identityId, forwards, needsReview } = row;
        return { id, name, host, user, port, identityId, jumpHostIds: connectionJumpIds(row), forwards: forwards || [],
          needsReview: Boolean(needsReview) };
      }),
        ...(offset + limit < rows.length ? { nextOffset: offset + limit } : {}) };
    }
  }
  checkMcpWrite();
  switch (tool.name) {
    case "sync": return syncMcpRepository(repo, session, deadline, checkAccess, args.includeLinkedDeviceIdentities);
    case "add_identity": {
      const identity = await prepareIdentity(crypto.randomUUID(), args.name, args.user || "", args);
      checkAccess();
      checkMcpWrite();
      if (repo && !Object.hasOwn(data.workspaces, repo)) throw Error("Choose a saved vault.");
      if (repo) identity.relay = true;
      await saveIdentity(identity, repo);
      render();
      toast("AI agent added an identity.");
      return { id: identity.id, name: identity.name };
    }
    case "edit_identity": {
      const previous = identityFor({ identityId: args.id }, repo);
      if (!previous) throw Error("Choose an identity ID from list_identities for this workspace.");
      const stored = repo ? workspace(repo) : data.localIdentities;
      const storedScratch = repo ? null : data.scratch;
      const identity = await updateMcpIdentity(previous, args);
      checkAccess();
      checkMcpWrite();
      if (repo ? stored !== workspace(repo) : (stored !== data.localIdentities || storedScratch !== data.scratch))
        throw Error("The identity workspace changed. List identities and try again.");
      const userChanged = (identity.user || "") !== (previous.user || "");
      if (userChanged) {
        const quarantine = rows => rows.map(conn => {
          if (conn.identityId !== identity.id) return conn;
          const { offerSudoPassword: _drop, ...keptConn } = conn;
          return { ...keptConn, needsReview: true };
        });
        if (repo) {
          const state = workspace(repo);
          const field = identity.deviceOnly ? "deviceIdentities" : "relayIdentities";
          const identities = state[field] || [];
          const updatedIdentities = identities.some(item => item.id === identity.id)
            ? identities.map(item => item.id === identity.id ? identity : item) : [...identities, identity];
          await setWorkspace({ ...state, [field]: updatedIdentities, local: quarantine(state.local || []) }, repo);
        } else {
          const identities = data.localIdentities || [];
          const updatedIdentities = identities.some(item => item.id === identity.id)
            ? identities.map(item => item.id === identity.id ? identity : item) : [...identities, identity];
          await updateData({ ...data, localIdentities: updatedIdentities, scratch: quarantine(data.scratch || []) });
        }
      } else {
        await saveIdentity(identity, repo);
      }
      render();
      toast("AI agent edited an identity.");
      return { id: identity.id, name: identity.name };
    }
    case "add_connection":
    case "edit_connection": {
      const previous = args.id === undefined ? undefined : all(repo).find(row => row.id === args.id);
      if (args.id !== undefined && !previous) throw Error("Choose a connection ID from list_connections for this workspace.");
      const identityId = resolveMcpIdentity(args, repo) ?? previous?.identityId;
      if (args.jumpHostId !== undefined && args.jumpHostIds !== undefined) throw Error("Use either jumpHostId or jumpHostIds.");
      const { repository, identityName, jumpHostId, jumpHostIds, ...fields } = args;
      const prevJumps = connectionJumpIds(previous);
      const jumps = jumpHostIds ?? (jumpHostId === undefined ? prevJumps : jumpHostId ? [jumpHostId] : []);
      const { jumpHostId: oldJump, jumpHostIds: oldJumps, offerSudoPassword: oldSudo, ...kept } = previous || {};
      const endpointChanged = Boolean(previous) && (
        (args.host !== undefined && args.host.trim() !== previous.host) ||
        (args.port !== undefined && Number(args.port) !== Number(previous.port || 22)) ||
        (args.user !== undefined && args.user.trim() !== (previous.user || "")) ||
        JSON.stringify(jumps) !== JSON.stringify(prevJumps) ||
        (identityId || "") !== (previous.identityId || "")
      );
      const needsReview = Boolean(previous?.needsReview || endpointChanged);
      const offerSudoPassword = endpointChanged ? undefined : oldSudo;
      const row = profile({
        ...kept, ...fields, jumpHostIds: jumps, id: previous?.id || crypto.randomUUID(), identityId,
        ...(offerSudoPassword === true ? { offerSudoPassword: true } : {}),
        ...(needsReview ? { needsReview: true } : {})
      });
      await saveConnection(row, previous, repo);
      render();
      toast(previous ? "AI agent edited a connection." : "AI agent added a connection.");
      return { id: row.id, name: row.name };
    }
  }
}

async function receiveMcp(body, session, deadline) {
  let message, id = null;
  const failure = (code, message) => [200, { jsonrpc: "2.0", id, error: { code, message } }];
  const success = result => [200, { jsonrpc: "2.0", id, result }];
  try { message = JSON.parse(body); }
  catch { return failure(-32700, "Parse error"); }
  if (!message || Array.isArray(message) || message.jsonrpc !== "2.0") return failure(-32600, "Invalid request");
  const hasId = Object.hasOwn(message, "id");
  if (!hasId && (typeof message.method === "string" || Object.hasOwn(message, "result") || Object.hasOwn(message, "error")))
    return [202, null];
  if (typeof message.id !== "string" && !Number.isSafeInteger(message.id))
    return failure(-32600, "Invalid request ID");
  id = message.id;
  switch (message.method) {
    case "initialize": {
      const requested = message.params?.protocolVersion;
      if (typeof requested !== "string") return failure(-32602, "A protocol version is required");
      return success({
        protocolVersion: mcpVersions.includes(requested) ? requested : mcpVersions.at(-1),
        capabilities: { tools: {} },
        serverInfo: { name: "hopline", version: hoplineVersion }
      });
    }
    case "ping": return success({});
    case "tools/list": return success({ tools: mcpTools });
    case "tools/call": {
      try {
        const result = await callMcpTool(message.params, session, deadline);
        return success({ content: [{ type: "text", text: JSON.stringify(result) }] });
      } catch (error) {
        return success({ isError: true, content: [{ type: "text", text: error.message || "Hopline could not complete the operation." }] });
      }
    }
    default:
      // This stateless server never sends its own requests.
      if (message.result || message.error) return [202, null];
      return failure(-32601, "Method not found");
  }
}

async function stopMcp() {
  mcpSession?.controller.abort();
  mcpSession = undefined;
  $("mcp-details").hidden = true;
  $("mcp-token").value = $("mcp-url").value = "";
  $("mcp-toggle").textContent = "Enable MCP";
  await platform.mcpStop();
}

function setMcpPortLocked(locked) {
  $("mcp-port").disabled = $("mcp-port-save").disabled = locked;
}

function validMcpPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function saveMcpPort() {
  const value = $("mcp-port").value.trim();
  const port = Number(value);
  if (!/^\d+$/.test(value) || !validMcpPort(port))
    throw Error("Enter an MCP port from 1 to 65535.");
  if (typeof recordSettingsSnapshot === "function" && read("mcp-port", defaultMcpPort) !== port) recordSettingsSnapshot();
  save("mcp-port", port);
  $("mcp-port").value = String(port);
  if (typeof renderSettingsHistory === "function") renderSettingsHistory();
  return port;
}

const savedMcpPort = read("mcp-port", defaultMcpPort);
const initialMcpPort = validMcpPort(savedMcpPort) ? savedMcpPort : defaultMcpPort;
$("mcp-port").value = String(initialMcpPort);
$("mcp-port-form").onsubmit = event => {
  event.preventDefault();
  if ($("mcp-port").disabled) return;
  try {
    saveMcpPort();
    signal("mcp-status", "MCP port saved on this device.");
  } catch (error) { signal("mcp-status", error.message, "error"); }
};

$("mcp-settings").hidden = !platform.capabilities.mcp;
$("mcp-android-help").hidden = !platform.capabilities.mcpPortForwarding;
async function startMcp(port, savedToken) {
  let token;
  if (savedToken !== null) {
    try {
      token = await readDeviceSecret(mcpTokenKey, savedToken);
      if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw Error();
    } catch {
      throw Error("Hopline could not open the saved MCP token. Revoke it, then enable MCP to create a new one.");
    }
  } else {
    token = createRelayVaultKey().slice("hopline-v1-".length);
    save(mcpTokenKey, await sealDeviceSecret(mcpTokenKey, token));
  }

  const session = { token, port, controller: new AbortController() };
  let url;
  try {
    url = await platform.mcpStart(token, port);
  } catch (error) {
    if (savedToken === null) localStorage.removeItem(mcpTokenKey);
    throw error;
  }
  if (typeof deviceLocking !== "undefined" && deviceLocking) {
    await platform.mcpStop();
    return;
  }
  mcpSession = session;
  $("mcp-url").value = url;
  $("mcp-token").value = token;
  $("mcp-details").hidden = false;
  $("mcp-toggle").textContent = "Disable MCP";
  platform.mcpServe(session, (body, deadline) => receiveMcp(body, session, deadline), mcpVersions).catch(async () => {
    if (mcpSession !== session) return;
    await updateMcp(async () => {
      await stopMcp().catch(() => {});
      throw Error("MCP access stopped. Enable it to reconnect.");
    });
  });
}

async function updateMcp(action) {
  const button = $("mcp-toggle");
  const revoke = $("mcp-token-revoke");
  button.disabled = revoke.disabled = true;
  setMcpPortLocked(true);
  signal("mcp-status", "");
  try { await action(); }
  catch (error) { signal("mcp-status", error.message, "error"); }
  finally {
    setMcpPortLocked(Boolean(mcpSession));
    button.disabled = false;
    revoke.disabled = false;
    revoke.hidden = read(mcpTokenKey, null) === null;
  }
}

$("mcp-toggle").onclick = () => updateMcp(async () => {
  if (mcpSession) {
    save(mcpEnabledKey, false);
    await stopMcp();
    return;
  }
  if (!platform.capabilities.mcp) throw Error("Open Hopline from the desktop launcher or Android app to enable MCP.");
  await startMcp(saveMcpPort(), read(mcpTokenKey, null));
  save(mcpEnabledKey, true);
});

$("mcp-token-revoke").onclick = async () => {
  if (typeof confirmAction === "function" && !await confirmAction({
    title: "Revoke MCP access token?",
    object: "AI agent access (MCP)",
    description: "Disconnects any AI agent using this token and removes the saved token from this device.",
    action: "Revoke token"
  })) return;
  await updateMcp(async () => {
    localStorage.removeItem(mcpTokenKey);
    save(mcpEnabledKey, false);
    if (platform.capabilities.mcp) await stopMcp();
    signal("mcp-status", "MCP token revoked. Enable MCP to create a new token.");
  });
};

const savedMcpToken = read(mcpTokenKey, null);
$("mcp-token-revoke").hidden = savedMcpToken === null;
if (platform.capabilities.mcp && savedMcpToken !== null && read(mcpEnabledKey, true))
  void vaultReady.then(ok => { if (ok) return updateMcp(() => startMcp(initialMcpPort, savedMcpToken)); });
