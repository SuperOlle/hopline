"use strict";

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

let lastConnectionPrompt = Promise.resolve();

// Keep in step with .terminal-screen in style.css. Windows has no JetBrains Mono by default:
// Cascadia Mono comes with Windows 11 and Windows Terminal, Consolas with every Windows.
const windowsDesktop = typeof navigator !== "undefined" && /Windows/.test(navigator.userAgent || "");
if (windowsDesktop && typeof document !== "undefined") document.documentElement.classList.add("windows");
const terminalFontFamily = windowsDesktop ? '"Cascadia Mono", Consolas, monospace' :
  '"JetBrainsMono Nerd Font", "JetBrains Mono", "DejaVu Sans Mono", "Liberation Mono", ' +
  '"Noto Sans Mono", "Droid Sans Mono", monospace';
const terminalFontSize = 14;

// Resolves when web fonts are loaded and the terminal font is ready, or after 2 s at most
// so a font that never loads cannot hold up a session.
function terminalFontsReady() {
  const fonts = document.fonts;
  if (!fonts) return Promise.resolve();
  const loaded = fonts.ready.then(() => fonts.load(terminalFontSize + "px " + terminalFontFamily)).catch(() => {});
  return Promise.race([loaded, pause(2000)]);
}

document.fonts?.addEventListener("loadingdone", () => {
  for (const session of terminalSessions) session.remeasureFont();
});

function connectionPrompt(session, options) {
  const prompt = lastConnectionPrompt.then(() => {
    if (session.closed) throw Error("SSH connection canceled.");
    return showConnectionPrompt(session, options);
  });
  lastConnectionPrompt = prompt.catch(() => {});
  return prompt;
}

function showConnectionPrompt(session, { title, description, label, secret = false, allowKey = false, keyOnly = false, submit = "Continue" }) {
  const dialog = $("ssh-prompt"), form = $("ssh-prompt-form");
  const field = $("ssh-prompt-value"), key = $("ssh-prompt-key");
  $("ssh-prompt-title").textContent = title;
  $("ssh-prompt-description").textContent = description || "";
  $("ssh-prompt-field-label").textContent = label || "";
  $("ssh-prompt-label").hidden = !label;
  $("ssh-prompt-key-label").hidden = true;
  $("ssh-prompt-use-key").hidden = !allowKey;
  $("ssh-prompt-submit").textContent = submit;
  field.type = secret ? "password" : "text";
  field.maxLength = secret ? 1024 : 512;
  field.value = key.value = "";
  let useKey = keyOnly;
  const showKey = () => {
    useKey = true;
    $("ssh-prompt-use-key").hidden = $("ssh-prompt-label").hidden = true;
    $("ssh-prompt-key-label").hidden = false;
    field.value = "";
    key.focus();
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    const onClose = () => finish(null);
    const finish = value => {
      if (settled) return;
      settled = true;
      session.cancelPrompt = null;
      field.value = key.value = "";
      dialog.removeEventListener("cancel", cancel);
      dialog.removeEventListener("close", onClose);
      if (dialog.open) dialog.close();
      if (value === null) reject(Error("SSH connection canceled."));
      else resolve(value);
    };
    const cancel = event => { event?.preventDefault(); finish(null); };
    session.cancelPrompt = cancel;
    $("ssh-prompt-use-key").onclick = showKey;
    $("ssh-prompt-cancel").onclick = cancel;
    dialog.addEventListener("cancel", cancel);
    dialog.addEventListener("close", onClose);
    form.onsubmit = event => {
      event.preventDefault();
      if (useKey && !key.value.trim()) { key.focus(); return; }
      finish(useKey ? { key: key.value } : { value: field.value });
    };
    const initial = useKey ? key : (label ? field : $("ssh-prompt-submit"));
    if (typeof openDialog === "function") openDialog(dialog, initial);
    else dialog.showModal();
    if (useKey) showKey();
    else if (label) field.focus();
    else $("ssh-prompt-submit")?.focus({ preventScroll: true });
  });
}

const hostTrustEndpoint = row => row.host.toLowerCase() + "/" + row.port;
// Trust is scoped to the hop that reaches the host: the last jump host, or none.
const hostTrustKey = row => "hopline-host-key-" +
  (connectionJumpIds(row).length ? connectionJumpIds(row).at(-1) + "/" : "") + hostTrustEndpoint(row);

async function savedHoplineHost(row) {
  const key = hostTrustKey(row);
  return readHostTrust(key);
}

async function sshCredentials(session, row, user, saved, methods, challenge) {
  if (challenge) {
    if (saved.password && !challenge.echo && /^password\s*:?\s*$/i.test(challenge.label)) {
      const password = saved.password;
      delete saved.password;
      return password;
    }
    const answer = await connectionPrompt(session, {
      title: challenge.title.slice(0, 120) || "SSH authentication",
      description: challenge.instructions.slice(0, 500),
      label: challenge.label.slice(0, 250) || "Response", secret: !challenge.echo
    });
    return answer.value;
  }
  const hasPassword = methods.includes("password"), interactive = methods.includes("keyboard-interactive");
  const hasKey = methods.includes("publickey");
  if (hasKey && saved.key) {
    const key = saved.key;
    delete saved.key;
    return { method: "publickey", key };
  }
  if (hasPassword && saved.password) {
    const password = saved.password;
    delete saved.password;
    return { method: "password", password };
  }
  if (interactive && saved.password && !saved.triedInteractive) {
    saved.triedInteractive = true;
    return { method: "keyboard-interactive" };
  }
  if (!hasPassword && !interactive && !hasKey) throw Error("The server does not offer a supported SSH sign-in method.");
  if (interactive && !hasPassword && !hasKey) return { method: "keyboard-interactive" };
  const supplied = await connectionPrompt(session, {
    title: "Sign in to " + row.host,
    description: "SSH account: " + user,
    label: hasPassword ? "Password" : undefined,
    secret: hasPassword, allowKey: hasKey, keyOnly: hasKey && !hasPassword && !interactive
  });
  if (supplied.key) return { method: "publickey", key: supplied.key };
  return hasPassword ? { method: "password", password: supplied.value } : { method: "keyboard-interactive" };
}

// SSH runs on the native core (Rust, PLATFORM.md sshNative).
const sshTextDecoder = new TextDecoder();
const sshText = new TextEncoder();
const sshUtf8 = new TextDecoder("utf-8", { fatal: true });
// The text editor opens and saves files up to 1 MiB (the native core's limit too).
const hoplineTextLimit = 1024 * 1024;

