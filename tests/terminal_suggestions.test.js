"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  TerminalSuggestions, cutTerminalCompletion, mergeTerminalHistory, parseShellHistory,
  rankTerminalSuggestions, terminalCandidates
} = require("../src/terminal_suggestions");

const library = (commands = [], snippets = [], router = false) =>
  terminalCandidates(mergeTerminalHistory([], commands), snippets, router);
const texts = batch => batch.matches.map(item => item.text);

test("completes one extra word and merges identical cuts with a rating bonus", () => {
  const candidates = library(["ls -al /tmp", "ls -al /var/log", "cat notes.txt"]);
  const batch = rankTerminalSuggestions(candidates, "ls", 0);
  assert.deepEqual(texts(batch), ["ls -al"]);
  assert.equal(batch.matches[0].rating, 2);
  assert.equal(cutTerminalCompletion("ls", 0, "l"), "ls");
  assert.equal(cutTerminalCompletion("ls -al /tmp", 0, "l"), "ls -al");
  assert.deepEqual(texts(rankTerminalSuggestions(candidates, "LS", 0)), []);
});

test("reanchors typing only when the earlier text matches the entry point", () => {
  const candidates = library(["ls -al /tmp", "ls -al /var/log"]);
  const batch = rankTerminalSuggestions(candidates, "ls -al /v", 7);
  assert.equal(batch.start, 0);
  assert.equal(batch.input, "ls -al /v");
  assert.deepEqual(texts(batch), ["ls -al /var/log"]);
  assert.deepEqual(texts(rankTerminalSuggestions(candidates, "xx -al /v", 7)), []);
});

test("selects the dictionary, stored history, or RouterOS list and always searches snippets", () => {
  assert.deepEqual(texts(rankTerminalSuggestions(library(), "wh", 0)), ["whoami"]);
  assert.deepEqual(texts(rankTerminalSuggestions(library(["pwd"]), "wh", 0)), []);
  assert.deepEqual(texts(rankTerminalSuggestions(library(["pwd"], [], true), "/ip ro", 0)), ["/ip route print"]);
  const snippets = [{ title: "Work log", script: "git log" }];
  assert.deepEqual(texts(rankTerminalSuggestions(library([], snippets, true), "Work log", 0)), ["Work log"]);
});

test("ranks by use count with alphabetical ties and prefers unseen entries when crowded", () => {
  const candidates = library(["git diff", "git log", "git status", "git status", "git tag"]);
  assert.deepEqual(texts(rankTerminalSuggestions(candidates, "g", 0)), ["git status", "git diff", "git log"]);
  const seen = new Set(["git status", "git diff", "git log"]);
  assert.deepEqual(texts(rankTerminalSuggestions(candidates, "gi", 0, seen)), ["git tag"]);
  seen.add("git tag");
  assert.deepEqual(texts(rankTerminalSuggestions(candidates, "gi", 0, seen)), ["git status", "git diff", "git log"]);
});

test("shows matching snippet titles and pins a single exact title", () => {
  const first = { title: "Deploy API", script: "git push" };
  const second = { title: "Deploy web", script: "rsync files" };
  const candidates = library(["Deploy status now"], [first, second]);
  assert.deepEqual(texts(rankTerminalSuggestions(candidates, "Dep", 0)), ["Deploy API", "Deploy web"]);
  const exact = rankTerminalSuggestions(library(["Deploy API status"], [first]), "Deploy API", 0);
  assert.equal(exact.matches[0].script, "git push");
  assert.deepEqual(texts(exact), ["Deploy API", "Deploy API status"]);
});

test("parses shell history newest first, trimming and stripping only valid zsh stamps", () => {
  const raw = "ls\r\n: 1700000000:0;git status\n\n  cd /tmp  \n: 123:0;\n: bad:0;pwd";
  assert.deepEqual(parseShellHistory(raw), [": bad:0;pwd", ": 123:0;", "cd /tmp", "git status", "ls"]);
});

