import {jsonLanguage} from "@codemirror/lang-json";
import {cssLanguage} from "@codemirror/lang-css";
import {htmlLanguage} from "@codemirror/lang-html";
import {javascriptLanguage, jsxLanguage, typescriptLanguage, tsxLanguage} from "@codemirror/lang-javascript";
import {pythonLanguage} from "@codemirror/lang-python";
import {parser as markdownParser, GFM} from "@lezer/markdown";
import parseCss from "css-tree/parser";
import {parse as parseHtml, parseFragment} from "parse5";
import {SaxesParser} from "saxes";
import {parseAllDocuments} from "yaml";
import {parse as parseToml} from "smol-toml";
import {parse as parseIni} from "ini";
import {schemaName} from "./schemas.js";
import * as schemaValidators from "hopline:schema-validators";

const issue = (from, to, message, severity = "error") => ({from, to, message, severity});
const firstLine = message => message.split("\n", 1)[0].replace(/^\d+:\d+:\s*/, "");

function parserIssues(parser, text, message, accept = () => true) {
  const issues = [];
  parser.parse(text).iterate({
    enter(node) {
      if (node.type.isError && accept(node)) issues.push(issue(node.from, node.to, message));
      if (issues.length >= 100) return false;
    }
  });
  return issues;
}

function readJson(text, notes) {
  let value;
  const tree = jsonLanguage.parser.parse(text);
  try { value = JSON.parse(text); }
  catch (error) {
    const position = error.message.match(/\bposition (\d+)/)?.[1];
    let offset = position === undefined ? text.length : Number(position);
    if (position === undefined) {
      let found = false;
      tree.iterate({enter(node) {
        if (node.type.isError && !found) { offset = node.from; found = true; }
      }});
    }
    const message = error.message.match(/^(.+?) in JSON at position/)?.[1] ||
      (/end of JSON/i.test(error.message) ? "The JSON ends before this value is complete." : "Check the quotes, commas, and brackets here.");
    notes.push(issue(offset, offset, message));
    return {};
  }
  const objectKeys = [];
  tree.iterate({
    enter(node) {
      if (node.name === "Object") objectKeys.push(new Set());
      if (node.name !== "PropertyName") return;
      const key = JSON.parse(text.slice(node.from, node.to));
      const keys = objectKeys.at(-1);
      if (keys.has(key)) notes.push(issue(node.from, node.to, "This key already appears in the same object. The last value usually wins.", "warning"));
      keys.add(key);
    },
    leave(node) { if (node.name === "Object") objectKeys.pop(); }
  });
  function locate(path) {
    let node = tree.topNode.firstChild;
    for (const key of path) {
      const current = node;
      if (typeof key === "number") {
        // JSON arrays have punctuation nodes among their children.
        const items = [];
        for (let child = current?.firstChild; child; child = child.nextSibling)
          if (!["[", "]", ","].includes(child.name)) items.push(child);
        node = items[key];
      } else {
        const property = current?.getChildren("Property").find(prop => {
          const field = prop.getChild("PropertyName");
          return field && JSON.parse(text.slice(field.from, field.to)) === key;
        });
        node = property?.lastChild;
      }
      if (!node) return current?.from || 0;
    }
    return node?.from || 0;
  }
  return {value, locate};
}

function readYaml(text, notes, structured) {
  const documents = parseAllDocuments(text);
  for (const document of documents) {
    for (const detail of [...document.errors, ...document.warnings]) {
      const warning = detail.code === "DUPLICATE_KEY" || document.warnings.includes(detail);
      const message = detail.code === "DUPLICATE_KEY" ?
        "This key already appears in the same mapping. Some tools will reject the file." : firstLine(detail.message);
      notes.push(issue(...detail.pos, message, warning ? "warning" : "error"));
    }
  }
  if (!structured || documents.length !== 1 || documents[0].errors.length) return {};
  const [document] = documents;
  try {
    return {value: document.toJS({maxAliasCount: 100}), locate(path) {
      while (path.length) {
        const target = document.getIn(path, true);
        if (target?.range) return target.range[0];
        path.pop();
      }
      return 0;
    }};
  } catch (error) {
    notes.push(issue(0, 0, firstLine(error.message), "warning"));
    return {};
  }
}

