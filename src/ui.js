"use strict";
const $ = id => document.getElementById(id);
const paths = {
  settings: "M4 7h16M4 17h16M8 4v6m8 4v6",
  terminal: "M3 5h18v14H3z M6 9l3 3-3 3m6 0h5",
  identity: "M15 9a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm-3 0-8 8v4h4v-3h3v-3l4-6",
  back: "m12 5-7 7 7 7M5 12h14",
  layers: "M4 5h16v4H4z M4 12h16v4H4z M4 19h16",
  branch: "M7 7v10m10-10v2a3 3 0 0 1-3 3H7 M7 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4m0 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4M17 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4",
  plus: "M12 5v14M5 12h14",
  external: "M13 5h6v6m0-6-9 9m-2-8H5v13h13v-3",
  search: "M16 16l4 4m-2-10a7 7 0 1 1-14 0 7 7 0 0 1 14 0",
  close: "M6 6l12 12M6 18 18 6",
  edit: "m5 16 11-11 3 3L8 19H5z",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  download: "M12 4v12m-4-4 4 4 4-4M5 16v4h14v-4",
  upload: "M12 16V4M8 8l4-4 4 4M5 16v4h14v-4",
  folder: "M3 6h7l2 2h9v11H3z",
  file: "M6 3h8l4 4v14H6z M14 3v5h4",
  up: "m7 10 5-5 5 5m-5-5v14",
  refresh: "M20 7v5h-5m5 0a8 8 0 1 0-2 5",
  copy: "M9 9h10v10H9z M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1",
  trash: "M3 6h18M8 6V4h8v2m-9 0 1 14h8l1-14M10 11v6m4-6v6",
  history: "M3 12a9 9 0 1 0 3-6.7L3 8m0-5v5h5m4-1v5l3 2",
  split: "M3 5h18v14H3z M12 5v14"
};
function icon(node, name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "22"); svg.setAttribute("height", "22");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6"); svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round"); svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", paths[name]); svg.append(path); node.prepend(svg);
}
document.querySelectorAll("[data-icon]").forEach(node => icon(node, node.dataset.icon));

function read(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
function save(key, value) { localStorage.setItem(key, JSON.stringify(value)); }
// Replaced by the device vault once it opens (src/vault.js).
let data = { repo: "", workspaces: {}, scratch: [], localIdentities: [] };
let editing, vaultSwitching = false, toastTimer, busy = false, setupStep = 0;
let unsyncedVaults = new Map();
const workspace = (repo = data.repo) => data.workspaces[repo] || { local: [], base: [], pulled: false };
const mobile = (repo = data.repo) => repo ? workspace(repo).local : data.scratch;
const all = mobile;
function allIdentities(repo = data.repo) {
  if (!repo) return data.localIdentities;
  const state = workspace(repo);
  return [...(state.relayIdentities || []), ...(state.deviceIdentities || [])];
}
const emptySnippets = [];
const allSnippets = (repo = data.repo) =>
  (repo ? workspace(repo).snippets : data.localSnippets) || emptySnippets;
function setSnippets(snippets, repo) {
  return repo ? setWorkspace({ ...workspace(repo), snippets }, repo) : updateData({ ...data, localSnippets: snippets });
}
const identityFor = (row, repo = data.repo) => allIdentities(repo).find(identity => identity.id === row?.identityId);
const userFor = row => row.user || identityFor(row)?.user || "";

async function updateSyncWarnings() {
  const changes = await Promise.all(Object.entries(data.workspaces).map(async ([repo, state]) =>
    [repo, await unsyncedVaultRecords(state)]));
  unsyncedVaults = new Map(changes.filter(([, items]) =>
    items.connections.size || items.identities.size || items.snippets.size || (items.trash?.size || 0)));
  renderSyncStatus();
  renderSnippetWarnings();
}

// Saves the whole page state. A change that did not come from a sync schedules one.
function updateData(next, { fromSync = false } = {}) {
  const previous = data;
  const saving = deviceVaultWrites.then(async () => {
    if (data !== previous) throw Error("The vault changed. Try again.");
    data = await writeDeviceVault(next);
    await updateSyncWarnings();
    refreshTerminalSnippets();
    if (!fromSync) noteVaultChange(previous, data);
  });
  deviceVaultWrites = saving.catch(() => {});
  return saving;
}
function setWorkspace(value, repo = data.repo) {
  return updateData({ ...data, workspaces: { ...data.workspaces, [repo]: value } });
}
function setMobile(connections, repo = data.repo) {
  return repo ? setWorkspace({ ...workspace(repo), local: connections }, repo) :
    updateData({ ...data, scratch: connections });
}
function editAvailable() {
  if (!busy && !syncApplying && !vaultSwitching) return true;
  toast("Wait for sync to finish before editing.");
  return false;
}
function page(id, fromTerminal = false) {
  closeConnectionMenu();
  if (typeof closeTerminalTabMenu === "function") closeTerminalTabMenu();
  if (id !== "terminal" && document.body.classList.contains("terminal-page")) document.activeElement?.blur();
  if (id !== "sync") clearAccessTokenReveal();
  document.querySelectorAll(".page").forEach(section => section.hidden = section.id !== id);
  document.querySelectorAll("[data-page]").forEach(button => {
    if (button.dataset.page === id) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  $("snippets-back").hidden = id !== "snippets" || !fromTerminal;
  $("crumb").textContent = { connections: "Connections", identities: "Identities", snippets: "Snippets",
    sync: setupStep ? "Setup wizard" : "Vault", terminal: "Terminal", "file-editor-page": "Text editor" }[id];
  document.body.classList.toggle("terminal-page", id === "terminal");
  document.body.classList.toggle("file-editor-page", id === "file-editor-page");
  if (id === "terminal") {
    if (typeof renderTerminalEmpty === "function") renderTerminalEmpty();
    if (typeof renderTerminalLayout === "function") renderTerminalLayout();
  }
}
function node(tag, cls, content) {
  const item = document.createElement(tag);
  if (cls) item.className = cls;
  if (content) item.textContent = content;
  return item;
}
function action(text, cls, callback, symbol) {
  const button = node("button", cls, text);
  button.type = "button"; button.onclick = callback;
  if (symbol) icon(button, symbol);
  return button;
}
const dialogReturnFocus = new WeakMap();
function isElementFocusable(el) {
  if (!el || !el.isConnected || el.disabled || el.hidden) return false;
  if (el.closest?.("[hidden]")) return false;
  const ownerDialog = el.closest?.("dialog");
  if (ownerDialog && !ownerDialog.open) return false;
  return typeof el.focus === "function";
}
function firstDialogFocus(dialog) {
  const focusables = [...dialog.querySelectorAll('input:not([type="hidden"]), select, textarea, button, [href], [tabindex]:not([tabindex="-1"])')]
    .filter(isElementFocusable);
  return focusables.find(el => !el.classList.contains("icon-button") && el.getAttribute("aria-label") !== "Close") || focusables[0] || null;
}
function activePageFallbackFocus() {
  const openDialogs = [...document.querySelectorAll("dialog[open]")];
  if (openDialogs.length) return firstDialogFocus(openDialogs[openDialogs.length - 1]);
  const candidates = ["new", "new-identity", "new-snippet", "sync-now", "add-repository", "terminal-empty-open", "terminal-new", "topbar-search"];
  for (const id of candidates) {
    const el = $(id);
    if (isElementFocusable(el)) return el;
  }
  return null;
}
function openDialog(dialog, initialFocus = null) {
  if (!dialog) return;
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const openerRowId = opener?.closest?.(".connection-row")?.dataset?.connectionId || null;
  if (!dialogReturnFocus.has(dialog)) {
    dialog.addEventListener("close", () => {
      closeConnectionMenu();
      const saved = dialogReturnFocus.get(dialog);
      if (!saved) return;
      dialogReturnFocus.set(dialog, null);
      let target = null;
      if (isElementFocusable(saved.opener)) {
        target = saved.opener;
      } else if (saved.rowId) {
        const rowBtn = document.querySelector('.connection-row[data-connection-id="' + saved.rowId + '"] .row-primary');
        if (isElementFocusable(rowBtn)) target = rowBtn;
      }
      if (!target) target = activePageFallbackFocus();
      if (target && typeof target.focus === "function") target.focus({ preventScroll: true });
    });
  }
  dialogReturnFocus.set(dialog, { opener, rowId: openerRowId });
  if (!dialog.open) dialog.showModal();
  const focusTarget = isElementFocusable(initialFocus) ? initialFocus : firstDialogFocus(dialog);
  if (focusTarget) focusTarget.focus({ preventScroll: true });
}

let activeConnectionMenu;
function menuItems(panel) {
  return [...panel.querySelectorAll('[role="menuitem"], button')].filter(el => !el.hidden && !el.disabled);
}
function closeConnectionMenu(restoreFocus = false) {
  if (!activeConnectionMenu) return;
  const { menu, button, panel, actions, host } = activeConnectionMenu;
  activeConnectionMenu = null;
  panel.hidden = true;
  button.setAttribute("aria-expanded", "false");
  menu?.classList.remove("menu-open");
  actions?.classList.remove("menu-open");
  host?.classList.remove("menu-open");
  if (restoreFocus) button.focus();
}
function openMenuPanel(menu, button, panel, focusFirst = false) {
  const actions = menu?.closest?.(".row-actions") || null;
  const host = menu?.closest?.(".connection-row, .row, .list-toolbar, .editor-header, .dialog-header") || null;
  activeConnectionMenu = { menu, button, panel, actions, host };
  menu?.classList.add("menu-open");
  actions?.classList.add("menu-open");
  host?.classList.add("menu-open");
  button.setAttribute("aria-expanded", "true");
  panel.hidden = false;
  panel.classList.remove("opens-up");
  const bounds = panel.getBoundingClientRect();
  const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
  panel.classList.toggle("opens-up", bounds.bottom > viewportHeight && button.getBoundingClientRect().top >= bounds.height + 6);
  if (focusFirst) menuItems(panel)[0]?.focus();
}
function formatMenuItem(item) {
  if (!item || item.querySelector(".menu-label")) return item;
  const label = node("span", "menu-label");
  for (const child of [...item.childNodes]) {
    if (child.nodeType === 3) label.append(child);
  }
  if (label.childNodes.length) item.append(label);
  return item;
}
function connectionMenu(row, source) {
  const menu = node("div", "connection-menu");
  const panel = node("div", "connection-menu-panel");
  const panelId = "connection-menu-" + row.id;
  panel.id = panelId;
  panel.setAttribute("role", "menu");
  panel.hidden = true;
  const button = action("", "icon-button", event => {
    const wasOpen = activeConnectionMenu?.button === button;
    closeConnectionMenu();
    if (wasOpen) return;
    openMenuPanel(menu, button, panel, event?.detail === 0);
  }, "more");
  button.setAttribute("aria-label", "More actions for " + row.name);
  button.setAttribute("aria-expanded", "false");
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-controls", panelId);
  const addItem = item => {
    if (!item) return;
    item.setAttribute("role", "menuitem");
    item.tabIndex = -1;
    formatMenuItem(item);
    panel.append(item);
  };
  addItem(action("Edit", "", () => {
    closeConnectionMenu(true);
    edit(row);
  }, "edit"));
  if (platform.capabilities.sshNative && !row.needsReview && typeof openInstallKeyDialog === "function") {
    addItem(action("Install public key on server…", "", () => {
      closeConnectionMenu(true);
      openInstallKeyDialog(row, source);
    }, "identity"));
  }
  if (copyDestinations(source).length) addItem(copyAction(row, "connection", source, ""));
  if (!row.needsReview && row.forwards?.length && typeof tunnelAction === "function") addItem(tunnelAction(row, source));
  menu.append(button, panel);
  return menu;
}
function dismissConnectionMenu(event) {
  if (activeConnectionMenu && !activeConnectionMenu.menu.contains(event.target)) closeConnectionMenu();
}
document.addEventListener("click", dismissConnectionMenu);
document.addEventListener("focusin", dismissConnectionMenu);
document.addEventListener("keydown", event => {
  if (!activeConnectionMenu) return;
  const { panel } = activeConnectionMenu;
  if (event.key === "Escape") {
    event.preventDefault();
    closeConnectionMenu(true);
    return;
  }
  if (event.key === "Tab") {
    closeConnectionMenu();
    return;
  }
  if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
    const items = menuItems(panel);
    if (!items.length) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement);
    let next = 0;
    if (event.key === "ArrowDown") next = current < 0 ? 0 : (current + 1) % items.length;
    else if (event.key === "ArrowUp") next = current <= 0 ? items.length - 1 : current - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    items[next].focus();
  }
});

function wireToolbarOverflow(buttonId, panelId) {
  const button = $(buttonId), panel = $(panelId);
  if (!button || !panel) return;
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-controls", panelId);
  panel.setAttribute("role", "menu");
  for (const btn of panel.querySelectorAll("button")) {
    btn.setAttribute("role", "menuitem");
    btn.tabIndex = -1;
    formatMenuItem(btn);
  }
  button.onclick = event => {
    const wasOpen = activeConnectionMenu?.button === button;
    closeConnectionMenu();
    if (wasOpen) return;
    openMenuPanel(button.parentElement, button, panel, event?.detail === 0);
  };
  button.addEventListener("keydown", event => {
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && activeConnectionMenu?.button !== button) {
      event.preventDefault();
      closeConnectionMenu();
      openMenuPanel(button.parentElement, button, panel, true);
    }
  });
}
wireToolbarOverflow("connections-overflow", "connections-overflow-panel");
wireToolbarOverflow("identities-overflow", "identities-overflow-panel");
wireToolbarOverflow("snippets-overflow", "snippets-overflow-panel");

