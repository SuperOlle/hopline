#!/usr/bin/env python3
"""Build Hopline's Tauri Android app and put it in build/tauri/:

  Hopline-<version>.apk          release APK, signed with the existing Hopline key
  Hopline-<version>-e2e.apk      with --e2e: test hooks for the emulator test only
                                 (never install it on a phone you use)

Steps: build the page (build_page.py), build the Rust library for each Android ABI with
the NDK, then run Gradle in gen/android. The existing key in ~/.config/hopline/signing/
(signing-key.pem, signing-cert.der) is converted to a PKCS#12 keystore in a private
temporary folder that is deleted afterwards; it is never copied into the project.
The certificate's SHA-256 is printed and compared with the key's certificate and the
1.45 APK (Hopline.apk), so the new APK installs as an update.

The toolchain lives in tauri/.tools/android/ (see README.md, "Android build").
Usage: python3 scripts/package_android.py [--e2e] [--abi x86_64 ...]"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import zipfile

SCRIPTS = Path(__file__).resolve().parent
APP = SCRIPTS.parent
TAURI = APP / "tauri"
OUTPUT = APP / "build" / "tauri"
TOOLS = TAURI / ".tools" / "android"
SDK = TOOLS / "sdk"
NDK_VERSION = "29.0.14206865"
BUILD_TOOLS = "36.0.0"
JDK = Path.home() / ".config/craft-anything/engines/jdk/jdk-21.0.12.1+1"
PROJECT = TAURI / "gen" / "android"
SIGNING = Path.home() / ".config" / "hopline" / "signing"
PREVIOUS_APK = APP / "Hopline.apk"
# Only Tauri's development-server proxy contains this message; release builds leave it out.
DEV_PROXY_TEXT = b"Failed to request "
MIN_SDK = 26

# Android ABI → Rust target and NDK clang prefix. The same three as the 1.45 APK.
ABIS = {
    "arm64-v8a": ("aarch64-linux-android", "aarch64-linux-android"),
    "armeabi-v7a": ("armv7-linux-androideabi", "armv7a-linux-androideabi"),
    "x86_64": ("x86_64-linux-android", "x86_64-linux-android"),
}

sys.path.insert(0, str(SCRIPTS))
import build_page  # noqa: E402


def config():
    return json.loads((TAURI / "tauri.conf.json").read_text())


def java_home():
    home = Path(os.environ.get("HOPLINE_JAVA_HOME", JDK))
    if not (home / "bin" / "java").exists():
        raise SystemExit(f"Java 17 or newer is needed at {home} (or set HOPLINE_JAVA_HOME).")
    return home


def ndk_bin():
    path = SDK / "ndk" / NDK_VERSION / "toolchains/llvm/prebuilt/linux-x86_64/bin"
    if not path.is_dir():
        raise SystemExit(f"The Android NDK {NDK_VERSION} is missing in {SDK}; see README.md, \"Android build\".")
    return path


def rust_environment(abis):
    tools = ndk_bin()
    generated = PROJECT / "app/src/main/java/dev/hopline/app/generated"
    generated.mkdir(parents=True, exist_ok=True)
    env = {
        **os.environ,
        # Tauri's and wry's build scripts write the Kotlin glue and Gradle includes here.
        "WRY_ANDROID_PACKAGE": "dev.hopline.app",
        "WRY_ANDROID_LIBRARY": "hopline_shell",
        "WRY_ANDROID_KOTLIN_FILES_OUT_DIR": str(generated),
        "TAURI_ANDROID_PROJECT_PATH": str(PROJECT),
        "ANDROID_HOME": str(SDK),
        "ANDROID_NDK_HOME": str(SDK / "ndk" / NDK_VERSION),
    }
    for abi in abis:
        target, clang = ABIS[abi]
        key = target.upper().replace("-", "_")
        linker = tools / f"{clang}{MIN_SDK}-clang"
        env[f"CARGO_TARGET_{key}_LINKER"] = str(linker)
        env[f"CC_{target.replace('-', '_')}"] = str(linker)
        env[f"AR_{target.replace('-', '_')}"] = str(tools / "llvm-ar")
        # 16 KB pages (Android 15 devices) and the system libraries wry and tao call.
        env[f"CARGO_TARGET_{key}_RUSTFLAGS"] = "-Clink-arg=-Wl,-z,max-page-size=16384 -Clink-arg=-landroid -Clink-arg=-llog"
    return env


def build_libraries(abis, e2e):
    env = rust_environment(abis)
    jni = PROJECT / "app/src/main/jniLibs"
    shutil.rmtree(jni, ignore_errors=True)
    for abi in abis:
        target = ABIS[abi][0]
        # Without custom-protocol Tauri is a development build: on Android it then fetches the
        # page from a development server instead of the bundled files (the Tauri CLI adds it).
        features = ["tauri/custom-protocol"] + (["e2e"] if e2e else [])
        command = ["cargo", "build", "--lib", "--release", "--target", target, "--features", ",".join(features)]
        subprocess.run(command, cwd=TAURI, env=env, check=True)
        (jni / abi).mkdir(parents=True)
        shutil.copy2(TAURI / "target" / target / "release" / "libhopline_shell.so", jni / abi / "libhopline_shell.so")


def copy_icons():
    res = PROJECT / "app/src/main/res"
    for folder in (APP / "assets/android").glob("mipmap-*"):
        shutil.rmtree(res / folder.name, ignore_errors=True)
        shutil.copytree(folder, res / folder.name)


def make_keystore(folder):
    """The existing Hopline key as PKCS#12, in `folder` (private, temporary)."""
    key, certificate = SIGNING / "signing-key.pem", SIGNING / "signing-cert.der"
    if not key.exists() or not certificate.exists():
        raise SystemExit(f"The Hopline signing key is missing in {SIGNING}.")
    password = secrets.token_urlsafe(24)
    pem = folder / "certificate.pem"
    store = folder / "hopline.p12"
    subprocess.run(["openssl", "x509", "-inform", "DER", "-in", certificate, "-out", pem], check=True)
    subprocess.run(["openssl", "pkcs12", "-export", "-inkey", key, "-in", pem, "-name", "hopline",
                    "-out", store, "-passout", "env:HOPLINE_KEYSTORE_PASSWORD"],
                   env={**os.environ, "HOPLINE_KEYSTORE_PASSWORD": password}, check=True)
    store.chmod(0o600)
    return store, password


