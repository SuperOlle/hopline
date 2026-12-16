"""Tests for the Tauri desktop shell (app/tauri): its Rust unit tests, and one end-to-end run
of the real build in a sandbox (temporary HOME and data folder, headless sway, a throwaway
D-Bus session with its own keyring, and a throwaway sshd). Nothing touches
~/.local/share/hopline, ~/.local/share/dev.hopline.app or the real keyring."""
import getpass
import http.client
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from tauri_harness import APP, TAURI, Sandbox, Sshd, cargo_build, free_port, local_kex, missing_tools

DRIVER = Path(__file__).with_name("tauri_e2e_driver.js")
STAND_IN = Path(__file__).with_name("github_stand_in.js")
MISSING = missing_tools("grim", "sshd", "ssh-keygen")


class RustTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which("cargo"), "cargo is not installed")
    def test_cargo_test(self):
        """The shell's own tests: paths, validation, keyring format, MCP HTTP rules, streams."""
        subprocess.run([sys.executable, str(APP / "scripts" / "build_page.py")], check=True, capture_output=True)
        result = subprocess.run(["cargo", "test", "--quiet"], cwd=TAURI, capture_output=True, text=True, timeout=600)
        self.assertEqual(result.returncode, 0, result.stdout[-3000:] + result.stderr[-3000:])
        print("\n" + "\n".join(line for line in result.stdout.splitlines() if line.startswith("test result")))


def mcp_call(url, token, method, params=None, *, request_id=1):
    """One MCP request over HTTP, the way an agent sends it."""
    host, port = url.split("//", 1)[1].split("/", 1)[0].split(":")
    connection = http.client.HTTPConnection(host, int(port), timeout=70)
    body = json.dumps({"jsonrpc": "2.0", "id": request_id, "method": method, **({"params": params} if params else {})})
    connection.request("POST", "/mcp", body, {"Authorization": "Bearer " + token, "Content-Type": "application/json",
                                             "Accept": "application/json, text/event-stream",
                                             "MCP-Protocol-Version": "2025-06-18"})
    response = connection.getresponse()
    data = response.read()
    connection.close()
    return response.status, json.loads(data) if data else None


class TunnelPage(BaseHTTPRequestHandler):
    """The page behind the tunnel: the e2e fetches it through a local forward."""
    body = b"hello through the tunnel\n" * 2000

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


def fetch_through(port):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=20)
    connection.request("GET", "/")
    response = connection.getresponse()
    body = response.read()
    connection.close()
    return response.status, body


def port_closed(port):
    with socket.socket() as probe:
        probe.settimeout(1)
        return probe.connect_ex(("127.0.0.1", port)) != 0