function readToml(text, notes, doc) {
  try {
    const value = parseToml(text);
    return {value, locate(path) {
      for (let i = 1; i <= doc.lines; i++) {
        const line = doc.line(i);
        if (line.text.trim().startsWith("[" + path.join(".") + "]")) return line.from;
      }
      return 0;
    }};
  } catch (error) {
    const line = doc.line(Math.min(doc.lines, Math.max(1, error.line || 1)));
    const from = Math.min(line.to, line.from + Math.max(0, (error.column || 1) - 1));
    notes.push(issue(from, from, firstLine(error.message)));
    return {};
  }
}

function checkIni(text, environment) {
  const notes = [];
  const keys = new Set();
  const lines = text.split("\n");
  let offset = 0, section = "", quoted = null, continued = false;
  for (const line of lines) {
    const from = offset;
    offset += line.length + 1;
    const trimmed = line.trim();
    if (quoted) {
      if (quoted.end.test(trimmed)) quoted = null;
      continue;
    }
    if (continued) { continued = /(?:^|[^\\])(?:\\\\)*\\$/.test(trimmed); continue; }
    if (!trimmed || /^[#;]/.test(trimmed)) continue;
    const header = trimmed.match(/^\[([^\]]+)\]\s*(?:[;#].*)?$/);
    if (header && !environment) { section = header[1].trim(); continue; }

    const assignment = trimmed.match(environment ?
      /^(?:export[\t ]+)?([\w.-]+)(?:\s*=\s*|:[\t ]+)(.*)$/ : /^([^:=]+?)\s*[:=]\s*(.*)$/);
    if (!assignment || (!environment && trimmed.startsWith("["))) {
      // npm's INI reader allows bare flags. Flag ambiguous prose or bad headers instead.
      if (!environment && /^[\w.-]+\s*(?:[;#].*)?$/.test(trimmed) &&
          Object.keys(parseIni(trimmed)).length) continue;
      notes.push(issue(from, from + line.length, environment ?
        "Write an environment variable as NAME=value." : "Write a setting as key=value or a section as [section]."));
      continue;
    }
    const [, name, value] = assignment;
    const key = JSON.stringify([section, name]);
    if (keys.has(key) && (environment || !name.endsWith("[]")))
      notes.push(issue(from, from + line.length, "This key is set more than once in the same section.", "warning"));
    keys.add(key);
    if (environment && /^['"`]/.test(value)) {
      const end = new RegExp("(^|[^\\\\])(?:\\\\\\\\)*" + value[0] + "\\s*(?:#.*)?$");
      if (!end.test(value.slice(1))) quoted = {from, end};
    } else if (!environment) continued = /(?:^|[^\\])(?:\\\\)*\\$/.test(value);
  }
  if (quoted) notes.push(issue(quoted.from, quoted.from, "Close the quoted value with a matching quote."));
  return notes;
}

function checkHtml(text) {
  const notes = [];
  const config = {
    onParseError(error) {
      if (error.code === "missing-doctype" || error.code === "non-conforming-doctype") return;
      const names = {"duplicate-attribute": "This attribute appears twice on the same tag.",
        "eof-in-tag": "Finish the tag with a closing angle bracket.",
        "missing-attribute-value": "Add a value after the equals sign.",
        "eof-in-comment": "Close the comment with -->."};
      notes.push(issue(error.startOffset, error.endOffset,
        names[error.code] || "Check this HTML: " + error.code.replaceAll("-", " ") + ".",
        error.code === "duplicate-attribute" ? "warning" : "error"));
    }
  };
  if (/<(?:!doctype\s+html|html\b|head\b|body\b)/i.test(text)) parseHtml(text, config);
  else parseFragment(text, config);
  const optionalEnd = /^(?:html|head|body|li|dt|dd|p|rt|rp|option|optgroup|colgroup|thead|tbody|tfoot|tr|td|th)$/i;
  htmlLanguage.parser.parse(text).iterate({
    enter(node) {
      if (node.name === "MismatchedCloseTag")
        notes.push(issue(node.from, node.to, "This closing tag has no matching open tag."));
      if (node.name === "Element" && !node.node.getChild("CloseTag") && !node.node.getChild("MismatchedCloseTag")) {
        const tag = node.node.getChild("OpenTag")?.getChild("TagName");
        if (tag && !optionalEnd.test(text.slice(tag.from, tag.to)))
          notes.push(issue(tag.from, tag.to, "This tag needs a matching closing tag."));
      }
    }
  });
  return notes;
}

function checkXml(text) {
  const notes = [];
  const parser = new SaxesParser({xmlns: true});
  parser.on("doctype", declaration => {
    // Recognize declarations for checking only. Never fetch or expand entity contents.
    for (const [, name] of declaration.matchAll(/<!ENTITY\s+([^%\s;>]+)\s/g))
      parser.ENTITIES[name] = "&" + name + ";";
  });
  parser.on("error", error => {
    const offset = Math.max(0, Math.min(text.length, parser.position - 1));
    notes.push(issue(offset, offset + 1, firstLine(error.message)));
  });
  parser.write(text).close();
  return notes;
}

function checkCss(text) {
  const notes = [];
  const report = error => notes.push(issue(error.offset || 0, error.offset || 0, firstLine(error.message)));
  try { parseCss(text, {onParseError: report}); }
  catch (error) { report(error); }
  return notes.length ? notes :
    parserIssues(cssLanguage.parser, text, "Check the CSS property, value, or closing bracket here.");
}

function checkMarkdown(text) {
  const notes = [];
  markdownParser.configure(GFM).parse(text).iterate({
    enter(node) {
      if (node.name !== "FencedCode") return;
      const marks = node.node.getChildren("CodeMark");
      if (marks.length === 1)
        notes.push(issue(marks[0].from, marks[0].to, "Add a closing fence so the rest of the text stays outside the code block.", "warning"));
    }
  });
  return notes;
}

const codeParsers = {
  JavaScript: javascriptLanguage.parser, JSX: jsxLanguage.parser,
  TypeScript: typescriptLanguage.parser, TSX: tsxLanguage.parser, Python: pythonLanguage.parser
};

function schemaNotes(validate, {value, locate}, notes) {
  if (!validate || value === undefined || validate(value)) return;
  for (const error of validate.errors) {
    const path = error.instancePath.split("/").slice(1).map(key => key.replaceAll("~1", "/").replaceAll("~0", "~"));
    let parent = value;
    for (let i = 0; i < path.length; i++) {
      if (Array.isArray(parent)) path[i] = Number(path[i]);
      parent = parent?.[path[i]];
    }
    const key = path.at(-1);
    const message = error.keyword === "required" ? `Add the required key “${error.params.missingProperty}”.` :
      `${key === undefined ? "This file" : "“" + key + "”"} ${error.message}.`;
    const from = locate(path);
    notes.push(issue(from, from, message));
  }
}

export function validateDocument(doc, language, path) {
  if (language === "Plain Text") return [];
  const name = schemaName(path, language);
  const text = doc.toString();
  let notes = [], parsed;
  switch (language) {
    case "JSON": case "JSON-LD": parsed = readJson(text, notes); break;
    case "YAML": parsed = readYaml(text, notes, name); break;
    case "TOML": parsed = readToml(text, notes, doc); break;
    case "INI": case "Environment Variables": notes = checkIni(text, language !== "INI"); break;
    case "HTML": notes = checkHtml(text); break;
    case "XML": notes = checkXml(text); break;
    case "CSS": notes = checkCss(text); break;
    case "Markdown": notes = checkMarkdown(text); break;
    default:
      if (Object.hasOwn(codeParsers, language))
        notes = parserIssues(codeParsers[language], text, "This code is incomplete or has an unexpected character here.");
  }
  if (parsed && name) schemaNotes(schemaValidators[name], parsed, notes);
  return notes.sort((a, b) => a.from - b.from).slice(0, 100).map(note => {
    let from = Math.max(0, Math.min(doc.length, note.from));
    const line = doc.lineAt(from);
    // A one-character underline also makes zero-length parser diagnostics visible.
    let to = Math.max(from, Math.min(note.to, line.to));
    if (to === from && from < line.to) to++;
    else if (to === from && from > line.from) from--;
    return {...note, from, to};
  });
}
