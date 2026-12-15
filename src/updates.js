"use strict";
// Quiet, opt-out update check against GitHub Releases (no auth, no telemetry, max once/day).

const HOPLINE_RELEASES_API = "https://api.github.com/repos/SuperOlle/hopline/releases/latest";
const HOPLINE_RELEASES_PAGE = "https://github.com/SuperOlle/hopline/releases/latest";
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const updateCheckPrefKey = "hopline-check-updates";
const updateCheckStateKey = "hopline-update-check";

// Parses strict X.Y.Z semver (with optional leading "v" and valid "+build" metadata).
// Pre-release versions (e.g. "1.54.0-rc.1") return null and are ignored.
function parseSemver(raw) {
  const trimmed = String(raw || "").trim().replace(/^[vV]/, "");
  const plus = trimmed.indexOf("+");
  const core = plus >= 0 ? trimmed.slice(0, plus) : trimmed;
  if (plus >= 0) {
    const build = trimmed.slice(plus + 1);
    if (!/^[0-9A-Za-z.-]+$/.test(build)) return null;
  }
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(core);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isNewerRelease(currentVersion, latestTag, { prerelease = false, draft = false } = {}) {
  if (prerelease || draft) return false;
  const cur = parseSemver(currentVersion);
  const lat = parseSemver(latestTag);
  if (!cur || !lat) return false;
  for (let i = 0; i < 3; i++) {
    if (lat[i] !== cur[i]) return lat[i] > cur[i];
  }
  return false;
}

const SAFE_RELEASE_PATH = /^\/SuperOlle\/hopline\/releases(?:\/(?:latest|tag\/[A-Za-z0-9._+-]{1,128}))?$/;

function safeReleaseUrl(raw) {
  const s = String(raw || "").trim();
  if (!s || s.length > 512 || /[\s\x00-\x1f]/.test(s)) return HOPLINE_RELEASES_PAGE;
  try {
    const u = new URL(s);
    if (u.protocol === "https:" && u.hostname === "github.com" && !u.port &&
        !u.username && !u.password && !u.search && !u.hash &&
        SAFE_RELEASE_PATH.test(u.pathname)) {
      return "https://github.com" + u.pathname;
    }
  } catch { /* fall back to canonical latest releases page */ }
  return HOPLINE_RELEASES_PAGE;
}

function checkUpdatesEnabled() {
  return typeof read === "function" ? read(updateCheckPrefKey, true) !== false : true;
}

function readUpdateState() {
  const raw = typeof read === "function" ? read(updateCheckStateKey, null) : null;
  if (!raw || typeof raw !== "object") return { checkedAt: 0, availableVersion: "", releaseUrl: "" };
  return {
    checkedAt: Number(raw.checkedAt) || 0,
    availableVersion: typeof raw.availableVersion === "string" ? raw.availableVersion : "",
    releaseUrl: typeof raw.releaseUrl === "string" ? raw.releaseUrl : ""
  };
}

function renderUpdateStatus() {
  const enabled = checkUpdatesEnabled();
  const state = readUpdateState();
  const running = typeof hoplineVersion !== "undefined" ? hoplineVersion : "0.0.0";
  const hasUpdate = enabled && Boolean(state.availableVersion) && isNewerRelease(running, state.availableVersion);
  const settingsBtn = typeof $ === "function" ? $("workspace-settings") : null;
  if (settingsBtn && settingsBtn.classList) {
    settingsBtn.classList.toggle("has-update", hasUpdate);
    settingsBtn.title = hasUpdate
      ? "Workspace settings (Hopline " + state.availableVersion + " is available)"
      : "Workspace settings";
  }
  const toggle = typeof $ === "function" ? $("settings-check-updates") : null;
  if (toggle) toggle.checked = enabled;
  const notice = typeof $ === "function" ? $("about-update-notice") : null;
  const noticeText = typeof $ === "function" ? $("about-update-text") : null;
  const openBtn = typeof $ === "function" ? $("about-update-open") : null;
  if (notice && noticeText && openBtn) {
    notice.hidden = !hasUpdate;
    if (hasUpdate) {
      noticeText.textContent = "Hopline " + state.availableVersion + " is available.";
      const url = safeReleaseUrl(state.releaseUrl);
      openBtn.onclick = () => {
        if (typeof platform !== "undefined" && platform.openExternal) {
          platform.openExternal(url).catch(() => {});
        } else if (typeof window !== "undefined") {
          window.open(url, "_blank", "noopener,noreferrer");
        }
      };
    }
  }
  const lastChecked = typeof $ === "function" ? $("about-last-checked") : null;
  if (lastChecked) {
    lastChecked.textContent = state.checkedAt
      ? "Last checked: " + new Date(state.checkedAt).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" })
      : "Not checked yet.";
  }
}

let updateCheckInFlight = null;

async function checkForUpdates({ manual = false } = {}) {
  if (!manual && !checkUpdatesEnabled()) {
    renderUpdateStatus();
    return null;
  }
  const prev = readUpdateState();
  const now = Date.now();
  if (!manual && prev.checkedAt && now - prev.checkedAt < UPDATE_CHECK_INTERVAL_MS) {
    renderUpdateStatus();
    return prev;
  }
  if (updateCheckInFlight) return updateCheckInFlight;
  const btn = typeof $ === "function" ? $("about-check-updates") : null;
  if (manual && btn) btn.disabled = true;

  updateCheckInFlight = (async () => {
    const endpoint = (typeof globalThis !== "undefined" && globalThis.__HOPLINE_UPDATE_URL__) || HOPLINE_RELEASES_API;
    const setCheckStatus = (message, kind = "") => {
      if (typeof signal === "function" && typeof $ === "function" && $("about-check-status")) {
        signal("about-check-status", message, kind);
      }
    };
    if (manual) setCheckStatus("Checking for updates…");
    let next = { ...prev };
    let succeeded = false;
    try {
      const response = await fetch(endpoint, {
        headers: { Accept: "application/vnd.github+json" },
        cache: "no-store"
      });
      if (response && response.ok) {
        const data = await response.json();
        const tag = String(data?.tag_name || "").trim();
        const running = typeof hoplineVersion !== "undefined" ? hoplineVersion : "0.0.0";
        succeeded = true;
        next = { ...prev, checkedAt: Date.now() };
        if (isNewerRelease(running, tag, { prerelease: Boolean(data?.prerelease), draft: Boolean(data?.draft) })) {
          next.availableVersion = tag.replace(/^[vV]/, "").split("+", 1)[0];
          next.releaseUrl = safeReleaseUrl(data?.html_url);
          if (manual) setCheckStatus("");
        } else {
          next.availableVersion = "";
          next.releaseUrl = "";
          if (manual) setCheckStatus("You’re up to date.", "success");
        }
      } else if (manual) {
        setCheckStatus("Could not check for updates right now. Try again later.", "error");
      }
    } catch {
      if (manual) setCheckStatus("Could not check for updates. Check your internet connection and try again.", "error");
    }
    if (succeeded && typeof save === "function") save(updateCheckStateKey, next);
    renderUpdateStatus();
    return next;
  })().finally(() => {
    updateCheckInFlight = null;
    if (manual && btn) btn.disabled = false;
  });

  return updateCheckInFlight;
}

if (typeof module !== "undefined") {
  module.exports = {
    HOPLINE_RELEASES_API, HOPLINE_RELEASES_PAGE, UPDATE_CHECK_INTERVAL_MS,
    parseSemver, isNewerRelease, safeReleaseUrl, checkUpdatesEnabled, checkForUpdates
  };
}
