#!/usr/bin/env python3
"""Open Hopline's Tauri build on Linux, or capture its window.

  python3 scripts/main.py                  build the program (scripts/package.py --no-appimage) and open it
  python3 scripts/main.py --screenshot P   run the quick tests (page, Rust shell with its sshd tests,
                                           MCP), then open the build in a sandbox (temporary HOME and
                                           data folder, headless sway, throwaway keyring) and save its
                                           window as the PNG P. The end-to-end runs take minutes; they
                                           run with `python3 scripts/run_tests.py`.

The screenshot never touches ~/.local/share/dev.hopline.app or your keyring."""
import argparse
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

SCRIPTS = Path(__file__).resolve().parent
ROOT = SCRIPTS.parent
sys.path.insert(0, str(SCRIPTS))
sys.path.insert(0, str(ROOT / "tests"))

WINDOW = (1160, 780)


def program():
    import package

    package.build(appimage=False)
    return package.OUTPUT / "hopline"


def screenshot(path, seconds=8):
    from tauri_harness import KEYRING_LAUNCHER, Sandbox, missing_tools

    missing = missing_tools("grim")
    if missing:
        raise SystemExit("The screenshot needs " + ", ".join(missing) + ".")
    binary = program()
    path.parent.mkdir(parents=True, exist_ok=True)
    with Sandbox() as box:
        box.start_compositor(resolution=WINDOW)
        launcher = box.root / "launch.sh"
        launcher.write_text(KEYRING_LAUNCHER)
        process = subprocess.Popen(["dbus-run-session", "--", "sh", str(launcher), str(binary)],
                                   env=box.environment(), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                                   start_new_session=True)
        try:
            time.sleep(seconds)
            if process.poll() is not None:
                raise SystemExit("Hopline closed before the screenshot: " + process.stderr.read().decode()[-1500:])
            box.screenshot(path)
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                process.wait(timeout=10)
            process.stderr.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--screenshot", type=Path)
    args = parser.parse_args()
    if args.screenshot:
        from run_tests import run_tests

        os.environ["HOPLINE_SKIP_TAURI_E2E"] = "1"
        os.environ.pop("HOPLINE_ANDROID_SERIAL", None)
        if not run_tests():
            raise SystemExit("Hopline tests failed.")
        screenshot(args.screenshot.resolve())
        return
    os.execv(program(), ["hopline"])


if __name__ == "__main__":
    main()
