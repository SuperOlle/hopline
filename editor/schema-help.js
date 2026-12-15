import {EditorState} from "@codemirror/state";
import {syntaxTree} from "@codemirror/language";
import {hoverTooltip} from "@codemirror/view";
import {schemaAt, schemas} from "./schemas.js";

const keyNodes = ["PropertyName", "Key"];
const containers = ["Object", "BlockMapping", "FlowMapping"];

function readKey(state, node) {
  const key = state.sliceDoc(node.from, node.to);
  if (key.startsWith('"')) {
    try { return JSON.parse(key); } catch { return key.slice(1, -1); }
  }
  return key.startsWith("'") ? key.slice(1, -1).replaceAll("''", "'") : key;
}

function nodePath(state, node) {
  const path = [];
  for (let child = node; child?.parent; child = child.parent) {
    const parent = child.parent;
    if (parent.name === "Property" || parent.name === "Pair") {
      const field = parent.getChild(parent.name === "Property" ? "PropertyName" : "Key");
      if (field) path.unshift(readKey(state, field));
    } else if (parent.name === "Array" || child.name === "Item") {
      // The same schema applies to every item in these arrays.
      path.unshift(0);
    }
  }
  return path;
}

function tomlTable(state, beforeLine) {
  for (let n = beforeLine; n > 0; n--) {
    const match = state.doc.line(n).text.match(/^\s*\[\[?([\w.-]+)\]\]?/);
    if (match) return match[1].split(".");
  }
  return [];
}

function yamlCompletionPath(state, pos, token, tree) {
  const line = state.doc.lineAt(pos);
  if (!/^\s*(?:-\s*)?$/.test(state.sliceDoc(line.from, token.from))) return null;
  let node = tree.resolveInner(pos, -1);
  if (!line.text.trim()) {
    for (let n = line.number - 1; n >= 1; n--) {
      const previous = state.doc.line(n);
      const content = previous.text.trimEnd();
      if (!content.trim() || content.trimStart().startsWith("#")) continue;
      node = tree.resolveInner(previous.from + content.length, -1);
      break;
    }
  }
  for (; node; node = node.parent) {
    if (node.name === "FlowMapping") return nodePath(state, node);
    if (node.name === "Item" && state.doc.lineAt(node.from).number === line.number)
      return nodePath(state, node);
    if (node.name !== "Pair") continue;
    const key = node.getChild("Key");
    if (!key) continue;
    const keyLine = state.doc.lineAt(key.from);
    if (keyLine.number < line.number && key.from - keyLine.from < token.from - line.from)
      return [...nodePath(state, node), readKey(state, key)];
  }
  return [];
}

function completion(root, language, context) {
  const {state, pos} = context;
  const line = state.doc.lineAt(pos);
  if (language === "TOML") {
    const table = context.matchBefore(/\[[\w.-]*$/);
    const word = context.matchBefore(/[\w-]*$/);
    if (table) return {from: table.from, options: Object.entries(root.properties).map(([key, spec]) =>
      ({label: "[" + key + "]", detail: "table", info: spec.description}))};
    if (!word || (!context.explicit && word.from === pos) || line.text.slice(0, pos - line.from).includes("=")) return null;
    const entries = Object.entries(schemaAt(root, tomlTable(state, line.number - 1))?.properties || {});
    return {from: word.from, options: entries.map(([label, spec]) =>
      ({label, apply: label + " = ", type: "property", info: spec.description}))};
  }

  const token = context.matchBefore(/"?[\w-]*$/);
  if (!token || (!context.explicit && token.from === pos)) return null;
  const tree = syntaxTree(state);
  let containerPath;
  if (language === "YAML") {
    containerPath = yamlCompletionPath(state, pos, token, tree);
    if (!containerPath) return null;
  } else {
    let node = tree.resolveInner(pos, -1);
    while (node && !containers.includes(node.name)) {
      if (node.name === "Property") {
        const key = node.firstChild;
        if (key?.to < token.from && state.sliceDoc(key.to, pos).includes(":")) return null;
      }
      node = node.parent;
    }
    if (!node && state.doc.length > 0 && !/^\s*\{?\s*"?[\w-]*$/.test(state.doc.toString())) return null;
    containerPath = nodePath(state, node);
  }
  const schema = schemaAt(root, containerPath);
  const suffix = state.sliceDoc(pos, line.to);
  const closingQuote = language === "JSON" && token.text.startsWith('"') && suffix.startsWith('"');
  const hasColon = /^["']?\s*:/.test(suffix);
  const options = Object.entries(schema?.properties || {}).map(([label, spec]) => ({
    label, type: "property", detail: Array.isArray(spec.type) ? spec.type.join(" or ") : spec.type,
    info: spec.description,
    apply(view, _option, from, to) {
      const insert = (language === "JSON" ? JSON.stringify(label) : label) + (hasColon ? "" : ": ");
      view.dispatch({changes: {from, to: to + (closingQuote ? 1 : 0), insert},
        selection: {anchor: from + insert.length}, userEvent: "input.complete"});
    }
  }));
  return options.length ? {from: token.from, options} : null;
}

export function schemaHelp(name, language) {
  if (!name) return [];
  const root = schemas[name];
  return [
    // Use the editor's language data so grammar-provided completions still work.
    EditorState.languageData.of(() => [{autocomplete: context => completion(root, language, context)}]),
    hoverTooltip((view, pos) => {
      const {state} = view;
      let key = syntaxTree(state).resolveInner(pos, 1);
      if (language === "TOML") {
        const line = state.doc.lineAt(pos);
        const match = line.text.match(/^\s*(?:\[([\w.-]+)\]|([\w-]+)\s*=)/);
        if (!match || pos > line.from + match[0].length) return null;
        const path = match[1] ? match[1].split(".") : [...tomlTable(state, line.number - 1), match[2]];
        const description = schemaAt(root, path)?.description;
        return description ? tooltip(line.from, line.from + match[0].length, description) : null;
      }
      while (key && !keyNodes.includes(key.name)) key = key.parent;
      if (!key) return null;
      const description = schemaAt(root, nodePath(state, key))?.description;
      return description ? tooltip(key.from, key.to, description) : null;
    })
  ];
}

function tooltip(pos, end, description) {
  return {pos, end, above: true, create() {
    const dom = document.createElement("div");
    dom.className = "editor-schema-help";
    dom.textContent = description;
    return {dom};
  }};
}
