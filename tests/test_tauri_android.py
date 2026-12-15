"""End-to-end test of the Tauri Android build on an Android emulator (never a phone).

It installs the previous release (Hopline.apk, today 1.45.0), then the e2e build over it with
`adb install -r` (an update), and drives the app with tests/tauri_android_driver.js:
first run after the update, a backup saved to Downloads and imported again through the
Storage Access Framework picker on a fresh install, SSH with a passphrase key and a jump
host to a throwaway sshd on this computer (10.0.2.2 from the emulator) on the native core, a tunnel
fetched through adb forward, the local
terminal and its character spacing, Back, SFTP upload/download, importing and saving
device files through the picker, lock/unlock, device key rotation, a restart, and that
the Keystore key is not exportable.

It runs only when HOPLINE_ANDROID_SERIAL names an emulator (emulator-5584...), and checks
that the device says it is one. Build the APK first:
  python3 scripts/package_android.py --e2e --abi x86_64
"""
import getpass
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import threading
import time
import unittest
import xml.etree.ElementTree as ElementTree

from tauri_harness import APP, Sshd, free_port, missing_tools

TAURI = APP / "tauri"
DRIVER = Path(__file__).with_name("tauri_android_driver.js")
STAND_IN = Path(__file__).with_name("github_stand_in.js")
PACKAGE = "dev.hopline.app"
EXTERNAL = f"/data/data/{PACKAGE}/files/device-files"
DOWNLOADS = "/storage/emulated/0/Download"
SERIAL = os.environ.get("HOPLINE_ANDROID_SERIAL", "")
ADB = os.environ.get("HOPLINE_ADB", str(TAURI / ".tools/android/sdk/platform-tools/adb"))
SLOW = float(os.environ.get("HOPLINE_ANDROID_SLOW", "4"))
SHOTS = APP / "build" / "tauri" / "android"


def version():
    return json.loads((TAURI / "tauri.conf.json").read_text())["version"]


def version_code():
    return json.loads((TAURI / "tauri.conf.json").read_text())["bundle"]["android"]["versionCode"]


class TunnelPage(BaseHTTPRequestHandler):
    """The page behind the tunnel, on this computer's loopback (the SSH server's side)."""
    body = b"hello through the tunnel on Android\n" * 1000

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


class Emulator:
    """adb pinned to one emulator serial; refuses anything that is not an emulator."""

    def __init__(self, serial):
        if not re.fullmatch(r"emulator-\d+", serial):
            raise unittest.SkipTest("HOPLINE_ANDROID_SERIAL must name an emulator, such as emulator-5584")
        self.serial = serial
        qemu = self.shell("getprop ro.kernel.qemu; getprop ro.boot.qemu").split()
        if "1" not in qemu:
            raise RuntimeError(f"{serial} does not report itself as an emulator; refusing to test on it.")

    def adb(self, *args, check=True, timeout=600, **options):
        result = subprocess.run([ADB, "-s", self.serial, *args], capture_output=True, timeout=timeout, **options)
        if check and result.returncode:
            raise RuntimeError(f"adb {' '.join(args)}: {result.stdout!r} {result.stderr!r}")
        return result

    def shell(self, command, check=True, timeout=600):
        return self.adb("shell", command, check=check, timeout=timeout).stdout.decode(errors="replace")

    def push_text(self, text, path):
        with tempfile.NamedTemporaryFile("w", delete=False, suffix=".tmp") as file:
            file.write(text)
        try:
            self.adb("push", file.name, path + ".tmp")
            self.shell(f"mv '{path}.tmp' '{path}'")
        finally:
            os.unlink(file.name)
        if path.startswith(EXTERNAL):
            self.hand_over()

    def hand_over(self):
        """adb root creates files as root; Android only lets the app use its own files folder's
        entries when the app owns them."""
        uid = self.shell(f"stat -c %u /data/data/{PACKAGE}").strip()
        files_dir = f"/data/data/{PACKAGE}/files"
        self.shell(f"chown {uid}:{uid} '{files_dir}' && chmod u+rwX '{files_dir}' && "
                   f"chown -R {uid}:{uid} '{EXTERNAL}' && chmod -R u+rwX '{EXTERNAL}' && "
                   f"restorecon -R '{files_dir}' 2>/dev/null || true")

    def screenshot(self, output):
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(self.adb("exec-out", "screencap", "-p").stdout)

    def ui(self):
        """The current screen's view tree (uiautomator), as (text, resource id, bounds) rows."""
        for _ in range(10):
            dump = self.shell("uiautomator dump /data/local/tmp/hopline-ui.xml >/dev/null 2>&1; "
                              "cat /data/local/tmp/hopline-ui.xml", check=False)
            if dump.startswith("<?xml"):
                rows = []
                for node in ElementTree.fromstring(dump).iter("node"):
                    bounds = [int(n) for n in re.findall(r"\d+", node.get("bounds", ""))]
                    rows.append((node.get("text", ""), node.get("resource-id", ""), node.get("content-desc", ""),
                                 node.get("package", ""), bounds))
                return rows
            time.sleep(3)
        raise RuntimeError("uiautomator could not read the screen")

    def tap(self, bounds):
        x, y = (bounds[0] + bounds[2]) // 2, (bounds[1] + bounds[3]) // 2
        self.shell(f"input tap {x} {y}")

    def wait_for(self, match, label, timeout=240):
        end = time.time() + timeout * SLOW / 4
        while time.time() < end:
            for row in self.ui():
                if match(row):
                    return row
            time.sleep(2)
        raise AssertionError("The picker never showed " + label)