const windowsReservedFilename = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|COM[0-9\u00b2\u00b3\u00b9]|LPT[0-9\u00b2\u00b3\u00b9])(?:\.|$)/i;
const isWindowsPlatform = () => Boolean(platform?.capabilities?.windows || (typeof navigator !== "undefined" && /Windows/.test(navigator.userAgent || "")));
function validHoplineFilename(name) {
  return Boolean(
    typeof name === "string" &&
    name &&
    name !== "." &&
    name !== ".." &&
    !/[\/\0\x01-\x1f\x7f]/.test(name)
  );
}
function validWindowsLocalFilename(name) {
  return Boolean(
    validHoplineFilename(name) &&
    !/[\\<>:"|?*]/.test(name) &&
    !/[. ]$/.test(name) &&
    !windowsReservedFilename.test(name)
  );
}
function sortHoplineFiles(entries) {
  return entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
}

// Trust for each hop is scoped to the hop before it, as hostTrustKey does for one jump host.
const hopTrustKey = (row, previous) => "hopline-host-key-" + (previous ? previous.id + "/" : "") + hostTrustEndpoint(row);

async function trustNativeHost(session, row, previous, question) {
  const key = hopTrustKey(row, previous);
  const isTrusted = async () => {
    const saved = await readHostTrust(key);
    if (saved && saved.fingerprint !== question.fingerprint)
      throw Error("The host key has changed for " + row.host + ". Confirm the change with your server administrator before reconnecting.");
    return Boolean(saved);
  };
  if (await isTrusted()) return;
  const hop = question.hops > 1 ? " (hop " + question.hop + " of " + question.hops + ": " + row.name + ")" : "";
  await connectionPrompt(session, {
    title: "Verify server identity",
    description: "Compare this fingerprint with the one from your server administrator before trusting " + row.host + hop + ". " + question.fingerprint,
    submit: "Trust server"
  });
  if (!await isTrusted()) await saveHostTrust(key, { fingerprint: question.fingerprint, algorithm: question.algorithm });
}

// Connects `row` through its jump hosts with the native core. `owner` is the session (or tunnel)
// whose prompts these are: it has `closed` and `cancelPrompt`, like HoplineSession.
// Android keeps open connections running in the background with a notification (Stop all),
// which needs the notification permission on Android 13+. It is asked when the first tunnel
// or SSH session of this start opens; Android itself stops asking after two refusals.
let backgroundAsked = false;
function askBackgroundPermission() {
  if (backgroundAsked || !platform.capabilities.nativeBack || !platform.backgroundPermission) return;
  backgroundAsked = true;
  platform.backgroundPermission().then(granted => {
    $("tunnels-notifications-off").hidden = granted;
    if (!granted) toast("Notifications are off for Hopline: the notification with Stop all stays hidden. Tunnels and sessions still run in the background.");
  }).catch(() => {});
}

function connectionNeedsReview(row, repo = data.repo) {
  if (!row) return null;
  if (row.needsReview) return row;
  const byId = new Map(all(repo).map(item => [item.id, item]));
  for (const id of connectionJumpIds(row)) {
    const hop = byId.get(id);
    if (hop?.needsReview) return hop;
  }
  return null;
}

async function connectNative(owner, row, repo, previousUser = "", closed = () => {}, options = {}) {
  const review = connectionNeedsReview(row, repo);
  if (review) throw Error("Review “" + review.name + "” in Edit before connecting.");
  const chain = [...connectionJumpChain(row, all(repo)), row];
  const hops = [];
  for (const [index, hop] of chain.entries()) {
    let user = (index === chain.length - 1 && previousUser) || hop.user || identityFor(hop, repo)?.user || "";
    if (!user) {
      const answer = await connectionPrompt(owner, { title: "Sign in to " + hop.host, label: "SSH username" });
      user = answer.value.trim();
      if (!sshUserPattern.test(user)) throw Error("Enter a valid SSH user name in the connection.");
    }
    const trusted = await readHostTrust(hopTrustKey(hop, chain[index - 1]));
    hops.push({ name: (hop.name || hop.host).slice(0, 90), host: hop.host, port: hop.port, user,
      ...(trusted ? { trusted: { fingerprint: trusted.fingerprint, algorithm: trusted.algorithm || null } } : {}) });
    if (owner.closed) throw Error("SSH connection canceled.");
  }
  const secrets = [];
  let failure = null;
  let verifyTried = false;
  const ask = async question => {
    try {
      const index = question.hop - 1, hop = chain[index];
      if (owner.closed || !hop) return null;
      if (question.kind === "hostKey") {
        await trustNativeHost(owner, hop, chain[index - 1], question);
        return {};
      }
      const isTarget = index === chain.length - 1;
      if (isTarget && options.verifyKeyOnly) {
        if (question.kind === "auth") {
          if (verifyTried || !question.methods.includes("publickey")) {
            failure = Error("The server refused key-only authentication.");
            return null;
          }
          verifyTried = true;
          return { method: "publickey", key: options.verifyKeyOnly };
        }
        if (question.kind === "passphrase") {
          const answer = await connectionPrompt(owner, {
            title: "Unlock SSH key for " + hop.host, label: "Private key passphrase", secret: true
          });
          return { value: answer.value };
        }
        failure = Error("The server refused key-only authentication.");
        return null;
      }
      secrets[index] ??= await readIdentity(identityFor(hop, repo)).catch(() => ({}));
      const user = hops[index].user;
      if (question.kind === "auth") {
        const answer = await sshCredentials(owner, hop, user, secrets[index], question.methods);
        if (answer.method === "publickey") return { method: "publickey", key: answer.key };
        if (answer.method === "password") return { method: "password", password: answer.password };
        return { method: "keyboard-interactive" };
      }
      if (question.kind === "passphrase") {
        const answer = await connectionPrompt(owner, {
          title: "Unlock SSH key for " + hop.host, label: "Private key passphrase", secret: true
        });
        return { value: answer.value };
      }
      if (question.kind === "prompt") {
        const challenge = { title: question.title, instructions: question.instructions, label: question.label, echo: question.echo };
        return { value: await sshCredentials(owner, hop, user, secrets[index], [], challenge) };
      }
    } catch (error) {
      failure = error;
    }
    return null;
  };
  let connected;
  askBackgroundPermission();
  try {
    connected = await platform.sshConnect(hops, ask, closed);
  } catch (error) {
    throw failure && error.message === "SSH connection canceled." ? failure : error;
  }
  if (owner.closed) {
    platform.sshClose(connected.id);
    throw Error("SSH connection canceled.");
  }
  return { id: connected.id, hops: connected.hops, user: hops.at(-1).user };
}

// The file panel's SFTP through the native core.
class NativeSftp {
  constructor(id) { this.id = id; }
  async list(path) {
    const result = await platform.sftpList(this.id, path);
    return { ...result, entries: sortHoplineFiles(result.entries) };
  }
  readTextFile(path) { return platform.sftpReadText(this.id, path); }
  saveTextFile(path, original, updated) { return platform.sftpSaveText(this.id, path, original, updated); }
  async download(path, write) {
    const file = await platform.sftpDownloadOpen(this.id, path);
    try {
      for (;;) {
        const bytes = await platform.sftpRead(file);
        if (!bytes.length) break;
        await write(bytes);
      }
    } finally {
      await platform.sftpFileClose(file);
    }
  }
  // Sends up to 1 MiB per call; the core writes it as 32 KiB requests in flight together.
  async upload(path, temporary, read) {
    const file = await platform.sftpUploadOpen(this.id, temporary);
    try {
      let parts = [], size = 0, done = false;
      while (!done) {
        const data = await read();
        if (data === null) done = true;
        else if (data.length) { parts.push(data); size += data.length; }
        if (size && (done || size >= 1024 * 1024 - 65536)) {
          const joined = new Uint8Array(size);
          let offset = 0;
          for (const part of parts) { joined.set(part, offset); offset += part.length; }
          parts = []; size = 0;
          await platform.sftpWrite(file, joined);
        }
      }
    } catch (error) {
      await platform.sftpFileClose(file);
      throw error;
    }
    await platform.sftpUploadFinish(file, path);
  }
}

class HoplineSession {
  constructor(screen, receive, failure) {
    this.receive = receive;
    this.failure = failure;
    this.input = "";
    this.closed = false;
    this.ctrl = false;
    this.sudoPrompt = null;
    this.sudoPromptTimer = null;
    this.sudoDismissed = null;
    this.sudoInputBuffer = "";
    this.lastPrivilegedAt = 0;
    this.sudoFilling = false;
    if (!screen) return;
    const { Terminal, FitAddon } = RelayXterm;
    this.terminal = new Terminal({
      fontFamily: terminalFontFamily, fontSize: terminalFontSize, scrollback: 3000, cursorBlink: true,
      linkHandler: { activate() {} },
      theme: { background: "#0b111d", foreground: "#e1ecf8", cursor: "#8ee6cc", selectionBackground: "#35576b" }
    });
    this.fit = new FitAddon();
    this.terminal.loadAddon(this.fit);
    // xterm measures one cell when it opens. Wait for fonts so the measured cell and the
    // drawn glyphs use the same font (WebKitGTK otherwise draws narrow glyphs in wide cells).
    this.opened = terminalFontsReady().then(() => {
      if (this.closed) return;
      this.terminal.open(screen);
      this.fitTerminal();
      this.observer.observe(screen);
      if (terminalSession === this) this.focus();
    });
    this.suggestions = new TerminalSuggestions(this.terminal, () => {
      if (terminalSession === this) renderTerminalSuggestions();
    }, terminalSuggestionsEnabled);
    this.terminal.attachCustomKeyEventHandler(event => {
      if (event.type === "keydown" && event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey &&
          (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
          typeof isSplitVisible === "function" && isSplitVisible()) {
        event.preventDefault();
        focusTerminalPane(event.key === "ArrowLeft" ? 0 : 1);
        return false;
      }
      if (event.type === "keydown" && this.sudoPrompt) {
        if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === "p") {
          event.preventDefault();
          void this.fillSudoPassword();
          return false;
        }
        if (!["Control", "Shift", "Alt", "Meta"].includes(event.key)) {
          this.clearSudoPrompt(true);
        }
      }
      if (event.type === "keydown" && !event.altKey && !event.metaKey && !event.shiftKey &&
          ((!event.ctrlKey && event.key === "Tab") || (event.ctrlKey && event.code === "Space")) &&
          this.complete(this.suggestions.matches[0])) {
        event.preventDefault();
        return false;
      }
      return true;
    });
    this.terminal.onData(data => this.write(data));
    this.observer = new ResizeObserver(() => {
      if (screen.offsetWidth && screen.offsetHeight) this.fitTerminal();
    });
  }

  // Only invoke FitAddon.fit() when the computed cols or rows actually differ from the terminal.
  fitTerminal() {
    if (this.closed || !this.terminal?.element) return false;
    const dims = this.fit.proposeDimensions();
    if (!dims || Number.isNaN(dims.cols) || Number.isNaN(dims.rows)) return false;
    if (dims.cols === this.terminal.cols && dims.rows === this.terminal.rows) return false;
    this.fit.fit();
    return true;
  }

  // Measure the cell again (after a font loads or changes) and refit the rows and columns.
  remeasureFont() {
    if (this.closed || !this.terminal?.element) return;
    const options = this.terminal.options;
    // xterm re-measures only when the option changes; a trailing space names the same fonts,
    // so setting it and then the real value always measures twice and ends on the real value.
    if (options.fontFamily === terminalFontFamily) options.fontFamily = terminalFontFamily + " ";
    options.fontFamily = terminalFontFamily;
    this.fitTerminal();
  }

  focus() { this.terminal?.focus(); }

  complete(item) {
    if (!this.ready || this.closed || this.ended || this.ctrl) return false;
    const completion = this.suggestions.completion(item);
    if (!completion || this.input.length + completion.data.length > 32000) return false;
    this.input += completion.data;
    this.suggestions.accepted(completion.line);
    if (this.shell) this.flushNative();
    if (completion.history && this.historyKey) {
      this.updateHistory(history => history.map(row => row.command === completion.history
        ? { ...row, count: row.count + 1, updated: Date.now() } : row));
    }
    this.focus();
    return true;
  }

  insertSnippet(script) {
    if (!this.ready || this.closed || this.ended || this.ctrl || !this.terminal) return false;
    const formatted = formatSafeSnippetInsert(script, Boolean(this.terminal.modes?.bracketedPasteMode));
    if (!formatted || this.input.length + formatted.data.length > 32000) return false;
    this.input += formatted.data;
    this.suggestions?.accepted(null);
    if (this.shell) this.flushNative();
    this.focus();
    return true;
  }

  sudoIdentity() {
    if (this.mode !== "ssh" || !this.ready || this.closed || this.ended || !this.shell || !this.row?.id) return null;
    const currentRow = all(this.repo).find(item => item.id === this.row.id) || this.row;
    if (currentRow.offerSudoPassword !== true) return null;
    const identity = identityFor(currentRow, this.repo);
    return identity?.passwordReady ? identity : null;
  }

  clearSudoPrompt(dismissCurrent = false) {
    clearTimeout(this.sudoPromptTimer);
    this.sudoPromptTimer = null;
    if (dismissCurrent && this.sudoPrompt) {
      this.sudoDismissed = { row: this.sudoPrompt.row, text: this.sudoPrompt.text };
    }
    if (!this.sudoPrompt) return;
    this.sudoPrompt = null;
    if (terminalSession === this) renderTerminalSuggestions();
  }

  trackSudoInput(data) {
    if (!data) return;
    for (let i = 0; i < data.length; i++) {
      const ch = data[i];
      if (ch === "\r" || ch === "\n") {
        const cmd = this.sudoInputBuffer.trim();
        if (cmd) this.lastPrivilegedAt = isPrivilegedCommandLine(cmd) ? Date.now() : 0;
        this.sudoInputBuffer = "";
      } else if (ch === "\x03" || ch === "\x04") {
        this.sudoInputBuffer = "";
        this.lastPrivilegedAt = 0;
      } else if (ch === "\x15") {
        this.sudoInputBuffer = "";
      } else if (ch === "\x7f" || ch === "\b") {
        this.sudoInputBuffer = this.sudoInputBuffer.slice(0, -1);
      } else if (ch === "\x1b") {
        if (data[i + 1] === "[" || data[i + 1] === "O") {
          i++;
          while (i + 1 < data.length && !/[A-Za-z~]/.test(data[i + 1])) i++;
          if (i + 1 < data.length) i++;
        }
      } else if (ch >= " " && ch !== "\x7f") {
        if (this.sudoInputBuffer.length < 512) this.sudoInputBuffer += ch;
      }
    }
  }

  checkSudoPrompt() {
    if (!this.sudoIdentity()) {
      if (this.sudoPrompt) this.clearSudoPrompt(false);
      return;
    }
    const recentPrivileged = this.lastPrivilegedAt > 0 && Date.now() - this.lastPrivilegedAt < 60000;
    const detected = detectSudoPrompt(this.terminal, { recentPrivileged });
    if (!detected) {
      if (this.sudoPrompt) this.clearSudoPrompt(false);
      if (this.sudoDismissed) {
        const cur = this.suggestions?.lineAtCursor();
        if (!cur || cur.row !== this.sudoDismissed.row || cur.text !== this.sudoDismissed.text) {
          this.sudoDismissed = null;
        }
      }
      return;
    }
    if (this.sudoDismissed && this.sudoDismissed.row === detected.row && this.sudoDismissed.text === detected.text) return;
    if (this.sudoPrompt && this.sudoPrompt.row === detected.row && this.sudoPrompt.text === detected.text) return;
    this.sudoDismissed = null;
    this.sudoPrompt = detected;
    clearTimeout(this.sudoPromptTimer);
    this.sudoPromptTimer = setTimeout(() => this.clearSudoPrompt(true), 30000);
    if (terminalSession === this) renderTerminalSuggestions();
  }

  async fillSudoPassword() {
    if (this.sudoFilling || !this.sudoPrompt) return false;
    const identity = this.sudoIdentity();
    if (!identity) {
      this.clearSudoPrompt(true);
      return false;
    }
    const target = this.sudoPrompt;
    this.sudoFilling = true;
    this.clearSudoPrompt(true);
    try {
      if (!identityStorageKey) {
        const unlocked = typeof ensureVaultUnlocked === "function" ? await ensureVaultUnlocked() : false;
        if (!unlocked || this.closed || this.ended || !this.shell) return false;
      }
      let creds = await readIdentity(identity);
      const password = creds?.password || "";
      creds = null;
      if (!password || this.closed || this.ended || !this.shell) return false;
      const recentPrivileged = this.lastPrivilegedAt > 0 && Date.now() - this.lastPrivilegedAt < 60000;
      const still = detectSudoPrompt(this.terminal, { recentPrivileged });
      if (!still || still.row !== target.row || still.text !== target.text) return false;
      // Send directly to the SSH PTY; never pass through terminal buffer, suggestions, or history.
      const payload = sshText.encode(password + "\r");
      try {
        await this.shell.write(payload);
      } finally {
        payload.fill(0);
      }
      this.lastPrivilegedAt = 0;
      this.focus();
      return true;
    } catch (error) {
      if (typeof toast === "function") toast(error?.message || "Could not read identity password.");
      return false;
    } finally {
      this.sudoFilling = false;
    }
  }

  write(data) {
    if (this.closed || this.ended) return;
    if (this.sudoPrompt) this.clearSudoPrompt(true);
    if (data === "\t" && this.complete(this.suggestions?.matches[0])) return;
    if (this.ctrl) {
      this.ctrl = false;
      if (this.ctrlButton) this.ctrlButton.setAttribute("aria-pressed", "false");
      if (data.length === 1 && "ABCDEFGHIJKLMNOPQRSTUVWXYZ@[\\]^_".includes(data.toUpperCase()))
        data = String.fromCharCode(data.toUpperCase().charCodeAt(0) & 31);
    }
    data = data.slice(0, 32000 - this.input.length);
    if (data) {
      this.trackSudoInput(data);
      this.input += data;
      this.suggestions?.input(data);
      if (this.shell) this.flushNative();
    }
  }

  async updateHistory(update) {
    try {
      const history = await terminalHistoryStorage(this.historyKey, update);
      if (!this.closed) this.suggestions.setSources({ history });
    } catch (error) {
      if (!this.closed && update) this.suggestions.setSources({ history: update(this.suggestions.history) });
    }
  }

  async start(mode, row, repo = data.repo, previousUser = "") {
    this.mode = mode;
    this.row = row;
    this.repo = repo;
    if (mode === "local" ? !platform.capabilities.localShell : !platform.capabilities.sshNative)
      throw Error("This session type is unavailable on this device.");
    // Rows and columns are known once the terminal has opened with its font.
    await this.opened;
    if (this.closed) return;
    if (mode === "local") {
      const { cols, rows } = this.terminal;
      this.pty = await platform.openPty(cols, rows, platform.localShells ? localShellChoice() : undefined);
      this.cols = cols;
      this.rows = rows;
      this.stream = this.pty;
      this.resizeListener = this.terminal.onResize(({ cols: nextCols, rows: nextRows }) => {
        if (this.closed || this.ended || !this.pty || (nextCols === this.cols && nextRows === this.rows)) return;
        this.cols = nextCols;
        this.rows = nextRows;
        this.pty.resize(nextCols, nextRows).catch(() => {});
      });
    } else {
      await this.startNative(mode, row, repo, previousUser);
    }
    if (this.closed) { this.closeStream(); return; }
    this.loop();
    this.receive({ ready: true });
  }

  async startNative(mode, row, repo, previousUser) {
    await pause(25);
    if (this.closed) return;
    this.nativeEnded = false;
    this.nativeReason = "";
    const connected = await connectNative(this, row, repo, previousUser, reason => {
      this.nativeEnded = true;
      this.nativeReason = reason;
    });
    this.native = connected.id;
    this.user = connected.user;
    this.hops = connected.hops;
    if (this.closed) return;
    if (mode === "ssh") {
      this.historyKey = JSON.stringify([row.host, row.port, this.user]);
      const shell = await readTerminalShell(this.historyKey);
      if (repo) void recordVaultMetaKey(repo, { historyKey: this.historyKey });
      this.suggestions.setSources({ router: shell === "router" });
      this.updateHistory();
      if (shell !== "router") {
        const output = await platform.sshExec(this.native, terminalHistoryCommand(shell), 5000).catch(() => null);
        if (this.closed) return;
        const raw = output ? sshTextDecoder.decode(output) : "";
        const marker = new RegExp("^" + terminalHistoryMarker + "\\r?$", "m").exec(raw);
        if (marker) {
          const commands = parseShellHistory(raw.slice(marker.index + marker[0].length));
          if (commands.length) this.updateHistory(history => mergeTerminalHistory(history, commands));
        }
      }
      const { cols, rows } = this.terminal;
      this.shell = await platform.sshShell(this.native, cols, rows);
      this.cols = cols;
      this.rows = rows;
    } else {
      this.sftp = new NativeSftp(await platform.sftpOpen(this.native));
    }
  }

  // The native terminal: output is written as it arrives and input is sent as it is typed.
  nativeTerminal() {
    const shell = this.shell;
    shell.listen((bytes, ack) => {
      if (this.closed || this.ended) {
        ack?.();
        return;
      }
      this.terminal.write(bytes, () => {
        ack?.();
        if (!this.closed && !this.ended) {
          this.suggestions.output();
          this.checkSudoPrompt();
        }
      });
    }, () => setTimeout(() => this.nativeFinished(this.nativeReason), 100));
    this.resizeListener = this.terminal.onResize(({ cols, rows }) => {
      if (this.closed || this.ended || (cols === this.cols && rows === this.rows)) return;
      this.cols = cols;
      this.rows = rows;
      shell.resize(cols, rows).catch(() => {});
    });
    const { cols, rows } = this.terminal;
    if (cols !== this.cols || rows !== this.rows) {
      this.cols = cols;
      this.rows = rows;
      shell.resize(cols, rows).catch(() => {});
    }
    this.flushNative();
  }

  async flushNative() {
    if (this.flushing || !this.shell) return;
    this.flushing = true;
    try {
      while (this.input && !this.closed && !this.ended) {
        let end = Math.min(this.input.length, 1000);
        if (end < this.input.length && /[\uD800-\uDBFF]/.test(this.input.charAt(end - 1))) end--;
        const input = this.input.slice(0, end);
        this.input = this.input.slice(end);
        await this.shell.write(sshText.encode(input));
      }
    } catch (error) {
      this.nativeFinished(this.nativeReason || error.message);
    } finally {
      this.flushing = false;
    }
  }

  nativeFinished(error) {
    if (this.ended) return;
    this.ended = true;
    this.clearSudoPrompt(false);
    this.resizeListener?.dispose();
    if (!this.closed) {
      if (error) this.failure(error);
      else this.receive({ ended: true });
    }
    this.closeStream();
  }

  queue(command, fields, callback) {
    if (this.closed || this.ended || this.job) return false;
    this.job = { command, fields, callback };
    return true;
  }

  async loop() {
    if (this.shell) {
      this.nativeTerminal();
      return;
    }
    try {
      while (!this.closed) {
        if (this.mode === "files") {
          if (this.job) {
            const job = this.job;
            let result, error;
            try { result = await this.runFileJob(job.command, job.fields); }
            catch (failure) { error = failure.message; }
            this.job = null;
            if (!this.closed) job.callback(result, error);
          } else await pause(50);
          this.ended = this.nativeEnded;
        } else {
          let end = Math.min(this.input.length, 1000);
          if (end < this.input.length && /[\uD800-\uDBFF]/.test(this.input.charAt(end - 1))) end--;
          const input = this.input.slice(0, end);
          this.input = this.input.slice(end);
          const { cols, rows } = this.terminal;
          const output = await this.readLocal(input, cols, rows);
          if (this.closed) break;
          if (output.bytes?.length) {
            const len = output.bytes.length;
            await new Promise(resolve => {
              this.terminal.write(output.bytes, () => {
                this.stream?.ack?.(len);
                if (!this.closed && !this.ended) this.suggestions.output();
                resolve();
              });
            });
          }
          this.ended = output.ended;
        }
        if (this.ended) {
          this.receive({ ended: true });
          break;
        }
        await pause(this.input || this.job ? 25 : 80);
      }
    } catch (error) {
      this.ended = true;
      if (!this.closed) this.failure(error.message);
    } finally {
      this.closeStream();
    }
  }

  async readLocal(input, cols, rows) {
    if (this.cols !== cols || this.rows !== rows) {
      await this.pty.resize(cols, rows);
      this.cols = cols;
      this.rows = rows;
    }
    if (this.closed) return {};
    const bytes = await this.stream.read();
    if (!this.closed && bytes !== null && input) await this.stream.write(sshText.encode(input));
    return { bytes, ended: bytes === null };
  }

  async runFileJob(command, fields) {
    switch (command) {
      case "remote-list": return this.sftp.list(fields.path);
      case "local-list": return listHoplineFiles(fields.path);
      case "open-text": return this.sftp.readTextFile(fields.path);
      case "save-text": return this.sftp.saveTextFile(fields.path, fields.original, fields.updated);
      case "create-text": {
        const {path, directory, updated} = fields;
        const temporary = relayJoinPath(directory, ".hopline-" + crypto.randomUUID());
        let offset = 0;
        return this.sftp.upload(path, temporary, () => {
          if (offset >= updated.length) return null;
          const block = updated.subarray(offset, offset + 32768);
          offset += block.length;
          return block;
        });
      }
      case "transfer": return transferHoplineFile(this.sftp, fields);
      case "import": return importHoplineFile(this, fields.local);
      case "export": return exportHoplineFile(this, fields.local, fields.name);
      default: throw Error("Unknown file operation.");
    }
  }

  closeStream() {
    if (this.native) {
      platform.sshClose(this.native);
      this.shell?.close();
      this.native = this.shell = this.sftp = null;
    }
    this.stream?.close();
    this.stream = null;
  }

  dispose() {
    this.closed = true;
    this.clearSudoPrompt(false);
    this.input = "";
    this.cancelPrompt?.();
    this.closeStream();
    this.observer?.disconnect();
    this.terminal?.dispose();
  }
}

async function relayFile(path) {
  if (path[0] !== "/" || path.includes("\0") || path.split("/").some(part => part === ".." || part === "."))
    throw Error("Choose a folder inside your home folder.");
  const root = await platform.canonicalFile(await platform.storageRoot());
  if (!root) throw Error("Hopline could not open your home folder.");
  const actual = await platform.canonicalFile(root + (path === "/" ? "" : path));
  if (!actual || (actual !== root && !actual.startsWith(root + "/")))
    throw Error("Choose a folder inside your home folder.");
  return { actual, path: actual.slice(root.length) || "/" };
}
const relayJoinPath = (directory, name) => directory.replace(/\/$/, "") + "/" + name;

async function listHoplineFiles(path) {
  const directory = await relayFile(path);
  const result = await platform.listFiles(directory.actual);
  return { ...result, path: directory.path, entries: sortHoplineFiles(result.entries.filter(entry => validHoplineFilename(entry.name))) };
}

async function receiveHoplineFile(local, name, receive) {
  if (!validHoplineFilename(name)) throw Error("Invalid filename.");
  if (isWindowsPlatform() && !validWindowsLocalFilename(name)) {
    throw Error("Windows does not allow the filename “" + name + "” (reserved name or character).");
  }
  const folder = (await relayFile(local)).actual;
  const target = relayJoinPath(folder, name);
  const canonicalParent = await platform.canonicalFile(target.slice(0, target.lastIndexOf("/")));
  if (!canonicalParent || (canonicalParent !== folder && !canonicalParent.startsWith(folder + "/")))
    throw Error("Choose a folder inside your home folder.");
  if (await platform.fileInfo(target)) throw Error("A device file already has that name.");
  const temporary = relayJoinPath(folder, ".hopline-" + crypto.randomUUID());
  const output = await platform.createFile(temporary);
  try {
    await receive(output);
    await output.close();
    if (!await platform.moveFile(temporary, target)) throw Error("Hopline could not save the device file.");
  } finally {
    await output.close();
    await platform.deleteFile(temporary);
  }
}

async function transferHoplineFile(sftp, { direction, name, local, remote }) {
  if (!validHoplineFilename(name)) throw Error("Choose a file to transfer.");
  const remotePath = relayJoinPath(remote, name);
  if (direction === "download") {
    await receiveHoplineFile(local, name, output => sftp.download(remotePath, bytes => output.write(bytes)));
  } else {
    const file = (await relayFile(relayJoinPath(local, name))).actual;
    if (await platform.fileInfo(file) !== "file") throw Error("Choose a regular file to upload.");
    const input = await platform.openFile(file);
    const temporary = relayJoinPath(remote, ".hopline-" + crypto.randomUUID());
    try {
      await sftp.upload(remotePath, temporary, () => input.read());
    } finally {
      await input.close();
    }
  }
  return {};
}

async function copyHoplineStream(source, destination, session) {
  for (let chunks = 0; !session.closed; chunks++) {
    const bytes = await source.read();
    if (bytes === null) return;
    await destination.write(bytes);
    if (chunks % 8 === 0) await pause(0);
  }
  throw Error("The copy was canceled.");
}

async function importHoplineFile(session, local) {
  const uri = await platform.chooseDocument(session, false);
  if (!uri) return { canceled: true };
  const name = platform.documentName(uri);
  if (!validHoplineFilename(name)) throw Error("Hopline could not read the selected filename.");
  const input = await platform.openDocument(uri, false);
  try {
    await receiveHoplineFile(local, name, output => copyHoplineStream(input, output, session));
  } finally {
    await input.close();
  }
  return {};
}

async function exportHoplineFile(session, local, name) {
  if (!validHoplineFilename(name)) throw Error("Select a device file to save.");
  const file = (await relayFile(relayJoinPath(local, name))).actual;
  const uri = await platform.chooseDocument(session, true, name);
  if (!uri) return { canceled: true };
  const input = await platform.openFile(file);
  try {
    const output = await platform.openDocument(uri, true);
    try { await copyHoplineStream(input, output, session); }
    finally { await output.close(); }
  } finally {
    await input.close();
  }
  return {};
}

const terminalSessions = [];
let terminalSession;
const terminalSplitMinWidth = 900;
const terminalPaneMinPx = 300;
const terminalSplitRatioKey = "hopline-terminal-split-ratio";
let terminalSplit = false;
let terminalActivePane = 0;
const terminalPaneActive = [null, null];
let draggedTerminalSession = null;
let terminalTabMenuSession = null;

function readTerminalSplitRatio() {
  try {
    const raw = Number(localStorage.getItem(terminalSplitRatioKey));
    if (Number.isFinite(raw) && raw >= 0.25 && raw <= 0.75) return raw;
  } catch {}
  return 0.5;
}
let terminalSplitRatio = readTerminalSplitRatio();

function saveTerminalSplitRatio(ratio) {
  const clamped = Math.max(0.25, Math.min(0.75, ratio));
  terminalSplitRatio = clamped;
  try { localStorage.setItem(terminalSplitRatioKey, String(Number(clamped.toFixed(4)))); } catch {}
}

function terminalAreaWidth() {
  const workspace = $("terminal-workspace");
  if (workspace && workspace.clientWidth > 0) return workspace.clientWidth;
  const pageEl = $("terminal");
  if (pageEl && pageEl.clientWidth > 0) return pageEl.clientWidth;
  return window.innerWidth || 0;
}

function canSplitTerminals() {
  return terminalAreaWidth() >= terminalSplitMinWidth;
}

function paneSessions(pane) {
  return terminalSessions.filter(session => (session.pane || 0) === pane);
}

function isSplitVisible() {
  return terminalSplit && canSplitTerminals() && paneSessions(0).length > 0 && paneSessions(1).length > 0;
}

function fitVisibleTerminals() {
  if (isSplitVisible()) {
    terminalPaneActive[0]?.fitTerminal();
    terminalPaneActive[1]?.fitTerminal();
  } else if (terminalSession) {
    terminalSession.fitTerminal();
  }
}

function applyTerminalSplitRatio() {
  const pane0 = $("terminal-pane-0"), pane1 = $("terminal-pane-1"), divider = $("terminal-divider");
  if (!pane0 || !pane1) return;
  if (!isSplitVisible()) {
    pane0.style.flex = "";
    pane1.style.flex = "";
    return;
  }
  const width = terminalAreaWidth();
  const minRatio = width > 0 ? Math.max(0.25, Math.min(0.45, terminalPaneMinPx / width)) : 0.25;
  const ratio = Math.max(minRatio, Math.min(1 - minRatio, terminalSplitRatio));
  pane0.style.flex = ratio + " 1 0";
  pane1.style.flex = (1 - ratio) + " 1 0";
  if (divider) {
    divider.setAttribute("aria-valuemin", String(Math.round(minRatio * 100)));
    divider.setAttribute("aria-valuemax", String(Math.round((1 - minRatio) * 100)));
    divider.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
  }
}

function closeTerminalTabMenu() {
  const menu = $("terminal-tab-menu");
  if (menu) menu.hidden = true;
  terminalTabMenuSession = null;
}

function hideTerminalDropHints() {
  if ($("terminal-drop-right")) $("terminal-drop-right").hidden = true;
  if ($("terminal-drop-left")) $("terminal-drop-left").hidden = true;
}

function focusTerminalPane(pane, shouldFocus = true) {
  if (pane !== 0 && pane !== 1) return;
  if (!isSplitVisible()) pane = 0;
  const list = paneSessions(pane);
  if (!list.length) return;
  terminalActivePane = pane;
  const target = list.includes(terminalPaneActive[pane]) ? terminalPaneActive[pane] : list[0];
  terminalPaneActive[pane] = target;
  selectTerminal(target, shouldFocus);
}

function unsplitTerminals(keepFocused = terminalSession) {
  closeTerminalTabMenu();
  terminalSplit = false;
  for (const session of terminalSessions) session.pane = 0;
  terminalActivePane = 0;
  terminalPaneActive[1] = null;
  const target = keepFocused && terminalSessions.includes(keepFocused) ? keepFocused : terminalSessions[0] || null;
  terminalPaneActive[0] = target;
  selectTerminal(target);
}

function moveTerminalToPane(session, targetPane) {
  closeTerminalTabMenu();
  if (!session || !terminalSessions.includes(session) || !canSplitTerminals()) return;
  if (targetPane === 1) {
    if (!isSplitVisible()) {
      if (terminalSessions.length < 2) {
        openTerminalPicker(1);
        return;
      }
      for (const item of terminalSessions) item.pane = item === session ? 1 : 0;
      terminalSplit = true;
      const leftList = paneSessions(0);
      terminalPaneActive[0] = leftList.includes(terminalPaneActive[0]) ? terminalPaneActive[0] : leftList[0];
      terminalPaneActive[1] = session;
      terminalActivePane = 1;
      selectTerminal(session);
      return;
    }
    session.pane = 1;
    const leftList = paneSessions(0);
    if (!leftList.length) {
      unsplitTerminals(session);
      return;
    }
    if (!leftList.includes(terminalPaneActive[0])) terminalPaneActive[0] = leftList[0];
    terminalPaneActive[1] = session;
    terminalActivePane = 1;
    selectTerminal(session);
    return;
  }
  if (targetPane === 0) {
    session.pane = 0;
    const rightList = paneSessions(1);
    if (!rightList.length) {
      unsplitTerminals(session);
      return;
    }
    if (!rightList.includes(terminalPaneActive[1])) terminalPaneActive[1] = rightList[0];
    terminalPaneActive[0] = session;
    terminalActivePane = 0;
    selectTerminal(session);
  }
}

function toggleTerminalSplit() {
  closeTerminalTabMenu();
  if (!canSplitTerminals() || !terminalSessions.length) return;
  if (isSplitVisible()) {
    unsplitTerminals(terminalSession);
    return;
  }
  if (terminalSessions.length >= 2) {
    const left = terminalSession || terminalSessions[0];
    const right = terminalSessions.find(item => item !== left);
    for (const item of terminalSessions) item.pane = item === right ? 1 : 0;
    terminalSplit = true;
    terminalPaneActive[0] = left;
    terminalPaneActive[1] = right;
    terminalActivePane = 0;
    selectTerminal(left);
  } else {
    openTerminalPicker(1);
  }
}

function openTerminalTabMenu(session, clientX, clientY) {
  const menu = $("terminal-tab-menu");
  if (!menu || !session) return;
  terminalTabMenuSession = session;
  menu.replaceChildren();
  const addItem = (label, iconName, handler, danger = false) => {
    const button = action(label, danger ? "danger-item" : "", () => {
      closeTerminalTabMenu();
      handler();
    }, iconName);
    if (typeof formatMenuItem === "function") formatMenuItem(button);
    button.setAttribute("role", "menuitem");
    menu.append(button);
  };
  if (canSplitTerminals()) {
    if (!isSplitVisible()) {
      addItem("Open to the right", "split", () => {
        if (terminalSessions.length >= 2) moveTerminalToPane(session, 1);
        else openTerminalPicker(1);
      });
    } else if ((session.pane || 0) === 0) {
      addItem("Move to right pane", "split", () => moveTerminalToPane(session, 1));
    } else {
      addItem("Move to left pane", "split", () => moveTerminalToPane(session, 0));
    }
  }
  addItem("Close session", "close", () => { void confirmCloseTerminal(session); }, true);
  menu.hidden = false;
  const rect = menu.getBoundingClientRect();
  const x = Math.max(8, Math.min(clientX, (window.innerWidth || 0) - rect.width - 8));
  const y = Math.max(8, Math.min(clientY, (window.innerHeight || 0) - rect.height - 8));
  menu.style.left = x + "px";
  menu.style.top = y + "px";
  menu.querySelector("button")?.focus({ preventScroll: true });
}
const terminalSuggestionsPreference = "terminal-suggestions-enabled";
let terminalSuggestionsEnabled = read(terminalSuggestionsPreference, true) !== false;
const terminalSuggestionsToggle = $("terminal-suggestions-toggle");
const terminalKeysPreference = "terminal-keys-visible";
function isTouchDevice() {
  if (platform.capabilities.keyboard) return true;
  if (typeof window.matchMedia === "function") {
    if (window.matchMedia("(pointer: fine)").matches) return false;
    if (window.matchMedia("(pointer: coarse)").matches) return true;
  }
  return (navigator.maxTouchPoints || 0) > 0;
}
let terminalKeysVisible = isTouchDevice() || read(terminalKeysPreference, false) === true;
const terminalKeysToggle = $("terminal-keys-toggle");

function renderTerminalFooter() {
  const showKeys = isTouchDevice() || terminalKeysVisible;
  $("terminal-keys").hidden = !showKeys;
  $("terminal-footer").classList.toggle("with-keys", showKeys);
  if (terminalKeysToggle) terminalKeysToggle.checked = showKeys;
}

function renderTerminalSuggestionsToggle() {
  terminalSuggestionsToggle.setAttribute("aria-pressed", terminalSuggestionsEnabled);
  terminalSuggestionsToggle.querySelector("span").textContent = terminalSuggestionsEnabled ? "On" : "Off";
}

terminalSuggestionsToggle.addEventListener("pointerdown", event => event.preventDefault());
terminalSuggestionsToggle.onclick = () => {
  if (typeof recordSettingsSnapshot === "function") recordSettingsSnapshot();
  terminalSuggestionsEnabled = !terminalSuggestionsEnabled;
  for (const session of terminalSessions) session.suggestions.setEnabled(terminalSuggestionsEnabled);
  renderTerminalSuggestionsToggle();
  renderTerminalSuggestions();
  fitVisibleTerminals();
  save(terminalSuggestionsPreference, terminalSuggestionsEnabled);
};
terminalKeysToggle.onchange = () => {
  if (typeof recordSettingsSnapshot === "function") recordSettingsSnapshot();
  terminalKeysVisible = terminalKeysToggle.checked;
  renderTerminalFooter();
  fitVisibleTerminals();
  save(terminalKeysPreference, terminalKeysVisible);
};
renderTerminalFooter();
renderTerminalSuggestionsToggle();

function refreshTerminalSnippets() {
  for (const session of terminalSessions) setTerminalSnippetSources(session, session.repo);
}

function setTerminalSnippetSources(session, repo) {
  const local = allSnippets("");
  const remote = repo ? allSnippets(repo) : emptySnippets;
  if (session.localSnippets === local && session.remoteSnippets === remote) return;
  session.localSnippets = local;
  session.remoteSnippets = remote;
  session.suggestions.setSources({ snippets: [...remote, ...local].map(({ name, script }) => ({ title: name, script })) });
}

async function terminalShellStorageKey(historyKey) {
  if (typeof keyedMetaHash !== "function") return "terminal-shell:" + historyKey;
  return "terminal-shell-h:" + await keyedMetaHash("terminal-shell", historyKey);
}

async function readTerminalShell(historyKey) {
  if (!historyKey) return "auto";
  const hashed = await terminalShellStorageKey(historyKey);
  const saved = read(hashed, null);
  if (saved !== null) return saved;
  const legacyKey = "terminal-shell:" + historyKey;
  const legacy = read(legacyKey, null);
  if (legacy !== null) {
    if (hashed !== legacyKey) {
      try { save(hashed, legacy); localStorage.removeItem(legacyKey); } catch {}
    }
    return legacy;
  }
  return "auto";
}

async function saveTerminalShell(historyKey, value) {
  const hashed = await terminalShellStorageKey(historyKey);
  save(hashed, value);
  const legacyKey = "terminal-shell:" + historyKey;
  if (hashed !== legacyKey) localStorage.removeItem(legacyKey);
}

async function vaultMetaIndexKey(repo) {
  if (!repo || typeof keyedMetaHash !== "function") return null;
  return metaVaultIndexPrefix + await keyedMetaHash("vault-meta", repo);
}

async function recordVaultMetaKey(repo, { historyKey, editorKey } = {}) {
  if (!repo || typeof sealDeviceSecret !== "function" || !identityStorageKey) return;
  try {
    const indexKey = await vaultMetaIndexKey(repo);
    if (!indexKey) return;
    let current = { historyKeys: [], editorKeys: [] };
    const stored = localStorage.getItem(indexKey);
    if (stored?.startsWith(encryptedHostTrust)) {
      current = await readDeviceSecret(indexKey, stored.slice(encryptedHostTrust.length)).catch(() => current);
    }
    let changed = false;
    if (historyKey && !current.historyKeys.includes(historyKey)) {
      current.historyKeys.push(historyKey);
      if (current.historyKeys.length > 500) current.historyKeys = current.historyKeys.slice(-500);
      changed = true;
    }
    if (editorKey && !current.editorKeys.includes(editorKey)) {
      current.editorKeys.push(editorKey);
      if (current.editorKeys.length > 500) current.editorKeys = current.editorKeys.slice(-500);
      changed = true;
    }
    if (changed) {
      localStorage.setItem(indexKey, encryptedHostTrust + await sealDeviceSecret(indexKey, current));
    }
  } catch { /* metadata tracking is best-effort */ }
}

async function purgeVaultMetadata(repo, removedConnections = [], removedIdentities = []) {
  const workspaceConns = ws => [
    ...(ws?.local || []),
    ...(ws?.trash || []).filter(item => item.kind === "connections" && item.entry).map(item => item.entry)
  ];
  const remainingByRepo = [
    ["", [
      ...(data.scratch || []),
      ...(data.localTrash || []).filter(item => item.kind === "connections" && item.entry).map(item => item.entry)
    ]],
    ...Object.entries(data.workspaces || {}).filter(([name]) => name !== repo).map(([name, ws]) => [name, workspaceConns(ws)])
  ];
  const remainingConns = remainingByRepo.flatMap(([, list]) => list);
  const collectTrustKeys = (list, targetSet) => {
    for (const row of list) {
      if (!row?.host) continue;
      targetSet.add(hostTrustKey(row));
      try {
        const chain = [...connectionJumpChain(row, list), row];
        for (let i = 0; i < chain.length; i++) targetSet.add(hopTrustKey(chain[i], chain[i - 1]));
      } catch {}
    }
  };
  const remainingTrustKeys = new Set();
  const remainingHostPorts = new Set();
  for (const [, list] of remainingByRepo) {
    collectTrustKeys(list, remainingTrustKeys);
    for (const row of list) {
      if (row?.host) remainingHostPorts.add(row.host.toLowerCase() + ":" + (row.port || 22));
    }
  }
  const removedTrustKeys = new Set();
  collectTrustKeys(removedConnections, removedTrustKeys);
  const idUsers = new Map(removedIdentities.map(id => [id.id, (id.user || "").trim()]));
  const historyKeys = new Set();
  const editorKeys = new Set();
  const indexKey = await vaultMetaIndexKey(repo);
  if (indexKey) {
    const stored = localStorage.getItem(indexKey);
    if (stored?.startsWith(encryptedHostTrust) && typeof readDeviceSecret === "function") {
      const tracked = await readDeviceSecret(indexKey, stored.slice(encryptedHostTrust.length)).catch(() => null);
      for (const hk of tracked?.historyKeys || []) historyKeys.add(hk);
      for (const ek of tracked?.editorKeys || []) editorKeys.add(ek);
    }
    localStorage.removeItem(indexKey);
  }
  for (const trustKey of removedTrustKeys) {
    if (!remainingTrustKeys.has(trustKey)) await removeHostTrust(trustKey).catch(() => {});
  }
  for (const row of removedConnections) {
    if (!row?.host) continue;
    const hostPort = row.host.toLowerCase() + ":" + (row.port || 22);
    if (remainingHostPorts.has(hostPort)) continue;
    const users = new Set([row.user || "", idUsers.get(row.identityId) || ""].filter(Boolean));
    for (const user of users) historyKeys.add(JSON.stringify([row.host, row.port || 22, user]));
  }
  for (const hk of historyKeys) {
    let parsed = null;
    try { parsed = JSON.parse(hk); } catch {}
    if (Array.isArray(parsed) && remainingHostPorts.has(String(parsed[0] || "").toLowerCase() + ":" + (parsed[1] || 22))) continue;
    const shellKey = await terminalShellStorageKey(hk);
    localStorage.removeItem(shellKey);
    localStorage.removeItem("terminal-shell:" + hk);
    if (typeof deleteTerminalHistory === "function") await deleteTerminalHistory(hk).catch(() => {});
  }
  for (const ek of editorKeys) localStorage.removeItem(ek);
  if (typeof localStorage !== "undefined") {
    try {
      const recents = JSON.parse(localStorage.getItem("hopline-recent-connections") || "[]");
      if (Array.isArray(recents)) {
        const kept = recents.filter(item => item && item.repo !== repo);
        if (kept.length !== recents.length) localStorage.setItem("hopline-recent-connections", JSON.stringify(kept));
      }
    } catch {}
  }
  // Also purge any legacy unhashed editor language keys referencing removed hosts.
  const removedHosts = new Set(removedConnections.filter(r => r?.host).map(r => r.host.toLowerCase())
    .filter(h => !remainingConns.some(c => c?.host && c.host.toLowerCase() === h)));
  if (removedHosts.size && typeof localStorage !== "undefined") {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith("hopline.editor.language.[")) continue;
      try {
        const tuple = JSON.parse(k.slice("hopline.editor.language.".length));
        if (Array.isArray(tuple) && removedHosts.has(String(tuple[0] || "").toLowerCase())) localStorage.removeItem(k);
      } catch {}
    }
  }
}

