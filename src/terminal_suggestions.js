"use strict";

const commonTerminalCommands = [
  "awk", "cat", "cd", "chmod", "cp", "df", "du", "find", "git", "grep", "head", "less",
  "ls", "man", "mkdir", "mv", "pwd", "rg", "sed", "sort", "ssh", "tail", "tar", "tmux",
  "uname", "wc", "whoami"
];
const routerTerminalCommands = [
  "/interface bridge print", "/interface ethernet print", "/interface print",
  "/ip address print", "/ip dhcp-client print", "/ip dhcp-server lease print",
  "/ip dns print", "/ip firewall filter print", "/ip route print", "/log print",
  "/system clock print", "/system identity print", "/system resource print"
];
const terminalHistoryScripts = {
  bash: "cat .bash_history; sleep .3;",
  zsh: "export HISTSIZE=10000; fc -R ~/.zsh_history; history -n 1; sleep .3;",
  fish: "history --reverse --max 10000; sleep .3;"
};
const terminalHistoryMarker = "HOPLINE_SHELL_HISTORY_V1";

function terminalHistoryCommand(shell) {
  // Pass the scripts as arguments so the account shell never has to parse their syntax.
  const runner = 'case "${1##*/}" in bash) exec "$1" -c "$2";; zsh) exec "$1" -c "$3";; fish) exec "$1" -c "$4";; esac';
  const executable = Object.hasOwn(terminalHistoryScripts, shell) ? shell : '"$SHELL"';
  const scripts = Object.values(terminalHistoryScripts).map(script => `'echo ${terminalHistoryMarker}; ${script}'`);
  return `sh -c '${runner}' sh ${executable} ${scripts.join(" ")}`;
}

function parseShellHistory(raw) {
  return raw.split(/\r?\n/).reverse()
    .map(line => line.trim().replace(/^:[ \t\v\f]\d+:\d+;(?=[\s\S])/, ""))
    .filter(Boolean);
}

function mergeTerminalHistory(previous, commands, now = Date.now()) {
  const saved = new Map(previous.map(row => [row.command, row]));
  const additions = new Map();
  for (const command of commands) {
    if (command && command.length <= 10000 && !saved.has(command))
      additions.set(command, (additions.get(command) || 0) + 1);
  }
  for (const [command, count] of additions) saved.set(command, { command, count, updated: now });
  if (saved.size > 5000) {
    for (let months = 9; months >= 1; months--) {
      const cutoff = now - months * 30 * 86400000;
      const before = saved.size;
      for (const [key, row] of saved) {
        if (row.updated < cutoff) saved.delete(key);
      }
      if (saved.size < before) break;
    }
  }
  return [...saved.values()];
}

