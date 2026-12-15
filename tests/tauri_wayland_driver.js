// Used with scripts/check_wayland.py and an e2e build: reports what the first start shows
// when no keyring is available (Hopline must ask for a master password, never fall back).
(() => {
  if (window.top !== window) return;
  const invoke = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args);
  addEventListener("load", async () => {
    const dialog = document.getElementById("device-key-dialog");
    for (let i = 0; i < 100 && !dialog.open; i++) await new Promise(resolve => setTimeout(resolve, 100));
    await invoke("e2e_report", { text: JSON.stringify({
      dialog: dialog.open, title: document.getElementById("device-key-dialog-title").textContent,
      keyring: await platform.secureStore.available(), viewport: [innerWidth, innerHeight],
      devicePixelRatio, userAgent: navigator.userAgent.replace(/\(.*?\)/, "(…)")
    }) });
  });
})();
