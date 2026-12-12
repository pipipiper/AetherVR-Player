"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const { startServer } = require(path.join(root, "server.js"));

function functionSource(name) {
  const start = html.search(new RegExp(`(?:async\\s+)?function ${name}\\s*\\(`));
  assert.ok(start !== -1, `missing function ${name}`);
  // Match balanced parameter parens first so destructured `{ a, b }` params are skipped
  const parenStart = html.indexOf("(", start);
  let pDepth = 0;
  let open = -1;
  for (let i = parenStart; i < html.length; i += 1) {
    if (html[i] === "(") pDepth += 1;
    else if (html[i] === ")") {
      pDepth -= 1;
      if (pDepth === 0) {
        open = html.indexOf("{", i);
        break;
      }
    }
  }
  assert.ok(open !== -1, `missing body for ${name}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inRegex = false;
  let inRegexClass = false;
  let escaped = false;
  for (let i = open; i < html.length; i += 1) {
    const ch = html[i];
    if (escaped) { escaped = false; continue; }
    if (ch === "\\") { escaped = true; continue; }
    if (inRegex) {
      if (ch === "[") inRegexClass = true;
      else if (ch === "]") inRegexClass = false;
      else if (!inRegexClass && ch === "/") inRegex = false;
      continue;
    }
    if (!inDouble && !inTemplate && ch === "'") { inSingle = !inSingle; continue; }
    if (!inSingle && !inTemplate && ch === '"') { inDouble = !inDouble; continue; }
    if (!inSingle && !inDouble && ch === "`") { inTemplate = !inTemplate; continue; }
    if (inSingle || inDouble || inTemplate) continue;
    if (ch === "/") {
      const next = html[i + 1];
      if (next === "/") { const nl = html.indexOf("\n", i); i = nl === -1 ? html.length : nl; continue; }
      if (next === "*") { const end = html.indexOf("*/", i + 2); i = end === -1 ? html.length : end + 1; continue; }
      // Heuristic for regex literal vs division
      const prev = html.slice(Math.max(open, i - 16), i).trimEnd();
      const last = prev[prev.length - 1] || "";
      if ("(=[,!&|?:;{".includes(last) || /return$/.test(prev)) {
        inRegex = true;
        inRegexClass = false;
        continue;
      }
    }
    if (ch === "{") depth += 1;
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) return html.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function httpRequest(urlStr, { method = "GET", headers = {}, body = "" } = {}) {
  const u = new URL(urlStr);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: u.hostname,
      port: u.port,
      path: `${u.pathname}${u.search}`,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

test("proxy and WebDAV strip Authorization across cross-origin 302 redirects while preserving same-origin auth", async (t) => {
  const seenCdnAuth = [];
  const seenOriginAuth = [];

  const cdnServer = http.createServer((req, res) => {
    seenCdnAuth.push(req.headers.authorization || null);
    res.writeHead(206, {
      "Content-Type": "video/mp4",
      "Content-Range": "bytes 0-5/100",
      "Content-Length": "6",
    });
    res.end("ABCDEF");
  });
  await new Promise((resolve) => cdnServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => cdnServer.close(resolve)));

  const webdavServer = http.createServer((req, res) => {
    seenOriginAuth.push({ path: req.url, auth: req.headers.authorization || null });
    if (req.url === "/dav/same-redirect.mp4") {
      res.writeHead(302, { Location: "/dav/final-same.mp4" });
      res.end();
      return;
    }
    if (req.url === "/dav/final-same.mp4") {
      res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": "4" });
      res.end("SAME");
      return;
    }
    if (req.url === "/dav/cdn-redirect.mp4") {
      res.writeHead(302, { Location: `http://127.0.0.1:${cdnServer.address().port}/signed/file.mp4?sig=1` });
      res.end();
      return;
    }
    if (req.url === "/dav/dir/") {
      res.writeHead(302, { Location: `http://127.0.0.1:${cdnServer.address().port}/cdn-propfind` });
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => webdavServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => webdavServer.close(resolve)));

  const running = await startServer({ host: "127.0.0.1", port: 0, localFs: true });
  t.after(async () => { running.close(); });

  const base = `http://127.0.0.1:${running.port}`;
  const cred = Buffer.from("alice:secret").toString("base64");

  // 1) Cross-origin 302 from WebDAV to signed CDN must strip Authorization on CDN
  const crossRes = await httpRequest(
    `${base}/proxy?url=${encodeURIComponent(`http://127.0.0.1:${webdavServer.address().port}/dav/cdn-redirect.mp4`)}&cred=${encodeURIComponent(cred)}`,
    { headers: { Range: "bytes=0-5" } }
  );
  assert.equal(crossRes.status, 206);
  assert.equal(crossRes.body.toString("utf8"), "ABCDEF");
  assert.equal(seenOriginAuth[0].auth, `Basic ${cred}`);
  assert.equal(seenCdnAuth[0], null);

  // 2) Same-origin 302 must preserve Authorization
  const sameRes = await httpRequest(
    `${base}/proxy?url=${encodeURIComponent(`http://127.0.0.1:${webdavServer.address().port}/dav/same-redirect.mp4`)}&cred=${encodeURIComponent(cred)}`
  );
  assert.equal(sameRes.status, 200);
  assert.equal(sameRes.body.toString("utf8"), "SAME");
  assert.equal(seenOriginAuth.find((r) => r.path === "/dav/final-same.mp4").auth, `Basic ${cred}`);

  // 3) /api/webdav/list cross-origin redirect strips Authorization too
  seenCdnAuth.length = 0;
  await httpRequest(`${base}/api/webdav/list`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: `http://127.0.0.1:${webdavServer.address().port}/dav/dir/`,
      username: "alice",
      password: "secret",
    }),
  });
  assert.equal(seenCdnAuth[0], null);
});

