// Used with scripts/check_wayland.py and an e2e build: opens the native save dialog (as
// Export backup does) so the check can see it appear. Nobody answers it; the check closes
// the app after a few seconds.
(() => {
  if (window.top !== window) return;
  addEventListener("load", async () => {
    const report = value => window.__TAURI_INTERNALS__.invoke("e2e_report", { text: JSON.stringify(value) });
    await report({ requested: "save dialog" });
    const chosen = await platform.chooseDocument({ closed: false }, true, "hopline-local.hopline-backup");
    await report({ chosen });
  });
})();
