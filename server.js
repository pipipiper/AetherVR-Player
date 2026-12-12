#!/usr/bin/env node
/* Zero-dependency static server for the local VR player.
 * Forwards --host / --port (and --host=.. / --port=..) CLI args. */
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const dns = require("dns").promises;
const net = require("net");
const crypto = require("crypto");

const args = process.argv.slice(2);
// 与 package.json 保持一致的版本号，供首页/能力接口读取
let APP_VERSION = "0.0.0";
try { APP_VERSION = require("./package.json").version || APP_VERSION; } catch { /* 单文件部署时无 package.json */ }
function arg(name, fallback) {
  const i = args.findIndex((a) => a === `--${name}` || a === name);
  // 值以 '-' 开头说明是下一个开关（如 `--port --local-fs`），不能当作参数值
  if (i !== -1 && args[i + 1] && !args[i + 1].startsWith("-")) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.split("=")[1];
  return fallback;
}

// ── 图片磁盘缓存（海报墙封面加速）────────────────────────────
// SMB（/local）与 WebDAV（/proxy）的图片统一缓存到本地临时目录：
// 命中缓存直接返回，完全不再访问网络/ NAS。缓存 key 只含逻辑地址
// （路径或 URL），不含会话 token，重启后依然命中。
// 源文件变更不会自动失效——备份菜单里有「清除图片缓存」可手动刷新。
const LOCAL_IMG_CACHE_DIR = path.join(require("os").tmpdir(), "aethervr-img-cache");
const IMAGE_CACHE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif", ".avif"]);
function imageCacheFile(key, ext) {
  const hash = crypto.createHash("sha1").update(key).digest("hex");
  return path.join(LOCAL_IMG_CACHE_DIR, hash + ext);
}
async function readImageCache(key, ext) {
  try {
    const f = imageCacheFile(key, ext);
    const data = await fs.promises.readFile(f);
    const st = await fs.promises.stat(f);
    return { data, mtimeMs: st.mtimeMs };
  } catch { return null; }
}
function writeImageCache(cacheFile, buf) {
  (async () => {
    try {
      // 只缓存真正的图片：openlist 对不存在/无权限路径可能回 200 + HTML，
      // 绝不能把错误页当封面永久缓存下来
      if (!isProbablyImage(buf)) return;
      await fs.promises.mkdir(LOCAL_IMG_CACHE_DIR, { recursive: true });
      // 按用户要求全量持久化：不再限制缓存图片数量；原子写入避免并发读到半个文件
      const temp = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
      try {
        await fs.promises.writeFile(temp, buf);
        await fs.promises.rename(temp, cacheFile);
      } catch {
        try { await fs.promises.unlink(temp); } catch { /* 已清理 */ }
      }
    } catch { /* 缓存失败不影响播放 */ }
  })();
}

/// 简单魔数识别，防止 HTML/JSON 被当成图片落库
function isProbablyImage(buf) {
  if (!buf || buf.length < 12) return false;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;  // JPEG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true; // PNG
  if (buf.toString('ascii', 0, 3) === 'GIF') return true;                 // GIF
  if (buf.toString('ascii', 0, 2) === 'BM') return true;                  // BMP
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return true;
  if (buf.toString('ascii', 4, 8) === 'ftyp') return true;               // AVIF/HEIF
  return false;
}

/* 运行配置：由 startServer() 设置（CLI 在文件底部解析 argv 后调用）。
 * --local-fs（仅 Electron 桌面端传入）：开放 /local 接口，
 * 允许页面按绝对路径流式读取本机磁盘文件（带 Range，可拖动进度）。
 * 网页部署时绝不带此开关。 */
let HOST = "127.0.0.1";
let PORT = 7100;
let LOCAL_FS = false;
// /local 接口的访问令牌：--local-fs 下必校验，未显式传入时启动时随机生成
let LOCAL_TOKEN = "";
// 仅 --trust-proxy 时才信任 X-Forwarded-For（限流/会话归属按客户端 IP）
let TRUST_PROXY = false;
const VIDEO_MIME = {
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm",
  ".ogv": "video/ogg", ".ogg": "video/ogg", ".mov": "video/quicktime",
  ".mkv": "video/x-matroska", ".avi": "video/x-msvideo", ".ts": "video/mp2t",
  ".m2ts": "video/mp2t", ".flv": "video/x-flv", ".wmv": "video/x-ms-wmv",
  ".3gp": "video/3gpp",
};

// 真实视频流发送量统计：前端播放/缓冲时轮询它算当前网速，
// 不需要另外下载第二条流，避免和播放抢上游带宽导致网络错误。
const mediaThroughput = {
  bytes: 0,
  active: 0,
  lastAt: Date.now(),
};
/// 跟踪一个视频响应流的实际发送字节数（图片代理不统计）
/// 注意：必须统计 res.write 的字节，不能给源流额外挂 data 监听——
/// 那会提前把流切到 flowing 模式，pipe 之前丢失开头的媒体数据，
/// 直接导致“无法解码视频/网络错误”。
function trackMediaStream(stream, res) {
  mediaThroughput.active++;
  mediaThroughput.lastAt = Date.now();
  let finished = false;
  const originalWrite = res.write;
  res.write = function (chunk, encoding, callback) {
    try {
      if (chunk && chunk.length) {
        const len = typeof chunk === "string"
          ? Buffer.byteLength(chunk, typeof encoding === "string" ? encoding : "utf8")
          : chunk.length;
        mediaThroughput.bytes += len;
        mediaThroughput.lastAt = Date.now();
      }
    } catch { /* 统计失败不影响响应 */ }
    if (typeof encoding === "function") return originalWrite.call(this, chunk, encoding);
    return originalWrite.call(this, chunk, encoding, callback);
  };
  const done = () => {
    if (finished) return;
    finished = true;
    res.write = originalWrite;
    mediaThroughput.active = Math.max(0, mediaThroughput.active - 1);
    mediaThroughput.lastAt = Date.now();
  };
  res.once("finish", done);
  res.once("close", done);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".m3u8": "application/vnd.apple.mpegurl",
  ".ts": "video/mp2t",
};

// 只公开播放器运行所需的静态资源。绝不能把整个源码目录当作 Web 根目录，
// 否则从 Git checkout 启动时会暴露 .git/config、.env、服务端源码等文件。
const PUBLIC_EXACT_PATHS = new Set(["/index.html", "/favicon.svg", "/background-pic.jpg"]);
const REAL_PUBLIC_ROOT = fs.realpathSync(__dirname);
const REAL_VENDOR_ROOT = path.join(REAL_PUBLIC_ROOT, "vendor");

function publicFilePath(urlPath) {
  const webPath = urlPath.replace(/\\/g, "/");
  if (webPath.includes("\0")) return null;
  if (!PUBLIC_EXACT_PATHS.has(webPath) && !webPath.startsWith("/vendor/")) return null;
  const candidate = path.resolve(__dirname, `.${webPath}`);
  if (webPath.startsWith("/vendor/")
      && candidate !== path.join(__dirname, "vendor")
      && !candidate.startsWith(`${path.join(__dirname, "vendor")}${path.sep}`)) return null;
  return candidate;
}

/* ── HLS 实时转码 ─────────────────────────────────────────────
 * 手机硬解不了 8K HEVC 时，由本机 ffmpeg 实时转成 4K H.264 HLS，
 * iPhone Safari 原生支持 HLS 播放与进度拖动。
 * 同时只保留一个转码会话（本机单用户场景）。 */
const { spawn, spawnSync } = require("child_process");
const os = require("os");

// 每个进程使用独立目录，避免多个实例互相删除 HLS 分片。
const HLS_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "aethervr-hls-"));

function findOnPath(command) {
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const hasExtension = Boolean(path.extname(command));
  const extensions = process.platform === "win32" && !hasExtension
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";")
    : [""];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, command + ext.toLowerCase());
      const alternatives = ext && ext !== ext.toLowerCase() ? [candidate, path.join(dir, command + ext)] : [candidate];
      for (const file of alternatives) {
        try { fs.accessSync(file, fs.constants.X_OK); return file; } catch { /* 继续查找 */ }
      }
    }
  }
  return null;
}

function resolveExecutable(configured, command, commonPaths) {
  if (configured) {
    if (path.isAbsolute(configured) || configured.includes(path.sep)) return configured;
    return findOnPath(configured) || configured;
  }
  return commonPaths.find((file) => fs.existsSync(file)) || findOnPath(command) || command;
}

function optionalPackageBinary(pkgName, subPath) {
  try {
    const mod = require(pkgName);
    const p = typeof mod === "string" ? mod : (mod && mod.path);
    return typeof p === "string" && p ? p : null;
  } catch {
    return subPath ? null : null;
  }
}

function bundledBinaryCandidates(name) {
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  const list = [];
  if (process.resourcesPath) list.push(path.join(process.resourcesPath, "bin", exe));
  list.push(path.join(__dirname, "bin", exe));
  list.push(path.join(__dirname, "resources", "bin", exe));
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || "";
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    if (localAppData) list.push(path.join(localAppData, "Microsoft", "WinGet", "Links", exe));
    list.push(path.join(programFiles, "ffmpeg", "bin", exe));
    list.push(path.join("C:\\ffmpeg\\bin", exe));
  } else {
    list.push(`/opt/homebrew/bin/${exe}`, `/usr/local/bin/${exe}`, `/usr/bin/${exe}`);
  }
  return list;
}

const FFMPEG = resolveExecutable(process.env.FFMPEG, "ffmpeg", [
  ...bundledBinaryCandidates("ffmpeg"),
  optionalPackageBinary("ffmpeg-static"),
].filter(Boolean));
const FFPROBE = resolveExecutable(process.env.FFPROBE, "ffprobe", [
  ...bundledBinaryCandidates("ffprobe"),
  optionalPackageBinary("ffprobe-static"),
].filter(Boolean));
const FFMPEG_AVAILABLE = path.isAbsolute(FFMPEG) && fs.existsSync(FFMPEG);
const FFPROBE_AVAILABLE = path.isAbsolute(FFPROBE) && fs.existsSync(FFPROBE);

let ffmpegEncoders = null;
function ffmpegHasEncoder(name) {
  if (!FFMPEG_AVAILABLE) return false;
  if (ffmpegEncoders === null) {
    const result = spawnSync(FFMPEG, ["-hide_banner", "-encoders"], {
      encoding: "utf8", timeout: 5000, windowsHide: true,
    });
    ffmpegEncoders = !result.error && result.status === 0 ? (result.stdout || "") : "";
  }
  return new RegExp(`\\b${name}\\b`).test(ffmpegEncoders);
}

