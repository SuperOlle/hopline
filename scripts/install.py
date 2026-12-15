#!/usr/bin/env python3
"""Install Hopline's Tauri desktop app for your account only (no root):

  ~/.local/bin/hopline                                     the program (or the AppImage)
  ~/.local/share/applications/dev.hopline.app.desktop      the launcher entry
  ~/.local/share/icons/hicolor/128x128/apps/dev.hopline.app.png

Run python3 scripts/package.py first. --uninstall removes these three files and nothing else:
your Hopline data in ~/.local/share/dev.hopline.app stays."""
import argparse
from pathlib import Path
import shutil
import sys

SCRIPTS = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS))
from package import APP_ID, OUTPUT, desktop_entry  # noqa: E402


def targets(prefix):
    return {
        "program": prefix / "bin" / "hopline",
        "desktop": prefix / "share" / "applications" / f"{APP_ID}.desktop",
        "icon": prefix / "share" / "icons" / "hicolor" / "128x128" / "apps" / f"{APP_ID}.png",
    }


def install(prefix, appimage=False):
    paths = targets(prefix)
    if appimage:
        images = sorted(OUTPUT.glob("Hopline-*-x86_64.AppImage"))
        if not images:
            raise SystemExit("No AppImage in build/tauri. Run: python3 scripts/package.py")
        program = images[-1]
    else:
        program = OUTPUT / "hopline"
        if not program.exists():
            raise SystemExit("No program in build/tauri. Run: python3 scripts/package.py --no-appimage")
    for path in paths.values():
        path.parent.mkdir(parents=True, exist_ok=True)
    # Copy beside the target, then rename, so a running Hopline keeps its old file.
    temporary = paths["program"].with_name(".hopline-install")
    shutil.copyfile(program, temporary)
    temporary.chmod(0o755)
    temporary.replace(paths["program"])
    paths["desktop"].write_text(desktop_entry(str(paths["program"])))
    shutil.copyfile(OUTPUT / f"{APP_ID}.png", paths["icon"])
    return paths


def uninstall(prefix):
    removed = []
    for path in targets(prefix).values():
        if path.is_file() or path.is_symlink():
            path.unlink()
            removed.append(path)
    return removed


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--prefix", type=Path, default=Path.home() / ".local", help="default: ~/.local")
    parser.add_argument("--appimage", action="store_true", help="install the AppImage instead of the plain program")
    parser.add_argument("--uninstall", action="store_true")
    arguments = parser.parse_args()
    prefix = arguments.prefix.expanduser().resolve()
    if arguments.uninstall:
        for path in uninstall(prefix):
            print("Removed", path)
    else:
        for path in install(prefix, arguments.appimage).values():
            print("Installed", path)
