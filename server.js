'use strict';

/**
 * TaskSchedulerUI - 本地 Web 服务
 * 前端：public/ 下的中文网页界面
 * 后端：调用 backend/task_scheduler.ps1，借用 Windows 任务计划程序管理任务
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const PORT = Number(process.env.PORT) || 8765;
const HOST = '127.0.0.1';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const SCHEDULER_SCRIPT = path.join(ROOT, 'backend', 'task_scheduler.ps1');
const BROWSE_SCRIPT = path.join(ROOT, 'backend', 'browse.ps1');

// 任务列表缓存：PowerShell 扫描系统任务较慢，短时间内重复读取直接复用结果
const LIST_TTL = 10000;
const listCache = new Map();
function listCacheKey(paths) { return paths.length ? paths.join('|') : '*'; }

// WebDAV 凭证只保存在本机，不经过浏览器
const WEBDAV_DIR = path.join(os.homedir(), '.taskui');
const WEBDAV_CONFIG = path.join(WEBDAV_DIR, 'webdav.json');

function loadWebDavConfig() {
  try { return JSON.parse(fs.readFileSync(WEBDAV_CONFIG, 'utf8')); } catch (_) { return null; }
}

function saveWebDavConfig(cfg) {
  fs.mkdirSync(WEBDAV_DIR, { recursive: true });
  fs.writeFileSync(WEBDAV_CONFIG, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
}

function webDavUrl(cfg) {
  const base = String(cfg.url || '').replace(/\/+$/, '');
  const remote = String(cfg.remotePath || '我的坚果云/taskui-backup.json').replace(/^\/+/, '');
  return base + '/' + remote.split('/').map(encodeURIComponent).join('/');
}

function webDavAuthHeader(cfg) {
  return 'Basic ' + Buffer.from(`${cfg.username}:${cfg.password}`, 'utf8').toString('base64');
}

// 坚果云的 WebDAV 根目录是只读的，文件必须落在某个同步文件夹里。
// 上传前把路径中的父目录逐个 MKCOL 出来，已存在的会返回 405/301，忽略即可。
async function webDavEnsureParentFolders(cfg) {
  const base = String(cfg.url || '').replace(/\/+$/, '');
  const remote = String(cfg.remotePath || '').replace(/^\/+/, '');
  const segments = remote.split('/').filter(Boolean);
  if (segments.length < 2) return;
  let acc = base;
  for (const segment of segments.slice(0, -1)) {
    acc += '/' + encodeURIComponent(segment);
    try {
      const response = await fetch(acc, {
        method: 'MKCOL',
        headers: { Authorization: webDavAuthHeader(cfg) },
      });
      if (![200, 201, 301, 405].includes(response.status) && !response.ok) {
        throw new Error(`无法创建云端目录「${segment}」（HTTP ${response.status}）`);
      }
    } catch (err) {
      if (err && /无法创建云端目录/.test(err.message)) throw err;
      throw new Error(`无法连接 WebDAV 服务器：${err.message}`);
    }
  }
}

async function webDavRequest(method, cfg, body) {
  const headers = {
    Authorization: webDavAuthHeader(cfg),
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json; charset=utf-8';
  const response = await fetch(webDavUrl(cfg), { method, headers, body });
  if (!response.ok) {
    if (response.status === 401) throw new Error('WebDAV 账号或应用密码错误');
    if (response.status === 404) {
      if (method === 'GET') throw new Error('云端还没有备份文件，请先上传一次');
      throw new Error('云端路径写不进去：坚果云不允许把文件放在 WebDAV 根目录，请把「云端文件名」改成 我的坚果云/taskui-backup.json 这种带子目录的形式');
    }
    throw new Error(`WebDAV 请求失败（HTTP ${response.status}）`);
  }
  return response;
}

// GitHub 私有仓库凭证也只保存在本机
const GITHUB_CONFIG = path.join(WEBDAV_DIR, 'github.json');

function loadGithubConfig() {
  try { return JSON.parse(fs.readFileSync(GITHUB_CONFIG, 'utf8')); } catch (_) { return null; }
}

function saveGithubConfig(cfg) {
  fs.mkdirSync(WEBDAV_DIR, { recursive: true });
  fs.writeFileSync(GITHUB_CONFIG, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
}

function githubApiUrl(cfg, remotePath) {
  const owner = encodeURIComponent(String(cfg.owner || '').trim());
  const repo = encodeURIComponent(String(cfg.repo || '').trim());
  const filePath = String(remotePath || cfg.remotePath || 'taskui-backup.json').replace(/^\/+/, '');
  const base = (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
  return `${base}/repos/${owner}/${repo}/contents/${filePath.split('/').map(encodeURIComponent).join('/')}`;
}

async function githubRequest(method, cfg, remotePath, body) {
  const headers = {
    Authorization: `Bearer ${cfg.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'TaskSchedulerUI',
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(githubApiUrl(cfg, remotePath), { method, headers, body });
  if (response.status === 404 && method === 'GET') return null;
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error('GitHub token 无效或权限不足，请确认 token 有该私有仓库的 Contents 读写权限');
    }
    if (response.status === 404) throw new Error('GitHub 仓库不存在，或 token 无权访问');
    let detail = '';
    try { detail = (await response.json()).message || ''; } catch (_) { /* ignore */ }
    throw new Error(`GitHub 请求失败（HTTP ${response.status}）${detail ? '：' + detail : ''}`);
  }
  return response.json();
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function callPowerShell(script, payload = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taskui-'));
  const inputFile = path.join(tempDir, 'input.json');
  const outputFile = path.join(tempDir, 'output.json');
  try {
    fs.writeFileSync(inputFile, JSON.stringify(payload), 'utf8');
    const args = ['-NoProfile', '-NonInteractive'];
    if (script === BROWSE_SCRIPT) args.push('-STA');
    args.push('-ExecutionPolicy', 'Bypass', '-File', script, '-InputFile', inputFile, '-OutputFile', outputFile);

    const run = spawnSync('powershell.exe', args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120000,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (run.error) throw run.error;
    if (!fs.existsSync(outputFile)) {
      throw new Error(`PowerShell 没有返回结果${run.stderr ? '：' + run.stderr.trim().slice(0, 500) : ''}`);
    }
    const raw = fs.readFileSync(outputFile, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 16 * 1024 * 1024) {
        reject(new Error('请求内容过大'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('请求不是有效的 JSON')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let relative;
  try { relative = decodeURIComponent(pathname); } catch (_) { return json(res, 400, { ok: false, error: '路径无效' }); }
  if (relative === '/' || relative === '') relative = '/index.html';
  const filePath = path.resolve(PUBLIC_DIR, '.' + relative);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) return json(res, 403, { ok: false, error: '禁止访问' });
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('页面不存在');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const p = url.pathname;

  if (!p.startsWith('/api/')) return serveStatic(req, res, p);

  try {
    let result;
    const query = Object.fromEntries(url.searchParams.entries());

    if (p === '/api/health' && req.method === 'GET') {
      return json(res, 200, { ok: true, version: '1.1', time: new Date().toISOString() });
    }

    if (p === '/api/tasks' && req.method === 'GET') {
      const paths = url.searchParams.getAll('path').filter(Boolean);
      const key = listCacheKey(paths);
      const hit = listCache.get(key);
      if (hit && Date.now() - hit.at < LIST_TTL) {
        return json(res, 200, hit.data);
      }
      result = callPowerShell(SCHEDULER_SCRIPT, { action: 'list', paths });
      if (result && result.ok) listCache.set(key, { at: Date.now(), data: result });
    } else if (p === '/api/tasks' && req.method === 'POST') {
      result = callPowerShell(SCHEDULER_SCRIPT, Object.assign({ action: 'create' }, await readBody(req)));
    } else if (p === '/api/tasks' && req.method === 'PUT') {
      result = callPowerShell(SCHEDULER_SCRIPT, Object.assign({ action: 'update' }, await readBody(req)));
    } else if (p === '/api/tasks' && req.method === 'DELETE') {
      result = callPowerShell(SCHEDULER_SCRIPT, Object.assign({ action: 'delete' }, query));
    } else if (p === '/api/task' && req.method === 'GET') {
      result = callPowerShell(SCHEDULER_SCRIPT, Object.assign({ action: 'detail' }, query));
    } else if (p === '/api/history' && req.method === 'GET') {
      result = callPowerShell(SCHEDULER_SCRIPT, Object.assign({ action: 'history' }, query));
    } else if (/^\/api\/tasks\/(run|enable|disable)$/.test(p) && req.method === 'POST') {
      const op = p.split('/').pop();
      result = callPowerShell(SCHEDULER_SCRIPT, Object.assign({ action: op }, await readBody(req)));
    } else if (p === '/api/folder' && req.method === 'POST') {
      result = callPowerShell(SCHEDULER_SCRIPT, Object.assign({ action: 'createFolder' }, await readBody(req)));
    } else if (p === '/api/backup/export' && req.method === 'GET') {
      const paths = url.searchParams.getAll('path').filter(Boolean);
      result = callPowerShell(SCHEDULER_SCRIPT, { action: 'exportTasks', paths });
    } else if (p === '/api/backup/import' && req.method === 'POST') {
      result = callPowerShell(SCHEDULER_SCRIPT, Object.assign({ action: 'importTasks' }, await readBody(req)));
    } else if (p === '/api/webdav/config' && req.method === 'GET') {
      const cfg = loadWebDavConfig();
      return json(res, 200, {
        ok: true,
        configured: !!cfg,
        url: cfg ? cfg.url : '',
        username: cfg ? cfg.username : '',
        remotePath: cfg ? cfg.remotePath : '',
      });
    } else if (p === '/api/webdav/config' && req.method === 'POST') {
      const body = await readBody(req);
      const url = String(body.url || '').trim();
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      // 页面上不回填密码：只改文件位置/账号时留空即沿用本机已保存的应用密码
      const previous = loadWebDavConfig();
      const effectivePassword = password || (previous ? previous.password : '');
      if (!url || !username || !effectivePassword) throw new Error('请填写 WebDAV 地址、账号和应用密码');
      saveWebDavConfig({
        url,
        username,
        password: effectivePassword,
        remotePath: String(body.remotePath || '').trim() || '我的坚果云/taskui-backup.json',
      });
      result = { ok: true };
    } else if (p === '/api/webdav/upload' && req.method === 'POST') {
      const cfg = loadWebDavConfig();
      if (!cfg) throw new Error('请先保存 WebDAV 配置');
      const body = await readBody(req);
      const paths = Array.isArray(body.paths) ? body.paths : [];
      const exported = callPowerShell(SCHEDULER_SCRIPT, { action: 'exportTasks', paths });
      if (!exported || !exported.ok) throw new Error((exported && exported.error) || '导出任务失败');
      const pkg = {
        format: 'taskui-backup',
        version: 1,
        exportedAt: new Date().toISOString(),
        settings: body.settings || {},
        tasks: Array.isArray(exported.tasks) ? exported.tasks : [],
      };
      await webDavEnsureParentFolders(cfg);
      await webDavRequest('PUT', cfg, JSON.stringify(pkg));
      result = { ok: true, count: pkg.tasks.length, uploadedAt: pkg.exportedAt };
    } else if (p === '/api/webdav/download' && req.method === 'POST') {
      const cfg = loadWebDavConfig();
      if (!cfg) throw new Error('请先保存 WebDAV 配置');
      const response = await webDavRequest('GET', cfg);
      const text = await response.text();
      let backup;
      try { backup = JSON.parse(text); } catch (_) { throw new Error('云端文件内容不是有效的 JSON'); }
      if (!backup || backup.format !== 'taskui-backup' || !Array.isArray(backup.tasks)) {
        throw new Error('云端文件不是任务管家的备份包');
      }
      result = { ok: true, backup };
    } else if (p === '/api/github/config' && req.method === 'GET') {
      const cfg = loadGithubConfig();
      return json(res, 200, {
        ok: true,
        configured: !!cfg,
        owner: cfg ? cfg.owner : '',
        repo: cfg ? cfg.repo : '',
        branch: cfg ? (cfg.branch || 'main') : '',
        remotePath: cfg ? cfg.remotePath : '',
      });
    } else if (p === '/api/github/config' && req.method === 'POST') {
      const body = await readBody(req);
      const cfg = {
        token: String(body.token || '').trim(),
        owner: String(body.owner || '').trim(),
        repo: String(body.repo || '').trim(),
        branch: String(body.branch || '').trim() || 'main',
        remotePath: String(body.remotePath || '').trim() || 'taskui-backup.json',
      };
      if (!cfg.token || !cfg.owner || !cfg.repo) throw new Error('请填写 token、仓库所有者（owner）和仓库名（repo）');
      if (cfg.repo.includes('/')) throw new Error('仓库名请只填 repo 部分，不要带 owner/');
      saveGithubConfig(cfg);
      result = { ok: true };
    } else if (p === '/api/github/upload' && req.method === 'POST') {
      const cfg = loadGithubConfig();
      if (!cfg) throw new Error('请先保存 GitHub 配置');
      const body = await readBody(req);
      const paths = Array.isArray(body.paths) ? body.paths : [];
      const exported = callPowerShell(SCHEDULER_SCRIPT, { action: 'exportTasks', paths });
      if (!exported || !exported.ok) throw new Error((exported && exported.error) || '导出任务失败');
      const pkg = {
        format: 'taskui-backup',
        version: 1,
        exportedAt: new Date().toISOString(),
        settings: body.settings || {},
        tasks: Array.isArray(exported.tasks) ? exported.tasks : [],
      };
      const existing = await githubRequest('GET', cfg, cfg.remotePath);
      const payload = {
        message: `TaskSchedulerUI backup ${pkg.exportedAt}`,
        content: Buffer.from(JSON.stringify(pkg), 'utf8').toString('base64'),
        branch: cfg.branch || 'main',
      };
      if (existing && existing.sha) payload.sha = existing.sha;
      await githubRequest('PUT', cfg, cfg.remotePath, JSON.stringify(payload));
      result = { ok: true, count: pkg.tasks.length, uploadedAt: pkg.exportedAt, updated: !!existing };
    } else if (p === '/api/github/download' && req.method === 'POST') {
      const cfg = loadGithubConfig();
      if (!cfg) throw new Error('请先保存 GitHub 配置');
      const file = await githubRequest('GET', cfg, cfg.remotePath);
      if (!file || !file.content) throw new Error('GitHub 私有仓库里还没有备份文件，请先上传一次');
      const text = Buffer.from(String(file.content).replace(/\s+/g, ''), 'base64').toString('utf8');
      let backup;
      try { backup = JSON.parse(text); } catch (_) { throw new Error('GitHub 文件内容不是有效的 JSON'); }
      if (!backup || backup.format !== 'taskui-backup' || !Array.isArray(backup.tasks)) {
        throw new Error('GitHub 文件不是任务管家的备份包');
      }
      result = { ok: true, backup };
    } else if (p === '/api/browse' && req.method === 'POST') {
      result = callPowerShell(BROWSE_SCRIPT, {});
    } else {
      return json(res, 404, { ok: false, error: '接口不存在' });
    }

    // 任何写操作成功后，任务列表缓存立即失效
    if (result && result.ok && req.method !== 'GET') listCache.clear();
    return json(res, result && result.ok ? 200 : 400, result || { ok: false, error: '无返回结果' });
  } catch (err) {
    return json(res, 500, { ok: false, error: err.message || String(err) });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用。请关闭占用程序，或设置环境变量 PORT 后重试。`);
  } else {
    console.error(err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const address = `http://${HOST}:${PORT}`;
  console.log('任务计划程序 UI 已启动：' + address);
  console.log('按 Ctrl+C 停止服务。');
  if (process.env.OPEN_BROWSER === '1') {
    spawnSync('cmd', ['/c', 'start', '', address], { windowsHide: true });
  }
});
