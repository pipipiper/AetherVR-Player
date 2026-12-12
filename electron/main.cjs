/* AetherVR Player —— Electron 主进程（Windows / macOS）
 *
 * 架构：主进程内嵌启动 server.js（随机空闲端口，仅监听 127.0.0.1，
 * 开启 --local-fs 本地文件流式接口），渲染层加载 http://127.0.0.1:<port>/，
 * 因此代理、编码探测、服务器转码等能力与网页版完全一致。
 *
 * 通过 preload 暴露 window.vrDesktop：
 *   - openDpl()          弹出系统对话框选 .dpl，返回 { name, data(base64) }
 *   - checkPaths(paths)  批量检查磁盘路径是否存在，返回 { path: { exists, size } }
 *   - platform           process.platform
 */
const { app, BrowserWindow, Menu, dialog, ipcMain, safeStorage } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { startServer } = require(path.join(__dirname, '..', 'server.js'));

// Electron 自带的 Chromium 与用户安装的 Chrome/Edge 不是同一个运行时。
// Windows 上明确开启系统平台视频解码，避免高分辨率 HEVC 被错误地落到
// Electron 不包含的 FFmpeg 软件解码器后直接报 MEDIA_ERR_SRC_NOT_SUPPORTED。
// PlatformHEVCDecoderSupport 在新 Chromium 中已默认开启；保留显式开关可兼容
// 仍使用旧特性门控的 Electron 版本，未知开关会被 Chromium 安全忽略。
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('enable-accelerated-video-decode');
  app.commandLine.appendSwitch('enable-features', 'PlatformHEVCDecoderSupport');
  // VR 画面会把解码帧上传给 WebGL VideoTexture；DComp 视频 overlay/零拷贝
  // swap-chain 不能稳定地作为 WebGL 纹理源，8K HEVC 上可能直接黑屏或解码失败。
  // 禁用的只是视频 overlay，D3D11 硬解与 WebGL/GPU 合成仍保持开启。
  app.commandLine.appendSwitch('disable-direct-composition-video-overlays');
}

// macOS：禁用 Chromium NetworkService / OSCrypt 访问系统“登录”钥匙串，
// 根治无开发者 ID 公证签名重打包或登录钥匙串密码不同步时反复弹出
// “想要使用你储存在钥匙串的 aethervr-player Safe Storage” 授权框。
if (process.platform === 'darwin') {
  app.commandLine.appendSwitch('use-mock-keychain');
  app.commandLine.appendSwitch('password-store', 'basic');
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

// localStorage 按源（http://127.0.0.1:<port>）隔离：端口必须固定，
// 否则每次启动都是新源，收藏夹/播放列表持久化会丢。被占用时才退回随机端口。
const PREFERRED_PORT = 17395;

// 所有 IPC 统一做 sender 同源校验：只信任本窗口加载的 127.0.0.1/localhost
// 页面，防止被注入内容或第三方页面直接调用本地文件读写/ SMB 能力。
const originalIpcHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => originalIpcHandle(channel, (event, ...args) => {
  let host = '';
  try {
    host = new URL((event.senderFrame && event.senderFrame.url) || '').hostname;
  } catch { host = ''; }
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new Error('Untrusted IPC sender');
  }
  return listener(event, ...args);
});

let mainWindow = null;
let serverHandle = null;

// 支持双击视频 / .dpl 文件启动或唤醒应用
const OPEN_FILE_RE = /\.(mp4|m4v|webm|mov|mkv|avi|ts|m2ts|flv|wmv|mpg|mpeg|3gp|ogv|ogg|dpl)$/i;
const pendingOpenFiles = [];
function collectOpenFilesFromArgv(argv) {
  const out = [];
  for (const arg of (Array.isArray(argv) ? argv : [])) {
    if (typeof arg !== 'string' || !arg || arg.startsWith('-')) continue;
    if (!OPEN_FILE_RE.test(arg)) continue;
    try {
      const resolved = path.resolve(arg);
      if (fs.statSync(resolved).isFile()) out.push(resolved);
    } catch { /* 忽略不存在的路径 */ }
  }
  return out;
}
function enqueueOpenFiles(files) {
  const list = (Array.isArray(files) ? files : [files]).filter((p) => typeof p === 'string' && p);
  if (!list.length) return;
  for (const p of list) {
    if (!pendingOpenFiles.includes(p)) pendingOpenFiles.push(p);
  }
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoadingMainFrame()) {
    const batch = pendingOpenFiles.splice(0, pendingOpenFiles.length);
    if (batch.length) mainWindow.webContents.send('app:openFiles', batch);
  }
}