test("server auto-retries stale half-closed keep-alive sockets on WebDAV PROPFIND, op, and /proxy", async (t) => {
  let reqCounter = 0;
  let sawKeepAliveSocketReuse = false;
  const upstreamSockets = new Set();

  const upstream = http.createServer((req, res) => {
    reqCounter += 1;
    const sock = req.socket;
    if (!upstreamSockets.has(sock)) {
      upstreamSockets.add(sock);
    } else {
      sawKeepAliveSocketReuse = true;
      // Simulate NAT/NAS dropping idle pooled connection right when next request reuses it
      sock.destroy();
      return;
    }

    req.resume();
    req.on("end", () => {
      if (req.url === "/dav/" && req.method === "PROPFIND") {
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end('<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/</D:href></D:response></D:multistatus>');
        return;
      }
      if (req.url === "/dav/backup.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
        return;
      }
      if (req.url === "/dav/movie.mp4") {
        res.writeHead(206, {
          "Content-Type": "video/mp4",
          "Content-Range": "bytes 0-3/10",
          "Content-Length": "4",
        });
        res.end("MOOV");
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));

  const running = await startServer({ host: "127.0.0.1", port: 0, localFs: true });
  t.after(async () => { running.close(); });

  const base = `http://127.0.0.1:${running.port}`;
  const davOrigin = `http://127.0.0.1:${upstream.address().port}`;

  // Prime pooled webdav agent then hit reused socket failure on PROPFIND & op
  const firstList = await httpRequest(`${base}/api/webdav/list`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: `${davOrigin}/dav/` }),
  });
  assert.equal(firstList.status, 200);

  const secondList = await httpRequest(`${base}/api/webdav/list`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: `${davOrigin}/dav/` }),
  });
  assert.equal(secondList.status, 200);
  assert.match(secondList.body.toString("utf8"), /multistatus/);

  const opRes = await httpRequest(`${base}/api/webdav/op`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ op: "read", url: `${davOrigin}/dav/backup.json` }),
  });
  assert.equal(opRes.status, 200);
  assert.match(opRes.body.toString("utf8"), /"success":true/);

  // Prime pooled proxy agent then hit reused socket failure on Range request
  const firstProxy = await httpRequest(`${base}/proxy?url=${encodeURIComponent(`${davOrigin}/dav/movie.mp4`)}`);
  assert.equal(firstProxy.status, 206);
  const secondProxy = await httpRequest(`${base}/proxy?url=${encodeURIComponent(`${davOrigin}/dav/movie.mp4`)}`);
  assert.equal(secondProxy.status, 206);
  assert.equal(secondProxy.body.toString("utf8"), "MOOV");
  assert.equal(sawKeepAliveSocketReuse, true);
  assert.ok(reqCounter >= 6);
});

