"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const load = require("./load");
const { findChrome, launch } = require("./cdp");

const root = path.join(__dirname, "..");

test("connection row metadata formatting and fuzzy search ranking", () => {
  const { formatConnectionEndpoint, formatConnectionTopology, fuzzyMatch, recordRecentList } =
    load(["connections.js"], "({ formatConnectionEndpoint, formatConnectionTopology, fuzzyMatch, recordRecentList })");

  const bastion = { id: "b1", name: "Proxmox", host: "pve.local", port: 22 };
  const inner = { id: "b2", name: "Internal", host: "10.0.0.2", port: 22 };
  const web = {
    id: "w1", name: "Web", host: "10.0.1.5", port: 2222, user: "deploy", identityId: "id-1",
    jumpHostIds: ["b1", "b2"],
    forwards: [
      { localPort: 8080, remoteHost: "localhost", remotePort: 80 },
      { localPort: 5432, remoteHost: "db", remotePort: 5432 },
      { localPort: 9000, remoteHost: "localhost", remotePort: 9000 },
      { localPort: 9090, remoteHost: "localhost", remotePort: 9090 },
      { localPort: 3000, remoteHost: "localhost", remotePort: 3000 }
    ]
  };
  assert.equal(formatConnectionEndpoint(web, "deploy", { name: "Prod" }), "deploy@10.0.1.5:2222 · Prod");
  assert.equal(formatConnectionEndpoint(bastion, "root", null), "root@pve.local");
  assert.equal(formatConnectionTopology(web, [bastion, inner, web]), "via Proxmox → Internal · tunnel :8080, :5432, :9000 +2");
  assert.equal(formatConnectionTopology(bastion, [bastion]), "");

  assert.ok(fuzzyMatch("pve", "Proxmox VE").score > fuzzyMatch("pve", "app-server-dev").score);
  assert.equal(fuzzyMatch("zzz", "Proxmox"), null);

  let recent = [];
  for (let i = 1; i <= 7; i++) recent = recordRecentList(recent, { repo: "", id: "c" + i, at: i });
  assert.equal(recent.length, 5);
  assert.equal(recent[0].id, "c7");
  recent = recordRecentList(recent, { repo: "", id: "c4", at: 99 });
  assert.equal(recent.length, 5);
  assert.equal(recent[0].id, "c4");
});