def gradle(store, password, e2e):
    env = {
        **os.environ,
        # WebView debugging for the emulator test build only (MainActivity.kt).
        "HOPLINE_E2E_BUILD": "1" if e2e else "0",
        "JAVA_HOME": str(java_home()),
        "ANDROID_HOME": str(SDK),
        "ANDROID_USER_HOME": str(TOOLS / "user-home"),
        "GRADLE_USER_HOME": str(TOOLS / "gradle-home"),
        "HOPLINE_KEYSTORE": str(store),
        "HOPLINE_KEYSTORE_PASSWORD": password,
    }
    subprocess.run(["./gradlew", "--no-daemon", "--console=plain", "assembleRelease"], cwd=PROJECT, env=env, check=True)
    return PROJECT / "app/build/outputs/apk/release/app-release.apk"


def certificate_digests(apk):
    apksigner = SDK / "build-tools" / BUILD_TOOLS / "apksigner"
    env = {**os.environ, "JAVA_HOME": str(java_home()), "PATH": f"{java_home() / 'bin'}:{os.environ['PATH']}"}
    result = subprocess.run([apksigner, "verify", "--print-certs", "-v", apk], env=env, capture_output=True, text=True)
    if result.returncode != 0:
        raise SystemExit(f"apksigner could not verify {apk}:\n{result.stdout}{result.stderr}")
    digests = set(re.findall(r"certificate SHA-256 digest: ([0-9a-f]{64})", result.stdout))
    schemes = sorted(set(re.findall(r"Verified using (v\d[^:]*): true", result.stdout)))
    return digests, schemes


def manifest_facts(apk):
    aapt = SDK / "build-tools" / BUILD_TOOLS / "aapt2"
    text = subprocess.run([aapt, "dump", "badging", apk], capture_output=True, text=True, check=True).stdout
    package = re.search(r"package: name='([^']+)' versionCode='(\d+)' versionName='([^']*)'", text)
    debuggable = "application-debuggable" in text
    return {"package": package.group(1), "versionCode": int(package.group(2)),
            "versionName": package.group(3), "debuggable": debuggable}


def check(apk):
    expected = hashlib.sha256((SIGNING / "signing-cert.der").read_bytes()).hexdigest()
    digests, schemes = certificate_digests(apk)
    facts = manifest_facts(apk)
    facts.update(certificate_sha256=sorted(digests), signature_schemes=schemes, key_certificate_sha256=expected,
                 size_bytes=apk.stat().st_size, abis=sorted({Path(name).parent.name for name in zipfile.ZipFile(apk).namelist()
                                                             if name.startswith("lib/")}))
    problems = []
    if digests != {expected}:
        problems.append("the APK is not signed with the Hopline key")
    if PREVIOUS_APK.exists():
        previous, _ = certificate_digests(PREVIOUS_APK)
        previous_facts = manifest_facts(PREVIOUS_APK)
        facts.update(previous_certificate_sha256=sorted(previous), previous_versionCode=previous_facts["versionCode"],
                     previous_size_bytes=PREVIOUS_APK.stat().st_size)
        if previous != digests:
            problems.append("the certificate differs from Hopline.apk (1.45)")
        if facts["versionCode"] <= previous_facts["versionCode"]:
            problems.append("the versionCode is not higher than Hopline.apk's")
    if facts["package"] != "dev.hopline.app":
        problems.append("the package name changed")
    if facts["debuggable"]:
        problems.append("the APK is debuggable")
    with zipfile.ZipFile(apk) as archive:
        for name in archive.namelist():
            if name.endswith("/libhopline_shell.so") and DEV_PROXY_TEXT in archive.read(name):
                problems.append(f"{name} is a Tauri development build (it would ask a dev server for the page)")
    facts["problems"] = problems
    return facts


def build(e2e=False, abis=tuple(ABIS)):
    build_page.build()
    copy_icons()
    build_libraries(abis, e2e)
    OUTPUT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="hopline-signing-") as folder:
        os.chmod(folder, 0o700)
        store, password = make_keystore(Path(folder))
        built = gradle(store, password, e2e)
    name = f"Hopline-{config()['version']}" + ("-e2e" if e2e else "") + ".apk"
    target = OUTPUT / name
    shutil.copy2(built, target)
    facts = check(target)
    facts["apk"] = str(target)
    return facts


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--e2e", action="store_true", help="include the emulator test hooks")
    parser.add_argument("--abi", action="append", choices=sorted(ABIS), help="only these ABIs (default: all three)")
    parser.add_argument("--check", type=Path, help="only check an APK that is already built")
    arguments = parser.parse_args()
    facts = check(arguments.check) if arguments.check else build(arguments.e2e, tuple(arguments.abi or ABIS))
    print(json.dumps(facts, indent=2))
    if facts["problems"]:
        raise SystemExit("; ".join(facts["problems"]))
