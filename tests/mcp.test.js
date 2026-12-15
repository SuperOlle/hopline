"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const load = require("./load");

// HTTP checks (token, Host, Origin, size) live in the Tauri shell: tauri/src/mcp.rs and
// tests/test_mcp.py. This is the page's side: the JSON-RPC answer to what passes them.
test("MCP answers tools/list with the connection tools", async () => {
  const receiveMcp = load(["mcp.js"], "receiveMcp");
  const doc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const [status, response] = await receiveMcp(doc, { port: 8765, token: "fake-unit-test-token" });
  assert.equal(status, 200);
  assert.equal(response.id, 1);
  assert.ok(response.result.tools.some(tool => tool.name === "edit_connection" && tool.inputSchema.properties.jumpHostId));
  // One sync tool, with the same rules as the app; pushing alone is not offered.
  const names = response.result.tools.map(tool => tool.name);
  assert.ok(names.includes("sync"));
  assert.ok(!names.includes("push_to_github") && !names.includes("pull_from_github"));
  const sync = response.result.tools.find(tool => tool.name === "sync");
  assert.deepEqual(Object.keys(sync.inputSchema.properties).sort(), ["includeLinkedDeviceIdentities", "repository"]);
});