const recentConnectionsKey = "hopline-recent-connections";
function getRecentConnections() {
  const raw = read(recentConnectionsKey, []);
  if (!Array.isArray(raw)) return [];
  const resolved = [];
  for (const item of raw) {
    if (!item || typeof item.id !== "string") continue;
    const repo = typeof item.repo === "string" ? item.repo : "";
    if (repo && !Object.hasOwn(data.workspaces, repo)) continue;
    const row = all(repo).find(entry => entry.id === item.id);
    if (row) resolved.push({ repo, row, at: item.at || 0 });
  }
  return resolved;
}
function recordRecentConnection(row, repo = data.repo) {
  if (!row?.id) return;
  const current = read(recentConnectionsKey, []);
  const next = recordRecentList(Array.isArray(current) ? current : [], { repo: repo || "", id: row.id, at: Date.now() }, 5);
  try { save(recentConnectionsKey, next); } catch {}
}

let detailTarget = null;
function renderConnectionDetail() {
  const dialog = $("connection-detail");
  if (!dialog?.open || !detailTarget) return;
  const { id, repo } = detailTarget;
  const rows = all(repo);
  const row = rows.find(entry => entry.id === id);
  if (!row) { dialog.close(); return; }
  const user = userFor(row);
  const identity = identityFor(row, repo);
  $("detail-name").textContent = row.name;
  $("detail-vault").textContent = vaultLabel(repo);
  $("detail-endpoint").textContent = (user ? user + "@" : "") + row.host + (row.port === 22 ? "" : ":" + row.port);
  $("detail-identity").textContent = row.identityId ? (identity?.name || "Identity unavailable") : "Ask when connecting";
  const jumps = connectionJumpIds(row);
  $("detail-jumps-row").hidden = !jumps.length;
  if (jumps.length) {
    const names = jumps.map(hopId => rows.find(item => item.id === hopId)?.name || "Unavailable");
    $("detail-jumps").textContent = names.join(" → ") + " → " + row.name;
  }
  const forwards = row.forwards || [];
  $("detail-tunnels-row").hidden = !forwards.length;
  const tState = typeof connectionTunnelState === "function" ? connectionTunnelState(row.id) : { state: "idle" };
  const tEntry = typeof tunnels !== "undefined" ? tunnels.get(row.id) : null;
  if (forwards.length) {
    $("detail-tunnels-list").replaceChildren(...forwards.map(f => {
      const li = node("li", "detail-tunnel-item");
      li.append(node("span", "", "127.0.0.1:" + f.localPort + " → " + f.remoteHost + ":" + f.remotePort));
      const activeForward = tEntry?.forwards?.find(item => item.localPort === f.localPort);
      const statusRow = activeForward && typeof tunnelStatus !== "undefined"
        ? tunnelStatus.find(item => item.id === activeForward.id) : null;
      const pill = node("span", "state-pill");
      if (activeForward?.error) {
        pill.classList.add("failed");
        pill.textContent = "Failed";
        pill.title = activeForward.error;
      } else if (tState.state === "running") {
        pill.classList.add("running");
        pill.append(node("span", "state-dot active"),
          document.createTextNode(statusRow?.connections ? "Running · " + statusRow.connections : "Running"));
      } else if (tState.state === "starting") {
        pill.textContent = "Starting…";
      } else if (tState.state === "failed") {
        pill.classList.add("failed");
        pill.textContent = "Failed";
        pill.title = tState.reason || "Tunnel failed";
      } else {
        pill.textContent = "Idle";
      }
      li.append(pill);
      return li;
    }));
  }
  const termBtn = $("detail-terminal");
  termBtn.hidden = !platform.capabilities.sshNative || Boolean(row.needsReview);
  termBtn.onclick = () => { dialog.close(); startTerminal("ssh", row, repo); };
  const filesBtn = $("detail-files");
  filesBtn.hidden = !platform.capabilities.sshNative || !platform.capabilities.deviceFiles || Boolean(row.needsReview);
  filesBtn.onclick = () => { dialog.close(); openTransfer(row); };
  const tBtn = $("detail-tunnels-toggle");
  tBtn.hidden = !platform.capabilities.sshNative || !forwards.length || Boolean(row.needsReview);
  const running = tState.state === "running" || tState.state === "starting";
  tBtn.className = running ? "danger" : "secondary";
  $("detail-tunnels-label").textContent = running ? "Stop tunnels" : "Start tunnels";
  tBtn.onclick = () => {
    if (running) stopTunnels(row.id);
    else startTunnels(row, repo);
    renderConnectionDetail();
  };
  $("detail-edit").onclick = () => { dialog.close(); edit(row); };
  if ($("detail-install-key")) {
    $("detail-install-key").hidden = !platform.capabilities.sshNative || Boolean(row.needsReview) || typeof openInstallKeyDialog !== "function";
    $("detail-install-key").onclick = () => {
      closeConnectionMenu(true);
      dialog.close();
      openInstallKeyDialog(row, repo);
    };
  }
  $("detail-history").hidden = !repo;
  $("detail-history").onclick = () => {
    closeConnectionMenu(true);
    openEntryHistory(repo, "connections", row.id, row.name);
  };
  $("detail-copy").hidden = !copyDestinations(repo).length;
  $("detail-copy").onclick = () => {
    closeConnectionMenu(true);
    dialog.close();
    openVaultCopy(row, "connection", repo);
  };
  $("detail-delete").onclick = async () => {
    closeConnectionMenu(true);
    if (!await confirmAction({
      title: "Delete connection?", object: row.name,
      description: "Moves this connection to Recently deleted in " + vaultLabel(repo) + " for 30 days.",
      action: "Delete connection"
    })) return;
    try {
      await moveToTrash("connections", row, repo);
      render();
      dialog.close();
      toast("Connection moved to Recently deleted.");
    } catch (error) { toast(error.message); }
  };
}

function openConnectionDetail(row, repo = data.repo) {
  closeConnectionMenu();
  detailTarget = { id: row.id, repo };
  openDialog($("connection-detail"));
  renderConnectionDetail();
  const focusBtn = (!$("detail-terminal").hidden && $("detail-terminal")) || $("detail-edit") || $("detail-close");
  focusBtn?.focus({ preventScroll: true });
}

wireToolbarOverflow("detail-overflow", "detail-overflow-panel");
if ($("detail-close")) $("detail-close").onclick = () => $("connection-detail").close();
if ($("connection-detail")) $("connection-detail").addEventListener("close", () => { detailTarget = null; });

// ---- Quick Open command palette (Ctrl+K, /, topbar search) -----------------------------------
let paletteItems = [], paletteIndex = 0;

function buildPaletteItems(query) {
  const q = query.trim();
  const recent = getRecentConnections();
  const recentKeys = new Set(recent.map(item => item.repo + ":" + item.row.id));
  const items = [];
  const add = (item, text, boost = 0) => {
    const match = fuzzyMatch(q, text);
    if (!match) return;
    items.push({ ...item, score: match.score + boost });
  };

  const openForReviewOrConnect = (row, repo) => {
    const review = typeof connectionNeedsReview === "function" ? connectionNeedsReview(row, repo) : (row.needsReview ? row : null);
    if (review) {
      if (repo !== data.repo) switchVault(repo).then(() => edit(review));
      else edit(review);
      return;
    }
    startTerminal("ssh", row, repo);
  };

  for (const { repo, row } of recent) {
    const rows = all(repo);
    const ep = formatConnectionEndpoint(row, userFor(row), identityFor(row, repo));
    const topo = formatConnectionTopology(row, rows);
    const review = typeof connectionNeedsReview === "function" ? connectionNeedsReview(row, repo) : (row.needsReview ? row : null);
    const sub = [ep, topo, review ? "Needs review" : "", repo !== data.repo ? vaultLabel(repo) : ""].filter(Boolean).join(" · ");
    add({
      group: "Recent", title: row.name, subtitle: sub,
      kind: review ? "Review" : "Terminal", run: () => openForReviewOrConnect(row, repo)
    }, row.name + " " + row.host + " " + userFor(row) + " " + topo, 200);
  }

  const repos = [data.repo, ...copyDestinations(data.repo)];
  for (const repo of repos) {
    const rows = all(repo);
    for (const row of rows) {
      const ep = formatConnectionEndpoint(row, userFor(row), identityFor(row, repo));
      const topo = formatConnectionTopology(row, rows);
      const review = typeof connectionNeedsReview === "function" ? connectionNeedsReview(row, repo) : (row.needsReview ? row : null);
      const sub = [ep, topo, review ? "Needs review" : "", repo !== data.repo ? vaultLabel(repo) : ""].filter(Boolean).join(" · ");
      if (!recentKeys.has(repo + ":" + row.id)) {
        add({
          group: "Connections", title: row.name, subtitle: sub, kind: review ? "Review" : "Terminal",
          run: () => openForReviewOrConnect(row, repo)
        }, row.name + " " + row.host + " " + userFor(row) + " " + topo, repo === data.repo ? 40 : 0);
      }
      if (q && platform.capabilities.sshNative && platform.capabilities.deviceFiles && !review) {
        add({
          group: "Files & tunnels", title: "Files: " + row.name, subtitle: ep, kind: "Files",
          run: () => { if (repo !== data.repo) switchVault(repo).then(() => openTransfer(row)); else openTransfer(row); }
        }, "files scp sftp " + row.name + " " + row.host, -10);
      }
      if (q && platform.capabilities.sshNative && row.forwards?.length && !review) {
        const running = typeof tunnels !== "undefined" && tunnels.get(row.id) && !tunnels.get(row.id).ended;
        add({
          group: "Files & tunnels", title: (running ? "Stop tunnels: " : "Start tunnels: ") + row.name, subtitle: topo, kind: "Tunnels",
          run: () => running ? stopTunnels(row.id) : startTunnels(row, repo)
        }, "tunnels forward start stop " + row.name + " " + topo, -10);
      }
    }
  }

  const snippetRepos = data.repo ? [data.repo, ""] : [""];
  const terminalVisible = !$("terminal")?.hidden && typeof terminalSession !== "undefined" && terminalSession?.ready && !terminalSession.ended;
  for (const repo of snippetRepos) {
    for (const snippet of allSnippets(repo)) {
      if (!q) continue;
      add({
        group: "Snippets", title: snippet.name, subtitle: snippet.script.split(/\r?\n/, 1)[0].trim(), kind: "Snippet",
        run: () => {
          if (terminalVisible && typeof terminalSession.insertSnippet === "function") {
            if (!terminalSession.insertSnippet(snippet.script)) {
              toast("This snippet cannot be inserted safely without bracketed paste mode or contains unsupported control characters.");
            }
          } else {
            page("snippets");
            editSnippet(snippet);
          }
        }
      }, snippet.name + " " + snippet.script, -20);
    }
  }

  const actions = [
    platform.capabilities.localShell && { title: "Local shell", subtitle: "Open a local terminal on this device", kind: "Action",
      text: "local shell terminal", run: () => startTerminal("local") },
    { title: "Open terminal", subtitle: "Go to the Terminal page", kind: "Action",
      text: "open terminal sessions", run: () => page("terminal") },
    { title: "New connection", subtitle: "Add a saved SSH host", kind: "Action",
      text: "new connection add host ssh", run: () => { page("connections"); edit(); } },
    data.repo && { title: "Sync now", subtitle: "Sync " + data.repo + " with GitHub", kind: "Action",
      text: "sync now github vault", run: () => { page("sync"); syncFromPage(); } },
    !$("lock-device").hidden && { title: "Lock", subtitle: "Lock Hopline with your master password", kind: "Action",
      text: "lock device master password", run: () => $("lock-device").click() }
  ].filter(Boolean);
  for (const act of actions) {
    add({ group: "Actions", title: act.title, subtitle: act.subtitle, kind: act.kind, run: act.run }, act.text, q ? -5 : -50);
  }

  if (q) items.sort((a, b) => b.score - a.score);
  return items.slice(0, 30);
}

