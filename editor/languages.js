import {LanguageDescription, LanguageSupport, StreamLanguage} from "@codemirror/language";
import {properties} from "@codemirror/legacy-modes/mode/properties";
import highlight from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import javascript from "highlight.js/lib/languages/javascript";
import lua from "highlight.js/lib/languages/lua";
import makefile from "highlight.js/lib/languages/makefile";
import nginx from "highlight.js/lib/languages/nginx";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

const detectors = {bash, css, dockerfile, go, ini, javascript, lua, makefile, nginx,
  python, ruby, rust, sql, typescript, xml, yaml};

for (const [name, grammar] of Object.entries(detectors)) highlight.registerLanguage(name, grammar);

const stream = mode => new LanguageSupport(StreamLanguage.define(mode));
const config = comment => stream({...properties, languageData: {commentTokens: {line: comment}}});

function makeTokens(line) {
  // Highlight.js emits escaped code with spans. Reading a detached template never runs user code.
  const template = document.createElement("template");
  template.innerHTML = highlight.highlight(line, {language: "makefile"}).value;
  const tokens = [];
  let end = 0;
  function collect(node, style) {
    if (node.nodeType === 3) {
      end += node.data.length;
      tokens.push({end, style});
      return;
    }
    const scope = node.className?.match(/hljs-([\w-]+)/)?.[1];
    const styles = {section: "heading", meta: "keyword", variable: "variableName",
      comment: "comment", string: "string", built_in: "keyword", literal: "atom"};
    for (const child of node.childNodes) collect(child, styles[scope] || style);
  }
  collect(template.content, null);
  return tokens;
}

const make = stream({
  startState: () => ({tokens: []}),
  token(input, state) {
    if (input.sol()) state.tokens = makeTokens(input.string);
    const token = state.tokens.find(part => part.end > input.pos);
    if (!token) { input.skipToEnd(); return null; }
    input.pos = token.end;
    return token.style;
  },
  languageData: {commentTokens: {line: "#"}}
});

