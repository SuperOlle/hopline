"use strict";

// Runs device-key rotation in a real headless Chromium with real IndexedDB and
// browser-private vault files, using the generated Hopline page in browser preview.
const assert = require("node:assert/strict");
const test = require("node:test");
const http = require("node:http");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { findChrome, launch } = require("./cdp");

const root = path.join(__dirname, "..");
const password = "a long master password";

test("rotation through Workspace settings in Chromium keeps 12 connections, 1 identity and 1 snippet",
  { skip: !findChrome() && "Chromium is not installed", timeout: 180000 }, async () => {
    // The Tauri page outside Tauri: no adapter, so it runs as a plain browser page.
    const built = spawnSync("python3", ["-c", "import build_page, sys; sys.stdout.write(build_page.page_text())"],
      { cwd: path.join(root, "scripts"), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    assert.equal(built.status, 0, built.stderr);
    const html = built.stdout;
    const server = http.createServer((_, response) => {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + server.address().port + "/";
    let browser;
    try {
      browser = await launch();
      const page = await browser.open(url);
      const submitDialog = async (fields, waitClosed = true) => {
        await page.waitFor("document.getElementById('device-key-dialog').open");
        await page.evaluate(`(() => {
          for (const [id, value] of Object.entries(${JSON.stringify(fields)})) document.getElementById(id).value = value;
          document.getElementById('device-key-form').requestSubmit();
        })()`);
        if (waitClosed) await page.waitFor("!document.getElementById('device-key-dialog').open");
      };
      await submitDialog({ "master-new": password, "master-confirm": password });
      assert.equal(await page.evaluate("vaultReady"), true);
      await page.evaluate(`(async () => {
        const identity = { id: crypto.randomUUID(), name: "Admin", user: "root" };
        identity.credentials = await sealIdentity(identity.id, { password: "server password", key: "" });
        const scratch = Array.from({ length: 12 }, (_, i) => ({ id: crypto.randomUUID(), name: "Server " + i,
          host: "10.0.0." + i, port: 22, user: "", identityId: identity.id }));
        const repo = "someone/vault";
        const workspaces = { [repo]: { local: [], base: [], relayIdentities: [], baseIdentities: [], snippets: [], baseSnippets: [],
          accessToken: await sealDeviceSecret("github-token:" + repo, "github_pat_example"),
          relayVaultKey: await sealDeviceSecret("relay-vault:" + repo, "hopline-v1-" + "B".repeat(43)) } };
        await updateData({ ...data, workspaces, scratch, localIdentities: [identity],
          localSnippets: [{ id: crypto.randomUUID(), name: "Disk", script: "df -h" }] });
        await saveHostTrust("hopline-host-key-10.0.0.1:22", { fingerprint: "SHA256:example", algorithm: "ssh-ed25519" });
      })()`);
      const files = `(async () => {
        const names = [];
        const root = await navigator.storage.getDirectory();
        for await (const [folder, handle] of root.entries())
          if (handle.kind === "directory") for await (const [name] of handle.entries()) names.push(folder + "/" + name);
        return names.sort();
      })()`;
      const before = await page.evaluate(files);
      assert.equal(before.length, 14);
      const keyId = await page.evaluate("deviceProtection.keyId");

      // Wrong password: nothing changes.
      await page.evaluate("document.getElementById('rotate-device-key').click()");
      await submitDialog({ "master-current": "not the password" }, false);
      await page.waitFor("!document.getElementById('device-key-error').hidden");
      await page.evaluate("document.getElementById('device-key-cancel').click()");
      assert.equal(await page.evaluate("deviceProtection.keyId"), keyId);
      assert.deepEqual(await page.evaluate(files), before);

      await page.evaluate("document.getElementById('rotate-device-key').click()");
      await submitDialog({ "master-current": password });
      await page.waitFor("document.getElementById('device-key-rotation-status').textContent.includes('rotated')");
      assert.notEqual(await page.evaluate("deviceProtection.keyId"), keyId);
      const after = await page.evaluate(files);
      assert.equal(after.length, 14);
      assert.equal(after.filter(name => before.includes(name)).length, 0);
      assert.equal(await page.evaluate("localStorage.getItem('hopline-key-rotation')"), null);

      await page.navigate(url);
      await submitDialog({ "master-current": password });
      assert.equal(await page.evaluate("vaultReady"), true);
      const reopened = await page.evaluate(`(async () => {
        const state = data.workspaces["someone/vault"];
        return { connections: data.scratch.length, identities: data.localIdentities.length,
          snippets: data.localSnippets.length, identity: (await readIdentity(data.localIdentities[0])).password,
          token: await readDeviceSecret("github-token:someone/vault", state.accessToken),
          host: (await readHostTrust("hopline-host-key-10.0.0.1:22")).fingerprint };
      })()`);
      assert.deepEqual(reopened, { connections: 12, identities: 1, snippets: 1, identity: "server password",
        token: "github_pat_example", host: "SHA256:example" });
    } finally {
      if (browser) await browser.close();
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }
  });
