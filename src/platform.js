"use strict";

// The Tauri adapter (src/tauri.js) exposes this contract on Linux and Android; see PLATFORM.md.
// Outside Tauri (a plain browser, used by tests) the page runs without device features.
const platform = (typeof tauriAdapter === "function" && tauriAdapter(globalThis.__TAURI__)) || {
    capabilities: Object.freeze({}),
    secureStore: { label: "", available: async () => false },
    restart: () => location.reload()
  };

function platformStream(handle, failure) {
  if (!handle) throw Error(failure);
  return {
    async read() {
      const value = await handle.read();
      if (value === "!") throw Error("Hopline could not read the connection or file.");
      return value == null ? null : Uint8Array.from(atob(value), char => char.charCodeAt(0));
    },
    async write(bytes) {
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      if (!await handle.write(btoa(binary))) throw Error("Hopline could not write to the connection or file.");
    },
    resize: (columns, rows) => handle.resize(columns, rows),
    close: () => handle.close()
  };
}