export const plain = {name: "Plain Text", alias: ["plain text", "text", "txt"], load: async () => []};
const extra = [
  {name: "INI", extensions: ["ini"], support: config(";")},
  {name: "Environment Variables", alias: ["env", "dotenv"], filename: /^\.env(?:\..+)?$|\.env$/i, support: config("#")},
  {name: "Makefile", alias: ["make", "gnumake"], filename: /^(?:GNUmakefile|Makefile)$|\.mk$/i, support: make},
  {name: "Git Ignore", alias: ["gitignore"], filename: /^(?:\.gitignore|\.dockerignore|\.npmignore)$/i,
    support: stream({
      token(input) { const comment = input.peek() === "#"; input.skipToEnd(); return comment ? "comment" : "string"; },
      languageData: {commentTokens: {line: "#"}}
    })}
].map(options => LanguageDescription.of(options));
const catalog = [
  {name: "C", extensions: ["c", "h", "ino"], load: () => import("@codemirror/lang-cpp").then(m => m.cpp())},
  {name: "C++", alias: ["cpp"], extensions: ["cpp", "cc", "cxx", "hpp", "hh", "hxx"], load: () => import("@codemirror/lang-cpp").then(m => m.cpp())},
  {name: "CSS", extensions: ["css"], load: () => import("@codemirror/lang-css").then(m => m.css())},
  {name: "Go", extensions: ["go"], load: () => import("@codemirror/lang-go").then(m => m.go())},
  {name: "HTML", extensions: ["html", "htm"], load: () => import("@codemirror/lang-html").then(m => m.html())},
  {name: "Java", extensions: ["java"], load: () => import("@codemirror/lang-java").then(m => m.java())},
  {name: "JavaScript", alias: ["js", "node"], extensions: ["js", "mjs", "cjs"], load: () => import("@codemirror/lang-javascript").then(m => m.javascript())},
  {name: "JSX", extensions: ["jsx"], load: () => import("@codemirror/lang-javascript").then(m => m.javascript({jsx: true}))},
  {name: "JSON", extensions: ["json", "map"], load: () => import("@codemirror/lang-json").then(m => m.json())},
  {name: "JSON-LD", extensions: ["jsonld"], load: () => import("@codemirror/lang-json").then(m => m.json())},
  {name: "Markdown", alias: ["md"], extensions: ["md", "markdown", "mkd"],
    load: () => import("@codemirror/lang-markdown").then(m => m.markdown({codeLanguages: catalog}))},
  {name: "PHP", extensions: ["php", "phtml"], load: () => import("@codemirror/lang-php").then(m => m.php())},
  {name: "Python", alias: ["py"], extensions: ["py", "pyw", "pyi", "bzl"], load: () => import("@codemirror/lang-python").then(m => m.python())},
  {name: "Rust", alias: ["rs"], extensions: ["rs"], load: () => import("@codemirror/lang-rust").then(m => m.rust())},
  {name: "Sass", extensions: ["sass"], load: () => import("@codemirror/lang-sass").then(m => m.sass({indented: true}))},
  {name: "SCSS", extensions: ["scss"], load: () => import("@codemirror/lang-sass").then(m => m.sass())},
  {name: "SQL", extensions: ["sql"], load: () => import("@codemirror/lang-sql").then(m => m.sql())},
  {name: "TypeScript", alias: ["ts"], extensions: ["ts", "mts", "cts"], load: () => import("@codemirror/lang-javascript").then(m => m.javascript({typescript: true}))},
  {name: "TSX", extensions: ["tsx"], load: () => import("@codemirror/lang-javascript").then(m => m.javascript({jsx: true, typescript: true}))},
  {name: "Vue", extensions: ["vue"], load: () => import("@codemirror/lang-vue").then(m => m.vue())},
  {name: "XML", extensions: ["xml", "xhtml", "xsl", "xsd", "svg", "rss", "wsdl"], load: () => import("@codemirror/lang-xml").then(m => m.xml())},
  {name: "YAML", alias: ["yml"], extensions: ["yaml", "yml"], load: () => import("@codemirror/lang-yaml").then(m => m.yaml())},
  {name: "C#", alias: ["csharp"], extensions: ["cs"], load: () => import("@codemirror/legacy-modes/mode/clike").then(m => stream(m.csharp))},
  {name: "CMake", extensions: ["cmake"], filename: /^CMakeLists\.txt$/i, load: () => import("@codemirror/legacy-modes/mode/cmake").then(m => stream(m.cmake))},
  {name: "Dart", extensions: ["dart"], load: () => import("@codemirror/legacy-modes/mode/clike").then(m => stream(m.dart))},
  {name: "Diff", extensions: ["diff", "patch"], load: () => import("@codemirror/legacy-modes/mode/diff").then(m => stream(m.diff))},
  {name: "Dockerfile", alias: ["containerfile"], load: () => import("@codemirror/legacy-modes/mode/dockerfile").then(m => stream(m.dockerFile))},
  {name: "Groovy", extensions: ["groovy", "gradle"], filename: /^Jenkinsfile$/i, load: () => import("@codemirror/legacy-modes/mode/groovy").then(m => stream(m.groovy))},
  {name: "Haskell", extensions: ["hs", "lhs"], load: () => import("@codemirror/legacy-modes/mode/haskell").then(m => stream(m.haskell))},
  {name: "Kotlin", extensions: ["kt", "kts"], load: () => import("@codemirror/legacy-modes/mode/clike").then(m => stream(m.kotlin))},
  {name: "Lua", extensions: ["lua"], load: () => import("@codemirror/legacy-modes/mode/lua").then(m => stream(m.lua))},
  {name: "Nginx", filename: /nginx.*\.conf$/i, load: () => import("@codemirror/legacy-modes/mode/nginx").then(m => stream(m.nginx))},
  {name: "Perl", extensions: ["pl", "pm"], load: () => import("@codemirror/legacy-modes/mode/perl").then(m => stream(m.perl))},
  {name: "PowerShell", extensions: ["ps1", "psd1", "psm1"], load: () => import("@codemirror/legacy-modes/mode/powershell").then(m => stream(m.powerShell))},
  {name: "Properties", extensions: ["properties"], support: config("#")},
  {name: "Protocol Buffers", alias: ["protobuf"], extensions: ["proto"], load: () => import("@codemirror/legacy-modes/mode/protobuf").then(m => stream(m.protobuf))},
  {name: "R", extensions: ["r"], load: () => import("@codemirror/legacy-modes/mode/r").then(m => stream(m.r))},
  {name: "Ruby", alias: ["rb"], extensions: ["rb", "rake"], filename: /^(Gemfile|Rakefile)$/i, load: () => import("@codemirror/legacy-modes/mode/ruby").then(m => stream(m.ruby))},
  {name: "Scala", extensions: ["scala", "sbt"], load: () => import("@codemirror/legacy-modes/mode/clike").then(m => stream(m.scala))},
  {name: "Shell", alias: ["bash", "sh", "zsh", "fish"], extensions: ["sh", "bash", "ksh"], filename: /^PKGBUILD$/, load: () => import("@codemirror/legacy-modes/mode/shell").then(m => stream(m.shell))},
  {name: "Swift", extensions: ["swift"], load: () => import("@codemirror/legacy-modes/mode/swift").then(m => stream(m.swift))},
  {name: "TOML", extensions: ["toml"], load: () => import("@codemirror/legacy-modes/mode/toml").then(m => stream(m.toml))}
].map(options => LanguageDescription.of(options));
const byCatalogName = name => catalog.find(language => language.name === name);
const specialNames = [
  [/^(?:dockerfile|containerfile)(?:\..+)?$|\.(?:dockerfile|containerfile)$/i, "Dockerfile"],
  [/^\.(?:bashrc|bash_profile|bash_logout|zshrc|zprofile|profile)$|\.(?:zsh|fish)$/i, "Shell"]
];

export const choices = [plain, ...[...extra, ...catalog].sort((a, b) => a.name.localeCompare(b.name))];
export const languageNamed = name => choices.find(language => language.name === name);

