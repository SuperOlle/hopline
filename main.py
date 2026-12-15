#!/usr/bin/env python3
"""Top-level entry point delegating to scripts/main.py."""
from pathlib import Path
import runpy

if __name__ == "__main__":
    runpy.run_path(str(Path(__file__).resolve().parent / "scripts" / "main.py"), run_name="__main__")