test("VR Top-Bottom 360/180 stereo detection and zero-copy GPU UV mapping work accurately", () => {
  const mkVec = () => {
    const v = { x: 0, y: 0, set(nx, ny) { v.x = nx; v.y = ny; } };
    return v;
  };
  const videoTex = {
    repeat: mkVec(),
    offset: mkVec(),
    needsUpdate: false,
  };
  const sphereObj = {
    geometry: { dispose() {} },
    material: { map: videoTex, needsUpdate: false },
  };
  const ctx = {
    defaultVrProjection: "vr360",
    activeVrProjection: "vr360",
    isSbsVideo: false,
    isTbVideo: false,
    sbsOverride: "auto",
    sbsMode: "left",
    sbsTextureCleanup: null,
    videoTexture: videoTex,
    videoPlayer: { videoWidth: 7680, videoHeight: 7680 },
    sphere: sphereObj,
    localStorage: { setItem() {} },
    syncProjectionControls() {},
    createVRProjectionGeometry: (p) => ({ projection: p, dispose() {} }),
    createSBSTexture: (_v, mode) => ({ texture: { isCanvas: true, mode, dispose() {} }, dispose() {} }),
  };
  vm.createContext(ctx);
  vm.runInContext([
    functionSource("detectStereoFormat"),
    functionSource("applyAutoVrProjection"),
    functionSource("effectiveSbsMode"),
    functionSource("applySphereTexture"),
  ].join("\n"), ctx);

  // Square 8K VR (7680x7680 DSVR-style) detects as 'tb' -> effective 'top' & vr360 projection
  assert.equal(ctx.detectStereoFormat({ videoWidth: 7680, videoHeight: 7680 }, "[DSVR-2029-C-8K] 360°VR.mp4"), "tb");
  assert.equal(ctx.detectStereoFormat({ videoWidth: 3840, videoHeight: 1920 }, "Sample_TB_360.mp4"), "tb");
  assert.equal(ctx.detectStereoFormat({ videoWidth: 3840, videoHeight: 1920 }, "Sample_SBS_180.mp4"), "sbs");

  ctx.isTbVideo = true;
  assert.equal(ctx.effectiveSbsMode(), "top");
  assert.equal(ctx.applyAutoVrProjection("Demo 180°.mp4", false), "vr180");
  assert.equal(ctx.applyAutoVrProjection("[DSVR-2029-C-8K].mp4", true), "vr360");

  ctx.applySphereTexture("top");
  assert.equal(sphereObj.material.map, videoTex);
  assert.deepEqual([videoTex.repeat.x, videoTex.repeat.y, videoTex.offset.x, videoTex.offset.y], [1, 0.5, 0, 0.5]);

  ctx.applySphereTexture("bottom");
  assert.deepEqual([videoTex.repeat.x, videoTex.repeat.y, videoTex.offset.x, videoTex.offset.y], [1, 0.5, 0, 0]);

  ctx.applySphereTexture("left");
  assert.deepEqual([videoTex.repeat.x, videoTex.repeat.y, videoTex.offset.x, videoTex.offset.y], [0.5, 1, 0, 0]);

  ctx.applySphereTexture("right");
  assert.deepEqual([videoTex.repeat.x, videoTex.repeat.y, videoTex.offset.x, videoTex.offset.y], [0.5, 1, 0.5, 0]);

  ctx.applySphereTexture(null);
  assert.deepEqual([videoTex.repeat.x, videoTex.repeat.y, videoTex.offset.x, videoTex.offset.y], [1, 1, 0, 0]);
});