function renderPalette() {
  const input = $("quick-open-input");
  const query = input.value;
  paletteItems = buildPaletteItems(query);
  paletteIndex = Math.min(paletteIndex, Math.max(0, paletteItems.length - 1));
  const list = $("quick-open-list");
  list.replaceChildren();
  if (!paletteItems.length) {
    input.removeAttribute("aria-activedescendant");
    list.append(node("div", "palette-empty", "No matching connections, snippets, or actions."));
    return;
  }
  let lastGroup = "";
  paletteItems.forEach((item, index) => {
    if (!query.trim() && item.group !== lastGroup) {
      lastGroup = item.group;
      const heading = node("div", "palette-group", item.group);
      heading.setAttribute("role", "presentation");
      list.append(heading);
    }
    const button = node("button", "palette-item");
    button.type = "button";
    button.id = "quick-open-opt-" + index;
    button.tabIndex = -1;
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", String(index === paletteIndex));
    button.dataset.paletteIndex = String(index);
    const main = node("span", "palette-item-main");
    main.append(node("strong", "", item.title));
    if (item.subtitle) main.append(node("small", "", item.subtitle));
    button.append(main, node("span", "palette-item-kind", item.kind));
    button.onclick = () => runPaletteItem(index);
    button.onmouseenter = () => setPaletteIndex(index, false);
    list.append(button);
  });
  input.setAttribute("aria-activedescendant", "quick-open-opt-" + paletteIndex);
}

function setPaletteIndex(index, scroll = true) {
  if (!paletteItems.length) return;
  paletteIndex = (index + paletteItems.length) % paletteItems.length;
  const input = $("quick-open-input");
  input.setAttribute("aria-activedescendant", "quick-open-opt-" + paletteIndex);
  const list = $("quick-open-list");
  for (const btn of list.querySelectorAll(".palette-item")) {
    const active = Number(btn.dataset.paletteIndex) === paletteIndex;
    btn.setAttribute("aria-selected", String(active));
    if (active && scroll) btn.scrollIntoView({ block: "nearest" });
  }
}

function runPaletteItem(index = paletteIndex) {
  const item = paletteItems[index];
  if (!item) return;
  $("quick-open").close();
  item.run();
}

function openQuickOpen() {
  const dialog = $("quick-open");
  if (!dialog || dialog.open) return;
  closeConnectionMenu();
  const input = $("quick-open-input");
  input.value = "";
  input.setAttribute("aria-expanded", "true");
  paletteIndex = 0;
  renderPalette();
  openDialog(dialog, input);
}

if ($("topbar-search")) $("topbar-search").onclick = openQuickOpen;
if ($("quick-open-close")) $("quick-open-close").onclick = () => $("quick-open").close();
if ($("quick-open")) $("quick-open").addEventListener("close", () => {
  $("quick-open-input")?.setAttribute("aria-expanded", "false");
});
if ($("quick-open-input")) {
  $("quick-open-input").oninput = () => { paletteIndex = 0; renderPalette(); };
  $("quick-open-input").addEventListener("keydown", event => {
    if (event.key === "ArrowDown") { event.preventDefault(); setPaletteIndex(paletteIndex + 1); }
    else if (event.key === "ArrowUp") { event.preventDefault(); setPaletteIndex(paletteIndex - 1); }
    else if (event.key === "Enter") { event.preventDefault(); runPaletteItem(); }
  });
}

document.addEventListener("keydown", event => {
  const key = event.key.toLowerCase();
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && key === "k") {
    if ($("quick-open")?.open) {
      event.preventDefault();
      $("quick-open").close();
      return;
    }
    // Never steal Ctrl+K inside a running terminal, text editor, or any open modal dialog.
    if (document.body.classList.contains("terminal-page") || document.body.classList.contains("file-editor-page")) return;
    if (document.querySelector("dialog[open]")) return;
    event.preventDefault();
    openQuickOpen();
    return;
  }
  if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey) {
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement?.isContentEditable) return;
    if (document.body.classList.contains("terminal-page") || document.body.classList.contains("file-editor-page")) return;
    if (document.querySelector("dialog[open]")) return;
    event.preventDefault();
    openQuickOpen();
  }
});

function render() {
  closeConnectionMenu();
  $("active-vault-label").textContent = vaultLabel(data.repo);
  $("active-vault-detail").textContent = data.repo ? "GitHub vault" : "Profiles saved on this device";
  if (typeof renderTrashButtons === "function") renderTrashButtons();
  renderIdentities();
  renderSnippets();
  const query = $("search").value.trim().toLowerCase();
  const rows = all();
  $("count").textContent = rows.length;
  $("local-vault-summary").textContent = "This device · " + data.scratch.length +
    (data.scratch.length === 1 ? " connection" : " connections");
  const visible = rows.filter(row => [row.name, row.host, userFor(row), identityFor(row)?.name,
    formatConnectionTopology(row, rows)]
    .some(value => typeof value === "string" && value.toLowerCase().includes(query)));
  const list = $("connection-list");
  list.replaceChildren();
  const recentStrip = $("recent-connections");
  if (recentStrip) {
    const recentInVault = !query ? getRecentConnections().filter(item => item.repo === data.repo) : [];
    recentStrip.hidden = !recentInVault.length;
    recentStrip.replaceChildren();
    if (recentInVault.length) {
      recentStrip.append(node("span", "recent-label", "Recent"));
      for (const { row } of recentInVault) {
        const chip = action(row.name, "recent-chip", () =>
          platform.capabilities.sshNative && !row.needsReview ? startTerminal("ssh", row) : openConnectionDetail(row));
        recentStrip.append(chip);
      }
    }
  }
  if (!visible.length) {
    const card = node("div", "empty"), inner = node("div");
    const heading = query ? "No matches" : "No saved connections";
    const copy = query ? "Try another name, username or host." : "Add an SSH host or set up a GitHub vault in Vault.";
    inner.append(node("h2", "", heading), node("p", "", copy));
    if (query) {
      inner.append(action("Clear search", "secondary", () => { $("search").value = ""; render(); $("search").focus(); }));
    } else {
      inner.append(action("Add a connection", "secondary", () => edit(), "plus"));
    }
    card.append(inner);
    list.append(card);
    return;
  }
  let rowIndex = 0;
  for (const row of visible) {
    const rid = "conn-row-" + (++rowIndex);
    const describedBy = [];
    const card = node("article", "row connection-row");
    card.dataset.connectionId = row.id;
    const dot = node("span", "row-state");
    const hasSession = typeof connectionHasSession === "function" && connectionHasSession(row.id);
    const tState = typeof connectionTunnelState === "function" ? connectionTunnelState(row.id) : { state: "idle" };
    if (tState.state === "failed") {
      dot.id = rid + "-state";
      dot.classList.add("error");
      dot.title = tState.reason || "Tunnel failed";
      dot.setAttribute("role", "img");
      dot.setAttribute("aria-label", dot.title);
      describedBy.push(dot.id);
    } else if (hasSession || tState.state === "running" || tState.state === "starting") {
      dot.id = rid + "-state";
      dot.classList.add("active");
      dot.title = [hasSession && "Session open", tState.state === "running" && "Tunnels running"].filter(Boolean).join(" · ") || "Active";
      dot.setAttribute("role", "img");
      dot.setAttribute("aria-label", dot.title);
      describedBy.push(dot.id);
    } else {
      dot.setAttribute("aria-hidden", "true");
    }
    const detail = node("div", "row-content");
    const user = userFor(row);
    const identity = identityFor(row);
    const endpoint = formatConnectionEndpoint(row, user, identity);
    const topology = formatConnectionTopology(row, rows);
    const heading = node("h2", "");
    const primary = node("button", "row-primary", row.name);
    primary.type = "button";
    primary.onclick = event => { event.stopPropagation(); openConnectionDetail(row, data.repo); };
    heading.append(primary);
    const metaEl = node("p", "row-meta", endpoint);
    metaEl.id = rid + "-meta";
    describedBy.push(metaEl.id);
    detail.append(heading, metaEl);
    if (topology) {
      const topoEl = node("p", "row-topology", topology);
      topoEl.id = rid + "-topo";
      describedBy.push(topoEl.id);
      detail.append(topoEl);
    }
    if (unsyncedVaults.get(data.repo)?.connections.has(row.id)) {
      const unsyncedEl = node("small", "sync-warning", "Unsynced");
      unsyncedEl.id = rid + "-unsynced";
      describedBy.push(unsyncedEl.id);
      detail.append(unsyncedEl);
    }
    const actions = node("div", "row-actions");
    if (row.needsReview) {
      const reviewEl = node("small", "review-warning", "Needs review");
      reviewEl.id = rid + "-review";
      describedBy.push(reviewEl.id);
      detail.append(reviewEl);
    } else {
      const terminal = action("Terminal", "secondary", event => { event.stopPropagation(); startTerminal("ssh", row); });
      terminal.setAttribute("aria-label", "Terminal for " + row.name);
      const filesBtn = action("Files", "secondary", event => { event.stopPropagation(); openTransfer(row); });
      filesBtn.setAttribute("aria-label", "Files for " + row.name);
      if (platform.capabilities.sshNative) actions.append(terminal);
      if (platform.capabilities.sshNative && platform.capabilities.deviceFiles) actions.append(filesBtn);
      if (row.forwards?.length && typeof rowTunnelButton === "function") {
        const tBtn = rowTunnelButton(row, data.repo);
        if (tBtn) actions.append(tBtn);
      }
    }
    primary.setAttribute("aria-describedby", describedBy.join(" "));
    const menu = connectionMenu(row, data.repo);
    menu.addEventListener("click", event => event.stopPropagation());
    actions.append(menu);
    const chevron = node("span", "row-chevron", "›");
    chevron.setAttribute("aria-hidden", "true");
    card.addEventListener("click", event => {
      if (event.target.closest?.(".row-actions")) return;
      openConnectionDetail(row, data.repo);
    });
    card.append(dot, detail, chevron, actions);
    list.append(card);
  }
  if ($("connection-detail")?.open) renderConnectionDetail();
}
function signal(id, message, status) {
  const target = $(id);
  target.hidden = !message;
  target.textContent = message;
  target.className = "notice" + (status ? " " + status : "");
}
function toast(message) {
  $("toast").hidden = false;
  $("toast").textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").hidden = true, 6800);
}

function renderIdentities() {
  const list = $("identity-list");
  const allRows = allIdentities();
  if ($("identity-count")) $("identity-count").textContent = allRows.length;
  const query = ($("identity-search")?.value || "").trim().toLowerCase();
  const identities = allRows.filter(row => [row.name, row.user]
    .some(value => typeof value === "string" && value.toLowerCase().includes(query)));
  list.replaceChildren();
  if (!identities.length) {
    const card = node("div", "empty"), detail = node("div");
    detail.append(node("h2", "", query ? "No matches" : "No saved identities"),
      node("p", "", query ? "Try another name or username." : "Create an identity, or sync a GitHub vault that has some."));
    if (query) {
      detail.append(action("Clear search", "secondary", () => { $("identity-search").value = ""; renderIdentities(); $("identity-search").focus(); }));
    } else {
      const btns = node("div", "actions");
      btns.style.justifyContent = "center";
      btns.append(action("New identity", "secondary", () => editIdentity(), "plus"),
        action("Open Vault", "secondary", () => page("sync"), "branch"));
      detail.append(btns);
    }
    card.append(detail);
    list.append(card);
    return;
  }
  for (const identity of identities) {
    const card = node("article", "row"), detail = node("div", "row-content");
    const details = [data.repo && !identity.deviceOnly ? data.repo : "On this device", identity.user,
      identity.passwordReady && "Password", identity.keyReady && "SSH key"].filter(Boolean).join(" · ");
    detail.append(node("h2", "", identity.name), node("p", "row-meta", details));
    if (!identity.deviceOnly && unsyncedVaults.get(data.repo)?.identities.has(identity.id))
      detail.append(node("small", "sync-warning", "Unsynced"));
    card.append(detail);
    const button = action("Edit", "secondary", () => editIdentity(identity), "edit");
    button.setAttribute("aria-label", "Edit " + identity.name);
    const source = data.repo;
    const actions = node("div", "row-actions");
    if (copyDestinations(source).length) actions.append(copyAction(identity, "identity", source));
    actions.append(button);
    card.append(actions);
    list.append(card);
  }
}

