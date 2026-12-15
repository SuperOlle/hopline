"""Run Hopline's Tauri build in a sandbox: a temporary HOME and XDG folders (so the app's
data folder is never ~/.local/share/dev.hopline.app), a headless sway compositor, and a
throwaway D-Bus session with its own unlocked GNOME keyring. Also a throwaway sshd."""
import json
import os
from pathlib import Path
import select
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time

APP = Path(__file__).resolve().parents[1]
TAURI = APP / "tauri"

KEYRING_LAUNCHER = r"""
set -e
if [ "$HOPLINE_TEST_KEYRING" = 1 ]; then
  printf 'hopline-sandbox' | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1
fi
exec "$@"
"""


def missing_tools(*extra):
    tools = ["sway", "dbus-run-session", "gnome-keyring-daemon", "cargo", *extra]
    return [tool for tool in tools if not shutil.which(tool)]


def cargo_build(*args, timeout=1200):
    """Build the shell; returns the target folder."""
    from_tauri = subprocess.run([sys.executable, str(APP / "scripts" / "build_page.py")], capture_output=True, text=True)
    if from_tauri.returncode:
        raise RuntimeError(from_tauri.stderr)
    result = subprocess.run(["cargo", "build", *args], cwd=TAURI, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(result.stderr[-4000:])
    return TAURI / "target"


def free_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


class Sandbox:
    def __init__(self):
        self.directory = tempfile.TemporaryDirectory(prefix="hopline-tauri-")
        self.root = Path(self.directory.name)
        self.home = self.root / "home"
        self.runtime = self.root / "runtime"
        for folder in (self.home, self.root / "data", self.root / "config", self.root / "cache", self.runtime):
            folder.mkdir(mode=0o700)
        self.compositor = None
        self.wayland = None

    @property
    def data(self):
        """The Tauri build's data folder inside the sandbox."""
        return self.root / "data" / "dev.hopline.app"

    def environment(self, keyring=True, **extra):
        env = {key: value for key, value in os.environ.items()
               if key not in ("DBUS_SESSION_BUS_ADDRESS", "WAYLAND_DISPLAY", "DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE",
                              "SWAYSOCK", "XDG_SESSION_TYPE")}
        env.update(HOME=str(self.home), XDG_DATA_HOME=str(self.root / "data"),
                   XDG_CONFIG_HOME=str(self.root / "config"), XDG_CACHE_HOME=str(self.root / "cache"),
                   XDG_RUNTIME_DIR=str(self.runtime), SHELL="/bin/sh", HOPLINE_TEST_KEYRING="1" if keyring else "0")
        if self.wayland:
            env.update(WAYLAND_DISPLAY=self.wayland, GDK_BACKEND="wayland")
        env.update(extra)
        return env

    def start_compositor(self, resolution=(1280, 800)):
        config = self.root / "sway.conf"
        config.write_text("output HEADLESS-1 resolution %dx%d\n" % resolution)
        env = self.environment(WLR_BACKENDS="headless", WLR_RENDERER="pixman", WLR_LIBINPUT_NO_DEVICES="1")
        env.pop("WAYLAND_DISPLAY", None)
        self.compositor = subprocess.Popen(["sway", "-c", str(config)], env=env, stdout=subprocess.DEVNULL,
                                           stderr=subprocess.DEVNULL, start_new_session=True)
        for _ in range(200):
            sockets = sorted(p.name for p in self.runtime.glob("wayland-*") if not p.name.endswith(".lock"))
            if sockets:
                self.wayland = sockets[0]
                return
            if self.compositor.poll() is not None:
                raise RuntimeError("sway did not start")
            time.sleep(0.05)
        raise RuntimeError("sway did not create a Wayland socket")

    def run(self, binary, *, keyring=True, timeout=600, **extra):
        """Run the app to completion under a throwaway D-Bus session; returns (code, stdout, stderr)."""
        launcher = self.root / "launch.sh"
        launcher.write_text(KEYRING_LAUNCHER)
        result = subprocess.run(["dbus-run-session", "--", "sh", str(launcher), str(binary)],
                                env=self.environment(keyring, **extra), capture_output=True, text=True,
                                timeout=timeout, start_new_session=True)
        return result.returncode, result.stdout, result.stderr

    def drive(self, binary, driver, on_wait=None, *, keyring=True, timeout=300, **extra):
        """Run the app with an e2e driver script, answering its `wait` reports as they arrive.
        Returns (exit code, reports, stderr)."""
        launcher = self.root / "launch.sh"
        launcher.write_text(KEYRING_LAUNCHER)
        env = self.environment(keyring, HOPLINE_E2E_DRIVER=str(driver), HOPLINE_E2E_TIMEOUT=str(timeout), **extra)
        stderr = tempfile.TemporaryFile(mode="w+")
        process = subprocess.Popen(["dbus-run-session", "--", "sh", str(launcher), str(binary)], env=env,
                                   stdout=subprocess.PIPE, stderr=stderr, start_new_session=True)
        def kill_group():
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        watchdog = threading.Timer(timeout + 30, kill_group)
        watchdog.start()
        found = []
        timed_out = False
        try:
            deadline = time.monotonic() + timeout
            fd = process.stdout.fileno()
            buf = b""
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    timed_out = True
                    kill_group()
                    break
                ready, _, _ = select.select([fd], [], [], min(1.0, remaining))
                if ready:
                    chunk = os.read(fd, 65536)
                    if not chunk:
                        break
                    buf += chunk
                    while b"\n" in buf:
                        raw_line, buf = buf.split(b"\n", 1)
                        line = raw_line.decode("utf-8", "replace")
                        for item in reports(line):
                            found.append(item)
                            if "wait" in item:
                                answer = on_wait(item) if on_wait else {}
                                self.flag(item["wait"], answer)
                elif process.poll() is not None:
                    # Process exited; stop waiting even if a background child kept stdout open.
                    break
            if buf:
                for item in reports(buf.decode("utf-8", "replace")):
                    found.append(item)
            try:
                code = process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                timed_out = True
                kill_group()
                code = process.wait(timeout=15)
        finally:
            watchdog.cancel()
            if process.poll() is None:
                kill_group()
                try:
                    process.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    pass
        stderr.seek(0)
        text = stderr.read()
        if timed_out:
            text += f"\n[harness] phase timed out after {timeout}s\n"
        stderr.close()
        process.stdout.close()
        return code, found, text

    @property
    def flags(self):
        return self.home / "e2e-flags"

    def flag(self, name, answer):
        """Tell the driver a host step is done (it polls for this file through the app)."""
        self.flags.mkdir(exist_ok=True)
        temporary = self.flags / (".tmp-" + name)
        temporary.write_text(json.dumps(answer or {}))
        temporary.rename(self.flags / name)

    def screenshot(self, output):
        subprocess.run(["grim", str(output)], env=self.environment(), check=True, timeout=20)

    def close(self):
        if self.compositor and self.compositor.poll() is None:
            os.killpg(self.compositor.pid, signal.SIGTERM)
            try:
                self.compositor.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(self.compositor.pid, signal.SIGKILL)
        self.directory.cleanup()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


class Sshd:
    """OpenSSH on 127.0.0.1 under this account, with throwaway keys and SFTP."""

    def __init__(self, directory, port=None, host_key=None, remote=None, key_type="ed25519"):
        """key_type is "ed25519" or "ecdsa" (P-256, for WebViews without Ed25519 in WebCrypto)."""
        self.directory = Path(directory)
        self.key_options = ["-t", "ecdsa", "-b", "256"] if key_type == "ecdsa" else ["-t", "ed25519"]
        self.directory.mkdir(exist_ok=True)
        # Sessions start here, with HOME pointing here, so tests never touch the real home.
        self.remote = Path(remote) if remote else self.directory / "remote"
        self.remote.mkdir(exist_ok=True)
        self.port = port or free_port()
        self.host_key = host_key or self.directory / "host"
        if not self.host_key.exists():
            subprocess.run(["ssh-keygen", "-q", *self.key_options, "-N", "", "-f", str(self.host_key)], check=True)
        self.process = None
        self.sudo_password = None

    def configure_sudo(self, password):
        """Installs a deterministic POSIX sudo test shim in remote/bin/sudo using /dev/tty."""
        self.sudo_password = password
        bin_dir = self.remote / "bin"
        bin_dir.mkdir(exist_ok=True)
        secret = self.remote / ".sudo-secret"
        secret.write_text(password + "\n")
        secret.chmod(0o600)
        shim = bin_dir / "sudo"
        shim.write_text(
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
            "exec \"$@\"\n"
        )
        shim.chmod(0o755)
        path_line = 'export PATH="$HOME/bin:$PATH"\n'
        for rc in (".profile", ".bashrc", ".zshenv"):
            p = self.remote / rc
            existing = p.read_text() if p.exists() else ""
            if "$HOME/bin" not in existing:
                p.write_text(path_line + existing)

    def user_key(self, name, passphrase=""):
        path = self.directory / name
        if not path.exists():
            subprocess.run(["ssh-keygen", "-q", *self.key_options, "-N", passphrase, "-f", str(path)], check=True)
        keys = self.directory / "authorized_keys"
        public = path.with_suffix(".pub").read_text()
        if public not in (keys.read_text() if keys.exists() else ""):
            with keys.open("a") as file:
                file.write(public)
        keys.chmod(0o600)
        return path.read_text()

    @property
    def fingerprint(self):
        output = subprocess.run(["ssh-keygen", "-lf", str(self.host_key) + ".pub"], check=True,
                                capture_output=True, text=True).stdout
        return output.split()[1]

    def start(self):
        config = self.directory / "sshd_config"
        sftp = next((p for p in ("/usr/lib/ssh/sftp-server", "/usr/libexec/openssh/sftp-server",
                                 "/usr/lib/openssh/sftp-server") if Path(p).exists()), "internal-sftp")
        config.write_text("\n".join([
            "ListenAddress 127.0.0.1", f"Port {self.port}", f"HostKey {self.host_key}",
            f"AuthorizedKeysFile {self.directory / 'authorized_keys'} {self.remote}/.ssh/authorized_keys", f"PidFile {self.directory / 'sshd.pid'}",
            "StrictModes no", "PasswordAuthentication no", "KbdInteractiveAuthentication no", "UsePAM no",
            "AllowTcpForwarding yes", f"Subsystem sftp {sftp} -d {self.remote}",
            f"SetEnv HOME={self.remote} HISTFILE={self.remote}/.history" +
            (f" PATH={self.remote}/bin:/usr/local/bin:/usr/bin:/bin" if self.sudo_password else ""),
            "LogLevel ERROR", ""]))
        self.process = subprocess.Popen([shutil.which("sshd") or "/usr/bin/sshd", "-D", "-e", "-f", str(config)],
                                        stderr=subprocess.PIPE, text=True)
        for _ in range(200):
            try:
                socket.create_connection(("127.0.0.1", self.port), timeout=0.2).close()
                return self
            except OSError:
                if self.process.poll() is not None:
                    raise RuntimeError("sshd did not start: " + self.process.stderr.read())
                time.sleep(0.05)
        raise RuntimeError("sshd did not open its port")

    def stop(self):
        if self.process and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
        if self.process and self.process.stderr:
            self.process.stderr.close()


def kex_for_openssh(version):
    """The key exchange Hopline gets from an OpenSSH server with this `ssh -V` text: the hybrid
    post-quantum mlkem768x25519-sha256 from 9.9 on, else curve25519-sha256 (Ubuntu 24.04 has 9.6).
    Same rule as expected_kex in tauri/src/ssh/tests.rs."""
    import re
    found = re.search(r"OpenSSH_(\d+)\.(\d+)", version or "")
    if found and (int(found.group(1)), int(found.group(2))) < (9, 9):
        return "curve25519-sha256"
    return "mlkem768x25519-sha256"


def local_kex():
    try:
        return kex_for_openssh(subprocess.run(["ssh", "-V"], capture_output=True, text=True).stderr)
    except OSError:
        return kex_for_openssh("")


def reports(stdout):
    """The JSON lines the e2e driver printed through e2e_report."""
    lines = []
    for line in stdout.splitlines():
        if line.startswith("{"):
            try:
                lines.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    return lines
