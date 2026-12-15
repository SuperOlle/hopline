# Hopline development and reference

This page holds everything that is not needed to install or use Hopline day to day: how to build, test and package it, how each platform stores its data, and the detailed behaviour reference. For installing and getting started, see the [README](../README.md). For the GitHub sync walkthrough, see [GitHub sync setup](github-sync-setup.md).

Hopline is an SSH client with a local terminal, multi-hop jump hosts, local port forwarding (tunnels), SFTP file transfer with a built-in text editor, command snippets, OpenSSH config import, Ed25519 key generation and server installation, and encrypted vaults synced through a private GitHub repository. It runs as a single Tauri 2 app with a native Rust SSH engine (`russh`) across Linux, Windows, and Android. See [How Hopline works](how-it-works.md) for architecture and behaviour details, and [PLATFORM.md](../PLATFORM.md) for the native bridge contract.

**Contents**

- [Platforms](#platforms)
- [Development](#development)
- [Repository layout](#repository-layout)
- [Linux app](#linux-app)
- [Windows app](#windows-app)
- [Android app](#android-app)
- [Android signing key backup](#android-signing-key-backup)
- [Device key protection](#device-key-protection)
- [Using Hopline (detailed reference)](#using-hopline)
- [Sync (detailed reference)](#sync)
- [Workspace settings](#workspace-settings)
- [AI agent access](#ai-agent-access)
- [Tests](#tests)
- [Known limitations](#known-limitations)
- [License](#license)

## Platforms

| Platform | Runtime & Shell | Secure Key Storage | Local Terminal | Package |
| --- | --- | --- | --- | --- |
| **Linux** (x86_64) | WebKitGTK 4.1 + Rust (`russh`) | Secret Service keyring (or master password) | `$SHELL` in PTY | AppImage / binary |
| **Windows** (10/11 x64) | WebView2 + Rust (`russh`) | Windows Credential Manager (or master password) | PowerShell 7, Windows PowerShell, cmd, or WSL | Per-user NSIS installer |
| **Android** (8+) | Android System WebView + Rust (`russh`) | Android Keystore (StrongBox / TEE) | `/system/bin/sh` in PTY | Signed APK (`dev.hopline.app`) |

## Development

All entry points live in [`scripts/`](../scripts/). Install the pinned Tauri CLI once (`npm ci --prefix tauri/cli`) when building desktop installers.

```bash
python3 scripts/main.py              # build and run Hopline on Linux
python3 scripts/run_tests.py         # run Node, Rust, MCP and desktop e2e tests
python3 scripts/package.py           # build Linux binary and AppImage into build/tauri/
python  scripts/package_windows.py   # build Windows NSIS installer into build/tauri/windows/
python3 scripts/package_android.py   # build and sign Android APK into build/tauri/
python3 scripts/install.py           # install Linux build to ~/.local (add --appimage or --uninstall)
python3 scripts/release.py v1.0.0    # wait for CI draft release, attach signed APK, and publish
```

### Importing, keys, and releases

- **Import from OpenSSH config:** open the Connections toolbar overflow (`⋯`) → **Import from SSH config**. On desktop Hopline reads `~/.ssh/config` (with `Include`), `ProxyJump` chains, `LocalForward` tunnels, and `IdentityFile` keys into a preview before saving; on all platforms you can also choose a file or paste config text. Existing connections with the same host, port, and user are marked *Already in vault* and never overwritten.
- **Create and install keys:** in the Identity editor, **Generate key** creates an Ed25519 key in the Rust core and displays its public key and `SHA256` fingerprint. From any connection's detail view or row menu, **Install public key on server…** safely appends the key to `~/.ssh/authorized_keys` (idempotently, without touching existing lines) and verifies key-only sign-in before offering to switch or add the key.
- **Side-by-side terminals:** when the terminal area is at least 900 px wide (desktop and wide landscape tablets), use the toolbar **Split** button, right-click a tab → **Open to the right**, or drag a tab to the right half to view two sessions side by side with a draggable divider (ratio saved locally per device) and `Ctrl+Alt+←`/`→` focus switching. Narrow windows and phones stay in single-pane tab view without closing open sessions.
- **Releases and update checks:** pushing a `v*` tag triggers CI to create a draft GitHub Release with the Linux AppImage, Windows installer, and commit notes; `scripts/release.py` attaches the locally signed Android APK and publishes it. Hopline checks `releases/latest` unauthenticated at most once a day (toggleable under **Workspace settings → About**) and shows a quiet notice with a link to open in the system browser.

`tauri/tauri.conf.json` holds the version (`1.0.0`) and Android `versionCode` (kept in sync with `tauri/Cargo.toml` and `tauri/Cargo.lock`). Every delivery bumps both. CI builds automatically append the short commit hash, shown in **Workspace settings → About** and in the Linux/Windows artifact filenames.

## Repository layout

| Path | Contents |
| --- | --- |
| `src/` | Shared single-page UI (HTML, CSS, JS, xterm.js, and CodeMirror bundle) |
| `tauri/` | Tauri 2 Rust shell (`src/`), native SSH core (`src/ssh/`), capabilities, and Android Gradle project (`gen/android/`) |
| `scripts/` | Entry points for running, testing, packaging (Linux, Windows, Android), and installing |
| `tests/` | Node unit tests, MCP tests, and Linux, Windows, Android, and two-device end-to-end suites |
| `editor/` | Source and build config for the bundled CodeMirror editor (`src/vendor/code-editor.js`) |
| `assets/` | App icons and Android mipmap assets |
| `docs/` | Setup guide ([`github-sync-setup.md`](github-sync-setup.md)), development reference ([`DEVELOPMENT.md`](DEVELOPMENT.md)), technical overview ([`how-it-works.md`](how-it-works.md)), and UI screenshots (`images/`) |
| `PLATFORM.md` | Platform bridge contract between `src/` and `tauri/src/` |

## Linux app

**System packages.** To run the plain program on Arch Linux, install `webkit2gtk-4.1` and `gtk3` (with `libsoup3`), plus `dbus`. Debian and Ubuntu need `libwebkit2gtk-4.1-0` and `libgtk-3-0`. For keyring protection, run a Secret Service provider such as GNOME Keyring or KWallet. Running the AppImage needs `fuse2`; without it, run it with `APPIMAGE_EXTRACT_AND_RUN=1`. To build, you need Rust 1.77 or later with cargo, `base-devel` and `pkgconf`, and the `-dev` packages of WebKitGTK 4.1, GTK 3 and D-Bus on Debian and Ubuntu.

**Build and install.**

```bash
npm ci --prefix tauri/cli                # once, for the AppImage (the pinned Tauri CLI)
python3 scripts/package.py               # build/tauri/: hopline, Hopline-<version>-x86_64.AppImage, .desktop file, icon
python3 scripts/install.py               # ~/.local/bin/hopline, ~/.local/share/applications/dev.hopline.app.desktop, icon
python3 scripts/install.py --appimage    # install the AppImage as ~/.local/bin/hopline instead
python3 scripts/install.py --uninstall   # removes those three files; your data stays
```

`python3 scripts/package.py --no-appimage` builds only the program. `python3 scripts/main.py` does that and opens it from this folder. The bundler downloads linuxdeploy into `tauri/.tools/cache/`. On Wayland the window's app id is `dev.hopline.app`, which matches the launcher entry and icon. **Local terminal** starts your shell in Hopline's `device-files/` folder.

**Update.** Build again and run `python3 scripts/install.py` (with `--appimage` if you use the AppImage). It replaces the program beside the running one; your data and keyring item stay. Restart Hopline.

**Data.** Hopline keeps its data in `${XDG_DATA_HOME:-~/.local/share}/dev.hopline.app/`:

- `vault/`: encrypted vault files, private (0600) to your account.
- `device-files/`: the folder the local terminal starts in.
- WebKit storage: IndexedDB holds the wrapped device key, and local storage holds settings.
- `desktop.lock`: keeps a second window from opening on the same data.

The system keyring holds the wrapping key under service `dev.hopline.app`, account `device-key-wrapping-v1`. If no Secret Service is running, Hopline asks you to set a master password. It never stores the key unprotected.

**First run.** The setup wizard offers **Connect and sync** with GitHub (repository, access token and Hopline vault key) or **Import a backup instead** (a `.hopline-backup` file and its passphrase). Hopline then creates a new device key. Saved GitHub tokens, the MCP token, trusted host keys and terminal history are per device.

**Checks.** `python3 scripts/check_wayland.py build/tauri/Hopline-1.0.0-x86_64.AppImage` starts the app in your Wayland session for a few seconds. It uses throwaway data and a private D-Bus session with no keyring, then reports the window. To check the terminal font at your display scale, build an e2e AppImage (`cd tauri && XDG_CACHE_HOME=$PWD/.tools/cache APPIMAGE_EXTRACT_AND_RUN=1 CARGO_TARGET_DIR=target/e2e-appimage .tools/bin/cargo-tauri build --bundles appimage --features e2e`) and run `scripts/check_wayland.py` on it with `--driver tests/tauri_font_driver.js --seconds 30 --screenshot build/tauri/terminal-hyprland.png`. It reports the cell width and the drawn glyph width, which must match, and saves only the Hopline window.

**Security.** The page may connect only to `api.github.com` and Tauri's IPC, and loads no remote content. The window cannot navigate away from the bundled page or open new windows. Developer tools are not built in. The page may call only Hopline's own commands, with no core Tauri plugins. The `e2e_*` commands used by the end-to-end tests exist only in builds made with `--features e2e`, which release builds are not.

## Windows app

Hopline runs on Windows 10 and 11 (x64) in WebView2, with the same Rust shell and page as on Linux.

**Install.** Download `Hopline-<version>-x64-setup.exe` from GitHub Releases and open it. It installs for your account only, without administrator rights, into your user folder (`%LOCALAPPDATA%`), and adds **Hopline** to the Start menu. On a Windows 10 computer without the WebView2 Runtime, the installer downloads and installs it first (it needs the internet for that).

**SmartScreen.** The installer is not code-signed yet, so Windows SmartScreen may say "Windows protected your PC". Choose **More info**, check that the file is the one you downloaded, then **Run anyway**. Your browser may also ask whether to keep the download.

**Update.** Run the newer installer; it replaces the program and keeps your data. **Uninstall** from Settings → Apps (or the Start menu entry's uninstaller). Your data stays unless you tick **Delete the application data**.

**Data.** Hopline keeps its data in `%LOCALAPPDATA%\dev.hopline.app\` (vault files in `vault\`, `device-files\`, `desktop.lock`, alongside WebView2's `EBWebView\`), with `vault\` and `device-files\` restricted to your account and `SYSTEM`. Windows Credential Manager holds the wrapping key as the generic credential `device-key-wrapping-v1.dev.hopline.app`; if Credential Manager is unavailable, Hopline asks you to set a master password and never stores the key unprotected.

**Local terminal.** By default it runs PowerShell 7 (`pwsh`) if installed, else Windows PowerShell, starting in Hopline's `device-files\` folder. To choose another shell, open **Workspace settings → Terminal** (**Local shell**): PowerShell 7, Windows PowerShell, Command Prompt (cmd), or a WSL distribution when WSL is installed (it starts in your Linux home folder). The choice is kept on this computer. Closing a terminal ends the shell and every program it started. The terminal uses Cascadia Mono, or Consolas where Cascadia isn't installed.

**Files.** The device-file side of **Files** stays inside your user folder (`%USERPROFILE%`). Network (UNC) paths, device paths, alternate data streams and reserved names such as `CON` or `NUL` are refused, and junctions and symbolic links are not followed.

**Build.** On Windows with Rust (MSVC), Node and Python: `npm ci --prefix tauri/cli`, then `python scripts/package_windows.py`. It writes `build/tauri/windows/Hopline-<version>-x64-setup.exe` (with `-<commit>` on CI builds) and `hopline.exe`. The version comes from `tauri/tauri.conf.json`, as for Linux and Android. Code signing is not set up; `scripts/package_windows.py` (`signing_config`) is where it goes: Tauri's `bundle.windows.signCommand` for Azure Trusted Signing, or `certificateThumbprint` for a certificate, given at build time from CI secrets, never in the repository.

**Known Windows limitations.**

- Unsigned: SmartScreen warns until the installer is signed.
- Installs per user only; there is no all-users (machine-wide) install.
- The Rust SSH tests that start a local OpenSSH server (`sshd`) run on Linux only. On Windows, SSH, jump hosts, tunnels and SFTP are tested end to end against Linux OpenSSH in WSL in CI.
- Junctions, symbolic links and non-cloud reparse points are never followed in the vault or the file browser, even when they point inside your user folder. OneDrive cloud-file folders (Windows Cloud Files API) are browsable in the file browser.
- A WSL shell needs WSL already installed and its distribution set up; Hopline only lists what `wsl --list` reports.
- Windows on ARM is not built yet (x64 only).

## Android app

The same Tauri shell builds for Android from `tauri/gen/android/`: package `dev.hopline.app`, version and `versionCode` from `tauri/tauri.conf.json`, signed with the existing key so each new build installs as an update. The Rust shell provides sockets, the local terminal (`/system/bin/sh` in a PTY), vault files and the MCP listener on 127.0.0.1. A small Kotlin plugin (`HoplinePlugin.kt`) adds Android Keystore, the system file picker, Back and the software keyboard. It needs Android 8 or later with an up-to-date Android System WebView.

**Data on the phone.** Vault files are in the app's private `files/tauri/vault/`. Device files (the local terminal's start folder) are in the app's private `files/device-files/`. The device key is wrapped by the Android Keystore key `hopline.device-key.v1`: AES-256-GCM, non-exportable, in StrongBox when the phone has it and the hardware TEE otherwise. Android backup is off (`allowBackup=false`), so uninstalling erases the app's data.

**Toolchain.** Everything is installed under `tauri/.tools/android/` (ignored by Git), nothing system-wide:

- JDK 21 (or set `HOPLINE_JAVA_HOME`).
- Android SDK command-line tools, then `sdkmanager --sdk_root=tauri/.tools/android/sdk "platform-tools" "build-tools;36.0.0" "platforms;android-36" "ndk;29.0.14206865"`. For the emulator test also add `"emulator" "system-images;android-35;default;x86_64"`.
- Rust targets: `rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android`.
- Gradle 9.9.2 comes with the wrapper (checked by SHA-256); Android Gradle Plugin 9.5.2 and Kotlin 2.2.10 download into `tauri/.tools/android/gradle-home/` on the first build.

**Build.**

```bash
python3 scripts/package_android.py                                 # build/tauri/Hopline-<version>.apk (arm64-v8a, armeabi-v7a, x86_64)
python3 scripts/package_android.py --check build/tauri/Hopline-1.0.0.apk    # only check an APK
```

The script builds the Rust library for each ABI with the NDK, runs Gradle's release build (minified, not debuggable, WebView debugging off) and signs it with the key in `~/.config/hopline/signing/`. It turns the PEM pair into a PKCS#12 keystore with a random password in a private temporary folder and deletes it afterwards. It prints the certificate's SHA-256 and checks it against `signing-cert.der` (and the previous `Hopline.apk` in this folder, when it is there). It also checks the package name, that the APK is not debuggable and that it is not a Tauri development build. Raise `version` and `versionCode` in `tauri/tauri.conf.json` for each release.

**Install and update.** With the phone connected over USB debugging: `adb install -r build/tauri/Hopline-1.0.0.apk`. Or copy the APK to the phone and open it in Files; Android shows **Update**. Your data stays. If Android says the package conflicts, the signature does not match; stop, and do not uninstall the app.

**Tests.** `python3 scripts/package_android.py --e2e --abi x86_64` builds a test APK with the `e2e` commands. `HOPLINE_ANDROID_SERIAL=emulator-5584 python3 tests/test_tauri_android.py` runs the end-to-end test on an x86_64 emulator only (it refuses a real phone). It installs the previous release kept as `Hopline.apk` in this folder (not in Git), updates it with the test build, then drives a backup export and import, SSH with a key against a throwaway sshd on the host (native core, post-quantum key exchange), a jump host, a tunnel reached through `adb forward` on the emulator, five minutes in the background fetching through the tunnel with an SSH session open, Stop all from the notification, the local terminal, SFTP with the system picker, GitHub Sync against an in-page stand-in GitHub (no network, no real token), lock, unlock and rotation, and a restart. It also saves a terminal screenshot and measures cold start. The emulator needs hardware virtualization (KVM): under software emulation the Android WebView itself crashes. Start it with a wiped, throwaway profile, for example `emulator -avd hopline-e2e -no-window -wipe-data -accel on -port 5584`.

Two things differ on an emulator, and only in the test APK (`--e2e`):

- Emulators only have a software Keystore. The test APK accepts it there so wrapping, unwrapping and rotation are exercised. The APK you install still requires secure hardware. On an emulator it asks for a master password instead.
- The test APK allows WebView debugging so failures can be read in the page's console. Emulator system images are `userdebug` builds, which allow it for every app anyway. The installed APK turns it off.

SSH runs in the native core, so Ed25519 keys work on every WebView, including older WebViews without Ed25519 in WebCrypto; the test signs in with an Ed25519 key. The Rust tests run on the emulator with `cargo test --lib --target x86_64-linux-android --no-run` and the test binary pushed to `/data/local/tmp`.

## Android signing key backup

Back up both `signing-key.pem` and `signing-cert.der` from `${XDG_CONFIG_HOME:-~/.config}/hopline/signing/` in a secure place. Without them you cannot update the installed app: Android refuses an update signed with another key, and uninstalling erases the app's data. Never copy them into this folder or commit them.

## Device key protection

Hopline protects the device encryption key with Android Keystore (StrongBox if supported, otherwise a hardware-backed TEE), the Linux system keyring through Secret Service, or Windows Credential Manager. If secure storage is unavailable during setup, Hopline asks you to set a master password. Your vault files, GitHub sync and backup formats do not depend on it.

Open **Workspace settings → Security** (**Device key protection**) to see how your key is protected. You can enable a master password, change it or its idle lock time, and disable it after entering the current password if platform storage is available. The **Lock** button appears when a master password is set. Locking closes terminal, file and MCP sessions and asks for the password again. The default idle lock time is 15 minutes.

**Rotate device key** re-encrypts the device vault, identity sign-in details, saved GitHub tokens and Hopline vault keys, the MCP token and trusted host keys with a new key. Vault files that nothing refers to are deleted. If anything fails, Hopline keeps the current key and files and tells you. With a master password, Hopline asks for it first. GitHub vaults and backup files are not changed.

If you forget the master password, this device cannot open the vault. To recover, reinstall Hopline (Android) or start with a fresh data folder (Linux/Windows), then restore your synced vault from GitHub with its Hopline vault key, or import an encrypted backup using its backup passphrase. Keep your backups and recovery keys separately.

## Using Hopline

On the Terminal page, **New shell** lists the local shell and saved SSH connections across your vaults. **Reconnect** starts a fresh session for the selected connection in the same tab.

Press **Ctrl+K** (or **/** when not in a field, or tap Search on phone) to open **Quick Open** and jump straight to any connection, snippet, or action. On desktop, click a connection row for its detail sheet or press **Enter** on a focused row to open its terminal; on phone, tap any row for its detail sheet.

Add a connection with **New**, then choose **Terminal** for an interactive SSH session. On first connection, compare the displayed SHA-256 fingerprint with the server’s fingerprint before trusting it. Hopline remembers the trusted key on this device and blocks a connection if the key changes. If your administrator confirms an intentional change, open the connection editor and choose **Forget host key** to verify the replacement on the next connection.

When you type at a recognized shell prompt, Hopline shows up to three suggestions. Tap one or press **Tab** to insert the first one with a trailing space. **Backspace** brings back the previous suggestions. **Tab** uses the shell’s completion when the bar is empty. The **Suggestions** button controls the bar for all tabs on this device.

On SSH connect, Hopline reads the server’s Bash, Zsh, or Fish history and stores it on this device per server and signed-in user. Until history is available, Hopline uses a built-in list of common commands. Open **Snippets** in the main navigation to save and edit commands or scripts in a vault. From a terminal, open **Options** and choose **Manage snippets** to get to the same page. Existing snippets are kept in **This device (local)**. Use **Copy** to add one to a GitHub vault. Terminal suggestions use snippets from the session’s vault and the local vault. In the terminal’s **Options** dialog, you can also choose a server shell for the next connection. Choose **MikroTik RouterOS** for router commands. Picking a snippet title pastes its script into the terminal. Multiline snippets require a shell that supports bracketed paste.

Hopline supports SSH passwords, keyboard-interactive authentication, and OpenSSH Ed25519, ECDSA P-256, or RSA private keys. RSA keys need at least 2048 bits. Hopline checks a pasted key when you save the identity. For keys with a passphrase (OpenSSH's bcrypt encryption), Hopline asks for it when connecting and keeps it in memory only while unlocking the key. Use **Identities** to save sign-in details once and choose that identity in each connection that uses it. Hopline stores reusable credentials encrypted on the device.

To reach a private SSH server through another server, save both connections in the same vault. Edit the target and select the other connection under **Jump host**. The jump host must allow SSH TCP forwarding to the target’s address and port. Terminal and **Files** use the jump host on both desktop and Android. Hopline verifies each server’s fingerprint separately and signs in to each with its own credentials. A connection can go through up to four jump hosts, and the chain syncs with the vault.

Tap **Files** on a saved connection to browse the server and your local home folder (`~/`). On Android, this is Hopline’s shell home. Use **Import device file** to select a file with the system picker. Open the destination folder, select a file on the other side, and tap **Upload** or **Download**. Select a downloaded device file and use **Save device file as** to save it elsewhere. The server must support SFTP version 3. Transfers preserve existing files when a name already exists.

Select a server file and choose **Open in text editor**, or choose **New text file** to start with a blank editor. The editor supports UTF-8 files up to 1 MiB and detects the language automatically. Use the language button below the editor to pick a different language and remember it for that file. Select the problem count to jump to an error or warning. **Save to server** asks for confirmation when the file has errors.

The first time you open Hopline, the **Setup wizard** walks you through choosing or creating a private GitHub repository and generating a fine-grained token with Contents read/write access. Choose **Create vault key** to start a Hopline vault and save a copy of the key in your password manager. Paste that key when connecting Hopline on another device. You can reopen the wizard from **Vault**, where Hopline can show your saved vault key. Hopline stores each repository’s token and keys encrypted on this device.

Use the **Vault** selector on **Connections** to switch between the local vault and your saved GitHub repositories. Open the **Vault** tab to see the local vault and to add or manage remote vaults. Each vault has its own identities. New identities are saved in the selected vault. Use **Copy** to make an independent copy of an identity in another vault.

### Sync

Sync is one action: Hopline reads the vault on GitHub, merges it with this device's entries, saves the result here and writes it back to GitHub. There is no separate pull or push. It runs by itself when Hopline starts, a few seconds after each saved change, when Hopline comes back to the front or back online, and every 5 minutes while it is open; **Sync now** on the **Vault** page runs it at once. The Vault page shows a short status such as “Synced 1 min ago” or “Offline, 2 changes waiting”. Changes made offline are kept on this device and sync when GitHub can be reached again.

- **Merging.** Hopline compares each connection, identity and snippet with the version both sides last synced. Fields changed on only one side are taken from that side, so a port changed on the laptop and a user name changed on the phone both survive. Jump hosts and tunnels merge one by one.
- **Conflicts never block and never discard.** When both devices changed the same field differently, the entry keeps GitHub's version and this device's version is saved beside it as “<name> (conflict from <device>)”. An entry edited on one device and deleted on the other is kept with the edit. A notice on the Vault page lists what happened.
- **Device name.** Set in **Workspace settings → Device**; by default the computer's host name or the phone's model.
- **Snapshots, trash and GitHub history.** Before every sync that changes local entries or pushes local edits, and before Resync or a restore, Hopline keeps an encrypted local snapshot (the last 10 per vault). Deleted connections, identities, and snippets move to **Recently deleted** for 30 days (synced across devices for GitHub vaults) with **Restore** and **Delete permanently**. Each synced connection, identity, and snippet editor includes a **History** view built on the repository's Git commits (showing date, device, and changed fields with secrets shown only as “changed”). **Workspace settings → Sync & history** also lists GitHub sync commits with **Restore vault to this point** (keeping a local snapshot first and pushing the restored vault as a new commit, never force-pushing). **Workspace settings → Device → Local settings history** keeps the last 10 local workspace setting versions with **Undo**.
- **Resync** is the only action that drops this device's changes. It lists exactly what would be lost, asks you to type the vault name, and keeps a snapshot first. Identities saved only on this device stay.
- **Identities saved only on this device.** If a synced connection uses one, the Vault page says so and offers **Sync them too**, which asks before their encrypted sign-in details go to GitHub.

Hopline stores each connection, identity, and snippet in its own file under `connections/`, `identities/`, or `snippets/` with the vault key. The name is readable and the remaining fields are encrypted. If the vault file is missing on GitHub, Sync writes this device's copy again instead of deleting anything here. Earlier commits remain in Git history.

On a connection, open the three-dot menu to edit, delete, or copy it to another vault. Choose **Edit** on an identity to change or delete it.

## Workspace settings

Open **Workspace settings** with the sliders button in the top bar.

- **Export backup** saves the selected vault’s connections, identities, and snippets, including its device-only identities, to a passphrase-encrypted `.hopline-backup` file. Choose a passphrase of at least 12 characters and keep it with the backup. GitHub access tokens, vault keys, and trusted host keys stay on the device.
- **Import backup** adds copies to the selected vault and restores identity and jump-host links between entries in the backup. Entries imported into a GitHub vault sync by themselves. Entries imported into **This device (local)** are saved in the local vault.
- **About Hopline** shows the version (including the short commit hash on CI builds).

### AI agent access

Hopline uses port **8765** by default. To change it, disable MCP if it is running, enter a new number in **MCP port**, and select **Save port**. Hopline remembers the port on this device. After enabling MCP again, use the updated URL in your client.

Select **Enable MCP**, then enter the displayed URL and token in a client that supports Streamable HTTP. Send the token as an `Authorization: Bearer <token>` header.

- Use `list_repositories` to find saved GitHub repositories. Pass a repository name in `repository` to target it while keeping the app’s active repository selected. Omit `repository` to use the active workspace, or pass an empty string to use the device workspace.
- Use `list_connections` and `list_identities` to find IDs for `edit_connection` and `edit_identity`. Edits keep fields you omit. Use `add_connection` and `add_identity` to add entries. Omit `repository` from `add_identity` to save it in the active vault, or specify another vault. To link a connection to an identity, pass its ID as `identityId` or its unique name as `identityName`. Set `identityId` to an empty string to remove the link.
- Pass `jumpHostId` to `add_connection` or `edit_connection` to use a saved connection from the same vault as a jump host. Set it to an empty string to connect directly.
- Use `sync` with a private repository already set up in Hopline (access token and vault key saved). It follows the same rules as the app: it reads GitHub, merges field by field, keeps both versions of a real conflict and writes the result back; there is no push on its own. The answer lists `conflicts` (with each copy's name) and `keptEdits`. Set `includeLinkedDeviceIdentities` to true to include device-only identities from the selected vault that are linked to synced connections; otherwise they are counted in `omittedIdentities`.

Starting SSH sessions and reading saved credentials stay in the Hopline interface.

Keep Hopline open while the client is connected. If MCP was enabled when Hopline closed, access resumes on reopening with the same port and token. **Disable MCP** pauses access and keeps the token encrypted on this device for the next time you enable it. **Revoke token** ends access and removes the saved token. Enabling MCP after revoking creates a new token. On Android, keep Hopline in the foreground. To connect an agent on your computer to an Android device connected to ADB, run `adb forward tcp:PORT tcp:PORT` with the port shown in Hopline and use the displayed URL on that computer.

## Tests

Run `python3 scripts/run_tests.py` with Node.js 22.8 or later. It runs the page's tests (terminal suggestions, SSH, vault, device key, key rotation, sync and MCP) and, with cargo installed:

- The Tauri shell's Rust tests.
- The MCP endpoint tests against the Rust listener.
- An end-to-end test of the Linux build. It needs `sway`, `grim`, `dbus-run-session`, `gnome-keyring-daemon` and OpenSSH `sshd` and `ssh-keygen`.

The end-to-end test runs in a temporary HOME and data folder, under a headless sway, with a throwaway keyring and sshd. It covers:

- First-run backup import.
- An SSH terminal with a passphrase-protected key, plus snippet suggestions and fixed-height terminal footer checks.
- A jump host and the local terminal.
- SFTP list, upload, download and text editing.
- MCP enable, disable and revoke.
- GitHub Sync against an in-page stand-in for the GitHub API (`tests/github_stand_in.js`): a saved change syncing by itself, different fields merging, a conflict copy, Undo last sync, an offline change syncing when back online, and Resync with its list of losses, typed vault name and snapshot.
- Vault switching.
- Master password, lock, idle lock and key rotation.
- A restart, then a changed host key.

With `HOPLINE_ANDROID_SERIAL` set, `tests/test_two_devices.py` also runs the desktop build and the emulator against one test repository (the stand-in, carried between them; never a real GitHub repository): the desktop edits offline, the phone edits the same entries, then the desktop's sync merges different fields, makes a conflict copy, keeps an entry edited on one side and deleted on the other, undoes and restores, and the phone ends with the same entries.

**CI.** `.github/workflows/ci.yml` runs on every push and pull request to `main`, with no secrets. The **linux** job runs `python3 scripts/run_tests.py` (without the emulator) on Ubuntu and builds the AppImage. The **windows** job builds the NSIS installer, then runs the same command with `HOPLINE_WINDOWS_E2E=1`: the Node tests, the Rust tests, the MCP tests, and `tests/test_tauri_windows.py` (WebView2 end-to-end against Linux OpenSSH in WSL 1, the WebCrypto probe, and a silent per-user install/start/uninstall check). The runs keep the AppImage, the installer, the screenshots and `webcrypto-webview2.json` as artifacts. `tests/test_tauri_windows.py` installs and removes Hopline, so it runs only in CI.

Set `HOPLINE_SKIP_TAURI_E2E=1` to skip the Linux e2e test locally. The Android emulator test runs from the same command when `HOPLINE_ANDROID_SERIAL` names an emulator (see **Android app**). `python3 scripts/main.py --screenshot shot.png` runs the quick tests, then saves a picture of the Linux app's window from the same sandbox.

Hopline bundles xterm.js and its fit addon, and CodeMirror and the editor's language checkers. Their licenses are included in the apps. When changing the editor sources, run `npm install` and `npm run build` in `editor/` to update the checked-in browser bundle before rebuilding.

## Known limitations

SSH runs on the native core (`russh`): up to four jump hosts, hybrid post-quantum key exchange (ML-KEM-768 + X25519) with strict key exchange, and local port forwarding (tunnels, like `ssh -L`, on 127.0.0.1). Not supported: remote (`-R`) and dynamic (`-D`) forwarding, agent forwarding, X11, and host certificates. On Android, tunnels and SSH sessions keep running in the background while any is open: a foreground service shows the notification "Hopline: N tunnels, M sessions" with Stop all (Android 13 and later ask for the notification permission when the first one opens; without it the notification is hidden but they still run). Keepalives every 30 seconds find a connection that dropped (Wi-Fi gone, a NAT forgot it) within about two minutes, and its tunnels show as failed with the reason. Private keys must be in OpenSSH format (`-----BEGIN OPENSSH PRIVATE KEY-----`); convert older PEM keys with `ssh-keygen -p -f <key>`.

## License

MIT — see [LICENSE](../LICENSE).
