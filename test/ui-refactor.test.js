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
  const start = html.search(new RegExp(`(?:async\\s+)?function ${name}\\s*\\(`));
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

test("WebDAV filters out non-ASCII/Chinese self-entries and decodes path bar text", () => {
  const renderedItems = [];
  const makeEl = () => ({
    className: "",
    dataset: {},
    innerHTML: "",
    classList: { add() {} },
    addEventListener() {},
  });
  const ctx = {
    webdavLastItems: null,
    webdavLastBase: null,
    cloudBrowserFileList: {
      innerHTML: "",
      appendChild(el) { renderedItems.push(el); },
    },
    cloudBrowserPathText: { textContent: "" },
    cloudPlayingKey: "",
    sortCloudEntries() {},
    updatePanelAzBar() {},
    panelAzPass() { return true; },
    escapeHtml: (s) => String(s),
    formatFileSize: (n) => String(n),
    cloudActionButtons: () => "",
    bindCloudActions() {},
    document: { createElement: makeEl },
  };
  vm.createContext(ctx);
  vm.runInContext([
    functionSource("safeDecode"),
    functionSource("normalizeWebdavHrefPath"),
    functionSource("isWebdavSelfEntry"),
    functionSource("renderWebdavItems"),
  ].join("\n"), ctx);

  const baseUrlObj = new URL("http://127.0.0.1:5244/dav/115/%E4%BA%91%E4%B8%8B%E8%BD%BD/");
  assert.equal(ctx.isWebdavSelfEntry("/dav/115/云下载/", baseUrlObj), true);
  assert.equal(ctx.isWebdavSelfEntry("http://127.0.0.1:5244/dav/115/%E4%BA%91%E4%B8%8B%E8%BD%BD/", baseUrlObj), true);
  assert.equal(ctx.isWebdavSelfEntry("/dav/115/云下载/云下载/", baseUrlObj), false);

  ctx.renderWebdavItems([
    { href: "/dav/115/云下载/", name: "云下载", isDir: true, size: 0 },
    { href: "/dav/115/云下载/3dsvr-1921/", name: "3dsvr-1921", isDir: true, size: 0 },
    { href: "/dav/115/云下载/云下载/", name: "云下载", isDir: true, size: 0 },
  ], baseUrlObj);

  assert.equal(ctx.cloudBrowserPathText.textContent, "/dav/115/云下载/");
  assert.deepEqual(
    renderedItems.map((el) => el.dataset.cloudKey),
    ["/dav/115/云下载/3dsvr-1921/", "/dav/115/云下载/云下载/"]
  );
  assert.match(functionSource("pwSetPathLabel"), /safeDecode\(pwPathLabel\(path\)\)/);
  assert.match(functionSource("pwRenderPickerPanel"), /!isWebdavSelfEntry\(it\.href,\s*baseObj\)/);
  assert.match(functionSource("pwScan"), /!isWebdavSelfEntry\(it\.href,\s*baseObj\)/);
});

test("setVRProjection keeps inward normals and forward gaze centered for 180° and 360°", () => {
  const THREE = require(path.join(root, "vendor/three.min.js"));
  const ctx = {
    THREE,
    defaultVrProjection: "vr360",
    sphere: null,
    localStorage: { setItem() {} },
    syncProjectionControls() {},
  };
  vm.createContext(ctx);
  vm.runInContext([
    functionSource("createVRProjectionGeometry"),
    functionSource("setVRProjection"),
  ].join("\n"), ctx);

  ctx.sphere = new THREE.Mesh(ctx.createVRProjectionGeometry("vr360"), new THREE.MeshBasicMaterial());
  const gazeHitUV = (dir = [0, 0, -1]) => {
    ctx.sphere.updateMatrixWorld(true);
    const vec = new THREE.Vector3(...dir).normalize();
    const ray = new THREE.Raycaster(new THREE.Vector3(0, 0, 0), vec);
    const hits = ray.intersectObject(ctx.sphere);
    return hits[0] ? hits[0].uv : null;
  };

  const uv360Init = gazeHitUV();
  assert.ok(uv360Init, "initial vr360 geometry must face inward along -Z");
  assert.ok(Math.abs(uv360Init.x - 0.75) < 1e-6);

  ctx.setVRProjection("vr180");
  const uv180 = gazeHitUV([0, 0, -1]);
  assert.ok(uv180, "switching to vr180 must keep inward normals and face forward -Z");
  assert.ok(Math.abs(uv180.x - 0.5) < 1e-6);
  const uv180FrontLeft = gazeHitUV([-1, 0, -1]);
  const uv180FrontRight = gazeHitUV([1, 0, -1]);
  assert.ok(uv180FrontLeft && Math.abs(uv180FrontLeft.x - 0.25) < 1e-6);
  assert.ok(uv180FrontRight && Math.abs(uv180FrontRight.x - 0.75) < 1e-6);

  // 后半球应无缝复刻前半球画面（方向不镜像、无黑屏），且所有 UV 均在 [0, 1] 内确保 SBS/TB 不串眼
  const uv180Back = gazeHitUV([0, 0, 1]);
  assert.ok(uv180Back, "vr180 back hemisphere (+Z) must replicate front view without black gap");
  assert.ok(Math.abs(uv180Back.x - 0.5) < 1e-6);
  const uv180BackLeft = gazeHitUV([1, 0, 1]);
  const uv180BackRight = gazeHitUV([-1, 0, 1]);
  assert.ok(uv180BackLeft && Math.abs(uv180BackLeft.x - 0.25) < 1e-6);
  assert.ok(uv180BackRight && Math.abs(uv180BackRight.x - 0.75) < 1e-6);
  const uvAttr180 = ctx.sphere.geometry.attributes.uv;
  for (let i = 0; i < uvAttr180.count; i += 1) {
    const u = uvAttr180.getX(i);
    const v = uvAttr180.getY(i);
    assert.ok(v >= 0 && v <= 1, `vr180 V out of [0,1]: ${v}`);
    if (v > 0 && v < 1) {
      assert.ok(u >= 0 && u <= 1, `vr180 U out of [0,1] at v=${v}: ${u}`);
    }
  }

  ctx.setVRProjection("vr360");
  const uv360Back = gazeHitUV();
  assert.ok(uv360Back, "switching back to vr360 must stay inward and renderable");
  assert.ok(Math.abs(uv360Back.x - 0.75) < 1e-6);
});