const terminalOptions = $("terminal-options");
const terminalShell = $("terminal-history-shell");

$("terminal-options-open").onclick = () => {
  const key = terminalSession?.historyKey;
  $("terminal-shell-choice").hidden = !key;
  terminalShell.value = "auto";
  $("terminal-keys-choice").hidden = isTouchDevice();
  terminalKeysToggle.checked = isTouchDevice() || terminalKeysVisible;
  // What the native engine negotiated, per hop: key exchange, cipher and host key type.
  const hops = terminalSession?.hops || [];
  $("terminal-security").hidden = !hops.length;
  $("terminal-security").textContent = hops.map((hop, index) => (hops.length > 1 ? "Hop " + (index + 1) + " (" + hop.name + "): " : "Connection: ") +
    hop.kex + ", " + hop.cipher + ", " + hop.hostKeyAlgorithm).join("\n");
  signal("terminal-options-error", "");
  const firstOption = (!key ? null : terminalShell) || (!$("terminal-keys-choice").hidden ? terminalKeysToggle : null) || $("terminal-manage-snippets");
  if (typeof openDialog === "function") openDialog(terminalOptions, firstOption);
  else terminalOptions.showModal();
  if (key) {
    void readTerminalShell(key).then(value => {
      if (terminalOptions.open && terminalSession?.historyKey === key) terminalShell.value = value;
    }).catch(() => {});
  }
};
$("terminal-options-close").onclick = () => terminalOptions.close();
$("terminal-manage-snippets").onclick = () => {
  terminalOptions.close();
  page("snippets", true);
  $("snippets-back").focus();
};
$("snippets-back").onclick = () => {
  page("terminal");
  $("terminal-options-open").focus();
};
terminalShell.onchange = async () => {
  const key = terminalSession?.historyKey;
  if (!key) return;
  try {
    await saveTerminalShell(key, terminalShell.value);
    if (terminalSession?.repo) void recordVaultMetaKey(terminalSession.repo, { historyKey: key });
    signal("terminal-options-error", "");
  } catch {
    terminalShell.value = await readTerminalShell(key);
    signal("terminal-options-error", "Hopline could not save the shell choice.", "error");
  }
};