const requestedEncoder = (process.env.AETHERVR_VIDEO_ENCODER || "auto").toLowerCase();
const supportedEncoderChoices = new Set(["auto", "libx264", "h264_videotoolbox", "h264_vaapi"]);
if (!supportedEncoderChoices.has(requestedEncoder)) {
  console.warn(`Unknown AETHERVR_VIDEO_ENCODER=${requestedEncoder}; falling back to auto`);
}
const encoderChoice = supportedEncoderChoices.has(requestedEncoder) ? requestedEncoder : "auto";
const VIDEO_ENCODER_NAME = encoderChoice === "auto"
  ? (process.platform === "darwin" && ffmpegHasEncoder("h264_videotoolbox") ? "h264_videotoolbox" : "libx264")
  : encoderChoice;
const VAAPI_DEVICE = process.env.AETHERVR_VAAPI_DEVICE || "/dev/dri/renderD128";
const USE_VAAPI = VIDEO_ENCODER_NAME === "h264_vaapi";
let vaapiDeviceAvailable = !USE_VAAPI;
if (USE_VAAPI) {
  try {
    fs.accessSync(VAAPI_DEVICE, fs.constants.R_OK | fs.constants.W_OK);
    vaapiDeviceAvailable = true;
  } catch { vaapiDeviceAvailable = false; }
}
const VIDEO_ENCODER_AVAILABLE = ffmpegHasEncoder(VIDEO_ENCODER_NAME) && vaapiDeviceAvailable;
const configuredThreads = Number(process.env.AETHERVR_TRANSCODE_THREADS || "");
const TRANSCODE_THREADS = Number.isInteger(configuredThreads) && configuredThreads > 0 && configuredThreads <= 256
  ? String(configuredThreads) : null;
const configuredVaapiQp = Number(process.env.AETHERVR_VAAPI_QP || "18");
const VAAPI_QP = Number.isInteger(configuredVaapiQp) && configuredVaapiQp >= 1 && configuredVaapiQp <= 51
  ? String(configuredVaapiQp) : "18";
const VIDEO_INPUT_ACCEL = USE_VAAPI
  ? ["-hwaccel", "vaapi", "-hwaccel_device", VAAPI_DEVICE, "-hwaccel_output_format", "vaapi"]
  : [];
const VIDEO_FILTER = USE_VAAPI
  ? "scale_vaapi=w='min(3840,iw)':h=-2:format=nv12"
  : "scale=w='min(3840,iw)':h=-2:flags=bicubic,format=yuv420p";
const VIDEO_PIXEL_FORMAT = USE_VAAPI ? [] : ["-pix_fmt", "yuv420p"];
const VIDEO_ENCODER = VIDEO_ENCODER_NAME === "h264_videotoolbox"
  ? ["-c:v", "h264_videotoolbox", "-b:v", "12M"]
  : USE_VAAPI
    ? ["-c:v", "h264_vaapi", "-profile:v", "high", "-level:v", "5.2",
        "-rc_mode", "CQP", "-qp", VAAPI_QP, "-bf", "0"]
    : ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "21",
        ...(TRANSCODE_THREADS ? ["-threads", TRANSCODE_THREADS] : [])];

const HLS_IDLE_MS = 2 * 60 * 1000;
const HLS_MAX_MS = 2 * 60 * 60 * 1000;
const HLS_SEGMENT_SECONDS = 2;
const configuredUpstreamTimeout = Number(process.env.AETHERVR_UPSTREAM_TIMEOUT_MS || "60000");
const UPSTREAM_IDLE_TIMEOUT_MS = Number.isInteger(configuredUpstreamTimeout)
  && configuredUpstreamTimeout >= 15000 && configuredUpstreamTimeout <= 300000
  ? configuredUpstreamTimeout : 60000;
const FFMPEG_RW_TIMEOUT_US = String(UPSTREAM_IDLE_TIMEOUT_MS * 1000);
const configuredHlsListSize = Number(process.env.AETHERVR_HLS_LIST_SIZE || "60");
const HLS_LIST_SIZE = Number.isInteger(configuredHlsListSize)
  && configuredHlsListSize >= 3 && configuredHlsListSize <= 300
  ? configuredHlsListSize : 60;
// 冷却只防恶意刷接口：快进重启转码也走 /transcode，不能定得太长
const TRANSCODE_COOLDOWN_MS = 4 * 1000;
const PROBE_COOLDOWN_MS = 2 * 1000;
const transcodeStarts = new Map();
const probeStarts = new Map();
// 限流 Map 按 IP 累积、只增不减：每次写入前顺带清理 10 分钟前的旧条目
function sweepStaleEntries(map) {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [key, ts] of map) if (ts < cutoff) map.delete(key);
}
let hlsSession = null;

function stopHlsSession(session = hlsSession) {
  if (!session) return;
  clearInterval(session.startTimer);
  if (session.proc && session.proc.exitCode === null) {
    try { session.proc.kill("SIGKILL"); } catch {}
  }
  try { fs.rmSync(session.dir, { recursive: true, force: true }); } catch {}
  if (hlsSession === session) hlsSession = null;
}

const hlsCleanupTimer = setInterval(() => {
  if (!hlsSession) return;
  const now = Date.now();
  if (now - hlsSession.lastAccess > HLS_IDLE_MS || now - hlsSession.startedAt > HLS_MAX_MS) {
    stopHlsSession(hlsSession);
  }
}, 30000);
hlsCleanupTimer.unref?.();

// FFmpeg 在打开输入后会打印 Duration；直接复用转码进程的信息，
// 避免另启 ffprobe 重复读取远程大文件或占用签名链接的并发数。
function parseFfmpegDuration(text) {
  const match = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!match) return null;
  const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

// ── 上游凭据传递（WebDAV / 私有源）─────────────────────────────
// 说明：URL 内嵌凭据（http://user:pass@host/...）被 resolveSafeTarget 明确禁止，
// 因此改为通过独立查询参数 cred 传递「base64(user:pass)」。
// 仅供服务端内部的 /proxy 使用，前端不要直接拼接。
function encodeUpstreamCred(username, password) {
  if (!username && !password) return "";
  return Buffer.from(`${username || ""}:${password || ""}`).toString("base64");
}

function decodeUpstreamCred(token) {
  if (!token || typeof token !== "string" || token.length > 4096) return null;
  try {
    const text = Buffer.from(token, "base64").toString("utf8");
    const idx = text.indexOf(":");
    if (idx < 0) return null;
    return { username: text.slice(0, idx), password: text.slice(idx + 1) };
  } catch {
    return null;
  }
}

function localProxyInput(target, cred) {
  const localHost = ["0.0.0.0", "::", "::1", "localhost"].includes(HOST) ? "127.0.0.1" : HOST;
  const localAuthority = net.isIP(localHost) === 6 ? `[${localHost}]` : localHost;
  const base = `http://${localAuthority}:${PORT}/proxy?url=${encodeURIComponent(target)}`;
  return cred ? `${base}&cred=${encodeURIComponent(cred)}` : base;
}



function transcodeFailureMessage(stderr) {
  const text = String(stderr || "");
  if (/connection timed out|upstream timeout|timed out/i.test(text)) {
    return `读取视频源超时：上游连续 ${Math.round(UPSTREAM_IDLE_TIMEOUT_MS / 1000)} 秒没有返回数据。`
      + "服务器已启用断流自动重连；如果仍然失败，请检查源站、签名有效期或网络稳定性。";
  }
  if (/server returned 4\d\d|http error 4\d\d|403 forbidden/i.test(text)) {
    return "视频源拒绝访问：链接可能已经过期、签名失效或不允许 Range 分段读取。";
  }
  if (/no space left on device/i.test(text)) return "转码缓存写入失败：服务器磁盘空间不足。";
  if (/permission denied.*\/dev\/dri|failed to initialise vaapi connection/i.test(text)) {
    return "核显初始化失败：服务账号没有访问 VAAPI 设备的权限，或核显驱动不可用。";
  }
  const diagnostic = text
    .split(/\r?\n/)
    .filter((line) => !line.includes("/proxy?url="))
    .filter((line) => /(error|failed|invalid|unsupported|vaapi|encoder|device|conversion)/i.test(line))
    .slice(-12)
    .join("\n")
    .slice(-1800);
  return diagnostic || text.slice(-1000) || "FFmpeg 未返回错误详情";
}

