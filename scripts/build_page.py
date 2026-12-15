#!/usr/bin/env python3
"""Build tauri/dist/index.html: Hopline's single page, assembled from src/ (styles, scripts and
icons inlined) with src/tauri.js as the platform adapter and Tauri's IPC allowed in the content
security policy. The version comes from tauri.conf.json."""
from base64 import b64encode
import json
import os
from pathlib import Path
import subprocess

SCRIPTS = Path(__file__).resolve().parent
APP = SCRIPTS.parent
TAURI = APP / "tauri"
SOURCE = APP / "src"

SCRIPTS = (
    "vendor/xterm.js", "vendor/code-editor.js",
    "tauri.js", "platform.js", "connections.js", "ssh_config.js", "sync_merge.js", "identities.js", "device_key.js",
    "vault.js", "key_rotation.js", "updates.js", "ui.js", "terminal_suggestions.js", "sessions.js", "workspace.js",
    "sync.js", "mcp.js", "device_lock.js",
)
CSP_GITHUB = "connect-src https://api.github.com;"
CSP_TAURI = "connect-src https://api.github.com ipc: http://ipc.localhost;"


def raw_version():
    """The semver version in tauri.conf.json (e.g. 1.0.0)."""
    return json.loads((TAURI / "tauri.conf.json").read_text())["version"]


def ci_commit_hash():
    """Short 7-character commit hash on CI builds, or '' for local builds."""
    raw = os.environ.get("HOPLINE_COMMIT") or os.environ.get("GITHUB_SHA") or ""
    if not raw and os.environ.get("CI"):
        try:
            raw = subprocess.check_output(
                ["git", "rev-parse", "--short=7", "HEAD"],
                cwd=APP, text=True, stderr=subprocess.DEVNULL,
            ).strip()
        except (OSError, subprocess.CalledProcessError):
            raw = ""
    raw = raw.strip().lower()
    return raw[:7] if len(raw) >= 7 and all(c in "0123456789abcdef" for c in raw[:7]) else ""


def version():
    """The app version shown in the About dialog and MCP serverInfo."""
    base = raw_version()
    commit = ci_commit_hash()
    return f"{base}+{commit}" if commit else base


def artifact_version():
    """The version used in Linux/Windows installer filenames (with -<sha> on CI builds)."""
    base = raw_version()
    commit = ci_commit_hash()
    return f"{base}-{commit}" if commit else base


def page_text():
    css = "\n".join((SOURCE / name).read_text() for name in ("vendor/xterm.css", "style.css"))
    script = "\n".join((SOURCE / name).read_text() for name in SCRIPTS)
    script = f'"use strict";\nconst hoplineVersion = {json.dumps(version())};\n' + script
    page = (SOURCE / "index.html").read_text()
    if page.count(CSP_GITHUB) != 1:
        raise SystemExit("src/index.html's content security policy changed shape; update scripts/build_page.py.")
    page = page.replace(CSP_GITHUB, CSP_TAURI).replace("/* STYLE */", css).replace("/* SCRIPT */", script)
    for marker, asset, mime in (("FAVICON", "hopline-128.png", "image/png"),
                                ("BRAND ICON", "hopline-icon.svg", "image/svg+xml")):
        encoded = b64encode((APP / "assets" / asset).read_bytes()).decode("ascii")
        page = page.replace("/* " + marker + " */", f"data:{mime};base64,{encoded}")
    return page


def build(output=TAURI / "dist/index.html"):
    output.parent.mkdir(exist_ok=True)
    output.write_text(page_text())
    return output


if __name__ == "__main__":
    print(build())