function renderTerminalSuggestions() {
  const strip = $("terminal-suggestions");
  const session = terminalSession;
  const showSudoFill = Boolean(session?.ready && !session.ended && session.sudoPrompt && session.sudoIdentity());
  const matches = terminalSuggestionsEnabled && session?.ready && !session.ended ? session.suggestions.matches : [];
  // Keep the suggestion row's height constant while suggestions are enabled so typing never
  // resizes the terminal or sends a PTY resize; height only changes when toggling Suggestions.
  strip.hidden = !terminalSuggestionsEnabled && !showSudoFill;
  if (showSudoFill) {
    strip.toggleAttribute("data-empty", false);
    const button = action("Fill password", "key sudo-fill", () => { void session.fillSudoPassword(); });
    button.id = "terminal-sudo-fill";
    button.title = "Fill identity password (Ctrl+Shift+P)";
    button.setAttribute("aria-keyshortcuts", "Control+Shift+P");
    button.addEventListener("pointerdown", event => event.preventDefault());
    strip.replaceChildren(button);
    strip.scrollLeft = 0;
    return;
  }
  strip.toggleAttribute("data-empty", !matches.length);
  strip.replaceChildren(...matches.map((item, index) => {
    const button = action(item.text, "key", () => session.complete(item));
    button.title = index === 0 ? "Insert " + item.text + " (Tab)" : "Insert " + item.text;
    if (index === 0) button.setAttribute("aria-keyshortcuts", "Tab Control+Space");
    button.addEventListener("pointerdown", event => event.preventDefault());
    return button;
  }));
  strip.scrollLeft = 0;
}

document.addEventListener("keydown", event => {
  if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === "p" &&
      !$("terminal").hidden && terminalSession?.sudoPrompt && !document.querySelector("dialog[open]")) {
    event.preventDefault();
    void terminalSession.fillSudoPassword();
    return;
  }
  if (event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey &&
      (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
      !$("terminal").hidden && isSplitVisible() && !document.querySelector("dialog[open]")) {
    event.preventDefault();
    focusTerminalPane(event.key === "ArrowLeft" ? 0 : 1);
    return;
  }
  if (event.key === "Escape" && $("terminal-tab-menu") && !$("terminal-tab-menu").hidden) {
    event.preventDefault();
    closeTerminalTabMenu();
  }
});

document.addEventListener("pointerdown", event => {
  const menu = $("terminal-tab-menu");
  if (menu && !menu.hidden && !menu.contains(event.target)) closeTerminalTabMenu();
});

function renderTerminalStatus() {
  const split = isSplitVisible();
  const running = terminalSession?.ready && !terminalSession.ended;
  $("terminal-keyboard").hidden = !platform.capabilities.keyboard || !running;
  if (split) {
    $("terminal-reconnect").hidden = true;
    signal("terminal-status", "");
    for (const paneIndex of [0, 1]) {
      const session = terminalPaneActive[paneIndex];
      signal("terminal-pane-status-" + paneIndex, session?.status || "", session?.statusKind);
      const recon = document.querySelector?.(`.terminal-pane-reconnect[data-pane-index="${paneIndex}"]`);
      if (recon) {
        recon.hidden = !session;
        recon.disabled = !session?.ready && !session?.ended;
      }
    }
  } else {
    $("terminal-reconnect").hidden = !terminalSession;
    $("terminal-reconnect").disabled = !terminalSession?.ready && !terminalSession?.ended;
    signal("terminal-status", terminalSession?.status || "", terminalSession?.statusKind);
    if ($("terminal-pane-status-0")) signal("terminal-pane-status-0", "");
    if ($("terminal-pane-status-1")) signal("terminal-pane-status-1", "");
  }
  renderTerminalSuggestions();
}

function renderTerminalEmpty() {
  const empty = $("terminal-empty");
  if (!empty) return;
  empty.hidden = Boolean(terminalSession);
  if ($("terminal-empty-local")) $("terminal-empty-local").hidden = !platform.capabilities.localShell;
  const wrap = $("terminal-empty-recent"), list = $("terminal-empty-recent-list");
  if (!wrap || !list) return;
  const recent = (typeof getRecentConnections === "function" ? getRecentConnections() : [])
    .filter(({ repo, row }) => !connectionNeedsReview(row, repo));
  wrap.hidden = !recent.length || !platform.capabilities.sshNative;
  list.replaceChildren(...recent.map(({ repo, row }) => {
    const ep = formatConnectionEndpoint(row, userFor(row), identityFor(row, repo));
    const btn = action("", "terminal-recent-btn", () => startTerminal("ssh", row, repo));
    btn.append(node("strong", "", row.name), node("small", "", ep));
    return btn;
  }));
}

function renderTerminalLayout(shouldFocus = false) {
  const pane0 = $("terminal-pane-0"), pane1 = $("terminal-pane-1");
  const screens0 = $("terminal-pane-screens-0"), screens1 = $("terminal-pane-screens-1");
  const workspace = $("terminal-workspace"), divider = $("terminal-divider");
  if (!terminalSessions.includes(terminalSession)) terminalSession = terminalSessions[0] || null;
  for (const p of [0, 1]) {
    const list = paneSessions(p);
    if (!list.includes(terminalPaneActive[p])) terminalPaneActive[p] = list[0] || null;
  }
  const split = isSplitVisible();
  if (split) {
    if (!terminalPaneActive[terminalActivePane]) terminalActivePane = terminalPaneActive[0] ? 0 : 1;
    terminalSession = terminalPaneActive[terminalActivePane];
  }
  if (workspace) workspace.classList.toggle("split", split);
  if (pane1) pane1.hidden = !split;
  if (divider) divider.hidden = !split;
  for (const p of [0, 1]) {
    const paneEl = p === 0 ? pane0 : pane1;
    const bar = paneEl?.querySelector(".terminal-pane-bar");
    if (bar) bar.hidden = !split;
    if (paneEl) paneEl.classList.toggle("active", split ? terminalActivePane === p : p === 0);
  }
  const splitBtn = $("terminal-split");
  if (splitBtn) {
    const canSplit = canSplitTerminals() && terminalSessions.length > 0;
    splitBtn.hidden = !canSplit;
    splitBtn.setAttribute("aria-pressed", String(split));
    splitBtn.title = split ? "Combine panes into tabs" : "Split terminal side by side";
    const splitLabel = splitBtn.querySelector(".split-label");
    if (splitLabel) splitLabel.textContent = split ? "Unsplit" : "Split";
  }
  const filesBtn = $("terminal-files");
  if (filesBtn) {
    filesBtn.hidden = !(terminalSession && terminalSession.mode === "ssh" && terminalSession.row && platform.capabilities.sshNative);
  }
  const dragEnabled = canSplitTerminals();
  if (split && screens0 && screens1) {
    $("terminal-tabs").hidden = true;
    $("terminal-host").hidden = false;
    $("terminal-host").textContent = terminalSession?.label || "Terminal";
    $("terminal-end").hidden = true;
    for (const p of [0, 1]) {
      const tabsEl = $("terminal-pane-tabs-" + p);
      const screensEl = p === 0 ? screens0 : screens1;
      const list = paneSessions(p);
      if (tabsEl) {
        for (const item of list) {
          item.tab.setAttribute("aria-pressed", String(item === terminalPaneActive[p]));
          item.tab.draggable = dragEnabled;
          tabsEl.append(item.tab);
        }
      }
      for (const item of list) {
        if (item.screen.parentElement !== screensEl) screensEl.append(item.screen);
        item.screen.hidden = item !== terminalPaneActive[p];
      }
    }
  } else {
    const multi = terminalSessions.length > 1;
    $("terminal-tabs").hidden = !terminalSession || !multi;
    $("terminal-host").hidden = Boolean(terminalSession && multi);
    $("terminal-host").textContent = terminalSession?.label || "Terminal";
    $("terminal-end").hidden = !terminalSession;
    const targetScreens = screens0 || $("terminal-footer")?.parentElement;
    for (const item of terminalSessions) {
      item.tab.setAttribute("aria-pressed", String(item === terminalSession));
      item.tab.draggable = dragEnabled;
      $("terminal-tabs").append(item.tab);
      if (screens0) {
        if (item.screen.parentElement !== screens0) screens0.append(item.screen);
      } else if (targetScreens && item.screen.parentElement !== targetScreens) {
        $("terminal-footer").before(item.screen);
      }
      item.screen.hidden = item !== terminalSession;
    }
  }
  $("terminal-session").hidden = !terminalSession;
  applyTerminalSplitRatio();
  renderTerminalEmpty();
  renderTerminalStatus();
  if (!terminalSession) {
    $("terminal-keys").replaceChildren();
    ($("terminal-empty-open") || $("terminal-new")).focus();
    return;
  }
  renderTerminalFooter();
  terminalKeys(terminalSession);
  fitVisibleTerminals();
  requestAnimationFrame(() => fitVisibleTerminals());
  if (!split && terminalSessions.length > 1) terminalSession.tab.scrollIntoView({ block: "nearest", inline: "nearest" });
  if (shouldFocus) terminalSession.focus();
}

