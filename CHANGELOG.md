# Changelog

## 1.0.3

- **Tunnels & prompts:** tracked tunnel startup completion explicitly (`starting`) and ensured failed forwards always surface a non-empty error reason; settled `#ssh-prompt` cleanly on `close` so programmatic dialog closure cannot wedge subsequent SSH prompts.
- **CI & e2e reliability:** waited for all tunnel forwards to finish settling and allocated fresh distinct ports on demand, guarded Quick Open selection and terminal startup against hover drift and silent errors, stopped leaked tunnels on step failure, and captured failure screenshots and diagnostics automatically.

## 1.0.2

- **Documentation (MCP):** documented Hopline's optional local MCP endpoint for AI agents in `README.md` (tool list, security boundaries, `Needs review` safeguard, generic client configuration, token revocation, and a screenshot of the MCP settings panel).
- **Releases & CI:** attached only the Windows installer (`*-setup.exe`) to GitHub Releases instead of the raw `hopline.exe`, and made headless Chromium startup in browser tests more resilient with a longer timeout, stderr diagnostics, and one clean retry.

## 1.0.1

- **MCP server (Windows):** gracefully half-close and drain unread request bodies on early HTTP rejections (400/401/403/404/405/415/501) so clients receive the complete HTTP response instead of a TCP connection reset (`WSAECONNRESET`).

## 1.0.0 – first public release

First public release of Hopline for Linux, Windows and Android.

- **One connection list across desktop and phone:** save servers once and open a terminal, browse files, or start port-forwarding tunnels from the same row.
- **Native Rust SSH engine:** hybrid post-quantum key exchange (ML-KEM-768 + X25519) with strict key exchange, AEAD ciphers (AES-GCM and ChaCha20-Poly1305), OpenSSH Ed25519/ECDSA/RSA keys, password and keyboard-interactive login, and local shell terminals on every platform.
- **Jump hosts and tunnels:** route connections through up to four jump hosts and run up to 16 local port forwards (`ssh -L`) per connection, with background session and tunnel persistence on Android.
- **Side-by-side terminals:** split wide desktop and tablet screens into two resizable panes with independent tab strips, drag-to-split, and keyboard focus switching (`Ctrl+Alt+←` / `Ctrl+Alt+→`).
- **Quick Open, suggestions, snippets, and sudo fill:** `Ctrl+K` fuzzy search across connections, snippets and actions; shell-history and snippet command suggestions in the terminal; opt-in one-click identity password fill at `sudo` prompts.
- **SFTP files and built-in text editor:** side-by-side local and server file browser with upload, download, and an in-place UTF-8 text editor (up to 1 MiB) with language detection and syntax checks.
- **OpenSSH import and key management:** preview and import `~/.ssh/config` (including `ProxyJump`, `LocalForward`, `Include`, and keys), generate Ed25519 keys, and install public keys onto servers with key-only sign-in verification.
- **Encrypted GitHub sync and recovery:** sync connections, identities and snippets through your own private GitHub repository using AES-256-GCM encryption, field-level three-way merge with conflict copies, 10 local snapshots per vault with Undo, 30-day synced trash, per-entry and whole-vault Git history restore, and passphrase-encrypted `.hopline-backup` export/import.
- **OS keystore protection and optional AI agent access:** device keys protected by Linux Secret Service, Windows Credential Manager, Android Keystore (StrongBox / TEE), or a master password with idle lock and key rotation; optional local MCP server (`127.0.0.1`) for AI clients.
