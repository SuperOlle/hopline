"""Two devices, one GitHub vault: the desktop build (in a sandbox, as in test_tauri.py) and the
Android build on an emulator (never a phone, as in test_tauri_android.py) take turns on one
test repository. The repository is the GitHub stand-in from tests/github_stand_in.js; this
test carries it from one device to the other between their turns, so no real GitHub account,
token or repository is used.

  1. Desktop: sets up the vault, syncs three connections and a snippet, then edits them
     offline (the changes wait on the desktop).
  2. Phone: joins with the desktop's vault key and edits the same entries: a different field
     of Alpha, the same field of Beta, deletes Gamma (which the desktop edited), adds Delta.
  3. Desktop: starts, syncs; different fields merge, Beta gets a conflict copy, Gamma is kept,
     a notice lists both. Undo last sync restores the desktop's own version; restoring the
     newest snapshot brings the merge back.
  4. Phone: syncs on start and ends with exactly the desktop's entries.

Runs when HOPLINE_ANDROID_SERIAL names an emulator and the e2e APK is built."""
import json
import os
from pathlib import Path
import shutil
import time
import unittest

from tauri_harness import APP, TAURI, Sandbox, cargo_build, missing_tools
from test_tauri_android import ADB, EXTERNAL, PACKAGE, SERIAL, SHOTS, SLOW, Emulator, version

DESKTOP_DRIVER = Path(__file__).with_name("tauri_e2e_driver.js")
ANDROID_DRIVER = Path(__file__).with_name("tauri_android_driver.js")
STAND_IN = Path(__file__).with_name("github_stand_in.js")
MISSING = missing_tools("grim")


def detail(found, step_start):
    return next(item["detail"] for item in found if item.get("step", "").startswith(step_start))


@unittest.skipUnless(SERIAL, "Set HOPLINE_ANDROID_SERIAL=emulator-<port> to run the two-device test")
@unittest.skipIf(MISSING, "Needs " + ", ".join(MISSING))
@unittest.skipIf(os.environ.get("HOPLINE_SKIP_TAURI_E2E") == "1", "HOPLINE_SKIP_TAURI_E2E=1")
class TwoDeviceSyncTest(unittest.TestCase):
    maxDiff = None

    def test_desktop_and_emulator_merge_through_one_vault(self):
        apk = APP / "build" / "tauri" / f"Hopline-{version()}-e2e.apk"
        if not apk.exists():
            self.skipTest(f"Build {apk.name} first: python3 scripts/package_android.py --e2e --abi x86_64")
        if not Path(ADB).exists() and not shutil.which(ADB):
            self.skipTest("adb is not installed")
        device = Emulator(SERIAL)
        cargo_build("--release", "--features", "e2e", "--target-dir", "target/e2e")
        binary = TAURI / "target/e2e/release/hopline"
        common = {"repository": "e2e/two-devices", "githubToken": "e2e-stand-in-token"}
        log = []

        with Sandbox() as box:
            box.start_compositor()
            desktop_config = {**common, "flags": str(box.flags), "home": str(box.home)}

            def desktop(phase, **extra):
                driver = box.root / f"driver-{phase}.js"
                driver.write_text("const E2E = " + json.dumps({**desktop_config, **extra, "phase": phase}) + ";\n" +
                                  STAND_IN.read_text() + DESKTOP_DRIVER.read_text())
                code, found, stderr = box.drive(binary, driver)
                for item in found:
                    log.append({"device": "desktop", "phase": phase, **item})
                    if "step" in item:
                        print(f"  [desktop {phase}] {'ok ' if item['ok'] else 'FAIL'} {item['step']}"
                              + ("" if item["ok"] else ": " + item["error"]), flush=True)
                self.assertEqual([item for item in found if item.get("ok") is False], [], stderr[-3000:])
                self.assertEqual(code, 0, stderr[-3000:])
                self.assertTrue([item for item in found if item.get("done") == phase], stderr[-3000:])
                return found

            folder = EXTERNAL + "/e2e"

            def phone(phase, **extra):
                device.shell(f"mkdir -p {folder}/flags && rm -f {folder}/flags/* {folder}/reports.jsonl")
                device.hand_over()
                config = {**common, "flags": folder + "/flags", "deviceFiles": EXTERNAL, "slow": SLOW}
                device.push_text("const E2E = " + json.dumps({**config, **extra, "phase": phase}) + ";\n" +
                                 STAND_IN.read_text() + ANDROID_DRIVER.read_text(), folder + "/driver.js")
                device.shell(f"am force-stop {PACKAGE}")
                device.shell(f"am start -W -n {PACKAGE}/.MainActivity")
                seen, found = 0, []
                end = time.time() + 900 * SLOW / 4
                while time.time() < end:
                    lines = device.shell(f"cat {folder}/reports.jsonl 2>/dev/null", check=False).splitlines()
                    for line in lines[seen:]:
                        if not line.startswith("{"):
                            continue
                        item = json.loads(line)
                        found.append(item)
                        log.append({"device": "phone", "phase": phase, **item})
                        if "step" in item:
                            print(f"  [phone {phase}] {'ok ' if item['ok'] else 'FAIL'} {item['step']}"
                                  + ("" if item["ok"] else ": " + item["error"]), flush=True)
                        if item.get("ok") is False:
                            device.screenshot(SHOTS / f"failure-two-{phase}.png")
                            self.fail(json.dumps(item, indent=1))
                        if "wait" in item:
                            device.push_text("{}", f"{folder}/flags/{item['wait']}")
                        if item.get("done") == phase:
                            return found
                    seen = len(lines)
                    time.sleep(2)
                device.screenshot(SHOTS / f"timeout-two-{phase}.png")
                self.fail(f"phone {phase} did not finish")

            # A fresh install on the emulator (its own data and Keystore key).
            device.adb("uninstall", PACKAGE, check=False)
            self.assertIn("Success", device.adb("install", str(apk)).stdout.decode())
            device.shell(f"mkdir -p {EXTERNAL}")
            device.hand_over()

            # 1. Desktop sets up the vault, then edits offline.
            found = desktop("two-a")
            vault_key = detail(found, "desktop sets up")["vaultKey"]
            offline = detail(found, "desktop edits while offline")
            self.assertEqual(offline["line"], "Offline, 3 changes waiting")

            # 2. The phone joins and changes the same entries.
            found = phone("two-a", vaultKey=vault_key, github=offline["github"], githubOnline=True)
            after_phone = detail(found, "phone joins")["github"]

            # 3. The desktop syncs its waiting changes with the phone's, then undoes and restores.
            found = desktop("two-b", github=after_phone, githubOnline=True)
            merged = detail(found, "desktop starts")
            print("  desktop notice:", merged["notice"])
            restored = detail(found, "undo last sync")
            self.assertEqual(restored["reasons"][:2], ["restore", "restore"])

            # 4. The phone syncs on start and agrees with the desktop.
            found = phone("two-b", github=restored["github"], githubOnline=True, expected=restored["expected"])
            self.assertEqual(detail(found, "phone syncs on start")["entries"], restored["expected"])
            device.shell(f"am force-stop {PACKAGE}")
            device.shell(f"rm -f {folder}/driver.js")

        if os.environ.get("HOPLINE_E2E_LOG"):
            Path(os.environ["HOPLINE_E2E_LOG"]).with_suffix(".two-devices.json").write_text(json.dumps(log, indent=1))
        print("  " + str(len([item for item in log if item.get("ok")])) + " two-device steps passed")


if __name__ == "__main__":
    unittest.main()