app.on('open-file', (event, filePath) => {
  event.preventDefault();
  if (filePath && OPEN_FILE_RE.test(filePath)) enqueueOpenFiles([filePath]);
});

async function start() {
  // /local 接口访问令牌：每次启动随机生成，随 index.html 注入页面
  const localToken = crypto.randomBytes(16).toString('hex');
  // 先尝试固定端口；listen 失败（被占用/竞态）则退回随机空闲端口
  let port = PREFERRED_PORT;
  try {
    serverHandle = await startServer({ host: '127.0.0.1', port, localFs: true, localToken });
  } catch {
    port = await findFreePort();
    try {
      serverHandle = await startServer({ host: '127.0.0.1', port, localFs: true, localToken });
    } catch (err) {
      dialog.showErrorBox('AetherVR Player', `内嵌服务器启动失败：${err.message}`);
      app.quit();
      return;
    }
  }

  ipcMain.handle('dpl:open', async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '打开 DPL 播放列表',
      properties: ['openFile'],
      filters: [{ name: 'DPL 播放列表', extensions: ['dpl'] }],
    });
    if (r.canceled || !r.filePaths.length) return null;
    const file = r.filePaths[0];
    return { name: path.basename(file), path: file, data: fs.readFileSync(file).toString('base64') };
  });

  // ── 应用配置（保存目录、打开的页签）：存 userData 下的 JSON，
  //    与 localStorage 解耦——即使端口被占用退回随机端口，配置也不丢 ──
  const cfgFile = () => path.join(app.getPath('userData'), 'vr-player-config.json');
  // 旧品牌「VR 播放器」的 userData 目录（改名后迁移配置用）
  const legacyCfgFile = () => path.join(
    process.platform === 'darwin'
      ? path.join(app.getPath('home'), 'Library', 'Application Support', 'VR 播放器')
      : app.getPath('appData'),
    process.platform === 'darwin' ? 'vr-player-config.json' : path.join('VR 播放器', 'vr-player-config.json'));
  ipcMain.handle('cfg:read', () => {
    try { return JSON.parse(fs.readFileSync(cfgFile(), 'utf8')); } catch { /* 尝试旧目录 */ }
    try {
      const legacy = JSON.parse(fs.readFileSync(legacyCfgFile(), 'utf8'));
      // 迁移到新目录，下次直接读新文件
      try { fs.writeFileSync(cfgFile(), JSON.stringify(legacy)); } catch { /* 忽略 */ }
      return legacy;
    } catch { return {}; }
  });
  ipcMain.handle('cfg:write', (event, obj) => {
    try {
      fs.writeFileSync(cfgFile(), JSON.stringify(obj && typeof obj === 'object' ? obj : {}));
      return true;
    } catch { return false; }
  });

  // 持久化镜像：避免 17395 端口被占用退回随机端口时，按源隔离的 localStorage 暂时丢失
  const storageFile = () => path.join(app.getPath('userData'), 'vr-player-storage.json');
  ipcMain.handle('storage:read', () => {
    try {
      const data = JSON.parse(fs.readFileSync(storageFile(), 'utf8'));
      return data && typeof data === 'object' ? data : {};
    } catch { return {}; }
  });
  ipcMain.handle('storage:write', (event, obj) => {
    try {
      const target = storageFile();
      const tmp = target + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(obj && typeof obj === 'object' ? obj : {}));
      fs.renameSync(tmp, target);
      return true;
    } catch { return false; }
  });

  // 文件源密码：Windows 走系统 DPAPI (safeStorage)；macOS 改用 userData 下 0o600
  // 独立 AES-256-GCM 密钥库，彻底脱离“登录”钥匙串 ACL（避免重打包/密码不匹配反复弹窗）。
  const credentialsFile = () => path.join(app.getPath('userData'), 'vr-player-credentials.json');
  const credentialsKeyFile = () => path.join(app.getPath('userData'), '.credentials.key');
  const useKeychainStorage = () => process.platform !== 'darwin' && safeStorage.isEncryptionAvailable();
  let cachedCredentialsSerialized = null;

  function normalizeCredentialsPayload(payload) {
    const clean = {};
    if (payload && typeof payload === 'object') {
      for (const key of Object.keys(payload).sort()) {
        const val = payload[key];
        if (typeof val === 'string' && val) clean[key] = val;
      }
    }
    return clean;
  }

  function getOrCreateLocalVaultKey() {
    const keyPath = credentialsKeyFile();
    try {
      const existing = fs.readFileSync(keyPath);
      if (existing.length === 32) return existing;
    } catch { /* 首次创建 */ }
    const fresh = crypto.randomBytes(32);
    const tmp = keyPath + '.tmp';
    fs.writeFileSync(tmp, fresh, { mode: 0o600 });
    fs.renameSync(tmp, keyPath);
    try { fs.chmodSync(keyPath, 0o600); } catch {}
    return fresh;
  }

  ipcMain.handle('credentials:read', () => {
    try {
      const target = credentialsFile();
      if (!fs.existsSync(target)) {
        cachedCredentialsSerialized = '{}';
        return {};
      }
      if (cachedCredentialsSerialized !== null) {
        return JSON.parse(cachedCredentialsSerialized);
      }
      const envelope = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (!envelope || typeof envelope.encrypted !== 'string') return {};
      let parsed = {};
      if (envelope.version === 2) {
        const key = getOrCreateLocalVaultKey();
        const iv = Buffer.from(String(envelope.iv || ''), 'base64');
        const tag = Buffer.from(String(envelope.tag || ''), 'base64');
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        const plain = Buffer.concat([
          decipher.update(Buffer.from(envelope.encrypted, 'base64')),
          decipher.final(),
        ]).toString('utf8');
        parsed = normalizeCredentialsPayload(JSON.parse(plain));
      } else if (useKeychainStorage()) {
        parsed = normalizeCredentialsPayload(
          JSON.parse(safeStorage.decryptString(Buffer.from(envelope.encrypted, 'base64')).toString('utf8'))
        );
      } else {
        // macOS 旧版 version=1 依赖钥匙串，禁用钥匙串后安全跳过不触发系统弹窗
        parsed = {};
      }
      cachedCredentialsSerialized = JSON.stringify(parsed);
      return parsed;
    } catch { return {}; }
  });
  ipcMain.handle('credentials:write', (event, payload) => {
    try {
      const clean = normalizeCredentialsPayload(payload);
      const serialized = JSON.stringify(clean);
      const target = credentialsFile();
      if (serialized === cachedCredentialsSerialized && (serialized === '{}' || fs.existsSync(target))) {
        return { ok: true };
      }
      if (serialized === '{}') {
        try { if (fs.existsSync(target)) fs.unlinkSync(target); } catch {}
        cachedCredentialsSerialized = '{}';
        return { ok: true };
      }
      const temporary = target + '.tmp';
      if (useKeychainStorage()) {
        const encrypted = safeStorage.encryptString(serialized).toString('base64');
        fs.writeFileSync(temporary, JSON.stringify({ version: 1, encrypted }), { mode: 0o600 });
      } else {
        const key = getOrCreateLocalVaultKey();
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
        const encrypted = Buffer.concat([cipher.update(serialized, 'utf8'), cipher.final()]).toString('base64');
        const tag = cipher.getAuthTag().toString('base64');
        fs.writeFileSync(temporary, JSON.stringify({
          version: 2,
          iv: iv.toString('base64'),
          tag,
          encrypted,
        }), { mode: 0o600 });
      }
      fs.renameSync(temporary, target);
      try { fs.chmodSync(target, 0o600); } catch {}
      cachedCredentialsSerialized = serialized;
      return { ok: true };
    } catch (error) { return { ok: false, error: error.message }; }
  });

  ipcMain.handle('smb:resolveUNC', async (event, payload) => {
    const unc = String((payload && payload.unc) || '');
    if (!/^\\\\[^\\]+\\[^\\]+/.test(unc)) return { ok: false, error: '无效 SMB UNC 路径' };
    try {
      const stat = await fs.promises.stat(unc);
      return { ok: true, localPath: unc, isDirectory: stat.isDirectory() };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });

  // ── 播放列表库：播放列表与收藏夹以 dpl 文件形式存放在用户选择的目录 ──
  // 选择保存目录
  ipcMain.handle('lib:pickDir', async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择播放列表保存位置',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths.length) return null;
    return r.filePaths[0];
  });
  // 列出目录下的 .dpl 文件：[{ name, path }]
  ipcMain.handle('lib:list', async (event, dir) => {
    try {
      const files = await fs.promises.readdir(dir);
      return files
        .filter((f) => /\.dpl$/i.test(f))
        .map((f) => ({ name: f.replace(/\.dpl$/i, ''), path: path.join(dir, f) }))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true }));
    } catch {
      return [];
    }
  });
  // 按路径读取 dpl：{ name, path, data(base64) }，失败返回 null
  ipcMain.handle('lib:read', async (event, p) => {
    try {
      const data = await fs.promises.readFile(p);
      return { name: path.basename(p).replace(/\.dpl$/i, ''), path: p,
        data: data.toString('base64') };
    } catch {
      return null;
    }
  });
  // 按路径写入 dpl（不存在则创建）：成功返回 true
  ipcMain.handle('lib:write', (event, payload) => {
    try {
      const { path: p, data } = payload || {};
      if (!p) return false;
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, Buffer.from(String(data || ''), 'base64'));
      return true;
    } catch {
      return false;
    }
  });

  // 导出 dpl：系统保存对话框 + 写文件，返回保存路径（取消返回 null）
  ipcMain.handle('dpl:save', async (event, payload) => {
    const { name, data } = payload || {};
    const r = await dialog.showSaveDialog(mainWindow, {
      title: '导出 DPL 播放列表',
      defaultPath: name || '播放列表.dpl',
      filters: [{ name: 'DPL 播放列表', extensions: ['dpl'] }],
    });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, Buffer.from(String(data || ''), 'base64'));
    return r.filePath;
  });

  // 批量选择本地视频：返回 [{ path, name, size }]
  ipcMain.handle('files:pick', async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择视频文件（可多选）',
      properties: ['openFile', 'multiSelections'],
      filters: [{
        name: '视频文件',
        extensions: ['mp4', 'm4v', 'webm', 'mov', 'mkv', 'avi', 'ts', 'm2ts', 'flv', 'wmv', '3gp', 'ogv', 'ogg'],
      }],
    });
    if (r.canceled) return [];
    return r.filePaths.map((p) => {
      let size = 0;
      try { size = fs.statSync(p).size; } catch { /* 忽略读取失败的条目 */ }
      return { path: p, name: path.basename(p), size };
    });
  });

  // 异步 + 并发限制 + 单路径超时：Windows 下 SMB/网络盘路径 stat 可能卡住数秒，
  // 同步调用会冻结整个主进程（所有 IPC 停摆、界面假死），此处绝不阻塞事件循环
  ipcMain.handle('fs:check', async (event, paths) => {
    const out = {};
    const list = (Array.isArray(paths) ? paths : []).slice(0, 5000)
      .filter((p) => typeof p === 'string' && p);
    const CONCURRENCY = 8, TIMEOUT_MS = 3000;
    let idx = 0;
    async function worker() {
      while (idx < list.length) {
        const p = list[idx++];
        try {
          const st = await Promise.race([
            fs.promises.stat(p),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), TIMEOUT_MS)),
          ]);
          out[p] = { exists: st.isFile(), size: st.size };
        } catch {
          out[p] = { exists: false, size: 0 };
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, list.length) }, worker));
    return out;
  });

  // 列出目录下的视频文件（临时播放列表自动收录同文件夹视频用）：
  // [{ path, name, size }]，按中文数字序排序；失败返回 []
  const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.webm', '.mkv', '.avi', '.mov', '.ts', '.m2ts', '.flv', '.wmv', '.mpg', '.mpeg', '.3gp']);
  ipcMain.handle('fs:listVideos', async (event, dir) => {
    try {
      if (typeof dir !== 'string' || !dir) return [];
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      const out = [];
      for (const ent of entries) {
        if (!ent.isFile() || ent.name.startsWith('.')) continue;
        if (!VIDEO_EXTS.has(path.extname(ent.name).toLowerCase())) continue;
        const full = path.join(dir, ent.name);
        let size = 0;
        try { size = (await fs.promises.stat(full)).size; } catch { /* 跳过读取失败的项大小 */ }
        out.push({ path: full, name: ent.name, size });
      }
      out.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true }));
      return out;
    } catch {
      return [];
    }
  });

  // 让前端诊断面板能够区分“没有 HEVC 解码器”和“GPU 被禁用/回退”。
  // getGPUInfo 可能因驱动或沙箱失败，因此始终返回一个可序列化结果。
  // ── SMB 支持（仅桌面端；浏览器无法直连 SMB 协议）──────────────
  // 做法：用系统自带能力访问 SMB，不引入任何第三方依赖。
  //  macOS：smbutil view / smbutil ls，或挂载到临时目录后按本地文件读
  //  Windows：net use / dir，或已映射的网络驱动器
  const SMB_VIDEO_EXTS = new Set(['.mp4', '.m4v', '.webm', '.mkv', '.avi', '.mov',
    '.ts', '.m2ts', '.flv', '.wmv', '.mpg', '.mpeg', '.3gp']);

  // encoding：子进程输出编码。Windows 的 net.exe 始终以系统 OEM/GBK 代码页输出，
  // 直接按 UTF-8 解码会把中文共享名变成乱码（乱码共享名随后 net use 也连不上）
  function runCommand(cmd, args, timeoutMs = 20000, encoding = 'utf8', extraEnv = null) {
    return new Promise((resolve) => {
      let child;
      try {
        const spawnOpts = { windowsHide: true };
        if (extraEnv) spawnOpts.env = { ...process.env, ...extraEnv };
        child = require('child_process').spawn(cmd, args, spawnOpts);
      } catch (err) {
        resolve({ ok: false, stdout: '', stderr: err.message });
        return;
      }
      const stdoutChunks = [];
      const stderrChunks = [];
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      }, timeoutMs);
      child.stdout.on('data', (d) => { stdoutChunks.push(d); });
      child.stderr.on('data', (d) => { stderrChunks.push(d); });
      const decode = (chunks) => {
        const buf = Buffer.concat(chunks);
        try { return new TextDecoder(encoding).decode(buf); }
        catch { return buf.toString(); }
      };
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ ok: false, stdout: decode(stdoutChunks), stderr: err.message });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ ok: code === 0, stdout: decode(stdoutChunks), stderr: decode(stderrChunks) });
      });
    });
  }

  // Windows SMB 认证辅助：
  // net.exe 会把以 / 或 - 开头的密码误当作命令行开关；遇到此类密码时改走
  // WScript.Network.MapNetworkDrive，并通过环境变量传递口令，避免参数解析失败与注入风险。
  function connectWinSmbShare(unc, user, pass) {
    if (pass && (pass.startsWith('/') || pass.startsWith('-'))) {
      const psScript = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        '$net = New-Object -ComObject WScript.Network',
        'if ($env:AETHER_SMB_USER) { $net.MapNetworkDrive("", $env:AETHER_SMB_UNC, $false, $env:AETHER_SMB_USER, $env:AETHER_SMB_PASS) }',
        'else { $net.MapNetworkDrive("", $env:AETHER_SMB_UNC, $false) }',
      ].join('; ');
      return runCommand(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        20000,
        'utf8',
        { AETHER_SMB_UNC: unc, AETHER_SMB_USER: user || '', AETHER_SMB_PASS: pass }
      );
    }
    const args = ['use', unc];
    if (pass) args.push(pass);
    if (user) args.push(`/user:${user}`);
    return runCommand('net', args, 20000, 'gbk');
  }

  // 列出 SMB 服务器上的共享名
  ipcMain.handle('smb:listShares', async (event, payload) => {
    const host = String((payload && payload.host) || '').trim();
    const user = String((payload && payload.user) || '').trim();
    const pass = String((payload && payload.password) || '');
    if (!host) return { ok: false, error: '缺少服务器地址', shares: [] };
    if (process.platform === 'darwin') {
      // smbutil view -g //[user[:pass]@]host（用户名/密码需 URL 编码，避免 @/:/ 破坏解析）
      const encUser = encodeURIComponent(user);
      const encPass = encodeURIComponent(pass);
      const auth = user ? `${encUser}${pass ? ':' + encPass : ''}@` : '';
      const target = `//${auth}${host}`;
      const r = await runCommand('smbutil', ['view', '-g', target]);
      if (!r.ok) {
        return { ok: false, error: (r.stderr || 'smbutil 调用失败').trim(), shares: [] };
      }
      const shares = r.stdout.split(/\r?\n/)
        .map((line) => {
          const m = /^(.+?)\s+(Disk|IPC)\b/.exec(line.trim());
          return m && m[2] === 'Disk' ? m[1].trim() : null;
        })
        .filter(Boolean);
      return { ok: true, shares };
    }
    if (process.platform === 'win32') {
      // 若提供了账号密码，先建立 IPC$ 凭据会话，避免禁用匿名访问的 NAS 拒绝 net view
      if (user) {
        await connectWinSmbShare(`\\\\${host}\\IPC$`, user, pass);
      }
      // net view \\host（net.exe 输出为系统 GBK 代码页，按 GBK 解码保中文共享名）
      const r = await runCommand('net', ['view', `\\\\${host}`], 20000, 'gbk');
      if (!r.ok) {
        return { ok: false, error: (r.stderr || 'net view 失败').trim(), shares: [] };
      }
      const shares = r.stdout.split(/\r?\n/)
        .map((line) => {
          const m = /^(.+?)\s+Disk\b/i.exec(line.trim());
          return m ? m[1].trim() : null;
        })
        .filter(Boolean);
      return { ok: true, shares };
    }
    return { ok: false, error: 'SMB 仅在 macOS 与 Windows 桌面端可用', shares: [] };
  });

  function statWithTimeout(targetPath, timeoutMs = 3000) {
    return Promise.race([
      fs.promises.stat(targetPath),
      new Promise((_, reject) => setTimeout(() => reject(new Error('SMB stat timeout')), timeoutMs)),
    ]);
  }

  // 判断目录是否为独立的已挂载点（macOS 下挂载点的 st_dev 与其父目录不同）
  async function isMacMountPoint(dir) {
    try {
      const [dirStat, parentStat] = await Promise.all([
        statWithTimeout(dir, 3000),
        statWithTimeout(path.dirname(dir), 3000),
      ]);
      return dirStat.isDirectory() && dirStat.dev !== parentStat.dev;
    } catch {
      return false;
    }
  }

  // 挂载/连接 SMB 共享（Windows 建立 net use 会话，macOS 挂载到临时目录）
  ipcMain.handle('smb:connectShare', async (event, payload) => {
    const host = String((payload && payload.host) || '').trim();
    const share = String((payload && payload.share) || '').trim().replace(/^[\\/]+|[\\/]+$/g, '');
    const user = String((payload && payload.user) || '').trim();
    const pass = String((payload && payload.password) || '');
    if (!host || !share) return { ok: false, error: '缺少主机或共享名' };

    if (process.platform === 'win32') {
      const unc = `\\\\${host}\\${share}`;
      const r = await connectWinSmbShare(unc, user, pass);
      // net use / MapNetworkDrive 如果已经连过可能会报错但实际可用，尝试直接 stat unc
      try {
        await fs.promises.stat(unc);
        return { ok: true, localPath: unc };
      } catch (err) {
        if (r.ok) return { ok: true, localPath: unc };
        return { ok: false, error: (r.stderr || err.message || '连接 SMB 共享失败').trim() };
      }
    }

    if (process.platform === 'darwin') {
      // 加入短哈希后缀，防止中文共享名被替换为下划线后发生目录冲突
      const prefix = `${host}_${share}`.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
      const hash = crypto.createHash('sha1').update(`${host}\0${share}\0${user}`).digest('hex').slice(0, 10);
      const mountDir = path.join('/tmp', 'aethervr-smb', `${prefix}_${hash}`);
      try { await fs.promises.mkdir(mountDir, { recursive: true }); } catch {}

      // 只有 mountDir 确实是挂载点时才直接复用（空挂载目录不能视为已挂载）
      if (await isMacMountPoint(mountDir)) {
        return { ok: true, localPath: mountDir };
      }

      // 若残留僵死/断线挂载点会导致 mount_smbfs 直接失败，先强制卸载恢复目录
      try {
        await statWithTimeout(mountDir, 2000);
      } catch {
        await runCommand('diskutil', ['unmount', 'force', mountDir], 5000);
        await runCommand('umount', ['-f', mountDir], 3000);
        try { await fs.promises.mkdir(mountDir, { recursive: true }); } catch {}
      }

      // 构造 mount_smbfs //user:pass@host/share mountDir
      const effectiveUser = user || (pass ? 'guest' : '');
      const encUser = encodeURIComponent(effectiveUser);
      const encPass = encodeURIComponent(pass);
      const auth = effectiveUser ? `${encUser}${pass ? ':' + encPass : ''}@` : '';
      const smbUrl = `//${auth}${host}/${encodeURIComponent(share)}`;
      const r = await runCommand('mount_smbfs', [smbUrl, mountDir]);
      if (!r.ok) {
        if (await isMacMountPoint(mountDir)) {
          return { ok: true, localPath: mountDir };
        }
        try { await fs.promises.rmdir(mountDir); } catch { /* 清理空目录 */ }
        return { ok: false, error: (r.stderr || '挂载 SMB 失败').trim() };
      }
      return { ok: true, localPath: mountDir };
    }

    return { ok: false, error: 'SMB 仅支持 macOS 与 Windows 客户端' };
  });

  // 列目录（支持 UNC 或已挂载路径；使用有界并发 + 超时防止 Wi-Fi SMB 慢盘阻塞）
  ipcMain.handle('smb:listDir', async (event, payload) => {
    const dirPath = String((payload && payload.path) || '').trim();
    if (!dirPath) return { ok: false, error: '缺少路径', entries: [] };
    try {
      const rawEntries = await Promise.race([
        fs.promises.readdir(dirPath, { withFileTypes: true }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('SMB 读取目录超时')), 6000)),
      ]);
      const visible = rawEntries.filter((ent) => ent.name && !ent.name.startsWith('.'));
      const out = new Array(visible.length);
      const CONCURRENCY = 8;
      let cursor = 0;
      async function statWorker() {
        while (cursor < visible.length) {
          const i = cursor++;
          const ent = visible[i];
          const full = path.join(dirPath, ent.name);
          const isDir = ent.isDirectory();
          let size = 0;
          let modifiedAt = null;
          try {
            const st = await statWithTimeout(full, 2000);
            size = isDir ? 0 : st.size;
            modifiedAt = st.mtimeMs;
          } catch { /* 超时或无权限时降级 */ }
          out[i] = {
            name: ent.name,
            path: full,
            isDirectory: isDir,
            isVideo: !isDir && SMB_VIDEO_EXTS.has(path.extname(ent.name).toLowerCase()),
            size,
            modifiedAt,
          };
        }
      }
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, visible.length) }, statWorker));
      out.sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true });
      });
      return { ok: true, entries: out };
    } catch (err) {
      return { ok: false, error: err.message || String(err), entries: [] };
    }
  });

  ipcMain.handle('smb:rename', async (event, payload) => {
    const oldPath = String(payload?.path || '');
    const name = String(payload?.name || '').trim();
    if (!oldPath || !name || name === '.' || name === '..' || /[\\/]/.test(name)) {
      return { ok: false, error: '名称无效' };
    }
    try {
      const dest = path.join(path.dirname(oldPath), name);
      await fs.promises.rename(oldPath, dest);
      return { ok: true, path: dest };
    } catch (error) { return { ok: false, error: error.message }; }
  });

  ipcMain.handle('smb:delete', async (event, payload) => {
    const target = String(payload?.path || '');
    if (!target || target === path.parse(target).root) return { ok: false, error: '路径无效' };
    try {
      await fs.promises.rm(target, { recursive: !!payload?.directory, force: false });
      return { ok: true };
    } catch (error) { return { ok: false, error: error.message }; }
  });

  ipcMain.handle('gpu:diagnostics', async () => {
    let info = null;
    let error = '';
    try { info = await app.getGPUInfo('basic'); } catch (err) { error = err.message || String(err); }
    return {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      hardwareAcceleration: app.isHardwareAccelerationEnabled(),
      featureStatus: app.getGPUFeatureStatus(),
      devices: info && Array.isArray(info.gpuDevice) ? info.gpuDevice.map((device) => ({
        active: !!device.active,
        vendorId: device.vendorId,
        deviceId: device.deviceId,
        driverVendor: device.driverVendor,
        driverVersion: device.driverVersion,
      })) : [],
      error,
    };
  });

  ipcMain.handle('app:consumePendingFiles', () => {
    const batch = pendingOpenFiles.splice(0, pendingOpenFiles.length);
    return batch;
  });

  // 应用菜单：Windows/Linux 移除默认调试菜单，macOS 仅保留基础应用与编辑快捷键
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { role: 'about', label: '关于 AetherVR Player' },
          { type: 'separator' },
          { role: 'hide', label: '隐藏' },
          { role: 'hideOthers', label: '隐藏其他' },
          { role: 'unhide', label: '全部显示' },
          { type: 'separator' },
          { role: 'quit', label: '退出' },
        ],
      },
      {
        label: '编辑',
        submenu: [
          { role: 'undo', label: '撤销' },
          { role: 'redo', label: '重做' },
          { type: 'separator' },
          { role: 'cut', label: '剪切' },
          { role: 'copy', label: '拷贝' },
          { role: 'paste', label: '粘贴' },
          { role: 'selectAll', label: '全选' },
        ],
      },
      {
        label: '窗口',
        submenu: [
          { role: 'minimize', label: '最小化' },
          { role: 'close', label: '关闭窗口' },
        ],
      },
    ]));
  } else {
    Menu.setApplicationMenu(null);
  }

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#090d16',
    autoHideMenuBar: true,
    title: 'AetherVR Player',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // 导航防护：禁止弹新窗口，页面跳转限制在内嵌服务器同源
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    let same = false;
    try { same = new URL(url).origin === `http://127.0.0.1:${port}`; } catch { /* 非法 URL 一律拦截 */ }
    if (!same) event.preventDefault();
  });
  mainWindow.webContents.on('did-finish-load', () => {
    const batch = pendingOpenFiles.splice(0, pendingOpenFiles.length);
    if (batch.length) mainWindow.webContents.send('app:openFiles', batch);
  });
  enqueueOpenFiles(collectOpenFilesFromArgv(process.argv.slice(1)));
  mainWindow.loadURL(`http://127.0.0.1:${port}/`);
}

// 单实例：第二个实例直接退出并聚焦已有窗口，同时转发待打开的文件路径
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (event, argv) => {
    enqueueOpenFiles(collectOpenFilesFromArgv(argv.slice(1)));
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  app.whenReady().then(start);
}
app.on('before-quit', () => {
  try { serverHandle?.close?.(); } catch { /* 忽略关闭错误 */ }
});
app.on('window-all-closed', () => app.quit());
