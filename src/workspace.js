"use strict";

const backupLimit = 4 * 1024 * 1024;
const backupContexts = new Map([
  ["hopline-workspace", identityEncoder.encode("Hopline workspace backup v1")],
  ["relay-workspace", identityEncoder.encode("Relay workspace backup v1")]
]);
let backupRunning = false;
let backupSelection;

function backupScope(repo) {
  if (busy || vaultSwitching || syncApplying) throw Error("Finish switching vaults or syncing with GitHub first.");
  if (repo && !Object.hasOwn(data.workspaces, repo)) throw Error("Choose a saved vault.");
}

async function addWorkspaceEntries(identities, connections, repo, snippets = []) {
  backupScope(repo);
  if (repo) {
    const state = workspace(repo);
    await setWorkspace({ ...state, local: [...state.local, ...connections], snippets: [...allSnippets(repo), ...snippets],
      relayIdentities: [...(state.relayIdentities || []), ...identities.map(identity => ({ ...identity, relay: true }))] }, repo);
  } else {
    await updateData({ ...data, scratch: [...data.scratch, ...connections], localSnippets: [...allSnippets(""), ...snippets],
      localIdentities: [...data.localIdentities, ...identities] });
  }
  render();
}

async function exportWorkspace(password, repo) {
  if (password.length < 12) throw Error("Choose a backup passphrase with at least 12 characters.");
  const connections = all(repo).map(profile);
  const snippets = allSnippets(repo);
  const rows = allIdentities(repo);
  if (rows.length > 1000 || connections.length > 1000 || snippets.length > 1000)
    throw Error("This vault has too many entries for one backup.");
  const identities = [];
  for (const identity of rows) identities.push(await portableVaultIdentity(identity));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const contents = JSON.stringify({ connections, identities, snippets });
  if (contents.length > backupLimit * 0.75) throw Error("This vault is too large for one backup.");
  const ciphertext = await encryptIdentity(await passwordEncryptionKey(password, salt), contents, backupContexts.get("hopline-workspace"));
  const output = JSON.stringify({ format: "hopline-workspace", version: 1, salt: deviceKeyBase64(salt), ciphertext });
  if (output.length > backupLimit) throw Error("This vault is too large for one backup.");
  return output;
}

async function importWorkspace(text, password, repo) {
  const envelope = JSON.parse(text);
  const context = backupContexts.get(envelope?.format);
  if (!context || envelope.version !== 1 ||
      typeof envelope.ciphertext !== "string" || typeof envelope.salt !== "string" || envelope.salt.length !== 24)
    throw Error("Choose a Hopline backup.");
  let contents;
  try {
    const salt = identityBytes(envelope.salt);
    if (salt.length !== 16) throw Error();
    contents = await decryptIdentity(await passwordEncryptionKey(password, salt), envelope.ciphertext, context);
  } catch { throw Error("Hopline could not unlock the backup. Check the passphrase and file."); }
  const doc = JSON.parse(contents);
  const snippetRows = doc?.snippets === undefined ? [] : doc.snippets;
  if (!Array.isArray(doc?.connections) || !Array.isArray(doc.identities) ||
      !Array.isArray(snippetRows) || doc.connections.length > 1000 || doc.identities.length > 1000 || snippetRows.length > 1000)
    throw Error("This backup contains an invalid set of vault entries.");
  const ids = new Map();
  const identities = [];
  for (const row of doc.identities) {
    if (!row || typeof row.id !== "string" || !identityIdPattern.test(row.id) || ids.has(row.id) ||
        ["name", "user", "password", "key"].some(field => typeof row[field] !== "string"))
      throw Error("This backup contains an invalid or repeated identity.");
    const id = crypto.randomUUID();
    ids.set(row.id, id);
    identities.push(await prepareIdentity(id, row.name, row.user, row));
  }
  const rows = validateMobile({ version: 1, connections: doc.connections });
  const connectionIds = new Map(rows.map(row => [row.id, crypto.randomUUID()]));
  const connections = rows.map(({ jumpHostId, jumpHostIds, ...row }) => profile({ ...row, id: connectionIds.get(row.id),
    identityId: ids.get(row.identityId),
    jumpHostIds: connectionJumpIds({ jumpHostId, jumpHostIds }).map(id => connectionIds.get(id) || id) }));
  const snippets = snippetRows.map(row => {
    const snippet = validateVaultSnippet(row);
    return { ...snippet, id: crypto.randomUUID() };
  });
  await addWorkspaceEntries(identities, connections, repo, snippets);
  return { connections: connections.length, identities: identities.length, snippets: snippets.length };
}

