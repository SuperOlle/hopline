---
name: Hopline
description: Dark, calm SSH connection manager for desktop and phone
colors:
  ink-bg: "#0b101b"
  surface: "#101827"
  surface-raised: "#141e2f"
  row: "#121c2c"
  sidebar: "#101725"
  field: "#0f1726"
  line: "#253247"
  line-strong: "#33465d"
  text: "#e9f0fa"
  text-muted: "#a3afc3"
  placeholder: "#8696ad"
  mint: "#8ee6cc"
  mint-hover: "#b8f6e4"
  mint-ink: "#102521"
  mint-tint: "#183335"
  secondary-bg: "#152233"
  secondary-hover: "#22354b"
  danger-text: "#ffb4b4"
  danger-bg: "#39252c"
  notice-info: "#1d3040"
  notice-success: "#173b36"
  notice-warning: "#392e22"
  notice-warning-text: "#ffd58b"
  notice-error: "#382733"
  scrim: "#050811bb"
  shadow: "#0008"
  code-keyword: "#d7adff"
  code-string: "#a4e7ac"
  code-type: "#86caff"
typography:
  body:
    fontFamily: "system-ui, -apple-system, sans-serif"
    fontSize: "15px"
    lineHeight: 1.5
  page-title:
    fontFamily: "system-ui, -apple-system, sans-serif"
    fontSize: "24px"
    lineHeight: 1.2
    letterSpacing: "-0.025em"
  section-title:
    fontFamily: "system-ui, -apple-system, sans-serif"
    fontSize: "17px"
    letterSpacing: "-0.018em"
  small:
    fontFamily: "system-ui, -apple-system, sans-serif"
    fontSize: "12px"
    fontWeight: 500
  terminal:
    fontFamily: "JetBrainsMono Nerd Font, JetBrains Mono, DejaVu Sans Mono, monospace"
    fontSize: "14px"
rounded:
  field: "8px"
  control: "9px"
  row: "13px"
  panel: "16px"
  pill: "100px"
spacing:
  control-height: "43px"
  field-height: "44px"
  row-padding: "12px"
  panel-padding: "23px"
components:
  button-primary:
    backgroundColor: "{colors.mint}"
    textColor: "{colors.mint-ink}"
    rounded: "{rounded.control}"
    height: "{spacing.control-height}"
  button-primary-hover:
    backgroundColor: "{colors.mint-hover}"
  button-secondary:
    backgroundColor: "{colors.secondary-bg}"
    textColor: "{colors.text}"
    rounded: "{rounded.control}"
    height: "{spacing.control-height}"
  button-danger:
    backgroundColor: "{colors.danger-bg}"
    textColor: "{colors.danger-text}"
    rounded: "{rounded.control}"
  input:
    backgroundColor: "{colors.field}"
    textColor: "{colors.text}"
    rounded: "{rounded.field}"
    height: "{spacing.field-height}"
  list-row:
    backgroundColor: "{colors.row}"
    rounded: "{rounded.row}"
    padding: "{spacing.row-padding}"
  dialog:
    backgroundColor: "{colors.surface-raised}"
    rounded: "{rounded.panel}"
    padding: "{spacing.panel-padding}"
    width: "min(94vw, 480px)"
---

# Design System: Hopline

## Overview

A flat, dense dark-navy operator workspace with one mint accent. Desktop uses a fixed 232 px sidebar, a 58 px top bar with breadcrumb, Quick Open (`Ctrl+K`), active tunnels, lock, and settings, and a centred page (max 1180 px). Phone drops the sidebar for a bottom tab bar and a 52 px top bar with a 44×44 px Quick Open search button. List pages open straight into a single compact toolbar row and stacked rows so 7+ connections fit on a 390×844 phone without scrolling. The terminal page is full-bleed with a single header row holding inline session tabs.

This file matches the shipped stylesheet (`src/style.css`) in 1.0.0.

## Colors