test("history imports count repeats while keeping already stored use counts and timestamps", () => {
  const first = mergeTerminalHistory([], parseShellHistory("ls\nls\npwd\n"), 10);
  const second = mergeTerminalHistory(first, ["ls", "git", "x".repeat(10001)], 20);
  assert.deepEqual(second, [
    { command: "pwd", count: 1, updated: 10 },
    { command: "ls", count: 2, updated: 10 },
    { command: "git", count: 1, updated: 20 }
  ]);
});

function tracker(commands, snippets = []) {
  let screen = "$ ";
  const terminal = {
    buffer: { active: { type: "normal", getLine: () => undefined } },
    onLineFeed() {},
    parser: { registerOscHandler() {} },
    modes: { bracketedPasteMode: true }
  };
  const suggestions = new TerminalSuggestions(terminal, () => {}, true);
  suggestions.lineAtCursor = () => ({ row: 0, text: screen });
  suggestions.setSources({ history: mergeTerminalHistory([], commands), snippets });
  suggestions.output();
  return {
    suggestions,
    echo(text) { screen = "$ " + text; suggestions.output(); },
    type(data, text) { suggestions.input(data); this.echo(text); }
  };
}

test("Backspace restores the earlier set and accepting inserts the suffix and a space", () => {
  const terminal = tracker(["git diff", "git log", "git status", "git tag"]);
  const { suggestions } = terminal;
  terminal.type("g", "g");
  assert.deepEqual(suggestions.matches.map(item => item.text), ["git diff", "git log", "git status"]);
  terminal.type("i", "gi");
  assert.deepEqual(suggestions.matches.map(item => item.text), ["git tag"]);
  terminal.type("\x7f", "g");
  assert.deepEqual(suggestions.matches.map(item => item.text), ["git diff", "git log", "git status"]);
  const selected = suggestions.completion(suggestions.matches[1]);
  assert.deepEqual(selected, { data: "it log ", line: "git log ", history: "git log" });
  suggestions.accepted(selected.line);
  assert.deepEqual(suggestions.matches, []);
});

test("reanchors after a suggestion or a history recall and pastes a selected snippet title", () => {
  const terminal = tracker(["git log --oneline -5"], [{ title: "Show files", script: "ls\npwd" }]);
  const { suggestions } = terminal;
  terminal.type("gi", "gi");
  const selected = suggestions.completion(suggestions.matches[0]);
  suggestions.accepted(selected.line);
  terminal.echo(selected.line);
  terminal.type("--o", "git log --o");
  assert.equal(suggestions.matches[0].text, "git log --oneline -5");

  terminal.type("\x1b[A", "git log ");
  terminal.type("-", "git log -");
  assert.equal(suggestions.matches[0].text, "git log --oneline -5");

  suggestions.clearLine();
  terminal.echo("");
  terminal.type("Show files", "Show files");
  assert.equal(suggestions.completion(suggestions.matches[0]).data, "\x7f".repeat(10) + "\x1b[200~ls\rpwd\x1b[201~");
});

test("lineAtCursor ignores trailing spaces written by backspace echo (BS SP BS) but rejects mid-line edits", () => {
  let cells = "$ ";
  let cursorX = cells.length;
  const line = {
    isWrapped: false,
    // xterm.js translateToString(true, start) only trims empty (NUL) cells, not explicit spaces.
    translateToString(_trim, start = 0, end = cells.length) { return cells.slice(start, end); }
  };
  const terminal = {
    buffer: {
      active: {
        type: "normal", baseY: 0, cursorY: 0,
        get cursorX() { return cursorX; },
        getLine(row) { return row === 0 ? line : undefined; }
      }
    },
    onLineFeed() {},
    parser: { registerOscHandler() {} },
    modes: { bracketedPasteMode: false }
  };
  const suggestions = new TerminalSuggestions(terminal, () => {}, true);
  suggestions.setSources({ snippets: [{ title: "Snippet test", script: "echo snippet-2" }] });
  suggestions.output();
  suggestions.input("Snippet");
  cells = "$ Snippet"; cursorX = cells.length; suggestions.output();
  assert.deepEqual(suggestions.matches.map(item => item.text), ["Snippet test"]);

  suggestions.input("zzqx");
  cells = "$ Snippetzzqx"; cursorX = cells.length; suggestions.output();
  assert.deepEqual(suggestions.matches, []);

  // Shell echoes \b \b four times: explicit spaces remain after cursorX.
  for (let i = 0; i < 4; i++) suggestions.input("\x7f");
  cells = "$ Snippet    "; cursorX = "$ Snippet".length; suggestions.output();
  assert.deepEqual(suggestions.matches.map(item => item.text), ["Snippet test"]);

  // Real non-space text after the cursor (cursor moved left into a command) still suppresses suggestions.
  cursorX = "$ Snip".length; suggestions.output();
  assert.deepEqual(suggestions.matches, []);
});

