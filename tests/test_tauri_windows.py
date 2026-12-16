"""Windows end-to-end tests for the Tauri build, run in CI on windows-latest (see
.github/workflows/ci.yml). Never on a person's computer: they install and remove Hopline and
use a throwaway Credential Manager entry, so they only run when HOPLINE_WINDOWS_E2E=1.

1. TauriWindowsEndToEndTest: the same scenario as the Linux e2e (tests/test_tauri.py) with the
   e2e build in WebView2: the WebCrypto probe, first run and backup import, SSH with a key against
   a throwaway OpenSSH server, jump hosts, a tunnel, local terminals (PowerShell 7, cmd and WSL),
   SFTP, MCP, sync against the GitHub stand-in, lock/unlock, device key rotation, restart and a
   changed host key. The data folder, profile folder and WebView2 storage are throwaway folders;
   the keyring item is dev.hopline.e2e.<random> and is removed afterwards.
   The SSH server is Linux OpenSSH in a WSL 1 distribution (HOPLINE_WSL_DISTRO), which shares
   Windows' loopback, so it is reached at 127.0.0.1 like the Linux test's sshd. Its packages are
   unpacked, not installed (tests/wsl_openssh.sh), and it runs unprivileged as the user hopline.
2. WindowsInstallerTest: the NSIS installer (HOPLINE_WINDOWS_INSTALLER) installs per user without
   admin rights, adds a Start menu entry, starts, and its uninstaller keeps the data folder."""
import base64
import getpass
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer

from tauri_harness import APP, TAURI, cargo_build, free_port, kex_for_openssh, reports
from test_tauri import TunnelPage, fetch_through, mcp_call, port_closed

DRIVER = Path(__file__).with_name("tauri_e2e_driver.js")
STAND_IN = Path(__file__).with_name("github_stand_in.js")
PROBE = APP / "docs" / "history" / "webcrypto-probe.html"
OUTPUT = APP / "build" / "tauri" / "windows"
ENABLED = sys.platform == "win32" and os.environ.get("HOPLINE_WINDOWS_E2E") == "1"
NO_WINDOW = 0x08000000


def default_distro():
    """HOPLINE_WSL_DISTRO, else the first installed WSL distribution (wsl.exe answers in UTF-16)."""
    if os.environ.get("HOPLINE_WSL_DISTRO") or not ENABLED:
        return os.environ.get("HOPLINE_WSL_DISTRO", "")
    try:
        output = subprocess.run(["wsl.exe", "--list", "--quiet"], capture_output=True, timeout=30,
                                creationflags=NO_WINDOW).stdout
    except (OSError, subprocess.TimeoutExpired):
        return ""
    text = output.decode("utf-16-le", "replace") if b"\0" in output else output.decode("utf-8", "replace")
    names = [line.strip().strip("﻿\0") for line in text.splitlines() if line.strip().strip("﻿\0")]
    return names[0] if names else ""


DISTRO = default_distro()


def powershell(script, timeout=60):
    """Windows PowerShell, for the system facts Python has no call for."""
    encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
    result = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
                            capture_output=True, text=True, timeout=timeout, creationflags=NO_WINDOW)
    if result.returncode:
        raise RuntimeError(result.stderr or result.stdout)
    return result.stdout


def screenshot(output):
    """The whole screen as a PNG (the runner's desktop session)."""
    output.parent.mkdir(parents=True, exist_ok=True)
    target = str(output).replace("'", "''")
    powershell("Add-Type -AssemblyName System.Windows.Forms,System.Drawing; "
               "$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; "
               "$i=New-Object System.Drawing.Bitmap $b.Width,$b.Height; "
               "$g=[System.Drawing.Graphics]::FromImage($i); "
               "$g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); "
               f"$i.Save('{target}', [System.Drawing.Imaging.ImageFormat]::Png)")


def kill_tree(pid):
    subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True, creationflags=NO_WINDOW)


def child_names(pid):
    text = powershell(f"Get-CimInstance Win32_Process -Filter 'ParentProcessId={int(pid)}' | "
                      "ForEach-Object { $_.Name }")
    return [line.strip().lower() for line in text.splitlines() if line.strip()]


def access_list(path):
    """The principals in a file's access list, from icacls (one per line after the path)."""
    text = subprocess.run(["icacls", str(path)], capture_output=True, text=True, creationflags=NO_WINDOW).stdout
    lines = [line.strip() for line in text.splitlines() if ":(" in line]
    principals = []
    for line in lines:
        if line.startswith(str(path)):
            line = line[len(str(path)):].strip()
        principals.append(line.split(":(", 1)[0])
    return principals


def assert_user_only(test, path):
    """Asserts that `path`'s ACL allows only the current user and NT AUTHORITY\\SYSTEM."""
    principals = {p.lower() for p in access_list(path)}
    me = "\\" + getpass.getuser().lower()
    test.assertEqual(len(principals), 2, f"{path}: {principals}")
    test.assertIn("nt authority\\system", principals, f"{path}: {principals}")
    test.assertTrue(any(p.endswith(me) for p in principals), f"{path}: {principals}")