test("style.css uses under 30 distinct hex tokens and no radial gradient", () => {
  const css = fs.readFileSync(path.join(root, "src/style.css"), "utf8");
  const hexes = new Set((css.match(/#[0-9a-fA-F]{3,8}\b/g) || []).map(h => h.toLowerCase()));
  assert.ok(hexes.size < 30, `Expected < 30 distinct hex values in style.css, got ${hexes.size}: ${[...hexes].sort()}`);
  assert.ok(!css.includes("radial-gradient"), "style.css must not use radial-gradient behind main");
});

test("phone 390x844 shows at least 7 rows without scrolling and desktop editor sticky footer stays visible at 780px",
  { skip: !findChrome() && "Chromium is not installed", timeout: 120000 }, async () => {
    const built = spawnSync("python3", ["-c", "import build_page, sys; sys.stdout.write(build_page.page_text())"],
      { cwd: path.join(root, "scripts"), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    assert.equal(built.status, 0, built.stderr);
    const html = built.stdout.replaceAll("Object.freeze(", "(");
    const server = http.createServer((_, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + server.address().port + "/";
    try {
    // 1. Phone 390x844 density & row tap -> detail sheet
    const phone = await launch(undefined, ["--window-size=390,844", "--hide-scrollbars"]);
    try {
      const page = await phone.open(url);
      await page.waitFor("document.getElementById('device-key-dialog').open");
      await page.evaluate(`(() => {
        document.getElementById('master-new').value = 'a long test password';
        document.getElementById('master-confirm').value = 'a long test password';
        document.getElementById('device-key-form').requestSubmit();
      })()`);
      await page.waitFor("!document.getElementById('device-key-dialog').open && vaultReady");
      const phoneStats = await page.evaluate(`(async () => {
        Object.assign(platform.capabilities, { sshNative: true, localShell: true, deviceFiles: true });
        const rows = Array.from({ length: 8 }, (_, i) => ({
          id: crypto.randomUUID(), name: 'Host ' + (i + 1), host: '10.0.0.' + (i + 1), port: 22, user: 'ops'
        }));
        await updateData({ ...data, scratch: rows });
        setupStep = 0;
        render();
        page('connections');
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const navTop = document.querySelector('.sidebar').getBoundingClientRect().top;
        const cards = [...document.querySelectorAll('.connection-row')];
        const visible = cards.filter(c => {
          const r = c.getBoundingClientRect();
          return r.top >= 0 && r.bottom <= navTop + 1;
        });
        const heights = cards.map(c => Math.round(c.getBoundingClientRect().height));
        const settingsH = Math.round(document.getElementById('workspace-settings').getBoundingClientRect().height);
        const termSecMinH = parseFloat(getComputedStyle(document.querySelector('.terminal-toolbar .secondary')).minHeight);
        const editorBarBtnMinH = parseFloat(getComputedStyle(document.querySelector('.editor-status-bar button')).minHeight);
        const primaryBtn = cards[0].querySelector('h2 > button.row-primary');
        const primaryDescribedBy = primaryBtn?.getAttribute('aria-describedby') || '';
        const hasNestedBlock = Boolean(primaryBtn?.querySelector('h2, div, p'));
        cards[0].click();
        const detailOpen = document.getElementById('connection-detail').open;
        const detailName = document.getElementById('detail-name').textContent;
        return {
          total: cards.length, visible: visible.length, heights, navTop: Math.round(navTop),
          detailOpen, detailName, settingsH, termSecMinH, editorBarBtnMinH,
          primaryInH2: Boolean(primaryBtn), primaryDescribedBy, hasNestedBlock
        };
      })()`);
      assert.equal(phoneStats.total, 8);
      assert.ok(phoneStats.visible >= 7, "Expected >= 7 visible rows at 390x844, got " + JSON.stringify(phoneStats));
      assert.equal(phoneStats.detailOpen, true, "Tapping a row should open connection detail view");
      assert.equal(phoneStats.detailName, "Host 1");
      assert.ok(phoneStats.settingsH >= 44, "Phone #workspace-settings must be >= 44px: " + phoneStats.settingsH);
      assert.ok(phoneStats.termSecMinH >= 44, "Phone .terminal-toolbar .secondary must be >= 44px: " + phoneStats.termSecMinH);
      assert.ok(phoneStats.editorBarBtnMinH >= 44, "Phone .editor-status-bar button must be >= 44px: " + phoneStats.editorBarBtnMinH);
      assert.equal(phoneStats.primaryInH2, true, "Connection row button must sit inside <h2>");
      assert.equal(phoneStats.hasNestedBlock, false, "Connection row button must not wrap block headings/divs");
      assert.ok(phoneStats.primaryDescribedBy.length > 0, "Connection row button must link metadata via aria-describedby");
    } finally {
      await phone.close();
    }

    // 2. Desktop 1180x780: Ctrl+K Quick Open & editor sticky footer
    const desktop = await launch(undefined, ["--window-size=1180,780", "--hide-scrollbars"]);
    try {
      const page = await desktop.open(url);
      await page.waitFor("document.getElementById('device-key-dialog').open");
      await page.evaluate(`(() => {
        document.getElementById('master-new').value = 'a long test password';
        document.getElementById('master-confirm').value = 'a long test password';
        document.getElementById('device-key-form').requestSubmit();
      })()`);
      await page.waitFor("!document.getElementById('device-key-dialog').open && vaultReady");
      const deskStats = await page.evaluate(`(async () => {
        Object.assign(platform.capabilities, { sshNative: true, localShell: true, deviceFiles: true });
        const b1 = { id: 'b1', name: 'Proxmox', host: 'pve.local', port: 22, user: 'root' };
        const w1 = {
          id: 'w1', name: 'Web 01', host: '10.0.1.5', port: 2222, user: 'deploy', jumpHostId: 'b1',
          forwards: [
            { localPort: 8080, remoteHost: 'localhost', remotePort: 80 },
            { localPort: 8443, remoteHost: 'localhost', remotePort: 443 },
            { localPort: 5432, remoteHost: 'db.local', remotePort: 5432 }
          ]
        };
        // A connection whose jump host was moved to Recently deleted (missing from all(repo)).
        const orphan = {
          id: 'o1', name: 'Orphan App', host: '10.0.2.9', port: 22, user: 'ops', jumpHostId: 'trashed-hop-id',
          forwards: [{ localPort: 9090, remoteHost: 'localhost', remotePort: 90 }]
        };
        await updateData({ ...data, scratch: [b1, w1, orphan] });
        recordRecentConnection(orphan, '');
        setupStep = 0;
        render();
        page('connections');
        // Test Ctrl+K palette (must work even with a trashed jump host in Recent and Connections)
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
        const paletteOpen = document.getElementById('quick-open').open;
        const input = document.getElementById('quick-open-input');
        const comboboxRole = input.getAttribute('role');
        const activeBefore = input.getAttribute('aria-activedescendant');
        input.value = 'orphan';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const orphanPaletteText = document.querySelector('#quick-open-list .palette-item strong')?.textContent;
        const orphanPaletteSub = document.querySelector('#quick-open-list .palette-item small')?.textContent || '';
        input.value = 'web';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const firstPaletteText = document.querySelector('#quick-open-list .palette-item strong')?.textContent;
        document.getElementById('quick-open').close();
        // Terminal empty state with trashed-jump-host connection in Recent must render without throwing.
        page('terminal');
        const recentBtns = [...document.querySelectorAll('#terminal-empty-recent-list .terminal-recent-btn strong')].map(el => el.textContent);
        // startTerminal and startTunnels with trashed jump host must show the normal unavailable message instead of throwing.
        await startTunnels(orphan, '');
        const orphanTunnelStatus = tunnels.get(orphan.id)?.status || '';
        startTerminal('ssh', orphan, '');
        const termDeadline = Date.now() + 5000;
        while (Date.now() < termDeadline && terminalSession && !terminalSession.ended) {
          await new Promise(r => setTimeout(r, 25));
        }
        const orphanTermStatus = terminalSession?.status || '';
        const orphanTermBanner = document.getElementById('terminal-status')?.textContent || '';
        if (terminalSession) endTerminal();
        page('connections');
        // Ctrl+K must NOT open Quick Open inside Terminal or File Editor pages, and must ignore Shift
        document.body.classList.add('terminal-page');
        const termEv = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
        document.dispatchEvent(termEv);
        const stolenInTerminal = document.getElementById('quick-open').open || termEv.defaultPrevented;
        document.body.classList.remove('terminal-page');
        const shiftEv = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
        document.dispatchEvent(shiftEv);
        const stolenWithShift = document.getElementById('quick-open').open || shiftEv.defaultPrevented;
        // Test editor sticky footer with expanded jump hosts & tunnels at 780px height
        edit(w1);
        // Ctrl+K while a modal dialog (e.g. desktop #file-editor or #editor) is open must NOT call preventDefault()
        const dlgEv = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
        document.dispatchEvent(dlgEv);
        const stolenInDialog = document.getElementById('quick-open').open || dlgEv.defaultPrevented;
        document.getElementById('connection-jumps-details').open = true;
        document.getElementById('connection-forwards-details').open = true;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const footer = document.querySelector('.editor-footer').getBoundingClientRect();
        return {
          paletteOpen, comboboxRole, activeBefore, firstPaletteText,
          orphanPaletteText, orphanPaletteSub, recentBtns, orphanTunnelStatus, orphanTermStatus, orphanTermBanner,
          stolenInTerminal, stolenWithShift, stolenInDialog,
          footerVisible: footer.height > 0 && footer.bottom <= window.innerHeight + 1,
          footerBottom: Math.round(footer.bottom), viewportH: window.innerHeight
        };
      })()`);
      assert.equal(deskStats.paletteOpen, true, "Ctrl+K should open Quick Open palette");
      assert.equal(deskStats.comboboxRole, "combobox");
      assert.ok(deskStats.activeBefore && deskStats.activeBefore.startsWith("quick-open-opt-"), deskStats.activeBefore);
      assert.equal(deskStats.firstPaletteText, "Web 01");
      assert.equal(deskStats.orphanPaletteText, "Orphan App");
      assert.match(deskStats.orphanPaletteSub, /via Unavailable/i);
      assert.ok(deskStats.recentBtns.includes("Orphan App"), "Terminal empty state should list recent connection with trashed jump host");
      assert.match(deskStats.orphanTunnelStatus, /unavailable in this vault/i);
      assert.match(deskStats.orphanTermStatus, /unavailable in this vault/i);
      assert.match(deskStats.orphanTermBanner, /unavailable in this vault/i);
      assert.equal(deskStats.stolenInTerminal, false, "Ctrl+K must not be stolen in terminal-page");
      assert.equal(deskStats.stolenWithShift, false, "Ctrl+Shift+K must be ignored");
      assert.equal(deskStats.stolenInDialog, false, "Ctrl+K must not call preventDefault when a dialog is open");
      assert.equal(deskStats.footerVisible, true, "Editor sticky footer must stay visible at 780px height: " + JSON.stringify(deskStats));
    } finally {
      await desktop.close();
    }
    } finally {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }
  });

test("overflow menus paint above sibling rows (down, opens-up, toolbar, detail) on desktop 1160x780 and phone 390x844",
  { skip: !findChrome() && "Chromium is not installed", timeout: 120000 }, async () => {
    const built = spawnSync("python3", ["-c", "import build_page, sys; sys.stdout.write(build_page.page_text())"],
      { cwd: path.join(root, "scripts"), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    assert.equal(built.status, 0, built.stderr);
    const html = built.stdout.replaceAll("Object.freeze(", "(");
    const server = http.createServer((_, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + server.address().port + "/";
    const unlock = async page => {
      await page.waitFor("document.getElementById('device-key-dialog').open");
      await page.evaluate(`(() => {
        document.getElementById('master-new').value = 'a long test password';
        document.getElementById('master-confirm').value = 'a long test password';
        document.getElementById('device-key-form').requestSubmit();
      })()`);
      await page.waitFor("!document.getElementById('device-key-dialog').open && vaultReady");
    };
    try {
      // 1. Desktop 1160x780: first row menu (opens down over rows 2-3), last row menu (.opens-up),
      //    toolbar overflow menu, and row-primary / action button hit-testing.
      const desktop = await launch(undefined, ["--window-size=1160,780", "--hide-scrollbars"]);
      try {
        const page = await desktop.open(url);
        await unlock(page);
        const res = await page.evaluate(`(async () => {
          Object.assign(platform.capabilities, { sshNative: true, localShell: true, deviceFiles: true });
          const rows = Array.from({ length: 12 }, (_, i) => ({
            id: 'r' + (i + 1), name: 'Server ' + (i + 1), host: '10.0.0.' + (i + 1), port: 22, user: 'ops',
            forwards: [{ localPort: 8000 + i, remoteHost: 'localhost', remotePort: 80 }]
          }));
          await updateData({ ...data, scratch: rows });
          setupStep = 0;
          render();
          page('connections');
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

          const hitCheck = panel => {
            const items = [...panel.querySelectorAll('[role="menuitem"]')].filter(el => !el.hidden && !el.disabled);
            return items.map(btn => {
              const r = btn.getBoundingClientRect();
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              const svg = btn.querySelector('svg');
              const lbl = btn.querySelector('.menu-label');
              return {
                label: btn.textContent.trim(),
                exact: hit === btn,
                height: Math.round(r.height),
                hasSvg: Boolean(svg),
                svgLeft: svg ? Math.round(svg.getBoundingClientRect().left) : -1,
                labelLeft: lbl ? Math.round(lbl.getBoundingClientRect().left) : -1,
                labelWraps: lbl ? lbl.getClientRects().length > 1 : true,
                hitDesc: hit ? (hit.tagName + '.' + hit.className + ' ' + hit.textContent.trim().slice(0, 30)) : 'null'
              };
            });
          };

          const cards = [...document.querySelectorAll('.connection-row')];
          // First row: menu opens downward across rows 2 and 3's .row-actions buttons.
          const firstBtn = cards[0].querySelector('.connection-menu > .icon-button');
          firstBtn.click();
          await new Promise(r => requestAnimationFrame(r));
          const firstPanel = cards[0].querySelector('.connection-menu-panel');
          const firstOpensUp = firstPanel.classList.contains('opens-up');
          const firstHits = hitCheck(firstPanel);
          closeConnectionMenu();
          const cleanedAfterClose = !cards[0].classList.contains('menu-open')
            && !cards[0].querySelector('.row-actions').classList.contains('menu-open');

          // When closed, row-primary::after covers the row body without stealing clicks from row-actions buttons.
          const termBtn = cards[0].querySelector('.row-actions .secondary');
          const tb = termBtn.getBoundingClientRect();
          const termHit = document.elementFromPoint(tb.left + tb.width / 2, tb.top + tb.height / 2);
          const bodyRect = cards[0].querySelector('.row-meta').getBoundingClientRect();
          const bodyHit = document.elementFromPoint(bodyRect.left + 10, bodyRect.top + bodyRect.height / 2);

          // Last row scrolled to bottom of 780px viewport: menu must open upward (.opens-up) above preceding rows.
          const lastCard = cards[cards.length - 1];
          lastCard.scrollIntoView({ block: 'end' });
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const lastBtn = lastCard.querySelector('.connection-menu > .icon-button');
          lastBtn.click();
          await new Promise(r => requestAnimationFrame(r));
          const lastPanel = lastCard.querySelector('.connection-menu-panel');
          const lastOpensUp = lastPanel.classList.contains('opens-up');
          const lastHits = hitCheck(lastPanel);
          closeConnectionMenu();

          // Toolbar overflow menu must paint above row 1's .row-actions.
          window.scrollTo(0, 0);
          await new Promise(r => requestAnimationFrame(r));
          document.getElementById('connections-overflow').click();
          await new Promise(r => requestAnimationFrame(r));
          const toolbarHits = hitCheck(document.getElementById('connections-overflow-panel'));
          closeConnectionMenu();

          // Editor overflow menu (History / Forget host key): consistent single-line items with icons.
          await saveHostTrust(hostTrustKey(rows[0]), { fingerprint: 'SHA256:test' });
          edit(rows[0]);
          await new Promise(r => setTimeout(r, 20));
          document.getElementById('editor-overflow-wrap').hidden = false;
          document.getElementById('connection-history').hidden = false;
          document.getElementById('forget-host').hidden = false;
          document.getElementById('editor-overflow').click();
          await new Promise(r => requestAnimationFrame(r));
          const editorHits = hitCheck(document.getElementById('editor-overflow-panel'));
          closeConnectionMenu();
          document.getElementById('editor').close();

          return {
            firstOpensUp, firstHits, cleanedAfterClose,
            termHitOk: termHit === termBtn || termBtn.contains(termHit),
            bodyHitPrimary: bodyHit === cards[0].querySelector('.row-primary'),
            lastOpensUp, lastHits, toolbarHits, editorHits
          };
        })()`);
        const assertMenuConsistent = (name, hits, expectedHeight) => {
          assert.ok(hits.length >= 2, `Expected >=2 items in ${name}: ` + JSON.stringify(hits));
          for (const item of hits) {
            assert.equal(item.exact, true, `${name} item "${item.label}" covered by ${item.hitDesc}`);
            assert.equal(item.height, expectedHeight, `${name} item "${item.label}" wrapped or mismatched height: ${item.height} != ${expectedHeight}`);
            assert.equal(item.hasSvg, true, `${name} item "${item.label}" missing icon`);
            assert.equal(item.labelWraps, false, `${name} item "${item.label}" wrapped onto multiple lines`);
            assert.equal(item.svgLeft, hits[0].svgLeft, `${name} item "${item.label}" icon misaligned`);
            assert.equal(item.labelLeft, hits[0].labelLeft, `${name} item "${item.label}" label misaligned`);
          }
        };
        assert.equal(res.firstOpensUp, false, "First row menu should open downward");
        assert.ok(res.firstHits.length >= 3, "Expected >=3 items in first row menu: " + JSON.stringify(res.firstHits));
        assertMenuConsistent("Desktop row 1 menu", res.firstHits, 38);
        assert.equal(res.cleanedAfterClose, true, ".menu-open must be cleaned up on close");
        assert.equal(res.termHitOk, true, "Row action button must stay clickable above .row-primary::after");
        assert.equal(res.bodyHitPrimary, true, "Row body must still hit .row-primary::after");
        assert.equal(res.lastOpensUp, true, "Last row menu near bottom must flip to .opens-up");
        assert.ok(res.lastHits.length >= 3);
        assertMenuConsistent("Desktop last row opens-up menu", res.lastHits, 38);
        assertMenuConsistent("Desktop toolbar overflow", res.toolbarHits, 38);
        assertMenuConsistent("Desktop editor overflow", res.editorHits, 38);
      } finally {
        await desktop.close();
      }

      // 2. Phone 390x844: toolbar overflow menu above ≥3 rows and detail-sheet overflow menu.
      const phone = await launch(undefined, ["--window-size=390,844", "--hide-scrollbars"]);
      try {
        const page = await phone.open(url);
        await unlock(page);
        const res = await page.evaluate(`(async () => {
          Object.assign(platform.capabilities, { sshNative: true, localShell: true, deviceFiles: true });
          const rows = Array.from({ length: 8 }, (_, i) => ({
            id: 'p' + (i + 1), name: 'Phone Host ' + (i + 1), host: '10.0.2.' + (i + 1), port: 22, user: 'ops',
            forwards: [{ localPort: 8100 + i, remoteHost: 'localhost', remotePort: 80 }]
          }));
          await updateData({ ...data, scratch: rows });
          setupStep = 0;
          render();
          page('connections');
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

          const hitCheck = panel => {
            const items = [...panel.querySelectorAll('[role="menuitem"]')].filter(el => !el.hidden && !el.disabled);
            return items.map(btn => {
              const r = btn.getBoundingClientRect();
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              const svg = btn.querySelector('svg');
              const lbl = btn.querySelector('.menu-label');
              return {
                label: btn.textContent.trim(),
                exact: hit === btn,
                height: Math.round(r.height),
                hasSvg: Boolean(svg),
                svgLeft: svg ? Math.round(svg.getBoundingClientRect().left) : -1,
                labelLeft: lbl ? Math.round(lbl.getBoundingClientRect().left) : -1,
                labelWraps: lbl ? lbl.getClientRects().length > 1 : true,
                hitDesc: hit ? (hit.tagName + '.' + hit.className + ' ' + hit.textContent.trim().slice(0, 30)) : 'null'
              };
            });
          };

          document.getElementById('connections-overflow').click();
          await new Promise(r => requestAnimationFrame(r));
          const toolbarHits = hitCheck(document.getElementById('connections-overflow-panel'));
          closeConnectionMenu();

          // Tap first row to open detail sheet, then open its overflow menu.
          document.querySelector('.connection-row').click();
          await new Promise(r => requestAnimationFrame(r));
          document.getElementById('detail-overflow').click();
          await new Promise(r => requestAnimationFrame(r));
          const detailHits = hitCheck(document.getElementById('detail-overflow-panel'));
          closeConnectionMenu();
          document.getElementById('connection-detail').close();

          return { toolbarHits, detailHits };
        })()`);
        const assertPhoneMenu = (name, hits) => {
          assert.ok(hits.length >= 2, `Expected >=2 items in ${name}: ` + JSON.stringify(hits));
          for (const item of hits) {
            assert.equal(item.exact, true, `${name} item "${item.label}" covered by ${item.hitDesc}`);
            assert.equal(item.height, 44, `${name} item "${item.label}" wrapped or wrong height: ${item.height} != 44`);
            assert.equal(item.hasSvg, true, `${name} item "${item.label}" missing icon`);
            assert.equal(item.labelWraps, false, `${name} item "${item.label}" wrapped onto multiple lines`);
            assert.equal(item.svgLeft, hits[0].svgLeft, `${name} item "${item.label}" icon misaligned`);
            assert.equal(item.labelLeft, hits[0].labelLeft, `${name} item "${item.label}" label misaligned`);
          }
        };
        assertPhoneMenu("Phone toolbar overflow", res.toolbarHits);
        assertPhoneMenu("Phone detail overflow", res.detailHits);
      } finally {
        await phone.close();
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }
  });

test("side-by-side split terminals at 1600x1000: focus routing, divider resize, narrow fallback, and phone hides split",
  { skip: !findChrome() && "Chromium is not installed", timeout: 120000 }, async () => {
    const built = spawnSync("python3", ["-c", "import build_page, sys; sys.stdout.write(build_page.page_text())"],
      { cwd: path.join(root, "scripts"), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    assert.equal(built.status, 0, built.stderr);
    const html = built.stdout.replaceAll("Object.freeze(", "(");
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const unlock = async page => {
      await page.waitFor("document.getElementById('device-key-dialog').open");
      await page.evaluate(`(() => {
        document.getElementById('master-new').value = 'a long test password';
        document.getElementById('master-confirm').value = 'a long test password';
        document.getElementById('device-key-form').requestSubmit();
      })()`);
      await page.waitFor("!document.getElementById('device-key-dialog').open && vaultReady");
    };
    const typeText = async (page, text) => {
      for (const ch of text) {
        await page.send("Input.dispatchKeyEvent", { type: "keyDown", text: ch, unmodifiedText: ch, key: ch });
        await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: ch });
      }
    };
    try {
      const browser = await launch(undefined, ["--window-size=1600,1000", "--hide-scrollbars"]);
      try {
        const page = await browser.open(url);
        await page.send("Emulation.setDeviceMetricsOverride", {
          width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false
        });
        await unlock(page);

        // Install a simulated local PTY backend that records writes and resizes per session,
        // plus one saved snippet for Quick Open "insert snippet" targeting.
        await page.evaluate(`(async () => {
          window.__ptys = [];
          Object.assign(platform.capabilities, { localShell: true, sshNative: true });
          platform.openPty = async (cols, rows) => {
            const pty = {
              id: window.__ptys.length,
              writes: [],
              resizes: [{ cols, rows }],
              queue: [new TextEncoder().encode("prompt-" + window.__ptys.length + "$ ")],
              closed: false,
              async read() {
                if (this.closed) return null;
                return this.queue.length ? this.queue.shift() : new Uint8Array();
              },
              async write(bytes) {
                const text = new TextDecoder().decode(bytes);
                this.writes.push(text);
                this.queue.push(bytes);
              },
              async resize(c, r) { this.resizes.push({ cols: c, rows: r }); },
              async close() { this.closed = true; },
              ack() {}
            };
            window.__ptys.push(pty);
            return pty;
          };
          const snip = { id: 'sn-split', name: 'Hello snippet', script: 'echo from-snippet' };
          await updateData({ ...data, localSnippets: [snip] });
          render();
          startTerminal("local");
          startTerminal("local");
        })()`);
        await page.waitFor("terminalSessions.length === 2 && terminalSessions.every(s => s.ready)");

        // Split via tab context menu ("Open to the right") on the second tab.
        const splitCheck = await page.evaluate(`(async () => {
          const tab1 = terminalSessions[1].tab;
          const tr = tab1.getBoundingClientRect();
          tab1.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: tr.left + 10, clientY: tr.top + 10 }));
          await new Promise(r => requestAnimationFrame(r));
          const menu = document.getElementById("terminal-tab-menu");
          const openRight = [...menu.querySelectorAll("button")].find(b => b.textContent.includes("Open to the right"));
          const menuVisible = !menu.hidden && Boolean(openRight);
          openRight.click();
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          return {
            menuVisible,
            splitActive: document.getElementById("terminal-workspace").classList.contains("split"),
            pane0Hidden: document.getElementById("terminal-pane-0").hidden,
            pane1Hidden: document.getElementById("terminal-pane-1").hidden,
            dividerHidden: document.getElementById("terminal-divider").hidden,
            activePane: terminalActivePane,
            pane1ActiveClass: document.getElementById("terminal-pane-1").classList.contains("active"),
            pane0ActiveClass: document.getElementById("terminal-pane-0").classList.contains("active"),
            splitBtnPressed: document.getElementById("terminal-split").getAttribute("aria-pressed"),
            pane0Tabs: document.querySelectorAll("#terminal-pane-tabs-0 button").length,
            pane1Tabs: document.querySelectorAll("#terminal-pane-tabs-1 button").length
          };
        })()`);
        assert.equal(splitCheck.menuVisible, true, "Tab context menu should offer 'Open to the right'");
        assert.equal(splitCheck.splitActive, true, "Workspace should be in split mode");
        assert.equal(splitCheck.pane0Hidden, false);
        assert.equal(splitCheck.pane1Hidden, false);
        assert.equal(splitCheck.dividerHidden, false);
        assert.equal(splitCheck.activePane, 1, "Newly moved right tab should be focused");
        assert.equal(splitCheck.pane1ActiveClass, true);
        assert.equal(splitCheck.pane0ActiveClass, false);
        assert.equal(splitCheck.splitBtnPressed, "true");
        assert.equal(splitCheck.pane0Tabs, 1);
        assert.equal(splitCheck.pane1Tabs, 1);

        // Type into focused right pane (pane 1): input must go ONLY to pty 1.
        await page.evaluate("terminalSession.focus()");
        await typeText(page, "right");
        await page.waitFor("window.__ptys[1].writes.join('').includes('right')");
        const afterRightType = await page.evaluate("({ w0: window.__ptys[0].writes.join(''), w1: window.__ptys[1].writes.join('') })");
        assert.equal(afterRightType.w0, "", "Unfocused pane 0 must not receive input typed in pane 1");
        assert.ok(afterRightType.w1.includes("right"), "Focused pane 1 must receive typed input");

        // Switch focus to left pane (pane 0) using Ctrl+Alt+ArrowLeft, then type "left".
        await page.evaluate(`(() => {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
        })()`);
        const afterKeySwitch = await page.evaluate(`({
          activePane: terminalActivePane,
          p0: document.getElementById("terminal-pane-0").classList.contains("active"),
          p1: document.getElementById("terminal-pane-1").classList.contains("active")
        })`);
        assert.equal(afterKeySwitch.activePane, 0, "Ctrl+Alt+ArrowLeft must focus pane 0");
        assert.equal(afterKeySwitch.p0, true);
        assert.equal(afterKeySwitch.p1, false);

        await typeText(page, "left");
        await page.waitFor("window.__ptys[0].writes.join('').includes('left')");
        const afterLeftType = await page.evaluate("({ w0: window.__ptys[0].writes.join(''), w1: window.__ptys[1].writes.join('') })");
        assert.ok(afterLeftType.w0.includes("left"), "Focused pane 0 must receive typed input");
        assert.equal(afterLeftType.w1.includes("left"), false, "Unfocused pane 1 must not receive pane 0 input");

        // Quick Open "insert snippet" must target only the focused pane (pane 0).
        await page.evaluate(`(async () => {
          openQuickOpen();
          document.getElementById("quick-open-input").value = "Hello snippet";
          document.getElementById("quick-open-input").dispatchEvent(new Event("input", { bubbles: true }));
          await new Promise(r => requestAnimationFrame(r));
          const btn = document.querySelector("#quick-open-list .palette-item");
          btn.click();
        })()`);
        await page.waitFor("window.__ptys[0].writes.join('').includes('echo from-snippet')");
        const afterSnippet = await page.evaluate("({ w0: window.__ptys[0].writes.join(''), w1: window.__ptys[1].writes.join('') })");
        assert.ok(afterSnippet.w0.includes("echo from-snippet"));
        assert.equal(afterSnippet.w1.includes("echo from-snippet"), false);

        // Drag divider to 65% of workspace width -> both terminals must fit/resize and ratio must be remembered.
        const dragRes = await page.evaluate(`(async () => {
          const r0Before = window.__ptys[0].resizes.length;
          const r1Before = window.__ptys[1].resizes.length;
          const ws = document.getElementById("terminal-workspace");
          const div = document.getElementById("terminal-divider");
          const rect = ws.getBoundingClientRect();
          const startX = rect.left + rect.width * 0.5;
          const targetX = rect.left + rect.width * 0.65;
          div.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: startX, pointerId: 1 }));
          div.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: targetX, pointerId: 1 }));
          div.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: targetX, pointerId: 1 }));
          await new Promise(r => setTimeout(r, 150));
          return {
            r0Before, r1Before,
            r0After: window.__ptys[0].resizes.length,
            r1After: window.__ptys[1].resizes.length,
            savedRatio: Number(localStorage.getItem("hopline-terminal-split-ratio")),
            cols0: terminalSessions[0].terminal.cols,
            cols1: terminalSessions[1].terminal.cols
          };
        })()`);
        assert.ok(dragRes.savedRatio > 0.60 && dragRes.savedRatio < 0.70, "Expected saved split ratio near 0.65, got " + dragRes.savedRatio);
        assert.ok(dragRes.r0After > dragRes.r0Before, "Pane 0 PTY must receive resize after divider drag");
        assert.ok(dragRes.r1After > dragRes.r1Before, "Pane 1 PTY must receive resize after divider drag");
        assert.ok(dragRes.cols0 > dragRes.cols1, `Expected left pane cols (${dragRes.cols0}) > right pane cols (${dragRes.cols1}) at 65% split`);

        // Shrink window to 800x780 (< 900px) -> must fall back to tabs WITHOUT closing either session.
        await page.send("Emulation.setDeviceMetricsOverride", {
          width: 800, height: 780, deviceScaleFactor: 1, mobile: false
        });
        await page.evaluate("window.dispatchEvent(new Event('resize'));");
        await page.waitFor("!document.getElementById('terminal-workspace').classList.contains('split')");
        const narrowState = await page.evaluate(`({
          splitClass: document.getElementById("terminal-workspace").classList.contains("split"),
          tabsHidden: document.getElementById("terminal-tabs").hidden,
          tabCount: document.querySelectorAll("#terminal-tabs button").length,
          sessionCount: terminalSessions.length,
          anyClosed: terminalSessions.some(s => s.closed || s.ended),
          splitBtnHidden: document.getElementById("terminal-split").hidden
        })`);
        assert.equal(narrowState.splitClass, false, "Narrow 800px window must fall back out of split");
        assert.equal(narrowState.tabsHidden, false, "Top tab bar must show when narrow fallback activates");
        assert.equal(narrowState.tabCount, 2, "Both sessions must appear in top tab bar");
        assert.equal(narrowState.sessionCount, 2, "Neither session may be closed on narrow fallback");
        assert.equal(narrowState.anyClosed, false);
        assert.equal(narrowState.splitBtnHidden, true, "Split button must hide below 900px");

        // Phone width 390x844 -> no split controls.
        await page.send("Emulation.setDeviceMetricsOverride", {
          width: 390, height: 844, deviceScaleFactor: 1, mobile: true
        });
        await page.evaluate("window.dispatchEvent(new Event('resize'));");
        const phoneSplitHidden = await page.evaluate("document.getElementById('terminal-split').hidden && !document.getElementById('terminal-workspace').classList.contains('split')");
        assert.equal(phoneSplitHidden, true, "Phone width must hide split controls");

        // Widen back to 1600x1000 -> split resumes, and closing the last tab in pane 1 closes the split cleanly.
        await page.send("Emulation.setDeviceMetricsOverride", {
          width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false
        });
        await page.evaluate("window.dispatchEvent(new Event('resize'));");
        await page.waitFor("document.getElementById('terminal-workspace').classList.contains('split')");
        const afterClosePane1 = await page.evaluate(`(() => {
          endTerminal(terminalPaneActive[1]);
          return {
            splitClass: document.getElementById("terminal-workspace").classList.contains("split"),
            pane1Hidden: document.getElementById("terminal-pane-1").hidden,
            remaining: terminalSessions.length
          };
        })()`);
        assert.equal(afterClosePane1.splitClass, false, "Closing the last tab in pane 1 must close split");
        assert.equal(afterClosePane1.pane1Hidden, true);
        assert.equal(afterClosePane1.remaining, 1);

        // Toolbar Split button + drag-to-right-half check:
        // Open a second session, split via #terminal-split, unsplit via #terminal-split, then split by dragging tab to right half.
        await page.evaluate(`startTerminal("local");`);
        await page.waitFor("terminalSessions.length === 2 && terminalSessions.every(s => s.ready)");
        const triggerRes = await page.evaluate(`(async () => {
          document.getElementById("terminal-split").click();
          await new Promise(r => requestAnimationFrame(r));
          const splitViaButton = document.getElementById("terminal-workspace").classList.contains("split");
          document.getElementById("terminal-split").click();
          await new Promise(r => requestAnimationFrame(r));
          const unsplitViaButton = !document.getElementById("terminal-workspace").classList.contains("split");

          // Drag second tab to right half of workspace.
          const ws = document.getElementById("terminal-workspace");
          const rect = ws.getBoundingClientRect();
          const tab = terminalSessions[1].tab;
          const dt = new DataTransfer();
          tab.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
          ws.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, clientX: rect.left + rect.width * 0.8, clientY: rect.top + 100, dataTransfer: dt }));
          const hintVisible = !document.getElementById("terminal-drop-right").hidden;
          ws.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, clientX: rect.left + rect.width * 0.8, clientY: rect.top + 100, dataTransfer: dt }));
          tab.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: dt }));
          await new Promise(r => requestAnimationFrame(r));
          const splitViaDrag = document.getElementById("terminal-workspace").classList.contains("split");
          return { splitViaButton, unsplitViaButton, hintVisible, splitViaDrag };
        })()`);
        assert.equal(triggerRes.splitViaButton, true, "Toolbar Split button must enter split view");
        assert.equal(triggerRes.unsplitViaButton, true, "Toolbar Split button must exit split view");
        assert.equal(triggerRes.hintVisible, true, "Dragging tab to right half must show drop hint");
        assert.equal(triggerRes.splitViaDrag, true, "Dropping tab on right half must enter split view");
      } finally {
        await browser.close();
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }
  });

test("terminal suggestions reappear after accepting a suggestion and pressing Backspace in a simulated session",
  { skip: !findChrome() && "Chromium is not installed", timeout: 120000 }, async () => {
    const built = spawnSync("python3", ["-c", "import build_page, sys; sys.stdout.write(build_page.page_text())"],
      { cwd: path.join(root, "scripts"), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    assert.equal(built.status, 0, built.stderr);
    const html = built.stdout.replaceAll("Object.freeze(", "(");
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${server.address().port}/`;
    try {
      const browser = await launch(undefined, ["--window-size=1160,780", "--hide-scrollbars"]);
      try {
        const page = await browser.open(url);
        await page.waitFor("document.getElementById('device-key-dialog').open");
        await page.evaluate(`(() => {
          document.getElementById('master-new').value = 'a long test password';
          document.getElementById('master-confirm').value = 'a long test password';
          document.getElementById('device-key-form').requestSubmit();
        })()`);
        await page.waitFor("!document.getElementById('device-key-dialog').open && vaultReady");

        // Simulated PTY that handles printable input and Backspace echo (\b \b) like a real shell.
        await page.evaluate(`(() => {
          Object.assign(platform.capabilities, { localShell: true });
          const enc = new TextEncoder(), dec = new TextDecoder();
          window.__simWrites = [];
          platform.openPty = async () => {
            const queue = [enc.encode("$ ")];
            let closed = false;
            return {
              async read() { return closed ? null : (queue.length ? queue.shift() : new Uint8Array()); },
              async write(bytes) {
                const s = dec.decode(bytes);
                window.__simWrites.push(s);
                let out = "";
                for (const ch of s) {
                  if (ch === "\x7f" || ch === "\b") out += "\b \b";
                  else out += ch;
                }
                if (out) queue.push(enc.encode(out));
              },
              async resize() {},
              async close() { closed = true; },
              ack() {}
            };
          };
          startTerminal("local");
        })()`);
        await page.waitFor("terminalSession?.ready === true");

        // Seed history with three systemctl commands and wait for prompt detection.
        await page.evaluate(`(() => {
          terminalSession.suggestions.setSources({
            history: mergeTerminalHistory([], [
              "systemctl reload nginx",
              "systemctl restart nginx",
              "systemctl status nginx"
            ])
          });
        })()`);
        await page.waitFor("Boolean(terminalSession.suggestions.prompt)");

        // Type "sys", accept "systemctl restart", then press Backspace x6 -> suggestions must reappear for "systemctl re".
        await page.evaluate(`terminalSession.write("sys");`);
        await page.waitFor("[...document.querySelectorAll('#terminal-suggestions button')].some(b => b.textContent === 'systemctl restart')");
        await page.evaluate(`(() => {
          const btn = [...document.querySelectorAll('#terminal-suggestions button')].find(b => b.textContent === 'systemctl restart');
          btn.click();
        })()`);
        await page.waitFor("document.getElementById('terminal-suggestions').hasAttribute('data-empty')");

        // Backspace 6 times: "systemctl restart " -> "systemctl re"
        await page.evaluate(`(() => {
          for (let i = 0; i < 6; i++) terminalSession.write("\x7f");
        })()`);
        await page.waitFor("!document.getElementById('terminal-suggestions').hasAttribute('data-empty')");
        const reappeared = await page.evaluate(`[...document.querySelectorAll('#terminal-suggestions button')].map(b => b.textContent)`);
        assert.deepEqual(reappeared, ["systemctl reload nginx", "systemctl restart nginx"]);

        // Accepting "systemctl reload nginx" now completes cleanly with "load nginx ".
        await page.evaluate(`(() => {
          const btn = [...document.querySelectorAll('#terminal-suggestions button')].find(b => b.textContent === 'systemctl reload nginx');
          btn.click();
        })()`);
        await page.waitFor("window.__simWrites.join('').endsWith('load nginx ')");
        const lineAfter = await page.evaluate("terminalSession.suggestions.line");
        assert.equal(lineAfter, "systemctl reload nginx ");
      } finally {
        await browser.close();
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }
  });