test("detectSudoPrompt matches sudo/doas/su password prompts on the last active line only", () => {
  const { detectSudoPrompt, isPrivilegedCommandLine } = require("../src/terminal_suggestions.js");
  assert.equal(isPrivilegedCommandLine("sudo -k; sudo true"), true);
  assert.equal(isPrivilegedCommandLine("sudo ls"), true);
  assert.equal(isPrivilegedCommandLine("doas id"), true);
  assert.equal(isPrivilegedCommandLine("su -"), true);
  assert.equal(isPrivilegedCommandLine("echo sudo"), false);
  assert.equal(isPrivilegedCommandLine("ls -la"), false);

  const makeTerm = (rows, cursorY, cursorX, type = "normal") => ({
    buffer: {
      active: {
        type, baseY: 0, cursorY, cursorX, length: rows.length,
        getLine(r) {
          const text = rows[r];
          if (text === undefined) return undefined;
          return {
            isWrapped: false,
            translateToString(trim, start = 0, end = text.length) {
              const s = text.slice(start, end);
              return trim ? s.trimEnd() : s;
            }
          };
        }
      }
    }
  });

  const p1 = "[sudo] password for alice: ";
  assert.equal(detectSudoPrompt(makeTerm(["$ sudo true", p1], 1, p1.length)), null);
  assert.deepEqual(detectSudoPrompt(makeTerm(["$ sudo true", p1], 1, p1.length), { recentPrivileged: true }), { row: 1, text: p1 });

  const p2 = "doas (alice@box) password: ";
  assert.equal(detectSudoPrompt(makeTerm(["$ doas id", p2], 1, p2.length)), null);
  assert.deepEqual(detectSudoPrompt(makeTerm(["$ doas id", p2], 1, p2.length), { recentPrivileged: true }), { row: 1, text: p2 });

  const p3 = "Password: ";
  assert.equal(detectSudoPrompt(makeTerm(["$ ls", p3], 1, p3.length), { recentPrivileged: false }), null);
  assert.deepEqual(detectSudoPrompt(makeTerm(["$ sudo true", p3], 1, p3.length), { recentPrivileged: true }), { row: 1, text: p3 });

  // Not on the last non-empty line -> must not match
  assert.equal(detectSudoPrompt(makeTerm(["$ sudo true", p1, "more output"], 1, p1.length), { recentPrivileged: true }), null);
  // Alternate screen (vim/htop) -> must not match
  assert.equal(detectSudoPrompt(makeTerm([p1], 0, p1.length, "alternate"), { recentPrivileged: true }), null);
  // Text after cursor -> must not match
  assert.equal(detectSudoPrompt(makeTerm([p1 + "abc"], 0, p1.length), { recentPrivileged: true }), null);
});