def wait_for_webview(folder, seconds=30):
    """WebView2's browser processes outlive the app for a moment; the next run (or moving the
    folder) must wait until none uses `folder`'s storage any more."""
    escaped = str(folder).replace("'", "''")
    for _ in range(seconds * 2):
        left = powershell("Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'msedgewebview2.exe' -and "
                          f"$_.CommandLine -like '*{escaped}*' }} | Measure-Object | "
                          "ForEach-Object { $_.Count }").strip()
        if left in ("", "0"):
            return
        time.sleep(0.5)


def wsl_path(path):
    """D:\\a\\_temp\\x as WSL 1 mounts it: /mnt/d/a/_temp/x."""
    text = str(Path(path).resolve())
    return "/mnt/" + text[0].lower() + text[2:].replace("\\", "/")


WSL_OPENSSH = Path(__file__).with_name("wsl_openssh.sh")
WSL_PREFIX = "/opt/hopline-openssh"
WSL_USER = "hopline"


def wsl_run(distro, user, file, timeout=120):
    """Runs a shell script file in the distribution as `user` (a file, so nothing is re-quoted on
    the way through wsl.exe). Linux programs answer in UTF-8."""
    result = subprocess.run(["wsl.exe", "-d", distro, "-u", user, "--exec", "/bin/sh", wsl_path(file)],
                            capture_output=True, timeout=timeout, creationflags=NO_WINDOW)
    return result.returncode, result.stdout.decode("utf-8", "replace"), result.stderr.decode("utf-8", "replace")


def decode_wsl_output(data):
    """wsl.exe errors are UTF-16LE while Linux stdout is UTF-8."""
    return data.decode("utf-16-le", "replace") if b"\0" in data else data.decode("utf-8", "replace")


def prepare_wsl(distro):
    """Unpacks Debian's OpenSSH into WSL_PREFIX, adds the test user and sets it as the default
    WSL user (tests/wsl_openssh.sh, as root), then terminates the distro so /etc/wsl.conf takes
    effect and verifies that the default user is active (skipping any first-run OOBE prompt).
    Repeating it is quick: it skips what is already there."""
    code, out, err = wsl_run(distro, "root", WSL_OPENSSH, timeout=900)
    if code:
        raise RuntimeError(f"Preparing OpenSSH in WSL failed ({code}):\n{out}\n{err}")
    terminate = subprocess.run(["wsl.exe", "--terminate", distro],
                               capture_output=True, timeout=60, creationflags=NO_WINDOW)
    if terminate.returncode:
        raise RuntimeError(
            f"Terminating WSL ({distro}) failed ({terminate.returncode}): "
            + decode_wsl_output(terminate.stderr or terminate.stdout).strip()
        )
    # Verify the default user is our test user (not root or the first-run OOBE prompt).
    who = subprocess.run(["wsl.exe", "-d", distro, "--", "whoami"],
                         capture_output=True, timeout=120, creationflags=NO_WINDOW)
    user = decode_wsl_output(who.stdout or who.stderr).strip()
    if who.returncode or user != WSL_USER:
        raise RuntimeError(
            f"WSL ({distro}) default user check failed (rc={who.returncode}, got={user!r}, expected={WSL_USER!r}): "
            + decode_wsl_output(who.stderr).strip()
        )
    cd_probe = subprocess.run(
        ["wsl.exe", "-d", distro, "--cd", "~", "--", "sh", "-c", "printf '%s:%s:%s' \"$(whoami)\" \"$SHELL\" \"$PWD\""],
        capture_output=True, timeout=60, creationflags=NO_WINDOW,
    )
    cd_note = decode_wsl_output(cd_probe.stdout or cd_probe.stderr).strip()
    if cd_probe.returncode or not cd_note.startswith(f"{WSL_USER}:"):
        raise RuntimeError(f"WSL ({distro}) --cd ~ check failed (rc={cd_probe.returncode}): {cd_note}")
    return ((out + err).strip() + f"\nWSL ready (whoami={user}, --cd ~={cd_note})").strip()