function selectTerminal(session, shouldFocus = true) {
  if (session && terminalSessions.includes(session)) {
    const pane = session.pane || 0;
    if (isSplitVisible()) {
      terminalActivePane = pane;
      terminalPaneActive[pane] = session;
    } else {
      terminalPaneActive[pane] = session;
    }
    terminalSession = session;
  } else {
    terminalSession = session || null;
  }
  renderTerminalLayout(shouldFocus);
}

async function confirmCloseTerminal(target) {
  if (!target || !terminalSessions.includes(target)) return;
  if (target.ready && !target.ended && typeof confirmAction === "function") {
    const ok = await confirmAction({
      title: "Close live terminal session?",
      object: target.label || "Terminal",
      description: "Ends this running shell session and discards its terminal buffer.",
      action: "Close session"
    });
    if (!ok || !terminalSessions.includes(target)) return;
  }
  endTerminal(target);
}

function endTerminal(target = terminalSession) {
  if (!target) return;
  const index = terminalSessions.indexOf(target);
  if (index < 0) return;
  const pane = target.pane || 0;
  closeTerminalTabMenu();
  target.dispose();
  target.screen.remove();
  target.tab.remove();
  terminalSessions.splice(index, 1);
  if (terminalPaneActive[pane] === target) terminalPaneActive[pane] = null;
  if (terminalSplit) {
    const left = paneSessions(0), right = paneSessions(1);
    if (!left.length || !right.length) {
      terminalSplit = false;
      for (const item of terminalSessions) item.pane = 0;
      terminalActivePane = 0;
      terminalPaneActive[1] = null;
      terminalPaneActive[0] = terminalSessions[0] || null;
      selectTerminal(terminalPaneActive[0]);
    } else {
      if (!terminalPaneActive[pane]) terminalPaneActive[pane] = paneSessions(pane)[0];
      const nextFocused = terminalPaneActive[terminalActivePane] || terminalPaneActive[0] || terminalPaneActive[1];
      selectTerminal(nextFocused);
    }
  } else {
    selectTerminal(terminalSessions[index] || terminalSessions[index - 1]);
  }
  if (typeof render === "function") render();
}

function terminalKeys(session) {
  const items = [
    ["Ctrl", null], ["Esc", "\x1b"], ["Tab", "\t"], ["↑", "\x1b[A"], ["↓", "\x1b[B"],
    ["←", "\x1b[D"], ["→", "\x1b[C"], ["Home", "\x1b[H"], ["End", "\x1b[F"]
  ];
  $("terminal-keys").replaceChildren(...items.map(([label, value]) => {
    const button = action(label, "key", () => {
      if (value === null) {
        session.ctrl = !session.ctrl;
        button.setAttribute("aria-pressed", session.ctrl);
      } else session.write(value);
      session.focus();
    });
    if (value === null) {
      session.ctrlButton = button;
      button.setAttribute("aria-pressed", session.ctrl);
    }
    button.addEventListener("pointerdown", event => event.preventDefault());
    return button;
  }));
}

function startTerminal(mode, row, repo = data.repo, previous = null, targetPane = null) {
  if (mode === "ssh" && row) {
    const review = connectionNeedsReview(row, repo);
    if (review) {
      if (typeof toast === "function") toast("Review “" + review.name + "” in Edit before connecting.");
      if (typeof edit === "function" && repo === data.repo) edit(review);
      return;
    }
    if (typeof recordRecentConnection === "function") recordRecentConnection(row, repo);
  }
  page("terminal");
  const name = row?.name || "Local shell";
  let label = previous?.label || name;
  if (!previous) {
    for (let suffix = 2; terminalSessions.some(item => item.label === label); suffix++)
      label = name + " (" + suffix + ")";
  }
  let assignedPane = 0;
  if (previous) {
    assignedPane = previous.pane || 0;
  } else if (targetPane === 1 && canSplitTerminals() && terminalSessions.length > 0) {
    assignedPane = 1;
    terminalSplit = true;
    terminalActivePane = 1;
  } else if (isSplitVisible()) {
    assignedPane = terminalActivePane;
  }
  const screen = node("div", "terminal-screen");
  screen.setAttribute("aria-label", "Terminal output");
  $("terminal-session").hidden = false;
  if (previous) {
    previous.dispose();
    previous.screen.replaceWith(screen);
  } else {
    const screensHost = $("terminal-pane-screens-" + assignedPane) || $("terminal-pane-screens-0");
    if (screensHost) screensHost.append(screen);
    else $("terminal-footer").before(screen);
  }

  const shouldRenderStatus = s =>
    terminalSession === s || (isSplitVisible() && (terminalPaneActive[0] === s || terminalPaneActive[1] === s));
  const failed = message => {
    if (session.closed) return;
    session.ended = true;
    session.closeStream();
    session.status = typeof message === "string" ? message : (message?.message || String(message));
    session.statusKind = "error";
    if (shouldRenderStatus(session)) renderTerminalStatus();
  };
  const session = new HoplineSession(screen, result => {
    if (result.ready) session.ready = true;
    session.status = result.ended ? "Session ended." : "";
    if (shouldRenderStatus(session)) renderTerminalStatus();
  }, failed);
  setTerminalSnippetSources(session, repo);
  session.screen = screen;
  session.label = label;
  session.pane = assignedPane;
  session.status = previous ? "Reconnecting…" : "Starting terminal…";
  session.tab = previous?.tab || action(label, "");
  session.tab.onclick = () => selectTerminal(session);
  session.tab.oncontextmenu = event => {
    event.preventDefault();
    openTerminalTabMenu(session, event.clientX, event.clientY);
  };
  session.tab.ondragstart = event => {
    if (!canSplitTerminals()) { event.preventDefault(); return; }
    draggedTerminalSession = session;
    event.dataTransfer?.setData("text/plain", session.label || "terminal");
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
  };
  session.tab.ondragend = () => {
    draggedTerminalSession = null;
    hideTerminalDropHints();
  };
  session.tab.title = label;
  if (previous) {
    terminalSessions[terminalSessions.indexOf(previous)] = session;
    if (terminalPaneActive[assignedPane] === previous) terminalPaneActive[assignedPane] = session;
  } else {
    terminalSessions.push(session);
  }
  terminalPaneActive[assignedPane] = session;
  selectTerminal(session);
  if (typeof render === "function") render();
  session.start(mode, row, repo).catch(failed);
}

function openTerminalPicker(targetPane = null) {
  const dialog = $("terminal-picker"), list = $("terminal-picker-list");
  const choice = (name, endpoint, select) => {
    const button = action("", "terminal-picker-item", () => {
      dialog.close();
      select();
    });
    button.append(node("strong", "", name));
    if (endpoint) button.append(node("small", "", endpoint));
    return button;
  };
  list.replaceChildren();
  if (platform.capabilities.localShell) list.append(choice("Local shell", "", () => startTerminal("local", undefined, data.repo, null, targetPane)));
  for (const repo of [data.repo, ...copyDestinations(data.repo)]) {
    const connections = all(repo);
    if (!connections.length) continue;
    const group = node("div", "terminal-picker-group");
    group.append(node("h3", "", vaultLabel(repo)));
    for (const row of connections) {
      const user = row.user || identityFor(row, repo)?.user;
      const endpoint = (user ? user + "@" : "") + row.host +
        (row.port === 22 ? "" : " · Port " + row.port);
      group.append(choice(row.name, row.needsReview ? endpoint + " · Review required" : endpoint, async () => {
        if (!row.needsReview) {
          startTerminal("ssh", row, repo, null, targetPane);
        } else if (editAvailable() && await switchVault(repo)) {
          page("connections");
          edit(row);
        }
      }));
    }
    list.append(group);
  }
  if (!list.children.length) {
    list.append(node("p", "field-help", "No saved connections or local shell available on this device."));
  }
  list.scrollTop = 0;
  if (typeof openDialog === "function") openDialog(dialog, list.querySelector("button") || $("terminal-picker-close"));
  else dialog.showModal();
}

let fileSession;
const emptyPane = () => ({ path: null, entries: [], selected: null });
let files, activePane, fileBusy;

function fileActionsDisabled() {
  return fileBusy || !fileSession || fileSession.connecting || fileSession.ended;
}

function fileReconnectDisabled() {
  return fileBusy || !fileSession || fileSession.connecting;
}

function renderFiles() {
  for (const button of document.querySelectorAll("[data-pane]"))
    button.setAttribute("aria-pressed", button.dataset.pane === activePane);
  const disabled = fileActionsDisabled();
  const columns = $("file-columns");
  columns.replaceChildren();
  for (const [side, label] of [["local", "This device"], ["remote", "Server"]]) {
    const data = files[side];
    const panel = node("section", "file-pane" + (side === activePane ? " active" : ""));
    panel.setAttribute("aria-label", label);
    const heading = node("div", "file-heading");
    heading.append(node("h3", "", label));
    const parent = data.path && data.path !== "/" ? data.path.slice(0, data.path.lastIndexOf("/")) || "/" : null;
    const up = action("", "icon-button", () => loadFiles(side, parent), "up");
    up.setAttribute("aria-label", "Go to parent " + label.toLowerCase() + " folder");
    up.disabled = disabled || !parent;
    const refresh = action("", "icon-button", () => loadFiles(side, data.path || (side === "local" ? "/" : ".")), "refresh");
    refresh.setAttribute("aria-label", "Refresh " + label.toLowerCase() + " folder");
    refresh.disabled = disabled;
    heading.append(up, refresh);
    const location = data.path && (side === "local" ? "~" + data.path : data.path);
    const fallbackPath = fileSession?.connecting ? "Connecting…" :
      fileSession?.ended ? "Disconnected — tap Reconnect" : "Choose Refresh to load files";
    const path = node("p", "file-path", location || fallbackPath);
    const list = node("div", "file-list");
    if (data.path && !data.entries.length) list.append(node("p", "file-empty", "This folder is empty."));
    for (const entry of data.entries) {
      const item = node("div", "file-item");
      const target = (data.path === "/" ? "" : data.path) + "/" + entry.name;
      const button = action(entry.name, "file-entry", () => {
        if (entry.directory) loadFiles(side, target);
        else {
          data.selected = data.selected === entry.name ? null : entry.name;
          for (const [index, control] of Array.from(list.querySelectorAll(".file-entry")).entries()) {
            const saved = data.entries[index];
            if (!saved.directory) control.setAttribute("aria-pressed", saved.name === data.selected);
          }
          fileActions();
        }
      }, entry.directory ? "folder" : "file");
      if (!entry.directory) button.setAttribute("aria-pressed", data.selected === entry.name);
      button.disabled = disabled;
      item.append(button);
      if (entry.link) {
        const follow = action("", "icon-button", () => loadFiles(side, target), "folder");
        follow.setAttribute("aria-label", "Open " + entry.name + " as a folder");
        follow.disabled = disabled;
        item.append(follow);
      }
      list.append(item);
    }
    panel.append(heading, path, list);
    if (data.truncated) panel.append(node("p", "file-empty", "Showing the first 10,000 entries."));
    columns.append(panel);
  }
  fileActions();
}

function fileActions() {
  const upload = $("transfer-upload"), download = $("transfer-download");
  const disabled = fileActionsDisabled();
  $("transfer-reconnect").disabled = fileReconnectDisabled();
  $("file-import").disabled = disabled || !files.local.path;
  $("file-export").disabled = disabled || !files.local.selected;
  upload.disabled = disabled || !files.local.selected || !files.remote.path;
  download.disabled = disabled || !files.remote.selected || !files.local.path;
  const selected = files.remote.entries.find(entry => entry.name === files.remote.selected);
  $("file-open-text").disabled = disabled || !selected || selected.link || !files.remote.path;
  $("file-new-text").disabled = disabled || !files.remote.path;
  upload.setAttribute("aria-label", files.local.selected ? "Upload " + files.local.selected : "Upload");
  download.setAttribute("aria-label", files.remote.selected ? "Download " + files.remote.selected : "Download");
}
function fileJob(command, fields, message, callback, status = "transfer-status") {
  const session = fileSession;
  if (fileActionsDisabled() || !session.queue(command, fields, (result, error) => {
    if (fileSession !== session) return;
    fileBusy = false;
    if (error) {
      renderFiles();
      if (status === "file-editor-status") updateFileEditor();
      signal(status, error, "error");
    } else callback(result);
  })) return;
  fileBusy = true;
  renderFiles();
  signal(status, message);
  return true;
}
function loadFiles(side, path, next) {
  fileJob(side + "-list", { path }, side === "local" ? "Reading device files…" : "Reading server files…", result => {
    const previous = files[side];
    const selected = result.path === previous.path && result.entries.some(entry => entry.name === previous.selected && !entry.directory)
      ? previous.selected : null;
    files[side] = { ...result, selected };
    if (next) next();
    else {
      renderFiles();
      signal("transfer-status", "");
    }
  });
}
function copyFile(direction) {
  const from = direction === "upload" ? "local" : "remote";
  const to = from === "local" ? "remote" : "local";
  const name = files[from].selected;
  if (!name || !files[to].path) return;
  fileJob("transfer", { direction, name, local: files.local.path, remote: files.remote.path },
    (direction === "upload" ? "Uploading " : "Downloading ") + name + "…", () => {
      fileJob(to + "-list", { path: files[to].path }, "Refreshing files…", result => {
        files[to] = { ...result, selected: null };
        files[from].selected = null;
        renderFiles();
        signal("transfer-status", direction === "upload" ? "Upload complete." : "Download complete.", "success");
      });
    });
}

const fileEditor = $("file-editor");
const fileEditorPage = $("file-editor-page");
const fileEditorForm = $("file-editor-form");
const fileEditorName = $("file-editor-name");
const fileEditorClose = $("file-editor-close");
const transfer = $("transfer");
const useEditorPage = platform.capabilities.fullPageEditor;
const fileWrapButton = $("file-editor-wrap");
const fileWrapKey = "file-editor-wrap-lines";
let fileWrapLines = read(fileWrapKey, useEditorPage);
if (useEditorPage) {
  fileEditorPage.append(fileEditorForm);
  fileEditorClose.setAttribute("aria-label", "Back to Files");
  const backIcon = fileEditorClose.firstElementChild;
  backIcon.replaceChildren();
  icon(backIcon, "back");
}
const fileEditorCode = new HoplineCodeEditor.CodeEditor(fileEditorForm, $("file-editor-text"), () => {
  updateFileEditor();
  if ($("file-editor-status").classList.contains("success")) signal("file-editor-status", "");
}, () => fileEditorForm.requestSubmit());
const nonTextControls = /[\x00-\x08\x0B\x0E-\x1F\x7F]/;
let editingFile;

