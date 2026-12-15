# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

Tauri 2 shell with one HTML/CSS/JS page in the system WebView: WebKitGTK on Linux, WebView2 on Windows, Android System WebView on Android. The same page serves desktop and phone, so layouts must adapt from a 390 px phone to a wide desktop window.

## Users

Homelab owners and IT people who manage a handful to a few dozen Linux hosts (Proxmox, NAS, Pi-hole, Docker hosts, Home Assistant) and who use or have used XPipe or Termius. The primary user is a homelab operator at a Linux workstation; the phone is used to reach the same servers and web UIs (through tunnels) when away from the desk.

The job: get to the right server, shell, file or tunnel fast, through jump hosts when needed, with the same saved setup on every device.

## Product Purpose

Hopline is an SSH client and connection manager: saved connections, identities and snippets; terminals (SSH and local shell); jump-host chains; local port forwarding; SFTP with a text editor; and encrypted vaults synced through the user's own private GitHub repository. Success means the user never has to re-enter a host or credential on a new device, and never loses data to sync.

## Positioning

- Same app and same data on desktop and phone, synced through a GitHub repository the user owns. No vendor cloud and no account.
- Fast path to the target: one list of connections, one action to a terminal, files or tunnels.
- Security without ceremony: post-quantum key exchange (ML-KEM-768 + X25519) in a native Rust SSH engine, an encrypted vault whose secrets never sit in clear text, and device keys in the OS key store.

## Operating Context

Used next to a browser and the homelab's web UIs. Typical sessions are short and task-driven: open a shell on a server, check a service, edit a config file, open a tunnel to a web UI. On Android, tunnels and sessions keep running in the background behind a notification while the user is in the browser. Several devices edit the same vault; sync runs automatically.

## Capabilities and Constraints

- Connections (host, port, user, identity, up to four jump hosts, up to 16 local forwards), identities (password and/or key), snippets, terminal suggestions from history and snippets.
- Vaults: a local vault per device plus GitHub vaults; automatic sync with field-level merge, conflict copies, snapshots, undo, 30-day trash and per-entry history.
- Master password with idle lock, device-key rotation, encrypted backup export/import, optional MCP endpoint for AI agents.
- Terminology in the UI: Connection, Identity, Snippet, Vault, Tunnel, Jump host, Sync, Resync.
- UI language is English only. Unsigned builds; no app-store presence yet.
- Open decisions: iOS and macOS postponed; no self-updater yet.

## Brand Commitments

The name Hopline is fixed. Everything else (logo, colours, dark theme, layout) may change.

## Evidence on Hand

- Logo concept "H-hop" (two posts with a hop arc): `assets/hopline-icon.svg`, Android launcher icons in `assets/android/`.
- README screenshots: `docs/images/connection-list.png`, `docs/images/phone-list.png`.
- No testimonials, user counts or benchmarks beyond the measured terminal latency in the docs. Do not invent any.

## Product Principles

1. The target is one step away: a saved connection reaches a terminal, files or its tunnels without hunting through menus.
2. Desktop and phone are the same product; neither is a reduced version of the other.
3. Nothing the user saved is lost silently. Destructive actions are explicit, rare and reversible where possible.
4. Security is shown, not explained at length: the UI states what protects the data in a line, with detail on demand.
5. A tool for operators: dense, calm and predictable over decorative.

## Accessibility & Inclusion

Keyboard operation on desktop and touch on phone are both first-class. No further requirements recorded.