class WslSshd:
    """Linux OpenSSH in a WSL 1 distribution on 127.0.0.1 with throwaway keys, run unprivileged as
    the test user from the unpacked packages (prepare_wsl), as the Linux tests run sshd: not root,
    so there is no privilege separation user. Keys, the configuration and the folder sessions start
    in live in the distribution's /tmp (Linux permissions); the test reads and writes the remote
    files through read_remote and write_remote."""

    def __init__(self, distro, scratch, port=None, host_key="host", folder=None):
        self.distro = distro
        self.scratch = Path(scratch)
        self.scratch.mkdir(parents=True, exist_ok=True)
        self.folder = folder or "/tmp/hopline-sshd-" + secrets.token_hex(4)
        self.remote = f"{self.folder}/remote"
        self.port = port or free_port()
        self.host_key = f"{self.folder}/{host_key}"
        self.process = None
        self.sudo_password = None
        self.sh(f"mkdir -p {self.remote} && chmod 700 {self.folder}\n"
                f"[ -f {self.host_key} ] || {WSL_PREFIX}/usr/bin/ssh-keygen -q -t ed25519 -N '' -C '' -f {self.host_key}")

    def configure_sudo(self, password):
        """Installs a deterministic POSIX sudo test shim in remote/bin/sudo inside WSL."""
        self.sudo_password = password
        shim_src = self.scratch / "sudo-shim.sh"
        shim_src.write_text(
            "#!/bin/sh\n"
            "if [ \"$1\" = \"-k\" ]; then\n"
            "  rm -f \"$HOME/.sudo-ok\"\n"
            "  exit 0\n"
            "fi\n"
            "if [ ! -f \"$HOME/.sudo-ok\" ]; then\n"
            "  printf '[sudo] password for %s: ' \"${USER:-$(id -un)}\" > /dev/tty\n"
            "  stty -echo < /dev/tty 2>/dev/null || true\n"
            "  IFS= read -r pw < /dev/tty || { stty echo < /dev/tty 2>/dev/null || true; exit 1; }\n"
            "  stty echo < /dev/tty 2>/dev/null || true\n"
            "  printf '\\n' > /dev/tty\n"
            "  expected=$(cat \"$HOME/.sudo-secret\")\n"
            "  if [ \"$pw\" != \"$expected\" ]; then\n"
            "    printf 'Sorry, try again.\\n' > /dev/tty\n"
            "    exit 1\n"
            "  fi\n"
            "  : > \"$HOME/.sudo-ok\"\n"
            "fi\n"
            "exec \"$@\"\n",
            newline="\n"
        )
        secret_src = self.scratch / "sudo-secret.txt"
        secret_src.write_text(password + "\n", newline="\n")
        self.sh(
            f"mkdir -p {self.remote}/bin\n"
            f"cp {wsl_path(shim_src)} {self.remote}/bin/sudo && chmod 755 {self.remote}/bin/sudo\n"
            f"cp {wsl_path(secret_src)} {self.remote}/.sudo-secret && chmod 600 {self.remote}/.sudo-secret\n"
            f"for rc in .profile .bashrc .zshenv; do printf 'export PATH=\"$HOME/bin:$PATH\"\\n' >> {self.remote}/$rc; done"
        )
        shim_src.unlink()
        secret_src.unlink()

    def sh(self, script, check=True):
        """Runs a shell script as the test user in the distribution."""
        file = self.scratch / ("script-" + secrets.token_hex(4) + ".sh")
        file.write_text("set -e\n" + script + "\n", newline="\n")
        code, out, err = wsl_run(self.distro, WSL_USER, file)
        file.unlink()
        if check and code:
            raise RuntimeError(f"WSL script failed ({code}): {err or out}")
        return out

    def write_remote(self, name, text):
        source = self.scratch / ("upload-" + secrets.token_hex(4))
        source.write_text(text, newline="\n")
        self.sh(f"cat {wsl_path(source)} > {self.remote}/{name}")
        source.unlink()

    def read_remote(self, name):
        return self.sh(f"cat {self.remote}/{name}")

    def user_key(self, name, passphrase=""):
        path = f"{self.folder}/{name}"
        (self.scratch / "passphrase").write_text(passphrase, newline="\n")
        self.sh(f"[ -f {path} ] || {WSL_PREFIX}/usr/bin/ssh-keygen -q -t ed25519 -C '' "
                f"-N \"$(cat {wsl_path(self.scratch / 'passphrase')})\" -f {path}\n"
                f"grep -qxF \"$(cat {path}.pub)\" {self.folder}/authorized_keys 2>/dev/null || "
                f"cat {path}.pub >> {self.folder}/authorized_keys\nchmod 600 {self.folder}/authorized_keys")
        (self.scratch / "passphrase").unlink()
        return self.sh(f"cat {path}")

    @property
    def fingerprint(self):
        return self.sh(f"{WSL_PREFIX}/usr/bin/ssh-keygen -lf {self.host_key}.pub").split()[1]

    @property
    def kex(self):
        return kex_for_openssh(self.sh(f"{WSL_PREFIX}/usr/bin/ssh -V 2>&1"))

    def start(self):
        libexec = f"{WSL_PREFIX}/usr/lib/openssh"
        config = "\n".join([
            "ListenAddress 127.0.0.1", f"Port {self.port}", f"HostKey {self.host_key}",
            f"AuthorizedKeysFile {self.folder}/authorized_keys {self.remote}/.ssh/authorized_keys", f"PidFile {self.folder}/sshd.pid",
            "StrictModes no", "PasswordAuthentication no",
            "KbdInteractiveAuthentication no", "UsePAM no", "AllowTcpForwarding yes",
            f"Subsystem sftp {libexec}/sftp-server -d {self.remote}",
            f"SetEnv HOME={self.remote} HISTFILE={self.remote}/.history" +
            (f" PATH={self.remote}/bin:/usr/local/bin:/usr/bin:/bin" if self.sudo_password else ""),
            "LogLevel ERROR", ""])
        (self.scratch / "sshd_config").write_text(config, newline="\n")
        # OpenSSH 9.8+ starts sshd-session (and 10.0+ sshd-auth) from paths compiled in, which are
        # /usr/lib/openssh; point them at the unpacked copies when this version has them.
        self.sh(f"cp {wsl_path(self.scratch / 'sshd_config')} {self.folder}/sshd_config\n"
                f"[ -x {libexec}/sshd-session ] && echo 'SshdSessionPath {libexec}/sshd-session' >> {self.folder}/sshd_config\n"
                f"[ -x {libexec}/sshd-auth ] && echo 'SshdAuthPath {libexec}/sshd-auth' >> {self.folder}/sshd_config\n"
                f"{WSL_PREFIX}/usr/sbin/sshd -t -f {self.folder}/sshd_config")
        self.log = tempfile.TemporaryFile()
        launcher = self.scratch / "start-sshd.sh"
        launcher.write_text(f"exec {WSL_PREFIX}/usr/sbin/sshd -D -e -f {self.folder}/sshd_config\n", newline="\n")
        self.process = subprocess.Popen(["wsl.exe", "-d", self.distro, "-u", WSL_USER, "--exec", "/bin/sh",
                                         wsl_path(launcher)],
                                        stdout=self.log, stderr=self.log, creationflags=NO_WINDOW)
        for _ in range(300):
            try:
                socket.create_connection(("127.0.0.1", self.port), timeout=0.2).close()
                return self
            except OSError:
                if self.process.poll() is not None:
                    self.log.seek(0)
                    raise RuntimeError("sshd did not start: " + self.log.read().decode("utf-8", "replace"))
                time.sleep(0.1)
        raise RuntimeError("sshd did not open its port")

    def stop(self):
        if not self.process:
            return
        self.sh(f"[ -f {self.folder}/sshd.pid ] && kill $(cat {self.folder}/sshd.pid) || true", check=False)
        try:
            self.process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            kill_tree(self.process.pid)
            self.process.wait(timeout=15)
        for _ in range(100):
            if port_closed(self.port):
                break
            time.sleep(0.1)
        self.process = None
        self.log.close()


