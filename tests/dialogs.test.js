"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

// WebKit titles script dialogs "JavaScript - tauri://localhost/", and on iOS a WKWebView may
// answer confirm() with "no" without asking. Hopline asks with its own <dialog> instead.
test("the page uses its own dialogs: no confirm(, alert( or prompt( outside vendor code", () => {
  const source = path.join(__dirname, "..", "src");
  const files = fs.readdirSync(source).filter(name => /\.(js|html)$/.test(name));
  assert.ok(files.includes("ui.js") && files.includes("index.html"));
  const found = [];
  for (const name of files) {
    fs.readFileSync(path.join(source, name), "utf8").split("\n").forEach((line, index) => {
      if (/(?<![\w$])(?:confirm|alert|prompt)\s*\(/.test(line)) found.push(name + ":" + (index + 1) + ": " + line.trim());
    });
  }
  assert.deepEqual(found, []);
});
