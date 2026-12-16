// End-to-end driver for the Tauri build (tests/test_tauri.py). The test prepends
// `const E2E = {...}` and the shell (built with the `e2e` feature) runs this file as an
// initialization script on every page load. Steps run in order; the next step is kept in
// sessionStorage so a lock (which reloads the page) carries on where it left off.
// Each step prints a JSON line through e2e_report; the test reads them as they come.
(() => {
  if (window.top !== window) return;
  const invoke = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args);
  const report = value => invoke("e2e_report", { text: JSON.stringify(value) });
  const exit = code => invoke("e2e_exit", { code });
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const el = id => document.getElementById(id);
  const stepKey = "e2e-step-" + E2E.phase;
  // Hopline's own confirmation dialog, answered as a person would: the test records each
  // question with where the focus was, and accepts it (or cancels it when asked to).
  const confirmed = [];
  let cancelNextConfirmation = false;
  setInterval(() => {
    const dialog = el("confirm-dialog");
    if (!dialog?.open || dialog.dataset.e2e) return;
    dialog.dataset.e2e = "answered";
    confirmed.push({ title: el("confirm-title").textContent, object: el("confirm-object").textContent,
      focus: document.activeElement?.id, action: el("confirm-accept").className });
    if (cancelNextConfirmation) {
      cancelNextConfirmation = false;
      // Escape fires "cancel" on a modal dialog; Hopline treats it as Cancel.
      dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    } else el("confirm-accept").click();
    setTimeout(() => { delete dialog.dataset.e2e; }, 300);
  }, 100);

  async function until(check, label, timeout = 30000) {
    const end = Date.now() + timeout;
    let last;
    while (Date.now() < end) {
      try {
        const value = await check();
        if (value) return value;
      } catch (error) { last = error; }
      await sleep(100);
    }
    throw Error("Timed out waiting for " + label + (last ? " (" + last.message + ")" : ""));
  }
  function check(condition, message) {
    if (!condition) throw Error(message);
  }
  function setValue(id, value) {
    const field = el(id);
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
  }
  const visible = id => !el(id).hidden;

  // Host-key and passphrase questions from SSH sessions, answered as a person would.
  const prompts = [];
  setInterval(() => {
    const dialog = el("ssh-prompt");
    if (!dialog?.open || dialog.dataset.e2e === "answered") return;
    const title = el("ssh-prompt-title").textContent;
    const description = el("ssh-prompt-description").textContent;
    let answer;
    if (title.startsWith("Verify server identity")) answer = "";
    else if (title.startsWith("Unlock SSH key")) answer = E2E.passphrase;
    else {
      prompts.push({ title, unexpected: true });
      el("ssh-prompt-cancel").click();
      return;
    }
    prompts.push({ title, description });
    dialog.dataset.e2e = "answered";
    el("ssh-prompt-value").value = answer;
    el("ssh-prompt-form").requestSubmit();
    setTimeout(() => { delete dialog.dataset.e2e; }, 300);
  }, 100);

  function screenText(session) {
    const buffer = session?.terminal?.buffer?.active;
    if (!buffer) return "";
    const lines = [];
    for (let i = 0; i < buffer.length; i++) lines.push(buffer.getLine(i).translateToString(true));
    return lines.join("\n");
  }
  function terminalTail(session, maxLines = 15) {
    if (!session) return [];
    const lines = screenText(session).split("\n").map(line => line.trimEnd()).filter(Boolean);
    return lines.slice(-maxLines);
  }
  function openPromptInfo() {
    const sshPrompt = el("ssh-prompt");
    if (sshPrompt?.open) {
      return {
        dialog: "ssh-prompt",
        title: el("ssh-prompt-title")?.textContent?.trim() || "",
        description: el("ssh-prompt-description")?.textContent?.trim() || "",
        label: el("ssh-prompt-field-label")?.textContent?.trim() || ""
      };
    }
    const confirmDialog = el("confirm-dialog");
    if (confirmDialog?.open) {
      return {
        dialog: "confirm-dialog",
        title: el("confirm-title")?.textContent?.trim() || "",
        object: el("confirm-object")?.textContent?.trim() || ""
      };
    }
    return null;
  }
  function sessionDebug(session) {
    if (!session) return null;
    return {
      label: session.label,
      connection: session.row?.name || "",
      identityId: session.row?.identityId || "",
      user: session.user || "",
      ready: Boolean(session.ready),
      ended: Boolean(session.ended),
      status: session.status || "",
      statusKind: session.statusKind || "",
      hops: session.hops
    };
  }
  function hasShellPrompt(session) {
    const tail = terminalTail(session, 5);
    return tail.length > 0 && /[$#%❯➜>]$/.test(tail.at(-1));
  }
  function terminalFailure(message, session, extra = {}) {
    const prompt = openPromptInfo();
    const tail = terminalTail(session);
    const failure = Error(
      message +
      (prompt ? " [open prompt: " + prompt.title + "]" : "") +
      " [terminal tail: " + JSON.stringify(tail) + "]"
    );
    failure.detail = { ...extra, session: sessionDebug(session), openPrompt: prompt, terminalTail: tail };
    return failure;
  }
  const connection = (name, repo = "") => all(repo).find(row => row.name === name);

  async function openSsh(name, mode = "ssh") {
    const before = prompts.length;
    const row = connection(name);
    check(row, "No saved connection " + name);
    startTerminal(mode, row);
    const session = terminalSession;
    let readyOutcome;
    try {
      readyOutcome = await until(() => {
        if (session.ended || session.statusKind === "error") return { ok: false, error: session.status || "SSH session ended." };
        return session.ready ? { ok: true } : false;
      }, "the " + name + " terminal", 45000);
    } catch (error) {
      throw terminalFailure(error.message, session);
    }
    if (!readyOutcome.ok) throw terminalFailure(readyOutcome.error, session);
    if (mode === "ssh") {
      // Wait for the remote shell's first prompt before typing so slow PTY/readline startup
      // (notably bash under WSL 1 sshd on Windows) cannot eat early input or collide with output.
      let promptOutcome;
      try {
        promptOutcome = await until(() => {
          if (session.statusKind === "error") return { ok: false, error: session.status || "SSH session error." };
          if (session.ended) return { ok: false, error: "terminal ended before shell prompt" };
          return hasShellPrompt(session) ? { ok: true } : false;
        }, "the " + name + " shell prompt", 45000);
      } catch (error) {
        throw terminalFailure(error.message, session);
      }
      if (!promptOutcome.ok) throw terminalFailure(promptOutcome.error, session);
      await sleep(100);
    }
    return { session, prompts: prompts.slice(before) };
  }

  async function runCommand(session, command, expected, timeout = 30000) {
    session.write(command + "\r");
    let outcome;
    try {
      outcome = await until(() => {
        if (screenText(session).split("\n").some(line => line.trim() === expected)) return { ok: true };
        if (session.statusKind === "error") return { ok: false, error: session.status || "Terminal error." };
        if (session.ended) return { ok: false, error: "terminal ended before output " + expected };
        return false;
      }, "output " + expected, timeout);
    } catch (error) {
      throw terminalFailure(error.message, session, { command, expected });
    }
    if (!outcome.ok) throw terminalFailure(outcome.error, session, { command, expected });
  }

  // Wide and narrow letters: a run only fits its cells if the drawn font is the measured one.
  const measureRun = "MMMMMMMMMMiiiiiiiiii0123456789WWWWWWWWWW";

  // Compares xterm's measured cell width with how the row's text is really drawn:
  // `rendered` is the run's on-screen width per character in the terminal row, `glyph` is
  // the same text's natural advance in the row's computed font without xterm's spacing.
  function terminalMetrics(session, run = measureRun) {
    const element = session.terminal.element;
    const cell = element.querySelector(".xterm-screen").getBoundingClientRect().width / session.terminal.cols;
    const row = [...element.querySelectorAll(".xterm-rows > div")].findLast(div => div.textContent.includes(run));
    check(row, "The measuring text is not on screen.");
    const nodes = [];
    for (let walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT), node; (node = walker.nextNode());)
      nodes.push(node);
    const text = nodes.map(node => node.data).join("");
    const at = offset => {
      for (const node of nodes) {
        if (offset <= node.data.length) return [node, offset];
        offset -= node.data.length;
      }
      return [nodes.at(-1), nodes.at(-1).data.length];
    };
    const start = text.lastIndexOf(run);
    const range = document.createRange();
    range.setStart(...at(start));
    range.setEnd(...at(start + run.length));
    const rendered = range.getBoundingClientRect().width / run.length;
    const style = getComputedStyle(at(start)[0].parentElement);
    const probe = document.createElement("span");
    probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre;letter-spacing:0;font-kerning:none";
    for (const property of ["fontFamily", "fontSize", "fontWeight", "fontStyle"]) probe.style[property] = style[property];
    probe.textContent = run;
    document.body.append(probe);
    const glyph = probe.getBoundingClientRect().width / run.length;
    probe.remove();
    const round = value => Math.round(value * 1000) / 1000;
    return { cell: round(cell), rendered: round(rendered), glyph: round(glyph), font: style.fontFamily,
      option: session.terminal.options.fontFamily, devicePixelRatio, cols: session.terminal.cols };
  }

  function checkTerminalMetrics(metrics) {
    check(Math.abs(metrics.glyph - metrics.cell) <= 1,
      "Terminal cells are " + metrics.cell + " px but the font draws " + metrics.glyph + " px per character.");
    check(Math.abs(metrics.rendered - metrics.cell) * measureRun.length <= 1,
      "The row draws " + metrics.rendered + " px per character in " + metrics.cell + " px cells.");
  }

  function closeTerminals() {
    while (terminalSessions.length) {
      selectTerminal(terminalSessions[0]);
      endTerminal();
    }
  }

  async function submitDeviceKey(fields, waitClosed = true) {
    await until(() => el("device-key-dialog").open, "the device key dialog");
    for (const [id, value] of Object.entries(fields)) el(id).value = value;
    el("device-key-form").requestSubmit();
    if (waitClosed) await until(() => !el("device-key-dialog").open, "the device key dialog to close", 60000);
  }

  async function unlock() {
    await until(() => el("device-key-dialog").open && el("device-key-dialog-title").textContent === "Unlock Hopline",
      "the unlock dialog");
    await submitDeviceKey({ "master-current": "not the password" }, false);
    await until(() => visible("device-key-error"), "the wrong-password error");
    const wrong = el("device-key-error").textContent;
    await submitDeviceKey({ "master-current": E2E.masterPassword });
    check(await vaultReady, "The vault did not open after unlocking.");
    return wrong;
  }

  async function openSettings(section) {
    if (!el("workspace-tools").open) el("workspace-settings").click();
    await until(() => el("workspace-tools").open, "Workspace settings");
    if (section) {
      const tab = document.querySelector('[data-settings-tab="' + section + '"]');
      if (tab) tab.click();
    }
  }

  async function chooseDocument(path) {
    await invoke("e2e_document", { path });
  }

  // Waits for the test to do something outside the app (MCP calls, restarting sshd).
  async function hostStep(name, details = {}) {
    await report({ wait: name, ...details });
    const flag = E2E.flags + "/" + name;
    await until(async () => {
      try { return Boolean(await platform.fileInfo(flag)); } catch { return false; }
    }, "the test to finish " + name, 120000);
    const stream = await platform.openFile(flag);
    let text = "";
    for (let bytes; (bytes = await stream.read()) !== null;) text += new TextDecoder().decode(bytes);
    await stream.close();
    return text ? JSON.parse(text) : {};
  }

  // GitHub is the stand-in from tests/github_stand_in.js (prepended by the test), offline
  // unless the phase says otherwise, so a sync on start never reaches the real GitHub.
  const githubServer = fakeGithub(E2E.repository, E2E.githubToken,
    { ...(E2E.github || {}), online: Boolean(E2E.githubOnline) });
  const repo = E2E.repository;

  // Waits until the vault has synced and nothing waits to be sent.
  async function settled(label, timeout = 60000) {
    await until(() => !syncRunning && !queuedSyncs.size && !syncApplying && !waitingChanges(repo) &&
      /^Synced/.test(syncStatusFor(repo)), label, timeout);
  }
  async function remoteVault(vaultKey) {
    return github(repo, E2E.githubToken).snapshot("main", await importRelayVaultKey(vaultKey));
  }
  // Another device writing to GitHub, straight through the GitHub client.
  async function otherDevice(vaultKey, change) {
    const key = await importRelayVaultKey(vaultKey);
    const remote = github(repo, E2E.githubToken);
    const snap = await remote.snapshot("main", key);
    const before = { connections: snap.mobile, identities: snap.relayIdentities, snippets: snap.snippets };
    await remote.push("main", change(before), before, key, async () => {});
  }
  async function editConnection(name, change) {
    const row = connection(name, repo);
    check(row, "No connection " + name);
    await saveConnection({ ...row, ...change }, row, repo);
  }
  const summary = () => all(repo).map(({ name, host, user, port }) => ({ name, host, user, port }))
    .sort((a, b) => a.name < b.name ? -1 : 1);
  // The setup wizard: repository, token, then a new vault key or the one from another device.
  async function setupVault(deviceLabel, pastedKey) {
    await openSettings("device");
    setValue("device-name", deviceLabel);
    el("workspace-close").click();
    check(deviceName() === deviceLabel, "The device name was not saved.");
    page("sync");
    if (!setupStep) el("add-repository").click();
    await until(() => setupStep === 1, "the repository step");
    setValue("repository", repo);
    el("sync-form").requestSubmit();
    await until(() => setupStep === 2, "the token step");
    setValue("token", E2E.githubToken);
    el("sync-form").requestSubmit();
    await until(() => setupStep === 3, "the vault key step");
    if (pastedKey) setValue("hopline-key", pastedKey);
    else {
      el("create-hopline-key").click();
      await until(() => el("hopline-key").value.startsWith("hopline-v1-"), "a new vault key");
    }
    const vaultKey = el("hopline-key").value;
    check(el("setup-next").textContent === "Connect and sync", "The last setup step says " + el("setup-next").textContent);
    el("sync-form").requestSubmit();
    await until(() => data.repo === repo && !busy && /^Synced/.test(el("sync-status").textContent), "the first sync", 90000);
    return { vaultKey, status: el("sync-status").textContent };
  }

  // The key exchange the test server offers Hopline: mlkem768x25519-sha256 from OpenSSH 9.9 on.
  const kex = E2E.kex || "mlkem768x25519-sha256";
  // The web engine, for screenshot names: WebKitGTK on Linux, WebView2 on Windows.
  const engine = E2E.windows ? "webview2" : "webkitgtk";

  // docs/history/webcrypto-probe.html, run in Hopline's own page when the test prepends it as
  // `webcryptoProbe` (the Windows e2e does). The vault, backups and the device key need
  // AES-GCM, PBKDF2 and SHA-256 from WebCrypto; SSH runs in Rust and needs none of it.
  const probeSteps = typeof webcryptoProbe === "function" ? [
    ["WebCrypto probe in " + engine, async () => {
      const results = await webcryptoProbe();
      await report({ webcrypto: results });
      const required = ["AES-GCM 256 encrypt/decrypt (+AAD)", "PBKDF2 SHA-256 (RFC 7914 vector)", "SHA-256 digest",
        "crypto.getRandomValues / randomUUID"];
      for (const name of required) {
        const row = results.checks.find(item => item.name === name);
        check(row?.ok, name + ": " + (row ? row.detail : "not run"));
      }
      check(results.secureContext, "The page is not a secure context.");
      return { passed: results.checks.filter(item => item.ok).length, of: results.checks.length };
    }]
  ] : [];

  // ---------------------------------------------------------------------------------
  const phases = {
    // Fresh device: skip setup, create entries through the editors, export a backup.
    seed: [
      ...probeSteps,
      ["first run shows setup", async () => {
        check(await vaultReady, "The vault did not open.");
        check(setupStep === 1 && !el("sync").hidden, "Setup is not shown on first run.");
        check(visible("setup-import-backup"), "Setup does not offer a backup import.");
        check(deviceProtection.protection === "platform", "The device key is not protected by the keyring.");
        const storeLabel = E2E.windows ? "Windows Credential Manager" : "System keyring";
        check(platform.secureStore.label === storeLabel, "Unexpected secure store label " + platform.secureStore.label);
        el("setup-skip").click();
        await until(() => !el("connections").hidden, "the connections page");
        return { protection: deviceProtection.protection };
      }],
      ["identity create, edit and delete", async () => {
        page("identities");
        // The native core checks a pasted key before it is saved.
        el("new-identity").click();
        await until(() => el("identity-editor").open, "the identity editor");
        setValue("identity-name", "Wrong key");
        setValue("identity-key", E2E.userKey.split("\n").slice(0, 3).join("\n"));
        el("identity-form").requestSubmit();
        await until(() => /Paste an OpenSSH private key/.test(el("identity-status").textContent), "the key check error");
        el("identity-key").value = E2E.userKey.replace(/AAAA/g, "AAAB");
        el("identity-form").requestSubmit();
        await until(() => /This OpenSSH key is invalid/.test(el("identity-status").textContent), "the damaged key error");
        el("identity-close").click();
        await until(() => !el("identity-editor").open, "the identity editor to close");
        for (const [name, key] of [["Tester", E2E.userKey], ["Temporary", ""]]) {
          el("new-identity").click();
          await until(() => el("identity-editor").open, "the identity editor");
          setValue("identity-name", name);
          setValue("identity-user", E2E.user);
          setValue("identity-key", key);
          el("identity-form").requestSubmit();
          await until(() => !el("identity-editor").open, "the identity to save");
        }
        editIdentity(allIdentities().find(row => row.name === "Tester"));
        await until(() => !el("identity-save").disabled && el("identity-key").value.includes("OPENSSH"), "saved credentials");
        setValue("identity-name", "Tester key");
        el("identity-form").requestSubmit();
        await until(() => !el("identity-editor").open, "the identity edit");
        editIdentity(allIdentities().find(row => row.name === "Temporary"));
        cancelNextConfirmation = true;
        el("identity-delete").click();
        await until(() => confirmed.length && !el("confirm-dialog").open, "the cancelled delete");
        const asked = confirmed.at(-1);
        check(asked.title === "Delete identity?" && asked.object === "Temporary", "Delete question: " + JSON.stringify(asked));
        check(asked.focus === "confirm-cancel" && asked.action === "danger", "Delete dialog focus: " + JSON.stringify(asked));
        check(el("identity-editor").open && allIdentities().some(row => row.name === "Temporary"), "Cancel deleted the identity");
        el("identity-delete").click();
        await until(() => !el("identity-editor").open, "the identity delete");
        const names = allIdentities().map(row => row.name);
        check(JSON.stringify(names) === '["Tester key"]', "Identities: " + names);
        return { identities: names };
      }],
      ["connection create, edit and delete", async () => {
        page("connections");
        const identity = allIdentities()[0].id;
        const save = async (fields, row) => {
          if (row) edit(row); else el("new").click();
          await until(() => el("editor").open, "the connection editor");
          for (const [id, value] of Object.entries(fields)) {
            if (id !== "jumps") { setValue(id, value); continue; }
            // The ordered jump-host list: one row per jump host, nearest first.
            for (const jump of value) {
              el("connection-jump-add").click();
              setValue("connection-jump-" + el("connection-jump-list").children.length, jump);
            }
          }
          el("profile-form").requestSubmit();
          await until(() => !el("editor").open, "the connection to save");
        };
        await save({ name: "Direct", host: "127.0.0.1", port: E2E.sshPort, user: "", "connection-identity": identity });
        await save({ name: "Via jump", host: "127.0.0.1", port: E2E.sshPort, "connection-identity": identity,
          jumps: [connection("Direct").id] });
        await save({ name: "Scratch", host: "scratch.invalid", port: 2200 });
        await save({ name: "Scratch renamed" }, connection("Scratch"));
        edit(connection("Scratch renamed"));
        el("remove").click();
        el("remove").click();
        await until(() => !el("editor").open, "the connection delete");
        const names = all().map(row => row.name);
        check(JSON.stringify(names) === '["Direct","Via jump"]', "Connections: " + names);
        check(connection("Via jump").jumpHostId === connection("Direct").id, "The jump host was not saved.");
        return { connections: names };
      }],
      ["snippet create", async () => {
        page("snippets");
        el("new-snippet").click();
        await until(() => el("snippet-editor").open, "the snippet editor");
        el("snippet-form").elements.title.value = E2E.snippetTitle;
        el("snippet-form").elements.script.value = E2E.snippetScript;
        el("snippet-form").requestSubmit();
        await until(() => !el("snippet-editor").open, "the snippet to save");
        check(allSnippets("").length === 1, "The snippet was not saved.");
        return { snippets: allSnippets("").map(row => row.name) };
      }],
      ["backup export", async () => {
        await openSettings("device");
        el("backup-vault").value = "";
        el("backup-password").value = E2E.backupPassphrase;
        await chooseDocument(E2E.exportPath);
        el("backup-form").requestSubmit();
        await until(() => /Encrypted backup exported/.test(el("backup-status").textContent), "the backup export", 60000);
        el("workspace-close").click();
        return { status: el("backup-status").textContent || "exported" };
      }]
    ],

    // A second fresh device restores the backup from the setup wizard and uses it.
    main: [
      ["first-run import from a backup file", async () => {
        check(await vaultReady, "The vault did not open.");
        check(setupStep === 1, "Setup is not shown on first run.");
        await chooseDocument(E2E.backupPath);
        el("setup-import-backup").click();
        await until(() => el("backup-import-dialog").open, "the backup passphrase dialog");
        el("backup-import-password").value = E2E.backupPassphrase;
        el("backup-import-form").requestSubmit();
        await until(() => setupStep === 0 && !el("connections").hidden, "the import to finish", 60000);
        const message = el("toast").textContent;
        check(/Imported 2 connections, 1 identities, and 1 snippets/.test(message), "Import said: " + message);
        check(all().length === 2 && allIdentities().length === 1 && allSnippets("").length === 1, "Imported data is incomplete.");
        check(connection("Via jump").jumpHostId === connection("Direct").id, "The jump link was not restored.");
        return { message, protection: deviceProtection.protection };
      }],
      ["SSH terminal with a passphrase key, host trust and snippets", async () => {
        const { session, prompts: asked } = await openSsh("Direct");
        const verify = asked.find(prompt => prompt.title.startsWith("Verify"));
        check(verify && verify.description.includes(E2E.fingerprint), "The host fingerprint was not shown.");
        check(asked.some(prompt => prompt.title.startsWith("Unlock SSH key")), "The key passphrase was not asked.");
        await runCommand(session, "echo hop-$((6*7))", "hop-42");
        // The native engine connected, with the hybrid post-quantum key exchange.
        check(session.native && session.hops?.length === 1, "The native SSH engine was not used.");
        check(session.hops[0].kex === kex, "Key exchange: " + session.hops[0].kex);
        check(session.hops[0].fingerprint === E2E.fingerprint, "Fingerprint: " + session.hops[0].fingerprint);

        // Regression: under WebKitGTK (and WebView2) the cell width must match the drawn glyphs.
        await runCommand(session, "echo " + measureRun, measureRun);
        await sleep(300);
        const font = terminalMetrics(session);
        const css = getComputedStyle(session.terminal.element).fontFamily;
        const plain = text => text.replace(/["'\s]/g, "");
        check(font.option === terminalFontFamily && plain(css) === plain(terminalFontFamily),
          "Terminal font option " + font.option + " and CSS " + css + " differ.");
        checkTerminalMetrics(font);
        await hostStep("terminal-screenshot", { name: "terminal-" + engine + ".png" });
        // xterm's old default stack, for the record, then re-measure back to Hopline's stack.
        session.terminal.options.fontFamily = "courier-new, courier, monospace";
        await sleep(300);
        const defaultFont = terminalMetrics(session);
        await hostStep("terminal-screenshot-default-font", { name: "terminal-" + engine + "-xterm-default-font.png" });
        session.remeasureFont();
        await sleep(300);
        const restored = terminalMetrics(session);
        checkTerminalMetrics(restored);

        // Desktop footer: single fixed row with touch keys hidden by default; typing so
        // suggestions appear and disappear must not change terminal height or send a PTY resize.
        check(el("terminal-keys").hidden, "Touch key row should be hidden on desktop by default.");
        check(!el("terminal-footer").classList.contains("with-keys"), "Desktop footer should use one row by default.");
        check(!el("terminal-suggestions").hidden && el("terminal-suggestions").hasAttribute("data-empty"),
          "Suggestions row should keep its fixed height while empty.");
        const heightBefore = session.terminal.element.getBoundingClientRect().height;
        const footerBefore = el("terminal-footer").getBoundingClientRect().height;
        const colsBefore = session.terminal.cols, rowsBefore = session.terminal.rows;
        const resizeCalls = [];
        let fitCalls = 0;
        const origResize = session.shell.resize.bind(session.shell);
        const origFit = session.fit.fit.bind(session.fit);
        session.shell.resize = (cols, rows) => { resizeCalls.push({ cols, rows }); return origResize(cols, rows); };
        session.fit.fit = () => { fitCalls++; return origFit(); };
        const assertSteady = label => {
          const height = session.terminal.element.getBoundingClientRect().height;
          const footerHeight = el("terminal-footer").getBoundingClientRect().height;
          check(Math.abs(height - heightBefore) < 0.5,
            label + ": terminal height changed from " + heightBefore + " to " + height);
          check(Math.abs(footerHeight - footerBefore) < 0.5,
            label + ": footer height changed from " + footerBefore + " to " + footerHeight);
          check(session.terminal.cols === colsBefore && session.terminal.rows === rowsBefore,
            label + ": cols/rows changed from " + colsBefore + "x" + rowsBefore + " to " + session.terminal.cols + "x" + session.terminal.rows);
          check(resizeCalls.length === 0, label + ": unexpected PTY resize " + JSON.stringify(resizeCalls));
          check(fitCalls === 0, label + ": unexpected fit.fit() call (" + fitCalls + ")");
        };
        let item;
        const hasSnippetChip = () => [...el("terminal-suggestions").querySelectorAll("button")]
          .some(button => button.textContent === E2E.snippetTitle);
        try {
          session.write(E2E.snippetTitle.slice(0, 7));
          item = await until(() => hasSnippetChip() && session.suggestions.matches.find(match => match.script === E2E.snippetScript),
            "the snippet suggestion");
          await sleep(150);
          check(!el("terminal-suggestions").hidden && !el("terminal-suggestions").hasAttribute("data-empty"),
            "Suggestions are not shown.");
          assertSteady("suggestions appeared");
          session.write("zzqx");
          await until(() => screenText(session).includes(E2E.snippetTitle.slice(0, 7) + "zzqx") &&
            session.suggestions.matches.length === 0 &&
            el("terminal-suggestions").children.length === 0 &&
            el("terminal-suggestions").hasAttribute("data-empty"),
            "suggestions to clear");
          await sleep(150);
          check(!el("terminal-suggestions").hidden, "Suggestions row collapsed when empty.");
          assertSteady("suggestions disappeared");
          for (let i = 0; i < 4; i++) session.write("\x7f");
          item = await until(() => hasSnippetChip() && session.suggestions.matches.find(match => match.script === E2E.snippetScript),
            "the snippet suggestion to return");
          await sleep(150);
          assertSteady("suggestions returned");
        } finally {
          session.shell.resize = origResize;
          session.fit.fit = origFit;
        }
        check(session.complete(item), "The snippet could not be inserted.");
        session.write("\r");
        await until(() => screenText(session).split("\n").some(line => line.trim() === E2E.snippetOutput), "snippet output");
        // Verify desktop setting can show and hide the touch key row.
        el("terminal-options-open").click();
        await until(() => el("terminal-options").open, "Terminal options");
        check(!el("terminal-keys-choice").hidden && !el("terminal-keys-toggle").checked,
          "Desktop touch-key setting should be visible and unchecked by default.");
        el("terminal-keys-toggle").click();
        await sleep(150);
        check(!el("terminal-keys").hidden && el("terminal-footer").classList.contains("with-keys"),
          "Enabling touch key row did not show it.");
        check(el("terminal-footer").getBoundingClientRect().height > footerBefore + 10,
          "Footer did not expand when touch key row was enabled.");
        el("terminal-keys-toggle").click();
        await sleep(150);
        check(el("terminal-keys").hidden && !el("terminal-footer").classList.contains("with-keys"),
          "Disabling touch key row did not hide it.");
        check(Math.abs(el("terminal-footer").getBoundingClientRect().height - footerBefore) < 0.5,
          "Footer height did not return after hiding touch key row.");
        el("terminal-options-close").click();
        session.write("ls -a " + E2E.remoteDir + "\r");
        await until(() => screenText(session).includes("remote.txt"), "the remote listing");
        return { prompts: asked.map(prompt => prompt.title), security: session.hops, font, defaultFont, restored };
      }],
      ["jump host connection", async () => {
        const { session, prompts: asked } = await openSsh("Via jump");
        await runCommand(session, "echo jumped-$((40+2))", "jumped-42");
        check(session.hops?.map(hop => hop.name).join() === "Direct,Via jump", "Hops: " + JSON.stringify(session.hops));
        el("terminal-options-open").click();
        const security = el("terminal-security").textContent.split("\n");
        check(security.some(line => line.startsWith("Hop 1 (Direct): " + kex + ", ")) &&
          security.some(line => line.startsWith("Hop 2 (Via jump): " + kex + ", ")),
          "Terminal options: " + el("terminal-security").textContent);
        el("terminal-options-close").click();

        // Two jump hosts, entered in the wrong order and moved into place in the editor.
        el("new").click();
        await until(() => el("editor").open, "the connection editor");
        setValue("name", "Second hop");
        setValue("host", "127.0.0.1");
        setValue("port", String(E2E.sshPort));
        setValue("connection-identity", allIdentities()[0].id);
        el("profile-form").requestSubmit();
        await until(() => !el("editor").open, "the second hop to save");
        el("new").click();
        await until(() => el("editor").open, "the connection editor");
        setValue("name", "Via two jumps");
        setValue("host", "127.0.0.1");
        setValue("port", String(E2E.sshPort));
        setValue("connection-identity", allIdentities()[0].id);
        for (const jump of ["Second hop", "Direct"]) {
          el("connection-jump-add").click();
          setValue("connection-jump-" + el("connection-jump-list").children.length, connection(jump).id);
        }
        check(el("connection-jump-list").children.length === 2, "Two jump rows");
        const moveUp = el("connection-jump-list").children[1].querySelector('[aria-label="Move jump host 2 earlier"]');
        moveUp.click();
        check(el("connection-jump-1").value === connection("Direct").id && el("connection-jump-2").value === connection("Second hop").id,
          "Reordering the jump hosts did not swap them.");
        el("profile-form").requestSubmit();
        await until(() => !el("editor").open, "the two-jump connection to save");
        const twoJumps = connection("Via two jumps");
        check(JSON.stringify(twoJumps.jumpHostIds) === JSON.stringify([connection("Direct").id, connection("Second hop").id]) &&
          twoJumps.jumpHostId === undefined, "Saved jumps: " + JSON.stringify(twoJumps));
        const chained = await openSsh("Via two jumps");
        await runCommand(chained.session, "echo chained-$((40+3))", "chained-43");
        check(chained.session.hops.map(hop => hop.name).join() === "Direct,Second hop,Via two jumps",
          "Hops: " + JSON.stringify(chained.session.hops));
        // Trust is per hop, scoped to the hop before it: hop 1 (direct) and hop 2 (this server behind
        // Direct, as for "Via jump") are already trusted; only hop 3, behind Second hop, is asked.
        const verified = chained.prompts.filter(prompt => prompt.title.startsWith("Verify"));
        check(verified.length === 1 && /\(hop 3 of 3: Via two jumps\)/.test(verified[0].description),
          "Chain verification: " + JSON.stringify(verified));
        endTerminal();
        for (const name of ["Via two jumps", "Second hop"]) {
          edit(connection(name));
          el("remove").click();
          el("remove").click();
          await until(() => !el("editor").open, "deleting " + name);
        }
        check(asked.filter(prompt => prompt.title.startsWith("Verify")).length === 1,
          "Expected one fingerprint check for the host behind the jump host.");
        return { prompts: asked.map(prompt => prompt.title) };
      }],
      ["the JavaScript SSH engine is gone", async () => {
        check(!el("ssh-engine-settings") && !el("ssh-engine"), "The SSH engine setting is still shown.");
        check(typeof HoplineSsh === "undefined" && typeof openSshBcrypt === "undefined", "The JavaScript SSH engine is still loaded.");
        check(!platform.openTcp, "The page can still open raw TCP connections.");
        return {};
      }],
      ["tunnels: local forwards through the native core", async () => {
        page("connections");
        const addForward = (localPort, remoteHost, remotePort) => {
          el("connection-forward-add").click();
          const number = el("connection-forward-list").children.length;
          setValue("connection-forward-" + number + "-localPort", String(localPort));
          setValue("connection-forward-" + number + "-remoteHost", remoteHost);
          setValue("connection-forward-" + number + "-remotePort", String(remotePort));
        };
        const requestedPort = await hostStep("free-port-tunnel").catch(() => ({}));
        let tunnelPort = requestedPort?.port || E2E.tunnelPort;
        const configureForwards = async port => {
          edit(connection("Direct"));
          await until(() => el("editor").open, "the connection editor");
          while (el("connection-forward-list").querySelector('[aria-label="Remove tunnel 1"]')) {
            el("connection-forward-list").querySelector('[aria-label="Remove tunnel 1"]').click();
          }
          // The same local port twice is refused on save, and the field at fault is marked.
          // The first tunnel leaves the host empty: it saves as localhost, its placeholder.
          addForward(port, "", E2E.httpPort);
          addForward(port, "127.0.0.1", E2E.httpPort);
          check(el("connection-forward-1-remoteHost").placeholder === "localhost", "The host placeholder is not its default.");
          check(!/^\d+$/.test(el("connection-forward-1-localPort").placeholder), "The local port placeholder looks like a value.");
          el("profile-form").requestSubmit();
          await until(() => /Use each local port once/.test(el("editor-status").textContent), "the duplicate-port error");
          const duplicate = el("connection-forward-2-localPort");
          check(duplicate.getAttribute("aria-invalid") === "true" && duplicate.classList.contains("invalid"), "The duplicate port is not marked.");
          check(document.activeElement === duplicate, "The duplicate port does not have the focus.");
          check(!el("connection-forward-1-localPort").hasAttribute("aria-invalid"), "The first port is marked.");
          // The second tunnel points at a port another program already holds.
          setValue("connection-forward-2-localPort", String(E2E.busyPort));
          el("profile-form").requestSubmit();
          await until(() => !el("editor").open, "the tunnels to save");
          const saved = connection("Direct").forwards;
          check(JSON.stringify(saved) === JSON.stringify([
            { localPort: port, remoteHost: "localhost", remotePort: E2E.httpPort },
            { localPort: E2E.busyPort, remoteHost: "127.0.0.1", remotePort: E2E.httpPort }]), "Saved tunnels: " + JSON.stringify(saved));
        };
        const startAndWaitForwards = async () => {
          const rowTunnel = await until(() => document.querySelector('[data-tunnel-connection="' + connection("Direct").id + '"]'), "the Direct row tunnel button");
          check(rowTunnel.dataset.tunnelState === "idle", "Row tunnel initial state: " + rowTunnel.dataset.tunnelState);
          rowTunnel.click();
          await until(() => el("tunnels-dialog").open, "the Tunnels list");
          return until(() => {
            const value = tunnels.get(connection("Direct").id);
            if (value?.ended) throw Error(value.status || "Tunnels ended unexpectedly.");
            if (!value || value.starting) return false;
            return value.forwards.length === 2 && value.forwards.every(f => f.id || f.error) && value;
          }, "the tunnels to finish starting", 45000);
        };

        await configureForwards(tunnelPort);
        // Start tunnels directly from the row Tunnel button and verify live state.
        // If another process grabbed the ephemeral tunnelPort between free_port() and bind, retry once with a fresh port.
        let entry = await startAndWaitForwards();
        if (!entry.forwards[0].id && /already in use/i.test(entry.forwards[0].error || "")) {
          await stopTunnels(connection("Direct").id, true);
          el("tunnels-close").click();
          const retryPort = await hostStep("free-port-tunnel-retry").catch(() => ({}));
          if (retryPort?.port) {
            tunnelPort = retryPort.port;
            await configureForwards(tunnelPort);
            entry = await startAndWaitForwards();
          }
        }
        check(entry.forwards[0].id && !entry.forwards[0].error, "Tunnel 1: " + JSON.stringify(entry.forwards[0]));
        check(/^Port \d+ on this device is already in use\./.test(entry.forwards[1].error), "Tunnel 2: " + JSON.stringify(entry.forwards[1]));
        await until(() => el("tunnels-list").textContent.includes("already in use"), "the port-in-use error in Tunnels list", 5000);
        check(el("tunnels-label").textContent === "Tunnels (1)", "Topbar: " + el("tunnels-label").textContent);

        // The test fetches a page through the tunnel; the list then counts its bytes.
        const fetched = await hostStep("tunnel", { port: tunnelPort });
        await until(() => /127\.0\.0\.1:\d+ → localhost:\d+/.test(el("tunnels-list").textContent) &&
          tunnelStatus.some(row => row.id === entry.forwards[0].id && row.bytesIn > 0 && row.bytesOut > 0), "the byte counters", 10000);
        const listed = el("tunnels-list").textContent;
        await hostStep("terminal-screenshot-tunnels", { name: "tunnels-" + engine + ".png" });
        el("tunnels-close").click();

        // Row button shows running state (mint dot) and clicking it stops tunnels cleanly.
        const runningBtn = await until(() => {
          const btn = document.querySelector('[data-tunnel-connection="' + connection("Direct").id + '"]');
          return btn?.dataset.tunnelState === "running" && btn.querySelector(".state-dot.active") && btn;
        }, "row tunnel button running state", 15000);
        runningBtn.click();
        await until(() => !tunnels.size && el("tunnels-open").hidden, "the tunnels to stop");
        await until(async () => !(await platform.forwards()).length, "the forwards to close");
        const idleBtn = document.querySelector('[data-tunnel-connection="' + connection("Direct").id + '"]');
        check(idleBtn?.dataset.tunnelState === "idle", "Row tunnel state after stop: " + idleBtn?.dataset.tunnelState);
        await hostStep("tunnel-closed", { port: tunnelPort });

        edit(connection("Direct"));
        await until(() => el("editor").open, "the connection editor");
        for (let count = 2; count; count--) el("connection-forward-list").querySelector('[aria-label="Remove tunnel 1"]').click();
        el("profile-form").requestSubmit();
        await until(() => !el("editor").open, "the tunnels to be removed");
        check(connection("Direct").forwards === undefined, "Tunnels left: " + JSON.stringify(connection("Direct")));
        return { fetched, listed };
      }],
      ["Quick Open (Ctrl+K), detail view, sticky editor footer and UI screenshots", async () => {
        const paint = async () => {
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          await sleep(150);
        };
        page("connections");
        await paint();
        await hostStep("terminal-screenshot-list", { name: "desktop-list-" + engine + ".png" });
        // Click row body -> detail view opens
        const directRow = await until(() => document.querySelector('.connection-row[data-connection-id="' + connection("Direct").id + '"]'), "Direct row");
        directRow.click();
        await until(() => el("connection-detail").open && el("detail-name").textContent === "Direct", "connection detail view");
        await paint();
        await hostStep("terminal-screenshot-detail", { name: "desktop-detail-" + engine + ".png" });
        el("detail-close").click();
        // Editor sticky footer stays visible when Jump hosts & Tunnels are expanded
        edit(connection("Via jump"));
        await until(() => el("editor").open, "editor for sticky footer check");
        el("connection-jumps-details").open = true;
        el("connection-forwards-details").open = true;
        await paint();
        const footerRect = document.querySelector(".editor-footer").getBoundingClientRect();
        check(footerRect.height > 0 && footerRect.bottom <= window.innerHeight + 1,
          "Sticky editor footer outside viewport: bottom=" + footerRect.bottom + " height=" + window.innerHeight);
        await hostStep("terminal-screenshot-editor", { name: "desktop-editor-" + engine + ".png" });
        el("close").click();
        // Ctrl+K Quick Open finds Direct and Enter opens its terminal
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
        await until(() => el("quick-open").open, "Quick Open palette");
        setValue("quick-open-input", "Direct");
        await until(() => document.querySelector("#quick-open-list .palette-item strong")?.textContent === "Direct", "Direct in Quick Open");
        await paint();
        await hostStep("terminal-screenshot-palette", { name: "desktop-palette-" + engine + ".png" });
        // Guard against stray pointer hover moving selection off item 0 during screenshot capture.
        if (typeof setPaletteIndex === "function") setPaletteIndex(0, false);
        const selectedOption = document.querySelector('#quick-open-list .palette-item[aria-selected="true"]');
        check(selectedOption?.querySelector("strong")?.textContent === "Direct" &&
          selectedOption?.querySelector(".palette-item-kind")?.textContent === "Terminal",
          "Quick Open selected unexpected item before Enter: " + (selectedOption?.textContent?.trim() || "none"));
        const sessionsBefore = terminalSessions.length;
        el("quick-open-input").focus();
        el("quick-open-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        await until(() => !el("quick-open").open && !el("terminal").hidden && terminalSessions.length > sessionsBefore,
          "Quick Open to close and start a terminal session", 10000);
        const session = terminalSession;
        let readyOutcome;
        try {
          readyOutcome = await until(() => {
            if (session.ended || session.statusKind === "error") {
              return { ok: false, error: session.status || "Quick Open SSH session ended before becoming ready." };
            }
            return session.ready ? { ok: true } : false;
          }, "terminal opened from Quick Open to become ready", 45000);
        } catch (error) {
          throw terminalFailure(error.message, session, { stage: "quick-open-ready" });
        }
        if (!readyOutcome.ok) throw terminalFailure(readyOutcome.error, session, { stage: "quick-open-ready" });
        check(session.label === "Direct" || session.label.startsWith("Direct ("),
          "Quick Open opened " + session.label);
        closeTerminals();
        page("connections");
        return { footerBottom: Math.round(footerRect.bottom), viewportH: window.innerHeight };
      }],
      ["sudo password fill from identity", async () => {
        check(E2E.sudoPassword, "Missing E2E.sudoPassword");
        const directRow = connection("Direct");
        const origIdentities = [...allIdentities("")];
        const origConns = [...all("")];
        // Create a temporary identity with BOTH key and password, plus a connection with offerSudoPassword OFF initially.
        const sudoId = await prepareIdentity(crypto.randomUUID(), "Sudo test", E2E.user, {
          password: E2E.sudoPassword, key: E2E.userKey
        });
        const sudoConn = profile({
          id: crypto.randomUUID(), name: "Sudo box", host: "127.0.0.1", port: E2E.sshPort,
          user: E2E.user, identityId: sudoId.id
        });
        await updateData({ ...data, scratch: [...origConns, sudoConn], localIdentities: [...origIdentities, sudoId] });
        render();
        try {
          // 1) Setting OFF (default): chip must NOT appear
          {
            const { session } = await openSsh("Sudo box");
            session.write("sudo -k; sudo true\r");
            await until(() => screenText(session).includes("[sudo] password for"), "sudo prompt (setting off)", 30000);
            await sleep(400);
            check(!document.getElementById("terminal-sudo-fill"), "Fill password chip appeared while per-connection setting is off.");
            session.write("\x03");
            closeTerminals();
          }

          // 2) Identity without password: chip must NOT appear even with setting ON
          {
            const directWithSudo = profile({ ...directRow, offerSudoPassword: true });
            await saveConnection(directWithSudo, directRow, "");
            const { session } = await openSsh("Direct");
            session.write("sudo -k; sudo true\r");
            await until(() => screenText(session).includes("[sudo] password for"), "sudo prompt (key-only identity)", 30000);
            await sleep(400);
            check(!document.getElementById("terminal-sudo-fill"), "Fill password chip appeared for identity without a password.");
            session.write("\x03");
            closeTerminals();
            await saveConnection(directRow, directWithSudo, "");
          }

          // 3) Local shell: chip must NOT appear
          {
            startTerminal("local");
            const localSession = terminalSession;
            await until(() => {
              if (localSession.statusKind === "error") throw Error(localSession.status);
              return localSession.ready;
            }, "local shell for sudo negative test", 45000);
            localSession.terminal.write("[sudo] password for tester: ");
            await sleep(400);
            check(!document.getElementById("terminal-sudo-fill"), "Fill password chip appeared in a local shell.");
            closeTerminals();
          }

          // 4) Enable "Offer identity password at sudo prompts" in the connection editor
          page("connections");
          edit(connection("Sudo box"));
          await until(() => el("editor").open && el("connection-sudo-fill"), "editor with sudo checkbox");
          check(el("connection-sudo-fill").checked === false, "Sudo fill checkbox should default to off.");
          el("connection-sudo-fill").checked = true;
          el("profile-form").requestSubmit();
          await until(() => !el("editor").open && connection("Sudo box")?.offerSudoPassword === true, "saved sudo setting");

          // 5) Dismiss on any other key, then trigger again and click Fill password -> succeeds without leaking password
          const { session } = await openSsh("Sudo box");
          await sleep(150);
          const heightBefore = Math.round(session.terminal.element.getBoundingClientRect().height);
          const colsBefore = session.terminal.cols, rowsBefore = session.terminal.rows;

          session.write("sudo -k; sudo true && echo sudo-ok-77\r");
          await until(() => Boolean(document.getElementById("terminal-sudo-fill")), "Fill password chip to appear", 30000);
          const heightDuring = Math.round(session.terminal.element.getBoundingClientRect().height);
          check(heightDuring === heightBefore && session.terminal.cols === colsBefore && session.terminal.rows === rowsBefore,
            "Showing Fill password chip changed terminal geometry: " + JSON.stringify({ heightBefore, heightDuring, colsBefore, rowsBefore, cols: session.terminal.cols, rows: session.terminal.rows }));

          // Typing any other key dismisses the chip immediately
          session.write("x");
          await until(() => !document.getElementById("terminal-sudo-fill"), "Fill password chip to disappear on other key", 10000);
          session.write("\x03");
          await sleep(300);

          // Trigger again and use the Fill password chip
          session.write("sudo -k; sudo true && echo sudo-ok-77\r");
          await until(() => Boolean(document.getElementById("terminal-sudo-fill")), "Fill password chip on second prompt", 30000);
          document.getElementById("terminal-sudo-fill").click();
          await until(() => !document.getElementById("terminal-sudo-fill"), "Fill password chip cleared after click", 10000);
          await until(() => screenText(session).split("\n").some(line => line.trim() === "sudo-ok-77"), "sudo true succeeded", 30000);

          const fullBuffer = screenText(session);
          check(!fullBuffer.includes(E2E.sudoPassword), "Sudo password appeared in xterm buffer!");
          check(!JSON.stringify(session.suggestions.history || []).includes(E2E.sudoPassword), "Sudo password leaked into terminal history!");
          check(!session.input.includes(E2E.sudoPassword), "Sudo password remained in session input buffer!");
          closeTerminals();
        } finally {
          closeTerminals();
          await updateData({ ...data, scratch: origConns, localIdentities: origIdentities });
          render();
          page("connections");
        }
        return { filled: true };
      }],
      ["import from OpenSSH config and connect through imported jump chain", async () => {
        const origConns = [...all("")];
        const origIdentities = [...allIdentities("")];
        try {
          page("connections");
          el("connections-overflow").click();
          el("connections-import-ssh").click();
          await until(() => el("ssh-import-dialog").open && el("ssh-import-list").children.length >= 2,
            "SSH config import preview", 30000);
          check(el("ssh-import-warnings").textContent.includes("ForwardAgent"),
            "Expected ForwardAgent warning, got: " + el("ssh-import-warnings").textContent);
          // imported-hop has the same host+port+user as Direct, so it must show "Already in vault" and be unchecked.
          check(el("ssh-import-list").textContent.includes("Already in vault"),
            "Expected 'Already in vault' badge for duplicate host+port+user");
          const boxes = [...el("ssh-import-list").querySelectorAll('input[type="checkbox"]')];
          check(boxes.length >= 2 && boxes.every(b => !b.checked), "Duplicate entries should start unchecked");
          for (const b of boxes) {
            b.checked = true;
            b.dispatchEvent(new Event("change", { bubbles: true }));
          }
          el("ssh-import-submit").click();
          await until(() => !el("ssh-import-dialog").open && Boolean(connection("imported-via-jump")),
            "imported SSH connections", 30000);
          check(Boolean(connection("Direct")), "Existing Direct connection was overwritten/removed by import");
          const importedJump = connection("imported-via-jump");
          const importedHop = connection("imported-hop");
          check(importedHop && importedJump, "Missing imported connections");
          check(connectionJumpIds(importedJump).includes(importedHop.id), "Imported ProxyJump chain not linked");

          // Connect through the imported jump chain and run a command.
          const { session } = await openSsh("imported-via-jump");
          await runCommand(session, "echo imported-jump-ok", "imported-jump-ok");
          check(session.hops?.map(h => h.name).join("->") === "imported-hop->imported-via-jump",
            "Imported jump hops: " + JSON.stringify(session.hops));
          closeTerminals();
        } finally {
          closeTerminals();
          await updateData({ ...data, scratch: origConns, localIdentities: origIdentities });
          render();
          page("connections");
        }
        return { imported: true };
      }],
      ["generate Ed25519 key, install on server, verify key-only reconnect, and check idempotency", async () => {
        const origConns = [...all("")];
        const origIdentities = [...allIdentities("")];
        let fingerprint = "";
        const waitInstallKey = async (label) => {
          const promptsBefore = prompts.length;
          let outcome;
          try {
            outcome = await until(() => {
              if (!el("install-key-after").hidden) return { ok: true };
              const status = el("install-key-status");
              if (status && !status.hidden && status.classList.contains("error")) {
                return { ok: false, error: status.textContent.trim() || "Install key failed." };
              }
              if (!el("install-key-dialog").open) {
                return { ok: false, error: "Install key dialog closed unexpectedly." };
              }
              return false;
            }, label, 45000);
          } catch (error) {
            const status = el("install-key-status")?.textContent?.trim();
            const promptOpen = el("ssh-prompt")?.open
              ? (el("ssh-prompt-title")?.textContent?.trim() || "ssh-prompt")
              : "";
            const stepPrompts = prompts.slice(promptsBefore).map(p => p.title + (p.unexpected ? " [unexpected]" : ""));
            throw Error(
              error.message +
              (status ? " [install-key-status: " + status + "]" : "") +
              (promptOpen ? " [open prompt: " + promptOpen + "]" : "") +
              (stepPrompts.length ? " [prompts: " + stepPrompts.join(", ") + "]" : "")
            );
          }
          if (!outcome.ok) throw Error(label + " failed: " + outcome.error);
        };
        try {
          // 1) Generate Ed25519 key in Identity editor
          page("identities");
          el("new-identity").click();
          await until(() => el("identity-editor").open && !el("identity-generate-key").hidden, "identity editor with Generate key");
          setValue("identity-name", "Generated e2e key");
          setValue("identity-user", E2E.user);
          el("identity-generate-key").click();
          await until(() => el("identity-public-key").value.startsWith("ssh-ed25519 ") &&
            el("identity-fingerprint").textContent.includes("SHA256:"), "generated Ed25519 public key and fingerprint", 15000);
          fingerprint = el("identity-fingerprint").textContent;
          el("identity-form").requestSubmit();
          await until(() => !el("identity-editor").open && allIdentities("").some(i => i.name === "Generated e2e key"), "saved generated key identity");
          const genId = allIdentities("").find(i => i.name === "Generated e2e key");

          // 2) Install public key on server via Direct's detail view overflow -> verifies key-only sign-in!
          page("connections");
          const directRow = await until(() => document.querySelector('.connection-row[data-connection-id="' + connection("Direct").id + '"]'), "Direct row");
          directRow.click();
          await until(() => el("connection-detail").open, "Direct detail view");
          el("detail-overflow").click();
          el("detail-install-key").click();
          await until(() => el("install-key-dialog").open && el("install-key-select").options.length >= 2 && !el("install-key-run").disabled, "Install key dialog");
          setValue("install-key-select", genId.id);
          el("install-key-run").click();
          await waitInstallKey("key install and key-only verification");
          check(el("install-key-after-text").textContent.includes("installed"), el("install-key-after-text").textContent);

          // Switch Direct to the newly generated key and reconnect with it!
          el("install-key-switch").click();
          await until(() => !el("install-key-dialog").open && connection("Direct").identityId === genId.id, "switched connection to generated key");
          const { session } = await openSsh("Direct");
          await runCommand(session, "echo key-only-works", "key-only-works");
          closeTerminals();

          // 3) Run install a SECOND time with the exact same key -> must report already present and leave 1 line!
          page("connections");
          const directRow2 = await until(() => document.querySelector('.connection-row[data-connection-id="' + connection("Direct").id + '"]'), "Direct row 2");
          directRow2.click();
          await until(() => el("connection-detail").open, "Direct detail view 2");
          el("detail-overflow").click();
          el("detail-install-key").click();
          await until(() => el("install-key-dialog").open && el("install-key-select").options.length >= 2 && !el("install-key-run").disabled, "Install key dialog 2");
          setValue("install-key-select", genId.id);
          el("install-key-run").click();
          await waitInstallKey("second key install verification");
          check(el("install-key-after-text").textContent.includes("already present"),
            "Expected idempotent already-present message, got: " + el("install-key-after-text").textContent);
          el("install-key-keep").click();
          await until(() => !el("install-key-dialog").open, "install dialog closed");
        } finally {
          closeTerminals();
          await updateData({ ...data, scratch: origConns, localIdentities: origIdentities });
          render();
          page("connections");
        }
        return { fingerprint };
      }],
      ["update check shows notice on newer release and makes no request when disabled", async () => {
        const origFetch = window.fetch;
        let releaseFetches = 0;
        window.fetch = async (url, opts) => {
          if (String(url) === HOPLINE_RELEASES_API) {
            releaseFetches++;
            return new Response(JSON.stringify({
              tag_name: "v9.99.0",
              html_url: "https://github.com/SuperOlle/hopline/releases/tag/v9.99.0",
              prerelease: false,
              draft: false
            }), { status: 200, headers: { "Content-Type": "application/json" } });
          }
          return origFetch(url, opts);
        };
        try {
          await openSettings("about");
          el("about-check-updates").click();
          await until(() => !el("about-update-notice").hidden && el("about-update-text").textContent.includes("9.99.0"),
            "update available notice", 15000);
          check(el("workspace-settings").classList.contains("has-update"), "Settings button missing update dot");
          check(releaseFetches === 1, "Expected 1 release fetch, got " + releaseFetches);

          // Turn Check for updates OFF -> notice hides and automatic check makes zero network requests
          el("settings-check-updates").checked = false;
          el("settings-check-updates").onchange();
          check(el("about-update-notice").hidden, "Update notice stayed visible when Check for updates is off");
          check(!el("workspace-settings").classList.contains("has-update"), "Update dot stayed visible when off");
          save("hopline-update-check", { checkedAt: 0, availableVersion: "", releaseUrl: "" });
          await checkForUpdates({ manual: false });
          check(releaseFetches === 1, "Network request made while Check for updates is off: " + releaseFetches);

          // Restore Check for updates to ON and clear stubbed notice
          el("settings-check-updates").checked = true;
          save("hopline-check-updates", true);
          save("hopline-update-check", { checkedAt: Date.now(), availableVersion: "", releaseUrl: "" });
          renderUpdateStatus();
          el("workspace-close").click();
        } finally {
          window.fetch = origFetch;
        }
        return { releaseFetches };
      }],
      ["local terminal", async () => {
        const openLocal = async (capture = null) => {
          const origOpenPty = platform.openPty;
          if (capture) {
            platform.openPty = async (...args) => {
              const stream = await origOpenPty(...args);
              const origRead = stream.read.bind(stream);
              stream.read = async () => {
                const bytes = await origRead();
                if (bytes?.length) capture.push(new Uint8Array(bytes));
                return bytes;
              };
              return stream;
            };
          }
          try {
            startTerminal("local");
            const session = terminalSession;
            await until(() => {
              if (session.statusKind === "error") throw Error(session.status);
              return session.ready;
            }, "the local shell", 45000);
            return session;
          } finally {
            platform.openPty = origOpenPty;
          }
        };
        if (!E2E.windows) {
          const session = await openLocal();
          await runCommand(session, "echo local-$((2+3))", "local-5");
          await runCommand(session, "pwd", E2E.deviceFiles);
          // Side-by-side split: local shell on the left, test SSH server on the right.
          let splitVerified = false;
          if (canSplitTerminals()) {
            const { session: sshSide } = await openSsh("Direct");
            el("terminal-split").click();
            await until(() => isSplitVisible(), "side-by-side terminal split");
            await runCommand(session, "echo split-local-ok", "split-local-ok");
            await runCommand(sshSide, "echo split-ssh-ok", "split-ssh-ok");
            splitVerified = true;
          }
          closeTerminals();
          return { sessions: terminalSessions.length, splitVerified };
        }
        // Windows: the shell list in Workspace settings, then PowerShell 7 (Automatic), cmd and
        // the WSL distribution, each chosen there as a person would.
        await openSettings("terminal");
        await until(() => visible("local-shell-settings") && el("local-shell").options.length > 1, "the local shell list");
        const listed = [...el("local-shell").options].map(option => option.value);
        check(el("local-shell").value === "auto", "The default shell is " + el("local-shell").value);
        for (const id of ["auto", "pwsh", "powershell", "cmd", "wsl:" + E2E.wslDistribution])
          check(listed.includes(id), "Local shells: " + listed);
        el("workspace-close").click();
        const passed = { pwsh: false, cmd: false, wsl: false, split: false };
        const pwsh = await openLocal();
        await runCommand(pwsh, "echo local-$(2+3)", "local-5");
        await runCommand(pwsh, "$PSVersionTable.PSVersion.Major", "7");
        await runCommand(pwsh, "(Get-Location).Path", E2E.deviceFiles);
        passed.pwsh = true;
        // Side-by-side split on Windows: local PowerShell and test SSH server visible together.
        if (canSplitTerminals()) {
          const { session: sshSide } = await openSsh("Direct");
          el("terminal-split").click();
          await until(() => isSplitVisible(), "side-by-side PowerShell + SSH split");
          await runCommand(pwsh, "echo split-pwsh-ok", "split-pwsh-ok");
          await runCommand(sshSide, "echo split-ssh-ok", "split-ssh-ok");
          passed.split = true;
        }
        closeTerminals();
        const choose = async id => {
          await openSettings("terminal");
          await until(() => [...el("local-shell").options].some(option => option.value === id), "the choice " + id);
          setValue("local-shell", id);
          el("workspace-close").click();
          check(localStorage.getItem("hopline-local-shell") === (id === "auto" ? null : id), "The shell choice was not saved.");
        };
        await choose("cmd");
        const cmd = await openLocal();
        await runCommand(cmd, "echo cmd-%OS%", "cmd-Windows_NT");
        passed.cmd = true;
        closeTerminals();
        const wslChoice = "wsl:" + E2E.wslDistribution;
        const wslCommandLine = "wsl.exe -d " + E2E.wslDistribution + " --cd ~";
        const wslRaw = [];
        const formatRaw = chunks => {
          const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
          const joined = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.length; }
          const utf8 = new TextDecoder("utf-8", { fatal: false }).decode(joined);
          const hasNul = joined.includes(0);
          const utf16 = hasNul ? new TextDecoder("utf-16le", { fatal: false }).decode(joined) : undefined;
          const hex = [...joined.slice(0, 512)].map(b => b.toString(16).padStart(2, "0")).join(" ");
          return { bytes: total, utf8: utf8.slice(0, 2000), ...(utf16 ? { utf16: utf16.slice(0, 2000) } : {}), hex };
        };
        await choose(wslChoice);
        let wsl;
        try {
          wsl = await openLocal(wslRaw);
          // Wait for WSL's first visible prompt before typing so startup/readline cannot eat input.
          await until(() => {
            if (wsl.statusKind === "error") throw Error("WSL shell error: " + wsl.status);
            if (wsl.ended) throw Error("WSL shell ended before first output");
            return wslRaw.length > 0 && screenText(wsl).trim().length > 0;
          }, "WSL first output", 60000);
          await sleep(200);
          await runCommand(wsl, "echo wsl-$((2+5))-$(uname -s)", "wsl-7-Linux", 60000);
          passed.wsl = true;
        } catch (error) {
          const raw = formatRaw(wslRaw);
          const screen = wsl ? screenText(wsl).trim() : "";
          const failure = Error(
            (error?.message || error) +
            " [pwsh=" + passed.pwsh + ", cmd=" + passed.cmd + ", cmdline=" + wslCommandLine +
            ", ended=" + Boolean(wsl?.ended) + ", rawBytes=" + raw.bytes +
            ", raw=" + JSON.stringify(raw.utf8) + ", screen=" + JSON.stringify(screen.slice(0, 500)) + "]"
          );
          failure.detail = {
            passedBeforeWsl: { pwsh: passed.pwsh, cmd: passed.cmd },
            choice: wslChoice,
            commandLine: wslCommandLine,
            ended: Boolean(wsl?.ended),
            status: wsl?.status || "",
            statusKind: wsl?.statusKind || "",
            raw,
            screen: screen.slice(0, 2000)
          };
          throw failure;
        } finally {
          closeTerminals();
          await choose("auto").catch(() => {});
        }
        check(localStorage.getItem("hopline-local-shell") === null, "Automatic is still saved as a choice.");
        await hostStep("shells-closed");
        return { shells: listed, passed, sessions: terminalSessions.length };
      }],
      ["SFTP browser, upload, download and text editor", async () => {
        page("connections");
        openTransfer(connection("Direct"));
        await until(() => files.remote.path && !fileBusy, "the remote listing", 45000);
        const remoteNames = files.remote.entries.map(entry => entry.name);
        check(remoteNames.includes("remote.txt"), "SFTP list: " + remoteNames);
        check(files.local.entries.some(entry => entry.name === "upload.txt"), "Device files do not list upload.txt.");
        files.local.selected = "upload.txt";
        copyFile("upload");
        await until(() => /Upload complete/.test(el("transfer-status").textContent), "the upload", 30000);
        files.remote.selected = "remote.txt";
        copyFile("download");
        await until(() => /Download complete/.test(el("transfer-status").textContent), "the download", 30000);
        check(files.local.entries.some(entry => entry.name === "remote.txt"), "The download is not listed.");
        files.remote.selected = "remote.txt";
        renderFiles();
        el("file-open-text").click();
        await until(() => el("file-editor").open && editingFile, "the text editor");
        const before = fileEditorCode.doc.toString();
        fileEditorCode.view.dispatch({ changes: { from: 0, to: before.length, insert: E2E.editedText } });
        updateFileEditor();
        await until(() => !el("file-editor-save").disabled, "the save button");
        el("file-editor-form").requestSubmit();
        await until(() => /Saved to the server/.test(el("file-editor-status").textContent), "the save", 30000);
        el("file-editor").close();
        el("transfer-close").click();
        return { remote: remoteNames, opened: before.trim() };
      }],
      ["MCP enable, agent call, disable, revoke", async () => {
        await openSettings("mcp");
        setValue("mcp-port", String(E2E.mcpPort));
        el("mcp-port-form").requestSubmit();
        el("mcp-toggle").click();
        await until(() => el("mcp-url").value, "MCP to start");
        const url = el("mcp-url").value, token = el("mcp-token").value;
        await hostStep("mcp", { url, token });
        await until(() => connection("From agent"), "the agent's connection");
        el("mcp-toggle").click();
        await until(() => el("mcp-details").hidden && !el("mcp-toggle").disabled, "MCP to stop");
        await hostStep("mcp-stopped");
        el("mcp-toggle").click();
        await until(() => el("mcp-token").value, "MCP to start again");
        check(el("mcp-token").value === token, "Enabling MCP again did not keep the token.");
        el("mcp-token-revoke").click();
        await until(() => el("mcp-details").hidden && el("mcp-token-revoke").hidden, "the token to be revoked");
        check(read(mcpTokenKey, null) === null, "The revoked token is still saved.");
        await hostStep("mcp-revoked", { token });
        el("workspace-close").click();
        return { url };
      }],
      ["GitHub Sync: setup, saved changes sync, field merge, conflict copy, undo, offline queue, Resync, switching", async () => {
        check(!el("pull") && !el("push"), "Pull or Push is still offered.");
        githubServer.setOnline(true);
        const { vaultKey, status } = await setupVault("E2E desktop");
        check(/Synced 0 connections/.test(status), status);

        // A saved change syncs by itself a few seconds later.
        page("connections");
        el("new").click();
        await until(() => el("editor").open, "the connection editor");
        setValue("name", "Repo box");
        setValue("host", "repo.invalid");
        el("profile-form").requestSubmit();
        await until(() => !el("editor").open, "the repository connection");
        await until(() => githubServer.files().length === 2, "the change to sync by itself", 30000);
        await settled("the first automatic sync");
        const line = el("sync-state").textContent;

        // Different fields changed on two devices merge.
        await otherDevice(vaultKey, vault => ({ ...vault, connections: vault.connections.map(row => ({ ...row, user: "deploy" })) }));
        await editConnection("Repo box", { port: 2222 });
        await until(() => connection("Repo box", repo)?.user === "deploy", "the field merge", 60000);
        await settled("the merged sync");
        check(connection("Repo box", repo).port === 2222 && all(repo).length === 1, JSON.stringify(summary()));
        check((await remoteVault(vaultKey)).mobile[0].port === 2222, "The merge was not written to GitHub.");

        // The same field changed on two devices: GitHub's stays, this device's becomes a copy.
        await otherDevice(vaultKey, vault => ({ ...vault, connections: vault.connections.map(row => ({ ...row, host: "github.invalid" })) }));
        await editConnection("Repo box", { host: "device.invalid" });
        const copyName = "Repo box (conflict from E2E desktop)";
        await until(() => connection(copyName, repo), "the conflict copy", 60000);
        await settled("the conflict sync");
        check(connection("Repo box", repo).host === "github.invalid", "GitHub's version was not kept.");
        check(connection(copyName, repo).host === "device.invalid" && connection(copyName, repo).port === 2222, "The copy lost this device's edit.");
        check(!el("sync-notice").hidden && el("sync-notice").textContent.includes(copyName), "No conflict notice: " + el("sync-notice").textContent);
        check(githubServer.files().length === 3, "The copy was not synced: " + githubServer.files());

        // Undo last sync brings back this device's version from before that sync.
        await openSettings("sync");
        check(el("snapshot-list").children.length >= 2, "Snapshots: " + el("snapshot-list").textContent);
        el("undo-sync").click();
        await until(() => !connection(copyName, repo) && connection("Repo box", repo)?.host === "device.invalid", "the undo", 30000);
        await settled("the undone version to sync");
        check((await remoteVault(vaultKey)).mobile.map(row => row.host).join() === "device.invalid", "GitHub still has the merge.");
        const snapshots = el("snapshot-list").textContent;
        el("workspace-close").click();

        // Offline: changes wait on this device, then sync when it is back online.
        githubServer.setOnline(false);
        await editConnection("Repo box", { user: "offline" });
        await until(() => el("sync-state").textContent === "Offline, 1 change waiting", "the offline line", 30000);
        const offline = el("sync-state").textContent;
        githubServer.setOnline(true);
        window.dispatchEvent(new Event("online"));
        await settled("the waiting change to sync");
        check((await remoteVault(vaultKey)).mobile[0].user === "offline", "The waiting change did not reach GitHub.");

        // Resync lists what would be lost, needs the vault name, and keeps a snapshot first.
        githubServer.setOnline(false);
        await editConnection("Repo box", { name: "Local only edit" });
        await until(() => /^Offline/.test(el("sync-state").textContent), "the offline edit", 30000);
        githubServer.setOnline(true);
        const before = data.snapshots.filter(item => item.repo === repo).length;
        page("sync");
        el("resync").click();
        await until(() => el("resync-warning").open && /Local only edit/.test(el("resync-losses").textContent), "the list of losses", 60000);
        const losses = el("resync-losses").textContent;
        check(/name will be lost/.test(losses), losses);
        check(el("resync-confirm").disabled, "Resync can be confirmed without the vault name.");
        setValue("resync-name", "someone/else");
        check(el("resync-confirm").disabled, "Resync accepted the wrong vault name.");
        setValue("resync-name", repo);
        check(!el("resync-confirm").disabled, "Resync refuses the right vault name.");
        el("resync-confirm").click();
        await until(() => /Resynced from GitHub/.test(el("sync-status").textContent), "the resync", 60000);
        check(connection("Repo box", repo) && !connection("Local only edit", repo), "Resync did not restore GitHub's version.");
        const kept = data.snapshots.filter(item => item.repo === repo);
        check(kept.length === before + 1 && kept[0].reason === "resync" && kept[0].state.local[0].name === "Local only edit",
          "Resync did not keep a snapshot first.");

        // Recently deleted: delete Repo box, sync trash to GitHub, then restore from Recently deleted.
        page("connections");
        edit(connection("Repo box", repo));
        await until(() => el("editor").open, "editor for trash delete");
        el("remove").click();
        el("remove").click();
        await until(() => !el("editor").open && !connection("Repo box", repo), "connection moved to trash", 30000);
        check(/\(1\)/.test(el("connections-trash").textContent), "Recently deleted count did not update: " + el("connections-trash").textContent);
        await settled("trash deletion to sync");
        check(githubServer.files().some(file => file.startsWith("trash/connections/")), "Trashed connection did not sync to GitHub: " + githubServer.files());
        el("connections-overflow").click();
        el("connections-trash").click();
        await until(() => el("trash-dialog").open && el("trash-list").children.length === 1, "Recently deleted dialog");
        el("trash-list").querySelector("button.secondary").click();
        await until(() => Boolean(connection("Repo box", repo)) && el("trash-list").children.length === 0, "restore from Recently deleted", 30000);
        el("trash-close").click();
        await settled("trash restore to sync");
        check(!githubServer.files().some(file => file.startsWith("trash/")), "Restored entry remained in GitHub trash: " + githubServer.files());

        // Entry history: open Repo box history from header overflow and restore an earlier version (host repo.invalid).
        edit(connection("Repo box", repo));
        await until(() => el("editor").open && !el("editor-overflow-wrap").hidden && !el("connection-history").hidden, "editor with History option");
        el("editor-overflow").click();
        el("connection-history").click();
        await until(() => el("entry-history-dialog").open && el("entry-history-list").children.length >= 2, "entry history list", 30000);
        const oldestHistoryRow = el("entry-history-list").lastElementChild;
        oldestHistoryRow.querySelector("button.secondary").click();
        await until(() => !el("entry-history-dialog").open && connection("Repo box", repo)?.host === "repo.invalid", "entry history restore", 30000);
        await settled("restored entry version to sync");
        check((await remoteVault(vaultKey)).mobile[0].host === "repo.invalid", "Restored connection version did not sync.");

        // Vault history: load sync commits in Workspace settings and restore to an earlier commit (no force push).
        await openSettings("sync");
        const headBeforeVaultRestore = githubServer.head();
        el("load-vault-history").click();
        await until(() => el("vault-history-list").children.length >= 3, "vault history commits", 30000);
        const historyDetails = [...el("vault-history-list").querySelectorAll("details.history-details")];
        check(historyDetails.length >= 1, "Vault history rows missing 'Show changes' disclosure.");
        for (const d of historyDetails) d.open = true;
        const historyText = el("vault-history-list").textContent;
        check(historyText.includes("Repo box (connection)"), "Vault history disclosure missing named connection: " + historyText);
        check(historyText.includes("Moved to trash") && historyText.includes("Restored from trash"),
          "Vault history disclosure missing trash move/restore labels: " + historyText);
        const restoreBtn = Array.from(el("vault-history-list").querySelectorAll("button.secondary")).find(btn => btn.textContent === "Restore vault to this point");
        check(restoreBtn, "No Restore vault to this point button found.");
        restoreBtn.click();
        await until(() => /Restored/.test(el("vault-history-status").textContent), "vault history restore", 60000);
        check(githubServer.head() !== headBeforeVaultRestore, "Vault restore did not push a new commit.");
        check(githubServer.forcePushes === 0, "Force push occurred: " + githubServer.forcePushes);
        check(data.snapshots[0].reason === "vault-restore", "Vault restore did not take a local snapshot first.");
        el("workspace-close").click();

        // Switch between the local and GitHub vaults.
        check(await switchVault(""), "Could not open the local vault.");
        const local = all().map(row => row.name).sort();
        check(await switchVault(repo), "Could not open the GitHub vault.");
        const remoteRows = all().map(row => row.name);
        check(await switchVault(""), "Could not return to the local vault.");
        page("connections");
        return { local, remote: remoteRows, line, offline, losses, snapshots, requests: githubServer.requests.length,
          commits: githubServer.commits(), forcePushes: githubServer.forcePushes };
      }],
      ["enable master password and lock", async () => {
        await openSettings("security");
        el("master-enable").click();
        await submitDeviceKey({ "master-new": E2E.masterPassword, "master-confirm": E2E.masterPassword, "master-idle": "1" });
        check(deviceProtection.protection === "both", "Protection is " + deviceProtection.protection);
        check(visible("lock-device"), "The lock button is hidden.");
        sessionStorage.setItem(stepKey, String(currentStep + 1));
        await report({ step: "enable master password and lock", ok: true, detail: { protection: deviceProtection.protection } });
        el("lock-device").click();
        await sleep(60000);
        throw Error("Locking did not reload the page.");
      }],
      ["unlock after lock", async () => {
        const wrong = await unlock();
        check(all("").length === 3 && allIdentities("").length === 1, "Data changed after unlocking.");
        return { wrongPassword: wrong };
      }],
      ["idle lock", async () => {
        check(deviceProtection.idleMinutes === 1, "Idle time is " + deviceProtection.idleMinutes);
        sessionStorage.setItem(stepKey, String(currentStep + 1));
        await report({ step: "idle lock", ok: true, detail: { idleMinutes: deviceProtection.idleMinutes } });
        lastDeviceActivity = Date.now() - 61000;
        checkDeviceIdle();
        await sleep(60000);
        throw Error("The idle lock did not reload the page.");
      }],
      ["unlock after idle lock and rotate the device key", async () => {
        await unlock();
        const before = deviceProtection.keyId;
        await openSettings("security");
        el("rotate-device-key").click();
        await submitDeviceKey({ "master-current": E2E.masterPassword });
        await until(() => /rotated/.test(el("device-key-rotation-status").textContent), "the rotation", 60000);
        check(deviceProtection.keyId && deviceProtection.keyId !== before, "The key id did not change.");
        el("workspace-close").click();
        check(all("").length === 3 && allSnippets("").length === 1, "Data changed after rotation.");
        const { session } = await openSsh("Direct");
        await runCommand(session, "echo after-rotation", "after-rotation");
        closeTerminals();
        return { keyId: deviceProtection.keyId, files: (await platform.listVaultFiles()).length };
      }]
    ],

    // The two-device test (tests/test_two_devices.py), desktop side.
    "two-a": [
      ["desktop sets up the shared vault and syncs three connections and a snippet", async () => {
        check(await vaultReady, "The vault did not open.");
        githubServer.setOnline(true);
        const { vaultKey } = await setupVault("Desktop");
        const add = (name, host, user) => saveConnection(profile({ id: crypto.randomUUID(), name, host, user, port: 22 }), undefined, repo);
        await add("Alpha", "alpha.invalid", "a");
        await add("Beta", "beta.invalid", "b");
        await add("Gamma", "gamma.invalid", "g");
        await setSnippets([...allSnippets(repo), validateVaultSnippet({ id: crypto.randomUUID(), name: "Uptime", script: "uptime" })], repo);
        await settled("the new entries to sync", 90000);
        check(githubServer.files().length === 5, "GitHub files: " + githubServer.files());
        return { vaultKey, entries: summary() };
      }],
      ["desktop edits while offline; the changes wait on this device", async () => {
        githubServer.setOnline(false);
        await editConnection("Alpha", { port: 2201 });
        await editConnection("Beta", { host: "beta-desktop.invalid" });
        await editConnection("Gamma", { user: "desktop" });
        await until(() => el("sync-state").textContent === "Offline, 3 changes waiting", "the offline line", 30000);
        return { line: el("sync-state").textContent, github: githubServer.export() };
      }]
    ],
    "two-b": [
      ["desktop starts, sends its waiting changes and merges the phone's", async () => {
        check(await vaultReady, "The vault did not open.");
        await settled("the sync on start", 120000);
        const rows = summary();
        const expected = [
          { name: "Alpha", host: "alpha.invalid", user: "android", port: 2201 },
          { name: "Beta", host: "beta-android.invalid", user: "b", port: 22 },
          { name: "Beta (conflict from Desktop)", host: "beta-desktop.invalid", user: "b", port: 22 },
          { name: "Delta", host: "delta.invalid", user: "d", port: 22 },
          { name: "Gamma", host: "gamma.invalid", user: "desktop", port: 22 }];
        check(JSON.stringify(rows) === JSON.stringify(expected), "Merged: " + JSON.stringify(rows));
        check(allSnippets(repo).map(row => row.script).join() === "uptime -p", "The phone's snippet edit is missing.");
        const notice = el("sync-notice").textContent;
        check(/Beta/.test(notice) && /Gamma/.test(notice) && /deleted on GitHub/.test(notice), "Notice: " + notice);
        return { rows, notice };
      }],
      ["undo last sync restores the pre-sync version; restoring the newest snapshot brings the merge back", async () => {
        const merged = summary();
        await openSettings();
        el("undo-sync").click();
        await until(() => !connection("Delta", repo), "the undo", 30000);
        const undone = summary();
        const expected = [
          { name: "Alpha", host: "alpha.invalid", user: "a", port: 2201 },
          { name: "Beta", host: "beta-desktop.invalid", user: "b", port: 22 },
          { name: "Gamma", host: "gamma.invalid", user: "desktop", port: 22 }];
        check(JSON.stringify(undone) === JSON.stringify(expected), "After undo: " + JSON.stringify(undone));
        await settled("the undone version to sync", 90000);
        check(data.snapshots[0].reason === "restore", "No snapshot before the undo.");
        el("snapshot-list").querySelector("button").click();
        await until(() => connection("Delta", repo), "the restore", 30000);
        await settled("the restored version to sync", 90000);
        check(JSON.stringify(summary()) === JSON.stringify(merged), "After restore: " + JSON.stringify(summary()));
        const reasons = data.snapshots.filter(item => item.repo === repo).map(item => item.reason);
        el("workspace-close").click();
        return { undone, reasons, expected: merged, github: githubServer.export() };
      }]
    ],

    // The same device after a restart: unlock, reopen, and notice a changed host key.
    reopen: [
      ["restart and reopen", async () => {
        await unlock();
        const local = all("").map(row => row.name).sort();
        check(JSON.stringify(local) === '["Direct","From agent","Via jump"]', "Connections: " + local);
        check(Object.hasOwn(data.workspaces, E2E.repository), "The GitHub vault was not kept.");
        check(deviceProtection.keyId === E2E.keyId, "The rotated key was not kept.");
        const { session, prompts: asked } = await openSsh("Direct");
        check(!asked.some(prompt => prompt.title.startsWith("Verify")), "A trusted host asked again.");
        await runCommand(session, "echo reopened", "reopened");
        closeTerminals();
        return { local, prompts: asked.map(prompt => prompt.title) };
      }],
      ["changed host key is refused", async () => {
        await hostStep("rehost");
        startTerminal("ssh", connection("Direct"));
        const session = terminalSession;
        await until(() => session.statusKind === "error", "the host key error", 45000);
        check(/host key has changed/.test(session.status), session.status);
        closeTerminals();
        return { status: String(session.status) };
      }]
    ]
  };

  const failedKey = "e2e-failed-" + E2E.phase;
  const stepTimeoutMs = E2E.stepTimeoutMs || 180000;
  let currentStep = 0;
  addEventListener("load", async () => {
    const steps = phases[E2E.phase];
    currentStep = Number(sessionStorage.getItem(stepKey) || 0);
    for (; currentStep < steps.length; currentStep++) {
      const [name, run] = steps[currentStep];
      sessionStorage.setItem(stepKey, String(currentStep));
      const started = Date.now();
      let timer;
      try {
        const detail = await Promise.race([
          run(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Error("Step timed out after " + stepTimeoutMs + " ms")), stepTimeoutMs);
          })
        ]);
        clearTimeout(timer);
        await report({ step: name, ok: true, ms: Date.now() - started, detail });
      } catch (error) {
        clearTimeout(timer);
        sessionStorage.setItem(failedKey, "1");
        let failureScreenshot = "";
        if (E2E.flags && (E2E.phase === "main" || E2E.phase === "reopen")) {
          const shotName = "fail-" + E2E.phase + "-" + currentStep + "-" + engine + ".png";
          try {
            await Promise.race([
              hostStep("failure-screenshot-" + E2E.phase + "-" + currentStep, { name: shotName }),
              sleep(10000)
            ]);
            failureScreenshot = shotName;
          } catch {}
        }
        const activePage = [...document.querySelectorAll("section.page")].find(s => !s.hidden)?.id || "";
        const selectedPalette = document.querySelector('#quick-open-list .palette-item[aria-selected="true"]')?.textContent?.trim() || "";
        await report({
          step: name, ok: false, ms: Date.now() - started, error: String(error?.message || error),
          ...(error?.detail ? { detail: error.detail } : {}),
          ...(failureScreenshot ? { failureScreenshot } : {}),
          activePage,
          paletteOpen: Boolean(el("quick-open")?.open),
          paletteSelected: selectedPalette,
          session: sessionDebug(terminalSession),
          tunnels: [...tunnels.values()].map(t => ({
            name: t.row?.name, starting: Boolean(t.starting), ended: Boolean(t.ended),
            status: t.status || "", forwards: t.forwards
          })),
          status: el("terminal-status")?.textContent, installStatus: el("install-key-status")?.textContent,
          toast: el("toast")?.textContent,
          sync: el("sync-status")?.textContent, syncState: el("sync-state")?.textContent,
          openDialogs: [...document.querySelectorAll("dialog[open]")].map(d => d.id),
          openPrompt: openPromptInfo(),
          terminalTail: terminalSession ? terminalTail(terminalSession) : [], prompts
        });
        if (!E2E.continueOnFailure) {
          await exit(1);
          return;
        }
        try {
          if (el("ssh-prompt")?.open) el("ssh-prompt-cancel")?.click();
        } catch {}
        try {
          for (const id of [...tunnels.keys()]) await stopTunnels(id, true);
        } catch {}
        try { closeTerminals(); } catch {}
        for (const dialog of document.querySelectorAll("dialog[open]")) {
          try { dialog.close(); } catch {}
        }
      }
    }
    const hadFailure = sessionStorage.getItem(failedKey) === "1";
    await report({ done: E2E.phase, confirmed, prompts: prompts.filter(prompt => prompt.unexpected) });
    await exit(hadFailure ? 1 : 0);
  });
})();