class WindowsSandbox:
    """Throwaway data, profile and WebView2 folders for the e2e build (HOPLINE_E2E_DATA and
    HOPLINE_E2E_HOME), under RUNNER_TEMP in CI: short paths, so the terminal never wraps them."""

    def __init__(self):
        base = os.environ.get("RUNNER_TEMP") or None
        self.root = Path(tempfile.mkdtemp(prefix="hl-", dir=base)).resolve()
        self.home = self.root / "home"
        self.home.mkdir()
        self.keyring = "dev.hopline.e2e." + secrets.token_hex(6)
        self.process = None

    @property
    def data(self):
        return self.root / "data" / "dev.hopline.app"

    def drive(self, binary, driver, on_wait=None, *, keyring, timeout=900):
        env = {**os.environ, "HOPLINE_E2E_DATA": str(self.data), "HOPLINE_E2E_HOME": str(self.home),
               "HOPLINE_E2E_KEYRING_SERVICE": keyring, "HOPLINE_E2E_DRIVER": str(driver),
               "HOPLINE_E2E_TIMEOUT": str(timeout)}
        stderr = tempfile.TemporaryFile(mode="w+", encoding="utf-8", errors="replace")
        process = subprocess.Popen([str(binary)], env=env, stdout=subprocess.PIPE, stderr=stderr,
                                   stdin=subprocess.DEVNULL, text=True, encoding="utf-8", errors="replace")
        self.process = process
        watchdog = threading.Timer(timeout + 30, lambda: kill_tree(process.pid))
        watchdog.start()
        found = []
        try:
            for line in process.stdout:
                for item in reports(line):
                    found.append(item)
                    if "wait" in item:
                        self.flag(item["wait"], on_wait(item) if on_wait else {})
            code = process.wait()
        finally:
            watchdog.cancel()
            if process.poll() is None:
                kill_tree(process.pid)
                process.wait()
            self.process = None
        self.wait_for_webview()
        stderr.seek(0)
        text = stderr.read()
        stderr.close()
        process.stdout.close()
        return code, found, text

    def wait_for_webview(self, seconds=30):
        wait_for_webview(self.root, seconds=seconds)

    @property
    def flags(self):
        return self.home / "e2e-flags"

    def flag(self, name, answer):
        self.flags.mkdir(exist_ok=True)
        temporary = self.flags / (".tmp-" + name)
        temporary.write_text(json.dumps(answer or {}))
        temporary.rename(self.flags / name)

    def remove_keyring(self, keyring):
        # keyring's Windows backend names the credential "<account>.<service>".
        subprocess.run(["cmdkey", "/delete:device-key-wrapping-v1." + keyring], capture_output=True,
                       creationflags=NO_WINDOW)

    def close(self):
        shutil.rmtree(self.root, ignore_errors=True)