function renderSnippetWarnings() {
  const unsynced = unsyncedVaults.get(data.repo)?.snippets;
  signal("snippet-warning",
    unsynced?.size && ["offline", "error"].includes(syncStates.get(data.repo)?.state) ?
      "Snippet changes are saved on this device and sync when GitHub can be reached." : "",
    "warning");
}

function renderSnippets() {
  const repo = data.repo;
  const unsynced = unsyncedVaults.get(repo)?.snippets;
  const allRows = allSnippets(repo);
  if ($("snippet-count")) $("snippet-count").textContent = allRows.length;
  const query = $("snippet-search").value.trim().toLowerCase();
  const snippets = allRows.filter(row => row.name.toLowerCase().includes(query) || row.script.toLowerCase().includes(query));
  const list = $("snippet-list");
  list.replaceChildren();
  if (!snippets.length) {
    const card = node("div", "empty"), detail = node("div");
    detail.append(node("h2", "", query ? "No matches" : "No saved snippets"),
      node("p", "", query ? "Try another title or command." : "Create a snippet or copy one from another vault."));
    if (query) {
      detail.append(action("Clear search", "secondary", () => { $("snippet-search").value = ""; renderSnippets(); $("snippet-search").focus(); }));
    } else {
      detail.append(action("New snippet", "secondary", () => editSnippet(), "plus"));
    }
    card.append(detail);
    list.append(card);
    return;
  }
  const canCopy = copyDestinations(repo).length > 0;
  for (const snippet of snippets) {
    const card = node("article", "row"), detail = node("div", "row-content");
    const preview = snippet.script.split(/\r?\n/, 1)[0].trim();
    detail.append(node("h2", "", snippet.name), node("p", "row-meta", preview));
    if (unsynced?.has(snippet.id)) detail.append(node("small", "sync-warning", "Unsynced"));
    const actions = node("div", "row-actions");
    if (canCopy) actions.append(copyAction(snippet, "snippet", repo));
    const edit = action("Edit", "secondary", () => editSnippet(snippet), "edit");
    edit.setAttribute("aria-label", "Edit " + snippet.name);
    actions.append(edit);
    card.append(detail, actions);
    list.append(card);
  }
}

const snippetEditor = $("snippet-editor");
const snippetForm = $("snippet-form");
const snippetDelete = $("snippet-delete");
let snippetEdit, savingSnippet = false;

function editSnippet(snippet) {
  if (!editAvailable()) return;
  snippetEdit = { repo: data.repo, id: snippet?.id, opened: snippet ? { ...snippet } : null };
  $("snippet-editor-title").textContent = snippet ? "Edit snippet" : "New snippet";
  $("snippet-editor-vault").textContent = vaultLabel(snippetEdit.repo);
  snippetForm.elements.title.value = snippet?.name ?? "";
  snippetForm.elements.script.value = snippet?.script ?? "";
  snippetDelete.hidden = !snippet;
  $("snippet-history").hidden = !snippet || !snippetEdit.repo;
  signal("snippet-editor-status", "");
  openDialog(snippetEditor, snippetForm.elements.title);
}

// The app's own confirmation (window.confirm shows a WebKit title, and iOS may answer it "no"
// without asking). Cancel has the focus; Escape cancels. Resolves true only for the action.
let confirmQueue = Promise.resolve();
function confirmAction({ title, object = "", description = "", action, destructive = true }) {
  const ask = () => new Promise(resolve => {
    const dialog = $("confirm-dialog"), accept = $("confirm-accept"), cancel = $("confirm-cancel");
    $("confirm-title").textContent = title;
    $("confirm-object").textContent = object;
    $("confirm-object").hidden = !object;
    $("confirm-description").textContent = description;
    accept.textContent = action;
    accept.className = destructive ? "danger" : "primary";
    const finish = answer => {
      accept.onclick = cancel.onclick = null;
      dialog.removeEventListener("cancel", onCancel);
      if (dialog.open) dialog.close();
      resolve(answer);
    };
    const onCancel = event => { event.preventDefault(); finish(false); };
    accept.onclick = () => finish(true);
    cancel.onclick = () => finish(false);
    dialog.addEventListener("cancel", onCancel);
    openDialog(dialog, cancel);
  });
  const answer = confirmQueue.then(ask);
  confirmQueue = answer.catch(() => {});
  return answer;
}

async function changeSnippet(remove = false) {
  if (savingSnippet || !snippetEditor.open) return;
  const { repo, id, opened } = snippetEdit;
  if (remove && (!id || !await confirmAction({ title: "Delete snippet?", object: snippetForm.elements.title.value.trim(),
    description: "Moves this snippet to Recently deleted in " + vaultLabel(repo) + " for 30 days.", action: "Delete snippet" }))) return;
  savingSnippet = true;
  const controls = [...snippetForm.elements];
  controls.forEach(control => control.disabled = true);
  signal("snippet-editor-status", "");
  try {
    backupScope(repo);
    const rows = allSnippets(repo);
    const existing = id ? rows.find(row => row.id === id) : null;
    if (remove) {
      if (!existing) throw Error("This snippet is no longer in the vault.");
      await moveToTrash("snippets", existing, repo);
    } else {
      const submitted = validateVaultSnippet({ id: id || crypto.randomUUID(),
        name: snippetForm.elements.title.value, script: snippetForm.elements.script.value });
      const snippet = opened && existing
        ? mergeOpenedEdit(opened, submitted, existing, { kind: "snippets", finish: validateVaultSnippet })
        : submitted;
      await setSnippets(existing ? rows.map(row => row.id === existing.id ? snippet : row) : [...rows, snippet], repo);
    }
    render();
    snippetEditor.close();
    snippetForm.reset();
    toast(remove ? "Snippet moved to Recently deleted." : "Snippet saved.");
  } catch (error) {
    signal("snippet-editor-status", error.message, "error");
  } finally {
    savingSnippet = false;
    controls.forEach(control => control.disabled = false);
  }
}

$("new-snippet").onclick = () => editSnippet();
$("snippet-close").onclick = () => snippetEditor.close();
snippetEditor.addEventListener("cancel", event => { if (savingSnippet) event.preventDefault(); });
snippetEditor.addEventListener("close", () => {
  if (!snippetEditor.open) snippetForm.reset();
  if (typeof queuedSyncs !== "undefined" && queuedSyncs.size) scheduleSync([], 500);
});
snippetDelete.onclick = () => changeSnippet(true);
$("snippet-history").onclick = () => {
  if (snippetEdit?.repo && snippetEdit?.id)
    openEntryHistory(snippetEdit.repo, "snippets", snippetEdit.id, snippetForm.elements.title.value.trim() || "Snippet");
};
snippetForm.onsubmit = event => {
  event.preventDefault();
  void changeSnippet();
};
$("snippet-search").oninput = renderSnippets;

function identityName(name) {
  name = name.trim();
  if (!name || name.length > 90) throw Error("Enter an identity name up to 90 characters.");
  return name;
}

function identityUser(user) {
  user = user.trim();
  if (user && !sshUserPattern.test(user)) throw Error("Enter a valid SSH user name.");
  return user;
}

async function prepareIdentityCredentials(id, { password = "", key = "" }) {
  key = key.trim();
  if (password.length > 1024 || key.length > 65536) throw Error("The SSH credentials are too long.");
  // The native SSH core reads the key as it will when signing in (the passphrase is asked then).
  if (key) {
    if (!platform.sshKeyCheck) throw Error("Hopline cannot check SSH keys here.");
    await platform.sshKeyCheck(key);
  }
  return { credentials: await sealIdentity(id, { password, key }),
    passwordReady: Boolean(password), keyReady: Boolean(key) };
}

async function prepareIdentity(id, name, user, values) {
  return { id, name: identityName(name), user: identityUser(user), ...await prepareIdentityCredentials(id, values) };
}

function saveIdentity(identity, repo = data.repo) {
  const state = workspace(repo);
  const field = identity.deviceOnly ? "deviceIdentities" : "relayIdentities";
  const identities = repo ? state[field] || [] : data.localIdentities;
  const updated = identities.some(item => item.id === identity.id)
    ? identities.map(item => item.id === identity.id ? identity : item) : [...identities, identity];
  return repo ? setWorkspace({ ...state, [field]: updated }, repo) :
    updateData({ ...data, localIdentities: updated });
}

const vaultLabel = repo => repo || "This device (local)";
const copyDestinations = source => ["", ...Object.keys(data.workspaces).sort()].filter(repo => repo !== source);

function copyAction(row, kind, source, style = "secondary") {
  const button = action("Copy", style, () => openVaultCopy(row, kind, source), style === "" ? "copy" : undefined);
  button.setAttribute("aria-label", "Copy " + kind + " " + row.name + " to another vault");
  return button;
}

let vaultCopy;
function openVaultCopy(row, kind, source) {
  closeConnectionMenu(true);
  if (!editAvailable()) return;
  const destinations = copyDestinations(source);
  if (!destinations.length) return;
  const identity = kind === "identity" ? row : kind === "connection" ? identityFor(row, source) : null;
  const notes = [];
  if (kind === "connection" && identity) notes.push("The linked identity will be copied with the connection.");
  if (kind === "connection" && row.identityId && !identity)
    notes.push("Some sign-in details are unavailable. You can enter them in the destination vault.");
  notes.push("For a remote vault, push changes from that vault to sync the copy to GitHub.");
  vaultCopy = { row, kind, source, identity, workspace: data };
  $("copy-vault-title").textContent = "Copy " + kind + " to another vault";
  $("copy-vault-description").textContent = [row.name + " · " + vaultLabel(source), ...notes].join(" ");
  $("copy-vault-target").replaceChildren(new Option("Choose a vault", "choose"),
    ...destinations.map(repo => new Option(vaultLabel(repo), repo)));
  $("copy-vault-target").options[0].disabled = true;
  $("copy-vault-target").selectedIndex = 0;
  signal("copy-vault-status", "");
  $("copy-vault-submit").disabled = true;
  openDialog($("copy-vault-dialog"), $("copy-vault-target"));
}

async function copyVaultEntry(copy, repo) {
  const { row, kind, source, identity } = copy;
  if (!copyDestinations(source).includes(repo)) throw Error("Choose a destination vault.");
  if (kind === "connection") connectionJumpChain(row, all(repo));
  const identityCopy = identity && await prepareIdentity(crypto.randomUUID(), identity.name, identity.user,
    await readIdentity(identity));
  const connection = kind === "connection" ? profile({ ...row, id: crypto.randomUUID(), identityId: identityCopy?.id }) : null;
  if (busy || vaultSwitching || copy.workspace !== data)
    throw Error("The vault changed. Close this window and try again.");
  if (kind === "snippet")
    return setSnippets([...allSnippets(repo), validateVaultSnippet({ ...row, id: crypto.randomUUID() })], repo);
  const next = { ...data };
  if (repo) {
    const state = workspace(repo);
    const target = { ...state };
    if (identityCopy) target.relayIdentities = [...(state.relayIdentities || []), { ...identityCopy, relay: true }];
    if (connection) target.local = [...state.local, connection];
    next.workspaces = { ...data.workspaces, [repo]: target };
  } else {
    if (identityCopy) next.localIdentities = [...data.localIdentities, identityCopy];
    if (connection) next.scratch = [...data.scratch, connection];
  }
  await updateData(next);
}