async function readBackup() {
  if (!platform.capabilities.nativeDocuments) {
    const input = $("backup-file");
    input.value = "";
    const file = await new Promise(resolve => {
      input.onchange = () => resolve(input.files[0]);
      input.oncancel = () => resolve(null);
      input.click();
    });
    input.onchange = input.oncancel = null;
    input.value = "";
    if (!file) return null;
    if (file.size > backupLimit) throw Error("This backup exceeds 4 MB.");
    return { name: file.name, text: await file.text() };
  }
  const uri = await platform.chooseDocument({ closed: false }, false);
  if (!uri) return null;
  const name = platform.documentName(uri);
  const stream = await platform.openDocument(uri, false);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, text = "";
  try {
    for (let bytes; (bytes = await stream.read()) !== null;) {
      size += bytes.length;
      if (size > backupLimit) throw Error("This backup exceeds 4 MB.");
      text += decoder.decode(bytes, { stream: true });
    }
    return { name, text: text + decoder.decode() };
  } finally { await stream.close(); }
}

async function saveBackup(text, repo) {
  const name = repo ? repo.replace("/", "-").slice(0, 160) : "local";
  const backupName = "hopline-" + name + ".hopline-backup";
  if (!platform.capabilities.nativeDocuments) {
    const url = URL.createObjectURL(new Blob([text], { type: "application/octet-stream" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = backupName;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    return true;
  }
  const uri = await platform.chooseDocument({ closed: false }, true, backupName);
  if (!uri) return false;
  const stream = await platform.openDocument(uri, true);
  try {
    for (let offset = 0; offset < text.length; offset += 32768)
      await stream.write(identityEncoder.encode(text.slice(offset, offset + 32768)));
  } finally { await stream.close(); }
  return true;
}

// ---- Local workspace settings history (last 10 versions with Undo) ---------------------------
const settingsHistoryKey = "hopline-settings-history";
const settingsHistoryLimit = 10;

function readLocalSettings() {
  if (typeof localStorage === "undefined") return {};
  return {
    deviceName: localStorage.getItem("hopline-device-name") || "",
    localShell: localStorage.getItem("hopline-local-shell") || "auto",
    mcpPort: typeof read === "function" ? read("mcp-port", 8765) : 8765,
    terminalSuggestions: typeof read === "function" ? read("terminal-suggestions-enabled", true) !== false : true,
    terminalKeys: typeof read === "function" ? read("terminal-keys-visible", false) === true : false,
    fileWrapLines: typeof read === "function" ? read("file-editor-wrap-lines", false) === true : false,
    checkUpdates: typeof read === "function" ? read("hopline-check-updates", true) !== false : true
  };
}

function getSettingsHistory() {
  if (typeof localStorage === "undefined") return [];
  try {
    const parsed = JSON.parse(localStorage.getItem(settingsHistoryKey) || "[]");
    return Array.isArray(parsed) ? parsed.slice(0, settingsHistoryLimit) : [];
  } catch { return []; }
}

function recordSettingsSnapshot() {
  if (typeof localStorage === "undefined" || typeof pushSettingsHistory !== "function") return;
  const next = pushSettingsHistory(getSettingsHistory(), readLocalSettings(), settingsHistoryLimit);
  try { localStorage.setItem(settingsHistoryKey, JSON.stringify(next)); } catch {}
}

function renderSettingsHistory() {
  const button = $("settings-undo");
  const help = $("settings-undo-help");
  if (!button || !help) return;
  const history = getSettingsHistory();
  button.disabled = !history.length;
  help.textContent = history.length
    ? "Hopline keeps the last " + settingsHistoryLimit + " versions of your local workspace settings (" +
      history.length + " saved on this device)."
    : "Hopline keeps the last " + settingsHistoryLimit + " versions of your local workspace settings on this device.";
}

function applyLocalSettings(settings) {
  if (typeof localStorage === "undefined" || !settings) return;
  if (settings.deviceName) localStorage.setItem("hopline-device-name", settings.deviceName);
  else localStorage.removeItem("hopline-device-name");
  if ($("device-name")) $("device-name").value = settings.deviceName || "";

  if (!settings.localShell || settings.localShell === "auto") localStorage.removeItem("hopline-local-shell");
  else localStorage.setItem("hopline-local-shell", settings.localShell);
  if (typeof renderLocalShells === "function") renderLocalShells();

  if (typeof settings.mcpPort === "number" && Number.isInteger(settings.mcpPort) &&
      settings.mcpPort >= 1 && settings.mcpPort <= 65535) {
    if (typeof save === "function") save("mcp-port", settings.mcpPort);
    if ($("mcp-port") && !$("mcp-port").disabled) $("mcp-port").value = String(settings.mcpPort);
  }

  if (typeof settings.terminalSuggestions === "boolean") {
    if (typeof save === "function") save("terminal-suggestions-enabled", settings.terminalSuggestions);
    if (typeof terminalSuggestionsEnabled !== "undefined") {
      terminalSuggestionsEnabled = settings.terminalSuggestions;
      for (const session of terminalSessions) session.suggestions.setEnabled(terminalSuggestionsEnabled);
      if (typeof renderTerminalSuggestionsToggle === "function") renderTerminalSuggestionsToggle();
      if (typeof renderTerminalSuggestions === "function") renderTerminalSuggestions();
      if (typeof fitVisibleTerminals === "function") fitVisibleTerminals();
      else if (typeof terminalSession !== "undefined" && terminalSession) terminalSession.fitTerminal();
    }
  }

  if (typeof settings.terminalKeys === "boolean") {
    if (typeof save === "function") save("terminal-keys-visible", settings.terminalKeys);
    if (typeof terminalKeysVisible !== "undefined" && typeof isTouchDevice === "function" && !isTouchDevice()) {
      terminalKeysVisible = settings.terminalKeys;
      if (typeof renderTerminalFooter === "function") renderTerminalFooter();
      if (typeof fitVisibleTerminals === "function") fitVisibleTerminals();
      else if (typeof terminalSession !== "undefined" && terminalSession) terminalSession.fitTerminal();
    }
  }

  if (typeof settings.fileWrapLines === "boolean") {
    if (typeof save === "function") save("file-editor-wrap-lines", settings.fileWrapLines);
    if (typeof fileWrapLines !== "undefined") {
      fileWrapLines = settings.fileWrapLines;
      if (typeof fileEditorCode !== "undefined") fileEditorCode.setWrapLines(fileWrapLines);
      if ($("file-editor-wrap")) $("file-editor-wrap").setAttribute("aria-pressed", fileWrapLines);
    }
  }

  if (typeof settings.checkUpdates === "boolean") {
    if (typeof save === "function") save("hopline-check-updates", settings.checkUpdates);
    if (typeof renderUpdateStatus === "function") renderUpdateStatus();
  }
}

function undoLocalSetting() {
  const history = getSettingsHistory();
  if (!history.length) return false;
  const [latest, ...rest] = history;
  try { localStorage.setItem(settingsHistoryKey, JSON.stringify(rest)); } catch {}
  applyLocalSettings(latest.settings);
  renderSettingsHistory();
  if (typeof signal === "function")
    signal("settings-undo-status", "Restored previous local settings.", "success");
  return true;
}

if ($("settings-undo")) $("settings-undo").onclick = () => undoLocalSetting();

const appVersionLabel = typeof hoplineVersion === "string" && hoplineVersion ? "Version " + hoplineVersion : "";
if ($("workspace-version")) $("workspace-version").textContent = appVersionLabel;
if ($("about-version")) $("about-version").textContent = appVersionLabel;
if ($("about-open")) $("about-open").onclick = () => {
  if (typeof openDialog === "function") openDialog($("about-dialog"), $("about-close"));
  else $("about-dialog").showModal();
};
if ($("about-close")) $("about-close").onclick = () => $("about-dialog").close();
if ($("settings-check-updates")) {
  $("settings-check-updates").onchange = () => {
    recordSettingsSnapshot();
    const enabled = $("settings-check-updates").checked;
    if (typeof save === "function") save("hopline-check-updates", enabled);
    if (typeof renderUpdateStatus === "function") renderUpdateStatus();
    renderSettingsHistory();
    if (enabled && typeof checkForUpdates === "function") void checkForUpdates({ manual: false });
  };
}
if ($("about-check-updates")) {
  $("about-check-updates").onclick = () => {
    if (typeof checkForUpdates === "function") void checkForUpdates({ manual: true });
  };
}
if (typeof renderUpdateStatus === "function") renderUpdateStatus();
if (typeof vaultReady !== "undefined" && typeof checkForUpdates === "function") {
  vaultReady.then(ready => {
    if (ready && checkUpdatesEnabled()) void checkForUpdates({ manual: false });
  });
}

let activeSettingsSection = "device";
function settingsSectionAvailable(name) {
  if (name === "mcp" && !platform.capabilities.mcp) return false;
  return true;
}
function selectSettingsSection(name = "device") {
  if (!settingsSectionAvailable(name)) name = "device";
  activeSettingsSection = name;
  if (typeof document === "undefined") return;
  for (const button of document.querySelectorAll("[data-settings-tab]")) {
    const available = settingsSectionAvailable(button.dataset.settingsTab);
    button.hidden = !available;
    if (button.dataset.settingsTab === name) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  for (const panel of document.querySelectorAll("[data-settings-panel]")) {
    panel.hidden = panel.dataset.settingsPanel !== name || !settingsSectionAvailable(panel.dataset.settingsPanel);
  }
}
if (typeof document !== "undefined") {
  for (const button of document.querySelectorAll("[data-settings-tab]")) {
    button.onclick = () => selectSettingsSection(button.dataset.settingsTab);
  }
  selectSettingsSection(activeSettingsSection);
}

function syncSettingsTerminalChecks() {
  if ($("settings-terminal-suggestions") && typeof terminalSuggestionsEnabled !== "undefined")
    $("settings-terminal-suggestions").checked = Boolean(terminalSuggestionsEnabled);
  if ($("settings-terminal-keys") && typeof terminalKeysVisible !== "undefined") {
    $("settings-terminal-keys").checked = Boolean(terminalKeysVisible);
    if ($("settings-terminal-keys-row") && typeof isTouchDevice === "function")
      $("settings-terminal-keys-row").hidden = isTouchDevice();
  }
}
if ($("settings-terminal-suggestions")) {
  $("settings-terminal-suggestions").onchange = () => {
    if (typeof terminalSuggestionsEnabled !== "undefined" &&
        $("settings-terminal-suggestions").checked !== terminalSuggestionsEnabled) {
      $("terminal-suggestions-toggle")?.click();
      renderSettingsHistory();
    }
  };
}
if ($("settings-terminal-keys")) {
  $("settings-terminal-keys").onchange = () => {
    if ($("terminal-keys-toggle")) {
      $("terminal-keys-toggle").checked = $("settings-terminal-keys").checked;
      $("terminal-keys-toggle").onchange?.();
      renderSettingsHistory();
    }
  };
}

$("workspace-settings").onclick = () => {
  selectSettingsSection(activeSettingsSection);
  renderSnapshots();
  renderLocalShells();
  renderSettingsHistory();
  syncSettingsTerminalChecks();
  if (typeof renderUpdateStatus === "function") renderUpdateStatus();
  if (typeof renderTrashButtons === "function") renderTrashButtons();
  const select = $("backup-vault");
  select.replaceChildren(...["", ...Object.keys(data.workspaces).sort()].map(repo => new Option(vaultLabel(repo), repo)));
  select.value = data.repo;
  const activeTab = document.querySelector('[data-settings-tab][aria-current="page"]');
  if (typeof openDialog === "function") openDialog($("workspace-tools"), activeTab || $("workspace-close"));
  else $("workspace-tools").showModal();
};
$("workspace-close").onclick = () => { if (!backupRunning) $("workspace-tools").close(); };
$("workspace-tools").addEventListener("cancel", event => { if (backupRunning) event.preventDefault(); });
$("workspace-tools").addEventListener("close", () => {
  $("backup-form").reset();
  if ($("device-name-status")) signal("device-name-status", "");
  if ($("about-check-status")) signal("about-check-status", "");
  signal("backup-status", "");
  signal("settings-undo-status", "");
  signal("vault-history-status", "");
});

async function runBackup(form, status, operation) {
  if (backupRunning) return;
  backupRunning = true;
  const controls = form.querySelectorAll("button, select, input:not([type=file])");
  controls.forEach(control => control.disabled = true);
  signal(status, "");
  try {
    return await operation();
  } catch (error) {
    signal(status, error instanceof SyntaxError ? "Choose a valid Hopline backup." : error.message, "error");
  } finally {
    backupRunning = false;
    controls.forEach(control => control.disabled = false);
  }
}

$("backup-form").onsubmit = event => {
  event.preventDefault();
  const repo = $("backup-vault").value;
  const field = $("backup-password");
  return runBackup(event.currentTarget, "backup-status", async () => {
    backupScope(repo);
    if (await saveBackup(await exportWorkspace(field.value, repo), repo)) {
      signal("backup-status", "Encrypted backup exported for " + vaultLabel(repo) + ".", "success");
    }
    field.value = "";
  });
};

const backupImportDialog = $("backup-import-dialog");
$("backup-import").onclick = async () => {
  const repo = $("backup-vault").value;
  const file = await runBackup($("backup-form"), "backup-status", () => {
    backupScope(repo);
    return readBackup();
  });
  if (!file) return;
  backupSelection = { text: file.text, repo };
  $("backup-import-description").textContent = "Import " + (file.name || "the selected backup") +
    " into " + vaultLabel(repo) + ".";
  $("backup-import").focus();
  if (typeof openDialog === "function") openDialog(backupImportDialog, $("backup-import-password"));
  else backupImportDialog.showModal();
};
$("backup-import-cancel").onclick = () => backupImportDialog.close();
backupImportDialog.addEventListener("cancel", event => { if (backupRunning) event.preventDefault(); });
backupImportDialog.addEventListener("close", () => {
  backupSelection = undefined;
  $("backup-import-form").reset();
  signal("backup-import-status", "");
});
$("backup-import-form").onsubmit = async event => {
  event.preventDefault();
  if (backupRunning || !backupSelection) return;
  const { text, repo } = backupSelection;
  const field = $("backup-import-password");
  const counts = await runBackup(event.currentTarget, "backup-import-status", () => {
    backupScope(repo);
    return importWorkspace(text, field.value, repo);
  });
  if (!counts) {
    field.focus();
    field.select();
    return;
  }
  backupImportDialog.close();
  const imported = "Imported " + counts.connections + " connections, " + counts.identities + " identities, and " +
    counts.snippets + " snippets into " + vaultLabel(repo) + ".";
  signal("backup-status", imported, "success");
  if (setupBackupImport) {
    // Started from the setup wizard: the backup replaces the GitHub steps.
    setupBackupImport = false;
    $("workspace-tools").close();
    $("setup-skip").click();
    toast(imported);
  }
};

// The setup wizard's alternative to GitHub: restore a .hopline-backup into this device's vault.
let setupBackupImport = false;
$("setup-import-backup").onclick = () => {
  if (backupRunning) return;
  $("workspace-settings").click();
  $("backup-vault").value = "";
  setupBackupImport = true;
  $("backup-import").click();
};
$("workspace-tools").addEventListener("close", () => { setupBackupImport = false; });