def build_e2e():
    """The release build with the e2e hooks (never packaged)."""
    cargo_build("--release", "--features", "e2e", "--locked")
    return TAURI / "target" / "release" / "hopline.exe"


def probe_script():
    """docs/history/webcrypto-probe.html's script as a function the driver calls in Hopline's page."""
    html = PROBE.read_text(encoding="utf-8")
    script = html.split("<script>", 1)[1].rsplit("</script>", 1)[0]
    return "const webcryptoProbe = async () => {\n" + script + "\nreturn probeResults;\n};\n"


@unittest.skipUnless(ENABLED, "Windows CI only (HOPLINE_WINDOWS_E2E=1 on the Windows runner)")
@unittest.skipUnless(DISTRO, "Set HOPLINE_WSL_DISTRO to a Debian-based WSL 1 distribution")
class TauriWindowsEndToEndTest(unittest.TestCase):
    maxDiff = None

    def test_first_run_ssh_sftp_jump_tunnel_shells_mcp_github_lock_rotation_restart(self):
        binary = build_e2e()
        box = WindowsSandbox()
        self.addCleanup(box.close)
        devices = [box.keyring + "-a", box.keyring + "-b"]
        for keyring in devices:
            self.addCleanup(box.remove_keyring, keyring)
        print("  " + prepare_wsl(DISTRO).splitlines()[-1])
        sshd = WslSshd(DISTRO, box.root / "wsl")
        passphrase = "correct horse battery"
        sudo_password = "hopline-e2e-sudo-pw-9182"
        user_key = sshd.user_key("user", passphrase)
        import_key = sshd.user_key("import_user", "")
        sshd.configure_sudo(sudo_password)
        sshd.start()
        self.addCleanup(sshd.stop)
        # Fixture OpenSSH config inside the throwaway sandbox HOME (never live user data).
        sandbox_ssh = box.home / ".ssh"
        (sandbox_ssh / "conf.d").mkdir(parents=True, exist_ok=True)
        (sandbox_ssh / "id_import").write_text(import_key, newline="\n")
        (sandbox_ssh / "config").write_text(
            "Include conf.d/*.conf\n"
            "Host imported-hop\n"
            "  HostName 127.0.0.1\n"
            f"  Port {sshd.port}\n"
            f"  User {WSL_USER}\n"
            "  IdentityFile ~/.ssh/id_import\n"
            "  ForwardAgent yes\n",
            newline="\n"
        )
        (sandbox_ssh / "conf.d" / "jump.conf").write_text(
            "Host imported-via-jump\n"
            "  HostName 127.0.0.1\n"
            f"  Port {sshd.port}\n"
            f"  User {WSL_USER}\n"
            "  IdentityFile ~/.ssh/id_import\n"
            "  ProxyJump imported-hop\n",
            newline="\n"
        )
        sshd.write_remote("remote.txt", "hello from the server\n")
        (box.home / "upload.txt").write_text("hello from the device\n", newline="\n")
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
            "windows": True, "wslDistribution": DISTRO, "kex": sshd.kex,
            "user": WSL_USER, "sshPort": sshd.port, "fingerprint": sshd.fingerprint,
            "userKey": user_key, "passphrase": passphrase, "sudoPassword": sudo_password, "remoteDir": sshd.remote,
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
        probe = probe_script()
        OUTPUT.mkdir(parents=True, exist_ok=True)

        def drive(phase, on_wait=None, *, keyring, stop_on_failure=True, **extra):
            driver = box.root / f"driver-{phase}.js"
            driver.write_text("const E2E = " + json.dumps({**config, **extra, "phase": phase}) + ";\n" + probe +
                              STAND_IN.read_text(encoding="utf-8") + DRIVER.read_text(encoding="utf-8"), encoding="utf-8")
            code, found, stderr = box.drive(binary, driver, on_wait, keyring=keyring)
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
            pty_lines = [line for line in stderr.splitlines() if "[e2e-pty]" in line]
            failed = [item for item in found if item.get("ok") is False]
            if failed and pty_lines:
                print("  [e2e-pty stderr]\n    " + "\n    ".join(pty_lines[-40:]))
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
            return found

        # 1. A fresh install: the WebCrypto probe, entries made in the editors, an encrypted backup.
        seed = drive("seed", keyring=devices[0])
        probe_result = next(item["webcrypto"] for item in seed if "webcrypto" in item)
        (OUTPUT / "webcrypto-webview2.json").write_text(json.dumps(probe_result, indent=1))
        print("  WebCrypto in WebView2: " + ", ".join(
            check["name"] + (" ok" if check["ok"] else " MISSING") for check in probe_result["checks"]))
        backup = json.loads(Path(config["exportPath"]).read_text())
        self.assertEqual(backup["format"], "hopline-workspace")
        # Hopline keeps %LOCALAPPDATA%\dev.hopline.app on Windows' default ACLs (shared with
        # WebView2's EBWebView/) and restricts its own private subfolders to current user + SYSTEM.
        assert_user_only(self, box.data / "vault")
        assert_user_only(self, box.data / "device-files")
        vault_files = [path for path in (box.data / "vault").rglob("*") if path.is_file()]
        self.assertTrue(vault_files)
        for path in vault_files:
            assert_user_only(self, path)

        # 2. Another fresh device (new data folder, WebView2 storage and keyring item) restores it.
        # WebView2's helper processes can hold its storage for a moment after Hopline exits.
        for attempt in range(60):
            try:
                (box.root / "data").rename(box.root / "data-seed")
                break
            except PermissionError:
                if attempt == 59:
                    raise
                time.sleep(0.5)
        shutil.rmtree(box.flags, ignore_errors=True)
        mcp = {}

        def main_wait(item):
            name = item["wait"]
            if name == "mcp":
                url, token = item["url"], item["token"]
                mcp.update(url=url, token=token)
                self.assertTrue(url.startswith(f"http://127.0.0.1:{config['mcpPort']}/"), url)
                self.assertEqual(mcp_call(url, "x" * 43, "tools/list")[0], 401)
                status, reply = mcp_call(url, token, "initialize", {"protocolVersion": "2025-06-18",
                                                                   "capabilities": {}, "clientInfo": {"name": "e2e"}})
                self.assertEqual((status, reply["result"]["serverInfo"]["name"]), (200, "hopline"))
                status, reply = mcp_call(url, token, "tools/call", {"name": "add_connection", "arguments": {
                    "name": "From agent", "host": "agent.invalid", "port": 2222}}, request_id=3)
                self.assertEqual(status, 200)
                self.assertNotIn("isError", reply["result"], reply)
                mcp["added"] = json.loads(reply["result"]["content"][0]["text"])
                # Loopback only: nothing listens on the other addresses (so no firewall prompt).
                listening = powershell(f"Get-NetTCPConnection -State Listen -LocalPort {config['mcpPort']} | "
                                       "ForEach-Object { $_.LocalAddress }").split()
                self.assertEqual(listening, ["127.0.0.1"])
            elif name.startswith("free-port"):
                port = distinct_free_port()
                if "tunnel" in name:
                    config["tunnelPort"] = port
                return {"port": port}
            elif name == "tunnel":
                self.assertEqual(item["port"], config["tunnelPort"])
                for _ in range(2):
                    status, body = fetch_through(item["port"])
                    self.assertEqual((status, body), (200, TunnelPage.body))
                listening = powershell(f"Get-NetTCPConnection -State Listen -LocalPort {item['port']} | "
                                       "ForEach-Object { $_.LocalAddress }").split()
                self.assertEqual(listening, ["127.0.0.1"])
                return {"status": status, "bytes": len(body)}
            elif name == "tunnel-closed":
                self.assertTrue(port_closed(item["port"]), "The tunnel port is still open.")
            elif name in ("mcp-stopped", "mcp-revoked"):
                self.assertTrue(port_closed(config["mcpPort"]), name)
            elif name == "shells-closed":
                # The job object ends each local shell with its whole process tree.
                left = []
                for _ in range(50):
                    left = [child for child in child_names(box.process.pid)
                            if child in ("pwsh.exe", "powershell.exe", "cmd.exe", "wsl.exe", "bash.exe")]
                    if not left:
                        break
                    time.sleep(0.2)
                self.assertEqual(left, [], "Shells still running after closing their terminals.")
            elif name.startswith(("terminal-screenshot", "failure-screenshot")):
                try:
                    screenshot(OUTPUT / item["name"])
                except Exception as err:
                    print(f"  [screenshot] failed to capture {item['name']}: {err}")
            return {}

        try:
            main = drive("main", main_wait, keyring=devices[1], stop_on_failure=False, continueOnFailure=True)
            def host_check(label, fn):
                try:
                    fn()
                except Exception as error:
                    print(f"  [host] FAIL {label}: {error}")
                    all_failed.append({"phase": "host", "step": label, "ok": False, "error": str(error)})
            host_check("mcp added connection", lambda: self.assertEqual(mcp.get("added", {}).get("name"), "From agent"))
            host_check("SFTP upload.txt", lambda: self.assertEqual(sshd.read_remote("upload.txt"), "hello from the device\n"))
            host_check("SFTP remote.txt", lambda: self.assertEqual((box.home / "remote.txt").read_text(), "hello from the server\n"))
            host_check("SFTP edited remote.txt", lambda: self.assertEqual(sshd.read_remote("remote.txt"), config["editedText"]))
            def check_installed_key():
                text = sshd.read_remote(".ssh/authorized_keys")
                lines = [line for line in text.splitlines() if line.strip()]
                self.assertEqual(len(lines), 1, f"Expected 1 line after double install, got {len(lines)}: {lines}")
                self.assertTrue(lines[0].startswith("ssh-ed25519 "), lines[0])
            host_check("installed public key idempotency", check_installed_key)
            key_id = next((item["detail"]["keyId"] for item in main
                           if item.get("ok") and item.get("step", "").startswith("unlock after idle")
                           and isinstance(item.get("detail"), dict) and "keyId" in item["detail"]), None)

            # 3. Restart: reopen with the master password, then the server's host key changes.
            def reopen_wait(item):
                if item["wait"] == "rehost":
                    sshd.stop()
                    replacement = WslSshd(DISTRO, box.root / "wsl", port=sshd.port, host_key="new-host",
                                          folder=sshd.folder)
                    replacement.start()
                    self.addCleanup(replacement.stop)
                elif item["wait"].startswith("failure-screenshot"):
                    try:
                        screenshot(OUTPUT / item["name"])
                    except Exception as err:
                        print(f"  [screenshot] failed to capture {item['name']}: {err}")
                return {}

            if key_id:
                drive("reopen", reopen_wait, keyring=devices[1], stop_on_failure=False, continueOnFailure=True, keyId=key_id)
            else:
                all_failed.append({"phase": "reopen", "step": "reopen", "ok": False, "error": "skipped: no keyId from main"})
            host_check("desktop.lock exists", lambda: self.assertTrue((box.data / "desktop.lock").exists()))
            host_check("webview storage kept", lambda: self.assertTrue((box.data / "webview").is_dir(),
                                                                       "WebView2 did not keep its storage in the sandbox."))
        finally:
            (OUTPUT / "e2e-log.json").write_text(json.dumps(log, indent=1))
        steps = [item["step"] for item in log if item.get("ok")]
        print(f"  {len(steps)} end-to-end steps passed, {len(all_failed)} failed on Windows")
        self.assertNotIn(sudo_password, json.dumps(log), "sudo password leaked into Windows e2e log")
        self.assertNotIn(sudo_password, "\n".join(stderr_logs), "sudo password leaked into Windows stderr")
        self.assertEqual(all_failed, [], "\n".join(stderr_logs))