test("poster wall image prefetch abort cancels in-flight fetches without marking failures", async () => {
  const markedFails = [];
  const abortClicks = [];
  const statusTextEl = { textContent: "" };
  const abortBtnEl = {
    style: {},
    disabled: false,
    addEventListener(_evt, fn) { abortClicks.push(fn); },
  };
  const statusEl = { style: {} };

  const ctx = {
    AbortController,
    Set,
    Promise,
    Array,
    setTimeout,
    clearTimeout,
    backendAvailable: true,
    posterImageJob: null,
    posterImageUserAborted: false,
    posterWallSources: () => [{ id: "src-1", kind: "webdav", url: "http://127.0.0.1:5244/dav/" }],
    pwLoadSource: () => ({ movies: [{ posterUrl: "http://127.0.0.1:5244/dav/a.jpg", thumbs: [] }] }),
    pwReviveUrl: (u) => u,
    pwEnsureSnapshotMounts: async () => {},
    pwLoadImageFails: () => ({}),
    pwShouldSkipImageFail: () => false,
    pwImageFailKey: (u) => u,
    pwMarkImageFailure: (u, s) => markedFails.push([u, s]),
    pwClearImageFailure: () => {},
    backendUrl: (p) => "/" + p,
    document: {
      getElementById: (id) => {
        if (id === "posterImageStatus") return statusEl;
        if (id === "posterImageStatusText") return statusTextEl;
        if (id === "posterImageAbortBtn") return abortBtnEl;
        return null;
      },
    },
    fetch: (url, opts) => {
      if (url === "/api/imgcache/status") {
        return Promise.resolve({ ok: true, json: async () => ({ cached: [false] }) });
      }
      return new Promise((_resolve, reject) => {
        if (opts && opts.signal) {
          if (opts.signal.aborted) { reject(new Error("aborted")); return; }
          opts.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }
      });
    },
  };
  vm.createContext(ctx);
  vm.runInContext([
    functionSource("pwRenderImageStatus"),
    "const posterImageAbortBtn = document.getElementById('posterImageAbortBtn');",
    "posterImageAbortBtn.addEventListener('click', () => { if (!posterImageJob) return; const job = posterImageJob; posterImageUserAborted = true; job.aborted = true; job.running = false; job.finished = true; if (job.controller) { try { job.controller.abort(); } catch {} } pwRenderImageStatus(); });",
    functionSource("pwStartImagePrefetch"),
  ].join("\n"), ctx);

  // Also ensure the exact click handler in index.html wires abort cleanly
  assert.match(html, /job\.controller\.abort\(\)/);
  assert.match(html, /signal:\s*reqCtrl\.signal/);
  assert.match(html, /posterImageUserAborted\s*=\s*false;/);

  const runPromise = ctx.pwStartImagePrefetch();
  for (let i = 0; i < 40 && !ctx.posterImageJob; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(ctx.posterImageJob && ctx.posterImageJob.running, "prefetch job should be running");
  abortClicks[0]();
  await runPromise;

  assert.equal(ctx.posterImageUserAborted, true);
  assert.equal(ctx.posterImageJob.aborted, true);
  assert.equal(ctx.posterImageJob.running, false);
  assert.deepEqual(markedFails, []);
});
