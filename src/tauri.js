"use strict";

// Hopline platform adapter for the Tauri 2 shell (app/tauri) on Linux, Windows and Android. It implements
// PLATFORM.md with the shell's own commands; see tauri/src/lib.rs. Bytes travel raw:
// sockets and the local terminal are pushed through Tauri channels, files are pulled.
function tauriAdapter(tauri) {
  if (!tauri?.core?.invoke) return null;
  const { invoke, Channel } = tauri.core;
  const failure = "Hopline could not complete this operation.";
  const message = error => typeof error === "string" ? error : error?.message || failure;
  // A reload (lock, restart, or Android activity recreation) is a new page: close orphaned
  // streams/shells, while keeping active tunnels alive across activity recreation (lock passes
  // closeAll=true via restart(true) before reloading).
  const reset = invoke("session_reset", { closeAll: false }).catch(() => {});
  async function call(command, args, options) {
    await reset;
    try { return await invoke(command, args, options); }
    catch (error) { throw Error(message(error)); }
  }
  const asBytes = value => value instanceof ArrayBuffer ? new Uint8Array(value) :
    value instanceof Uint8Array ? value : Uint8Array.from(value ?? []);
  // Writes send the bytes as the raw request body and name the handle in a header.
  const rawWrite = (command, id, bytes) => call(command,
    bytes.byteOffset || bytes.byteLength !== bytes.buffer.byteLength ? bytes.slice() : bytes,
    { headers: { "x-hopline-handle": String(id) } });
  const write = (id, bytes) => rawWrite("stream_write", id, bytes);
  function base64(bytes) {
    let text = "";
    for (let offset = 0; offset < bytes.length; offset += 32768)
      text += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
    return btoa(text);
  }

  // sshNative: the Rust SSH core (tauri/src/ssh/). The core asks the page about host keys and
  // credentials while connecting; `ask` answers (null cancels) and `closed` hears why a
  // connection ended.
  async function sshConnect(hops, ask, closed) {
    const events = new Channel();
    let ended = false;
    events.onmessage = async event => {
      if (event?.kind === "closed") {
        if (!ended) { ended = true; closed?.(event.reason); }
        return;
      }
      if (event?.kind !== "ask") return;
      let answer = null;
      try { answer = await ask(event.ask); } catch { answer = null; }
      await call("ssh_answer", { id: event.id, answer: answer ?? null }).catch(() => {});
    };
    return call("ssh_connect", { hops, events });
  }

  // The terminal pushes output; listen() delivers it as it arrives instead of through read().
  async function sshShell(connection, columns, rows) {
    const queue = [];
    let ended = false, closed = false, listener = null, id = 0;
    let pendingAck = 0, ackTimer = 0;
    const flushAck = () => {
      ackTimer = 0;
      if (!pendingAck || closed || !id) return;
      const bytes = pendingAck;
      pendingAck = 0;
      call("ssh_shell_ack", { id, bytes }).catch(() => {});
    };
    const ack = n => {
      if (!n || closed) return;
      pendingAck += n;
      if (pendingAck >= 32768) {
        if (ackTimer) { clearTimeout(ackTimer); ackTimer = 0; }
        flushAck();
      } else if (!ackTimer) {
        ackTimer = setTimeout(flushAck, 16);
      }
    };
    const channel = new Channel();
    channel.onmessage = chunk => {
      if (chunk == null) {
        ended = true;
        listener?.end();
      } else {
        const bytes = asBytes(chunk);
        if (listener) listener.data(bytes, () => ack(bytes.length));
        else queue.push(bytes);
      }
    };
    id = await call("ssh_open_shell", { connection, columns, rows, channel });
    return {
      listen(data, end) {
        listener = { data, end };
        for (const chunk of queue.splice(0)) data(chunk, () => ack(chunk.length));
        if (ended) end();
      },
      async write(bytes) {
        if (closed || ended) throw Error("The connection is closed.");
        await rawWrite("ssh_write", id, bytes);
      },
      resize: (columns, rows) => call("ssh_resize", { id, columns, rows }),
      close() {
        closed = true;
        if (ackTimer) { clearTimeout(ackTimer); ackTimer = 0; }
      }
    };
  }

  function fileStream(id, durable) {
    let closed = false;
    return {
      async read() {
        const chunk = asBytes(await call("stream_read", { id }));
        return chunk.length ? chunk : null;
      },
      write: bytes => write(id, bytes),
      async close() {
        if (closed) return;
        closed = true;
        const done = call("stream_close", { id });
        if (durable) await done; else await done.catch(() => {});
      }
    };
  }

  // Bytes arrive on a channel; read() never waits, like the desktop bridge's polling.
  async function pushedStream(command, args) {
    const queue = [];
    let ended = false, closed = false;
    const channel = new Channel();
    channel.onmessage = chunk => {
      if (chunk == null) ended = true;
      else queue.push(asBytes(chunk));
    };
    const id = await call(command, { ...args, channel });
    return {
      async read() {
        let out = null;
        if (queue.length > 1) {
          const joined = new Uint8Array(queue.reduce((size, chunk) => size + chunk.length, 0));
          let offset = 0;
          for (const chunk of queue.splice(0)) { joined.set(chunk, offset); offset += chunk.length; }
          out = joined;
        } else if (queue.length) {
          out = queue.shift();
        }
        if (out) return out;
        return ended || closed ? null : new Uint8Array();
      },
      ack(bytes) {
        if (!closed && bytes > 0) call("stream_ack", { id, bytes }).catch(() => {});
      },
      async write(bytes) {
        if (closed) throw Error("The connection is closed.");
        await write(id, bytes);
      },
      resize: (columns, rows) => call("stream_resize", { id, columns, rows }),
      async close() {
        if (closed) return;
        closed = true;
        await call("stream_close", { id }).catch(() => {});
      }
    };
  }

  // The same adapter serves Linux (tauri://localhost), Android and Windows (both
  // http://tauri.localhost; WebView2 names Windows in its user agent).
  const windows = /Windows/.test(navigator.userAgent);
  const android = location.origin === "http://tauri.localhost" && !windows;
  const androidOnly = android ? {
    leave: () => call("app_leave"),
    showKeyboard: () => call("keyboard_show").catch(() => {})
  } : {};
  // Windows: the shells to choose from (PowerShell, cmd, WSL distributions).
  const windowsOnly = windows ? { localShells: () => call("local_shells") } : {};
  // The page joins device-file paths with "/" below the home folder; the shell accepts both
  // separators on Windows and answers with "\", turned into "/" here (C:/Users/me/file.txt).
  const slashes = text => windows && typeof text === "string" ? text.replaceAll("\\", "/") : text;

  return {
    capabilities: Object.freeze({ localShell: true, mcp: true, secureStore: true,
      deviceFiles: true, vaultFiles: true, nativeDocuments: true, sshNative: true,
      sshConfigDefault: !android, windows,
      ...(android ? { nativeBack: true, keyboard: true, fullPageEditor: true, mcpPortForwarding: true } : {}) }),
    ...androidOnly,
    ...windowsOnly,
    takeUpdateNotice: () => call("update_notice"),
    deviceName: () => call("device_name"),
    backgroundPermission: () => call("background_permission"),
    sshKeyCheck: key => call("ssh_key_check", { key }),
    sshKeyGenerate: comment => call("ssh_key_generate", { comment: comment || null }),
    sshKeyDecrypt: (key, passphrase) => call("ssh_key_decrypt", { key, passphrase }),
    sshConfigRead: (reference = null) => call("ssh_config_read", { reference }),
    sshConfigReadKey: path => call("ssh_config_read_key", { path }),
    sshConfigClearKeys: () => call("ssh_config_clear_keys").catch(() => {}),
    openExternal: url => call("open_external", { url }),
    openPty: (columns, rows, localShell) => pushedStream("pty_open", { columns, rows, localShell: localShell || null }),
    sshConnect,
    sshClose: connection => call("ssh_close", { id: connection }).catch(() => {}),
    sshShell,
    sshExec: async (connection, command, timeoutMs) =>
      asBytes(await call("ssh_exec", { connection, command, timeoutMs })),
    sftpOpen: connection => call("sftp_open", { connection }),
    sftpList: (id, path) => call("sftp_list", { id, path }),
    sftpReadText: async (id, path) => asBytes(await call("sftp_read_text", { id, path })),
    sftpSaveText: (id, path, original, updated) =>
      call("sftp_save_text", { id, path, original: base64(original), updated: base64(updated) }),
    sftpDownloadOpen: (id, path) => call("sftp_download_open", { id, path }),
    sftpRead: async file => asBytes(await call("sftp_read", { file })),
    sftpUploadOpen: (id, temporary) => call("sftp_upload_open", { id, temporary }),
    sftpWrite: (file, bytes) => rawWrite("sftp_write", file, bytes),
    sftpUploadFinish: (file, path) => call("sftp_upload_finish", { file, path }),
    sftpFileClose: file => call("sftp_file_close", { file }).catch(() => {}),
    forwardStart: (connection, localPort, remoteHost, remotePort) =>
      call("ssh_forward_start", { connection, localPort, remoteHost, remotePort }),
    forwardStop: id => call("ssh_forward_stop", { id }),
    forwards: () => call("ssh_forwards"),
    openVaultFile: async (path, create) => fileStream(await call("vault_open", { path, create }), create),
    removeVaultFile: path => call("vault_remove", { path }),
    listVaultFiles: () => call("vault_list"),
    storageRoot: async () => slashes(await call("storage_root")),
    canonicalFile: async path => slashes(await call("file_canonical", { path })),
    listFiles: path => call("file_list", { path }),
    fileInfo: path => call("file_info", { path }),
    openFile: async path => fileStream(await call("file_open", { path }), false),
    createFile: async path => fileStream(await call("file_create", { path }), true),
    moveFile: (source, target) => call("file_move", { source, target }),
    deleteFile: path => call("file_delete", { path }),
    async chooseDocument(session, saving, name = "") {
      const reference = await call("document_choose", { saving, name });
      return session.closed ? null : reference;
    },
    documentName: reference => reference.slice(reference.indexOf(":") + 1),
    openDocument: async (reference, write) => fileStream(await call("document_open", { reference, write }), write),
    secureStore: {
      label: android ? "Android Keystore" : windows ? "Windows Credential Manager" : "System keyring",
      available: () => call("secure_available"),
      wrap: async bytes => identityBytes(await call("secure_wrap", { value: deviceKeyBase64(bytes) })),
      unwrap: async blob => identityBytes(await call("secure_unwrap", { value: deviceKeyBase64(blob) }))
    },
    restart: async (closeAll = false) => {
      if (closeAll) await invoke("session_reset", { closeAll: true }).catch(() => {});
      location.reload();
    },
    mcpStart: (token, port) => call("mcp_start", { token, port }),
    mcpStop: () => call("mcp_stop"),
    async mcpServe(session, receive) {
      const signal = session.controller.signal;
      const channel = new Channel();
      channel.onmessage = async request => {
        let answer = [503, null];
        if (!signal.aborted) {
          try { answer = await receive(request.body, request.deadline); }
          catch { answer = [500, null]; }
        }
        await call("mcp_complete", { id: request.id, status: answer[0],
          body: answer[1] == null ? null : JSON.stringify(answer[1]) }).catch(() => {});
      };
      await call("mcp_listen", { channel });
      await new Promise(resolve => signal.aborted ? resolve() : signal.addEventListener("abort", resolve, { once: true }));
      await call("mcp_unlisten").catch(() => {});
    }
  };
}