def uninstall_entries():
    """Hopline's per-user uninstall entries (HKCU), as JSON from the registry."""
    text = powershell(
        "$key = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'\n"
        "if (-not (Test-Path -LiteralPath $key)) { exit 0 }\n"
        "Get-ChildItem -LiteralPath $key -ErrorAction SilentlyContinue | "
        "ForEach-Object { Get-ItemProperty $_.PsPath -ErrorAction SilentlyContinue } | "
        "Where-Object { $_.DisplayName -eq 'Hopline' } | "
        "Select-Object DisplayName,DisplayVersion,InstallLocation,UninstallString,Publisher | "
        "ConvertTo-Json -Compress"
    )
    if not text.strip():
        return []
    value = json.loads(text)
    return value if isinstance(value, list) else [value]


@unittest.skipUnless(ENABLED, "Windows CI only (HOPLINE_WINDOWS_E2E=1 on the Windows runner)")
class WindowsInstallerTest(unittest.TestCase):
    def test_per_user_install_start_menu_start_and_uninstall_keeps_data(self):
        installer = os.environ.get("HOPLINE_WINDOWS_INSTALLER")
        if not installer:
            self.skipTest("Set HOPLINE_WINDOWS_INSTALLER to the NSIS installer")
        version = json.loads((TAURI / "tauri.conf.json").read_text())["version"]
        self.assertEqual(uninstall_entries(), [], "Hopline is already installed on this runner.")
        # Silent per-user install: no elevation is asked for (it would fail without a person).
        subprocess.run([installer, "/S"], check=True, timeout=300)
        # A silent install shouldn't start the app; if it did, stop it so the start below is ours.
        subprocess.run(["taskkill", "/IM", "hopline.exe", "/F"], capture_output=True, creationflags=NO_WINDOW)
        entries = uninstall_entries()
        self.assertEqual(len(entries), 1, entries)
        entry = entries[0]
        self.assertEqual(entry["DisplayVersion"], version)
        location = Path(entry["InstallLocation"].strip('"'))
        local = Path(os.environ["LOCALAPPDATA"])
        self.assertTrue(str(location).lower().startswith(str(local).lower()), f"Not a per-user folder: {location}")
        program = location / "hopline.exe"
        self.assertTrue(program.is_file(), list(location.iterdir()))
        menu = Path(os.environ["APPDATA"]) / "Microsoft" / "Windows" / "Start Menu" / "Programs"
        shortcuts = list(menu.rglob("Hopline*.lnk"))
        self.assertTrue(shortcuts, "No Start menu entry")

        # Seed a legacy 1.53 vault file in %APPDATA% to exercise the upgrade migration path
        # (and ensure a non-UUID file is ignored), then verify vault/ and device-files/ ACLs.
        roaming = Path(os.environ["APPDATA"]) / "dev.hopline.app"
        seeded_uuid = "0f8fad5b-d9cb-469f-a165-70867728950e.json"
        roaming_conns = roaming / "vault" / "connections"
        roaming_conns.mkdir(parents=True, exist_ok=True)
        (roaming_conns / seeded_uuid).write_text('{"migrated":true}', encoding="utf-8")
        (roaming_conns / "ignored.json").write_text('{"skip":true}', encoding="utf-8")

        # It starts: the window opens, migrates %APPDATA% vault UUIDs into %LOCALAPPDATA%, and
        # restricts Hopline's own subfolders (vault/, device-files/) without touching EBWebView ACLs.
        data = Path(os.environ["LOCALAPPDATA"]) / "dev.hopline.app"
        def launch_and_check(shot_name):
            env = {**os.environ, "RUST_BACKTRACE": "1"}
            stdout_file = tempfile.TemporaryFile(mode="w+", encoding="utf-8", errors="replace")
            stderr_file = tempfile.TemporaryFile(mode="w+", encoding="utf-8", errors="replace")
            process = subprocess.Popen(
                [str(program)],
                env=env,
                stdout=stdout_file,
                stderr=stderr_file,
                stdin=subprocess.DEVNULL,
            )

            def read_output():
                stdout_file.flush()
                stderr_file.flush()
                stdout_file.seek(0)
                stderr_file.seek(0)
                return stdout_file.read(), stderr_file.read()

            try:
                title = ""
                for _ in range(120):
                    if process.poll() is not None:
                        out, err = read_output()
                        self.fail(
                            f"Hopline quit with {process.returncode} during {shot_name}\n"
                            f"--- stderr ---\n{err[-4000:]}\n--- stdout ---\n{out[-2000:]}"
                        )
                    title = powershell(
                        f"$p = Get-Process -Id {process.pid} -ErrorAction SilentlyContinue; "
                        "if ($p) { $p.MainWindowTitle }"
                    ).strip()
                    if title and title != "Hopline":
                        screenshot(OUTPUT / f"error-{shot_name}")
                        out, err = read_output()
                        self.fail(
                            f"Hopline showed unexpected window {title!r} during {shot_name}\n"
                            f"--- stderr ---\n{err[-4000:]}\n--- stdout ---\n{out[-2000:]}"
                        )
                    if title == "Hopline" and (data / "desktop.lock").exists():
                        break
                    time.sleep(0.5)
                if title != "Hopline":
                    screenshot(OUTPUT / f"timeout-{shot_name}")
                    out, err = read_output()
                    self.fail(
                        f"Hopline did not open main window during {shot_name} (title={title!r}, rc={process.poll()})\n"
                        f"--- stderr ---\n{err[-4000:]}\n--- stdout ---\n{out[-2000:]}"
                    )
                time.sleep(5)
                screenshot(OUTPUT / shot_name)
                for sub in (data / "vault", data / "device-files", data / "vault" / "connections" / seeded_uuid):
                    assert_user_only(self, sub)
                self.assertTrue((data / "EBWebView").is_dir(), "No WebView2 storage")
                self.assertEqual((data / "vault" / "connections" / seeded_uuid).read_text(encoding="utf-8"), '{"migrated":true}')
                self.assertFalse((data / "vault" / "connections" / "ignored.json").exists())
                self.assertTrue((data / ".migrated-from-roaming").exists())
            finally:
                if process.poll() is None:
                    powershell(
                        f"$p = Get-Process -Id {process.pid} -ErrorAction SilentlyContinue; "
                        "if ($p) { $null = $p.CloseMainWindow() }"
                    )
                    try:
                        process.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        kill_tree(process.pid)
                        process.wait(timeout=30)
                wait_for_webview(data, seconds=30)
                stdout_file.close()
                stderr_file.close()

        launch_and_check("installed-first-start.png")
        # Second launch with an existing EBWebView folder (and a new missing UUID added in roaming).
        second_uuid = "1f8fad5b-d9cb-469f-a165-70867728950e.json"
        (roaming_conns / second_uuid).write_text('{"second":true}', encoding="utf-8")
        launch_and_check("installed-second-start.png")
        self.assertEqual((data / "vault" / "connections" / second_uuid).read_text(encoding="utf-8"), '{"second":true}')

        # Silent uninstall leaves the data unless "Delete the application data" is ticked.
        uninstaller = entry["UninstallString"].strip('"').split('" ')[0]
        subprocess.run([uninstaller, "/S"], check=True, timeout=300)
        for _ in range(120):
            if not program.exists() and not uninstall_entries():
                break
            time.sleep(0.5)
        self.assertFalse(program.exists(), "The program is still installed.")
        self.assertEqual(uninstall_entries(), [])
        self.assertFalse(list(menu.rglob("Hopline*.lnk")), "The Start menu entry is still there.")
        self.assertTrue((data / "desktop.lock").exists(), "The uninstaller removed the data folder.")


if __name__ == "__main__":
    if sys.argv[1:] == ["prepare-wsl"]:
        # Its own CI step, so a WSL problem shows apart from the tests (the test repeats it quickly).
        if not ENABLED or not DISTRO:
            sys.exit("prepare-wsl runs in Windows CI only (HOPLINE_WINDOWS_E2E=1 and a WSL distribution).")
        print(f"WSL distribution: {DISTRO}")
        print(prepare_wsl(DISTRO))
    else:
        unittest.main()