function startTranscode(target, ownerIp, res, start = 0, cred = null, audioStream = 0, isLocal = false) {
  if (hlsSession) stopHlsSession(hlsSession);
  const id = crypto.randomBytes(12).toString("hex");
  const dir = path.join(HLS_ROOT, id);
  fs.mkdirSync(dir, { recursive: true });

  const mediaInput = isLocal ? target : localProxyInput(target, cred);
  const remoteInputOpts = isLocal ? [] : [
    "-rw_timeout", FFMPEG_RW_TIMEOUT_US,
    // FFmpeg reads through the local HTTP proxy. If a remote Range request is
    // interrupted, reopen it at the current byte offset instead of treating the
    // resulting premature EOF as an encoder failure.
    "-reconnect", "1",
    "-reconnect_on_network_error", "1",
    "-reconnect_streamed", "1",
    "-reconnect_delay_max", "3",
    "-reconnect_max_retries", "10",
    "-reconnect_delay_total_max", "30",
  ];
  const proc = spawn(FFMPEG, [
    "-hide_banner", "-loglevel", "info", "-nostdin",
    ...remoteInputOpts,
    // 从指定时间点开始转码（快进重启）。-ss 放在 -i 前走 HTTP Range 快速
    // 定位，重编码下输出帧精确；输出时间轴从 0 开始，前端自行加偏移显示。
    ...(start > 0 ? ["-ss", start.toFixed(3)] : []),
    ...VIDEO_INPUT_ACCEL,
    "-i", mediaInput,
    "-map", "0:v:0", "-map", `0:a:${Math.max(0, Math.min(31, audioStream))}?`,
    ...VIDEO_ENCODER,
    "-vf", VIDEO_FILTER,
    ...VIDEO_PIXEL_FORMAT,
    "-force_key_frames", `expr:gte(t,n_forced*${HLS_SEGMENT_SECONDS})`,
    "-c:a", "aac", "-b:a", "192k", "-ac", "2", "-ar", "48000",
    "-max_muxing_queue_size", "2048",
    "-f", "hls",
    "-hls_time", String(HLS_SEGMENT_SECONDS),
    // 只保留最近一段播放窗口。进度条跳出窗口时，前端会从目标时间
    // 重启转码，因此不需要把整部影片的分片一直堆在系统盘。
    "-hls_list_size", String(HLS_LIST_SIZE),
    "-hls_delete_threshold", "2",
    "-hls_flags", "delete_segments+independent_segments",
    "-hls_segment_filename", path.join(dir, "segment-%06d.ts"),
    path.join(dir, "index.m3u8"),
  ]);
  const session = {
    id, proc, dir, ownerIp,
    startedAt: Date.now(),
    lastAccess: Date.now(),
    ready: false,
    exited: false,
    error: "",
    duration: null,
    durationProbe: "",
    startTimer: null,
  };
  hlsSession = session;
  proc.stderr.on("data", (d) => {
    const text = d.toString();
    session.error = (session.error + text).slice(-16384);
    if (session.duration === null) {
      session.durationProbe = (session.durationProbe + text).slice(-32768);
      session.duration = parseFfmpegDuration(session.durationProbe);
      if (session.duration !== null) session.durationProbe = "";
    }
  });
  proc.once("error", (err) => {
    session.exited = true;
    session.error = err.message;
  });
  proc.once("exit", (code, signal) => {
    session.exited = true;
    if (code && !session.error) session.error = `ffmpeg exited with code ${code}${signal ? ` (${signal})` : ""}`;
  });

  // 轮询等待首个分片就绪（8K 启动需要十几秒，最多等 90 秒）
  const playlist = path.join(dir, "index.m3u8");
  const started = Date.now();
  session.startTimer = setInterval(() => {
    if (res.writableEnded) {
      clearInterval(session.startTimer);
      session.startTimer = null;
      return;
    }
    let segReady = false;
    try {
      segReady =
        fs.existsSync(playlist) &&
        fs.readdirSync(dir).some((f) => f.endsWith(".ts"));
    } catch {}
    const failed = session.exited && !segReady;
    if (segReady || failed || Date.now() - started > 90000) {
      clearInterval(session.startTimer);
      session.startTimer = null;
      if (segReady) {
        session.ready = true;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ playlist: `/hls/${id}/index.m3u8`, duration: session.duration, start }));
      } else {
        const diagnostic = transcodeFailureMessage(session.error);
        stopHlsSession(session);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "转码启动失败：" + diagnostic }));
      }
    }
  }, 500);

  res.once("close", () => {
    if (!res.writableEnded && !session.ready) stopHlsSession(session);
  });
}

/* ffprobe 视频信息探测：只读容器/流头，让前端在尝试播放前就知道编码是否可能不支持，
 * 避免长时间黑屏；桌面端同时支持本地磁盘与 SMB 挂载路径。 */
function probeRemoteMedia(target, res, cred, isLocal = false) {
  const mediaInput = isLocal ? target : localProxyInput(target, cred);
  const proc = spawn(FFPROBE, [
    "-v", "error",
    ...(isLocal ? [] : ["-rw_timeout", "15000000"]),
    "-show_entries", "stream=index,codec_type,codec_name,width,height:stream_tags=language,title:format=format_name",
    "-of", "json",
    mediaInput,
  ]);
  let out = "";
  let err = "";
  const killer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 15000);
  proc.stdout.on("data", (d) => {
    out += d;
    if (out.length > 1024 * 1024) {
      err = "probe output too large";
      try { proc.kill("SIGKILL"); } catch {}
    }
  });
  proc.stderr.on("data", (d) => { err = (err + d.toString()).slice(-2048); });
  const fail = (message) => {
    if (res.writableEnded) return;
    res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: message }));
  };
  proc.once("error", (e) => { clearTimeout(killer); fail("ffprobe 不可用：" + e.message); });
  proc.once("close", (code) => {
    clearTimeout(killer);
    if (res.writableEnded) return;
    if (code !== 0) return fail("探测失败：" + (err.trim().slice(-300) || `ffprobe exited ${code}`));
    try {
      const parsed = JSON.parse(out);
      const streams = parsed.streams || [];
      const v = streams.find((s) => s.codec_type === "video");
      const a = streams.find((s) => s.codec_type === "audio");
      const format = parsed.format || {};
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({
        video: v ? { codec: v.codec_name || "", width: v.width || 0, height: v.height || 0 } : null,
        audio: a ? { codec: a.codec_name || "" } : null,
        formatName: format.format_name || "",
        streams: streams.map((s) => ({
          index: s.index, codec_type: s.codec_type, codec_name: s.codec_name || "",
          width: s.width || 0, height: s.height || 0, tags: s.tags || {},
        })),
      }));
    } catch {
      fail("探测结果解析失败");
    }
  });
  res.once("close", () => {
    if (!res.writableEnded && proc.exitCode === null) {
      try { proc.kill("SIGKILL"); } catch {}
    }
  });
}

process.on("SIGTERM", () => { stopHlsSession(); destroyAllUpstreamAgents(); process.exit(0); });
process.on("SIGINT", () => { stopHlsSession(); destroyAllUpstreamAgents(); process.exit(0); });
process.on("exit", () => {
  stopHlsSession();
  destroyAllUpstreamAgents();
  try { fs.rmSync(HLS_ROOT, { recursive: true, force: true }); } catch {}
});

/* Same-origin video proxy: forwards Range headers, follows redirects.
 * Lets the player use remote URLs as WebGL textures (VR mode) even when
 * the remote server sends no CORS headers. */
function normalizeIp(address) {
  const value = String(address || "").toLowerCase().split("%")[0];
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(value);
  if (mappedHex) {
    const n = (((parseInt(mappedHex[1], 16) << 16) | parseInt(mappedHex[2], 16)) >>> 0);
    return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
  }
  return value.startsWith("::ffff:") ? value.slice(7) : value;
}

function isBlockedAddress(address) {
  const value = address.toLowerCase().split("%")[0];
  // 十六进制 IPv4-mapped IPv6（::ffff:7f00:1 ≡ 127.0.0.1）：先归一化为点分 IPv4 再递归
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(value);
  if (mappedHex) {
    const n = (parseInt(mappedHex[1], 16) << 16) | parseInt(mappedHex[2], 16);
    return isBlockedAddress(`${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`);
  }
  if (value.startsWith("::ffff:")) return isBlockedAddress(value.slice(7));
  const version = net.isIP(value);
  if (version === 4) {
    const [a, b, c] = value.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0 && (c === 0 || c === 2))
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
      || (a === 203 && b === 0 && c === 113);
  }
  if (version === 6) {
    return value === "::" || value === "::1"
      || value.startsWith("fc") || value.startsWith("fd")
      || /^fe[89ab]/.test(value) || value.startsWith("ff")
      || value.startsWith("2001:db8:")
      || value.startsWith("64:ff9b:1:");
  }
  return true;
}

function isLanAddress(address) {
  const value = normalizeIp(address);
  const version = net.isIP(value);
  if (version === 4) {
    const [a, b] = value.split(".").map(Number);
    return a === 10 || a === 127
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168);
  }
  if (version === 6) {
    return value === "::1" || value.startsWith("fc") || value.startsWith("fd")
      || /^fe[89ab]/.test(value);
  }
  return false;
}

// --local-fs（Electron 桌面端）同时放开内网/非标端口限制：
// 桌面端常用于播放局域网 OpenList / NAS / SMB 转链，SSRF 防护只针对公网部署。
let RELAX_LOCAL = false;

// 精确信任的媒体来源（逗号分隔的 host:port）：匹配项同时放开私有地址和非标端口，
// 但不会开放 /local 文件接口或绕过同源 API 校验。
// AETHERVR_ALLOWED_HOSTPORT=host1:port1,host2:port2
const ALLOWED_HOSTPORTS = (process.env.AETHERVR_ALLOWED_HOSTPORT || "")
  .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
// 可信局域网部署可允许任意内网来源和端口；公网、保留测试网段和组播仍受默认限制。
const TRUST_PRIVATE_SOURCES = /^(1|true|yes)$/i.test(
  process.env.AETHERVR_TRUST_PRIVATE_SOURCES || ""
);

async function resolveSafeTarget(u) {
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error("Only http(s) URLs allowed");
  if (u.username || u.password) throw new Error("Credentials in URLs are not allowed");
  if (!RELAX_LOCAL) {
    const allowedHostPort = ALLOWED_HOSTPORTS.includes(`${u.hostname.toLowerCase()}:${u.port}`);
    const addresses = await dns.lookup(u.hostname, { all: true, verbatim: true });
    if (!addresses.length) throw new Error("Cannot resolve host");
    const trustedPrivate = TRUST_PRIVATE_SOURCES && addresses.every((item) => isLanAddress(item.address));
    if (u.port && !['80', '443'].includes(u.port) && !allowedHostPort && !trustedPrivate) {
      throw new Error("This source host and port are not allowed");
    }
    if (!allowedHostPort && !trustedPrivate && addresses.some((item) => isBlockedAddress(item.address))) {
      throw new Error("Private or reserved network targets are not allowed");
    }
    return addresses[0];
  }
  // 桌面端（--local-fs）：仅校验协议，直连内网任意地址/端口
  const addresses = await dns.lookup(u.hostname, { all: true, verbatim: true });
  if (!addresses.length) throw new Error("Cannot resolve host");
  return addresses[0];
}

async function resolveMediaTarget(rawTarget) {
  const u = new URL(rawTarget, `http://127.0.0.1:${PORT || 7100}`);
  if (LOCAL_FS && u.pathname === "/local" && isLoopbackHost(u.hostname)) {
    if (u.searchParams.get("token") !== LOCAL_TOKEN) throw new Error("Forbidden local target");
    const filePath = u.searchParams.get("path") || "";
    if (!filePath) throw new Error("Missing local file path");
    const st = await fs.promises.stat(filePath);
    if (!st.isFile()) throw new Error("Local target is not a file");
    return { isLocal: true, target: filePath };
  }
  const absolute = new URL(rawTarget);
  await resolveSafeTarget(absolute);
  return { isLocal: false, target: absolute.href };
}