fileWrapButton.onclick = () => {
  if (typeof recordSettingsSnapshot === "function") recordSettingsSnapshot();
  fileWrapLines = !fileWrapLines;
  fileEditorCode.setWrapLines(fileWrapLines);
  fileWrapButton.setAttribute("aria-pressed", fileWrapLines);
  try { save(fileWrapKey, fileWrapLines); } catch { /* The toggle still works for the current session. */ }
};

async function fileLanguageKey(path) {
  const { row, user, repo } = fileSession;
  const raw = JSON.stringify([row.host.toLowerCase(), Number(row.port || 22), user, path]);
  if (typeof keyedMetaHash !== "function") return "hopline.editor.language." + raw;
  const hashed = "hopline.editor.language.h:" + await keyedMetaHash("editor-language", raw);
  const legacy = "hopline.editor.language." + raw;
  try {
    const oldVal = localStorage.getItem(legacy);
    if (oldVal !== null) {
      if (localStorage.getItem(hashed) === null) localStorage.setItem(hashed, oldVal);
      localStorage.removeItem(legacy);
    }
  } catch {}
  if (repo) void recordVaultMetaKey(repo, { editorKey: hashed });
  return hashed;
}

function updateFileEditor() {
  fileEditorCode.setReadOnly(fileBusy);
  fileEditorClose.disabled = fileBusy;
  fileEditorName.disabled = fileBusy;
  $("file-editor-reconnect").disabled = fileReconnectDisabled();
  $("file-editor-save").disabled = fileActionsDisabled() || !editingFile ||
    (editingFile.path ? fileEditorCode.doc.eq(editingFile.doc) : !validHoplineFilename(fileEditorName.value));
}

async function showFileEditor(file, text) {
  editingFile = file;
  const langKey = file.path ? await fileLanguageKey(file.path) : null;
  if (editingFile !== file) return;
  $("file-editor-path").textContent = file.path || "Untitled · " + file.directory;
  $("file-editor-name-field").hidden = Boolean(file.path);
  fileEditorName.value = "";
  signal("transfer-status", "");
  signal("file-editor-status", "");
  if (useEditorPage) {
    page(fileEditorPage.id);
    transfer.close();
    fileEditorForm.scrollTop = 0;
  } else if (typeof openDialog === "function") {
    openDialog(fileEditor, file.path ? null : fileEditorName);
  } else fileEditor.showModal();
  fileEditorCode.open(text, file.path || "", langKey, {wrapLines: fileWrapLines});
  fileWrapButton.setAttribute("aria-pressed", fileWrapLines);
  file.doc = fileEditorCode.doc;
  updateFileEditor();
  if (useEditorPage) fileEditorClose.focus({preventScroll: true});
}

$("file-open-text").onclick = () => {
  const {path: directory, selected} = files.remote;
  const path = relayJoinPath(directory, selected);
  fileJob("open-text", {path}, "Opening " + selected + "…", original => {
    renderFiles();
    let text;
    try { text = sshUtf8.decode(original); } catch { /* Invalid UTF-8. */ }
    if (text === undefined || nonTextControls.test(text)) {
      signal("transfer-status", "The text editor can open UTF-8 text files only.", "error");
      return;
    }
    const lineEnding = text.match(/\r\n|\r|\n/)?.[0] || "\n";
    const bom = original[0] === 0xef && original[1] === 0xbb && original[2] === 0xbf ? "\uFEFF" : "";
    showFileEditor({path, original, lineEnding, bom}, text);
  });
};

$("file-new-text").onclick = () => showFileEditor({
  path: null, directory: files.remote.path, lineEnding: "\n", bom: ""
}, "");

function pendingFilePath(file) {
  return file.path || relayJoinPath(file.directory, fileEditorName.value);
}

fileEditorName.oninput = () => {
  if (!editingFile || editingFile.path) return;
  const path = validHoplineFilename(fileEditorName.value) ? pendingFilePath(editingFile) : "";
  fileEditorCode.setPath(path);
  updateFileEditor();
};

fileEditorName.onkeydown = event => {
  if (event.key === "Enter") {
    event.preventDefault();
    fileEditorCode.view.focus();
  }
};

fileEditorForm.onsubmit = async event => {
  event.preventDefault();
  if ($("file-editor-save").disabled) return;
  const file = editingFile;
  const doc = fileEditorCode.doc;
  const text = doc.toString();
  if (nonTextControls.test(text)) {
    signal("file-editor-status", "Remove unsupported control characters before saving.", "error");
    return;
  }
  const updated = sshText.encode(file.bom + text.replaceAll("\n", file.lineEnding));
  if (updated.length > hoplineTextLimit) {
    signal("file-editor-status", "The text editor supports files up to 1 MiB.", "error");
    return;
  }
  const path = pendingFilePath(file);
  const errors = fileEditorCode.check().filter(problem => problem.severity === "error").length;
  if (errors && (!await confirmAction({ title: "Save a file with errors?", object: path,
    description: "The editor found " + errors + (errors === 1 ? " error" : " errors") + " in this file. Save it to the server anyway?",
    action: "Save anyway" }) || editingFile !== file)) return;
  const command = file.path ? "save-text" : "create-text";
  if (fileJob(command, {path, directory: file.directory, original: file.original, updated}, "Saving to server…", () => {
    if (!file.path) {
      file.path = path;
      void fileLanguageKey(path).then(k => { if (editingFile === file) fileEditorCode.rememberAs(k); });
      $("file-editor-path").textContent = path;
      $("file-editor-name-field").hidden = true;
    }
    file.original = updated;
    file.doc = doc;
    renderFiles();
    updateFileEditor();
    signal("file-editor-status", "Saved to the server.", "success");
  }, "file-editor-status")) updateFileEditor();
};

const fileEditorClean = () => !editingFile || fileEditorCode.doc.eq(editingFile.doc);
async function canCloseFileEditor() {
  if (fileBusy) return false;
  if (fileEditorClean()) return true;
  const file = editingFile;
  return await confirmAction({ title: "Discard unsaved edits?", object: file.path || pendingFilePath(file),
    description: "Your changes to this file have not been saved to the server.", action: "Discard edits" }) &&
    editingFile === file && !fileBusy;
}
async function closeFileEditor() {
  if (!editingFile || !await canCloseFileEditor()) return;
  if (useEditorPage) {
    const opener = $(editingFile.directory ? "file-new-text" : "file-open-text");
    page("connections");
    if (typeof openDialog === "function") openDialog(transfer, opener.disabled ? $("transfer-close") : opener);
    else transfer.showModal();
    finishFileEditing();
    (opener.disabled ? $("transfer-close") : opener).focus();
  } else fileEditor.close();
}
fileEditorClose.onclick = closeFileEditor;
fileEditorPage.addEventListener("keydown", event => {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  event.preventDefault();
  closeFileEditor();
});
fileEditor.addEventListener("cancel", event => {
  if (fileEditorCode.closePanel()) event.preventDefault();
  else if (fileBusy || !fileEditorClean()) {
    event.preventDefault();
    closeFileEditor();
  }
});
fileEditor.addEventListener("close", () => {
  if (!fileEditor.open) finishFileEditing();
});
function finishFileEditing() {
  const file = editingFile;
  fileEditorCode.close();
  editingFile = null;
  if (file?.path && file.directory && fileSession && !fileSession.ended && files.remote.path === file.directory)
    loadFiles("remote", file.directory);
}

function openTransfer(row, repo = data.repo) {
  if (row && typeof recordRecentConnection === "function") recordRecentConnection(row, repo);
  files = { local: emptyPane(), remote: emptyPane() };
  activePane = "local";
  fileBusy = false;
  $("transfer-browser").hidden = true;
  $("transfer-host").textContent = row.name;
  connectFiles(row, repo);
  if (typeof openDialog === "function") openDialog(transfer);
  else { transfer.showModal(); $("transfer-close").focus(); }
}

function fileEditorOpen() {
  return fileEditor.open || !fileEditorPage.hidden;
}

function connectFiles(row, repo, previous) {
  fileSession?.dispose();
  const message = previous ? "Reconnecting to the server…" : "Connecting to the server…";
  signal("transfer-status", message);
  if (fileEditorOpen()) signal("file-editor-status", message);
  const failure = message => {
    if (fileSession !== session) return;
    signal("transfer-status", message, "error");
    fileBusy = false;
    session.connecting = false;
    session.ended = true;
    session.closeStream();
    renderFiles();
    if (fileEditorOpen()) {
      updateFileEditor();
      signal("file-editor-status", message, "error");
    }
  };
  const session = new HoplineSession(null, result => {
    if (fileSession !== session) return;
    if (result.ended) {
      failure("The SSH connection ended. Tap Reconnect to try again.");
      return;
    }
    if (!result.ready) return;
    session.connecting = false;
    $("transfer-browser").hidden = false;
    renderFiles();
    signal("transfer-status", "");
    if (fileEditorOpen()) {
      updateFileEditor();
      signal("file-editor-status", "Reconnected to the server.", "success");
      return;
    }
    const loadServer = () => loadFiles("remote", files.remote.path || ".");
    if (files.local.path) loadServer();
    else loadFiles("local", "/", loadServer);
  }, failure);
  fileSession = session;
  session.connecting = true;
  renderFiles();
  if (fileEditorOpen()) updateFileEditor();
  session.start("files", row, repo, previous?.user).catch(failure);
}

$("transfer-reconnect").onclick = $("file-editor-reconnect").onclick = () => {
  if (!fileReconnectDisabled()) connectFiles(fileSession.row, fileSession.repo, fileSession);
};

// Local shell visibility is controlled on #local and #connections-local-menu below.

// Windows: which shell a new local terminal runs, saved on this computer only.
const localShellKey = "hopline-local-shell";
const localShellChoice = () => localStorage.getItem(localShellKey) || "auto";

async function renderLocalShells() {
  const section = $("local-shell-settings");
  section.hidden = !platform.localShells;
  if (!platform.localShells) return;
  const select = $("local-shell");
  let choices;
  try { choices = await platform.localShells(); }
  catch { choices = [{ id: "auto", label: "Automatic" }]; }
  const saved = localShellChoice();
  if (!choices.some(choice => choice.id === saved))
    choices.push({ id: saved, label: saved.replace(/^wsl:/, "WSL: ") + " (not found)" });
  select.replaceChildren(...choices.map(choice => new Option(choice.label, choice.id)));
  select.value = saved;
}

$("local-shell").onchange = () => {
  if (typeof recordSettingsSnapshot === "function") recordSettingsSnapshot();
  const value = $("local-shell").value;
  if (value === "auto") localStorage.removeItem(localShellKey);
  else localStorage.setItem(localShellKey, value);
  if (typeof renderSettingsHistory === "function") renderSettingsHistory();
};
$("local").onclick = () => startTerminal("local");
if ($("connections-local-menu")) $("connections-local-menu").onclick = () => {
  closeConnectionMenu();
  startTerminal("local");
};
if ($("connections-local-menu")) $("connections-local-menu").hidden = !platform.capabilities.localShell;
if ($("local")) $("local").hidden = !platform.capabilities.localShell;
$("terminal-new").onclick = () => openTerminalPicker(null);
if ($("terminal-split")) $("terminal-split").onclick = toggleTerminalSplit;
if ($("terminal-files")) $("terminal-files").onclick = () => {
  if (terminalSession?.mode === "ssh" && terminalSession.row) openTransfer(terminalSession.row, terminalSession.repo);
};
$("terminal-picker-close").onclick = () => $("terminal-picker").close();
$("terminal-end").onclick = () => { void confirmCloseTerminal(terminalSession); };
for (const paneIndex of [0, 1]) {
  const paneEl = $("terminal-pane-" + paneIndex);
  if (paneEl) {
    paneEl.addEventListener("pointerdown", event => {
      if (!isSplitVisible() || terminalActivePane === paneIndex) return;
      if (event.target.closest(".terminal-pane-actions")) return;
      focusTerminalPane(paneIndex, !event.target.closest(".terminal-pane-tabs button"));
    });
  }
  const recon = document.querySelector?.(`.terminal-pane-reconnect[data-pane-index="${paneIndex}"]`);
  if (recon) {
    recon.onclick = () => {
      const session = terminalPaneActive[paneIndex];
      if (session && (session.ready || session.ended)) startTerminal(session.mode, session.row, session.repo, session);
    };
  }
  const closeBtn = document.querySelector?.(`.terminal-pane-close[data-pane-index="${paneIndex}"]`);
  if (closeBtn) {
    closeBtn.onclick = () => { void confirmCloseTerminal(terminalPaneActive[paneIndex]); };
  }
}
if ($("terminal-divider")) {
  const divider = $("terminal-divider");
  let dragging = false;
  const updateFromClientX = clientX => {
    const workspace = $("terminal-workspace");
    if (!workspace || !isSplitVisible()) return;
    const rect = workspace.getBoundingClientRect();
    if (!rect.width) return;
    const minRatio = Math.max(0.25, Math.min(0.45, terminalPaneMinPx / rect.width));
    const raw = (clientX - rect.left) / rect.width;
    terminalSplitRatio = Math.max(minRatio, Math.min(1 - minRatio, raw));
    applyTerminalSplitRatio();
    fitVisibleTerminals();
  };
  divider.addEventListener("pointerdown", event => {
    if (!isSplitVisible()) return;
    dragging = true;
    divider.classList.add("dragging");
    divider.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  });
  divider.addEventListener("pointermove", event => {
    if (!dragging) return;
    updateFromClientX(event.clientX);
  });
  const finishDrag = event => {
    if (!dragging) return;
    dragging = false;
    divider.classList.remove("dragging");
    if (event?.pointerId !== undefined) divider.releasePointerCapture?.(event.pointerId);
    saveTerminalSplitRatio(terminalSplitRatio);
    applyTerminalSplitRatio();
    fitVisibleTerminals();
    requestAnimationFrame(() => fitVisibleTerminals());
  };
  divider.addEventListener("pointerup", finishDrag);
  divider.addEventListener("pointercancel", finishDrag);
  divider.addEventListener("dblclick", () => {
    if (!isSplitVisible()) return;
    saveTerminalSplitRatio(0.5);
    applyTerminalSplitRatio();
    fitVisibleTerminals();
  });
  divider.addEventListener("keydown", event => {
    if (!isSplitVisible()) return;
    if (event.key === "ArrowLeft") { event.preventDefault(); saveTerminalSplitRatio(terminalSplitRatio - 0.04); }
    else if (event.key === "ArrowRight") { event.preventDefault(); saveTerminalSplitRatio(terminalSplitRatio + 0.04); }
    else if (event.key === "Home" || event.key === "0") { event.preventDefault(); saveTerminalSplitRatio(0.5); }
    else return;
    applyTerminalSplitRatio();
    fitVisibleTerminals();
  });
}
if ($("terminal-workspace")) {
  const workspace = $("terminal-workspace");
  workspace.addEventListener("dragover", event => {
    if (!draggedTerminalSession || !canSplitTerminals()) return;
    const rect = workspace.getBoundingClientRect();
    if (!rect.width) return;
    const onRight = event.clientX >= rect.left + rect.width / 2;
    const split = isSplitVisible();
    if (!split) {
      if (terminalSessions.length < 2 || !onRight) {
        hideTerminalDropHints();
        return;
      }
      event.preventDefault();
      if ($("terminal-drop-right")) $("terminal-drop-right").hidden = false;
      if ($("terminal-drop-left")) $("terminal-drop-left").hidden = true;
    } else {
      const fromPane = draggedTerminalSession.pane || 0;
      if ((onRight && fromPane === 0) || (!onRight && fromPane === 1)) {
        event.preventDefault();
        if ($("terminal-drop-right")) $("terminal-drop-right").hidden = !onRight;
        if ($("terminal-drop-left")) $("terminal-drop-left").hidden = onRight;
      } else {
        hideTerminalDropHints();
      }
    }
  });
  workspace.addEventListener("dragleave", event => {
    if (!workspace.contains(event.relatedTarget)) hideTerminalDropHints();
  });
  workspace.addEventListener("drop", event => {
    const dragged = draggedTerminalSession;
    draggedTerminalSession = null;
    hideTerminalDropHints();
    if (!dragged || !canSplitTerminals()) return;
    const rect = workspace.getBoundingClientRect();
    if (!rect.width) return;
    const onRight = event.clientX >= rect.left + rect.width / 2;
    if (!isSplitVisible()) {
      if (terminalSessions.length >= 2 && onRight) {
        event.preventDefault();
        moveTerminalToPane(dragged, 1);
      }
    } else {
      const targetPane = onRight ? 1 : 0;
      if ((dragged.pane || 0) !== targetPane) {
        event.preventDefault();
        moveTerminalToPane(dragged, targetPane);
      }
    }
  });
}