$("copy-vault-target").onchange = () => { $("copy-vault-submit").disabled = false; };
$("copy-vault-cancel").onclick = () => $("copy-vault-dialog").close();
$("copy-vault-dialog").addEventListener("cancel", event => {
  if ($("copy-vault-cancel").disabled) event.preventDefault();
});
$("copy-vault-form").onsubmit = async event => {
  event.preventDefault();
  if ($("copy-vault-submit").disabled) return;
  const repo = $("copy-vault-target").value;
  const controls = [$("copy-vault-submit"), $("copy-vault-target"), $("copy-vault-cancel")];
  controls.forEach(control => control.disabled = true);
  signal("copy-vault-status", "");
  try {
    await copyVaultEntry(vaultCopy, repo);
    $("copy-vault-dialog").close();
    render();
    toast("Copied to " + vaultLabel(repo) + ".");
  } catch (error) {
    signal("copy-vault-status", error.message, "error");
  } finally {
    controls.forEach(control => control.disabled = false);
  }
};

let identityEdit, identityKeyCheckSeq = 0;
function showIdentityPublicKey(info) {
  const box = $("identity-public-key-box");
  if (!box) return;
  if (!info?.publicKey) {
    box.hidden = true;
    $("identity-public-key").value = "";
    $("identity-fingerprint").textContent = "";
    return;
  }
  box.hidden = false;
  $("identity-public-key").value = info.publicKey;
  $("identity-fingerprint").textContent = (info.fingerprint || "") + (info.encrypted ? " · Passphrase protected" : "");
}

function inspectIdentityKeyField() {
  const pem = $("identity-key").value.trim();
  const seq = ++identityKeyCheckSeq;
  if (!pem || !platform.sshKeyCheck) {
    showIdentityPublicKey(null);
    return;
  }
  platform.sshKeyCheck(pem).then(info => {
    if (seq === identityKeyCheckSeq) showIdentityPublicKey(info);
  }).catch(() => {
    if (seq === identityKeyCheckSeq) showIdentityPublicKey(null);
  });
}

function editIdentity(identity) {
  if (!editAvailable()) return;
  const state = {
    id: identity?.id || crypto.randomUUID(), repo: data.repo, deviceOnly: Boolean(identity?.deviceOnly),
    opened: identity ? { ...identity } : null, openedCreds: { password: "", key: "" }, loadedCreds: !identity?.credentials
  };
  identityEdit = state;
  $("identity-form").reset();
  showIdentityPublicKey(null);
  if ($("identity-generate-key")) $("identity-generate-key").hidden = !platform.sshKeyGenerate;
  $("identity-editor-title").textContent = identity ? "Edit identity" : "New identity";
  $("identity-editor-vault").textContent = vaultLabel(state.repo);
  $("identity-name").value = identity?.name || "";
  $("identity-user").value = identity?.user || "";
  $("identity-delete").hidden = !identity;
  $("identity-history").hidden = !identity || !state.repo || state.deviceOnly;
  signal("identity-status", "");
  const hasCredentials = Boolean(identity?.credentials);
  $("identity-save").disabled = hasCredentials;
  openDialog($("identity-editor"), $("identity-name"));
  if (!hasCredentials) return;
  readIdentity(identity).then(({ password, key }) => {
    if (identityEdit !== state) return;
    state.openedCreds = { password: password || "", key: (key || "").trim() };
    state.loadedCreds = true;
    $("identity-password").value = password || "";
    $("identity-key").value = key || "";
    $("identity-save").disabled = false;
    inspectIdentityKeyField();
  }).catch(() => {
    if (identityEdit !== state) return;
    state.loadedCreds = false;
    signal("identity-status", "Hopline could not read the saved credentials. You can replace them here.", "error");
    $("identity-save").disabled = false;
  });
}

if ($("identity-key")) $("identity-key").addEventListener("input", inspectIdentityKeyField);
if ($("identity-generate-key")) {
  $("identity-generate-key").onclick = async () => {
    if (!platform.sshKeyGenerate || $("identity-save").disabled) return;
    if ($("identity-key").value.trim()) {
      const ok = await confirmAction({
        title: "Replace existing key?",
        object: $("identity-name").value.trim() || "This identity",
        description: "Generates a new Ed25519 key in this editor. The previous key stays until you save.",
        action: "Generate new key", destructive: false
      });
      if (!ok) return;
    }
    const btn = $("identity-generate-key");
    btn.disabled = true;
    signal("identity-status", "");
    try {
      const comment = $("identity-name").value.trim() || "hopline";
      const generated = await platform.sshKeyGenerate(comment);
      $("identity-key").value = generated.privateKey;
      showIdentityPublicKey({ publicKey: generated.publicKey, fingerprint: generated.fingerprint, encrypted: false });
      signal("identity-status", "Generated a new Ed25519 key. Save the identity to keep it.", "success");
    } catch (error) {
      signal("identity-status", error.message, "error");
    } finally {
      btn.disabled = false;
    }
  };
}
if ($("identity-copy-public")) {
  $("identity-copy-public").onclick = async () => {
    const pub = $("identity-public-key").value;
    if (!pub) return;
    try {
      await navigator.clipboard.writeText(pub);
      toast("Public key copied.");
    } catch {
      $("identity-public-key").select();
      signal("identity-status", "Select and copy the public key above.", "warning");
    }
  };
}

$("new-identity").onclick = () => editIdentity();
$("identity-close").onclick = () => $("identity-editor").close();
$("identity-editor").addEventListener("close", () => {
  if ($("identity-editor").open) return;
  identityEdit = undefined;
  $("identity-form").reset();
  if (typeof queuedSyncs !== "undefined" && queuedSyncs.size) scheduleSync([], 500);
});
$("identity-form").onsubmit = async event => {
  event.preventDefault();
  const state = identityEdit;
  if (!state || $("identity-save").disabled) return;
  $("identity-save").disabled = true;
  try {
    const id = state.id;
    let name = $("identity-name").value.trim(), user = $("identity-user").value.trim();
    let password = $("identity-password").value, key = $("identity-key").value.trim();
    const latest = state.opened ? allIdentities(state.repo).find(item => item.id === id) : null;
    if (state.opened && latest) {
      const latestCreds = await readIdentity(latest).catch(() => null);
      if (latestCreds && state.loadedCreds) {
        const openedPortable = { id, name: state.opened.name || "", user: state.opened.user || "",
          password: state.openedCreds.password || "", key: state.openedCreds.key || "" };
        const editedPortable = { id, name, user, password, key };
        const currentPortable = { id, name: latest.name || "", user: latest.user || "",
          password: latestCreds.password || "", key: (latestCreds.key || "").trim() };
        const merged = mergeOpenedEdit(openedPortable, editedPortable, currentPortable, { kind: "identities" });
        ({ name, user, password, key } = merged);
      }
    }
    const identity = await prepareIdentity(id, name, user, { password, key });
    if (identityEdit !== state || !$("identity-editor").open) return;
    if (state.deviceOnly) identity.deviceOnly = true;
    else if (state.repo) identity.relay = true;
    await saveIdentity(identity, state.repo);
    if (identityEdit !== state) return;
    render();
    $("identity-editor").close();
    toast("Identity saved.");
  } catch (error) {
    if (identityEdit === state) signal("identity-status", error.message, "error");
  } finally {
    if (identityEdit === state) $("identity-save").disabled = false;
  }
};
$("identity-history").onclick = () => {
  if (identityEdit?.repo && identityEdit?.id && !identityEdit.deviceOnly)
    openEntryHistory(identityEdit.repo, "identities", identityEdit.id, $("identity-name").value.trim() || "Identity");
};
$("identity-delete").onclick = async () => {
  if (!identityEdit) return;
  const { id, deviceOnly, repo } = identityEdit;
  if (!await confirmAction({ title: "Delete identity?", object: $("identity-name").value.trim(),
    description: "Moves this identity to Recently deleted in " + vaultLabel(repo) + " for 30 days. Connections using it will ask for sign-in details.",
    action: "Delete identity" }) || identityEdit?.id !== id) return;
  // Keep repository links intact so restoring from trash or a resync keeps their original identity.
  try {
    const existing = allIdentities(repo).find(item => item.id === id);
    if (!existing) throw Error("This identity is no longer in the vault.");
    await moveToTrash("identities", deviceOnly ? { ...existing, deviceOnly: true } : existing, repo);
    render();
    $("identity-editor").close();
    toast("Identity moved to Recently deleted.");
  } catch (error) { signal("identity-status", error.message, "error"); }
};

let editingRepo = "";
function edit(row) {
  if (!editAvailable()) return;
  editing = row ? JSON.parse(JSON.stringify(row)) : undefined;
  editingRepo = data.repo;
  $("editor-title").textContent = row ? "Edit connection" : "New connection";
  $("editor-subtitle").textContent = row?.needsReview ?
    "Review the saved host and port before connecting." :
    "Save the details for an SSH host.";
  for (const key of ["name", "host", "user", "port"]) $(key).value = row?.[key] || (key === "port" ? 22 : "");
  const select = $("connection-identity");
  select.replaceChildren(new Option("Ask when connecting", ""));
  const identities = allIdentities();
  for (const identity of identities) {
    select.append(new Option(identity.name, identity.id));
  }
  if (row?.identityId && !identities.some(identity => identity.id === row.identityId)) {
    select.append(new Option("Identity unavailable (keep link)", row.identityId));
  }
  select.value = row?.identityId || "";
  select.onchange();
  if ($("connection-sudo-fill")) $("connection-sudo-fill").checked = row?.offerSudoPassword === true;
  editingJumps = [...connectionJumpIds(row)];
  renderJumpList();
  $("connection-jumps-details").open = editingJumps.length > 0;
  editingForwards = (row?.forwards || []).map(forward => ({ ...forward }));
  renderForwardList();
  $("connection-forwards-details").open = editingForwards.length > 0;
  const forget = $("forget-host");
  forget.hidden = true;
  if (row) {
    const checkRow = row;
    void savedHoplineHost(checkRow).then(saved => {
      if (editing?.id !== checkRow.id || !$("editor").open) return;
      forget.hidden = !saved;
      $("editor-overflow-wrap").hidden = forget.hidden && $("connection-history").hidden;
    }).catch(() => {});
  }
  forget.onclick = async () => {
    closeConnectionMenu();
    if (!await confirmAction({ title: "Forget trusted host key?", object: row.name + " (" + row.host + ")",
      description: "Verify the server fingerprint the next time you connect.", action: "Forget host key" })) return;
    await removeHostTrust(hostTrustKey(row));
    forget.hidden = true;
    $("editor-overflow-wrap").hidden = forget.hidden && $("connection-history").hidden;
    signal("editor-status", "Host key forgotten.", "success");
  };
  $("remove").hidden = !editing;
  $("remove").textContent = "Delete";
  $("connection-history").hidden = !editing || !data.repo;
  $("editor-overflow-wrap").hidden = forget.hidden && $("connection-history").hidden;
  signal("editor-status", "");
  openDialog($("editor"), $("name"));
}
wireToolbarOverflow("editor-overflow", "editor-overflow-panel");
$("connection-identity").onchange = () => {
  const user = identityFor({ identityId: $("connection-identity").value })?.user;
  $("user").placeholder = user ? user + " from identity" : "Optional";
};
// The editor's jump hosts, nearest first (at most maxJumpHosts).
let editingJumps = [];
function renderJumpList(focus) {
  const candidates = all().filter(saved => saved.id !== editing?.id && !connectionJumpIds(saved).length);
  let hasUnavailable = false;
  const items = editingJumps.map((id, index) => {
    const number = index + 1;
    const select = node("select");
    select.id = "connection-jump-" + number;
    select.setAttribute("aria-label", "Jump host " + number);
    select.append(new Option("Choose a connection", ""), ...candidates.map(saved => new Option(saved.name, saved.id)));
    if (id && !candidates.some(saved => saved.id === id)) {
      hasUnavailable = true;
      select.append(new Option("Unavailable", id));
    }
    select.value = id;
    select.onchange = () => {
      editingJumps[index] = select.value;
      if ($("connection-jump-unavailable-help")) {
        $("connection-jump-unavailable-help").hidden = !editingJumps.some(hop => hop && !candidates.some(s => s.id === hop));
      }
    };
    const move = (to, label, text) => {
      const button = action(text, "icon-button jump-move", () => {
        [editingJumps[index], editingJumps[to]] = [editingJumps[to], editingJumps[index]];
        renderJumpList("connection-jump-" + (to + 1));
      });
      button.setAttribute("aria-label", label);
      button.title = label;
      button.disabled = to < 0 || to >= editingJumps.length;
      return button;
    };
    const remove = action("", "icon-button", () => {
      editingJumps.splice(index, 1);
      renderJumpList(editingJumps.length ? "connection-jump-" + Math.min(number, editingJumps.length) : "connection-jump-add");
    }, "close");
    remove.setAttribute("aria-label", "Remove jump host " + number);
    remove.title = "Remove jump host " + number;
    const item = node("li", "jump-item");
    item.append(node("span", "jump-number", String(number)), select,
      move(index - 1, "Move jump host " + number + " earlier", "↑"), move(index + 1, "Move jump host " + number + " later", "↓"), remove);
    return item;
  });
  $("connection-jump-list").replaceChildren(...items);
  $("connection-jump-list").hidden = !items.length;
  $("connection-jumps-summary").textContent = "Jump hosts (" + items.length + ")";
  if ($("connection-jump-unavailable-help")) $("connection-jump-unavailable-help").hidden = !hasUnavailable;
  $("connection-jump-add").hidden = editingJumps.length >= maxJumpHosts;
  $("connection-jump-add").lastChild.textContent = editingJumps.length ? "Add another jump host" : "Add jump host";
  if (focus) $(focus)?.focus();
}
$("connection-jump-add").onclick = () => {
  if (editingJumps.length >= maxJumpHosts) return;
  $("connection-jumps-details").open = true;
  editingJumps.push("");
  renderJumpList("connection-jump-" + editingJumps.length);
};