### Primary
Mint (`--mint`) is the only accent: primary buttons, the active nav/settings item (on `--mint-tint`), active session/tunnel state dots, focus rings, disclosures, and the brand mark. Primary buttons use dark `--mint-ink` text.

### Neutral
Navy steps from flat `--ink-bg` (page background, no gradient) through `--sidebar`/`--surface`/`--row` to `--surface-raised` (dialogs, menus). Borders use `--line` for rows and dividers and `--line-strong` for controls. Body text is `--text`; descriptions and metadata use `--text-muted`; secondary topology metadata and placeholders use `--placeholder`.

### Named Rules
- Status colours appear only in notices (`--notice-*`), state pills/dots (`--mint` for running, `--danger-text` for failed), and the danger button — never as decoration.
- Every colour in `src/style.css` comes from the 29 CSS variables in `:root` (including 3 syntax-highlighting tokens for the code editor). No ad-hoc hex values or background gradients.

## Typography

System UI font throughout; monospace only in the terminal, snippets editor, and code editor.

### Hierarchy
Section/dialog title (`17–24 px`) → body (`15 px`) → row metadata (`13 px`) → topology & `small` helper text (`12 px`). Form inputs use `16 px` so mobile WebViews never zoom on focus.

## Layout

- **Desktop:** 232 px sidebar + 58 px top bar + centred page (`padding: 20px clamp(18px, 3.5vw, 44px)`).
- **Phone (`<= 700 px`):** 52 px top bar with brand, search, and settings; 5-tab bottom bar; single-row compact list toolbar with `>= 44 px` touch targets and `16 px` inputs/selects (preventing mobile WebView zoom); dense ~56–64 px connection rows showing state dot, name, one metadata line, and chevron (`›`) with no inline action buttons; `44 px` terminal key and suggestion rows.
- **Connection editor:** flex column with fixed header, scrollable body (`Name`, `User · Host · Port` row, `Identity` + optional opt-in `"Offer identity password at sudo prompts"` checkbox, collapsible `Jump hosts (n)` and `Tunnels (n)`), and a sticky bottom action bar (`Delete` left, `Cancel` and `Save` right). `Forget host key` (shown only when a saved host key exists) and `History` sit in a header overflow menu.
- **Workspace settings:** two-column split dialog on desktop (left section nav: Device, Security, Sync & history, Terminal, AI (MCP) when supported, About) and stacked wrapping section pills (`>= 44 px` on phone), with inline feedback (`#device-name-status`), one-line descriptions, and `<details class="more-info">` disclosures.

## Elevation & Depth

Flat: depth comes from navy steps and 1 px borders. Shadows are used only on floating overlays (menus, toast). No radial gradients behind `main`.

## Shapes

Radii by token: `--radius-field` (`8 px`), `--radius-control` (`9 px`), `--radius-row` (`13 px`), `--radius-panel` (`16 px`), `--radius-pill` (`100 px` for counts, state pills, and recent chips).

## Components