// Workspace settings → SSH engine (only where the native engine exists).

// Tunnels: each saved connection's forwards run on one native SSH connection of their own,
// separate from its terminals, so closing a terminal leaves them running.
const tunnels = new Map();
let tunnelStatus = [];
let tunnelTimer = 0;

function tunnelBytes(count) {
  if (count < 1024) return count + " B";
  const units = ["KB", "MB", "GB", "TB"];
  let value = count / 1024, unit = 0;
  for (; value >= 1024 && unit < units.length - 1; unit++) value /= 1024;
  return value.toFixed(value < 10 ? 1 : 0) + " " + units[unit];
}

function connectionHasSession(id) {
  return terminalSessions.some(session => session.mode === "ssh" && session.row?.id === id && !session.ended);
}

function connectionTunnelState(id) {
  const entry = tunnels.get(id);
  if (!entry) return { state: "idle", count: 0, active: 0, reason: "" };
  const forwardErrors = entry.forwards.filter(f => f.error).map(f => f.error);
  if (entry.ended) {
    if (entry.failed) return { state: "failed", count: 0, active: 0, reason: entry.status || "Tunnel connection failed." };
    return { state: "idle", count: 0, active: 0, reason: entry.status || "" };
  }
  if (!entry.connection || entry.starting) return { state: "starting", count: 0, active: 0, reason: entry.status || "Connecting…" };
  let count = 0, active = 0, listening = 0;
  for (const f of entry.forwards) {
    if (f.id) listening++;
    const st = tunnelStatus.find(item => item.id === f.id);
    if (st) { count += st.connections || 0; active += st.active || 0; }
  }
  if (!listening && forwardErrors.length) return { state: "failed", count: 0, active: 0, reason: forwardErrors[0] };
  return { state: "running", count, active, reason: forwardErrors[0] || "" };
}

function rowTunnelButton(row, repo) {
  if (!platform.capabilities.sshNative || !row.forwards?.length) return null;
  const info = connectionTunnelState(row.id);
  const button = node("button", "secondary tunnel-btn " + info.state);
  button.type = "button";
  button.dataset.tunnelState = info.state;
  button.dataset.tunnelConnection = row.id;
  if (info.state === "running") {
    const dot = node("span", "state-dot active");
    const label = info.count > 0 ? "Tunnels · " + info.count : "Tunnels";
    button.append(dot, document.createTextNode(label));
    button.title = info.reason || ("Stop tunnels (" + info.count + " connections)");
    button.setAttribute("aria-label", "Stop tunnels for " + row.name);
    button.onclick = event => { event.stopPropagation(); stopTunnels(row.id); };
  } else if (info.state === "starting") {
    const dot = node("span", "state-dot");
    button.append(dot, document.createTextNode("Starting…"));
    button.title = "Cancel starting tunnels";
    button.setAttribute("aria-label", "Stop tunnels for " + row.name);
    button.onclick = event => { event.stopPropagation(); stopTunnels(row.id); };
  } else if (info.state === "failed") {
    const dot = node("span", "state-dot error");
    button.append(dot, document.createTextNode("Tunnels"));
    button.title = info.reason || "Tunnel failed — click to retry";
    button.setAttribute("aria-label", "Start tunnels for " + row.name);
    button.onclick = event => { event.stopPropagation(); startTunnels(row, repo); };
  } else {
    button.textContent = "Tunnels";
    button.title = "Start tunnels for " + row.name;
    button.setAttribute("aria-label", "Start tunnels for " + row.name);
    button.onclick = event => { event.stopPropagation(); startTunnels(row, repo); };
  }
  return button;
}

function tunnelAction(row, repo) {
  if (!platform.capabilities.sshNative) return null;
  const running = tunnels.get(row.id);
  const label = running && !running.ended ? "Stop tunnels" : "Start tunnels";
  return action(label, "", () => {
    closeConnectionMenu(true);
    if (running && !running.ended) stopTunnels(row.id);
    else startTunnels(row, repo);
  }, "branch");
}

// The reason the SSH core gives when the Android notification's Stop all closes everything.
const stoppedFromNotification = "Stopped from the notification.";

async function startTunnels(row, repo = data.repo) {
  if (row) {
    const review = connectionNeedsReview(row, repo);
    if (review) {
      if (typeof toast === "function") toast("Review “" + review.name + "” in Edit before starting tunnels.");
      if (typeof edit === "function" && repo === data.repo) edit(review);
      return;
    }
    if (typeof recordRecentConnection === "function") recordRecentConnection(row, repo);
  }
  const previous = tunnels.get(row.id);
  if (previous && !previous.ended) return;
  const entry = { row, repo, closed: false, ended: false, starting: true, cancelPrompt: null, connection: null,
    forwards: [], status: "Connecting…" };
  tunnels.set(row.id, entry);
  renderTunnels(true, true);
  try {
    const connected = await connectNative(entry, row, repo, "", reason => {
      if (entry.closed) return;
      // The connection dropped (keepalives found it gone, or the server closed it) unless the
      // notification's Stop all ended it.
      entry.ended = true;
      entry.failed = reason !== stoppedFromNotification;
      entry.status = reason;
      entry.connection = null;
      renderTunnels(false, true);
    });
    entry.connection = connected.id;
    for (const forward of row.forwards || []) {
      const item = { ...forward, id: null, error: "" };
      entry.forwards.push(item);
      try {
        const id = await platform.forwardStart(connected.id, forward.localPort, forward.remoteHost, forward.remotePort);
        if (!id) throw Error("Could not start this tunnel.");
        item.id = id;
      } catch (error) {
        const message = typeof error === "string" ? error : (typeof error?.message === "string" ? error.message : String(error || ""));
        item.error = message.trim() || "Could not start this tunnel.";
      }
      if (entry.closed) return;
    }
    entry.status = entry.ended ? entry.status : "";
  } catch (error) {
    if (entry.closed) return;
    entry.ended = true;
    entry.failed = true;
    const message = typeof error === "string" ? error : (typeof error?.message === "string" ? error.message : String(error || ""));
    entry.status = message.trim() || "Could not start tunnels.";
  } finally {
    entry.starting = false;
  }
  renderTunnels(false, true);
}

async function stopTunnels(id, skipConfirm = false) {
  const entry = tunnels.get(id);
  if (!entry) return;
  if (!skipConfirm && !entry.ended && typeof confirmAction === "function") {
    const info = connectionTunnelState(id);
    if (info.active > 0) {
      const ok = await confirmAction({
        title: "Stop active tunnels?",
        object: entry.row.name,
        description: info.active === 1
          ? "1 open tunnel connection will be interrupted."
          : info.active + " open tunnel connections will be interrupted.",
        action: "Stop tunnels"
      });
      if (!ok || tunnels.get(id) !== entry) return;
    }
  }
  entry.closed = true;
  entry.cancelPrompt?.();
  if (entry.connection) platform.sshClose(entry.connection);
  tunnels.delete(id);
  renderTunnels(false, true);
}

async function refreshTunnelStatus() {
  if (![...tunnels.values()].some(entry => entry.connection)) {
    tunnelStatus = [];
    return false;
  }
  const latest = await platform.forwards().catch(() => null);
  if (!Array.isArray(latest)) return false;
  tunnelStatus = latest;
  const activeIds = new Set(latest.map(row => row.id));
  let reconciled = false;
  for (const entry of tunnels.values()) {
    if (entry.ended || !entry.connection) continue;
    const started = entry.forwards.filter(f => f.id);
    if (started.length && started.every(f => !activeIds.has(f.id))) {
      entry.ended = true;
      entry.connection = null;
      if (!entry.status) entry.status = "Tunnels stopped.";
      reconciled = true;
    }
  }
  return reconciled;
}

// After Android Activity recreation or a WebView reload, rehydrate UI state for any tunnels
// still running in the native Rust SSH core so the user can monitor or stop them.
async function rehydrateTunnels() {
  if (!platform.capabilities.sshNative || typeof platform.forwards !== "function") return;
  const active = await platform.forwards().catch(() => []);
  if (!active.length) return;
  tunnelStatus = active;
  const byConn = new Map();
  for (const st of active) {
    const connId = st.connection ?? st.connectionId;
    const list = byConn.get(connId) || [];
    list.push(st);
    byConn.set(connId, list);
  }
  const savedRows = [
    ...all("").map(row => ({ row, repo: "" })),
    ...Object.keys(data.workspaces || {}).flatMap(repo => all(repo).map(row => ({ row, repo })))
  ];
  let changed = false;
  for (const [connId, items] of byConn) {
    if ([...tunnels.values()].some(entry => entry.connection === connId)) continue;
    const match = savedRows.find(({ row }) =>
      items.every(st => (row.forwards || []).some(f =>
        f.localPort === st.localPort && f.remoteHost === st.remoteHost && f.remotePort === st.remotePort)) &&
      (!items[0].connectionName || row.name === items[0].connectionName)) ||
      savedRows.find(({ row }) => items[0].connectionName && row.name === items[0].connectionName);
    const id = match ? match.row.id : "rehydrated-" + connId;
    if (tunnels.has(id)) continue;
    const row = match ? match.row : {
      id,
      name: items[0].connectionName || "Active tunnels",
      forwards: items.map(st => ({ localPort: st.localPort, remoteHost: st.remoteHost, remotePort: st.remotePort }))
    };
    tunnels.set(id, {
      row,
      repo: match ? match.repo : data.repo,
      closed: false,
      ended: false,
      cancelPrompt: null,
      connection: connId,
      forwards: items.map(st => ({
        localPort: st.localPort, remoteHost: st.remoteHost, remotePort: st.remotePort,
        id: st.id, error: ""
      })),
      status: ""
    });
    changed = true;
  }
  if (changed) renderTunnels(false, true);
}

function renderTunnels(open = false, changed = false) {
  const entries = [...tunnels.values()];
  // The connection rows and detail sheet reflect running / failed tunnel state.
  if (changed) render();
  else if (typeof renderConnectionDetail === "function" && $("connection-detail")?.open) renderConnectionDetail();
  const active = entries.filter(entry => !entry.ended).length;
  $("tunnels-open").hidden = !entries.length;
  $("tunnels-label").textContent = active ? "Tunnels (" + active + ")" : "Tunnels";
  clearTimeout(tunnelTimer);
  if (open && !$("tunnels-dialog").open) {
    if (typeof openDialog === "function") openDialog($("tunnels-dialog"));
    else $("tunnels-dialog").showModal();
  }
  const dialogOpen = $("tunnels-dialog").open;
  if (dialogOpen) {
    const list = $("tunnels-list");
    if (!entries.length) {
      list.replaceChildren(node("p", "field-help", "No tunnels are running. Add tunnels to a connection in its editor, then press Tunnels on its row."));
    } else {
      list.replaceChildren(...entries.map(entry => {
        const group = node("section", "tunnel-group");
        const header = node("div", "tunnel-group-header");
        const titleWrap = node("div", "tunnel-group-title");
        const info = connectionTunnelState(entry.row.id);
        const pill = node("span", "state-pill " + info.state);
        if (info.state === "running") {
          pill.append(node("span", "state-dot active"), document.createTextNode(info.count ? "Running · " + info.count : "Running"));
        } else if (info.state === "starting") {
          pill.append(node("span", "state-dot"), document.createTextNode("Starting…"));
        } else if (info.state === "failed") {
          pill.append(node("span", "state-dot error"), document.createTextNode("Failed"));
          if (info.reason) pill.title = info.reason;
        } else {
          pill.textContent = "Stopped";
        }
        titleWrap.append(node("h3", "", entry.row.name), pill);
        header.append(titleWrap);
        const buttons = node("div", "actions");
        if (entry.ended) {
          buttons.append(action("Start again", "secondary", () => startTunnels(entry.row, entry.repo)),
            action("Dismiss", "secondary", () => stopTunnels(entry.row.id)));
        } else {
          const stop = action("Stop", "danger", () => stopTunnels(entry.row.id));
          stop.setAttribute("aria-label", "Stop tunnels for " + entry.row.name);
          buttons.append(stop);
        }
        header.append(buttons);
        group.append(header);
        if (entry.status) group.append(node("p", entry.failed ? "tunnel-error" : "field-help", entry.status));
        const rows = node("ul");
        for (const forward of entry.forwards) {
          const item = node("li", "tunnel-row");
          const status = tunnelStatus.find(row => row.id === forward.id);
          item.append(node("strong", "", "127.0.0.1:" + forward.localPort + " → " + forward.remoteHost + ":" + forward.remotePort));
          if (forward.error) item.append(node("small", "tunnel-error", forward.error));
          else if (entry.ended) item.append(node("small", entry.failed ? "tunnel-error" : "", entry.failed ? "Failed: its SSH connection closed." : "Stopped."));
          else if (status) {
            item.append(node("small", "", status.connections + (status.connections === 1 ? " connection" : " connections") +
              (status.active ? " (" + status.active + " open)" : "") + " · " + tunnelBytes(status.bytesIn) + " received · " +
              tunnelBytes(status.bytesOut) + " sent"));
            if (status.lastError) item.append(node("small", "tunnel-error", status.lastError));
          } else item.append(node("small", !forward.id && !entry.starting ? "tunnel-error" : "",
            forward.id ? "Listening." : (entry.starting ? "Starting…" : "Could not start this tunnel.")));
          rows.append(item);
        }
        group.append(rows);
        return group;
      }));
    }
  }
  if (dialogOpen || active) {
    tunnelTimer = setTimeout(async () => {
      const before = JSON.stringify(tunnelStatus);
      const reconciled = await refreshTunnelStatus();
      renderTunnels(false, reconciled || JSON.stringify(tunnelStatus) !== before);
    }, dialogOpen ? 1000 : 2000);
  }
}

$("tunnels-open").onclick = async () => {
  await refreshTunnelStatus();
  renderTunnels(true);
};
$("tunnels-close").onclick = () => $("tunnels-dialog").close();
$("tunnels-dialog").addEventListener("close", () => {
  clearTimeout(tunnelTimer);
  if ([...tunnels.values()].some(entry => !entry.ended)) renderTunnels(false);
});
$("terminal-back").onclick = () => page("connections");
if ($("terminal-empty-local")) $("terminal-empty-local").onclick = () => startTerminal("local");
if ($("terminal-empty-open")) $("terminal-empty-open").onclick = () => openQuickOpen();
renderTerminalEmpty();
$("terminal-reconnect").onclick = () => {
  const session = terminalSession;
  if (session && (session.ready || session.ended)) startTerminal(session.mode, session.row, session.repo, session);
};
$("terminal-keyboard").addEventListener("pointerdown", event => event.preventDefault());
$("terminal-keyboard").onclick = () => {
  const session = terminalSession;
  if (!session?.ready || session.ended || keyboardVisible) return;
  session.focus();
  platform.showKeyboard?.();
};
$("transfer-close").onclick = () => transfer.close();
transfer.addEventListener("close", () => {
  // The Android editor temporarily leaves the file browser while keeping its session.
  if (transfer.open || !fileEditorPage.hidden) return;
  fileSession?.dispose();
  fileSession = null;
});
$("file-import").onclick = () => {
  fileJob("import", { local: files.local.path }, "Importing device file…", result => {
    if (result.canceled) { renderFiles(); signal("transfer-status", ""); }
    else loadFiles("local", files.local.path);
  });
};
$("file-export").onclick = () => {
  const local = files.local.path, name = files.local.selected;
  fileJob("export", { local, name }, "Saving device file…", result => {
    renderFiles();
    signal("transfer-status", result.canceled ? "" : "Saved to your device.", "success");
  });
};
$("transfer-download").onclick = () => copyFile("download");
$("transfer-upload").onclick = () => copyFile("upload");
for (const button of document.querySelectorAll("[data-pane]"))
  button.onclick = () => { activePane = button.dataset.pane; renderFiles(); };