// The editor's tunnels (local forwards), as typed; profile() checks them on save.
let editingForwards = [];
function renderForwardList(focus) {
  const items = editingForwards.map((forward, index) => {
    const number = index + 1;
    const field = (key, label, type, placeholder) => {
      const input = node("input");
      input.id = "connection-forward-" + number + "-" + key;
      input.type = type;
      input.placeholder = placeholder;
      input.setAttribute("aria-label", label + ", tunnel " + number);
      if (type === "number") {
        input.inputMode = "numeric";
        input.min = key === "localPort" ? "1024" : "1";
        input.max = "65535";
      } else {
        input.autocapitalize = "none";
        input.spellcheck = false;
        input.maxLength = 253;
      }
      input.value = forward[key] ?? "";
      input.oninput = () => { editingForwards[index][key] = input.value; markForwardField(input, false); };
      return input;
    };
    const remove = action("", "icon-button", () => {
      editingForwards.splice(index, 1);
      renderForwardList(editingForwards.length ? "connection-forward-" + Math.min(number, editingForwards.length) + "-localPort" : "connection-forward-add");
    }, "close");
    remove.setAttribute("aria-label", "Remove tunnel " + number);
    remove.title = "Remove tunnel " + number;
    const item = node("li", "forward-item");
    // The host's placeholder is its default (an empty host saves as localhost); the ports have
    // no default, so their placeholders are labels rather than example values.
    item.append(field("localPort", "Local port", "number", "Local port"), node("span", "forward-arrow", "→"),
      field("remoteHost", "Remote host", "text", defaultForwardHost), node("span", "forward-colon", ":"),
      field("remotePort", "Remote port", "number", "Remote port"), remove);
    return item;
  });
  $("connection-forward-list").replaceChildren(...items);
  $("connection-forward-list").hidden = !items.length;
  $("connection-forwards-summary").textContent = "Tunnels (" + items.length + ")";
  $("connection-forward-add").hidden = editingForwards.length >= 16;
  if (focus) $(focus)?.focus();
}
function markForwardField(input, invalid) {
  input.classList.toggle("invalid", invalid);
  if (invalid) input.setAttribute("aria-invalid", "true");
  else input.removeAttribute("aria-invalid");
}
// Marks the tunnel field an error is about and moves the focus there.
function showForwardError(error) {
  document.querySelectorAll("#connection-forward-list input").forEach(input => markForwardField(input, false));
  if (!error?.forward) return;
  $("connection-forwards-details").open = true;
  const input = $("connection-forward-" + (error.forward.index + 1) + "-" + error.forward.field);
  if (!input) return;
  markForwardField(input, true);
  input.focus();
}
$("connection-forward-add").onclick = () => {
  if (editingForwards.length >= 16) return;
  $("connection-forwards-details").open = true;
  editingForwards.push({ localPort: "", remoteHost: "", remotePort: "" });
  renderForwardList("connection-forward-" + editingForwards.length + "-localPort");
};

function saveConnection(row, previous, repo = data.repo) {
  validateConnectionJump(row, all(repo));
  const list = mobile(repo);
  const exists = previous && list.some(item => item.id === previous.id);
  return setMobile(exists ? list.map(item => item.id === previous.id ? row : item) : [...list, row], repo);
}

$("profile-form").onsubmit = async event => {
  event.preventDefault();
  const submit = event.currentTarget.querySelector('[type="submit"]');
  if (submit.disabled) return;
  submit.disabled = true;
  try {
    const repo = editing ? editingRepo : data.repo;
    const latest = editing ? all(repo).find(item => item.id === editing.id) : null;
    // Start from the latest saved row (or opened row) so fields this editor does not show stay.
    const { jumpHostId, jumpHostIds, identityId, needsReview, forwards, offerSudoPassword, ...kept } = latest || editing || {};
    if (editingJumps.some(id => !id)) throw Error("Choose a connection for each jump host, or remove the empty one.");
    const submitted = profile({ ...kept, id: editing?.id || crypto.randomUUID(),
      name: $("name").value, host: $("host").value, user: $("user").value, port: $("port").value,
      identityId: $("connection-identity").value, jumpHostIds: editingJumps,
      ...($("connection-sudo-fill")?.checked ? { offerSudoPassword: true } : {}),
      ...(editingForwards.length ? { forwards: editingForwards } : {}) });
    const row = editing && latest
      ? mergeOpenedEdit(editing, submitted, latest, { kind: "connections", finish: profile })
      : submitted;
    await saveConnection(row, editing, repo);
    $("search").value = ""; render(); $("editor").close(); toast("Connection saved.");
  } catch (error) { signal("editor-status", error.message, "error"); showForwardError(error); }
  finally { submit.disabled = false; }
};
$("connection-history").onclick = () => {
  closeConnectionMenu(true);
  if (editing && editingRepo) openEntryHistory(editingRepo, "connections", editing.id, editing.name);
};
$("remove").onclick = async () => {
  if ($("remove").textContent === "Delete") {
    $("remove").textContent = "Confirm delete";
    signal("editor-status", "This connection will move to Recently deleted for 30 days" +
      (editingRepo ? " and sync across your devices." : "."));
    return;
  }
  if (!editing) return;
  try {
    const latest = all(editingRepo).find(item => item.id === editing.id) || editing;
    await moveToTrash("connections", latest, editingRepo);
    render(); $("editor").close(); toast("Connection moved to Recently deleted.");
  } catch (error) { signal("editor-status", error.message, "error"); }
};
$("cancel").onclick = $("close").onclick = () => $("editor").close();
$("editor").addEventListener("close", () => {
  if (typeof queuedSyncs !== "undefined" && queuedSyncs.size) scheduleSync([], 500);
});
$("new").onclick = () => edit();
$("search").oninput = render;
if ($("identity-search")) $("identity-search").oninput = renderIdentities;
document.querySelectorAll("[data-page]").forEach(button => button.onclick = () => page(button.dataset.page));

const syncFields = ["repository-step", "token-step", "vault-step"];
const setupTitles = ["Choose a private repository", "Create a GitHub access token", "Set up your vault key"];
let syncKeyRepo, keyRequest = 0;
let tokenRequest = 0;

function clearAccessTokenReveal() {
  ++tokenRequest;
  const field = $("token");
  if (field.type === "text") {
    field.value = "";
    field.type = "password";
    updateAccessTokenButton();
  }
}

function clearSyncSecrets() {
  ++keyRequest;
  clearAccessTokenReveal();
  $("token").value = $("hopline-key").value = "";
}

const entryVaultPickers = ["connection-repositories", "identity-repositories", "snippet-repositories"];
function renderRepositories() {
  const repos = Object.keys(data.workspaces).sort();
  $("saved-repositories").replaceChildren(new Option("Choose a remote vault", ""),
    ...repos.map(repo => new Option(repo, repo)));
  $("saved-repositories").options[0].disabled = true;
  for (const id of entryVaultPickers) {
    $(id).replaceChildren(...["", ...repos].map(repo => new Option(vaultLabel(repo), repo)));
    $(id).value = data.repo;
  }
  $("saved-repositories").value = data.repo;
  $("remove-vault").hidden = !data.repo;
}

function updateAccessTokenButton() {
  $("show-access-token").disabled = busy || vaultSwitching || Boolean($("token").value);
}

function updateSyncFields() {
  let repo;
  try { repo = repoName($("repository").value); }
  catch { /* The repository is still being entered. */ }
  if (syncKeyRepo !== repo) {
    syncKeyRepo = repo;
    clearSyncSecrets();
  }
  if (!$("hopline-key").value) {
    $("hopline-key").type = "password";
    $("hopline-key-backup").hidden = true;
  }
  const saved = repo && workspace(repo);
  $("token").placeholder = saved?.accessToken ? "Saved on this device" : "Paste your GitHub token";
  $("show-access-token").hidden = !saved?.accessToken;
  updateAccessTokenButton();
  $("hopline-key").placeholder = saved?.relayVaultKey ? "Saved on this device" : "Paste your Hopline vault key";
  $("create-hopline-key").textContent = saved?.relayVaultKey ? "Show saved key" : "Create vault key";
  $("create-hopline-key").disabled = busy || !repo || Boolean($("hopline-key").value);
  for (const id of ["saved-repositories", ...entryVaultPickers, "open-local-vault",
    "add-repository", "remove-vault", "open-setup", "sync-now", "resync"]) {
    $(id).disabled = busy || vaultSwitching;
  }
  if (!data.repo) $("resync").disabled = true;
}

function showSetup(step, focus = true) {
  setupStep = step;
  $("sync-title").textContent = step ? "Set up Hopline" : "Vault";
  $("sync-intro").textContent = step ? "Connect Hopline to GitHub to sync your connections, identities, and snippets." :
    "Manage vaults on this device and on GitHub.";
  $("sync-heading").textContent = step ? setupTitles[step - 1] : "Remote vaults";
  $("setup-progress").textContent = step ? "Step " + step + " of " + setupTitles.length : "";
  for (const id of ["setup-progress", "repository-help", "setup-actions"]) $(id).hidden = !step;
  for (const id of ["sync-info", "open-setup", "local-vaults", "repository-picker"]) $(id).hidden = Boolean(step);
  $("sync-actions").hidden = Boolean(step) || !data.repo;
  $("saved-repositories").parentElement.hidden = !Object.keys(data.workspaces).length;
  syncFields.forEach((id, index) => $(id).hidden = step ? step !== index + 1 : !data.repo || index === 0);
  if ($("token-step").hidden) clearAccessTokenReveal();
  $("setup-back").hidden = step < 2;
  $("setup-import-backup").hidden = step !== 1;
  $("setup-next").textContent = step === setupTitles.length ? "Connect and sync" : "Continue";
  renderSyncStatus();
  if (!$("sync").hidden) page("sync");
  if (focus) $("sync-heading").focus();
}

function finishSync(repo) {
  $("repository").value = repo;
  clearSyncSecrets();
  renderRepositories();
  showSetup(0, Boolean(setupStep && !$("sync").hidden));
  updateSyncFields();
}

function showSavedAccess() {
  signal("sync-status", !data.repo ? "" : workspace().accessToken ?
    "Repository and access token saved on this device." : "Repository saved on this device. Enter your token to sync.");
}

function syncChangeSummary({ connections, identities, snippets, trash }) {
  const count = (items, singular, plural) => items?.size && items.size + " " + (items.size === 1 ? singular : plural);
  const parts = [count(connections, "connection", "connections"), count(identities, "identity", "identities"),
    count(snippets, "snippet", "snippets")].filter(Boolean);
  if (!parts.length && trash?.size) parts.push(count(trash, "deleted item", "deleted items"));
  return vaultListFormat.format(parts);
}

const vaultListFormat = new Intl.ListFormat("en");

const exitWarning = $("exit-warning");
$("exit-stay").onclick = () => exitWarning.close();
$("exit-confirm").onclick = () => {
  exitWarning.close();
  platform.leave?.();
};
$("exit-sync").onclick = async () => {
  exitWarning.close();
  const repo = unsyncedVaults.has(data.repo) ? data.repo : unsyncedVaults.keys().next().value;
  if (repo && repo !== data.repo) await switchVault(repo);
  if (setupStep && !busy) finishSync(data.repo);
  page("sync");
  syncAllSoon(0);
};

