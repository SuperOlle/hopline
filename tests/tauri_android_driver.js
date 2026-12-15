// End-to-end driver for the Tauri Android build on an emulator (tests/test_tauri_android.py).
// The test prepends `const E2E = {...}` and pushes this file to <device files>/e2e/driver.js;
// the e2e build runs it as an initialization script on every page load. Steps run in order
// and resume after a reload (lock) from sessionStorage. Reports go to
// <device files>/e2e/reports.jsonl, which the test reads with adb. When a step needs the
// test (a Storage Access Framework picker, the Back key, a screenshot, a restart), the
// driver reports `wait` and polls <device files>/e2e/flags/<name> until the test answers.
(() => {
  if (window.top !== window) return;
  const invoke = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args);
  const report = value => invoke("e2e_report", { text: JSON.stringify(value) });
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const el = id => document.getElementById(id);
  const stepKey = "e2e-step-" + E2E.phase;
  // A software-emulated CPU is slow; every wait scales with this.
  const SLOW = E2E.slow || 1;
  // Hopline's own confirmation dialog, accepted as a person would; each question is recorded.
  const confirmed = [];
  setInterval(() => {
    const dialog = el("confirm-dialog");
    if (!dialog?.open || dialog.dataset.e2e) return;
    dialog.dataset.e2e = "answered";
    confirmed.push({ title: el("confirm-title").textContent, focus: document.activeElement?.id });
    el("confirm-accept").click();
    setTimeout(() => { delete dialog.dataset.e2e; }, 300);
  }, 100);

  async function until(check, label, timeout = 30000) {
    const end = Date.now() + timeout * SLOW;
    let last;
    while (Date.now() < end) {
      try {
        const value = await check();
        if (value) return value;
      } catch (error) { last = error; }
      await sleep(150);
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
  }, 150);

  function screenText(session) {
    const buffer = session.terminal.buffer.active;
    const lines = [];
    // A phone-width terminal wraps long lines; join wrapped rows back into one line.
    for (let i = 0; i < buffer.length; i++) {
      const line = buffer.getLine(i);
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
      else lines.push(text);
    }
    return lines.join("\n");
  }
  const connection = (name, repo = "") => all(repo).find(row => row.name === name);

  async function openSsh(name) {
    const before = prompts.length;
    const row = connection(name);
    check(row, "No saved connection " + name);
    startTerminal("ssh", row);
    const session = terminalSession;
    await until(() => {
      if (session.ended || session.statusKind === "error") throw Error(session.status);
      return session.ready;
    }, "the " + name + " terminal", 90000);
    return { session, prompts: prompts.slice(before) };
  }

  async function runCommand(session, command, expected) {
    session.write(command + "\r");
    await until(() => screenText(session).split("\n").some(line => line.trim() === expected), "output " + expected);
  }

  // The same character-spacing check as the Linux build (tests/tauri_e2e_driver.js).
  const measureRun = "MMMMMMMMMMiiiiiiiiii0123456789WWWWWWWWWW";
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
    if (waitClosed) await until(() => !el("device-key-dialog").open, "the device key dialog to close", 90000);
  }

  async function unlock() {
    await until(() => el("device-key-dialog").open && el("device-key-dialog-title").textContent === "Unlock Hopline",
      "the unlock dialog", 60000);
    await submitDeviceKey({ "master-current": E2E.masterPassword });
    check(await vaultReady, "The vault did not open after unlocking.");
  }

  async function openSettings(section) {
    if (!el("workspace-tools").open) el("workspace-settings").click();
    await until(() => el("workspace-tools").open, "Workspace settings");
    if (section) {
      const tab = document.querySelector('[data-settings-tab="' + section + '"]');
      if (tab) tab.click();
    }
  }

  async function hostStep(name, details = {}, timeout = 300000) {
    await report({ wait: name, ...details });
    const flag = E2E.flags + "/" + name;
    await until(async () => {
      try { return Boolean(await platform.fileInfo(flag)); } catch { return false; }
    }, "the test to finish " + name, timeout);
    const stream = await platform.openFile(flag);
    let text = "";
    for (let bytes; (bytes = await stream.read()) !== null;) text += new TextDecoder().decode(bytes);
    await stream.close();
    return text ? JSON.parse(text) : {};
  }

  // The Storage Access Framework picker is a separate app; the test presses its buttons.
  async function pick(name, action, details) {
    const answer = await hostStep(name, details);
    check(!answer.error, answer.error);
    return action ? until(action, name + " to finish", 120000) : answer;
  }

  async function keystoreFacts() {
    const facts = await invoke("e2e_keystore");
    check(facts.present, "There is no Keystore key.");
    check(facts.encodedIsNull, "The Keystore key is exportable (getEncoded returned bytes).");
    check(facts.exportFailed, "The Keystore key could be read as a SecretKeySpec.");
    // Emulators only have a software Keystore (securityLevel 0), which only the e2e build
    // accepts; anything else must be in secure hardware.
    check(facts.insideSecureHardware || facts.securityLevel === 0, "The Keystore key is not in secure hardware.");
    return facts;
  }

  // GitHub is the stand-in from tests/github_stand_in.js (prepended by the test), offline
  // unless the phase says otherwise, so a sync on start never reaches the real GitHub.
  const githubServer = fakeGithub(E2E.repository, E2E.githubToken,
    { ...(E2E.github || {}), online: Boolean(E2E.githubOnline) });
  const repo = E2E.repository;

  // Waits until the vault has synced and nothing waits to be sent.
  async function settled(label, timeout = 90000) {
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

  const phases = {
    // The update over the hand-built app: the note, setup, then entries and a backup to Downloads.
    seed: [
      ["first run after the update shows the note and setup", async () => {
        check(await vaultReady, "The vault did not open.");
        await until(() => visible("setup-update-note"), "the update note");
        check(setupStep === 1 && !el("sync").hidden, "Setup is not shown on first run.");
        check(visible("setup-import-backup"), "Setup does not offer a backup import.");
        check(platform.secureStore.label === "Android Keystore", "Unexpected secure store label.");
        check(deviceProtection.protection === "platform", "The device key is not protected by the Keystore.");
        check(platform.capabilities.nativeBack && platform.capabilities.keyboard, "Android capabilities are missing.");
        el("setup-skip").click();
        await until(() => !el("connections").hidden, "the connections page");
        return { protection: deviceProtection.protection, keystore: await keystoreFacts(),
          origin: location.origin, userAgent: navigator.userAgent };
      }],
      ["identity, connections with a jump host, snippet", async () => {
        page("identities");
        el("new-identity").click();
        await until(() => el("identity-editor").open, "the identity editor");
        setValue("identity-name", "Tester key");
        setValue("identity-user", E2E.user);
        setValue("identity-key", E2E.userKey);
        el("identity-form").requestSubmit();
        await until(() => !el("identity-editor").open, "the identity to save", 60000);
        page("connections");
        const identity = allIdentities()[0].id;
        const save = async fields => {
          el("new").click();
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
          await until(() => !el("editor").open, "the connection to save", 60000);
        };
        await save({ name: "Direct", host: E2E.sshHost, port: E2E.sshPort, user: "", "connection-identity": identity });
        await save({ name: "Via jump", host: "127.0.0.1", port: E2E.sshPort, "connection-identity": identity,
          jumps: [connection("Direct").id] });
        page("snippets");
        el("new-snippet").click();
        await until(() => el("snippet-editor").open, "the snippet editor");
        el("snippet-form").elements.title.value = E2E.snippetTitle;
        el("snippet-form").elements.script.value = E2E.snippetScript;
        el("snippet-form").requestSubmit();
        await until(() => !el("snippet-editor").open, "the snippet to save");
        page("connections");
        return { connections: all().map(row => row.name), identities: allIdentities().map(row => row.name) };
      }],
      ["backup export to Downloads through the system picker", async () => {
        await openSettings("device");
        el("backup-vault").value = "";
        el("backup-password").value = E2E.backupPassphrase;
        el("backup-form").requestSubmit();
        await pick("saf-save", () => /Encrypted backup exported/.test(el("backup-status").textContent), { kind: "save" });
        const status = el("backup-status").textContent;
        el("workspace-close").click();
        return { status };
      }]
    ],

    // A fresh install (data and Keystore cleared) restores the backup and uses it.
    main: [
      ["first-run import from a backup file through the system picker", async () => {
        check(await vaultReady, "The vault did not open.");
        check(setupStep === 1, "Setup is not shown on first run.");
        check(!visible("setup-update-note"), "The update note showed on a fresh install.");
        el("setup-import-backup").click();
        await pick("saf-open", () => el("backup-import-dialog").open, { kind: "open", name: E2E.backupName });
        el("backup-import-password").value = E2E.backupPassphrase;
        el("backup-import-form").requestSubmit();
        await until(() => setupStep === 0 && !el("connections").hidden, "the import to finish", 120000);
        const message = el("toast").textContent;
        check(/Imported 2 connections, 1 identities, and 1 snippets/.test(message), "Import said: " + message);
        check(connection("Via jump").jumpHostId === connection("Direct").id, "The jump link was not restored.");
        return { message, protection: deviceProtection.protection };
      }],
      ["SSH with a passphrase key, host trust, snippet and terminal spacing", async () => {
        // The first connection asks for the notification permission (Android 13+); the test
        // presses Allow in the system dialog.
        askBackgroundPermission();
        await hostStep("notifications-allow");
        check(await platform.backgroundPermission(), "Notifications are not allowed.");
        check(el("tunnels-notifications-off").hidden, "The notifications-off note is shown.");
        const { session, prompts: asked } = await openSsh("Direct");
        const verify = asked.find(prompt => prompt.title.startsWith("Verify"));
        check(verify && verify.description.includes(E2E.fingerprint), "The host fingerprint was not shown.");
        check(asked.some(prompt => prompt.title.startsWith("Unlock SSH key")), "The key passphrase was not asked.");
        await runCommand(session, "echo hop-$((6*7))", "hop-42");
        // The native core (russh) on Android, with the hybrid post-quantum key exchange.
        check(session.native && session.hops?.length === 1, "The native SSH engine was not used.");
        check(session.hops[0].kex === "mlkem768x25519-sha256", "Key exchange: " + session.hops[0].kex);
        check(session.hops[0].fingerprint === E2E.fingerprint, "Fingerprint: " + session.hops[0].fingerprint);
        await runCommand(session, "echo " + measureRun, measureRun);
        await sleep(500);
        const font = terminalMetrics(session);
        const css = getComputedStyle(session.terminal.element).fontFamily;
        const plain = text => text.replace(/["'\s]/g, "");
        check(font.option === terminalFontFamily && plain(css) === plain(terminalFontFamily),
          "Terminal font option " + font.option + " and CSS " + css + " differ.");
        checkTerminalMetrics(font);
        await hostStep("screenshot", { name: "terminal-android.png" });
        // Phone/touch footer: touch key row plus a fixed-height suggestion row above it;
        // typing so suggestions appear and disappear must not change terminal height or send a PTY resize.
        check(!el("terminal-keys").hidden && el("terminal-footer").classList.contains("with-keys"),
          "Phone footer should keep the touch key row.");
        check(!el("terminal-suggestions").hidden && el("terminal-suggestions").hasAttribute("data-empty"),
          "Suggestions row should keep its fixed height while empty.");
        check(el("terminal-suggestions").getBoundingClientRect().bottom <= el("terminal-keys").getBoundingClientRect().top + 1,
          "Suggestions row should appear above the touch key row.");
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
          await sleep(200);
          check(!el("terminal-suggestions").hidden && !el("terminal-suggestions").hasAttribute("data-empty"),
            "Suggestions are not shown.");
          assertSteady("suggestions appeared");
          session.write("zzqx");
          await until(() => screenText(session).includes(E2E.snippetTitle.slice(0, 7) + "zzqx") &&
            session.suggestions.matches.length === 0 &&
            el("terminal-suggestions").children.length === 0 &&
            el("terminal-suggestions").hasAttribute("data-empty"),
            "suggestions to clear");
          await sleep(200);
          check(!el("terminal-suggestions").hidden, "Suggestions row collapsed when empty.");
          assertSteady("suggestions disappeared");
          for (let i = 0; i < 4; i++) session.write("\x7f");
          item = await until(() => hasSnippetChip() && session.suggestions.matches.find(match => match.script === E2E.snippetScript),
            "the snippet suggestion to return");
          await sleep(200);
          assertSteady("suggestions returned");
        } finally {
          session.shell.resize = origResize;
          session.fit.fit = origFit;
        }
        check(session.complete(item), "The snippet could not be inserted.");
        session.write("\r");
        await until(() => screenText(session).split("\n").some(line => line.trim() === E2E.snippetOutput), "snippet output");
        return { prompts: asked.map(prompt => prompt.title), font };
      }],
      ["Back closes the terminal view first", async () => {
        check(!el("terminal").hidden, "The terminal is not shown.");
        await hostStep("back");
        await until(() => !el("connections").hidden, "Back to return to Connections");
        closeTerminals();
        return { page: "connections" };
      }],
      ["phone list density (7+ rows visible) and tap row -> detail view -> Terminal", async () => {
        page("connections");
        const orig = [...all("")];
        const extras = Array.from({ length: 6 }, (_, i) => profile({
          id: "density-" + i, name: "Node " + (i + 1), host: "10.0.0." + (i + 10), port: 22, user: "ops"
        }));
        await updateData({ ...data, scratch: [...orig, ...extras] });
        render();
        await sleep(300);
        const navTop = document.querySelector(".sidebar").getBoundingClientRect().top;
        const cards = [...document.querySelectorAll(".connection-row")];
        const visibleRows = cards.filter(c => {
          const r = c.getBoundingClientRect();
          return r.top >= 0 && r.bottom <= navTop + 1;
        }).length;
        await hostStep("screenshot-phone-list", { name: "phone-list-android.png" });
        check(cards.length === 8 && visibleRows >= 7,
          "Expected >= 7 visible rows out of 8 on phone, got " + visibleRows + " (viewport " + window.innerWidth + "x" + window.innerHeight + ")");
        await updateData({ ...data, scratch: orig });
        render();
        await sleep(200);
        // Tap Direct row -> opens connection detail -> tap Terminal -> opens SSH session
        const directRow = await until(() => document.querySelector('.connection-row[data-connection-id="' + connection("Direct").id + '"]'), "Direct row");
        directRow.click();
        await until(() => el("connection-detail").open && el("detail-name").textContent === "Direct", "connection detail view");
        el("detail-terminal").click();
        await until(() => !el("connection-detail").open && !el("terminal").hidden && terminalSession?.ready, "terminal from detail view", 90000);
        closeTerminals();
        page("connections");
        return { visibleRows, viewport: window.innerWidth + "x" + window.innerHeight };
      }],
      ["jump host connection", async () => {
        const { session, prompts: asked } = await openSsh("Via jump");
        await runCommand(session, "echo jumped-$((40+2))", "jumped-42");
        check(session.hops?.map(hop => hop.name + ":" + hop.kex).join() ===
          "Direct:mlkem768x25519-sha256,Via jump:mlkem768x25519-sha256", "Hops: " + JSON.stringify(session.hops));
        closeTerminals();
        return { prompts: asked.map(prompt => prompt.title), hops: session.hops };
      }],
      ["tunnel through the native core, in the foreground", async () => {
        page("connections");
        edit(connection("Direct"));
        await until(() => el("editor").open, "the connection editor");
        el("connection-forward-add").click();
        setValue("connection-forward-1-localPort", String(E2E.tunnelPort));
        setValue("connection-forward-1-remoteHost", "127.0.0.1");
        setValue("connection-forward-1-remotePort", String(E2E.httpPort));
        el("profile-form").requestSubmit();
        await until(() => !el("editor").open, "the tunnel to save", 60000);
        const directRow = await until(() => document.querySelector('.connection-row[data-connection-id="' + connection("Direct").id + '"]'), "the Direct row");
        directRow.click();
        await until(() => el("connection-detail").open && !el("detail-tunnels-toggle").hidden, "detail view with Start tunnels");
        el("detail-tunnels-toggle").click();
        el("detail-close").click();
        const entry = await until(() => {
          const value = tunnels.get(connection("Direct").id);
          if (value?.ended) throw Error(value.status);
          if (value?.forwards[0]?.error) throw Error(value.forwards[0].error);
          return value?.forwards[0]?.id && value;
        }, "the tunnel to start", 60000);
        // The test reaches the tunnel's port on the emulator through adb forward.
        const fetched = await hostStep("tunnel", { port: E2E.tunnelPort });
        await until(() => tunnelStatus.some(row => row.id === entry.forwards[0].id && row.bytesIn > 0), "the byte counters", 20000);
        await hostStep("screenshot-tunnels", { name: "tunnels-android.png" });
        el("tunnels-close").click();
        return { fetched };
      }],
      ["tunnel and session keep running in the background; Stop all from the notification", async () => {
        const entry = tunnels.get(connection("Direct").id);
        check(entry && !entry.ended, "The tunnel is not running.");
        const { session } = await openSsh("Via jump");
        await runCommand(session, "echo still-$((20+22))", "still-42");
        page("connections");
        // The test sends Hopline to the background, fetches through the tunnel for five
        // minutes, then presses Stop all in the notification and brings Hopline back.
        const background = await hostStep("background", { port: E2E.tunnelPort, notification: "Hopline: 1 tunnel, 1 session" },
          1800000);
        await until(() => entry.ended && session.ended, "the tunnel and the session to end", 60000);
        check(entry.status === stoppedFromNotification && !entry.failed, "Tunnel status: " + entry.status);
        check(!(await platform.forwards()).length, "Tunnels still listen.");
        renderTunnels(true);
        await sleep(300);
        check(/Stopped from the notification/.test(el("tunnels-list").textContent), "The list does not say why it stopped.");
        await hostStep("screenshot-stopped", { name: "tunnels-stopped-android.png" });
        el("tunnels-close").click();
        stopTunnels(connection("Direct").id);
        closeTerminals();
        edit(connection("Direct"));
        await until(() => el("editor").open, "the connection editor");
        el("connection-forward-list").querySelector('[aria-label="Remove tunnel 1"]').click();
        el("profile-form").requestSubmit();
        await until(() => !el("editor").open, "the tunnel to be removed", 60000);
        check(connection("Direct").forwards === undefined, "Tunnels left: " + JSON.stringify(connection("Direct")));
        return background;
      }],
      ["local terminal", async () => {
        startTerminal("local");
        const session = terminalSession;
        await until(() => {
          if (session.statusKind === "error") throw Error(session.status);
          return session.ready;
        }, "the local shell", 60000);
        await runCommand(session, "echo local-$((2+3))", "local-5");
        await runCommand(session, "pwd", E2E.deviceFiles);
        closeTerminals();
        return { directory: E2E.deviceFiles };
      }],
      ["SFTP upload and download, import and save through the system picker", async () => {
        page("connections");
        openTransfer(connection("Direct"));
        await until(() => files.remote.path && !fileBusy, "the remote listing", 90000);
        const remoteNames = files.remote.entries.map(entry => entry.name);
        check(remoteNames.includes("remote.txt"), "SFTP list: " + remoteNames);
        check(files.local.entries.some(entry => entry.name === "upload.txt"), "Device files do not list upload.txt.");
        files.local.selected = "upload.txt";
        copyFile("upload");
        await until(() => /Upload complete/.test(el("transfer-status").textContent), "the upload", 90000);
        files.remote.selected = "remote.txt";
        copyFile("download");
        await until(() => /Download complete/.test(el("transfer-status").textContent), "the download", 90000);
        check(files.local.entries.some(entry => entry.name === "remote.txt"), "The download is not listed.");
        // Save the downloaded device file to Downloads (ACTION_CREATE_DOCUMENT).
        files.local.selected = "remote.txt";
        renderFiles();
        el("file-export").click();
        await pick("saf-save", () => /Saved to your device/.test(el("transfer-status").textContent),
          { kind: "save", name: "remote.txt" });
        // Import a file from Downloads into device files (ACTION_OPEN_DOCUMENT).
        el("file-import").click();
        await pick("saf-open", () => files.local.entries.some(entry => entry.name === E2E.importName) && !fileBusy,
          { kind: "open", name: E2E.importName });
        el("transfer-close").click();
        return { remote: remoteNames, local: files.local.entries.map(entry => entry.name) };
      }],
      ["GitHub Sync against a stand-in: setup, automatic sync, Resync with the vault name, switching", async () => {
        check(!el("pull") && !el("push"), "Pull or Push is still offered.");
        githubServer.setOnline(true);
        const { status } = await setupVault("E2E emulator");
        check(/Synced 0 connections/.test(status), status);

        page("connections");
        el("new").click();
        await until(() => el("editor").open, "the connection editor");
        setValue("name", "Repo box");
        setValue("host", "repo.invalid");
        el("profile-form").requestSubmit();
        await until(() => !el("editor").open, "the repository connection", 60000);
        await until(() => githubServer.files().length === 2, "the change to sync by itself", 60000);
        await settled("the automatic sync");

        // Resync: a change made offline is listed, then replaced after typing the vault name.
        githubServer.setOnline(false);
        await editConnection("Repo box", { name: "Local only edit" });
        await until(() => /^Offline, 1 change waiting/.test(el("sync-state").textContent), "the offline line", 60000);
        githubServer.setOnline(true);
        page("sync");
        el("resync").click();
        await until(() => el("resync-warning").open && /Local only edit/.test(el("resync-losses").textContent), "the list of losses", 90000);
        setValue("resync-name", repo);
        el("resync-confirm").click();
        await until(() => /Resynced from GitHub/.test(el("sync-status").textContent), "the resync", 90000);
        check(connection("Repo box", repo), "Resync did not restore GitHub's version.");
        check(data.snapshots[0]?.reason === "resync", "Resync did not keep a snapshot.");

        check(await switchVault(""), "Could not open the local vault.");
        const local = all().map(row => row.name).sort();
        check(await switchVault(repo), "Could not open the GitHub vault.");
        const remote = all().map(row => row.name);
        check(await switchVault(""), "Could not return to the local vault.");
        page("connections");
        return { local, remote, files: githubServer.files(), requests: githubServer.requests.length };
      }],
      ["enable master password and lock", async () => {
        await openSettings("security");
        el("master-enable").click();
        await submitDeviceKey({ "master-new": E2E.masterPassword, "master-confirm": E2E.masterPassword, "master-idle": "5" });
        check(deviceProtection.protection === "both", "Protection is " + deviceProtection.protection);
        sessionStorage.setItem(stepKey, String(currentStep + 1));
        await report({ step: "enable master password and lock", ok: true, detail: { protection: deviceProtection.protection } });
        el("lock-device").click();
        await sleep(120000 * SLOW);
        throw Error("Locking did not reload the page.");
      }],
      ["unlock and rotate the device key", async () => {
        await unlock();
        const before = deviceProtection.keyId;
        await openSettings("security");
        el("rotate-device-key").click();
        await submitDeviceKey({ "master-current": E2E.masterPassword });
        await until(() => /rotated/.test(el("device-key-rotation-status").textContent), "the rotation", 120000);
        check(deviceProtection.keyId && deviceProtection.keyId !== before, "The key id did not change.");
        el("workspace-close").click();
        check(all("").length === 2 && allSnippets("").length === 1, "Data changed after rotation.");
        return { keyId: deviceProtection.keyId, keystore: await keystoreFacts() };
      }]
    ],

    // The two-device test (tests/test_two_devices.py), phone side.
    "two-a": [
      ["phone joins the vault with the desktop's key and edits the same entries", async () => {
        check(await vaultReady, "The vault did not open.");
        await setupVault("Emulator", E2E.vaultKey);
        check(JSON.stringify(summary().map(row => row.name)) === '["Alpha","Beta","Gamma"]', JSON.stringify(summary()));
        await editConnection("Alpha", { user: "android" });
        await editConnection("Beta", { host: "beta-android.invalid" });
        await setMobile(all(repo).filter(row => row.name !== "Gamma"), repo);
        await saveConnection(profile({ id: crypto.randomUUID(), name: "Delta", host: "delta.invalid", user: "d", port: 22 }), undefined, repo);
        const snippet = allSnippets(repo)[0];
        await setSnippets([{ ...snippet, script: "uptime -p" }], repo);
        await settled("the phone's changes to sync", 120000);
        return { entries: summary(), github: githubServer.export() };
      }]
    ],
    "two-b": [
      ["phone syncs on start and ends with the same vault as the desktop", async () => {
        check(await vaultReady, "The vault did not open.");
        await settled("the sync on start", 120000);
        check(JSON.stringify(summary()) === JSON.stringify(E2E.expected), "Phone: " + JSON.stringify(summary()));
        return { entries: summary() };
      }]
    ],

    // After `am force-stop` and a new start: the vault still opens.
    reopen: [
      ["restart, unlock and reconnect", async () => {
        await unlock();
        const names = all("").map(row => row.name).sort();
        check(JSON.stringify(names) === '["Direct","Via jump"]', "Connections: " + names);
        check(deviceProtection.keyId === E2E.keyId, "The rotated key was not kept.");
        const { session, prompts: asked } = await openSsh("Direct");
        check(!asked.some(prompt => prompt.title.startsWith("Verify")), "A trusted host asked again.");
        await runCommand(session, "echo reopened", "reopened");
        closeTerminals();
        return { connections: names, keystore: await keystoreFacts() };
      }]
    ]
  };

  let currentStep = 0;
  addEventListener("load", async () => {
    const steps = phases[E2E.phase];
    currentStep = Number(sessionStorage.getItem(stepKey) || 0);
    try {
      for (; currentStep < steps.length; currentStep++) {
        const [name, run] = steps[currentStep];
        sessionStorage.setItem(stepKey, String(currentStep));
        const started = Date.now();
        const detail = await run();
        await report({ step: name, ok: true, ms: Date.now() - started, detail });
      }
      await report({ done: E2E.phase, confirmed, prompts: prompts.filter(prompt => prompt.unexpected) });
    } catch (error) {
      await report({ step: steps[currentStep]?.[0], ok: false, error: String(error?.message || error),
        status: el("terminal-status")?.textContent, toast: el("toast")?.textContent,
        sync: el("sync-status")?.textContent, syncState: el("sync-state")?.textContent, prompts });
    }
  });
})();