- **List toolbar:** single horizontal row containing wide search, vault switcher, count pill, primary `New` button, and overflow menu (`Recently deleted`, plus `Local shell` on phone).
- **Connection row:** `<article>` separating a semantic `.row-primary` `<button>` (holding the 9 px accessible state dot, name, `user@host[:port] · Identity`, optional muted topology line `via Hop → Hop · tunnel :8080, :5432 +N`, and phone chevron) from sibling `.row-actions` buttons (`Terminal`, `Files`, stateful `Tunnels` button, and ARIA overflow menu). Activating `.row-primary` opens the detail sheet.
- **Connection detail sheet:** modal on desktop, bottom sheet on phone; shows endpoint, identity, jump chain, per-tunnel state pills, big actions (`Terminal`, `Files`, `Start/Stop tunnels`, `Edit`), and overflow (`History`, `Copy`, `Delete`).
- **Quick Open palette (`Ctrl+K`, `/`, or topbar search):** standard ARIA combobox (`role="combobox"`, `aria-expanded`, `aria-autocomplete="list"`, dynamic `aria-activedescendant`, `.palette-head:focus-within` ring, non-tabbable `role="option"` items) with fuzzy search over recent connections, all connections (default action: Terminal), `Files` / `Tunnels` actions, snippets, and global actions. `Ctrl+K` is not intercepted inside the terminal or text editor so `^K` works normally. Full-screen on phone.
- **Dialogs, menus, and destructive confirmations:** modal dialogs open through `openDialog(dialog, initialFocus)` to place initial focus on the primary control and restore focus to the opener (or matching row) on close. All overflow and context menus (`.connection-menu-panel`, including row menus, toolbar overflows, editor overflow, detail-sheet overflow, and terminal tab context menu) use single-line left-aligned items (`white-space: nowrap`, panel width grows to fit up to the viewport with ellipsis fallback), uniform 16 px leading icon slots, consistent 38 px (desktop) / 44 px (phone) item heights, and `role="menu"` / `role="menuitem"` with `ArrowUp`/`ArrowDown`/`Home`/`End`/`Escape` keyboard navigation. Destructive or disruptive actions (Revoke MCP token, Restore entry version, Restore snapshot / Undo last sync, closing a live terminal session, stopping tunnels with active connections) require confirmation via `#confirm-dialog`.
- **Empty states:** empty Connections, Identities, Snippets, search no-matches, Vault snapshots, and Terminal picker all display clear empty-state guidance with direct actions (`Add a connection`, `New identity`, `New snippet`, `Clear search`).
- **Terminal page:** empty state with `Local shell`, `Open connection…` (palette), and recent connections when no session is open; single-row header with inline session tabs when multiple sessions are open; fixed-height suggestion row footer (which also hosts the mint `Fill password` chip, `Ctrl+Shift+P`, at opt-in sudo prompts without changing footer height). When the terminal area is at least 900 px wide (desktop and landscape tablets), users can split into two side-by-side panes via the toolbar **Split** button, a tab's context menu (**Open to the right**), or dragging a tab to the right half; each pane has its own tab strip and reconnect/close controls, separated by a draggable divider (ratio saved locally per device). The active pane has a `--mint` outline and receives all keyboard input, suggestions, snippets, sudo password fill, Files, and Quick Open snippet inserts (`Ctrl+Alt+←`/`→` or clicking switches panes). Shrinking below 900 px falls back to tabs without closing sessions.
- **Vault history disclosure:** each sync commit row includes a `"Show changes"` disclosure grouping named changes under Added, Restored from trash, Changed (field labels only, never values), Moved to trash, and Deleted, showing up to 10 items per group with a `"+N more"` expand control.
- **OpenSSH config import preview (`#ssh-import-dialog`):** modal using `.editor-dialog` with sticky footer, source bar (default `~/.ssh/config` on desktop, Choose file…, Paste text), unsupported-option warning banner, and full-row `<label>` checkbox preview items showing canonical key paths and `"Already in vault"` / `"Jump target"` `.state-pill` badges.
- **Key generation & server key install:** Identity editor adds a `"Generate key"` action and a `.public-key-box` displaying the SHA256 fingerprint and read-only public key with Copy; `#install-key-dialog` installs a key into `~/.ssh/authorized_keys` and verifies key-only sign-in before offering post-install identity choices.
- **Update indicator:** when a newer stable GitHub Release is available, `#workspace-settings` shows an 8 px `--mint` dot (`.icon-button.has-update::after`) and **Workspace settings → About** displays a quiet `.update-notice` with a `"View release"` link.

## Do's and Don'ts

- Do keep one accent; mint means "the thing to press", "where you are", or "running".
- Do keep dialogs structured with sticky footers or left-nav sections so actions stay reachable on 780 px screens.
- Don't style form controls ad hoc; every input and select uses the `input` component (`.field-input` outside `<form>`).
- Don't add new hex values or radii outside the tokens (keep `src/style.css` under 30 distinct hex values).
- Don't repeat the same navigation target or trash button in several places on one screen.