window.hoplineBack = async () => {
  const dialog = document.activeElement?.closest("dialog[open]") ||
    Array.from(document.querySelectorAll("dialog[open]")).at(-1);
  if (dialog) {
    if (dialog.dispatchEvent(new Event("cancel", { cancelable: true })) && dialog.open) dialog.close();
    return;
  }
  if (!$("file-editor-page").hidden) {
    if (!fileEditorCode.closePanel()) closeFileEditor();
    return;
  }
  if (!$("snippets-back").hidden) {
    $("snippets-back").click();
    return;
  }
  if (!$("terminal").hidden) {
    page("connections");
    return;
  }
  await vaultReady;
  await deviceVaultWrites;
  if (exitWarning.open) return;
  if (!unsyncedVaults.size) {
    platform.leave?.();
    return;
  }
  $("exit-vaults").replaceChildren(...Array.from(unsyncedVaults, ([repo, changes]) =>
    node("li", "", repo + " · " + syncChangeSummary(changes))));
  openDialog(exitWarning, $("exit-stay"));
};

const syncControls = $("sync-form").querySelectorAll("input, textarea, button, select");
function setSyncBusy(value) {
  busy = value;
  syncControls.forEach(control => control.disabled = value);
  updateSyncFields();
}

function syncErrorMessage(error) {
  return ["TypeError", "TimeoutError"].includes(error.name) ?
    "Could not reach GitHub. Check your connection and try again." : error.message;
}

$("repository").oninput = updateSyncFields;
$("token").oninput = () => {
  ++tokenRequest;
  if (!$("token").value) $("token").type = "password";
  updateAccessTokenButton();
};
$("hopline-key").oninput = updateSyncFields;
$("show-access-token").onclick = async () => {
  const repo = syncKeyRepo;
  const saved = workspace(repo).accessToken;
  if (!saved || $("show-access-token").disabled) return;
  const request = ++tokenRequest;
  try {
    const token = await readDeviceSecret("github-token:" + repo, saved);
    if (request !== tokenRequest || $("show-access-token").disabled || $("token-step").hidden) return;
    const field = $("token");
    field.type = "text";
    field.value = token;
    updateAccessTokenButton();
    field.focus();
    field.select();
  } catch {
    if (request === tokenRequest)
      signal("sync-status", "Hopline could not open the saved GitHub token. Paste your token again.", "error");
  }
};
$("create-hopline-key").onclick = async () => {
  const repo = syncKeyRepo;
  const request = ++keyRequest;
  const saved = workspace(repo).relayVaultKey;
  try {
    const key = saved ? await readDeviceSecret("relay-vault:" + repo, saved) : createRelayVaultKey();
    if (busy || request !== keyRequest || $("hopline-key").value) return;
    $("hopline-key").type = "text";
    $("hopline-key").value = key;
    $("hopline-key-backup").hidden = false;
    updateSyncFields();
    $("hopline-key").focus();
    $("hopline-key").select();
  } catch {
    if (request === keyRequest && !busy)
      signal("sync-status", "Hopline could not open the saved Hopline vault key. Paste your backup key.", "error");
  }
};
async function switchVault(repo) {
  if (busy || vaultSwitching || (repo && !Object.hasOwn(data.workspaces, repo))) {
    renderRepositories();
    return false;
  }
  if (repo === data.repo) return true;
  vaultSwitching = true;
  updateSyncFields();
  try {
    await updateData({ ...data, repo });
    $("search").value = "";
    if ($("identity-search")) $("identity-search").value = "";
    $("snippet-search").value = "";
    finishSync(repo);
    showSavedAccess();
    $("sync-notice").hidden = syncNotice?.repo !== repo;
    render();
    return true;
  } catch (error) {
    renderRepositories();
    toast(error.message);
    return false;
  } finally {
    vaultSwitching = false;
    updateSyncFields();
  }
}
$("saved-repositories").onchange = () => switchVault($("saved-repositories").value);
for (const id of entryVaultPickers) $(id).onchange = () => switchVault($(id).value);
$("open-local-vault").onclick = async () => {
  if (await switchVault("")) page("connections");
};
const removeVaultWarning = $("remove-vault-warning");
$("remove-vault").onclick = () => {
  if (!data.repo || busy || vaultSwitching) return;
  $("remove-vault-title").textContent = "Remove " + data.repo + " from this device?";
  openDialog(removeVaultWarning, $("remove-vault-cancel"));
};
$("remove-vault-cancel").onclick = () => removeVaultWarning.close();
$("remove-vault-confirm").onclick = async () => {
  const repo = data.repo;
  if (!repo || busy || vaultSwitching) return;
  vaultSwitching = true;
  removeVaultWarning.close();
  updateSyncFields();
  try {
    if (typeof cancelVaultSync === "function") await cancelVaultSync(repo);
    await deviceVaultWrites;
    const ws = data.workspaces?.[repo];
    const removedConns = [
      ...(ws?.local || []),
      ...(ws?.base || []),
      ...(ws?.trash || []).filter(item => item.kind === "connections" && item.entry).map(item => item.entry)
    ];
    const removedIds = [
      ...(ws?.relayIdentities || []),
      ...(ws?.deviceIdentities || []),
      ...(ws?.trash || []).filter(item => item.kind === "identities" && item.entry).map(item => item.entry),
      ...(ws?.deviceTrash || []).filter(item => item.kind === "identities" && item.entry).map(item => item.entry)
    ];
    const workspaces = { ...data.workspaces };
    delete workspaces[repo];
    await updateData({ ...data, repo: "", workspaces,
      snapshots: (data.snapshots || []).filter(item => item.repo !== repo) }, { fromSync: true });
    if (typeof purgeVaultMetadata === "function") await purgeVaultMetadata(repo, removedConns, removedIds).catch(() => {});
    $("search").value = "";
    if ($("identity-search")) $("identity-search").value = "";
    if ($("snippet-search")) $("snippet-search").value = "";
    finishSync("");
    render();
    signal("sync-status", "Removed " + repo + " from this device.", "success");
  } catch (error) {
    signal("sync-status", error.message, "error");
  } finally {
    if (typeof releaseVaultRemoval === "function") releaseVaultRemoval(repo);
    vaultSwitching = false;
    updateSyncFields();
    if (!data.repo) $("add-repository").focus();
  }
};
$("add-repository").onclick = () => {
  if (busy) return;
  $("repository").value = "";
  clearSyncSecrets();
  updateSyncFields();
  signal("sync-status", "");
  showSetup(1);
};
$("open-setup").onclick = () => {
  if (busy) return;
  signal("sync-status", "");
  showSetup(1);
};
$("setup-back").onclick = () => showSetup(setupStep - 1);
$("setup-skip").onclick = () => {
  save("hopline-setup-skipped", true);
  showSetup(0, false);
  finishSync(data.repo);
  showSavedAccess();
  page("connections");
};
$("sync-form").onsubmit = event => {
  event.preventDefault();
  if (busy) return;
  if (!setupStep || setupStep === setupTitles.length) {
    syncFromPage();
    return;
  }
  try {
    const repo = repoName($("repository").value);
    if (setupStep === 2 && !$("token").value.trim() && !workspace(repo).accessToken)
      throw Error("Paste your GitHub access token.");
    signal("sync-status", "");
    showSetup(setupStep + 1);
  } catch (error) { signal("sync-status", error.message, "error"); }
};
const vaultReady = Promise.resolve().then(async () => {
  try {
    await startDeviceProtection(() => loadDeviceVault(data, { verifyOnly: true }));
    await finishDeviceKeyRotation(deviceProtection);
    data = await loadDeviceVault(data);
    await pruneDeviceVaultFiles().catch(() => {});
    await updateSyncWarnings();
    finishSync(data.repo);
    showSavedAccess();
    if (!deviceVaultIndex && !data.repo && !Object.keys(data.workspaces).length && !data.scratch.length &&
        !data.localIdentities.length && read("hopline-setup-skipped", false) !== true) {
      page("sync");
      showSetup(1, false);
    } else page("connections");
    render();
    renderDeviceProtection();
    noteDeviceActivity();
    if (typeof rehydrateTunnels === "function") void rehydrateTunnels();
    document.querySelector(".shell").inert = false;
    // Once, after the Tauri Android app replaced the hand-built one: its data is not visible.
    if (platform.takeUpdateNotice) platform.takeUpdateNotice().then(updated => {
      if (!updated) return;
      $("setup-update-note").hidden = false;
      page("sync");
    }).catch(() => {});
    return true;
  } catch (error) {
    identityStorageKey = undefined;
    toast("Hopline could not open the local vault. " + error.message);
    $("toast").setAttribute("role", "alert");
    clearTimeout(toastTimer);
    return false;
  }
});

// ---- Import from OpenSSH config --------------------------------------------------------------
let sshImportState = null;

function renderSshImportPreview() {
  const state = sshImportState;
  const list = $("ssh-import-list");
  const warnings = $("ssh-import-warnings");
  const controls = $("ssh-import-controls");
  const keysWrap = $("ssh-import-keys-wrap");
  const submit = $("ssh-import-submit");
  if (!state || !list) return;

  list.replaceChildren();
  const entries = state.parsed?.entries || [];
  const unsupported = state.parsed?.unsupportedOptions || [];
  if (unsupported.length) {
    warnings.hidden = false;
    warnings.textContent = "Ignored unsupported options: " + unsupported.join(", ");
  } else {
    warnings.hidden = true;
  }

  const hasReadableKeys = entries.some(e => e.identityFile?.info?.exists);
  keysWrap.hidden = !hasReadableKeys;
  controls.hidden = !entries.length;
  $("ssh-import-source-label").hidden = !state.sourceLabel;
  $("ssh-import-source-label").textContent = state.sourceLabel || "";

  const updateSummary = () => {
    const chosen = entries.filter(e => e.selected && e.valid);
    const already = entries.filter(e => e.alreadyInVault).length;
    $("ssh-import-summary").textContent = chosen.length + " of " + entries.length + " selected" +
      (already ? " (" + already + " already in vault)" : "");
    submit.disabled = !chosen.length || state.importing;
    submit.textContent = chosen.length
      ? "Import " + chosen.length + (chosen.length === 1 ? " connection" : " connections")
      : "Import";
  };

  for (const entry of entries) {
    const li = node("li", "ssh-import-item");
    const rowLabel = node("label", "ssh-import-label");
    const box = node("input");
    box.type = "checkbox";
    box.checked = Boolean(entry.selected && entry.valid);
    box.disabled = !entry.valid || Boolean(state.importing);
    box.setAttribute("aria-label", "Import " + entry.name);
    box.onchange = () => {
      entry.selected = box.checked;
      updateSummary();
    };
    const body = node("div", "ssh-import-item-body");
    const head = node("div", "ssh-import-item-head");
    head.append(node("strong", "", entry.name));
    if (entry.alreadyInVault) head.append(node("span", "state-pill", "Already in vault"));
    if (entry.isJumpTarget) head.append(node("span", "state-pill", "Jump target"));
    if (!entry.valid) head.append(node("span", "state-pill failed", "Invalid"));
    const ep = (entry.user ? entry.user + "@" : "") + entry.host + (entry.port === 22 ? "" : ":" + entry.port);
    const details = [ep];
    if (entry.identityFile) {
      const displayPath = entry.identityFile.info?.path || entry.identityFile.raw || entry.identityFile.label;
      details.push("Key: " + displayPath + (entry.identityFile.info && !entry.identityFile.info.exists ? " (not found)" : ""));
    }
    body.append(head, node("div", "row-meta", details.join(" · ")));
    const topo = [];
    if (entry.jumpRefs?.length) topo.push("via " + entry.jumpRefs.join(" → "));
    if (entry.forwards?.length) {
      const shown = entry.forwards.slice(0, 3).map(f => ":" + f.localPort).join(", ");
      topo.push("tunnel " + shown + (entry.forwards.length > 3 ? " +" + (entry.forwards.length - 3) : ""));
    }
    if (topo.length) body.append(node("div", "row-topology", topo.join(" · ")));
    if (!entry.valid && entry.invalidReason) body.append(node("small", "sync-warning", entry.invalidReason));
    rowLabel.append(box, body);
    li.append(rowLabel);
    list.append(li);
  }
  updateSummary();
}