/* ── 上游 HTTP 连接池管理与自愈（防半死 keep-alive socket 卡死）───────── */
const UPSTREAM_IDLE_ROTATE_MS = 20 * 1000;
const webdavHttpAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 10000, maxSockets: 16, maxFreeSockets: 4 });
const webdavHttpsAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 10000, maxSockets: 16, maxFreeSockets: 4 });
const proxyHttpAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 10000, maxSockets: 24, maxFreeSockets: 4 });
const proxyHttpsAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 10000, maxSockets: 24, maxFreeSockets: 4 });
const upstreamLastActivity = new Map();

function destroyAgentFreeSockets(agent) {
  if (!agent || !agent.freeSockets) return;
  for (const list of Object.values(agent.freeSockets)) {
    if (!Array.isArray(list)) continue;
    for (const sock of [...list]) {
      try { sock.destroy(); } catch { /* 忽略已关闭 socket */ }
    }
  }
}

function getManagedAgent(u, kind) {
  const isHttps = u.protocol === "https:";
  if (kind === "webdav") return isHttps ? webdavHttpsAgent : webdavHttpAgent;
  return isHttps ? proxyHttpsAgent : proxyHttpAgent;
}

function selectUpstreamAgent(u, kind, forceFresh = false) {
  if (forceFresh) return false;
  const agent = getManagedAgent(u, kind);
  const key = `${kind}:${u.origin}`;
  const now = Date.now();
  const last = upstreamLastActivity.get(key) || 0;
  if (last > 0 && now - last > UPSTREAM_IDLE_ROTATE_MS) {
    destroyAgentFreeSockets(agent);
  }
  if (upstreamLastActivity.size > 256) upstreamLastActivity.clear();
  upstreamLastActivity.set(key, now);
  return agent;
}

function markUpstreamActivity(u, kind) {
  if (!u || !u.origin) return;
  if (upstreamLastActivity.size > 256) upstreamLastActivity.clear();
  upstreamLastActivity.set(`${kind}:${u.origin}`, Date.now());
}

function isRetryableUpstreamError(err) {
  const code = err && err.code;
  if (["ECONNRESET", "EPIPE", "ECONNABORTED", "ETIMEDOUT", "ERR_SOCKET_CLOSED"].includes(code)) return true;
  const msg = String((err && err.message) || err || "");
  return /socket hang up|header timeout|idle socket|upstream timeout|ECONNRESET|EPIPE/i.test(msg);
}

function hasExplicitRetryAfter(headers) {
  const raw = headers && headers["retry-after"];
  return raw !== undefined && raw !== null && String(raw).trim() !== "";
}

function parseRetryAfterMs(headers, attempt = 0) {
  const raw = headers && headers["retry-after"];
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) {
    return Math.min(5000, Math.max(800, Math.round(n * 1000)));
  }
  return Math.min(4500, 1200 * (attempt + 1));
}

function waitBackoff(ms, res, req = null) {
  return new Promise((resolve) => {
    if ((res && (res.writableEnded || res.destroyed)) || (req && req.aborted)) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve(!(res && (res.writableEnded || res.destroyed)) && !(req && req.aborted));
    }, ms);
    timer.unref?.();
    const abortWait = () => {
      clearTimeout(timer);
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      res?.off("close", abortWait);
      req?.off("aborted", abortWait);
    };
    res?.once("close", abortWait);
    req?.once("aborted", abortWait);
  });
}

function nextCredForRedirect(currentUrl, nextUrl, cred) {
  return currentUrl.origin === nextUrl.origin ? cred : null;
}

function destroyAllUpstreamAgents() {
  for (const agent of [webdavHttpAgent, webdavHttpsAgent, proxyHttpAgent, proxyHttpsAgent]) {
    try { agent.destroy(); } catch { /* 忽略清理错误 */ }
  }
  upstreamLastActivity.clear();
}

/* 远程链接预检：只取前 2KB（Range），判断上游返回的是不是视频数据。
 * OpenList/网盘路径错误、签名过期、权限不足时返回的是 JSON/HTML，
 * 直接交给播放器只会得到误导性的「无法解码」。 */
function preflightRemote(target, redirects = 0, cred = null, forceFresh = false) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(target); } catch { return resolve({ error: "链接格式不正确" }); }
    resolveSafeTarget(u).then((resolved) => {
      const lib = u.protocol === "https:" ? https : http;
      const agent = selectUpstreamAgent(u, "webdav", forceFresh);
      const headers = {
        "Host": u.host,
        "User-Agent": "Mozilla/5.0",
        "Accept": "*/*",
        "Range": "bytes=0-2047",
      };
      // 支持 WebDAV 等私有源 Basic 认证凭据
      const credAuth = decodeUpstreamCred(cred);
      if (credAuth) {
        headers["Authorization"] = "Basic "
          + Buffer.from(`${credAuth.username}:${credAuth.password}`).toString("base64");
      }
      const options = {
        protocol: u.protocol,
        hostname: resolved.address,
        family: resolved.family,
        port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        headers,
        agent,
        timeout: 8000,
      };
      if (u.protocol === "https:" && !net.isIP(u.hostname)) options.servername = u.hostname;
      let gotResponse = false;
      let settled = false;
      const preq = lib.get(options, (pres) => {
        gotResponse = true;
        markUpstreamActivity(u, "webdav");
        if ([301, 302, 303, 307, 308].includes(pres.statusCode) && pres.headers.location) {
          pres.resume();
          settled = true;
          if (redirects >= 5) return resolve({ error: "重定向次数过多" });
          const nextUrl = new URL(pres.headers.location, u);
          return resolve(preflightRemote(nextUrl.href, redirects + 1, nextCredForRedirect(u, nextUrl, cred), false));
        }
        const ct = (pres.headers["content-type"] || "").toLowerCase();
        const status = pres.statusCode;
        if (status >= 400 || /json|html|text|xml/.test(ct)) {
          let snippet = "";
          pres.on("data", (d) => {
            if (snippet.length < 300) snippet += d.toString("utf8");
            if (snippet.length >= 300) pres.destroy();
          });
          pres.on("close", () => {
            if (settled) return;
            settled = true;
            const detail = snippet.replace(/\s+/g, " ").trim().slice(0, 200);
            resolve({
              error: `上游返回 HTTP ${status}（内容类型 ${ct || "未知"}），不是视频数据。`
                + (detail ? `上游消息：${detail}` : "")
                + "（常见原因：路径错误、签名过期、权限不足）",
            });
          });
          pres.resume();
          return;
        }
        settled = true;
        pres.destroy();
        resolve({ ok: true });
      });
      preq.on("timeout", () => {
        if (settled) return;
        if (!gotResponse && !forceFresh) {
          settled = true;
          destroyAgentFreeSockets(getManagedAgent(u, "webdav"));
          preq.destroy();
          resolve(preflightRemote(target, redirects, cred, true));
          return;
        }
        settled = true;
        preq.destroy();
        resolve({ error: "连接上游超时（8 秒无响应）" });
      });
      preq.on("error", (e) => {
        if (settled) return;
        if (!gotResponse && !forceFresh && isRetryableUpstreamError(e)) {
          settled = true;
          destroyAgentFreeSockets(getManagedAgent(u, "webdav"));
          resolve(preflightRemote(target, redirects, cred, true));
          return;
        }
        settled = true;
        resolve({ error: "无法连接上游：" + e.message });
      });
    }).catch((e) => resolve({ error: e.message }));
  });
}

