#!/usr/bin/env python3
"""Finish a Hopline GitHub Release after CI creates the draft with Linux + Windows builds.

Usage:
  GITHUB_TOKEN=... python3 scripts/release.py v1.0.0

Waits for the draft GitHub Release matching <tag>, uploads the locally signed Android APK
(build/tauri/Hopline-<version>.apk), and publishes the release. Reads the token only from
GITHUB_TOKEN or GH_TOKEN in the environment and never prints or writes it.
"""
import argparse
import json
import os
from pathlib import Path
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

APP = Path(__file__).resolve().parents[1]
DEFAULT_REPO = "SuperOlle/hopline"
API_BASE = "https://api.github.com"


def api_request(method, url, token, *, data=None, content_type="application/json"):
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "hopline-release-script",
    }
    if data is not None:
        headers["Content-Type"] = content_type
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            raw = resp.read()
            return resp.status, json.loads(raw.decode("utf-8")) if raw else None
    except urllib.error.HTTPError as err:
        body = err.read().decode("utf-8", errors="replace")[:400]
        raise RuntimeError(f"GitHub API {method} failed ({err.code}): {body}") from None
    except urllib.error.URLError as err:
        raise RuntimeError(f"GitHub API {method} failed: {err.reason}") from None


def find_draft_release(repo, tag, token):
    url = f"{API_BASE}/repos/{repo}/releases?per_page=30"
    _, releases = api_request("GET", url, token)
    for rel in releases or []:
        if rel.get("tag_name") == tag and rel.get("draft"):
            return rel
    return None


def wait_for_draft(repo, tag, token, timeout, poll, wait_assets):
    deadline = time.monotonic() + timeout
    while True:
        rel = find_draft_release(repo, tag, token)
        if rel:
            names = [a.get("name", "") for a in rel.get("assets") or []]
            has_linux = any(n.endswith(".AppImage") for n in names)
            has_win = any(n.endswith(".exe") for n in names)
            if not wait_assets or (has_linux and has_win):
                return rel
            print(f"Draft found for {tag}, waiting for Linux/Windows assets (current: {names})…", flush=True)
        else:
            print(f"Waiting for draft release {tag} on {repo}…", flush=True)
        if time.monotonic() >= deadline:
            raise SystemExit(f"Timed out after {timeout}s waiting for draft release {tag}.")
        time.sleep(poll)


def upload_apk(repo, release, apk_path, token):
    apk_name = apk_path.name
    for asset in release.get("assets") or []:
        if asset.get("name") == apk_name:
            del_url = f"{API_BASE}/repos/{repo}/releases/assets/{asset['id']}"
            api_request("DELETE", del_url, token)
            break
    upload_template = release["upload_url"].split("{", 1)[0]
    upload_url = f"{upload_template}?name={urllib.parse.quote(apk_name)}"
    payload = apk_path.read_bytes()
    print(f"Uploading {apk_name} ({len(payload)} bytes)…", flush=True)
    _, asset = api_request("POST", upload_url, token, data=payload, content_type="application/vnd.android.package-archive")
    return asset


def publish_release(repo, release_id, token):
    url = f"{API_BASE}/repos/{repo}/releases/{release_id}"
    body = json.dumps({"draft": False}).encode("utf-8")
    _, updated = api_request("PATCH", url, token, data=body)
    return updated


def main():
    parser = argparse.ArgumentParser(description="Upload signed Android APK to a draft Hopline GitHub Release and publish it.")
    parser.add_argument("tag", help="Release tag (e.g. v1.0.0)")
    parser.add_argument("--repo", default=os.environ.get("HOPLINE_REPO", DEFAULT_REPO), help="owner/repo (default: SuperOlle/hopline)")
    parser.add_argument("--apk", help="Path to signed APK (default: build/tauri/Hopline-<version>.apk)")
    parser.add_argument("--timeout", type=int, default=1800, help="Seconds to wait for CI draft release (default: 1800)")
    parser.add_argument("--poll", type=int, default=15, help="Poll interval in seconds (default: 15)")
    parser.add_argument("--no-wait-assets", action="store_true", help="Do not wait for Linux/Windows assets on the draft")
    args = parser.parse_args()

    token = (os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN") or "").strip()
    if not token:
        raise SystemExit("Set GITHUB_TOKEN or GH_TOKEN in the environment before running scripts/release.py.")

    tag = args.tag.strip()
    if not tag.startswith("v"):
        raise SystemExit(f"Tag must start with 'v' (got {tag!r}).")
    version = tag[1:]
    apk_path = Path(args.apk) if args.apk else APP / "build" / "tauri" / f"Hopline-{version}.apk"
    if not apk_path.is_file():
        raise SystemExit(f"Signed APK not found: {apk_path}")

    release = wait_for_draft(args.repo, tag, token, args.timeout, args.poll, not args.no_wait_assets)
    upload_apk(args.repo, release, apk_path, token)
    published = publish_release(args.repo, release["id"], token)
    print(f"Published: {published.get('html_url')}", flush=True)


if __name__ == "__main__":
    main()
