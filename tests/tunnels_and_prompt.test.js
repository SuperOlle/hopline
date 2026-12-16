"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const load = require("./load");

function makeDom() {
  const elements = new Map();
  const makeEl = (id = "") => {
    const listeners = new Map();
    const el = {
      id,
      hidden: false,
      open: false,
      disabled: false,
      value: "",
      textContent: "",
      dataset: {},
      style: { setProperty() {} },
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      setAttribute() {},
      removeAttribute() {},
      toggleAttribute() {},
      append() {},
      replaceChildren() {},
      querySelector: () => makeEl(),
      querySelectorAll: () => [],
      focus() {},
      showModal() { this.open = true; },
      close() {
        if (!this.open) return;
        this.open = false;
        for (const fn of [...(listeners.get("close") || [])]) fn();
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      }
    };
    if (id) elements.set(id, el);
    return el;
  };
  const $ = id => elements.get(id) || makeEl(id);
  const document = {
    body: makeEl("body"),
    documentElement: makeEl("html"),
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    createTextNode: text => ({ text })
  };
  const window = {
    innerHeight: 900,
    innerWidth: 1400,
    addEventListener() {},
    requestAnimationFrame: fn => setTimeout(fn, 0)
  };
  return { $, document, window, makeEl };
}

test("startTunnels keeps starting=true while forwards settle and always records a non-empty error on failure", async () => {
  const { $, document, window } = makeDom();
  let resolveSecond;
  const secondInFlight = new Promise(resolve => { resolveSecond = resolve; });
  let calls = 0;

  const platform = {
    capabilities: { sshNative: true, keyboard: false, fullPageEditor: false },
    sshConnect: async () => ({ id: 42, hops: [] }),
    sshClose: async () => {},
    forwards: async () => [],
    forwardStart: async (_conn, localPort) => {
      calls++;
      if (calls === 1) return 101;
      if (calls === 2) {
        await secondInFlight;
        throw "Port " + localPort + " on this device is already in use.";
      }
      if (calls === 3) throw new Error("");
      return null;
    }
  };

  const api = load(["connections.js", "terminal_suggestions.js", "sessions.js"],
    "({ startTunnels, tunnels, connectionTunnelState, stopTunnels })", {
      $, document, window, platform, setTimeout, clearTimeout,
      navigator: { maxTouchPoints: 0, userAgent: "" },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      read: (_k, fb) => fb,
      save() {},
      data: { repo: "", scratch: [], workspaces: {} },
      all: () => [],
      allIdentities: () => [],
      allSnippets: () => [],
      copyDestinations: () => [],
      identityFor: () => null,
      userFor: row => row.user || "ops",
      readIdentity: async () => ({}),
      readHostTrust: async () => ({ fingerprint: "SHA256:ok", algorithm: "ssh-ed25519" }),
      saveHostTrust: async () => {},
      signal() {},
      render() {},
      action: (text, _cls, onclick) => ({ text, onclick, setAttribute() {}, addEventListener() {}, append() {} }),
      node: (_tag, _cls, text = "") => ({ text, append() {}, setAttribute() {}, querySelector: () => null }),
      icon() {},
      HoplineCodeEditor: { CodeEditor: class { setReadOnly() {} } }
    });

  const row = {
    id: "conn-1",
    name: "Direct",
    host: "127.0.0.1",
    port: 2222,
    user: "ops",
    forwards: [
      { localPort: 50001, remoteHost: "localhost", remotePort: 80 },
      { localPort: 50002, remoteHost: "127.0.0.1", remotePort: 80 },
      { localPort: 50003, remoteHost: "127.0.0.1", remotePort: 80 },
      { localPort: 50004, remoteHost: "127.0.0.1", remotePort: 80 }
    ]
  };

  try {
    const startingPromise = api.startTunnels(row, "");
    // Wait until forward 2 is in flight (forwards.length === 2, id === null, error === "").
    for (let i = 0; i < 100 && (api.tunnels.get(row.id)?.forwards.length || 0) < 2; i++) {
      await new Promise(r => setTimeout(r, 10));
    }
    const mid = api.tunnels.get(row.id);
    assert.equal(mid.starting, true, "entry.starting must remain true while forward 2 is in flight");
    assert.equal(api.connectionTunnelState(row.id).state, "starting");

    // Finish forward 2 (raw string error), forward 3 (empty Error), forward 4 (falsy id).
    resolveSecond();
    await startingPromise;

    const done = api.tunnels.get(row.id);
    assert.equal(done.starting, false, "entry.starting must become false after all forwards settle");
    assert.equal(done.forwards.length, 4);
    assert.equal(done.forwards[0].id, 101);
    assert.equal(done.forwards[0].error, "");
    assert.equal(done.forwards[1].id, null);
    assert.match(done.forwards[1].error, /^Port 50002 on this device is already in use\./);
    assert.equal(done.forwards[2].id, null);
    assert.equal(done.forwards[2].error, "Could not start this tunnel.");
    assert.equal(done.forwards[3].id, null);
    assert.equal(done.forwards[3].error, "Could not start this tunnel.");
  } finally {
    resolveSecond();
    $("tunnels-dialog").close();
    await api.stopTunnels(row.id, true);
  }
});

test("closing #ssh-prompt directly settles connectionPrompt without wedging subsequent prompts", async () => {
  const { $, document, window } = makeDom();
  const platform = { capabilities: { sshNative: true, keyboard: false, fullPageEditor: false } };

  const api = load(["connections.js", "terminal_suggestions.js", "sessions.js"],
    "({ connectionPrompt })", {
      $, document, window, platform, setTimeout, clearTimeout,
      navigator: { maxTouchPoints: 0, userAgent: "" },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      read: (_k, fb) => fb,
      save() {},
      data: { repo: "", scratch: [], workspaces: {} },
      all: () => [],
      allIdentities: () => [],
      allSnippets: () => [],
      copyDestinations: () => [],
      identityFor: () => null,
      userFor: () => "ops",
      signal() {},
      render() {},
      action: () => ({ setAttribute() {}, addEventListener() {}, append() {} }),
      node: () => ({ append() {}, setAttribute() {}, querySelector: () => null }),
      icon() {},
      HoplineCodeEditor: { CodeEditor: class { setReadOnly() {} } }
    });

  const first = api.connectionPrompt({ closed: false }, { title: "Unlock SSH key", label: "Passphrase", secret: true });
  const firstResult = first.then(() => ({ ok: true }), err => ({ ok: false, message: err.message }));
  // Wait a microtask for showConnectionPrompt to open the dialog.
  await new Promise(r => setTimeout(r, 10));
  assert.equal($("ssh-prompt").open, true);

  // Programmatic dialog.close() (e.g. cleanup after a failed step) must reject the first prompt
  // cleanly instead of leaving lastConnectionPrompt pending forever.
  $("ssh-prompt").close();
  const settledFirst = await firstResult;
  assert.equal(settledFirst.ok, false);
  assert.match(settledFirst.message, /canceled/i);

  // A subsequent prompt must open immediately and resolve on form submit.
  const second = api.connectionPrompt({ closed: false }, { title: "Unlock SSH key", label: "Passphrase", secret: true });
  await new Promise(r => setTimeout(r, 10));
  assert.equal($("ssh-prompt").open, true);
  $("ssh-prompt-value").value = "secret-pass";
  $("ssh-prompt-form").onsubmit({ preventDefault() {} });
  const result = await second;
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { value: "secret-pass" });
});