async function proxyVideo(target, req, res, redirects = 0, cred = null, cacheKey = null, allowReqAuth = true, forceFresh = false, rateRetry = 0) {
  let u;
  try {
    u = new URL(target);
  } catch {
    res.writeHead(400).end("Bad proxy URL");
    return;
  }
  // 图片缓存 key 固定为最初的 WebDAV 地址：openlist 会 302 到 CDN，
  // 不能让临时 CDN 地址成为缓存 key，否则重启后永远重新回源。
  if (cacheKey === null) cacheKey = "proxy:" + target;
  // 图片缓存优先：命中直接返回，完全不访问线上（海报墙封面秒出/离线可显示）
  const targetExt = path.extname(u.pathname).toLowerCase();
  const cacheableImage = IMAGE_CACHE_EXTS.has(targetExt) && req.method !== "HEAD";
  if (cacheableImage && redirects === 0 && !forceFresh) {
    const cached = await readImageCache(cacheKey, targetExt);
    if (cached) {
      const lastMod = new Date(cached.mtimeMs).toUTCString();
      if (req.headers["if-modified-since"] === lastMod) { res.writeHead(304).end(); return; }
      res.writeHead(200, {
        "Content-Type": MIME[targetExt] || "image/jpeg",
        "Content-Length": cached.data.length,
        "Cache-Control": "no-cache", "Last-Modified": lastMod, "Accept-Ranges": "bytes",
      });
      return res.end(cached.data);
    }
  }
  let resolved;
  try {
    resolved = await resolveSafeTarget(u);
  } catch (err) {
    res.writeHead(403).end(err.message);
    return;
  }
  if (req.aborted || res.writableEnded) return;
  const lib = u.protocol === "https:" ? https : http;
  const agent = selectUpstreamAgent(u, "proxy", forceFresh);
  const headers = {
    "Host": u.host,
    "User-Agent": req.headers["user-agent"] || "Mozilla/5.0",
    "Accept": req.headers.accept || "*/*",
  };
  // 优先用 cred 参数（服务端内部探测/转码用），其次仅同源链路沿用浏览器请求头；
  // 跨源 302 到签名 CDN（阿里云/115/S3）时必须剥离 Authorization，防止 400/403 拒访或凭据泄露
  const credAuth = decodeUpstreamCred(cred);
  if (credAuth) {
    headers.Authorization = "Basic "
      + Buffer.from(`${credAuth.username}:${credAuth.password}`).toString("base64");
  } else if (allowReqAuth && req.headers.authorization) {
    headers.Authorization = req.headers.authorization;
  }
  if (req.headers.range) headers.Range = req.headers.range;
  const options = {
    protocol: u.protocol,
    hostname: resolved.address,
    family: resolved.family,
    port: u.port || (u.protocol === "https:" ? 443 : 80),
    path: `${u.pathname}${u.search}`,
    headers,
    agent,
  };
  if (u.protocol === "https:" && !net.isIP(u.hostname)) options.servername = u.hostname;
  let gotResponse = false;
  let settled = false;
  let activePres = null;
  let headerTimer = null;
  const onReqAborted = () => abortUpstream();
  const onResClose = () => {
    if (!res.writableEnded) abortUpstream();
  };
  const cleanupWatchers = () => {
    clearTimeout(headerTimer);
    req.off("aborted", onReqAborted);
    res.off("close", onResClose);
  };
  function abortUpstream() {
    settled = true;
    cleanupWatchers();
    if (!preq.destroyed) preq.destroy();
    if (activePres && !activePres.destroyed) activePres.destroy();
  }
  const preq = lib.get(options, (pres) => {
    gotResponse = true;
    activePres = pres;
    clearTimeout(headerTimer);
    markUpstreamActivity(u, "proxy");
    if (
      [301, 302, 303, 307, 308].includes(pres.statusCode) &&
      pres.headers.location
    ) {
      settled = true;
      cleanupWatchers();
      pres.resume();
      if (redirects >= 5) {
        res.writeHead(502).end("Too many redirects");
        return;
      }
      const nextUrl = new URL(pres.headers.location, u);
      const sameOrigin = nextUrl.origin === u.origin;
      proxyVideo(
        nextUrl.href,
        req,
        res,
        redirects + 1,
        nextCredForRedirect(u, nextUrl, cred),
        cacheKey,
        allowReqAuth && sameOrigin,
        false,
        rateRetry
      );
      return;
    }
    if ((pres.statusCode === 429 || pres.statusCode === 503) && hasExplicitRetryAfter(pres.headers) && rateRetry < 1 && !req.aborted && !res.writableEnded && !res.headersSent) {
      settled = true;
      cleanupWatchers();
      pres.resume();
      const delayMs = parseRetryAfterMs(pres.headers, rateRetry);
      waitBackoff(delayMs, res, req).then((shouldContinue) => {
        if (!shouldContinue || res.headersSent) return;
        proxyVideo(target, req, res, redirects, cred, cacheKey, allowReqAuth, false, rateRetry + 1);
      });
      return;
    }
    const h = {
      "Accept-Ranges": pres.headers["accept-ranges"] || "bytes",
      "Cache-Control": "no-cache",
    };
    if (pres.headers["content-length"]) h["Content-Length"] = pres.headers["content-length"];
    if (pres.headers["content-range"]) h["Content-Range"] = pres.headers["content-range"];
    let ct = pres.headers["content-type"] || "";
    if (!ct || ct === "application/octet-stream") {
      // 上游没给内容类型时按扩展名兜底（海报墙封面图走 /local 图片类型），
      // 识别不了才按视频处理
      const ext = path.extname(u.pathname).toLowerCase();
      ct = VIDEO_MIME[ext] || MIME[ext] || "video/mp4";
    }
    h["Content-Type"] = ct;
    // 代理绝不能把上游 HTML 当同源页面回传（否则可读取本机 token / IPC）
    if (/^\s*(text\/html|application\/xhtml\+xml)/i.test(ct)) {
      settled = true;
      cleanupWatchers();
      pres.resume();
      res.writeHead(502, {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      }).end("Upstream returned HTML");
      return;
    }
    h["X-Content-Type-Options"] = "nosniff";
    // 图片：缓冲整张小图 → 写入本地缓存 → 返回（之后命中缓存不再访问线上）
    if (cacheableImage && pres.statusCode === 200) {
      const chunks = [];
      let total = 0;
      let tooLarge = false;
      const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
      pres.on("data", (c) => {
        markUpstreamActivity(u, "proxy");
        if (tooLarge) return;
        total += c.length;
        if (total > MAX_IMAGE_BYTES) {
          tooLarge = true;
          chunks.length = 0;
          cleanupWatchers();
          pres.destroy();
          if (!res.headersSent) {
            res.writeHead(502, {
              "Content-Type": "text/plain; charset=utf-8",
              "X-Content-Type-Options": "nosniff",
            }).end("Image too large");
          }
          return;
        }
        chunks.push(c);
      });
      pres.on("end", () => {
        cleanupWatchers();
        if (tooLarge) return;
        const buf = Buffer.concat(chunks);
        writeImageCache(imageCacheFile(cacheKey, targetExt), buf);
        h["Content-Length"] = buf.length;
        res.writeHead(200, h);
        res.end(buf);
      });
      pres.on("error", () => {
        cleanupWatchers();
        if (!tooLarge && !res.headersSent) res.writeHead(502);
        if (!tooLarge && !res.writableEnded) res.end();
      });
      return;
    }
    pres.on("data", () => markUpstreamActivity(u, "proxy"));
    pres.once("end", cleanupWatchers);
    pres.once("error", () => {
      cleanupWatchers();
      if (!res.writableEnded) res.destroy();
    });
    res.writeHead(pres.statusCode, h);
    if (!cacheableImage) trackMediaStream(pres, res);
    pres.pipe(res);
  });
  headerTimer = setTimeout(() => {
    if (gotResponse || settled) return;
    if (!forceFresh && !req.aborted && !res.writableEnded && !res.headersSent) {
      settled = true;
      cleanupWatchers();
      destroyAgentFreeSockets(getManagedAgent(u, "proxy"));
      preq.destroy();
      proxyVideo(target, req, res, redirects, cred, cacheKey, allowReqAuth, true);
      return;
    }
    preq.destroy(Object.assign(new Error("Upstream header timeout"), { code: "ETIMEDOUT" }));
  }, 10000);
  headerTimer.unref?.();
  preq.on("error", (e) => {
    if (settled) return;
    if (!gotResponse && !forceFresh && !req.aborted && !res.writableEnded && !res.headersSent && isRetryableUpstreamError(e)) {
      settled = true;
      cleanupWatchers();
      destroyAgentFreeSockets(getManagedAgent(u, "proxy"));
      proxyVideo(target, req, res, redirects, cred, cacheKey, allowReqAuth, true);
      return;
    }
    settled = true;
    cleanupWatchers();
    if (!res.headersSent) res.writeHead(502);
    if (!res.writableEnded) res.end("Proxy error: " + e.message);
  });
  preq.setTimeout(UPSTREAM_IDLE_TIMEOUT_MS, () => preq.destroy(Object.assign(new Error("Upstream timeout"), { code: "ETIMEDOUT" })));
  req.once("aborted", onReqAborted);
  res.once("close", onResClose);
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const forwarded = req.headers["x-forwarded-for"];
    if (forwarded) return (Array.isArray(forwarded) ? forwarded[0] : forwarded).split(",")[0].trim();
  }
  return req.socket.remoteAddress || "";
}

function readJson(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    let body = "";
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
      // 超限后必须断开连接，否则客户端可以继续喂数据直到内存耗尽
      req.destroy();
    };
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      if (settled) return;
      body += chunk;
      if (body.length > limit) fail(new Error("Request body too large"));
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      try { resolve(JSON.parse(body || "{}")); } catch { reject(new Error("Invalid JSON")); }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

