import {autocompletion, completionKeymap} from "@codemirror/autocomplete";
import {defaultKeymap, history, historyKeymap, indentMore, indentLess} from "@codemirror/commands";
import {bracketMatching, indentOnInput, indentUnit, HighlightStyle, syntaxHighlighting} from "@codemirror/language";
import {lintGutter, setDiagnostics} from "@codemirror/lint";
import {Compartment, EditorState} from "@codemirror/state";
import {drawSelection, EditorView, highlightActiveLineGutter, keymap, lineNumbers} from "@codemirror/view";
import {tags} from "@lezer/highlight";
import {choices, detectLanguage, filenameLanguage, languageNamed, plain} from "./languages.js";
import {schemaHelp} from "./schema-help.js";
import {schemaName} from "./schemas.js";
import {validateDocument} from "./validation.js";

const colors = HighlightStyle.define([
  {tag: [tags.keyword, tags.modifier, tags.definitionKeyword], color: "var(--code-keyword)"},
  {tag: [tags.string, tags.special(tags.string), tags.regexp], color: "var(--code-string)"},
  {tag: [tags.number, tags.bool, tags.null, tags.atom], color: "var(--code-number)"},
  {tag: [tags.propertyName, tags.attributeName, tags.definition(tags.variableName)], color: "var(--code-property)"},
  {tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.typeName, tags.className, tags.tagName], color: "var(--code-type)"},
  {tag: [tags.comment, tags.meta], color: "var(--code-comment)"},
  {tag: tags.heading, color: "var(--code-type)", fontWeight: "bold"},
  {tag: [tags.link, tags.url], color: "var(--code-string)", textDecoration: "underline"},
  {tag: tags.emphasis, fontStyle: "italic"},
  {tag: tags.strong, fontWeight: "bold"},
  {tag: tags.strikethrough, textDecoration: "line-through"},
  {tag: [tags.operator, tags.punctuation], color: "var(--code-punctuation)"},
  {tag: tags.invalid, color: "var(--code-error)"}
]);

