#!/usr/bin/env python3
"""Build Hopline for Windows 10/11 x64 and put the results in build/tauri/windows/:

  Hopline-<version>-x64-setup.exe   the per-user NSIS installer (no admin rights), unsigned
  hopline.exe                        the plain program (needs the WebView2 Runtime)

Run on Windows (CI does: .github/workflows/ci.yml): python scripts/package_windows.py
Needs Rust (x86_64-pc-windows-msvc), Node and the pinned Tauri CLI: npm ci --prefix tauri/cli.
The version comes from tauri.conf.json, the same source as the Linux and Android builds.

The installer starts the WebView2 Evergreen bootstrapper when the runtime is missing (Windows 10
machines without it), and installs to the user's own folder with a Start menu entry. Its
uninstaller keeps %APPDATA%\\dev.hopline.app unless "Delete the application data" is ticked.

Code signing (not done yet): Tauri signs the program and the installer when tauri.conf.json has
bundle.windows.signCommand (for Azure Trusted Signing, e.g. "trusted-signing-cli -e <endpoint>
-a <account> -c <profile> %1") or bundle.windows.certificateThumbprint with digestAlgorithm and
timestampUrl (a certificate in the runner's store). See signing_config() below: it is the one
place to add that, as a --config override, so the committed tauri.conf.json stays unsigned and
no signing secret is ever in the repository."""
import json
from pathlib import Path
import shutil
import subprocess
import sys

SCRIPTS = Path(__file__).resolve().parent
APP = SCRIPTS.parent
TAURI = APP / "tauri"
OUTPUT = APP / "build" / "tauri" / "windows"

sys.path.insert(0, str(SCRIPTS))
import build_page  # noqa: E402
from package import cargo_tauri, version  # noqa: E402


def signing_config():
    """The hook for code signing later: return {"bundle": {"windows": {"signCommand": ...}}} (built
    from CI secrets in the environment) to sign. None means unsigned, which is what ships now."""
    return None


def build():
    if sys.platform != "win32":
        raise SystemExit("Build the Windows installer on Windows (or in CI); it needs the MSVC toolchain and NSIS.")
    tauri = cargo_tauri()
    if not tauri:
        raise SystemExit("The installer needs the Tauri CLI: npm ci --prefix tauri/cli")
    build_page.build()
    command = [*tauri, "build", "--bundles", "nsis", "--ci"]
    signing = signing_config()
    if signing:
        command += ["--config", json.dumps(signing)]
    subprocess.run(command, cwd=TAURI, check=True)
    release = TAURI / "target" / "release"
    installers = sorted((release / "bundle" / "nsis").glob(f"Hopline_{version()}_x64-setup.exe"))
    if len(installers) != 1:
        raise SystemExit("Expected one installer, found: " + ", ".join(map(str, installers)))
    OUTPUT.mkdir(parents=True, exist_ok=True)
    results = [OUTPUT / f"Hopline-{build_page.artifact_version()}-x64-setup.exe", OUTPUT / "hopline.exe"]
    shutil.copy2(installers[0], results[0])
    shutil.copy2(release / "hopline.exe", results[1])
    return results


if __name__ == "__main__":
    for path in build():
        print(path)