const requestHandler = async (req, res) => {
    let urlPath;
    try {
      urlPath = decodeURIComponent(req.url.split("?")[0]);
    } catch {
      res.writeHead(400).end("Bad URL encoding");
      return;
    }
    // NUL 字节会让 fs.realpath 同步抛错，必须在外层直接拒绝
    if (urlPath.includes("\0")) {
      res.writeHead(400).end("Bad URL");
      return;
    }
    // 桌面端只接受本机 Host，防止 DNS rebinding 伪装成同源页面
    if (LOCAL_FS) {
      const hostName = String(req.headers.host || "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
      if (hostName !== "127.0.0.1" && hostName !== "localhost" && hostName !== "::1") {
        res.writeHead(403).end("Forbidden host");
        return;
      }
    }
    if (urlPath === "/transcode/stop") {
      if (req.method !== "POST") {
        res.writeHead(405, { "Allow": "POST" }).end("Method not allowed");
        return;
      }
      const origin = req.headers.origin;
      try {
        if (!origin || new URL(origin).host !== req.headers.host) {
          res.writeHead(403).end(JSON.stringify({ error: "Same-origin request required" }));
          return;
        }
      } catch {
        res.writeHead(403).end(JSON.stringify({ error: "Invalid Origin" }));
        return;
      }
      const ip = clientIp(req);
      if (hlsSession && hlsSession.ownerIp !== ip) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Cannot stop another user's transcode" }));
        return;
      }
      stopHlsSession();
      res.writeHead(204, { "Cache-Control": "no-store" }).end();
      return;
    }
    if (urlPath === "/transcode") {
      if (req.method !== "POST") {
        res.writeHead(405, { "Allow": "POST" }).end("Method not allowed");
        return;
      }
      if (!VIDEO_ENCODER_AVAILABLE) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `ffmpeg encoder ${VIDEO_ENCODER_NAME} is not available` }));
        return;
      }
      const origin = req.headers.origin;
      try {
        if (!origin || new URL(origin).host !== req.headers.host) {
          res.writeHead(403).end(JSON.stringify({ error: "Same-origin request required" }));
          return;
        }
      } catch {
        res.writeHead(403).end(JSON.stringify({ error: "Invalid Origin" }));
        return;
      }
      const ip = clientIp(req);
      const previousStart = transcodeStarts.get(ip) || 0;
      if (Date.now() - previousStart < TRANSCODE_COOLDOWN_MS) {
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "4" });
        res.end(JSON.stringify({ error: "操作过于频繁，请稍后重试" }));
        return;
      }
      if (hlsSession && hlsSession.ownerIp !== ip) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "服务器正在为另一位用户转码，请稍后重试" }));
        return;
      }
      let target;
      let isLocalTarget = false;
      let start = 0;
      let transcodeCred = "";
      let audioStream = 0;
      try {
        const body = await readJson(req);
        const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
        if (!rawUrl || rawUrl.length > 4096) throw new Error("Invalid video URL");
        const resolvedMedia = await resolveMediaTarget(rawUrl);
        target = resolvedMedia.target;
        isLocalTarget = resolvedMedia.isLocal;
        // 上游 Basic 认证凭据（用于转码 WebDAV/私有源视频）
        transcodeCred = encodeUpstreamCred(
          typeof body.username === "string" ? body.username : "",
          typeof body.password === "string" ? body.password : ""
        ) || (typeof body.cred === "string" ? body.cred.trim() : "");
        // 可选：从该秒数开始转码（前端快进重启）。范围钳制到 [0, 12h]。
        const startRaw = Number(body.start);
        if (Number.isFinite(startRaw) && startRaw > 0) {
          start = Math.min(startRaw, 12 * 3600);
        }
        const requestedAudio = Number(body.audioStream);
        if (Number.isInteger(requestedAudio) && requestedAudio >= 0) {
          audioStream = Math.min(31, requestedAudio);
        }
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
        return;
      }
      sweepStaleEntries(transcodeStarts);
      transcodeStarts.set(ip, Date.now());
      startTranscode(target, ip, res, start, transcodeCred, audioStream, isLocalTarget);
      return;
    }
    if (urlPath === "/api/capabilities") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({
        app: "aethervr",
        version: APP_VERSION,
        backend: true,
        proxy: true,
        probe: FFPROBE_AVAILABLE,
        transcode: VIDEO_ENCODER_AVAILABLE,
        webdav: true,
      }));
      return;
    }
    // 当前真实视频流发送量：前端据此显示实时网速，不再额外下载测速流
    if (urlPath === "/api/netstat") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({
        bytes: mediaThroughput.bytes,
        active: mediaThroughput.active,
        at: Date.now(),
      }));
      return;
    }
    // 批量查询图片是否已在本机缓存：启动预加载只补缺失的，
    // 已缓存的图片不再传给前端，避免每次进海报墙都“重新加载”一遍。
    if (urlPath === "/api/imgcache/status" && req.method === "POST") {
      let body;
      try {
        body = await readJson(req, 4 * 1024 * 1024);
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
        return;
      }
      const list = Array.isArray(body.urls) ? body.urls.slice(0, 5000) : [];
      const cached = list.map((raw) => {
        try {
          const u = new URL(String(raw), "http://local");
          let key = "";
          let ext = "";
          if (u.pathname === "/local") {
            const p = u.searchParams.get("path") || "";
            key = "local:" + p;
            ext = path.extname(p).toLowerCase();
          } else if (u.pathname === "/proxy") {
            const t = u.searchParams.get("url") || "";
            key = "proxy:" + t;
            ext = path.extname(new URL(t).pathname).toLowerCase();
          } else {
            return false;
          }
          if (!IMAGE_CACHE_EXTS.has(ext)) return false;
          return fs.existsSync(imageCacheFile(key, ext));
        } catch { return false; }
      });
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ cached }));
      return;
    }
    // ── WebDAV 代理：目录浏览、文件上传(备份/同步)、重命名与删除 ─────────────
    if (urlPath === "/api/webdav/list") {
      if (req.method !== "POST") {
        res.writeHead(405, { "Allow": "POST" }).end("Method not allowed");
        return;
      }
      try {
        const body = await readJson(req, 16384);
        const { url: rawUrl, username = "", password = "" } = body;
        if (!rawUrl) {
          res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "Missing WebDAV url" }));
          return;
        }

        const propfindBody = `<?xml version="1.0" encoding="utf-8" ?>
<D:propfind xmlns:D="DAV:">
  <D:prop>
    <D:displayname/>
    <D:resourcetype/>
    <D:getcontentlength/>
    <D:getlastmodified/>
  </D:prop>
</D:propfind>`;

        const executePropfind = async (targetUrl, redirectCount = 0, allowAuth = true, forceFresh = false, rateRetry = 0) => {
          if (redirectCount > 5) {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "WebDAV 重定向过多 (Too many redirects)" }));
            return;
          }
          if (res.writableEnded) return;

          const u = new URL(targetUrl);
          const resolved = await resolveSafeTarget(u);
          const lib = u.protocol === "https:" ? https : http;
          const agent = selectUpstreamAgent(u, "webdav", forceFresh);
          const headers = {
            "Host": u.host,
            "User-Agent": "AetherVR-WebDAV-Client/1.0",
            "Depth": "1",
            "Content-Type": "application/xml; charset=utf-8",
            "Content-Length": Buffer.byteLength(propfindBody),
          };
          if (allowAuth && (username || password)) {
            headers["Authorization"] = "Basic " + Buffer.from(`${username}:${password}`).toString("base64");
          }
          const options = {
            method: "PROPFIND",
            protocol: u.protocol,
            hostname: resolved.address,
            family: resolved.family,
            port: u.port || (u.protocol === "https:" ? 443 : 80),
            path: `${u.pathname}${u.search}`,
            headers,
            agent,
            timeout: 10000,
          };
          if (u.protocol === "https:" && !net.isIP(u.hostname)) options.servername = u.hostname;

          let gotResponse = false;
          let settled = false;
          const onResClose = () => {
            if (!res.writableEnded) {
              settled = true;
              preq.destroy();
            }
          };
          const cleanupWatchers = () => {
            req.off("aborted", onResClose);
            res.off("close", onResClose);
          };
          const preq = lib.request(options, (pres) => {
            gotResponse = true;
            markUpstreamActivity(u, "webdav");
            // 支持 301, 302, 307, 308 重定向自动跟随（跨站剥离认证头）
            if ([301, 302, 307, 308].includes(pres.statusCode) && pres.headers.location) {
              settled = true;
              cleanupWatchers();
              pres.resume();
              const nextUrl = new URL(pres.headers.location, u);
              executePropfind(nextUrl.href, redirectCount + 1, allowAuth && nextUrl.origin === u.origin, false, rateRetry).catch(err => {
                if (!res.headersSent) {
                  res.writeHead(500, { "Content-Type": "application/json" });
                  res.end(JSON.stringify({ error: err.message }));
                }
              });
              return;
            }
            if ((pres.statusCode === 429 || pres.statusCode === 503) && hasExplicitRetryAfter(pres.headers) && rateRetry < 2 && !res.writableEnded) {
              settled = true;
              cleanupWatchers();
              pres.resume();
              const delayMs = parseRetryAfterMs(pres.headers, rateRetry);
              waitBackoff(delayMs, res, req).then((shouldContinue) => {
                if (!shouldContinue || res.headersSent) return;
                return executePropfind(targetUrl, redirectCount, allowAuth, false, rateRetry + 1);
              }).catch((err) => {
                if (!res.headersSent && !res.writableEnded) {
                  res.writeHead(502, { "Content-Type": "application/json" });
                  res.end(JSON.stringify({ error: err.message }));
                }
              });
              return;
            }

            let xml = "";
            pres.setEncoding("utf8");
            pres.on("data", (chunk) => {
              markUpstreamActivity(u, "webdav");
              xml += chunk;
            });
            pres.on("end", () => {
              cleanupWatchers();
              if (settled || res.writableEnded) return;
              settled = true;
              if (pres.statusCode >= 200 && pres.statusCode < 300) {
                res.writeHead(200, { "Content-Type": "application/xml; charset=utf-8" });
                res.end(xml);
              } else {
                res.writeHead(pres.statusCode, { "Content-Type": "application/json" });
                const errText = pres.statusCode === 429
                  ? "WebDAV 服务器返回 429（请求受限或登录失败次数过多被临时锁定，请稍候再试）"
                  : `WebDAV 服务器返回 ${pres.statusCode}`;
                res.end(JSON.stringify({ error: errText, status: pres.statusCode }));
              }
            });
            pres.on("error", (err) => {
              cleanupWatchers();
              if (settled || res.headersSent || res.writableEnded) return;
              settled = true;
              res.writeHead(502, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "连接 WebDAV 失败：" + err.message }));
            });
          });
          preq.on("timeout", () => {
            cleanupWatchers();
            if (settled) return;
            if (!gotResponse && !forceFresh && !res.headersSent && !res.writableEnded) {
              settled = true;
              destroyAgentFreeSockets(getManagedAgent(u, "webdav"));
              preq.destroy();
              executePropfind(targetUrl, redirectCount, allowAuth, true).catch(err => {
                if (!res.headersSent && !res.writableEnded) {
                  res.writeHead(502, { "Content-Type": "application/json" });
                  res.end(JSON.stringify({ error: err.message }));
                }
              });
              return;
            }
            settled = true;
            preq.destroy();
            if (!res.headersSent && !res.writableEnded) {
              res.writeHead(504, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "WebDAV 连接超时" }));
            }
          });
          preq.on("error", (e) => {
            cleanupWatchers();
            if (settled) return;
            if (!gotResponse && !forceFresh && !res.headersSent && !res.writableEnded && isRetryableUpstreamError(e)) {
              settled = true;
              destroyAgentFreeSockets(getManagedAgent(u, "webdav"));
              executePropfind(targetUrl, redirectCount, allowAuth, true).catch(err => {
                if (!res.headersSent && !res.writableEnded) {
                  res.writeHead(502, { "Content-Type": "application/json" });
                  res.end(JSON.stringify({ error: err.message }));
                }
              });
              return;
            }
            settled = true;
            if (!res.headersSent && !res.writableEnded) {
              res.writeHead(502, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "连接 WebDAV 失败：" + e.message }));
            }
          });
          req.once("aborted", onResClose);
          res.once("close", onResClose);
          preq.write(propfindBody);
          preq.end();
        };

        await executePropfind(rawUrl);
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
      }
      return;
    }
    // WebDAV 操作桥接：PUT (上传备份)、DELETE (删除)、MOVE (重命名)、GET (读取备份)
    if (urlPath === "/api/webdav/op") {
      if (req.method !== "POST") {
        res.writeHead(405, { "Allow": "POST" }).end("Method not allowed");
        return;
      }
      try {
        const body = await readJson(req, 10 * 1024 * 1024); // 最多 10MB 备份文件
        const { op, url: rawUrl, destUrl: rawDestUrl, content = "", username = "", password = "" } = body;
        if (!rawUrl || !op) {
          res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "Missing required parameters" }));
          return;
        }

        const sendWebdavRequest = async (method, targetUrl, reqBody = null, extraHeaders = {}, redirectCount = 0, allowAuth = true, forceFresh = false, rateRetry = 0) => {
          if (redirectCount > 5) {
            throw Object.assign(new Error("WebDAV 重定向过多 (Too many redirects)"), { httpStatus: 502 });
          }

          const u = new URL(targetUrl);
          const resolved = await resolveSafeTarget(u);
          const lib = u.protocol === "https:" ? https : http;
          const agent = selectUpstreamAgent(u, "webdav", forceFresh);
          const headers = {
            "Host": u.host,
            "User-Agent": "AetherVR-WebDAV-Client/1.0",
            ...extraHeaders,
          };
          if (allowAuth && (username || password)) {
            headers["Authorization"] = "Basic " + Buffer.from(`${username}:${password}`).toString("base64");
          }
          if (reqBody != null) {
            headers["Content-Length"] = reqBody.length;
          }

          const options = {
            method,
            protocol: u.protocol,
            hostname: resolved.address,
            family: resolved.family,
            port: u.port || (u.protocol === "https:" ? 443 : 80),
            path: `${u.pathname}${u.search}`,
            headers,
            agent,
            timeout: 10000,
          };
          if (u.protocol === "https:" && !net.isIP(u.hostname)) options.servername = u.hostname;

          return await new Promise((resolve, reject) => {
            let gotResponse = false;
            let settled = false;
            const preq = lib.request(options, (pres) => {
              gotResponse = true;
              markUpstreamActivity(u, "webdav");
              if ([301, 302, 307, 308].includes(pres.statusCode) && pres.headers.location) {
                settled = true;
                pres.resume();
                const nextUrl = new URL(pres.headers.location, u);
                sendWebdavRequest(method, nextUrl.href, reqBody, extraHeaders, redirectCount + 1, allowAuth && nextUrl.origin === u.origin, false, rateRetry).then(resolve, reject);
                return;
              }
              if ((pres.statusCode === 429 || pres.statusCode === 503) && hasExplicitRetryAfter(pres.headers) && rateRetry < 2 && !res.writableEnded) {
                settled = true;
                pres.resume();
                const delayMs = parseRetryAfterMs(pres.headers, rateRetry);
                waitBackoff(delayMs, res, req).then((shouldContinue) => {
                  if (!shouldContinue) {
                    reject(Object.assign(new Error("请求已取消"), { httpStatus: 499 }));
                    return;
                  }
                  sendWebdavRequest(method, targetUrl, reqBody, extraHeaders, redirectCount, allowAuth, false, rateRetry + 1).then(resolve, reject);
                });
                return;
              }
              let respData = "";
              pres.setEncoding("utf8");
              pres.on("data", (chunk) => {
                markUpstreamActivity(u, "webdav");
                respData += chunk;
              });
              pres.on("end", () => {
                if (settled) return;
                settled = true;
                resolve({ status: pres.statusCode, data: respData, finalUrl: u.href });
              });
              pres.on("error", (e) => {
                if (settled) return;
                settled = true;
                reject(Object.assign(new Error("WebDAV 操作失败：" + e.message), { httpStatus: 502 }));
              });
            });
            preq.on("timeout", () => {
              if (settled) return;
              if (!gotResponse && !forceFresh) {
                settled = true;
                destroyAgentFreeSockets(getManagedAgent(u, "webdav"));
                preq.destroy();
                sendWebdavRequest(method, targetUrl, reqBody, extraHeaders, redirectCount, allowAuth, true).then(resolve, reject);
                return;
              }
              settled = true;
              preq.destroy();
              reject(Object.assign(new Error("WebDAV 操作超时"), { httpStatus: 504 }));
            });
            preq.on("error", (e) => {
              if (settled) return;
              if (!gotResponse && !forceFresh && isRetryableUpstreamError(e)) {
                settled = true;
                destroyAgentFreeSockets(getManagedAgent(u, "webdav"));
                sendWebdavRequest(method, targetUrl, reqBody, extraHeaders, redirectCount, allowAuth, true).then(resolve, reject);
                return;
              }
              settled = true;
              reject(Object.assign(new Error("WebDAV 操作失败：" + e.message), { httpStatus: 502 }));
            });
            if (reqBody) preq.write(reqBody);
            preq.end();
          });
        };

        let method = "GET";
        let reqBody = null;
        const extraHeaders = {};
        if (op === "upload") {
          method = "PUT";
          extraHeaders["Content-Type"] = "application/json; charset=utf-8";
          reqBody = Buffer.from(content, "utf8");
        } else if (op === "delete") {
          method = "DELETE";
        } else if (op === "move") {
          method = "MOVE";
          if (!rawDestUrl) {
            res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "Missing destUrl for move" }));
            return;
          }
          extraHeaders["Destination"] = rawDestUrl;
          extraHeaders["Overwrite"] = "T";
        } else if (op === "read") {
          method = "GET";
        } else {
          res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "Unsupported op: " + op }));
          return;
        }

        let result = await sendWebdavRequest(method, rawUrl, reqBody, extraHeaders);
        if (op === "upload" && (result.status === 404 || result.status === 409)) {
          const u = new URL(result.finalUrl || rawUrl);
          const parts = u.pathname.split("/").filter(Boolean);
          if (parts.length > 1) {
            let prefix = "";
            for (let i = 0; i < parts.length - 1; i += 1) {
              prefix += "/" + parts[i];
              const dirUrl = `${u.origin}${prefix}/`;
              const mkRes = await sendWebdavRequest("MKCOL", dirUrl);
              if ((mkRes.status >= 200 && mkRes.status < 300) || mkRes.status === 405 || mkRes.status === 403 || mkRes.status === 301) {
                continue;
              }
              if (mkRes.status === 401) {
                result = mkRes;
                break;
              }
            }
            if (result.status === 404 || result.status === 409) {
              result = await sendWebdavRequest(method, rawUrl, reqBody, extraHeaders);
            }
          }
        }

        if (result.status >= 200 && result.status < 300) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, status: result.status, data: result.data }));
        } else {
          res.writeHead(result.status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `WebDAV 服务器返回 ${result.status}`, status: result.status, details: result.data }));
        }
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(err.httpStatus || 400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
      }
      return;
    }
    if (urlPath === "/transcode/status") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({
        ffmpeg: FFMPEG_AVAILABLE,
        ffprobe: FFPROBE_AVAILABLE,
        transcode: VIDEO_ENCODER_AVAILABLE,
        active: Boolean(hlsSession),
        ready: Boolean(hlsSession && hlsSession.ready),
        encoder: VIDEO_ENCODER_NAME,
        hardware: USE_VAAPI || VIDEO_ENCODER_NAME === "h264_videotoolbox",
        device: USE_VAAPI ? VAAPI_DEVICE : null,
        quality: USE_VAAPI ? { mode: "CQP", qp: Number(VAAPI_QP) } : null,
        sourceRecovery: {
          idleTimeoutSeconds: Math.round(UPSTREAM_IDLE_TIMEOUT_MS / 1000),
          reconnect: true,
          maxRetries: 10,
        },
        hls: {
          mode: "rolling",
          segmentSeconds: HLS_SEGMENT_SECONDS,
          listSize: HLS_LIST_SIZE,
          windowSeconds: HLS_SEGMENT_SECONDS * HLS_LIST_SIZE,
        },
      }));
      return;
    }
    if (urlPath === "/probe") {
      if (req.method !== "POST") {
        res.writeHead(405, { "Allow": "POST" }).end("Method not allowed");
        return;
      }
      const origin = req.headers.origin;
      try {
        if (!origin || new URL(origin).host !== req.headers.host) {
          res.writeHead(403).end(JSON.stringify({ error: "Same-origin request required" }));
          return;
        }
      } catch {
        res.writeHead(403).end(JSON.stringify({ error: "Invalid Origin" }));
        return;
      }
      let target;
      let isLocalTarget = false;
      let probeCred = "";
      try {
        const body = await readJson(req);
        const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
        if (!rawUrl || rawUrl.length > 4096) throw new Error("Invalid video URL");
        const resolvedMedia = await resolveMediaTarget(rawUrl);
        target = resolvedMedia.target;
        isLocalTarget = resolvedMedia.isLocal;
        // WebDAV / 私有源需要 Basic 认证才能探测，凭据随请求体传入
        probeCred = encodeUpstreamCred(
          typeof body.username === "string" ? body.username : "",
          typeof body.password === "string" ? body.password : ""
        );
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
        return;
      }
      if (!FFPROBE_AVAILABLE) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "ffprobe is not available" }));
        return;
      }
      const ip = clientIp(req);
      const lastProbe = probeStarts.get(ip) || 0;
      if (Date.now() - lastProbe < PROBE_COOLDOWN_MS) {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "操作过于频繁" }));
        return;
      }
      sweepStaleEntries(probeStarts);
      probeStarts.set(ip, Date.now());
      if (isLocalTarget) {
        probeRemoteMedia(target, res, "", true);
        return;
      }
      // 先预检上游返回的是不是视频（OpenList 路径错误/签名过期会返回 JSON/HTML），
      // 不是视频时直接给出具体原因，而不是让 ffprobe/播放器报误导性错误
      preflightRemote(target, 0, probeCred).then((pf) => {
        if (pf && pf.error) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ preflight_error: pf.error }));
          return;
        }
        probeRemoteMedia(target, res, probeCred, false);
      });
      return;
    }
    if (urlPath.startsWith("/hls/")) {
      const parts = urlPath.slice(5).split("/");
      const session = hlsSession;
      const filename = parts[1] || "";
      if (!session || parts.length !== 2 || parts[0] !== session.id
          || !/^(index\.m3u8|segment-\d{6}\.ts)$/.test(filename)) {
        res.writeHead(404).end("Not found");
        return;
      }
      session.lastAccess = Date.now();
      const file = path.join(session.dir, filename);
      fs.stat(file, (err, stat) => {
        if (err || !stat.isFile()) return res.writeHead(404).end("Not found");
        res.writeHead(200, {
          "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
          "Cache-Control": "no-cache",
          "Content-Length": stat.size,
        });
        if (req.method === "HEAD") return res.end();
        const stream = fs.createReadStream(file);
        res.once("close", () => { if (!stream.destroyed) stream.destroy(); });
        stream.on("error", () => res.destroy()).pipe(res);
      });
      return;
    }
    if (urlPath === "/proxy") {
      const sp = new URL(req.url, "http://local").searchParams;
      const target = sp.get("url");
      if (!target) {
        res.writeHead(400).end("Missing url parameter");
        return;
      }
      // cred: 服务端内部（ffprobe/ffmpeg）转发 WebDAV Basic 认证用
      proxyVideo(target, req, res, 0, sp.get("cred") || null);
      return;
    }
    // ── 图片缓存管理（仅 --local-fs 桌面端；海报墙备份导入预热/清除）──
    // POST /api/imgcache        { token, url, data(base64) } 把图片写入本地缓存
    // POST /api/imgcache/clear  { token }                     清空图片缓存
    if (LOCAL_FS && (urlPath === "/api/imgcache" || urlPath === "/api/imgcache/clear")) {
      const send403 = () => { res.writeHead(403).end("Forbidden"); };
      if (urlPath === "/api/imgcache/clear") {
        try {
          const body = await readJson(req, 4096);
          if (body.token !== LOCAL_TOKEN) return send403();
          await fs.promises.rm(LOCAL_IMG_CACHE_DIR, { recursive: true, force: true });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }
      try {
        const body = await readJson(req, 64 * 1024 * 1024);
        if (body.token !== LOCAL_TOKEN) return send403();
        const rawUrl = String(body.url || "");
        const data = String(body.data || "");
        if (!rawUrl || !data) throw new Error("缺少 url 或 data");
        // 由展示 URL 反推缓存 key：/local?path=X → local:X；/proxy?url=Y → proxy:Y；
        // 裸 http(s) 地址（旧快照）→ proxy:裸地址
        let key = "";
        let ext = "";
        const u = new URL(rawUrl, "http://local");
        if (u.pathname === "/local") {
          const p = u.searchParams.get("path") || "";
          key = "local:" + p;
          ext = path.extname(p).toLowerCase();
        } else if (u.pathname === "/proxy") {
          const inner = u.searchParams.get("url") || "";
          key = "proxy:" + inner;
          ext = path.extname(new URL(inner, "http://local").pathname).toLowerCase();
        } else {
          key = "proxy:" + rawUrl;
          ext = path.extname(u.pathname).toLowerCase();
        }
        if (!key || !IMAGE_CACHE_EXTS.has(ext)) throw new Error("不支持的图片地址");
        const buf = Buffer.from(data, "base64");
        if (!buf.length) throw new Error("图片数据为空");
        await fs.promises.mkdir(LOCAL_IMG_CACHE_DIR, { recursive: true });
        await fs.promises.writeFile(imageCacheFile(key, ext), buf);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }
    // ── 本地磁盘文件（仅 --local-fs，即 Electron 桌面端；需携带访问令牌）──
    if (LOCAL_FS && urlPath === "/local") {
      const sp = new URL(req.url, "http://local").searchParams;
      if (sp.get("token") !== LOCAL_TOKEN) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      const target = sp.get("path") || "";
      // 海报墙封面/预览图也走 /local：除视频外补上常见图片类型
      const ext = path.extname(target).toLowerCase();
      const type = VIDEO_MIME[ext] || MIME[ext] || "application/octet-stream";
      // 图片缓存优先：命中直接返回，完全不访问磁盘/网络（NAS 不在线也能出图）
      if (IMAGE_CACHE_EXTS.has(ext) && !req.headers.range) {
        const cached = await readImageCache("local:" + target, ext);
        if (cached) {
          const lastMod = new Date(cached.mtimeMs).toUTCString();
          if (req.headers["if-modified-since"] === lastMod) { res.writeHead(304).end(); return; }
          res.writeHead(200, {
            "Content-Type": type, "Content-Length": cached.data.length,
            "Cache-Control": "no-cache", "Last-Modified": lastMod,
          });
          if (req.method === "HEAD") return res.end();
          return res.end(cached.data);
        }
      }
      let stat;
      try {
        stat = await fs.promises.stat(target);
        if (!stat.isFile()) throw new Error("not a file");
      } catch {
        res.writeHead(404).end("Not found");
        return;
      }
      const base = {
        "Content-Type": type,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-cache",
        "Last-Modified": new Date(stat.mtimeMs).toUTCString(),
      };
      // 条件请求：内容没变直接 304，省下整个响应体（海报墙几百张封面）
      if (req.headers["if-modified-since"] === base["Last-Modified"]) {
        res.writeHead(304).end();
        return;
      }
      // 图片未缓存：读源文件 → 写入本地缓存 → 返回（之后完全不再访问线上）
      if (IMAGE_CACHE_EXTS.has(ext) && !req.headers.range) {
        try {
          const buf = await fs.promises.readFile(target);
          writeImageCache(imageCacheFile("local:" + target, ext), buf);   // 后台落盘，不阻塞响应
          res.writeHead(200, { ...base, "Content-Length": buf.length });
          if (req.method === "HEAD") return res.end();
          return res.end(buf);
        } catch { /* 读失败则回落到下面的流式传输 */ }
      }
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range);
        let start = NaN;
        let end = stat.size - 1;
        if (m) {
          if (m[1]) {
            start = parseInt(m[1], 10);
            if (m[2]) end = Math.min(parseInt(m[2], 10), stat.size - 1);
          } else if (m[2]) {
            start = Math.max(0, stat.size - parseInt(m[2], 10));
          }
        }
        if (!Number.isFinite(start) || start > end || start >= stat.size) {
          res.writeHead(416, { "Content-Range": `bytes */${stat.size}` }).end();
          return;
        }
        res.writeHead(206, {
          ...base,
          "Content-Range": `bytes ${start}-${end}/${stat.size}`,
          "Content-Length": end - start + 1,
        });
        if (req.method === "HEAD") return res.end();
        const stream = fs.createReadStream(target, { start, end });
        if (VIDEO_MIME[ext]) trackMediaStream(stream, res);
        res.once("close", () => { if (!stream.destroyed) stream.destroy(); });
        stream.on("error", () => res.destroy()).pipe(res);
      } else {
        res.writeHead(200, { ...base, "Content-Length": stat.size });
        if (req.method === "HEAD") return res.end();
        const stream = fs.createReadStream(target);
        if (VIDEO_MIME[ext]) trackMediaStream(stream, res);
        res.once("close", () => { if (!stream.destroyed) stream.destroy(); });
        stream.on("error", () => res.destroy()).pipe(res);
      }
      return;
    }
    if (urlPath === "/") urlPath = "/index.html";
    const file = publicFilePath(urlPath);
    if (!file) {
      res.writeHead(404).end("Not found");
      return;
    }
    fs.realpath(file, (realPathError, realFile) => {
      const insidePublicRoot = !realPathError
        && realFile.startsWith(`${REAL_PUBLIC_ROOT}${path.sep}`)
        && (!urlPath.startsWith("/vendor/") || realFile.startsWith(`${REAL_VENDOR_ROOT}${path.sep}`));
      if (!insidePublicRoot) {
        res.writeHead(404).end("Not found");
        return;
      }
      fs.readFile(realFile, (err, data) => {
        if (err) {
          res.writeHead(404).end("Not found");
          return;
        }
        // 桌面端：把 /local 访问令牌注入 index.html 的 "__LOCAL_TOKEN__" 占位符
        // （只替换带引号的字面量，保留 window.__LOCAL_TOKEN__ 变量名本身）
        if (LOCAL_FS && urlPath === "/index.html") {
          data = Buffer.from(data.toString("utf8").split('"__LOCAL_TOKEN__"').join(JSON.stringify(LOCAL_TOKEN)));
        }
        // 首页版本号单一来源：package.json；静态部署由 Pages 工作流做同样替换
        if (urlPath === "/index.html") {
          data = Buffer.from(data.toString("utf8").split("__APP_VERSION__").join(APP_VERSION));
        }
        res.writeHead(200, {
          "Content-Type": MIME[path.extname(realFile).toLowerCase()] || "application/octet-stream",
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
        });
        if (req.method === "HEAD") return res.end();
        res.end(data);
      });
    });
  };