const layout = EditorView.theme({
  "&": {height: "100%", fontSize: "13px", color: "var(--code-fg)", backgroundColor: "var(--code-bg)"},
  ".cm-scroller": {fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace"},
  ".cm-content": {caretColor: "var(--code-fg)"},
  ".cm-gutters": {backgroundColor: "var(--code-gutter)", color: "var(--code-comment)",
    borderRight: "1px solid var(--code-border)"},
  ".cm-activeLineGutter": {color: "var(--code-fg)", backgroundColor: "var(--code-selection)"},
  ".cm-cursor": {borderLeftColor: "var(--code-fg)"},
  "&.cm-focused": {outline: "none"},
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {backgroundColor: "var(--code-selection) !important"},
  ".cm-matchingBracket": {backgroundColor: "var(--code-selection)", outline: "1px solid var(--code-comment)"},
  ".cm-tooltip": {backgroundColor: "var(--code-gutter)", color: "var(--code-fg)", borderColor: "var(--code-border)"},
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": {backgroundColor: "var(--code-selection)", color: "var(--code-fg)"},
  ".cm-diagnostic": {whiteSpace: "normal", overflowWrap: "anywhere"},
  ".editor-schema-help": {padding: "5px 8px", maxWidth: "38ch", overflowWrap: "anywhere"}
});

const button = (label, action) => {
  const item = document.createElement("button");
  item.type = "button";
  item.textContent = label;
  item.addEventListener("click", action);
  return item;
};

function storedLanguage(key) {
  if (!key) return null;
  try { return languageNamed(localStorage.getItem(key)); } catch { return null; }
}

export class CodeEditor {
  constructor(dialog, host, onChange, onSave) {
    this.dialog = dialog;
    this.host = host;
    this.onChange = onChange;
    this.onSave = onSave;
    this.languageConfig = new Compartment();
    this.accessConfig = new Compartment();
    this.wrapConfig = new Compartment();
    const get = name => dialog.querySelector("#file-editor-" + name);
    this.languageButton = get("language");
    this.languagePanel = get("languages");
    this.languageFilter = get("language-filter");
    this.languageList = get("language-list");
    this.summary = get("problems");
    this.problemList = get("problem-list");
    this.searchButton = get("search-toggle");
    this.searchPanel = get("search");
    this.query = get("find");
    this.replacement = get("replace");
    this.findStatus = get("find-status");
    this.languageButton.onclick = () => this.languagePanel.hidden ? this.openLanguages() : this.closeLanguages();
    this.languageFilter.oninput = () => this.renderLanguages();
    this.languageFilter.onkeydown = event => {
      if (event.key === "ArrowDown" || event.key === "Enter") {
        event.preventDefault();
        const first = this.languageList.firstElementChild;
        if (event.key === "Enter") first?.click();
        else first?.focus();
      }
    };
    this.languageList.onkeydown = event => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      (event.key === "ArrowDown" ? event.target.nextElementSibling :
        event.target.previousElementSibling || this.languageFilter)?.focus();
    };
    this.summary.onclick = () => {
      if (this.summary.getAttribute("aria-disabled") === "true") return;
      this.problemList.hidden = !this.problemList.hidden;
      this.summary.setAttribute("aria-expanded", String(!this.problemList.hidden));
    };
    this.searchButton.onclick = () => this.searchPanel.hidden ? this.openSearch() : this.closeSearch();
    get("find-next").onclick = () => this.findNext();
    get("replace-one").onclick = () => this.replaceOne();
    get("replace-all").onclick = () => this.replaceAll();
    this.query.oninput = () => { this.findStatus.textContent = ""; };
    this.query.onkeydown = this.replacement.onkeydown = event => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      if (event.target === this.query) this.findNext();
      else this.replaceOne();
    };
    dialog.addEventListener("keydown", event => {
      if (event.key !== "Escape" || !this.closePanel()) return;
      event.preventDefault();
      event.stopPropagation();
    }, true);
  }

  open(text, path, key, {wrapLines = false} = {}) {
    this.close();
    this.path = path;
    this.key = key;
    this.manual = storedLanguage(key);
    this.current = null;
    this.readOnly = undefined;
    this.setReadOnlyControls(false);
    this.detectFromInput = !text.trim();
    const search = () => { this.openSearch(); return true; };
    const save = () => { this.onSave(); return true; };
    const extensions = [
      lineNumbers(), highlightActiveLineGutter(), drawSelection(), history(), bracketMatching(), indentOnInput(),
      lintGutter(), autocompletion(), syntaxHighlighting(colors), layout,
      EditorState.tabSize.of(4), this.languageConfig.of([]), this.accessConfig.of([]),
      this.wrapConfig.of(wrapLines ? EditorView.lineWrapping : []),
      EditorView.contentAttributes.of({ "aria-label": "File contents", spellcheck: "false",
        autocapitalize: "none", autocorrect: "off", autocomplete: "off" }),
      keymap.of([
        {key: "Mod-f", run: search}, {key: "Mod-h", run: search}, {key: "Mod-s", run: save},
        {key: "Tab", run: indentMore, shift: indentLess},
        ...completionKeymap, ...defaultKeymap, ...historyKeymap
      ]),
      EditorView.updateListener.of(update => {
        if (!update.docChanged) return;
        this.onChange();
        if (update.transactions.some(transaction => transaction.isUserEvent("input.paste")) &&
            !update.startState.doc.length && !filenameLanguage(this.path)) this.detectFromInput = true;
        this.schedule();
      })
    ];
    this.view = new EditorView({state: EditorState.create({doc: text, extensions}), parent: this.host});
    this.applyLanguage(this.manual ? {language: this.manual, source: "manual"} : detectLanguage(path, text));
    this.check();
  }

  get doc() { return this.view?.state.doc; }
  get text() { return this.doc?.toString() || ""; }

  setWrapLines(wrapLines) {
    this.view.dispatch({effects: this.wrapConfig.reconfigure(wrapLines ? EditorView.lineWrapping : [])});
    if (wrapLines) this.view.scrollDOM.scrollLeft = 0;
  }

  setReadOnly(readOnly) {
    if (!this.view || this.readOnly === readOnly) return;
    this.readOnly = readOnly;
    this.view.dispatch({effects: this.accessConfig.reconfigure([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)])});
    this.setReadOnlyControls(readOnly);
  }

  setReadOnlyControls(readOnly) {
    this.languageButton.disabled = readOnly;
    this.replacement.disabled = this.dialog.querySelector("#file-editor-replace-one").disabled =
      this.dialog.querySelector("#file-editor-replace-all").disabled = readOnly;
  }

  setPath(path) {
    if (this.path === path) return;
    this.path = path;
    this.checked = null;
    const previous = this.current.language;
    if (!this.manual) this.applyLanguage(detectLanguage(path, this.text));
    if (this.current.language === previous) this.configure();
    this.check();
  }

  rememberAs(key) {
    if (!key) return;
    this.key = key;
    try {
      if (this.manual) localStorage.setItem(key, this.manual.name);
      else localStorage.removeItem(key);
    } catch { /* Editing is still available if device storage is full or disabled. */ }
  }

  choose(language) {
    this.manual = language;
    this.rememberAs(this.key);
    this.detectFromInput = !this.doc.length && !language;
    this.applyLanguage(language ? {language, source: "manual"} : detectLanguage(this.path, this.text));
    this.check();
    this.closeLanguages();
    this.view.focus();
  }

  applyLanguage(selection) {
    const previous = this.current?.language;
    this.current = selection;
    this.languageButton.textContent = selection.language.name + (selection.source === "content" ? " (auto)" : "");
    if (previous !== selection.language) this.configure();
  }

  configure() {
    const {view, path, current: {language}} = this;
    const configuration = {};
    this.configuration = configuration;
    const size = ["Python", "Makefile", "Go", "Rust"].includes(language.name) ? 4 : 2;
    const extras = [indentUnit.of(language.name === "Makefile" ? "\t" : " ".repeat(size)),
      schemaHelp(schemaName(path, language.name), language.name)];
    view.dispatch({effects: this.languageConfig.reconfigure(extras)});
    language.load().then(support => {
      if (this.view === view && this.configuration === configuration)
        view.dispatch({effects: this.languageConfig.reconfigure([support, extras])});
    }).catch(error => console.error("Could not load the editor language", error));
  }

  schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.check(), 230);
  }

  check() {
    clearTimeout(this.timer);
    const {view} = this;
    if (!view) return [];
    if (!this.manual && this.detectFromInput && this.doc.length) {
      const detected = detectLanguage(this.path, this.text);
      this.applyLanguage(detected);
      if (detected.language !== plain) this.detectFromInput = false;
    }
    const doc = this.doc, language = this.current.language.name;
    if (this.checked?.doc === doc && this.checked.language === language && this.checked.path === this.path)
      return this.checked.notes;
    let notes;
    try { notes = validateDocument(doc, language, this.path); }
    catch (error) {
      console.error("Could not check the file", error);
      notes = [{from: 0, to: 0, severity: "warning", message: "The editor could not finish checking this file."}];
    }
    this.checked = {doc, language, path: this.path, notes};
    view.dispatch(setDiagnostics(view.state, notes));
    this.renderProblems(notes);
    return notes;
  }

  closePanel() {
    if (!this.languagePanel.hidden) this.closeLanguages(true);
    else if (!this.searchPanel.hidden) this.closeSearch(true);
    else return false;
    return true;
  }

  openLanguages() {
    this.languagePanel.hidden = false;
    this.languageButton.setAttribute("aria-expanded", "true");
    this.languageFilter.value = "";
    this.renderLanguages();
    this.languageFilter.focus();
  }

  closeLanguages(focus = false) {
    this.languagePanel.hidden = true;
    this.languageButton.setAttribute("aria-expanded", "false");
    if (focus) this.languageButton.focus();
  }

  renderLanguages() {
    const query = this.languageFilter.value.trim().toLowerCase();
    const visible = choices.filter(language => [language.name, ...(language.alias || []), ...(language.extensions || [])]
      .some(name => name.toLowerCase().includes(query)));
    const items = visible.map(language => {
      const item = button(language.name, () => this.choose(language));
      item.setAttribute("aria-pressed", String(this.manual === language));
      return item;
    });
    if (!query || "detect automatically".includes(query)) {
      const automatic = button("Detect automatically", () => this.choose(null));
      automatic.setAttribute("aria-pressed", String(!this.manual));
      items.unshift(automatic);
    }
    if (!items.length) items.push(document.createTextNode("No languages found."));
    this.languageList.replaceChildren(...items);
  }

  renderProblems(notes) {
    const errors = notes.filter(note => note.severity === "error").length;
    const warnings = notes.length - errors;
    const summary = errors + (errors === 1 ? " error" : " errors") + ", " + warnings + (warnings === 1 ? " warning" : " warnings");
    this.summary.textContent = summary;
    if (!notes.length) this.problemList.hidden = true;
    this.summary.setAttribute("aria-expanded", String(!this.problemList.hidden));
    this.summary.setAttribute("aria-disabled", String(!notes.length));
    const doc = this.doc;
    this.problemList.replaceChildren(...notes.map(note => {
      const line = doc.lineAt(note.from).number;
      const item = button((note.severity === "error" ? "Error" : "Warning") + " · Line " + line + " · " + note.message,
        () => { if (doc === this.doc) this.select(note.from, note.to); else this.check(); });
      item.className = "editor-problem-" + note.severity;
      return item;
    }));
  }

  openSearch() {
    const {from, to} = this.view.state.selection.main;
    const selection = this.view.state.sliceDoc(from, to);
    if (selection && !selection.includes("\n")) this.query.value = selection;
    this.searchPanel.hidden = false;
    this.searchButton.setAttribute("aria-expanded", "true");
    this.query.focus();
    this.query.select();
  }

  closeSearch(focus = false) {
    this.searchPanel.hidden = true;
    this.searchButton.setAttribute("aria-expanded", "false");
    if (focus) this.view?.focus();
  }

  searchPattern() {
    return this.query.value ? new RegExp(this.query.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu") : null;
  }

  select(from, to = from) {
    this.view.dispatch({selection: {anchor: from, head: to}, scrollIntoView: true});
    this.view.focus();
  }

  findNext() {
    const pattern = this.searchPattern();
    if (!pattern) return;
    pattern.lastIndex = this.view.state.selection.main.to;
    const text = this.text;
    let match = pattern.exec(text);
    if (!match) {
      pattern.lastIndex = 0;
      match = pattern.exec(text);
    }
    this.findStatus.textContent = match ? "" : "No matches";
    if (match) this.select(match.index, match.index + match[0].length);
  }

  replaceOne() {
    if (this.readOnly) return;
    const pattern = this.searchPattern();
    if (!pattern) return;
    const {from, to} = this.view.state.selection.main;
    const selected = this.view.state.sliceDoc(from, to);
    if (pattern.exec(selected)?.[0] === selected) {
      const insert = this.replacement.value;
      this.view.dispatch({changes: {from, to, insert}, selection: {anchor: from + insert.length}, userEvent: "input"});
    }
    this.findNext();
  }

  replaceAll() {
    if (this.readOnly) return;
    const pattern = this.searchPattern();
    if (!pattern) return;
    const insert = this.replacement.value;
    const changes = Array.from(this.text.matchAll(pattern), ({index, 0: match}) => ({from: index, to: index + match.length, insert}));
    if (changes.length) this.view.dispatch({changes, userEvent: "input"});
    this.findStatus.textContent = changes.length ? "Replaced " + changes.length : "No matches";
  }

  close() {
    clearTimeout(this.timer);
    this.closeLanguages();
    this.closeSearch();
    this.problemList.hidden = true;
    this.query.value = this.replacement.value = this.findStatus.textContent = "";
    this.view?.destroy();
    this.view = null;
    this.checked = null;
  }
}
