# Hopline

**Hopline is a free, open-source SSH connection manager for Linux, Windows and Android. It keeps your servers, jump hosts and tunnels in one list and syncs them between your devices through a private GitHub repository that you own.**

[![Watch the Hopline film](docs/images/film-poster.png)](https://youtu.be/usLQ0Pj65YY)

[Download](#download-and-install) · [Get started](#get-started-in-3-steps) · [GitHub sync guide](docs/github-sync-setup.md) · [How sync and security work](#how-sync-and-security-work) · [FAQ](#faq)

Hopline is for people who run a homelab or look after a handful of servers and who use, or have used, tools such as XPipe or Termius. You get the same connections on your laptop and on your phone, with no account and no vendor cloud.

---

## Why Hopline

- **One list for every server.** Save a connection once. Open a terminal, browse files or start tunnels from the same row.
- **Jump hosts and tunnels built in.** Route a connection through up to four jump hosts. Add up to 16 local port forwards per connection.
- **The same app on desktop and phone.** Linux, Windows and Android share one interface and one saved setup.
- **Your data stays with you.** Sync uses a private GitHub repository in your own account. Everything except entry names is encrypted with a key that only you hold.
- **Sync that does not lose changes.** If two devices edit the same thing, Hopline keeps both versions. You can undo a sync or roll the whole vault back.
- **Optional AI agent access (MCP).** Let a local AI assistant list, add, edit and sync connections through a token-protected loopback MCP endpoint—without giving it terminal access or letting it read saved secrets.
- **Free and open source.** MIT licence. No account, no subscription.

---

## What it looks like

### One list, with jump hosts and tunnels

<img src="docs/images/connection-list.png" alt="The Hopline connection list. Each row shows user, host and identity, plus 'via Bastion' for jump hosts and 'tunnel :8080' for port forwards. Rows have Terminal, Files and Tunnels buttons." width="900">

Each row shows where the connection goes. `via Bastion` means it hops through another saved connection. `tunnel :8080` means a local port forward. **Terminal**, **Files** and **Tunnels** sit on the row. Hopline can also import your existing `~/.ssh/config` (**⋯** → **Import from SSH config**), including `ProxyJump` chains and `LocalForward` tunnels.

### Quick Open: press Ctrl+K

<img src="docs/images/quick-open.png" alt="The Quick Open dialog with 'pi' typed and the Pi-hole connection highlighted" width="900">

Press **Ctrl+K** (or **/** when no field has focus, or tap the search button on a phone). Type a few letters, then press **Enter**. Quick Open finds connections, snippets and actions.

### Two terminals side by side

<img src="docs/images/side-by-side.png" alt="Two terminals next to each other: a Pi-hole log on the left and Docker logs on the right" width="900">

On a window at least 900 px wide, click **Split**, right-click a tab and choose **Open to the right**, or drag a tab to the right half. Drag the divider to resize the panes. Press **Ctrl+Alt+←** or **Ctrl+Alt+→** to move focus. Narrow windows and phones show one terminal at a time, and no session closes.

### Suggestions, snippets and sudo fill

<img src="docs/images/suggestions.png" alt="A terminal with 'doc' typed and two suggestion chips below: 'docker ps' and 'docker compose'" width="900">

When you type at a shell prompt, Hopline shows up to three suggestions from that server's own history, your snippets and a built-in command list. Tap one, or press **Tab**, to use it.

Save longer commands as **Snippets**. Pick one from the suggestions to paste its script into the terminal.

<img src="docs/images/sudo-fill.png" alt="A terminal showing '[sudo] password for deploy:' with a green 'Fill password' button below" width="900">

If a connection's editor has **Offer identity password at sudo prompts** switched on, Hopline shows a **Fill password** button when `sudo` asks for a password. One click fills in the saved identity password.

### Files and a text editor

<img src="docs/images/files.png" alt="The Files dialog with the local folder on the left and a server folder on the right, pihole.toml selected" width="900">

**Files** shows your computer and the server side by side over SFTP. Select a file and click **Upload** or **Download**. Select a server file and click **Open in text editor** to edit it in place.

<img src="docs/images/text-editor.png" alt="The built-in text editor showing a TOML file with an error marker on line 5 and '1 error, 0 warnings' in the status bar" width="900">

The editor detects the language, marks syntax problems and asks before it saves a file that has errors. It opens UTF-8 files up to 1 MiB.

### Sync across devices

<img src="docs/images/devices.png" alt="The same connection list on a desktop window and on a phone" width="900">

Connect Hopline to a private GitHub repository once. After that, every device that knows the repository, a token and your vault key shows the same connections, identities and snippets. Sync runs by itself when Hopline starts, a few seconds after you save a change, when you switch back to the app, and every 5 minutes. **[Set up GitHub sync →](docs/github-sync-setup.md)**

### Vault history and undo

<img src="docs/images/vault-history.png" alt="Workspace settings, Sync and history: a list of earlier syncs with Restore buttons, and the GitHub vault history with 'Restore vault to this point'" width="900">

Hopline keeps the last 10 local snapshots of each vault. **Undo last sync** goes back one step. Deleted entries wait in **Recently deleted** for 30 days. Every synced entry has a **History** view, and **Workspace settings → Sync & history** lists the vault's GitHub commits with **Restore vault to this point**. A restore is a new commit. Hopline never force-pushes.

### Security you can check

<img src="docs/images/security-hops.png" alt="The Terminal options dialog listing, for each hop, the key exchange mlkem768x25519-sha256, cipher aes256-gcm and host key ssh-ed25519" width="900">

Terminal **Options** shows the algorithms in use for each hop of a connection. Details are in [How sync and security work](#how-sync-and-security-work).

### Let an AI agent manage your connections (MCP)

<img src="docs/images/mcp-settings.png" alt="Workspace settings, AI (MCP): MCP port 8765, Disable MCP and Revoke token buttons, the local URL http://127.0.0.1:8765/mcp and a masked access token" width="900">

Hopline includes an optional local Streamable HTTP [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) endpoint listening only on `127.0.0.1` (default port `8765`, path `/mcp`) while Hopline is open. Every request requires a randomly generated bearer token (stored encrypted with your device key) and a matching `127.0.0.1:<port>` host header; browser requests with an `Origin` header are refused. Turn it on in **Workspace settings → AI (MCP)** (**AI agent access (MCP)** → **Enable MCP**).

**What an agent can do**

- `list_repositories` — list saved GitHub vaults and see which vault is active.
- `list_connections` — list saved SSH connection profiles in a vault (host, port, user, linked identity, jump hosts, tunnels and review status).
- `list_identities` — list identity IDs, names and SSH usernames (never passwords or private keys).
- `add_identity` and `edit_identity` — create or update an SSH identity's name or username, and optionally set, replace or clear its password or OpenSSH private key (stored encrypted immediately).
- `add_connection` and `edit_connection` — create or update a connection profile (name, host, port, user, linked identity, up to 4 jump hosts and up to 16 local port forwards).
- `sync` — sync a saved private GitHub vault using the same field-level merge and conflict-preserving rules as **Sync now**.

**What an agent cannot do**

- It cannot open terminals, run commands on servers, browse or transfer files (SFTP), or start and stop tunnels.
- It cannot read back saved secrets: `list_identities` returns only IDs, names and usernames—never saved passwords, SSH private keys, GitHub tokens or vault keys. (Passwords and keys passed to `add_identity` or `edit_identity` are write-only.)
- It cannot delete entries, run **Resync**, or make changes while you have an editor, backup, confirmation or sync open in Hopline.

**Review safeguard**

Whenever an agent uses `edit_connection` to change an existing connection's host, port, user, jump hosts or linked identity—or uses `edit_identity` to change an identity's username (which applies to every connection linked to that identity)—Hopline automatically turns off **Offer identity password at sudo prompts** on the affected connection and marks it **Needs review**. While a connection (or any of its jump hosts) needs review, Hopline blocks **Terminal**, **Files**, **Tunnels** and **Install public key on server…** across the connection list, detail sheet, Quick Open and Recent until you open **Edit**, check the details and click **Save**.

**Client configuration**

Point any MCP client that supports Streamable HTTP at the URL and bearer token shown in **Workspace settings → AI (MCP)**:

```json
{
  "mcpServers": {
    "hopline": {
      "url": "http://127.0.0.1:8765/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_HOPLINE_MCP_TOKEN"
      }
    }
  }
}
```

Click **Disable MCP** to pause access while keeping the saved token for later, or click **Revoke token** to disconnect agents immediately and delete the token from this device (enabling MCP again creates a new token).

---

## Download and install

Get the latest build from **[GitHub Releases](https://github.com/SuperOlle/hopline/releases)**. Each release lists one file per platform.

| Platform | File | Needs |
| --- | --- | --- |
| **Linux** (x86_64) | `Hopline-<version>-x86_64.AppImage` | A recent desktop with WebKitGTK 4.1 |
| **Windows** (10 and 11, x64) | `Hopline-<version>-x64-setup.exe` | Microsoft WebView2. The installer downloads it if it is missing (Windows 10 only, needs internet). |
| **Android** (8 or later) | `Hopline-<version>.apk` | Android System WebView, kept up to date |

### Linux

1. Download the `.AppImage` file.
2. Make it runnable and start it:
   ```bash
   chmod +x Hopline-*-x86_64.AppImage
   ./Hopline-*-x86_64.AppImage
   ```
3. If it does not start, install FUSE 2 (`fuse2` on Arch, `libfuse2` on Debian and Ubuntu). Or run it without FUSE: `APPIMAGE_EXTRACT_AND_RUN=1 ./Hopline-*-x86_64.AppImage`.

Hopline keeps its device key in your system keyring (Secret Service, for example GNOME Keyring or KWallet). Without one, Hopline asks you to set a master password.

### Windows

1. Download `Hopline-<version>-x64-setup.exe` and open it.
2. The installer works for your account only and needs no administrator rights. It adds **Hopline** to the Start menu.

> [!NOTE]
> The installer is not code-signed yet, so **Windows SmartScreen** may show "Windows protected your PC". Choose **More info**, check that the file is the one you downloaded, then choose **Run anyway**. Your browser may also ask whether to keep the download.

To update, run the newer installer. Your data stays.

### Android

1. Download the `.apk` on the phone, or copy it there.
2. Open it. Android may ask you to allow your browser or file manager to install apps. Allow it for this install.
3. Tap **Install**. A newer APK installs over the old one as an update, and your data stays.

Hopline keeps its device key in the Android Keystore (in the secure hardware chip when the phone has one). Android backup is switched off for the app, so uninstalling removes its data. Sync or export a backup first.

---

## Get started in 3 steps

1. **Install Hopline** for your platform. See [Download and install](#download-and-install).
2. **Add your servers.** Click **New**, or import your existing OpenSSH config with **⋯** → **Import from SSH config**. On the first connection, compare the SHA-256 fingerprint Hopline shows with your server's before you trust it.
3. **Turn on sync (optional).** Create a private GitHub repository, a token and a vault key. Follow the **[step-by-step GitHub sync guide](docs/github-sync-setup.md)**. It has a screenshot for each Hopline screen.

Hopline works without step 3. Your connections then stay on this device.

---

## How sync and security work

<img src="docs/images/wizard-3-vault-key.png" alt="The Hopline setup wizard, step 3: creating a vault key" width="700">

```mermaid
flowchart LR
    A["Laptop<br/>Hopline"] <-->|encrypted entries| G[("Your private<br/>GitHub repository")]
    P["Phone<br/>Hopline"] <-->|encrypted entries| G
```

**Your own repository.** Hopline writes to a private repository in your GitHub account. You choose it. You give Hopline a token that can reach only that repository.

**Encrypted per entry.** Each connection, identity and snippet is its own file. The entry's name stays readable. Everything else, such as host, user and credentials, is encrypted with AES-256-GCM using your **vault key**.

**A vault key that you keep.** Hopline creates the key on your first device. You save it in a password manager and paste it on each new device. Without it, nobody can open the vault, including you.

**Merges do not lose data.** Hopline compares each field with the version both sides last synced. A port changed on the laptop and a user name changed on the phone both survive. If two devices change the same field, Hopline keeps GitHub's version and saves the other as `<name> (conflict from <device>)`. A notice lists what happened. An entry edited on one device and deleted on another is kept.

**History and undo.** Every sync is a normal Git commit. Hopline adds local snapshots, a 30-day trash and per-entry history on top. See [Vault history and undo](#vault-history-and-undo).

**Secure connections.** Hopline's SSH engine is written in Rust. Its key exchange prefers the hybrid post-quantum method **ML-KEM-768 + X25519** when the server offers it. It falls back to X25519, then P-256, and it requires strict key exchange. Ciphers are AES-GCM and ChaCha20-Poly1305.

**Keys stay in your operating system's keystore.** Hopline wraps its device key with the Linux Secret Service keyring, Windows Credential Manager or the Android Keystore. If none is available, you set a master password. Hopline never stores the device key unprotected. Your token and vault key are stored encrypted with that device key.

**Limited network access.** The app page may connect only to `api.github.com` and to Hopline's own native core. It loads no remote content.

More detail: [How Hopline works](docs/how-it-works.md).

---

## FAQ

**Do I need GitHub?**
No. Hopline works on one device without it, and **Skip for now** in the setup wizard leaves GitHub out. You need GitHub only to sync between devices. You can also move data by hand: **Export backup** saves a passphrase-encrypted `.hopline-backup` file, and **Import backup** reads it on another device.

**Can GitHub read my servers?**
GitHub can see the repository, the names of your connections, identities and snippets, and the commit times, device names and change counts. Host names, users, ports, passwords and keys are encrypted with your vault key, which never leaves your devices unencrypted. Use a private repository, which Hopline requires.

**What if I lose the vault key?**
If a device still syncs, open **Vault** → **Show saved key** and copy the key to your password manager. If no device has the key, nobody can open the vault on GitHub, and Hopline cannot recover it. Make a new repository and a new key, then copy your connections across from a device that still holds them. Regular backups protect you from this. See [What to do if the key does not match](docs/github-sync-setup.md#the-vault-key-does-not-match).

**Does it work offline?**
Yes. Your vault is stored on each device, so you can read and edit it offline. Changes wait and sync when GitHub is reachable again. Opening an SSH session needs a network path to your server, as with any SSH client.

**Is it free?**
Yes. Hopline is open source under the MIT licence. There is no account, no subscription and no vendor cloud. GitHub's free plan includes private repositories.

**What happens when my GitHub token expires?**
Sync pauses and Hopline shows "GitHub rejected the token." Make a new token and paste it into **Vault** → **Access token**. See [Renew an expired token](docs/github-sync-setup.md#renew-an-expired-token).

**What does Hopline not do?**
It supports local port forwards (like `ssh -L`). Remote (`-R`) and dynamic (`-D`) forwarding, agent forwarding, X11 and host certificates are not supported. Private keys must be in OpenSSH format. iOS and macOS builds are not available.

---

## Build from source and contribute

Build, test and packaging instructions, the repository layout, platform internals and the detailed behaviour reference are in **[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)**. A technical overview is in [docs/how-it-works.md](docs/how-it-works.md).

```bash
python3 scripts/main.py          # build and run Hopline on Linux
python3 scripts/run_tests.py     # run the test suites
```

## Licence

MIT. Copyright © 2026 Philip Olsson. See [LICENSE](LICENSE).