test("multi-encoding subtitle decoder, ASS converter, and VR subtitle overlay behave accurately", () => {
  const overlay = {
    textContent: "",
    classes: new Set(),
    classList: {
      add(c) { overlay.classes.add(c); },
      remove(c) { overlay.classes.delete(c); },
    },
  };
  const track = {
    mode: "showing",
    activeCues: [{ text: "<i>你好世界</i>" }, { text: "Second line" }],
  };
  const ctx = {
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    isVrMode: true,
    vrSubtitleOverlay: overlay,
    videoPlayer: { textTracks: [track] },
    document: { getElementById: () => overlay },
  };
  vm.createContext(ctx);
  vm.runInContext([
    functionSource("srtToVtt"),
    functionSource("formatAssTimestamp"),
    functionSource("assToVtt"),
    functionSource("decodeSubtitleBytes"),
    functionSource("subtitleTextToVtt"),
    functionSource("syncVrSubtitleOverlay"),
  ].join("\n"), ctx);

  // UTF-16LE BOM decode
  const utf16Text = "1\n00:00:01,000 --> 00:00:03,000\n中文字幕\n";
  const utf16Buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Text, "utf16le")]);
  assert.equal(ctx.decodeSubtitleBytes(utf16Buf.buffer.slice(utf16Buf.byteOffset, utf16Buf.byteOffset + utf16Buf.byteLength)), utf16Text);

  // Non-UTF-8 GBK/GB18030 CJK fallback decode without replacement char
  // "测试" in GBK is 0xB2 0xE2 0xCA 0xD4
  const gbkBytes = Buffer.from([0xb2, 0xe2, 0xca, 0xd4]);
  const decodedGbk = ctx.decodeSubtitleBytes(gbkBytes.buffer.slice(gbkBytes.byteOffset, gbkBytes.byteOffset + gbkBytes.byteLength));
  assert.equal(decodedGbk, "测试");
  assert.equal(decodedGbk.includes("\uFFFD"), false);

  // ASS conversion strips style overrides and maps \N
  const ass = "[Script Info]\nTitle: Demo\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:01:02.50,0:01:05.75,Default,,0,0,0,,{\\an8}第一行\\N第二行\n";
  const vtt = ctx.subtitleTextToVtt(ass, "demo.ass");
  assert.match(vtt, /^WEBVTT/);
  assert.match(vtt, /00:01:02\.500 --> 00:01:05\.750\n第一行\n第二行/);

  // VR subtitle overlay shows only in VR mode
  ctx.syncVrSubtitleOverlay();
  assert.equal(overlay.classes.has("active"), true);
  assert.equal(overlay.textContent, "你好世界\nSecond line");

  ctx.isVrMode = false;
  ctx.syncVrSubtitleOverlay();
  assert.equal(overlay.classes.has("active"), false);
  assert.equal(overlay.textContent, "");
});

test("connectWebdavSource issues single directory fetch and 45s cloudDirCache TTL expires stale entries", async () => {
  let fetchCount = 0;
  let now = 100000;
  const ctx = {
    Date: { now: () => now },
    Map,
    URL,
    currentCloudSource: null,
    currentWebdavPath: "/",
    editingWebdavId: null,
    openCloudBrowserCalls: [],
    rememberWebdavServer: ({ name, url }) => ({ id: "srv-1", name, url }),
    hostnameOfUrl: () => "nas.local",
    closeConnectSourceModal() {},
    openCloudBrowser(opts) { ctx.openCloudBrowserCalls.push(opts || null); },
    fetchWebdavDirectory: async () => { fetchCount += 1; },
    showSpatialToast() {},
  };
  vm.createContext(ctx);
  vm.runInContext([
    "const cloudDirCache = new Map();",
    "const CLOUD_DIR_CACHE_TTL_MS = 45 * 1000;",
    "const CLOUD_DIR_CACHE_MAX = 128;",
    functionSource("readCloudDirCache"),
    functionSource("writeCloudDirCache"),
    functionSource("cloudDirCacheKey"),
    functionSource("connectWebdavSource"),
  ].join("\n"), ctx);

  await ctx.connectWebdavSource({ name: "NAS", url: "http://nas.local/dav", user: "u", pass: "p" });
  assert.equal(ctx.openCloudBrowserCalls.length, 1);
  assert.equal(Boolean(ctx.openCloudBrowserCalls[0] && ctx.openCloudBrowserCalls[0].skipLoad), true);
  assert.equal(fetchCount, 1);

  const key = ctx.cloudDirCacheKey("webdav", "/");
  ctx.writeCloudDirCache(key, { items: [{ name: "a.mp4" }] });
  assert.ok(ctx.readCloudDirCache(key));
  now += 46 * 1000;
  assert.equal(ctx.readCloudDirCache(key), null);
});

test("macOS desktop disables Keychain OSCrypt/safeStorage and uses AES-256-GCM local vault", () => {
  const electronMain = fs.readFileSync(path.join(root, "electron", "main.cjs"), "utf8");
  assert.match(electronMain, /app\.commandLine\.appendSwitch\('use-mock-keychain'\)/);
  assert.match(electronMain, /app\.commandLine\.appendSwitch\('password-store',\s*'basic'\)/);
  assert.match(electronMain, /process\.platform !== 'darwin' && safeStorage\.isEncryptionAvailable\(\)/);
  assert.match(electronMain, /aes-256-gcm/);
  assert.match(electronMain, /version:\s*2/);
  assert.match(electronMain, /cachedCredentialsSerialized/);
});

