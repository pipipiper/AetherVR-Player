const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const electronMain = fs.readFileSync(path.join(root, "electron/main.cjs"), "utf8");

function countMatches(re) {
  return (html.match(re) || []).length;
}

function functionSource(name) {
  const start = html.search(new RegExp(`function ${name}\\s*\\(`));
  assert.ok(start !== -1, `missing function ${name}`);
  const open = html.indexOf("{", start);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  for (let i = open; i < html.length; i += 1) {
    const ch = html[i];
    if (escaped) { escaped = false; continue; }
    if (ch === "\\") { escaped = true; continue; }
    if (!inDouble && !inTemplate && ch === "'") { inSingle = !inSingle; continue; }
    if (!inSingle && !inTemplate && ch === '"') { inDouble = !inDouble; continue; }
    if (!inSingle && !inDouble && ch === "`") { inTemplate = !inTemplate; continue; }
    if (inSingle || inDouble || inTemplate) continue;
    if (ch === "{") depth += 1;
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) return html.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

test("dual-theme design system sets dark default and supports light + system switching", () => {
  assert.match(html, /:root,\s*:root\[data-theme="dark"\]/);
  assert.match(html, /:root\[data-theme="light"\]/);
  assert.match(html, /aethervr-theme/);
  assert.match(html, /id="sidebarThemeToggle"/);
  assert.match(html, /data-theme-choice="dark"/);
  assert.match(html, /data-theme-choice="light"/);
  assert.match(html, /data-theme-choice="system"/);
  assert.match(electronMain, /backgroundColor:\s*'#090d16'/);

  // Playback mode always uses dark spatial glass variables
  assert.match(html, /body\.has-video\s*\{[\s\S]*background:\s*#000/);

  const ctx = { window: { matchMedia: () => ({ matches: true }) } };
  vm.createContext(ctx);
  vm.runInContext(functionSource("resolveEffectiveTheme"), ctx);
  assert.equal(ctx.resolveEffectiveTheme("dark"), "dark");
  assert.equal(ctx.resolveEffectiveTheme("light"), "light");
  assert.equal(ctx.resolveEffectiveTheme("system"), "light");
});

test("desktop sidebar workbench exposes all 5 top-level entries and 4 library sub-tabs", () => {
  assert.match(html, /<aside class="app-sidebar" id="appSidebar"/);
  for (const id of ["navHome", "navPoster", "navCloud", "navLibrary", "navSettings"]) {
    assert.equal(countMatches(new RegExp(`id="${id}"`, "g")), 1, `${id} must exist exactly once`);
  }
  assert.match(html, /id="libraryWorkspaceHeader"/);
  for (const sub of ["playlists", "favs", "history", "bookmarks"]) {
    assert.equal(countMatches(new RegExp(`data-lib-sub="${sub}"`, "g")), 1, `library sub-tab ${sub} must exist once`);
  }
  assert.match(html, /markBackendRequired\('navPoster',\s*backendAvailable/);
  assert.match(html, /markBackendRequired\('navCloud',\s*backendAvailable/);
});

test("dual-state docking reuses single DOM nodes without duplicating core panels", () => {
  for (const id of ["playlistPanel", "historyModalMask", "bookmarkManagerMask", "backupModalMask", "posterWallMask"]) {
    assert.equal(countMatches(new RegExp(`id="${id}"`, "g")), 1, `#${id} must appear strictly once`);
  }
  assert.match(html, /\.playlist-panel\.docked-workspace\s*\{/);
  assert.match(html, /\.pl-modal-mask\.docked-workspace\s*\{/);
  assert.match(html, /function switchWorkspaceNav\(nav,\s*sub\)/);
  assert.match(html, /function enterPlaybackStage\(\)/);
  assert.match(html, /function returnFromPlayback\(origin\)/);
  assert.match(html, /function undockAllWorkspaces\(\)/);
  // Poster wall folder picker keeps floating drawer semantics rather than docked-workspace
  assert.match(functionSource("pwOpenFolderPicker"), /playlistPanel\.classList\.remove\('docked-workspace'\)/);
  assert.match(functionSource("isPlaybackShortcutAllowed"), /\.pl-modal-mask\.active:not\(\.docked-workspace\)/);
});

test("home dashboard and settings workspace render dynamic state", () => {
  assert.match(html, /id="homeContinueSection"/);
  assert.match(html, /id="homeContinueGrid"/);
  assert.match(html, /id="homeSavedServersSection"/);
  assert.match(html, /id="homeSavedServersList"/);
  assert.match(html, /id="settingsWorkspacePane"/);
  assert.match(html, /id="settingsProj360"/);
  assert.match(html, /id="settingsProj180"/);
  assert.match(html, /id="settingsOpenSourcesBtn"/);
  assert.match(html, /id="settingsLibDirText"/);
  assert.match(html, /function renderHomeDashboard\(\)/);
  assert.match(html, /function renderSettingsSummary\(\)/);
});

test("upgraded VR format popover and playback cloud drawer are wired", () => {
  assert.match(html, /id="vrFormatBtn"/);
  assert.match(html, /id="vrFormatLabel"/);
  assert.match(html, /id="playerCloudBtn"/);
  for (const mode of ["auto", "mono", "left", "right", "split"]) {
    assert.match(html, new RegExp(`name="sbsMode"\\s+value="${mode}"`));
  }
  const ctx = { sbsOverride: "auto", sbsMode: "left", isSbsVideo: false };
  vm.createContext(ctx);
  vm.runInContext(functionSource("effectiveSbsMode"), ctx);
  assert.equal(ctx.effectiveSbsMode(), null);
  ctx.isSbsVideo = true;
  assert.equal(ctx.effectiveSbsMode(), "left");
  ctx.sbsOverride = "mono";
  assert.equal(ctx.effectiveSbsMode(), null);
  ctx.sbsOverride = "right";
  assert.equal(ctx.effectiveSbsMode(), "right");
  ctx.isSbsVideo = false;
  ctx.sbsOverride = "split";
  assert.equal(ctx.effectiveSbsMode(), "split");
});