function isLoopbackHost(host) {
  if (host === "localhost" || host === "::1") return true;
  return net.isIP(host) === 4 && host.split(".")[0] === "127";
}

/* 启动 HTTP 服务。resolve { server, host, port, localToken, ipv6Server? }；
 * listen 失败（如端口被占）时 reject，由调用方决定报错还是换端口重试。 */
function startServer({ host = "127.0.0.1", port = 7100, localFs = false, localToken = "", trustProxy = false } = {}) {
  return new Promise((resolve, reject) => {
    HOST = host;
    PORT = port;
    LOCAL_FS = localFs;
    LOCAL_TOKEN = localToken;
    TRUST_PROXY = trustProxy;
    RELAX_LOCAL = LOCAL_FS;
    if (LOCAL_FS && !LOCAL_TOKEN) LOCAL_TOKEN = crypto.randomBytes(16).toString("hex");

    const server = http.createServer(requestHandler);
    server.once("error", reject);

    const done = (ipv6Server = null) => {
      const actualPort = server.address().port;
      PORT = actualPort;
      const close = () => {
        stopHlsSession();
        destroyAllUpstreamAgents();
        try { server.close(); } catch { /* ignore */ }
        try { ipv6Server?.close(); } catch { /* ignore */ }
      };
      resolve({ server, host: HOST, port: actualPort, localToken: LOCAL_TOKEN, ipv6Server, close });
    };

    // "localhost" may resolve to ::1 only. Never bind the unspecified address
    // (all interfaces) here: listen on both loopbacks instead, sharing one handler.
    if (HOST === "localhost" || HOST === "::1") {
      server.listen(PORT, "127.0.0.1", () => {
        const actualPort = server.address().port;
        const ipv6Server = http.createServer(requestHandler);
        // 部分系统禁用了 IPv6。此时不能一直等待 ::1 的 listen 回调：
        // IPv4 loopback 已经可用，直接完成启动即可。
        ipv6Server.once("error", (err) => {
          console.warn(`IPv6 loopback unavailable (${err.code || err.message}); continuing on 127.0.0.1 only`);
          done();
        });
        ipv6Server.listen(actualPort, "::1", () => {
          console.log(`VR Player running at http://localhost:${actualPort}/ (loopback only: 127.0.0.1 & ::1)`);
          done(ipv6Server);
        });
      });
    } else {
      if (LOCAL_FS && !isLoopbackHost(HOST)) {
        console.warn("⚠️  WARNING: --local-fs is active on a non-loopback host — " +
          "the token-protected /local endpoint is reachable from the network. " +
          "Do NOT expose this server to untrusted networks.");
      }
      server.listen(PORT, HOST, () => {
        console.log(`VR Player running at http://${HOST}:${server.address().port}/`);
        done();
      });
    }
  });
}

module.exports = { startServer, FFPROBE_AVAILABLE };

if (require.main === module) {
  const cliHost = arg("host", "127.0.0.1");
  const cliPort = Number(arg("port", 7100));
  if (!Number.isInteger(cliPort) || cliPort < 1 || cliPort > 65535) {
    console.error(`Error: --port must be an integer between 1 and 65535 (got "${arg("port", "")}")`);
    process.exit(1);
  }
  startServer({
    host: cliHost,
    port: cliPort,
    localFs: args.includes("--local-fs"),
    localToken: arg("local-token", ""),
    trustProxy: args.includes("--trust-proxy"),
  }).catch((err) => {
    console.error(`Server failed to start on ${cliHost}:${cliPort}: ${err.message}`);
    process.exit(1);
  });
}
