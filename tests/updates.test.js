"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const load = require("./load");
const canonical = v => JSON.parse(JSON.stringify(v));

test("semver comparison handles normal versions, build metadata, and ignores pre-releases", () => {
  const { parseSemver, isNewerRelease, safeReleaseUrl } = load(["updates.js"],
    "({ parseSemver, isNewerRelease, safeReleaseUrl })");

  assert.deepEqual(canonical(parseSemver("1.0.0")), [1, 0, 0]);
  assert.deepEqual(canonical(parseSemver("v1.1.2")), [1, 1, 2]);
  assert.deepEqual(canonical(parseSemver("1.0.0+abc1234")), [1, 0, 0]);
  assert.equal(parseSemver("1.1.0-rc.1"), null);
  assert.equal(parseSemver("1.1.0-beta.2"), null);

  assert.equal(isNewerRelease("1.0.0", "v1.0.1"), true);
  assert.equal(isNewerRelease("1.0.0+a1b2c3d", "v1.1.0"), true);
  assert.equal(isNewerRelease("1.0.0", "v2.0.0"), true);
  assert.equal(isNewerRelease("1.0.0", "v1.0.0"), false);
  assert.equal(isNewerRelease("1.0.1", "v1.0.0"), false);
  assert.equal(isNewerRelease("1.0.0", "v1.1.0-rc.1"), false);
  assert.equal(isNewerRelease("1.0.0", "v1.1.0", { prerelease: true }), false);
  assert.equal(isNewerRelease("1.0.0", "v1.1.0", { draft: true }), false);

  assert.equal(safeReleaseUrl("https://github.com/SuperOlle/hopline/releases/tag/v1.0.0"),
    "https://github.com/SuperOlle/hopline/releases/tag/v1.0.0");
  assert.equal(safeReleaseUrl("https://evil.example/download"),
    "https://github.com/SuperOlle/hopline/releases/latest");
});

test("checkForUpdates fetches only when enabled, ignores failures silently, and stores newer release", async () => {
  const store = new Map();
  let fetchCalls = 0;
  let lastHeaders = null;
  let nextResponse = { ok: true, json: async () => ({ tag_name: "v1.2.0", html_url: "https://github.com/SuperOlle/hopline/releases/tag/v1.2.0", prerelease: false, draft: false }) };

  const api = load(["updates.js"], "({ checkForUpdates, readUpdateState })", {
    hoplineVersion: "1.0.0",
    read: (k, fb) => store.has(k) ? JSON.parse(store.get(k)) : fb,
    save: (k, v) => store.set(k, JSON.stringify(v)),
    fetch: async (_url, opts) => {
      fetchCalls++;
      lastHeaders = opts?.headers || {};
      return nextResponse;
    }
  });

  // Setting OFF: no network request on automatic check
  store.set("hopline-check-updates", JSON.stringify(false));
  await api.checkForUpdates({ manual: false });
  assert.equal(fetchCalls, 0);

  // Setting ON: fetches without Authorization header and records available version
  store.set("hopline-check-updates", JSON.stringify(true));
  await api.checkForUpdates({ manual: false });
  assert.equal(fetchCalls, 1);
  assert.equal(lastHeaders.Authorization, undefined);
  assert.equal(api.readUpdateState().availableVersion, "1.2.0");

  // Second automatic check within 24h makes NO request
  await api.checkForUpdates({ manual: false });
  assert.equal(fetchCalls, 1);

  // Manual check when offline / rate-limited does NOT advance checkedAt and shows an error notice
  const checkedBeforeFail = api.readUpdateState().checkedAt;
  nextResponse = { ok: false, status: 403, json: async () => ({}) };
  await api.checkForUpdates({ manual: true });
  assert.equal(fetchCalls, 2);
  assert.equal(api.readUpdateState().checkedAt, checkedBeforeFail);

  // Manual check when already up to date shows "You’re up to date." and updates checkedAt
  const statuses = [];
  const apiUpToDate = load(["updates.js"], "({ checkForUpdates, readUpdateState })", {
    hoplineVersion: "1.2.0",
    read: (k, fb) => store.has(k) ? JSON.parse(store.get(k)) : fb,
    save: (k, v) => store.set(k, JSON.stringify(v)),
    $: id => id === "about-check-status" ? { hidden: true, textContent: "", className: "" } : null,
    signal: (id, msg, kind) => statuses.push({ id, msg, kind }),
    fetch: async () => ({ ok: true, json: async () => ({ tag_name: "v1.2.0", html_url: "https://github.com/SuperOlle/hopline/releases/tag/v1.2.0", prerelease: false, draft: false }) })
  });
  await apiUpToDate.checkForUpdates({ manual: true });
  assert.ok(statuses.some(s => s.id === "about-check-status" && /up to date/i.test(s.msg) && s.kind === "success"), JSON.stringify(statuses));
});
