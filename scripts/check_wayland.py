#!/usr/bin/env python3
"""Start a Hopline Tauri build in your running Wayland session (Hyprland) for a few seconds,
with throwaway data: a temporary HOME and XDG folders, and a private D-Bus session with no
keyring (so your real keyring and ~/.local/share/dev.hopline.app are never used). Reports
whether the window appeared as a native Wayland window, then closes it.

Usage: python3 scripts/check_wayland.py PROGRAM [--seconds N] [--driver FILE] [--screenshot PNG]
PROGRAM is build/tauri/hopline or the AppImage. --driver needs a build with the e2e feature.
Terminal font at your display scale: build the e2e AppImage (see README) and pass
--driver tests/tauri_font_driver.js --seconds 25 --screenshot build/tauri/terminal-hyprland.png"""
import argparse
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import time

# A session bus without service activation: nothing (such as a keyring daemon) starts on it.
BUS_CONFIG = """<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:dir={directory}</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
"""


def descendants(pid):
    found, queue = set(), [pid]
    while queue:
        parent = queue.pop()
        children = Path(f"/proc/{parent}/task/{parent}/children")
        try:
            for child in children.read_text().split():
                found.add(int(child))
                queue.append(int(child))
        except OSError:
            pass
    return found


def hyprland_window(pids):
    """Only the Hopline window's own entry from hyprctl; other windows are not kept."""
    if not shutil.which("hyprctl"):
        return None
    result = subprocess.run(["hyprctl", "clients", "-j"], capture_output=True, text=True, timeout=10)
    try:
        clients = json.loads(result.stdout)
    except json.JSONDecodeError:
        return None
    return [{key: client.get(key) for key in ("class", "initialClass", "title", "xwayland", "at", "size", "mapped")}
            for client in clients if client.get("pid") in pids] or None


def monitor_scale():
    """The focused monitor's scale factor, as Hyprland reports it."""
    if not shutil.which("hyprctl"):
        return None
    result = subprocess.run(["hyprctl", "monitors", "-j"], capture_output=True, text=True, timeout=10)
    try:
        monitors = json.loads(result.stdout)
    except json.JSONDecodeError:
        return None
    return next((monitor.get("scale") for monitor in monitors if monitor.get("focused")), None)


def window_screenshot(pids, output):
    """Saves only the Hopline window's rectangle (never the rest of the screen) with grim."""
    window = (hyprland_window(pids) or [None])[0]
    if not window or not shutil.which("grim"):
        return None
    (x, y), (width, height) = window["at"], window["size"]
    output.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["grim", "-g", f"{x},{y} {width}x{height}", str(output)], check=True, timeout=20)
    return str(output)


def check(program, seconds=8, driver=None, screenshot=None):
    if not os.environ.get("WAYLAND_DISPLAY"):
        raise SystemExit("Run this inside your Wayland session (WAYLAND_DISPLAY is not set).")
    with tempfile.TemporaryDirectory(prefix="hopline-wayland-") as directory:
        root = Path(directory)
        for name in ("home", "data", "config", "cache", "bus"):
            (root / name).mkdir(mode=0o700)
        (root / "bus.conf").write_text(BUS_CONFIG.format(directory=root / "bus"))
        env = {key: value for key, value in os.environ.items()
               if key not in ("DBUS_SESSION_BUS_ADDRESS", "DISPLAY", "HOPLINE_E2E_DRIVER")}
        env.update(HOME=str(root / "home"), XDG_DATA_HOME=str(root / "data"), XDG_CONFIG_HOME=str(root / "config"),
                   XDG_CACHE_HOME=str(root / "cache"), GDK_BACKEND="wayland", SHELL="/bin/sh")
        if driver:
            env.update(HOPLINE_E2E_DRIVER=str(driver), HOPLINE_E2E_TIMEOUT=str(seconds + 30))
        process = subprocess.Popen(["dbus-run-session", "--config-file", str(root / "bus.conf"), "--", str(program)],
                                   env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                   start_new_session=True)
        windows, started = [], time.monotonic()
        try:
            while time.monotonic() - started < seconds and process.poll() is None:
                for window in hyprland_window(descendants(process.pid)) or []:
                    if all(seen["title"] != window["title"] for seen in windows):
                        windows.append(window)
                time.sleep(0.5)
            alive = process.poll() is None
            saved = window_screenshot(descendants(process.pid), screenshot) if screenshot and alive else None
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()
        stdout, stderr = process.communicate()
        created = sorted(str(path.relative_to(root)) for path in (root / "data").rglob("*"))[:20]
    return {"program": str(program), "running_after_seconds": alive, "exit_code": process.returncode,
            "window": windows[0] if windows else None, "other_windows": windows[1:], "reports": [line for line in stdout.splitlines() if line.startswith("{")],
            "stderr": stderr[-1500:], "data_created": created, "monitor_scale": monitor_scale(), "screenshot": saved}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("program", type=Path)
    parser.add_argument("--seconds", type=int, default=8)
    parser.add_argument("--driver", type=Path)
    parser.add_argument("--screenshot", type=Path, help="save the Hopline window (only) as a PNG at the end")
    arguments = parser.parse_args()
    result = check(arguments.program.resolve(), arguments.seconds, arguments.driver and arguments.driver.resolve(),
                   arguments.screenshot.resolve() if arguments.screenshot else None)
    print(json.dumps(result, indent=1))
    ok = result["window"] and not result["window"]["xwayland"] and (result["running_after_seconds"] or arguments.driver)
    raise SystemExit(0 if ok else 1)