@unittest.skipIf(MISSING, "Needs " + ", ".join(MISSING))
@unittest.skipIf(os.environ.get("HOPLINE_SKIP_TAURI_E2E") == "1", "HOPLINE_SKIP_TAURI_E2E=1")
class TauriEndToEndTest(unittest.TestCase):
    maxDiff = None

    def test_first_run_ssh_sftp_jump_mcp_github_lock_rotation_restart(self):
        cargo_build("--release", "--features", "e2e", "--target-dir", "target/e2e")
        binary = TAURI / "target/e2e/release/hopline"
        with Sandbox() as box:
            box.start_compositor()
            sshd = Sshd(box.root / "sshd")
            passphrase = "correct horse battery"
            sudo_password = "hopline-e2e-sudo-pw-9182"
            user_key = sshd.user_key("user", passphrase)
            import_key = sshd.user_key("import_user", "")
            sshd.configure_sudo(sudo_password)
            sshd.start()
            self.addCleanup(sshd.stop)
            # Fixture OpenSSH config inside the throwaway sandbox HOME (never live user data).
            sandbox_ssh = box.home / ".ssh"
            (sandbox_ssh / "conf.d").mkdir(parents=True, mode=0o700)
            (sandbox_ssh / "id_import").write_text(import_key)
            (sandbox_ssh / "id_import").chmod(0o600)
            (sandbox_ssh / "config").write_text(
                "Include conf.d/*.conf\n"
                "Host imported-hop\n"
                "  HostName 127.0.0.1\n"
                f"  Port {sshd.port}\n"
                f"  User {getpass.getuser()}\n"
                "  IdentityFile ~/.ssh/id_import\n"
                "  ForwardAgent yes\n"
            )
            (sandbox_ssh / "conf.d" / "jump.conf").write_text(
                "Host imported-via-jump\n"
                "  HostName 127.0.0.1\n"
                f"  Port {sshd.port}\n"
                f"  User {getpass.getuser()}\n"
                "  IdentityFile ~/.ssh/id_import\n"
                "  ProxyJump imported-hop\n"
            )
            (sshd.remote / "remote.txt").write_text("hello from the server\n")
            (box.home / "upload.txt").write_text("hello from the device\n")
            page = ThreadingHTTPServer(("127.0.0.1", 0), TunnelPage)
            threading.Thread(target=page.serve_forever, daemon=True).start()
            self.addCleanup(page.server_close)
            self.addCleanup(page.shutdown)
            busy = socket.socket()
            busy.bind(("127.0.0.1", 0))
            busy.listen()
            self.addCleanup(busy.close)
            used_ports = {sshd.port, page.server_address[1], busy.getsockname()[1]}

            def distinct_free_port():
                for _ in range(50):
                    port = free_port()
                    if port not in used_ports:
                        used_ports.add(port)
                        return port
                return free_port()

            config = {
                "user": getpass.getuser(), "sshPort": sshd.port, "fingerprint": sshd.fingerprint, "kex": local_kex(),
                "userKey": user_key, "passphrase": passphrase, "sudoPassword": sudo_password, "remoteDir": str(sshd.remote),
                "snippetTitle": "Snippet test", "snippetScript": "echo snippet-$((1+1))", "snippetOutput": "snippet-2",
                "backupPassphrase": "a long backup passphrase", "masterPassword": "a long master password",
                "exportPath": str(box.root / "exported.hopline-backup"), "backupPath": str(box.root / "exported.hopline-backup"),
                "editedText": "edited in Hopline\n", "mcpPort": distinct_free_port(), "repository": "e2e/vault",
                "githubToken": "github_pat_e2e_sandbox", "flags": str(box.flags), "home": str(box.home),
                "deviceFiles": str(box.data / "device-files"),
                "httpPort": page.server_address[1], "tunnelPort": distinct_free_port(), "busyPort": busy.getsockname()[1],
            }
            log = []
            all_failed = []
            stderr_logs = []

            def drive(phase, on_wait=None, *, stop_on_failure=True, timeout=300, **extra):
                driver = box.root / f"driver-{phase}.js"
                driver.write_text("const E2E = " + json.dumps({**config, **extra, "phase": phase}) + ";\n" +
                                  STAND_IN.read_text() + DRIVER.read_text())
                code, found, stderr = box.drive(binary, driver, on_wait, timeout=timeout)
                for item in found:
                    log.append({"phase": phase, **item})
                    if "step" in item:
                        print(f"  [{phase}] {'ok ' if item['ok'] else 'FAIL'} {item['step']}"
                              + ("" if item["ok"] else ": " + item["error"]))
                        if not item["ok"]:
                            diag = {k: item[k] for k in ("detail", "failureScreenshot", "activePage", "paletteOpen",
                                                         "paletteSelected", "session", "tunnels", "status", "toast",
                                                         "openDialogs", "openPrompt", "terminalTail")
                                    if item.get(k) not in (None, "", [], False)}
                            if diag:
                                print(f"    diag: {json.dumps(diag, ensure_ascii=False)}")
                failed = [item for item in found if item.get("ok") is False]
                done = [item for item in found if item.get("done") == phase]
                if failed:
                    all_failed.extend({"phase": phase, **item} for item in failed)
                    stderr_logs.append(f"=== {phase} (code={code}) ===\n{stderr[-3000:]}")
                if stop_on_failure:
                    self.assertEqual(failed, [], stderr[-3000:])
                    self.assertEqual(code, 0, stderr[-3000:])
                    self.assertTrue(done, f"{phase} did not finish: {stderr[-3000:]}")
                elif not done:
                    all_failed.append({"phase": phase, "step": phase, "ok": False, "error": f"{phase} did not finish (code={code})"})
                    stderr_logs.append(f"=== {phase} (code={code}) ===\n{stderr[-3000:]}")
                return found, (done[0] if done else None)

            # 1. A fresh install: entries made in the editors, then an encrypted backup exported.
            seed, _ = drive("seed")
            backup = json.loads(Path(config["exportPath"]).read_text())
            self.assertEqual(backup["format"], "hopline-workspace")
            self.assertTrue((box.data / "vault").is_dir())
            for path in (box.data / "vault").rglob("*"):
                if path.is_file():
                    self.assertEqual(path.stat().st_mode & 0o777, 0o600, path)

            # 2. Another fresh device (new data folder and keyring) restores that backup.
            shutil.move(box.root / "data", box.root / "data-seed")
            (box.root / "data").mkdir(mode=0o700)
            shutil.rmtree(box.flags, ignore_errors=True)
            mcp = {}

            def main_wait(item):
                name = item["wait"]
                if name == "mcp":
                    url, token = item["url"], item["token"]
                    mcp.update(url=url, token=token)
                    port = int(url.rsplit(":", 1)[1].split("/")[0])
                    self.assertEqual(port, config["mcpPort"])
                    self.assertEqual(mcp_call(url, "x" * 43, "tools/list")[0], 401)
                    status, reply = mcp_call(url, token, "initialize", {"protocolVersion": "2025-06-18",
                                                                       "capabilities": {}, "clientInfo": {"name": "e2e"}})
                    self.assertEqual((status, reply["result"]["serverInfo"]["name"]), (200, "hopline"))
                    status, reply = mcp_call(url, token, "tools/list", request_id=2)
                    tools = [tool["name"] for tool in reply["result"]["tools"]]
                    self.assertIn("add_connection", tools)
                    self.assertIn("sync", tools)
                    self.assertNotIn("push_to_github", tools)
                    self.assertNotIn("pull_from_github", tools)
                    status, reply = mcp_call(url, token, "tools/call", {"name": "add_connection", "arguments": {
                        "name": "From agent", "host": "agent.invalid", "port": 2222}}, request_id=3)
                    self.assertEqual(status, 200)
                    self.assertNotIn("isError", reply["result"], reply)
                    mcp["added"] = json.loads(reply["result"]["content"][0]["text"])
                elif name.startswith("free-port"):
                    port = distinct_free_port()
                    if "tunnel" in name:
                        config["tunnelPort"] = port
                    return {"port": port}
                elif name == "tunnel":
                    # Two requests, one after the other: each socket gets its own channel.
                    self.assertEqual(item["port"], config["tunnelPort"])
                    for _ in range(2):
                        status, body = fetch_through(item["port"])
                        self.assertEqual((status, body), (200, TunnelPage.body))
                    return {"status": status, "bytes": len(body)}
                elif name == "tunnel-closed":
                    self.assertTrue(port_closed(item["port"]), "The tunnel port is still open.")
                elif name in ("mcp-stopped", "mcp-revoked"):
                    self.assertTrue(port_closed(config["mcpPort"]), name)
                elif name.startswith(("terminal-screenshot", "failure-screenshot")):
                    # The terminal as WebKitGTK draws it, kept next to the build for a person to look at.
                    output = APP / "build/tauri" / item["name"]
                    output.parent.mkdir(parents=True, exist_ok=True)
                    try:
                        box.screenshot(output)
                    except Exception as err:
                        print(f"  [screenshot] failed to capture {item['name']}: {err}")
                return {}

            try:
                main, _ = drive("main", main_wait, stop_on_failure=False, continueOnFailure=True)
                def host_check(label, fn):
                    try:
                        fn()
                    except Exception as error:
                        print(f"  [host] FAIL {label}: {error}")
                        all_failed.append({"phase": "host", "step": label, "ok": False, "error": str(error)})
                host_check("mcp added connection", lambda: self.assertEqual(mcp.get("added", {}).get("name"), "From agent"))
                host_check("SFTP upload.txt", lambda: self.assertEqual((sshd.remote / "upload.txt").read_text(), "hello from the device\n"))
                host_check("SFTP remote.txt", lambda: self.assertEqual((box.home / "remote.txt").read_text(), "hello from the server\n"))
                host_check("SFTP edited remote.txt", lambda: self.assertEqual((sshd.remote / "remote.txt").read_text(), config["editedText"]))
                def check_installed_key():
                    ak = sshd.remote / ".ssh" / "authorized_keys"
                    self.assertTrue(ak.is_file(), "authorized_keys was not created")
                    lines = [line for line in ak.read_text().splitlines() if line.strip()]
                    self.assertEqual(len(lines), 1, f"Expected 1 line after double install, got {len(lines)}: {lines}")
                    self.assertTrue(lines[0].startswith("ssh-ed25519 "), lines[0])
                    self.assertEqual((sshd.remote / ".ssh").stat().st_mode & 0o777, 0o700)
                    self.assertEqual(ak.stat().st_mode & 0o777, 0o600)
                host_check("installed public key idempotency and permissions", check_installed_key)
                key_id = next((item["detail"]["keyId"] for item in main
                               if item.get("ok") and item.get("step", "").startswith("unlock after idle")
                               and isinstance(item.get("detail"), dict) and "keyId" in item["detail"]), None)

                # 3. Restart: reopen with the master password, then the server's host key changes.
                def reopen_wait(item):
                    if item["wait"] == "rehost":
                        sshd.stop()
                        replacement = Sshd(box.root / "sshd", port=sshd.port, host_key=box.root / "sshd" / "new-host")
                        replacement.start()
                        self.addCleanup(replacement.stop)
                    elif item["wait"].startswith("failure-screenshot"):
                        output = APP / "build/tauri" / item["name"]
                        output.parent.mkdir(parents=True, exist_ok=True)
                        try:
                            box.screenshot(output)
                        except Exception as err:
                            print(f"  [screenshot] failed to capture {item['name']}: {err}")
                    return {}

                if key_id:
                    drive("reopen", reopen_wait, stop_on_failure=False, continueOnFailure=True, keyId=key_id)
                else:
                    all_failed.append({"phase": "reopen", "step": "reopen", "ok": False, "error": "skipped: no keyId from main"})

                # Only the sandbox was used.
                host_check("desktop.lock exists", lambda: self.assertTrue((box.data / "desktop.lock").exists()))
            finally:
                if os.environ.get("HOPLINE_E2E_LOG"):
                    Path(os.environ["HOPLINE_E2E_LOG"]).write_text(json.dumps(log, indent=1))
            steps = [item["step"] for item in log if item.get("ok")]
            print(f"  {len(steps)} end-to-end steps passed, {len(all_failed)} failed")
            self.assertNotIn(sudo_password, json.dumps(log), "sudo password leaked into e2e report log")
            self.assertNotIn(sudo_password, "\n".join(stderr_logs), "sudo password leaked into stderr")
            self.assertEqual(all_failed, [], "\n".join(stderr_logs))


if __name__ == "__main__":
    unittest.main()