let terminalHistoryDatabase;
function openTerminalHistoryDb() {
  terminalHistoryDatabase ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("hopline-terminal", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("history");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return terminalHistoryDatabase;
}

function idbHistoryGet(db, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("history", "readonly");
    const req = tx.objectStore("history").get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbHistoryPut(db, key, value, deleteKey = null) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("history", "readwrite");
    const store = tx.objectStore("history");
    store.put(value, key);
    if (deleteKey && deleteKey !== key) store.delete(deleteKey);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

function idbHistoryDelete(db, keys) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("history", "readwrite");
    const store = tx.objectStore("history");
    for (const k of keys) if (k) store.delete(k);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

async function terminalHistoryStorage(key, update) {
  const db = await openTerminalHistoryDb();
  const canEncrypt = typeof sealDeviceSecret === "function" && typeof readDeviceSecret === "function" &&
    typeof keyedMetaHash === "function" && typeof identityStorageKey !== "undefined" && Boolean(identityStorageKey);
  const hashedKey = canEncrypt ? "h:" + await keyedMetaHash("terminal-history", key) : key;
  let stored = await idbHistoryGet(db, hashedKey);
  let migratedFrom = null;
  if (stored === undefined && hashedKey !== key) {
    const legacy = await idbHistoryGet(db, key);
    if (legacy !== undefined) {
      stored = legacy;
      migratedFrom = key;
    }
  }
  let history = [];
  if (typeof stored === "string" && stored.startsWith("encrypted:") && canEncrypt) {
    try { history = await readDeviceSecret("terminal-history:" + hashedKey, stored.slice("encrypted:".length)); }
    catch { history = []; }
  } else if (Array.isArray(stored)) {
    history = stored;
  }
  if (!Array.isArray(history)) history = [];
  if (update) {
    history = update(history);
    const encoded = canEncrypt
      ? "encrypted:" + await sealDeviceSecret("terminal-history:" + hashedKey, history)
      : history;
    await idbHistoryPut(db, hashedKey, encoded, migratedFrom);
  } else if (migratedFrom && canEncrypt) {
    const encoded = "encrypted:" + await sealDeviceSecret("terminal-history:" + hashedKey, history);
    await idbHistoryPut(db, hashedKey, encoded, migratedFrom).catch(() => {});
  }
  return history;
}

async function deleteTerminalHistory(rawKey) {
  if (typeof indexedDB === "undefined") return;
  try {
    const db = await openTerminalHistoryDb();
    const keys = [rawKey];
    if (typeof keyedMetaHash === "function") keys.push("h:" + await keyedMetaHash("terminal-history", rawKey));
    await idbHistoryDelete(db, keys);
  } catch { /* ignore when IndexedDB unavailable */ }
}

async function resealTerminalHistory(fromCipher, toKey) {
  if (typeof indexedDB === "undefined") return;
  try {
    const db = await openTerminalHistoryDb();
    const pairs = await new Promise((resolve, reject) => {
      const tx = db.transaction("history", "readonly");
      const store = tx.objectStore("history");
      const out = [];
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) { resolve(out); return; }
        out.push([cursor.key, cursor.value]);
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
    for (const [k, v] of pairs) {
      if (typeof k === "string" && typeof v === "string" && v.startsWith("encrypted:")) {
        const resealed = "encrypted:" + await fromCipher.reseal("terminal-history:" + k, v.slice("encrypted:".length), toKey);
        await idbHistoryPut(db, k, resealed);
      }
    }
  } catch { /* ignore when IndexedDB unavailable */ }
}

function terminalCandidates(history, snippets, router) {
  function entries(full, rating, metadata) {
    const item = { full, rating, offset: 0, ...metadata };
    const result = [item];
    if (full.trim().length <= 1024) {
      for (const match of full.matchAll(/\w+[ \t\r\n\v\f]+/g)) {
        const offset = match.index + match[0].length;
        if (offset < full.length) result.push({ ...item, offset, history: undefined });
      }
    }
    return result;
  }

  const order = items => items.map(item => ({ ...item, suffix: item.full.slice(item.offset) }))
    .sort((a, b) => a.suffix < b.suffix ? -1 : Number(a.suffix > b.suffix));
  const result = order(snippets.flatMap(({ title, script }) =>
    [...entries(script, 100), ...entries(title, 200, { script })]));
  if (!router && history.length) {
    return result.concat(order(history.flatMap(row =>
      entries(row.command, row.count, { history: row.command }))));
  }
  return result.concat((router ? routerTerminalCommands : commonTerminalCommands)
    .map(full => ({ full, suffix: full, offset: 0, rating: 2 })));
}

function cutTerminalCompletion(full, offset, input) {
  const first = full.indexOf(" ", Math.max(0, offset + input.length - 1));
  if (first === -1) return full;
  const next = full.indexOf(" ", first + 1);
  return next > first + 1 ? full.slice(0, next) : full;
}

function rankTerminalSuggestions(candidates, line, start, seen = new Set()) {
  let input = line.slice(start);
  if (!input) return { start, input, matches: [] };
  let reach = 0;
  let kept = [];
  for (const candidate of candidates) {
    const { full, suffix, offset, script } = candidate;
    if (!suffix.startsWith(input) || (script === undefined && suffix === input)) continue;
    if (offset < reach || offset > start || line.slice(start - offset, start) !== full.slice(0, offset)) continue;
    reach = offset;
    kept.push(candidate);
  }
  start -= reach;
  input = line.slice(start);
  kept = kept.filter(candidate => candidate.full.startsWith(input));

  const matches = new Map();
  const add = (candidate, text) => {
    const existing = matches.get(text);
    if (existing) existing.rating++;
    else matches.set(text, { ...candidate, text });
  };
  for (const candidate of kept) {
    if (candidate.script !== undefined) add(candidate, candidate.full);
  }
  let pinned;
  if (matches.size <= 1) {
    const trimmed = input.trim();
    pinned = matches.get(trimmed);
    matches.clear();
    for (const candidate of kept) {
      const text = cutTerminalCompletion(candidate.full, candidate.offset, input);
      if (candidate.script === undefined && text === trimmed) continue;
      if (pinned && (candidate.full === pinned.full && candidate.script !== undefined || text === pinned.text)) continue;
      add(candidate, text);
    }
  }

  let ranked = [...matches.values()].sort((a, b) => b.rating - a.rating);
  if (ranked.length > 3) {
    const fresh = ranked.filter(item => !seen.has(item.text));
    if (fresh.length) ranked = fresh;
  }
  if (pinned) ranked.unshift(pinned);
  return { start, input, matches: ranked.slice(0, 3) };
}

function formatSafeSnippetInsert(script, bracketedPasteMode) {
  const normalized = String(script || "").replace(/\r\n?/g, "\n");
  if (!normalized || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(normalized)) return null;
  if (!bracketedPasteMode && /[\n\t]/.test(normalized)) return null;
  return {
    data: bracketedPasteMode ? "\x1b[200~" + normalized.replaceAll("\n", "\r") + "\x1b[201~" : normalized,
    multiline: normalized.includes("\n"),
    normalized
  };
}

class TerminalSuggestions {
  constructor(terminal, changed, enabled) {
    this.terminal = terminal;
    this.changed = changed;
    this.enabled = enabled;
    this.history = [];
    this.snippets = [];
    this.router = false;
    this.matches = [];
    this.clearLine();
    this.setSources({});
    terminal.onLineFeed(() => this.clearLine());
    terminal.parser.registerOscHandler(133, data => {
      const marker = data.split(";", 1)[0];
      if (marker === "B") {
        this.clearLine();
        this.prompt = this.lineAtCursor();
      } else if (marker === "A" || marker === "C" || marker === "D") {
        this.reset();
      }
      return true;
    });
  }

  setSources({ history = this.history, snippets = this.snippets, router = this.router }) {
    Object.assign(this, { history, snippets, router });
    this.candidates = terminalCandidates(history, snippets, router);
    this.stack = [];
    if (this.line.length > this.start) this.pushBatch();
    this.refresh();
  }

  setEnabled(enabled) {
    this.enabled = enabled;
    this.refresh();
  }

  lineAtCursor() {
    const buffer = this.terminal.buffer.active;
    if (buffer.type !== "normal") return;
    let row = buffer.baseY + buffer.cursorY;
    let line = buffer.getLine(row);
    if (!line || line.translateToString(true, buffer.cursorX).trim() || buffer.getLine(row + 1)?.isWrapped) return;
    let text = line.translateToString(false, 0, buffer.cursorX);
    while (line.isWrapped) {
      line = buffer.getLine(--row);
      if (!line) return;
      text = line.translateToString(true) + text;
    }
    return { row, text };
  }

  clearLine() {
    this.prompt = this.blockedAt = this.blockedPrompt = undefined;
    this.recalling = false;
    this.line = "";
    this.start = this.anchor = 0;
    this.stack = [];
  }

  reset() {
    const prevBlockedAt = this.blockedAt;
    const prevBlockedPrompt = this.prompt || this.blockedPrompt;
    const at = this.lineAtCursor();
    this.clearLine();
    this.blockedAt = at || prevBlockedAt;
    this.blockedPrompt = prevBlockedPrompt;
  }

  pushBatch() {
    const seen = new Set(this.stack.flatMap(batch => batch.matches.map(item => item.text)));
    const batch = rankTerminalSuggestions(this.candidates, this.line, this.start, seen);
    this.start = batch.start;
    this.stack.push({ ...batch, line: this.line });
  }

  input(data) {
    if (this.prompt && (data === "\x7f" || data === "\b")) {
      this.line = this.line.slice(0, this.line.length - ([...this.line].pop()?.length || 0));
      this.stack.pop();
      const last = this.stack.at(-1);
      if (last?.line === this.line) {
        this.start = last.start;
        this.anchor = Math.min(this.anchor, this.line.length);
      } else {
        this.start = 0;
        this.anchor = 0;
        this.stack = [];
        if (this.line.length > 0 && this.line.length <= 10000) this.pushBatch();
      }
    } else if (this.prompt && data === "\x15") {
      // Ctrl+U: kill to start of line. echoed() verifies the shell actually cleared it.
      this.line = "";
      this.start = this.anchor = 0;
      this.stack = [];
      this.recalling = false;
    } else if (this.prompt && data === "\x17") {
      // Ctrl+W: delete trailing whitespace and the preceding word (unix-word-rubout).
      // echoed() verifies the shell's resulting line matches; if word boundaries differ, suggestions hide.
      this.line = this.line.replace(/(?:\S+\s*|\s+)$/, "");
      this.start = this.anchor = 0;
      this.stack = [];
      this.recalling = false;
      if (this.line.length > 0 && this.line.length <= 10000) this.pushBatch();
    } else if (this.prompt && /^(?:\x1b\[|\x1bO)[AB]$/.test(data)) {
      this.stack = [];
      this.recalling = true;
    } else if (this.prompt && !this.recalling && data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) {
      const pasted = data.slice(6, -6);
      if (!pasted) {
        // Empty bracketed paste: keep current tracked line unchanged.
      } else if (/^[^\x00-\x1f\x7f-\x9f]+$/.test(pasted)) {
        this.line += pasted;
        if (this.line.length <= 10000) {
          this.stack = [];
          this.pushBatch();
        } else {
          this.stack = [];
        }
      } else {
        this.reset();
      }
    } else if (this.prompt && !this.recalling && /^[^\x00-\x1f\x7f-\x9f]+$/.test(data)) {
      for (const char of data) {
        this.line += char;
        if (this.line.length <= 10000) this.pushBatch();
      }
      if (this.line.length > 10000) this.stack = [];
    } else {
      this.reset();
    }
    this.refresh();
  }

  echoed(line = this.lineAtCursor()) {
    return !this.recalling && this.prompt && line?.row === this.prompt.row &&
      line.text === this.prompt.text + this.line;
  }

  output() {
    const line = this.lineAtCursor();
    if (this.prompt && line && line.row !== this.prompt.row) this.clearLine();
    const stillOnBlockedLine = this.blockedPrompt && line &&
      line.row === this.blockedPrompt.row &&
      line.text.startsWith(this.blockedPrompt.text) &&
      line.text.length > this.blockedPrompt.text.length;
    if (!this.prompt && line && !stillOnBlockedLine &&
        (line.row !== this.blockedAt?.row || line.text !== this.blockedAt?.text) &&
        (/[$#%❯➜] +$/.test(line.text) || /^[\w.-]+@[\w.-]+ .+> +$/.test(line.text) ||
         (this.router && /^\[[^\]]+@[^\]]+\] .*?>? *$/.test(line.text)))) {
      this.prompt = line;
      this.blockedAt = this.blockedPrompt = undefined;
    }
    if (this.recalling && line?.row === this.prompt?.row && line?.text.startsWith(this.prompt.text)) {
      this.line = line.text.slice(this.prompt.text.length);
      this.start = this.anchor = this.line.length;
      this.recalling = false;
    }
    this.refresh(line);
  }

  refresh(line) {
    const matches = this.enabled && this.echoed(line) ? this.stack.at(-1)?.matches || [] : [];
    if (matches.length === this.matches.length && matches.every((item, i) => item === this.matches[i])) return;
    this.matches = matches;
    this.changed();
  }

  completion(item) {
    const batch = this.stack.at(-1);
    if (!item || !this.matches.includes(item) || !this.echoed()) return;
    if (item.script !== undefined) {
      const formatted = formatSafeSnippetInsert(item.script, Boolean(this.terminal.modes.bracketedPasteMode));
      if (!formatted) return;
      const erase = "\x7f".repeat([...batch.input].length);
      return {
        data: erase + formatted.data,
        line: formatted.multiline ? null : this.line.slice(0, batch.start) + formatted.normalized
      };
    }
    if (!item.text.startsWith(batch.input)) return;
    const suffix = item.text.slice(batch.input.length) + " ";
    if (/[\x00-\x1f\x7f-\x9f]/.test(suffix)) return;
    return { data: suffix, line: this.line + suffix, history: item.history };
  }

  accepted(line) {
    if (line === null) this.reset();
    else {
      this.line = line;
      this.start = this.anchor = line.length;
      this.stack = [];
    }
    this.refresh();
  }
}

const sudoCommandPattern = /^(?:sudo|doas|su)(?:\s|$)/;
const explicitSudoPromptPattern = /^(?:\[sudo\] password for [^:\r\n]+|doas \([^)\r\n]+\) password):\s*$/i;
const genericSudoPromptPattern = /^Password:\s*$/;

function isPrivilegedCommandLine(command) {
  return sudoCommandPattern.test(String(command || "").trim());
}

// Detects a sudo (or su/doas) password prompt on the last non-empty line of terminal output
// while the cursor is still on that line. Always requires a recent user-typed sudo/doas/su
// command from this session's own input so unsolicited remote output cannot arm autofill.
function detectSudoPrompt(terminal, { recentPrivileged = false } = {}) {
  if (!recentPrivileged) return null;
  const buffer = terminal?.buffer?.active;
  if (!buffer || buffer.type !== "normal") return null;
  const cursorRow = buffer.baseY + buffer.cursorY;
  let line = buffer.getLine(cursorRow);
  if (!line || line.translateToString(true, buffer.cursorX).trim()) return null;
  for (let r = cursorRow + 1; r < buffer.length; r++) {
    if (buffer.getLine(r)?.translateToString(true).trim()) return null;
  }
  let row = cursorRow;
  let text = line.translateToString(false, 0, buffer.cursorX);
  while (line.isWrapped) {
    line = buffer.getLine(--row);
    if (!line) return null;
    text = line.translateToString(true) + text;
  }
  if (explicitSudoPromptPattern.test(text) || genericSudoPromptPattern.test(text)) {
    return { row: cursorRow, text };
  }
  return null;
}

if (typeof module !== "undefined") module.exports = {
  TerminalSuggestions, cutTerminalCompletion, mergeTerminalHistory, parseShellHistory,
  rankTerminalSuggestions, terminalCandidates, terminalHistoryCommand, terminalHistoryMarker,
  isPrivilegedCommandLine, detectSudoPrompt
};
