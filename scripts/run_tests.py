#!/usr/bin/env python3
"""Run all of Hopline's tests: the page's Node tests and the Python tests in tests/ (Rust shell,
MCP listener, Linux end-to-end, and the Android emulator test when HOPLINE_ANDROID_SERIAL is set)."""
from pathlib import Path
import subprocess
import sys
import unittest


def run_tests():
    tests = Path(__file__).resolve().parents[1] / "tests"
    cmd = ["node", "--test", "--test-isolation=none", "--test-timeout=120000", *sorted(tests.glob("*.test.js"))]
    try:
        browser = subprocess.run(cmd, timeout=300)
        browser_ok = browser.returncode == 0
    except subprocess.TimeoutExpired:
        print("Node test suite timed out after 300 s (open handle or hung test).", file=sys.stderr)
        browser_ok = False
    desktop = unittest.TextTestRunner(verbosity=2).run(
        unittest.defaultTestLoader.discover(str(tests), pattern="test_*.py")
    )
    return browser_ok and desktop.wasSuccessful()


if __name__ == "__main__":
    sys.exit(0 if run_tests() else 1)
