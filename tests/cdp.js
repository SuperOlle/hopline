"use strict";

// Minimal Chrome DevTools Protocol client for headless browser checks.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function findChrome() {
  const candidates = [process.env.HOPLINE_TEST_CHROME, "/usr/bin/chromium", "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome", "/opt/google/chrome/chrome"];
  const playwright = path.join(os.homedir(), ".cache/ms-playwright");
  if (fs.existsSync(playwright)) {
    for (const folder of fs.readdirSync(playwright).sort().reverse())
      if (folder.startsWith("chromium-")) candidates.push(path.join(playwright, folder, "chrome-linux64/chrome"));
  }
  return candidates.find(file => file && fs.existsSync(file));
}

async function launchOnce(executable, extraArgs, { profile: keptProfile, startTimeoutMs = 45000 } = {}) {
  // A given profile is used as is and kept; otherwise a throwaway one is made and removed.
  const profile = keptProfile || fs.mkdtempSync(path.join(os.tmpdir(), "hopline-cdp-"));
  const unixGroup = process.platform !== "win32";
  const child = spawn(executable, ["--headless=new", "--remote-debugging-port=0", "--user-data-dir=" + profile,
    "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--no-sandbox",
    "--disable-crash-reporter", "--disable-breakpad", ...extraArgs, "about:blank"],
  { stdio: ["ignore", "ignore", "pipe"], detached: unixGroup });
  const killProcessGroup = () => {
    if (unixGroup && child.pid) {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
    } else {
      try { child.kill("SIGKILL"); } catch {}
    }
  };
  let socket = null;
  let waiting = new Map();
  const cleanupHandles = () => {
    for (const { reject } of waiting.values()) reject(Error("Chrome DevTools connection closed"));
    waiting.clear();
    if (socket && socket.readyState < 2) {
      try { socket.close(); } catch {}
    }
    child.stderr?.removeAllListeners();
    child.stderr?.destroy();
    child.removeAllListeners();
    child.unref();
    if (!keptProfile) fs.rmSync(profile, { recursive: true, force: true });
  };
  let endpoint;
  let stderrText = "";
  try {
    endpoint = await new Promise((resolve, reject) => {
      const stderrTail = () => {
        const tail = stderrText.trim().slice(-1000);
        return tail ? "\nChrome stderr:\n" + tail : " (no stderr output)";
      };
      const timer = setTimeout(() => {
        reject(Error(`Chrome did not start within ${Math.round(startTimeoutMs / 1000)}s${stderrTail()}`));
      }, startTimeoutMs);
      child.stderr.on("data", chunk => {
        stderrText += chunk;
        if (stderrText.length > 32768) stderrText = stderrText.slice(-16384);
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderrText);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
      child.once("error", err => {
        clearTimeout(timer);
        reject(Error(`Chrome failed to spawn (${err.message})${stderrTail()}`));
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(Error(`Chrome exited (${code ?? signal})${stderrTail()}`));
      });
    });
    socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  } catch (error) {
    killProcessGroup();
    cleanupHandles();
    throw error;
  }
  let next = 0;
  const listeners = [];
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.id && waiting.has(message.id)) {
      const { resolve, reject } = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) reject(Error(message.error.message));
      else resolve(message.result);
    } else listeners.forEach(listener => listener(message));
  };
  socket.onclose = () => {
    for (const { reject } of waiting.values()) reject(Error("Chrome DevTools socket closed"));
    waiting.clear();
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    waiting.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  async function open(url) {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Page.enable", {}, sessionId);
    await send("Runtime.enable", {}, sessionId);
    const page = {
      async evaluate(expression, timeout = 120000) {
        const result = await send("Runtime.evaluate",
          { expression, awaitPromise: true, returnByValue: true, timeout }, sessionId);
        if (result.exceptionDetails)
          throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
        return result.result.value;
      },
      async navigate(target) {
        const loaded = new Promise(resolve => {
          const onMessage = message => {
            if (message.sessionId === sessionId && message.method === "Page.loadEventFired") {
              const idx = listeners.indexOf(onMessage);
              if (idx >= 0) listeners.splice(idx, 1);
              resolve();
            }
          };
          listeners.push(onMessage);
        });
        await send("Page.navigate", { url: target }, sessionId);
        await loaded;
      },
      async waitFor(expression, timeout = 60000) {
        const end = Date.now() + timeout;
        while (Date.now() < end) {
          if (await page.evaluate(expression).catch(() => false)) return;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw Error("Timed out waiting for " + expression);
      },
      async screenshot(file) {
        const { data } = await send("Page.captureScreenshot", { format: "png" }, sessionId);
        fs.writeFileSync(file, Buffer.from(data, "base64"));
      },
      send: (method, params = {}) => send(method, params, sessionId),
      close: () => send("Target.closeTarget", { targetId })
    };
    if (url) await page.navigate(url);
    return page;
  }
  return {
    open, send, version: () => send("Browser.getVersion"),
    async close() {
      // Ask Chrome to quit so it saves local storage; a hard kill can lose the latest writes.
      const exited = new Promise(resolve => child.exitCode !== null ? resolve() : child.once("exit", resolve));
      send("Browser.close").catch(() => {});
      const timer = setTimeout(killProcessGroup, 10000);
      await exited;
      clearTimeout(timer);
      // Kill any lingering helper (e.g. crashpad) in Chrome's process group and release the stderr
      // pipe so Node's event loop is never kept alive after the test passes.
      killProcessGroup();
      cleanupHandles();
    }
  };
}

async function launch(executable = findChrome(), extraArgs = [], options = {}) {
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await launchOnce(executable, extraArgs, options);
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
  throw lastError;
}

module.exports = { findChrome, launch };