window.addEventListener("pagehide", () => {
  for (const session of terminalSessions) session.dispose();
  fileSession?.dispose();
});

const fullViewportHeights = new Map();
let keyboardVisible = false;

function fitViewport() {
  const height = Math.min(window.innerHeight, window.visualViewport?.height ?? window.innerHeight);
  document.documentElement.style.setProperty("--visible-height", height + "px");
  if (!$("terminal")?.hidden && terminalSessions.length) renderTerminalLayout(false);
  if (!platform.capabilities.keyboard || (window.visualViewport?.scale ?? 1) !== 1) return;
  const width = window.innerWidth;
  const fullHeight = Math.max(height, fullViewportHeights.get(width) || 0);
  fullViewportHeights.set(width, fullHeight);
  keyboardVisible = fullHeight - height > 80;
  $("terminal-keyboard").setAttribute("aria-disabled", keyboardVisible);
}

// ---- Install public key on server ------------------------------------------------------------
let installKeyState = null;

function buildInstallKeyCommand(publicKeyLine) {
  const clean = String(publicKeyLine || "").trim();
  if (!clean || /[\r\n\x00-\x1f]/.test(clean)) throw Error("Invalid SSH public key.");
  const bytes = sshText.encode(clean);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  const b64 = btoa(binary);
  // POSIX sh + POSIX awk (must run cleanly under dash and mawk, not just bash/gawk).
  const script = [
    'PUB=$(printf "%s" "$1" | base64 -d 2>/dev/null || printf "%s" "$1" | base64 -D 2>/dev/null || printf "%s" "$1" | openssl base64 -d -A 2>/dev/null)',
    '[ -n "$PUB" ] || { echo "HOPLINE_ERR:DECODE"; exit 0; }',
    'KEY_PART=$(printf "%s\\n" "$PUB" | awk "NF >= 2 {print \\$1 \\" \\" \\$2; exit}")',
    '[ -n "$KEY_PART" ] || { echo "HOPLINE_ERR:DECODE"; exit 0; }',
    'if [ -r /etc/ssh/sshd_config ]; then',
    '  AKF=$(awk "tolower(\\$0) ~ /^[ \\t]*authorizedkeysfile[ \\t=]/ {sub(/^[ \\t]*[^ \\t=]+[ \\t=]+/, \\"\\"); gsub(/\\t/, \\" \\"); sub(/[ \\t\\r]*\\$/, \\"\\"); print; exit}" /etc/ssh/sshd_config 2>/dev/null || true)',
    '  case " $AKF " in ""|"  "|*" .ssh/authorized_keys "*|*" ~/.ssh/authorized_keys "*|*" %h/.ssh/authorized_keys "*) ;; *) echo "HOPLINE_WARN_AKF:$AKF" ;; esac',
    'fi',
    '[ -n "$HOME" ] && [ -d "$HOME" ] || { echo "HOPLINE_ERR:NO_HOME"; exit 0; }',
    'if [ ! -d "$HOME/.ssh" ]; then',
    '  ERR=$(mkdir -p "$HOME/.ssh" 2>&1) || { case "$ERR" in *[Rr]ead-only*) echo "HOPLINE_ERR:READ_ONLY" ;; *) echo "HOPLINE_ERR:PERM:$ERR" ;; esac; exit 0; }',
    '  chmod 700 "$HOME/.ssh" 2>/dev/null || true',
    'fi',
    'AK="$HOME/.ssh/authorized_keys"',
    'if [ -f "$AK" ]; then',
    '  [ -r "$AK" ] || { echo "HOPLINE_ERR:PERM:cannot read ~/.ssh/authorized_keys"; exit 0; }',
    '  if awk -v k="$KEY_PART" "NF >= 2 && (\\$1 \\" \\" \\$2) == k { found=1; exit } END { exit !found }" "$AK"; then',
    '    echo "HOPLINE_OK:ALREADY_PRESENT"; exit 0',
    '  fi',
    'else',
    '  ERR=$({ umask 077 && printf "" > "$AK"; } 2>&1) || { case "$ERR" in *[Rr]ead-only*) echo "HOPLINE_ERR:READ_ONLY" ;; *) echo "HOPLINE_ERR:PERM:$ERR" ;; esac; exit 0; }',
    '  chmod 600 "$AK" 2>/dev/null || true',
    'fi',
    'if [ -s "$AK" ] && [ "$(tail -c 1 "$AK" | wc -l)" -eq 0 ]; then',
    '  ERR=$({ printf "\\n" >> "$AK"; } 2>&1) || { case "$ERR" in *[Rr]ead-only*) echo "HOPLINE_ERR:READ_ONLY" ;; *) echo "HOPLINE_ERR:PERM:$ERR" ;; esac; exit 0; }',
    'fi',
    'ERR=$({ printf "%s\\n" "$PUB" >> "$AK"; } 2>&1) || { case "$ERR" in *[Rr]ead-only*) echo "HOPLINE_ERR:READ_ONLY" ;; *) echo "HOPLINE_ERR:PERM:$ERR" ;; esac; exit 0; }',
    'chmod 600 "$AK" 2>/dev/null || true',
    'echo "HOPLINE_OK:ADDED"'
  ].join("\n");
  return "sh -c '" + script.replaceAll("'", "'\\''") + "' _ '" + b64 + "'";
}

async function refreshInstallKeyOptions(selectedId = "") {
  const state = installKeyState;
  if (!state) return;
  const select = $("install-key-select");
  const keyIdentities = allIdentities(state.repo).filter(i => i.keyReady);
  select.replaceChildren();
  if (!keyIdentities.length) {
    select.append(new Option("No saved key identities in this vault", ""));
    $("install-key-run").disabled = true;
    $("install-key-fingerprint").textContent = "Generate a new Ed25519 key below to install it on this server.";
    return;
  }
  for (const id of keyIdentities) select.append(new Option(id.name, id.id));
  select.value = selectedId && keyIdentities.some(i => i.id === selectedId) ? selectedId : keyIdentities[0].id;
  $("install-key-run").disabled = false;
  await updateInstallKeyFingerprint();
}

async function updateInstallKeyFingerprint() {
  const state = installKeyState;
  if (!state) return;
  const id = allIdentities(state.repo).find(item => item.id === $("install-key-select").value);
  if (!id || !platform.sshKeyCheck) {
    $("install-key-fingerprint").textContent = "";
    return;
  }
  try {
    const { key } = await readIdentity(id);
    if (!key) { $("install-key-fingerprint").textContent = ""; return; }
    const info = await platform.sshKeyCheck(key);
    if (installKeyState === state) {
      $("install-key-fingerprint").textContent = info.algorithm + " · " + info.fingerprint;
    }
  } catch {
    if (installKeyState === state) $("install-key-fingerprint").textContent = "";
  }
}

function openInstallKeyDialog(row, repo = data.repo) {
  if (!platform.capabilities.sshNative || !row || row.needsReview) return;
  const user = userFor(row);
  installKeyState = { row, repo, running: false, closed: false, cancelPrompt: null };
  $("install-key-target").textContent = row.name + " (" + (user ? user + "@" : "") + row.host + (row.port === 22 ? "" : ":" + row.port) + ")";
  $("install-key-setup").hidden = false;
  $("install-key-after").hidden = true;
  $("install-key-generate").hidden = !platform.sshKeyGenerate;
  signal("install-key-status", "");
  if (typeof openDialog === "function") openDialog($("install-key-dialog"), $("install-key-select"));
  else $("install-key-dialog").showModal();
  void refreshInstallKeyOptions(row.identityId || "");
}

if ($("install-key-select")) $("install-key-select").onchange = () => void updateInstallKeyFingerprint();
if ($("install-key-close")) $("install-key-close").onclick = () => { if (!installKeyState?.running) $("install-key-dialog").close(); };
if ($("install-key-cancel")) $("install-key-cancel").onclick = () => { if (!installKeyState?.running) $("install-key-dialog").close(); };
if ($("install-key-keep")) $("install-key-keep").onclick = () => $("install-key-dialog").close();
if ($("install-key-dialog")) {
  $("install-key-dialog").addEventListener("cancel", event => { if (installKeyState?.running) event.preventDefault(); });
  $("install-key-dialog").addEventListener("close", () => {
    if (installKeyState) {
      installKeyState.closed = true;
      installKeyState.cancelPrompt?.();
    }
    installKeyState = null;
    if (typeof queuedSyncs !== "undefined" && queuedSyncs.size) scheduleSync([], 500);
  });
}
if ($("install-key-generate")) {
  $("install-key-generate").onclick = async () => {
    const state = installKeyState;
    if (!state || state.running || !platform.sshKeyGenerate) return;
    $("install-key-generate").disabled = true;
    signal("install-key-status", "");
    try {
      const base = (state.row.name + " key").slice(0, 90);
      const existingNames = new Set(allIdentities(state.repo).map(i => i.name.toLowerCase()));
      let name = base;
      for (let n = 2; existingNames.has(name.toLowerCase()); n++) name = (base.slice(0, 82) + " (" + n + ")").trim();
      const generated = await platform.sshKeyGenerate(state.row.name || "hopline");
      const identity = await prepareIdentity(crypto.randomUUID(), name, userFor(state.row) || "", {
        password: "", key: generated.privateKey
      });
      if (state.repo) identity.relay = true;
      await saveIdentity(identity, state.repo);
      render();
      await refreshInstallKeyOptions(identity.id);
      signal("install-key-status", "Created Ed25519 key identity “" + identity.name + "”.", "success");
    } catch (error) {
      signal("install-key-status", error.message, "error");
    } finally {
      $("install-key-generate").disabled = false;
    }
  };
}
if ($("install-key-run")) {
  $("install-key-run").onclick = async () => {
    const state = installKeyState;
    if (!state || state.running) return;
    const keyIdentity = allIdentities(state.repo).find(item => item.id === $("install-key-select").value);
    if (!keyIdentity) return;
    state.running = true;
    $("install-key-run").disabled = true;
    $("install-key-select").disabled = true;
    $("install-key-generate").disabled = true;
    signal("install-key-status", "Connecting to " + state.row.host + "…");
    let firstConn = null, verifyConn = null;
    try {
      const { key: privatePem } = await readIdentity(keyIdentity);
      if (!privatePem) throw Error("The selected identity has no SSH private key.");
      const keyInfo = await platform.sshKeyCheck(privatePem);
      firstConn = await connectNative(state, state.row, state.repo);
      const loginUser = firstConn.user || "";
      signal("install-key-status", "Installing public key into ~/.ssh/authorized_keys…");
      const rawOut = await platform.sshExec(firstConn.id, buildInstallKeyCommand(keyInfo.publicKey), 20000);
      const out = sshTextDecoder.decode(rawOut || new Uint8Array());
      await platform.sshClose(firstConn.id);
      firstConn = null;

      const akfMatch = /^HOPLINE_WARN_AKF:(.+)$/m.exec(out);
      const customAkf = akfMatch ? akfMatch[1].trim() : "";
      if (/^HOPLINE_ERR:DECODE/m.test(out)) {
        throw Error("The server could not decode the public key (base64/openssl unavailable).");
      }
      if (/^HOPLINE_ERR:READ_ONLY/m.test(out)) {
        throw Error("The server’s home folder is read-only, so ~/.ssh/authorized_keys could not be written.");
      }
      const permMatch = /^HOPLINE_ERR:PERM:(.*)$/m.exec(out);
      if (permMatch) {
        throw Error("Permission denied writing ~/.ssh/authorized_keys" + (permMatch[1].trim() ? " (" + permMatch[1].trim() + ")." : "."));
      }
      if (/^HOPLINE_ERR:NO_HOME/m.test(out)) {
        throw Error("The server reported no writable home folder for this user.");
      }
      if (!/^HOPLINE_OK:(ADDED|ALREADY_PRESENT)/m.test(out)) {
        throw Error("Could not update ~/.ssh/authorized_keys on the server." +
          (customAkf ? " Note: sshd_config sets AuthorizedKeysFile " + customAkf + "." : ""));
      }
      const alreadyThere = /^HOPLINE_OK:ALREADY_PRESENT/m.test(out);

      // Verify by opening a fresh connection using ONLY the installed key.
      signal("install-key-status", "Verifying key-only sign-in…");
      try {
        verifyConn = await connectNative(state, state.row, state.repo, loginUser, () => {}, { verifyKeyOnly: privatePem });
        await platform.sshClose(verifyConn.id);
        verifyConn = null;
      } catch (verifyError) {
        throw Error("The key was " + (alreadyThere ? "already in" : "added to") + " ~/.ssh/authorized_keys, but key-only verification failed: " +
          verifyError.message + (customAkf ? " The server’s sshd_config sets AuthorizedKeysFile " + customAkf + "." : ""));
      }

      if (installKeyState !== state || !$("install-key-dialog").open) return;
      const latestRow = all(state.repo).find(item => item.id === state.row.id) || state.row;
      const currentId = identityFor(latestRow, state.repo);
      $("install-key-setup").hidden = true;
      $("install-key-after").hidden = false;
      $("install-key-after-text").textContent = (alreadyThere
        ? "This public key was already present in ~/.ssh/authorized_keys, and key-only sign-in succeeded."
        : "Public key installed in ~/.ssh/authorized_keys and key-only sign-in succeeded.") +
        " Choose how " + latestRow.name + " should use it (saved passwords are never removed automatically).";
      const switchBtn = $("install-key-switch");
      switchBtn.textContent = "Use “" + keyIdentity.name + "” for " + latestRow.name;
      switchBtn.focus({ preventScroll: true });
      switchBtn.onclick = async () => {
        switchBtn.disabled = true;
        try {
          const updated = profile({ ...latestRow, identityId: keyIdentity.id });
          await saveConnection(updated, latestRow, state.repo);
          render();
          $("install-key-dialog").close();
          toast(latestRow.name + " now uses “" + keyIdentity.name + "”.");
        } catch (err) {
          signal("install-key-status", err.message, "error");
          switchBtn.disabled = false;
        }
      };
      const addBtn = $("install-key-add-to-current");
      if (currentId && currentId.id !== keyIdentity.id) {
        addBtn.hidden = false;
        addBtn.textContent = "Add key to “" + currentId.name + "” (keep password)";
        addBtn.onclick = async () => {
          addBtn.disabled = true;
          try {
            const curCreds = await readIdentity(currentId);
            const merged = await prepareIdentity(currentId.id, currentId.name, currentId.user || "", {
              password: curCreds.password || "", key: privatePem
            });
            if (currentId.deviceOnly) merged.deviceOnly = true;
            else if (state.repo) merged.relay = true;
            await saveIdentity(merged, state.repo);
            render();
            $("install-key-dialog").close();
            toast("Added key to “" + currentId.name + "” without removing its password.");
          } catch (err) {
            signal("install-key-status", err.message, "error");
            addBtn.disabled = false;
          }
        };
      } else {
        addBtn.hidden = true;
      }
      signal("install-key-status", "Verified key-only sign-in (" + keyInfo.fingerprint + ").", "success");
    } catch (error) {
      if (firstConn) await platform.sshClose(firstConn.id).catch(() => {});
      if (verifyConn) await platform.sshClose(verifyConn.id).catch(() => {});
      if (installKeyState === state) signal("install-key-status", error.message, "error");
    } finally {
      if (installKeyState === state) {
        state.running = false;
        $("install-key-run").disabled = false;
        $("install-key-select").disabled = false;
        $("install-key-generate").disabled = false;
      }
    }
  };
}
window.addEventListener("resize", fitViewport);
window.visualViewport?.addEventListener("resize", fitViewport);
fitViewport();