test("server /api/webdav/list automatically backs off and retries on HTTP 429", async (t) => {
  let attempts = 0;
  const upstream = http.createServer((req, res) => {
    attempts += 1;
    req.resume();
    req.on("end", () => {
      if (attempts === 1) {
        res.writeHead(429, { "Retry-After": "1", "Content-Type": "text/plain" });
        res.end("Too Many Requests");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/xml" });
      res.end('<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/</D:href></D:response></D:multistatus>');
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));

  const running = await startServer({ host: "127.0.0.1", port: 0, localFs: true });
  t.after(async () => { running.close(); });

  const resp = await httpRequest(`http://127.0.0.1:${running.port}/api/webdav/list`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: `http://127.0.0.1:${upstream.address().port}/dav/` }),
  });
  assert.equal(attempts, 2);
  assert.equal(resp.status, 200);
  assert.match(resp.body.toString("utf8"), /multistatus/);
});

test("startup neither schedules silent pwStartImagePrefetch nor writes unchanged credentials", async () => {
  // No unconditional startup image hammering against WebDAV/115
  assert.doesNotMatch(html, /setTimeout\(\(\)\s*=>\s*\{\s*pwStartImagePrefetch\(\);\s*\}/);

  let writeCalls = 0;
  const storage = new Map([
    ["aethervr-webdav-servers", JSON.stringify([{ id: "550e8400-e29b-41d4-a716-446655440000", url: "http://nas/dav", user: "u" }])],
    ["aethervr-smb-servers", JSON.stringify([])],
  ]);
  const ctx = {
    isDesktopApp: true,
    WEBDAV_CFG_KEY: "aethervr-webdav-cfg",
    WEBDAV_SERVERS_KEY: "aethervr-webdav-servers",
    SMB_SERVERS_KEY: "aethervr-smb-servers",
    SECURE_CREDENTIALS_KEY: "aethervr-source-credentials-v1",
    secureCredentials: {},
    sourceCredentialsMigrated: false,
    window: {
      vrDesktop: {
        readCredentials: async () => ({ "550e8400-e29b-41d4-a716-446655440000": "secret" }),
        writeCredentials: async () => { writeCalls += 1; return { ok: true }; },
      },
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    loadSavedWebdavConfig() {},
    renderCloudSourceSelect() {},
    showSpatialToast() {},
  };
  vm.createContext(ctx);
  vm.runInContext([
    functionSource("normalizeSourceRecord"),
    functionSource("publicSourceRecord"),
    functionSource("getWebdavServers"),
    functionSource("persistSourceCredentials"),
    functionSource("stripPlaintextSourcePasswords"),
    functionSource("hydrateSourceCredentials"),
  ].join("\n"), ctx);

  await ctx.hydrateSourceCredentials();
  assert.equal(writeCalls, 0);
  assert.equal(ctx.secureCredentials["550e8400-e29b-41d4-a716-446655440000"], "secret");
});

test("empty-state icon CSS uses direct-child selectors and buttons define disabled states", () => {
  assert.match(html, /\.cb-empty > i\s*\{/);
  assert.doesNotMatch(html, /\.cb-empty\s+i\s*\{/);
  assert.match(html, /\.history-empty > i\s*\{/);
  assert.doesNotMatch(html, /\.history-empty\s+i\s*\{/);
  assert.match(html, /\.poster-scan-status > i\s*\{/);
  assert.match(html, /\.pl-modal-btn:disabled/);
  assert.match(html, /\.bookmark-chips-row\s*\{/);
});

test("server /api/webdav/list does not retry bare HTTP 429 without Retry-After header", async (t) => {
  let attempts = 0;
  const upstream = http.createServer((req, res) => {
    attempts += 1;
    req.resume();
    req.on("end", () => {
      res.writeHead(429, { "Content-Length": "0" });
      res.end();
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));

  const running = await startServer({ host: "127.0.0.1", port: 0, localFs: true });
  t.after(async () => { running.close(); });

  const resp = await httpRequest(`http://127.0.0.1:${running.port}/api/webdav/list`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: `http://127.0.0.1:${upstream.address().port}/dav/` }),
  });
  assert.equal(attempts, 1);
  assert.equal(resp.status, 429);
});

test("fetchWebdavDirectory skips empty-password PROPFIND when username exists and prompts to edit auth", async () => {
  let fetchCalls = 0;
  let editCalls = 0;
  let retryBound = null;
  const listEl = {
    innerHTML: "",
    querySelector: (sel) => sel === "[data-cloud-edit-auth]" ? { addEventListener(_evt, fn) { retryBound = fn; } } : null,
  };
  const ctx = {
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    currentCloudSource: { kind: "webdav", id: "srv-1", url: "https://nas.local/dav/", user: "gy", pass: "" },
    currentWebdavPath: "/",
    cloudBrowserPathText: { textContent: "" },
    cloudBrowserFileList: listEl,
    activeWebdavDirCtrl: null,
    cloudDirReqSeq: 0,
    cloudDirInFlight: 0,
    restoreCloudSort() {},
    safeDecode: (s) => s,
    cloudDirCacheKey: (k, p) => `${k}:${p}`,
    cbEditSource() { editCalls += 1; },
    fetch: async () => { fetchCalls += 1; throw new Error("should not call"); },
  };
  vm.createContext(ctx);
  vm.runInContext(functionSource("fetchWebdavDirectory"), ctx);

  await ctx.fetchWebdavDirectory("/115/");
  assert.equal(fetchCalls, 0);
  assert.match(listEl.innerHTML, /class="cb-empty is-error"/);
  assert.match(listEl.innerHTML, /data-cloud-edit-auth/);
  assert.equal(typeof retryBound, "function");
  retryBound();
  assert.equal(editCalls, 1);
});

test("renderHomeDashboard renders Bento server cards sorted by recency and resolves hydrated credentials on click", () => {
  const appended = [];
  const srvSection = { style: { display: "" } };
  const srvList = {
    innerHTML: "",
    appendChild(node) { appended.push(node); },
  };
  const contSection = { style: { display: "" } };
  const contGrid = { innerHTML: "", appendChild() {} };

  let passHydrated = "";
  let clickedSource = null;
  let navigatedTo = null;
  const ctx = {
    URL,
    backendAvailable: true,
    currentCloudSource: null,
    currentWebdavPath: "",
    currentSmbPath: "",
    escapeHtml: (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
    hostnameOfUrl: (u) => new URL(u).hostname,
    getPlaybackHistory: () => [],
    getWebdavServers: () => [
      { id: "wd-1", name: "openlist", url: "https://example.com:19766/dav/115/", user: "gy", pass: passHydrated, lastUsedAt: 100 },
    ],
    getSmbServers: () => [
      { id: "smb-1", name: "客厅 NAS", host: "192.168.1.20", share: "VR", user: "nas", pass: "secret", lastUsedAt: 200 },
    ],
    switchWorkspaceNav: (nav) => { navigatedTo = nav; },
    document: {
      getElementById: (id) => ({
        homeContinueSection: contSection,
        homeContinueGrid: contGrid,
        homeSavedServersSection: srvSection,
        homeSavedServersList: srvList,
      }[id] || null),
      createElement: () => {
        const listeners = {};
        return {
          type: "",
          className: "",
          title: "",
          innerHTML: "",
          addEventListener(evt, fn) { listeners[evt] = fn; },
          click() { if (listeners.click) listeners.click(); },
        };
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext([
    functionSource("formatSavedServerSub"),
    functionSource("renderHomeDashboard"),
  ].join("\n"), ctx);

  assert.equal(
    ctx.formatSavedServerSub({ kind: "webdav", url: "https://example.com:19766/dav/115/", user: "gy" }),
    "example.com:19766/dav/115 · gy",
  );
  assert.equal(
    ctx.formatSavedServerSub({ kind: "smb", host: "192.168.1.20", share: "/VR/", user: "nas" }),
    "192.168.1.20/VR · nas",
  );

  ctx.renderHomeDashboard();
  assert.equal(srvSection.style.display, "");
  assert.equal(appended.length, 2);
  // Most recently used source (SMB, lastUsedAt: 200) comes first
  assert.match(appended[0].className, /\bhome-server-card\b/);
  assert.match(appended[0].className, /\bis-smb\b/);
  assert.match(appended[0].innerHTML, /客厅 NAS/);
  assert.match(appended[0].innerHTML, />SMB</);
  assert.match(appended[0].innerHTML, /192\.168\.1\.20\/VR · nas/);

  assert.equal(appended[1].className, "home-server-card");
  assert.match(appended[1].innerHTML, /openlist/);
  assert.match(appended[1].innerHTML, />WebDAV</);
  assert.match(appended[1].innerHTML, /example\.com:19766\/dav\/115 · gy/);

  // Clicking resolves fresh hydrated credentials from getWebdavServers()
  passHydrated = "fresh-pass";
  appended[1].click();
  clickedSource = ctx.currentCloudSource;
  assert.equal(clickedSource.kind, "webdav");
  assert.equal(clickedSource.pass, "fresh-pass");
  assert.equal(ctx.currentWebdavPath, "/");
  assert.equal(navigatedTo, "cloud");
});