function loadSshImportBundle(bundle, sourceLabel) {
  if (!sshImportState) return;
  const repo = sshImportState.repo;
  sshImportState.bundle = bundle;
  sshImportState.sourceLabel = sourceLabel;
  sshImportState.parsed = parseSshConfig(bundle, all(repo), allIdentities(repo));
  // For external/chosen files, keep private key import unchecked by default so an untrusted config
  // cannot silently ingest keys unless the user explicitly opts in after reviewing full paths.
  $("ssh-import-keys").checked = !(typeof bundle === "object" && bundle?.external);
  if (!sshImportState.parsed.entries.length) {
    signal("ssh-import-status", "No concrete Host entries found in this SSH config.");
  } else {
    signal("ssh-import-status", "");
  }
  renderSshImportPreview();
}

async function openSshConfigImport() {
  if (!editAvailable()) return;
  closeConnectionMenu(true);
  const repo = data.repo;
  sshImportState = { repo, bundle: null, parsed: null, sourceLabel: "", importing: false };
  $("ssh-import-vault").textContent = "Importing into " + vaultLabel(repo);
  $("ssh-import-default").hidden = !platform.capabilities.sshConfigDefault;
  $("ssh-import-paste-wrap").hidden = Boolean(platform.capabilities.sshConfigDefault);
  $("ssh-import-paste").value = "";
  $("ssh-import-keys").checked = true;
  $("ssh-import-list").replaceChildren();
  $("ssh-import-warnings").hidden = true;
  $("ssh-import-controls").hidden = true;
  $("ssh-import-keys-wrap").hidden = true;
  $("ssh-import-source-label").hidden = true;
  $("ssh-import-submit").disabled = true;
  signal("ssh-import-status", "");
  openDialog($("ssh-import-dialog"), $("ssh-import-choose"));

  if (platform.capabilities.sshConfigDefault && platform.sshConfigRead) {
    signal("ssh-import-status", "Reading ~/.ssh/config…");
    try {
      const bundle = await platform.sshConfigRead(null);
      if (!sshImportState || !$("ssh-import-dialog").open) return;
      if (!bundle?.found) {
        signal("ssh-import-status", "No ~/.ssh/config found. Choose a file or paste SSH config text.");
        return;
      }
      loadSshImportBundle(bundle, bundle.rootPath + (bundle.files.length > 1 ? " (+" + (bundle.files.length - 1) + " included)" : ""));
    } catch (error) {
      if (sshImportState) signal("ssh-import-status", error.message, "error");
    }
  }
}

if ($("connections-import-ssh")) $("connections-import-ssh").onclick = () => void openSshConfigImport();
if ($("ssh-import-close")) $("ssh-import-close").onclick = () => { if (!sshImportState?.importing) $("ssh-import-dialog").close(); };
if ($("ssh-import-cancel")) $("ssh-import-cancel").onclick = () => { if (!sshImportState?.importing) $("ssh-import-dialog").close(); };
if ($("ssh-import-dialog")) {
  $("ssh-import-dialog").addEventListener("cancel", event => { if (sshImportState?.importing) event.preventDefault(); });
  $("ssh-import-dialog").addEventListener("close", () => {
    sshImportState = null;
    platform.sshConfigClearKeys?.();
    if (typeof queuedSyncs !== "undefined" && queuedSyncs.size) scheduleSync([], 500);
  });
}
if ($("ssh-import-default")) {
  $("ssh-import-default").onclick = async () => {
    if (!platform.sshConfigRead || !sshImportState || sshImportState.importing) return;
    signal("ssh-import-status", "Reading ~/.ssh/config…");
    try {
      const bundle = await platform.sshConfigRead(null);
      if (!sshImportState) return;
      if (!bundle?.found) signal("ssh-import-status", "No ~/.ssh/config found. Choose a file or paste text.");
      else loadSshImportBundle(bundle, bundle.rootPath + (bundle.files.length > 1 ? " (+" + (bundle.files.length - 1) + " included)" : ""));
    } catch (error) { signal("ssh-import-status", error.message, "error"); }
  };
}
if ($("ssh-import-paste-toggle")) {
  $("ssh-import-paste-toggle").onclick = () => {
    $("ssh-import-paste-wrap").hidden = !$("ssh-import-paste-wrap").hidden;
    if (!$("ssh-import-paste-wrap").hidden) $("ssh-import-paste").focus();
  };
}
if ($("ssh-import-parse")) {
  $("ssh-import-parse").onclick = () => {
    const text = $("ssh-import-paste").value;
    if (!text.trim()) { signal("ssh-import-status", "Paste an OpenSSH config first.", "error"); return; }
    loadSshImportBundle(text, "Pasted SSH config");
  };
}
if ($("ssh-import-choose")) {
  $("ssh-import-choose").onclick = async () => {
    if (!sshImportState || sshImportState.importing) return;
    try {
      if (platform.chooseDocument && platform.sshConfigRead) {
        const ref = await platform.chooseDocument({ closed: false }, false, "config");
        if (!ref || !sshImportState) return;
        const bundle = await platform.sshConfigRead(ref);
        if (!sshImportState) return;
        loadSshImportBundle(bundle, bundle.rootPath + (bundle.files.length > 1 ? " (+" + (bundle.files.length - 1) + " included)" : ""));
      } else {
        const input = node("input");
        input.type = "file";
        input.onchange = async () => {
          const file = input.files?.[0];
          if (!file || !sshImportState) return;
          loadSshImportBundle(await file.text(), file.name);
        };
        input.click();
      }
    } catch (error) {
      if (sshImportState) signal("ssh-import-status", error.message, "error");
    }
  };
}
if ($("ssh-import-all")) {
  $("ssh-import-all").onclick = () => {
    for (const e of sshImportState?.parsed?.entries || []) if (e.valid && !e.alreadyInVault) e.selected = true;
    renderSshImportPreview();
  };
}
if ($("ssh-import-none")) {
  $("ssh-import-none").onclick = () => {
    for (const e of sshImportState?.parsed?.entries || []) e.selected = false;
    renderSshImportPreview();
  };
}
if ($("ssh-import-submit")) {
  $("ssh-import-submit").onclick = async () => {
    const state = sshImportState;
    if (!state || state.importing || !state.parsed) return;
    const chosen = state.parsed.entries.filter(e => e.selected && e.valid);
    if (!chosen.length) return;
    state.importing = true;
    renderSshImportPreview();
    signal("ssh-import-status", "Importing…");
    try {
      const repo = state.repo;
      const byAlias = new Map(state.parsed.entries.map(e => [e.alias, e]));
      const existing = all(repo);
      const idUserById = new Map(allIdentities(repo).map(id => [id.id, (id.user || "").trim()]));
      const findExisting = (entry, directOnly = false) => existing.find(row =>
        (!directOnly || !connectionJumpIds(row).length) &&
        row.host.toLowerCase() === entry.host.toLowerCase() &&
        (row.port || 22) === entry.port &&
        ((row.user || idUserById.get(row.identityId) || "").trim() === entry.user));

      // Ensure every jump hop referenced by a chosen entry is also imported if not already a direct host in vault.
      const toImport = new Map();
      const enqueue = entry => {
        if (!entry || toImport.has(entry.alias)) return;
        for (const hopAlias of entry.jumpRefs || []) {
          const hop = byAlias.get(hopAlias);
          if (hop && !findExisting(hop, true)) enqueue(hop);
        }
        toImport.set(entry.alias, entry);
      };
      for (const entry of chosen) enqueue(entry);

      // Prepare distinct referenced IdentityFile keys in memory first (atomic commit at the end).
      // Only import private keys for hosts the user explicitly selected (never unchecked jump hops).
      const chosenAliases = new Set(chosen.map(e => e.alias));
      const importKeys = $("ssh-import-keys").checked && Boolean(platform.sshConfigReadKey);
      const keyIdentityByPath = new Map(); // canonical path -> { id } | { skipped: true }
      const existingNames = new Set(allIdentities(repo).map(i => i.name.toLowerCase()));
      const newIdentities = [];
      let skippedEncryptedCount = 0;
      if (importKeys) {
        for (const entry of toImport.values()) {
          if (!chosenAliases.has(entry.alias)) continue;
          const keyPath = entry.identityFile?.info?.exists ? entry.identityFile.info.path : "";
          if (!keyPath || keyIdentityByPath.has(keyPath)) continue;
          try {
            const loaded = await platform.sshConfigReadKey(keyPath);
            let pem = loaded.pem;
            if (loaded.encrypted) {
              let decrypted = null;
              let promptNote = "Enter the passphrase once to import this encrypted key, or Cancel to skip the key.";
              for (;;) {
                try {
                  const ans = await connectionPrompt({ closed: false }, {
                    title: "Passphrase for " + loaded.name,
                    description: promptNote,
                    label: "Private key passphrase",
                    secret: true
                  });
                  decrypted = await platform.sshKeyDecrypt(pem, ans.value);
                  break;
                } catch (err) {
                  if (err?.message === "SSH connection canceled.") {
                    decrypted = null;
                    break;
                  }
                  promptNote = err?.message || "Incorrect passphrase. Try again or Cancel to skip.";
                }
              }
              if (!decrypted) {
                keyIdentityByPath.set(keyPath, { skipped: true });
                skippedEncryptedCount++;
                continue;
              }
              pem = decrypted;
            }
            const id = crypto.randomUUID();
            let baseName = loaded.name.slice(0, 90);
            let idName = baseName;
            for (let n = 2; existingNames.has(idName.toLowerCase()); n++) {
              idName = (baseName.slice(0, 82) + " (" + n + ")").trim();
            }
            existingNames.add(idName.toLowerCase());
            const identity = await prepareIdentity(id, idName, "", { password: "", key: pem });
            if (repo) identity.relay = true;
            newIdentities.push(identity);
            keyIdentityByPath.set(keyPath, { id: identity.id });
          } catch {
            keyIdentityByPath.set(keyPath, { skipped: true });
          }
        }
      }

      // Prepare and validate all connections before committing anything: direct hosts first.
      const savedIdByAlias = new Map();
      const ordered = [...toImport.values()].sort((a, b) => (a.jumpRefs?.length || 0) - (b.jumpRefs?.length || 0));
      const newConnections = [];
      for (const entry of ordered) {
        const jumpHostIds = [];
        for (const hopAlias of entry.jumpRefs || []) {
          const hop = byAlias.get(hopAlias);
          const hopId = savedIdByAlias.get(hopAlias) || (hop && findExisting(hop, true)?.id);
          if (hopId) jumpHostIds.push(hopId);
        }
        const keyPath = chosenAliases.has(entry.alias) && entry.identityFile?.info?.exists ? entry.identityFile.info.path : "";
        const keyRes = keyPath ? keyIdentityByPath.get(keyPath) : null;
        const row = profile({
          id: crypto.randomUUID(),
          name: entry.name,
          host: entry.host,
          user: entry.user,
          port: entry.port,
          ...(keyRes?.id ? { identityId: keyRes.id } : {}),
          ...(jumpHostIds.length ? { jumpHostIds } : {}),
          ...(entry.forwards?.length ? { forwards: entry.forwards } : {}),
          ...(keyRes?.skipped ? { needsReview: true } : {})
        });
        validateConnectionJump(row, [...existing, ...newConnections]);
        newConnections.push(row);
        savedIdByAlias.set(entry.alias, row.id);
      }

      // Commit all imported identities and connections in one atomic vault write.
      if (repo) {
        const ws = workspace(repo);
        await setWorkspace({
          ...ws,
          local: [...(ws.local || []), ...newConnections],
          relayIdentities: [...(ws.relayIdentities || []), ...newIdentities]
        }, repo);
      } else {
        await updateData({
          ...data,
          scratch: [...data.scratch, ...newConnections],
          localIdentities: [...data.localIdentities, ...newIdentities]
        });
      }
      const importedCount = newConnections.length;
      const importedKeyCount = newIdentities.length;

      $("ssh-import-dialog").close();
      render();
      const parts = [importedCount + (importedCount === 1 ? " connection" : " connections")];
      if (importedKeyCount) parts.push(importedKeyCount + (importedKeyCount === 1 ? " key" : " keys"));
      toast("Imported " + parts.join(" and ") + "." +
        (skippedEncryptedCount ? " Connections whose encrypted key was skipped are marked for review." : ""));
    } catch (error) {
      state.importing = false;
      renderSshImportPreview();
      signal("ssh-import-status", error.message, "error");
    }
  };
}
