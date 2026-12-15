#!/usr/bin/env python3
"""Build Hopline's Tauri desktop app for Linux and put the results in build/tauri/:

  hopline                       the plain program (needs WebKitGTK 4.1 and GTK 3 installed)
  Hopline-<version>-x86_64.AppImage   the same program with its libraries, one file
  dev.hopline.app.desktop       the launcher entry
  dev.hopline.app.png           the icon (128 px)

Usage: python3 scripts/package.py [--no-appimage]
The AppImage needs the Tauri CLI (npm ci --prefix tauri/cli, or cargo-tauri); see README.md. Tools it downloads (linuxdeploy) are kept
in tauri/.tools/, not in your home folder."""
import argparse
import json
from pathlib import Path
import os
import shutil
import subprocess
import sys

SCRIPTS = Path(__file__).resolve().parent
APP = SCRIPTS.parent
TAURI = APP / "tauri"
OUTPUT = APP / "build" / "tauri"
TOOLS = TAURI / ".tools"
APP_ID = "dev.hopline.app"

sys.path.insert(0, str(SCRIPTS))
import build_page  # noqa: E402


def desktop_entry(command):
    """The launcher entry; `command` is the program to start (absolute path once installed)."""
    if any(char in command for char in " \t\"'\\$`"):
        command = '"' + "".join("\\" + char if char in '"`$\\' else char for char in command) + '"'
    return "\n".join([
        "[Desktop Entry]", "Type=Application", "Name=Hopline", "GenericName=SSH client",
        "Comment=SSH connections, file transfer and GitHub-synced vaults",
        f"Exec={command}", f"Icon={APP_ID}", "Terminal=false", "Categories=Network;RemoteAccess;",
        "Keywords=ssh;sftp;terminal;", f"StartupWMClass={APP_ID}", "StartupNotify=true", ""])


def version():
    return json.loads((TAURI / "tauri.conf.json").read_text())["version"]


def cargo_tauri():
    """The Tauri CLI as a command list: the pinned npm package (`npm ci --prefix tauri/cli`, what
    CI uses), else cargo-tauri in tauri/.tools/bin or on PATH."""
    npm_cli = TAURI / "cli" / "node_modules" / "@tauri-apps" / "cli" / "tauri.js"
    if npm_cli.exists() and shutil.which("node"):
        return [shutil.which("node"), str(npm_cli)]
    for candidate in (TOOLS / "bin" / "cargo-tauri", shutil.which("cargo-tauri")):
        if candidate and Path(candidate).exists():
            return [str(candidate)]
    return None


def build(appimage=True):
    build_page.build()
    OUTPUT.mkdir(parents=True, exist_ok=True)
    env = {**os.environ, "XDG_CACHE_HOME": str(TOOLS / "cache")}
    tauri = cargo_tauri()
    if appimage and not tauri:
        raise SystemExit("The AppImage needs the Tauri CLI: cargo install tauri-cli --version '^2' --locked "
                         "--root tauri/.tools (or run with --no-appimage).")
    if appimage:
        # linuxdeploy is an AppImage itself; this lets it run where FUSE 2 is missing.
        env["APPIMAGE_EXTRACT_AND_RUN"] = "1"
        subprocess.run([*tauri, "build", "--bundles", "appimage"], cwd=TAURI, env=env, check=True)
    else:
        subprocess.run(["cargo", "build", "--release"], cwd=TAURI, env=env, check=True)
    release = TAURI / "target" / "release"
    results = [OUTPUT / "hopline"]
    shutil.copy2(release / "hopline", results[0])
    if appimage:
        name = f"Hopline_{version()}_amd64.AppImage"
        source = release / "bundle" / "appimage" / name
        results.append(OUTPUT / f"Hopline-{build_page.artifact_version()}-x86_64.AppImage")
        shutil.copy2(source, results[-1])
        results[-1].chmod(0o755)
    (OUTPUT / f"{APP_ID}.desktop").write_text(desktop_entry("hopline"))
    shutil.copy2(APP / "assets" / "hopline-128.png", OUTPUT / f"{APP_ID}.png")
    return results + [OUTPUT / f"{APP_ID}.desktop", OUTPUT / f"{APP_ID}.png"]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--no-appimage", action="store_true", help="build only the plain program")
    arguments = parser.parse_args()
    for path in build(appimage=not arguments.no_appimage):
        print(path)