@unittest.skipUnless(SERIAL, "Set HOPLINE_ANDROID_SERIAL=emulator-<port> to run the Android emulator test")
class TauriAndroidEndToEndTest(unittest.TestCase):
    maxDiff = None

    def test_update_first_run_ssh_saf_lock_rotation_restart(self):
        missing = missing_tools("sshd", "ssh-keygen")
        missing = [tool for tool in missing if tool not in ("sway", "dbus-run-session", "gnome-keyring-daemon")]
        if missing:
            self.skipTest("Needs " + ", ".join(missing))
        apk = APP / "build" / "tauri" / f"Hopline-{version()}-e2e.apk"
        if not apk.exists():
            self.skipTest(f"Build {apk.name} first: python3 scripts/package_android.py --e2e --abi x86_64")
        device = Emulator(SERIAL)
        with tempfile.TemporaryDirectory(prefix="hopline-android-") as folder:
            root = Path(folder)
            self.run_test(device, apk, root)

    def run_test(self, device, apk, root):
        # SSH signs in the native core, so Ed25519 works even where the WebView has no Ed25519
        # in WebCrypto (Chrome before 137, like the emulator's built-in WebView 124).
        webview = re.search(r"Current WebView package \(name, version\): \([^,]+, ([\d.]+)\)", device.shell("dumpsys webviewupdate"))
        key_type = "ed25519"
        print(f"  WebView {webview.group(1) if webview else '?'}: SSH keys {key_type}")
        sshd = Sshd(root / "sshd", key_type=key_type)
        passphrase = "correct horse battery"
        user_key = sshd.user_key("user", passphrase)
        sshd.start()
        self.addCleanup(sshd.stop)
        (sshd.remote / "remote.txt").write_text("hello from the server\n")
        page = ThreadingHTTPServer(("127.0.0.1", 0), TunnelPage)
        threading.Thread(target=page.serve_forever, daemon=True).start()
        self.addCleanup(page.server_close)
        self.addCleanup(page.shutdown)
        stamp = str(int(time.time()))
        backup_name = f"hopline-e2e-{stamp}.hopline-backup"
        import_name = f"picked-{stamp}.txt"
        config = {
            "user": getpass.getuser(), "sshHost": "10.0.2.2", "sshPort": sshd.port, "fingerprint": sshd.fingerprint,
            "userKey": user_key, "passphrase": passphrase,
            "snippetTitle": "Snippet test", "snippetScript": "echo snippet-$((1+1))", "snippetOutput": "snippet-2",
            "backupPassphrase": "a long backup passphrase", "masterPassword": "a long master password",
            "backupName": backup_name, "importName": import_name,
            # Answered by the in-page stand-in GitHub; never real credentials.
            "repository": "e2e/vault", "githubToken": "e2e-stand-in-token",
            "flags": EXTERNAL + "/e2e/flags", "deviceFiles": EXTERNAL, "slow": SLOW,
            "httpPort": page.server_address[1], "tunnelPort": 18080,
        }
        log = []

        # 1. The previous release, then this build installed over it as an update.
        device.adb("uninstall", PACKAGE, check=False)
        previous = APP / "Hopline.apk"
        if not previous.exists():
            candidates = sorted(
                (p for p in (APP / "build" / "tauri").glob("Hopline-*.apk")
                 if not p.name.endswith("-e2e.apk") and p.name != f"Hopline-{version()}.apk"),
                key=lambda p: p.stat().st_mtime, reverse=True)
            if candidates:
                previous = candidates[0]
        if previous.exists():
            device.adb("install", str(previous))
            update_cmd = ("install", "-r", str(apk))
        else:
            update_cmd = ("install", str(apk))
        rooted = b"adbd is already running as root" in device.adb("root", check=False).stdout or \
            device.shell("id -u", check=False).strip() == "0"
        device.adb("wait-for-device")
        if device.shell("id -u", check=False).strip() == "0" and previous.exists():
            # Stand-in for a phone that used an earlier release: its private vault folder exists.
            uid = device.shell(f"stat -c %u /data/data/{PACKAGE}").strip()
            device.shell(f"mkdir -p /data/data/{PACKAGE}/files/vault/connections && "
                         f"chown -R {uid}:{uid} /data/data/{PACKAGE}/files && restorecon -R /data/data/{PACKAGE}/files")
        update = device.adb(*update_cmd).stdout.decode()
        self.assertIn("Success", update)
        dump = device.shell(f"dumpsys package {PACKAGE}")
        self.assertIn(f"versionCode={version_code()}", dump)
        self.assertNotIn("DEBUGGABLE", dump.split("flags=[", 1)[1].split("]", 1)[0])

        def drive(phase, on_wait=None, fresh_start=True, **extra):
            folder = EXTERNAL + "/e2e"
            device.shell(f"mkdir -p {folder}/flags && rm -f {folder}/flags/* {folder}/reports.jsonl")
            device.hand_over()
            device.push_text("const E2E = " + json.dumps({**config, **extra, "phase": phase}) + ";\n" +
                             STAND_IN.read_text() + DRIVER.read_text(),
                             folder + "/driver.js")
            if fresh_start:
                device.shell(f"am force-stop {PACKAGE}")
            device.shell(f"am start -W -n {PACKAGE}/.MainActivity")
            seen, found = 0, []
            end = time.time() + 1800 * SLOW / 4
            while time.time() < end:
                lines = device.shell(f"cat {folder}/reports.jsonl 2>/dev/null", check=False).splitlines()
                for line in lines[seen:]:
                    if not line.startswith("{"):
                        continue
                    item = json.loads(line)
                    found.append(item)
                    log.append({"phase": phase, **item})
                    if "step" in item:
                        print(f"  [{phase}] {'ok ' if item['ok'] else 'FAIL'} {item['step']}"
                              + ("" if item["ok"] else ": " + item["error"]), flush=True)
                    if item.get("ok") is False:
                        device.screenshot(SHOTS / f"failure-{phase}.png")
                        if sshd.process.poll() is not None:
                            print("  sshd exited:", sshd.process.returncode, sshd.process.stderr.read()[-2000:])
                        self.fail(json.dumps(item, indent=1))
                    if "wait" in item:
                        answer = (on_wait(item) if on_wait else None) or {}
                        device.push_text(json.dumps(answer), f"{folder}/flags/{item['wait']}")
                    if item.get("done") == phase:
                        return found
                seen = len(lines)
                time.sleep(2)
            device.screenshot(SHOTS / f"timeout-{phase}.png")
            self.fail(f"{phase} did not finish")

        def picker(item):
            """Press the Storage Access Framework picker's buttons as a person would."""
            if item["kind"] == "save":
                save = device.wait_for(lambda row: row[1] == "android:id/button1" or row[0].upper() == "SAVE", "Save")
                device.tap(save[4])
            else:
                name = item["name"]
                row = device.wait_for(lambda row: row[0] == name, name)
                device.tap(row[4])
            return {}

        def seed_wait(item):
            if item["wait"].startswith("saf-"):
                return picker(item)
            return {}

        # Backups and picked files from an earlier run would be found instead of this run's.
        device.shell(f"rm -f {DOWNLOADS}/*.hopline-backup {DOWNLOADS}/picked-*.txt {DOWNLOADS}/remote*.txt")
        seed = drive("seed", seed_wait)
        first = next(item for item in seed if item.get("step", "").startswith("first run"))
        keystore = first["detail"]["keystore"]
        self.assertTrue(keystore["encodedIsNull"] and keystore["exportFailed"], keystore)
        print(f"  Keystore: insideSecureHardware={keystore['insideSecureHardware']} securityLevel={keystore.get('securityLevel')}")
        self.assertEqual(first["detail"]["origin"], "http://tauri.localhost")
        saved = device.shell(f"ls {DOWNLOADS}")
        backup = next(name for name in saved.split() if name.endswith(".hopline-backup"))
        device.shell(f"mv '{DOWNLOADS}/{backup}' '{DOWNLOADS}/{backup_name}'")
        self.assertIn('"format":"hopline-workspace"', device.shell(f"cat '{DOWNLOADS}/{backup_name}'").replace(" ", ""))

        # 2. A fresh install: app data and its Keystore key cleared, then restore the backup.
        device.shell(f"pm clear {PACKAGE}")
        device.shell(f"mkdir -p {EXTERNAL}")
        device.hand_over()
        device.push_text("hello from the device\n", EXTERNAL + "/upload.txt")
        device.push_text("picked through the system picker\n", f"{DOWNLOADS}/{import_name}")
        device.shell(f"rm -f {DOWNLOADS}/remote.txt")

        def main_wait(item):
            name = item["wait"]
            if name.startswith("saf-"):
                return picker(item)
            if name.startswith("screenshot"):
                device.screenshot(SHOTS / item["name"])
            elif name == "back":
                device.shell("input keyevent 4")
            elif name == "notifications-allow":
                if int(device.shell("getprop ro.build.version.sdk").strip()) >= 33:
                    allow = device.wait_for(lambda row: row[1].endswith(":id/permission_allow_button")
                                            or row[0].upper() == "ALLOW", "the notification permission dialog")
                    device.tap(allow[4])
            elif name == "background":
                return background(item)
            elif name == "tunnel":
                # adb forward to the emulator only (the serial is pinned), then two requests.
                local = free_port()
                device.adb("forward", f"tcp:{local}", f"tcp:{item['port']}")
                try:
                    for _ in range(2):
                        connection = http.client.HTTPConnection("127.0.0.1", local, timeout=30)
                        connection.request("GET", "/")
                        response = connection.getresponse()
                        body = response.read()
                        connection.close()
                        self.assertEqual((response.status, body), (200, TunnelPage.body))
                finally:
                    device.adb("forward", "--remove", f"tcp:{local}", check=False)
                return {"bytes": len(body)}
            return {}

        def fetch(local):
            connection = http.client.HTTPConnection("127.0.0.1", local, timeout=30)
            try:
                connection.request("GET", "/")
                response = connection.getresponse()
                return response.status, response.read()
            finally:
                connection.close()

        def service_running():
            services = device.shell(f"dumpsys activity services {PACKAGE}")
            return "HoplineService" in services and "isForeground=true" in services

        def background(item):
            """Hopline in the background for five minutes with a tunnel and a session open:
            the tunnel keeps answering, then Stop all in the notification closes everything."""
            self.assertTrue(service_running(), "The foreground service is not running.")
            notifications = device.shell("dumpsys notification --noredact")
            self.assertIn(item["notification"], notifications)
            # Home, then another app in front: Hopline is in the background.
            device.shell("input keyevent 3")
            device.shell("am start -W -a android.settings.SETTINGS")
            local = free_port()
            device.adb("forward", f"tcp:{local}", f"tcp:{item['port']}")
            fetches, received = 0, 0
            try:
                end = time.time() + 300
                while time.time() < end:
                    status, body = fetch(local)
                    self.assertEqual((status, body), (200, TunnelPage.body))
                    fetches += 1
                    received += len(body)
                    time.sleep(15)
                self.assertTrue(service_running(), "The service stopped in the background.")
                top = device.shell("dumpsys activity activities | grep -m1 -E 'topResumedActivity|mResumedActivity'")
                self.assertNotIn(PACKAGE, top, "Hopline was not in the background.")
                print(f"  background: {fetches} fetches, {received} bytes through the tunnel in 5 minutes", flush=True)
                # Stop all, from the notification shade.
                device.shell("cmd statusbar expand-notifications")
                stop = device.wait_for(lambda row: row[0].upper() == "STOP ALL", "Stop all")
                device.screenshot(SHOTS / "notification-android.png")
                device.tap(stop[4])
                end = time.time() + 60
                while service_running() and time.time() < end:
                    time.sleep(1)
                self.assertFalse(service_running(), "The service still runs after Stop all.")
                self.assertNotIn(item["notification"], device.shell("dumpsys notification --noredact"))
                with self.assertRaises((OSError, http.client.HTTPException)):
                    fetch(local)
            finally:
                device.adb("forward", "--remove", f"tcp:{local}", check=False)
                device.shell("cmd statusbar collapse", check=False)
            device.shell(f"am start -W -n {PACKAGE}/.MainActivity")
            return {"fetches": fetches, "bytes": received}

        main = drive("main", main_wait)
        self.assertEqual((sshd.remote / "upload.txt").read_text(), "hello from the device\n")
        self.assertEqual(device.shell(f"cat {EXTERNAL}/remote.txt"), "hello from the server\n")
        self.assertEqual(device.shell(f"cat {DOWNLOADS}/remote.txt"), "hello from the server\n")
        self.assertEqual(device.shell(f"cat {EXTERNAL}/{import_name}"), "picked through the system picker\n")
        key_id = next(item["detail"]["keyId"] for item in main if item.get("step", "").startswith("unlock and rotate"))

        # 3. Restart: force-stop and start again; the vault still opens.
        drive("reopen", keyId=key_id)

        # Cold start of this build (the activity's first frame), for the report.
        device.shell(f"am force-stop {PACKAGE}")
        device.shell(f"rm -f {EXTERNAL}/e2e/driver.js")
        times = []
        for _ in range(3):
            device.shell(f"am force-stop {PACKAGE}")
            time.sleep(3)
            output = device.shell(f"am start -W -n {PACKAGE}/.MainActivity")
            times += [int(n) for n in re.findall(r"TotalTime: (\d+)", output)]
            time.sleep(10)
        device.shell(f"am force-stop {PACKAGE}")
        print(f"  cold start TotalTime ms: {times}")
        if os.environ.get("HOPLINE_E2E_LOG"):
            Path(os.environ["HOPLINE_E2E_LOG"]).write_text(json.dumps({"log": log, "cold_start_ms": times,
                                                                       "rooted": rooted}, indent=1))
        steps = [item["step"] for item in log if item.get("ok")]
        print("  " + str(len(steps)) + " Android end-to-end steps passed")


if __name__ == "__main__":
    unittest.main()