test("accepting a suggestion counts as typed input: Backspace re-shows suggestions for the shortened prefix", () => {
  const terminal = tracker(["systemctl reload nginx", "systemctl restart nginx", "systemctl status nginx"]);
  const { suggestions } = terminal;
  terminal.type("sys", "sys");
  const restart = suggestions.matches.find(item => item.text === "systemctl restart");
  assert.ok(restart, "Expected 'systemctl restart' suggestion");
  const accepted = suggestions.completion(restart);
  assert.equal(accepted.line, "systemctl restart ");
  suggestions.accepted(accepted.line);
  terminal.echo(accepted.line);
  assert.deepEqual(suggestions.matches, []);

  // Backspace 3 times: "systemctl restart " -> "systemctl resta" -> suggestions must reappear for the prefix.
  terminal.type("\x7f", "systemctl restart");
  terminal.type("\x7f", "systemctl restar");
  terminal.type("\x7f", "systemctl resta");
  assert.deepEqual(suggestions.matches.map(item => item.text), ["systemctl restart nginx"]);

  // Backspace 3 more times to "systemctl re" -> both reload and restart appear, and picking reload sends "load nginx ".
  terminal.type("\x7f", "systemctl rest");
  terminal.type("\x7f", "systemctl res");
  terminal.type("\x7f", "systemctl re");
  assert.deepEqual(suggestions.matches.map(item => item.text), ["systemctl reload nginx", "systemctl restart nginx"]);
  const reload = suggestions.completion(suggestions.matches[0]);
  assert.equal(reload.data, "load nginx ");
  assert.equal(reload.line, "systemctl reload nginx ");
});

test("handles Ctrl+W, Ctrl+U, cursor left/right, and bracketed paste without suggesting from a wrong line", () => {
  const terminal = tracker([
    "git log --oneline", "git diff --stat", "git status", "cd /var/log", "echo $ HOME"
  ]);
  const { suggestions } = terminal;

  // Ctrl+W deletes trailing word and updates suggestions.
  terminal.type("git", "git");
  const accepted = suggestions.completion(suggestions.matches.find(i => i.text === "git log"));
  suggestions.accepted(accepted.line);
  terminal.echo(accepted.line);
  terminal.type("\x17", "git ");
  assert.deepEqual(suggestions.matches.map(i => i.text), ["git diff", "git log", "git status"]);

  // Ctrl+W mismatch (e.g. zsh stops at '/'): tracked line differs from screen -> suggestions hide.
  terminal.type("\x15", "");
  assert.deepEqual(suggestions.matches, []);
  terminal.type("cd /var/log", "cd /var/log");
  terminal.type("\x17", "cd /var/"); // shell kept "/var/" while tracker predicted "cd "
  assert.deepEqual(suggestions.matches, []);

  // Ctrl+U clears line and lets new typing immediately suggest again.
  terminal.type("\x15", "");
  terminal.type("gi", "gi");
  assert.deepEqual(suggestions.matches.map(i => i.text), ["git diff", "git log", "git status"]);

  // Cursor movement left/right hides suggestions and does not falsely re-detect a "$ " prompt mid-line.
  terminal.type("\x15", "");
  terminal.type("echo $ ", "echo $ ");
  terminal.type("\x1b[D", "echo $"); // cursor moved left
  assert.deepEqual(suggestions.matches, []);
  terminal.type("\x1b[C", "echo $ "); // cursor moved back to end of same modified line
  assert.deepEqual(suggestions.matches, []);
  terminal.type("H", "echo $ H");
  assert.deepEqual(suggestions.matches, []);

  // Fresh prompt (simulated newline) restores tracking; single-line bracketed paste updates suggestions.
  suggestions.clearLine();
  terminal.echo("");
  terminal.type("\x1b[200~git lo\x1b[201~", "git lo");
  assert.deepEqual(suggestions.matches.map(i => i.text), ["git log --oneline"]);

  // Backspace after bracketed paste keeps suggestions in sync.
  terminal.type("\x7f", "git l");
  assert.deepEqual(suggestions.matches.map(i => i.text), ["git log --oneline"]);

  // Multiline bracketed paste hides suggestions cleanly.
  terminal.type("\x1b[200~ls\npwd\x1b[201~", "git lls");
  assert.deepEqual(suggestions.matches, []);
});
