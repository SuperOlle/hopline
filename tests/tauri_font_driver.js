// Used with scripts/check_wayland.py and an e2e build, on your real display: with throwaway
// data and no keyring it sets a throwaway master password, opens a local terminal, prints a
// run of wide and narrow letters and reports whether the terminal cells fit the drawn glyphs
// (at your display scale). xterm's old default font is measured too, for comparison, and the
// terminal is left with Hopline's font on screen so check_wayland.py --screenshot can save it.
(() => {
  if (window.top !== window) return;
  const invoke = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args);
  const report = value => invoke("e2e_report", { text: JSON.stringify(value) });
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const el = id => document.getElementById(id);
  const run = "MMMMMMMMMMiiiiiiiiii0123456789WWWWWWWWWW";

  async function until(test, label, timeout = 30000) {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) {
      try { const value = await test(); if (value) return value; } catch {}
    }
    throw Error("Timed out waiting for " + label);
  }

  // Same measurement as tauri_e2e_driver.js terminalMetrics.
  function metrics(session) {
    const element = session.terminal.element;
    const cell = element.querySelector(".xterm-screen").getBoundingClientRect().width / session.terminal.cols;
    const row = [...element.querySelectorAll(".xterm-rows > div")].findLast(div => div.textContent.includes(run));
    const nodes = [];
    for (let walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT), node; (node = walker.nextNode());) nodes.push(node);
    const at = offset => {
      for (const node of nodes) {
        if (offset <= node.data.length) return [node, offset];
        offset -= node.data.length;
      }
      return [nodes.at(-1), nodes.at(-1).data.length];
    };
    const start = nodes.map(node => node.data).join("").lastIndexOf(run);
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
    const result = { cell: round(cell), rendered: round(rendered), glyph: round(glyph), font: style.fontFamily };
    result.fits = Math.abs(glyph - cell) <= 1 && Math.abs(rendered - cell) * run.length <= 1;
    return result;
  }

  addEventListener("load", async () => {
    try {
      const dialog = el("device-key-dialog");
      await until(() => dialog.open, "the device key dialog");
      const password = "throwaway font check " + Math.random().toString(36).slice(2);
      el("master-new").value = el("master-confirm").value = password;
      el("master-idle").value = "60";
      el("device-key-form").requestSubmit();
      await until(() => !dialog.open, "the device key dialog to close", 60000);
      if (!(await vaultReady)) throw Error("The vault did not open.");
      el("setup-skip")?.click();
      startTerminal("local");
      const session = terminalSession;
      await until(() => session.ready, "the local terminal");
      session.write("echo " + run + "\r");
      await until(() => [...session.terminal.element.querySelectorAll(".xterm-rows > div")]
        .some(div => div.textContent.trim() === run), "the measuring text");
      await sleep(300);
      const hopline = metrics(session);
      session.terminal.options.fontFamily = "courier-new, courier, monospace";
      await sleep(300);
      const xtermDefault = metrics(session);
      session.remeasureFont();
      await sleep(300);
      const restored = metrics(session);
      await report({ hopline, xtermDefault, restored, devicePixelRatio, cols: session.terminal.cols,
                     userAgent: navigator.userAgent.replace(/\(.*?\)/, "(…)") });
    } catch (error) {
      await report({ error: String(error) });
    }
  });
})();
