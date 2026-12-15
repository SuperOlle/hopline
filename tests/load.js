"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function load(files, expression, globals = {}) {
  const elements = new Map();
  const context = vm.createContext({
    crypto: globalThis.crypto, TextEncoder, TextDecoder, Uint8Array, URL, atob, btoa,
    setTimeout, performance, window: {}, platform: { capabilities: {} },
    $: id => {
      if (!elements.has(id)) elements.set(id, { addEventListener() {} });
      return elements.get(id);
    },
    read: (_, fallback) => fallback,
    ...globals,
  });
  const source = files.map(file => fs.readFileSync(path.join(__dirname, "../src", file), "utf8"));
  return vm.runInContext([...source, expression].join("\n"), context);
}

module.exports = load;