const detectedNames = {
  bash: "Shell", css: "CSS", dockerfile: "Dockerfile", go: "Go", ini: "INI", javascript: "JavaScript",
  lua: "Lua", makefile: "Makefile", nginx: "Nginx", python: "Python", ruby: "Ruby", rust: "Rust",
  sql: "SQL", typescript: "TypeScript", xml: "XML", yaml: "YAML"
};

const contentHints = [
  [/^\s*<\/?(?:html|head|body|div|p|span|section|main|script|style|a)(?:\s|>|\/)/i, "HTML"],
  [/^\s*<([\w:.-]+)(?:\s[^<>]*)?\s*\/\s*>\s*$|^\s*<([\w:.-]+)(?:\s[^<>]*)?>[\s\S]*<\/\2>\s*$/, "XML"],
  [/^\s*(?:async\s+)?def\s+\w+\([^\n]*\)\s*(?:->[^\n]+)?\s*:/m, "Python"],
  [/^\s*FROM\s+\S+[^\n]*\n(?:[^\n]*\n)*\s*(?:RUN|COPY|CMD|WORKDIR|ENV)\s+\S/m, "Dockerfile"],
  [/^\s*(?:SELECT\s+[\s\S]+?\s+FROM\s+\w|CREATE\s+TABLE\s+\w+\s*\()/i, "SQL"],
  [/^\s*(?:[\w.-]+:\s.*\n){1,}[\t ]*[\w.-]+:(?:[\t ]|$)/, "YAML"],
  [/^\s*\[[\w.-]+\]\s*\n[\t ]*[\w.-]+\s*=\s*(?:["'\[]|true\b|false\b|[+-]?\d)/, "TOML"],
  [/^\s*\[[\w .-]+\]\s*\n[\t ]*\w[\w.-]*\s*=/, "INI"],
  [/^\s*(?:[A-Z_][A-Z_\d]*=[^\n]*\n)+[A-Z_][A-Z_\d]*=/, "Environment Variables"],
  [/^\s*#{1,6}\s+\S[\s\S]*(?:\n\s*[-*]\s+\S|\n\s*```|\n.*\[[^\]]+\]\([^)]+\))/, "Markdown"],
  [/^\s*(?:export\s+)?(?:interface\s+\w|type\s+\w+\s*=|(?:const|let)\s+\w+\s*:\s*\w+\s*=)/m, "TypeScript"],
  [/^\s*(?:(?:export\s+)?(?:const|let|var)\s+[$\w]+\s*=|(?:export\s+)?(?:async\s+)?function[\s*]+[$\w]+\s*\()/m, "JavaScript"]
];

export function filenameLanguage(path) {
  const name = path.split("/").pop();
  const special = specialNames.find(([rule]) => rule.test(name));
  return special ? byCatalogName(special[1]) :
    LanguageDescription.matchFilename([...extra, ...catalog], name) ||
    LanguageDescription.matchFilename([...extra, ...catalog], name.toLowerCase());
}

export function detectLanguage(path, text) {
  const named = filenameLanguage(path);
  if (named) return {language: named, source: "filename"};
  const first = text.split("\n", 1)[0].trim();
  const interpreter = first.match(/^#![^\n]*?(?:\/|\s)(python[\d.]*|pypy[\d.]*|(?:ba|da|z|k|fi|a)?sh|node(?:js)?|deno|bun|ruby|perl|php|lua[\d.]*)\b/i)?.[1]?.toLowerCase();
  const scripts = {node: "JavaScript", nodejs: "JavaScript", deno: "JavaScript", bun: "JavaScript",
    ruby: "Ruby", perl: "Perl", php: "PHP"};
  const hinted = interpreter ?
    (scripts[interpreter] || (interpreter.startsWith("lua") ? "Lua" : interpreter.endsWith("sh") ? "Shell" : "Python")) :
    /^<\?xml\s|^<!doctype\s+(?!html\b)/i.test(first) ? "XML" :
    /^<!doctype\s+html\b/i.test(first) ? "HTML" : null;
  if (hinted) return {language: languageNamed(hinted), source: "hint"};

  const sample = text.slice(0, 4096).trim();
  if (!sample) return {language: plain, source: "fallback"};
  const guessed = name => ({language: languageNamed(name), source: "content"});
  if (/^[{\[]/.test(sample)) {
    try { JSON.parse(text); return guessed("JSON"); } catch { /* Continue with other formats. */ }
  }
  const structural = contentHints.find(([pattern]) => pattern.test(sample));
  if (structural) return guessed(structural[1]);
  // Scores are heuristic. Require both a meaningful score and a clear lead over the runner-up.
  if (/[{}[\];<>=#$]|\b(?:import|return|then|endif)\b/.test(sample)) {
    const {language, relevance, secondBest} = highlight.highlightAuto(sample, Object.keys(detectors));
    if (language && relevance >= 7 && relevance >= (secondBest?.relevance || 0) + 2)
      return guessed(detectedNames[language]);
  }
  return {language: plain, source: "fallback"};
}
