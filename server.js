const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'attendance.json');
const STATIC_DIR = __dirname;

function ensureDataFile() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DATA_FILE)) {
    const initial = {
      settings: { date: todayStr(), start: '08:30', end: '09:00' },
      qr: null,
      records: []
    };
    fs.writeFileSync(DATA_FILE, JSON.stringify(initial, null, 2), 'utf8');
  }
}

function loadData() {
  ensureDataFile();
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const data = JSON.parse(raw);
    if (!data.settings) data.settings = { date: todayStr(), start: '08:30', end: '09:00' };
    if (!Array.isArray(data.records)) data.records = [];
    if (!('qr' in data)) data.qr = null;
    return data;
  } catch (e) {
    return { settings: { date: todayStr(), start: '08:30', end: '09:00' }, qr: null, records: [] };
  }
}

function saveData(data) {
  ensureDataFile();
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, DATA_FILE);
}

function pad(n) { return String(n).padStart(2, '0'); }
function todayStr() {
  const d = new Date();
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}
function timeStr(d) {
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}
function nowIso() { return new Date().toISOString(); }

function toMinutes(t) {
  if (!t || typeof t !== 'string' || t.indexOf(':') === -1) return null;
  const parts = t.split(':');
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  return h * 60 + m;
}

function isWithinWindow(now, settings) {
  const t = now.getHours() * 60 + now.getMinutes();
  const s = toMinutes(settings.start);
  const e = toMinutes(settings.end);
  if (s === null || e === null) return { ok: true, reason: '' };
  if (s <= e) {
    if (t < s) return { ok: false, reason: '未到打卡时间（' + settings.start + ' 开始）' };
    if (t > e) return { ok: false, reason: '已超过打卡截止时间（' + settings.end + ' 截止）' };
    return { ok: true, reason: '' };
  }
  const inWindow = t >= s || t <= e;
  if (!inWindow) return { ok: false, reason: '当前不在打卡时段内（' + settings.start + ' - ' + settings.end + '）' };
  return { ok: true, reason: '' };
}

function statusForTime(time, settings) {
  const t = toMinutes(String(time).slice(0, 5));
  const s = toMinutes(settings.start);
  const e = toMinutes(settings.end);
  if (s === null || e === null) return '正常';
  if (t < s) return '时段外';
  if (t <= e) return '正常';
  return '迟到';
}

function makeToken() {
  return Date.now().toString(36) + '_' + crypto.randomBytes(16).toString('hex');
}

function getOrCreateQr(data, forceNew) {
  const now = Date.now();
  const ttl = 24 * 60 * 60 * 1000;
  if (!forceNew && data.qr && data.qr.token && data.qr.expiresAt && now < Number(data.qr.expiresAt)) {
    return data.qr;
  }
  data.qr = {
    token: makeToken(),
    createdAt: now,
    expiresAt: now + ttl
  };
  saveData(data);
  return data.qr;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 1024 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); }
      catch (e) { reject(new Error('invalid json')); }
    });
    req.on('error', reject);
  });
}

function sanitizeName(name) {
  return String(name || '').trim().slice(0, 30);
}

function computeStats(records, settings) {
  const map = {};
  const order = [];
  for (const r of records) {
    if (!map[r.name]) {
      map[r.name] = { name: r.name, count: 0, first: r.time, last: r.time, firstDate: r.date, lastDate: r.date };
      order.push(r.name);
    }
    const item = map[r.name];
    item.count++;
    const curFirst = item.firstDate + ' ' + item.first;
    const curLast = item.lastDate + ' ' + item.last;
    const t = r.date + ' ' + r.time;
    if (t < curFirst) { item.first = r.time; item.firstDate = r.date; }
    if (t >= curLast) { item.last = r.time; item.lastDate = r.date; }
  }
  const rows = order.map(name => {
    const s = map[name];
    const result = statusForTime(s.first, settings);
    return { name: s.name, count: s.count, first: s.first, last: s.last, result };
  });
  const summary = {
    people: rows.length,
    normal: rows.filter(r => r.result === '正常').length,
    late: rows.filter(r => r.result === '迟到').length,
    out: rows.filter(r => r.result === '时段外').length
  };
  return { summary, rows };
}

function serveStatic(req, res, pathname) {
  let filePath = pathname === '/' ? '/index.html' : pathname;
  filePath = decodeURIComponent(filePath);
  // prevent path traversal
  const resolved = path.join(STATIC_DIR, filePath);
  if (!resolved.toLowerCase().startsWith(STATIC_DIR.toLowerCase())) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.stat(resolved, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    const types = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon'
    };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(resolved).pipe(res);
  });
}

async function handleApi(req, res, urlObj) {
  const pathname = urlObj.pathname;
  const method = req.method.toUpperCase();

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end();
    return;
  }

  if (pathname === '/api/health' && method === 'GET') {
    return sendJson(res, 200, { ok: true, time: nowIso() });
  }

  if (pathname === '/api/config' && method === 'GET') {
    const data = loadData();
    const qr = getOrCreateQr(data, false);
    return sendJson(res, 200, { ok: true, settings: data.settings, qr: { token: qr.token, expiresAt: qr.expiresAt, createdAt: qr.createdAt } });
  }

  if (pathname === '/api/config' && method === 'POST') {
    const body = await readBody(req);
    const data = loadData();
    const next = {
      date: typeof body.date === 'string' && body.date ? body.date : data.settings.date,
      start: typeof body.start === 'string' && body.start ? body.start : data.settings.start,
      end: typeof body.end === 'string' && body.end ? body.end : data.settings.end
    };
    data.settings = next;
    saveData(data);
    return sendJson(res, 200, { ok: true, settings: data.settings });
  }

  if (pathname === '/api/qr' && method === 'GET') {
    const data = loadData();
    const qr = getOrCreateQr(data, false);
    return sendJson(res, 200, { ok: true, qr: { token: qr.token, expiresAt: qr.expiresAt, createdAt: qr.createdAt } });
  }

  if (pathname === '/api/qr/refresh' && method === 'POST') {
    const data = loadData();
    const qr = getOrCreateQr(data, true);
    return sendJson(res, 200, { ok: true, qr: { token: qr.token, expiresAt: qr.expiresAt, createdAt: qr.createdAt } });
  }

  if (pathname === '/api/records' && method === 'GET') {
    const data = loadData();
    const date = urlObj.searchParams.get('date') || data.settings.date || todayStr();
    const records = data.records
      .filter(r => r.date === date)
      .sort((a, b) => (a.date + ' ' + a.time).localeCompare(b.date + ' ' + b.time));
    const decorated = records.map(r => ({ ...r, status: statusForTime(r.time, data.settings) }));
    return sendJson(res, 200, { ok: true, date, settings: data.settings, records: decorated });
  }

  if (pathname === '/api/records' && method === 'DELETE') {
    const data = loadData();
    const date = urlObj.searchParams.get('date');
    const before = data.records.length;
    if (date) {
      data.records = data.records.filter(r => r.date !== date);
    } else {
      data.records = [];
    }
    saveData(data);
    return sendJson(res, 200, { ok: true, removed: before - data.records.length });
  }

  if (pathname.startsWith('/api/records/') && method === 'DELETE') {
    const id = decodeURIComponent(pathname.slice('/api/records/'.length));
    const data = loadData();
    const before = data.records.length;
    data.records = data.records.filter(r => r.id !== id);
    saveData(data);
    return sendJson(res, 200, { ok: true, removed: before - data.records.length });
  }

  if (pathname === '/api/stats' && method === 'GET') {
    const data = loadData();
    const date = urlObj.searchParams.get('date') || data.settings.date || todayStr();
    const records = data.records.filter(r => r.date === date);
    const stats = computeStats(records, data.settings);
    return sendJson(res, 200, { ok: true, date, settings: data.settings, ...stats });
  }

  if (pathname === '/api/punch' && method === 'POST') {
    const body = await readBody(req);
    const name = sanitizeName(body.name);
    const token = String(body.token || '').trim();
    if (!name) return sendJson(res, 400, { ok: false, error: '请输入姓名后再打卡。' });
    if (!token) return sendJson(res, 400, { ok: false, error: '缺少打卡二维码信息，请重新扫码。' });

    const data = loadData();
    const qr = getOrCreateQr(data, false);
    if (!qr || token !== qr.token) {
      return sendJson(res, 400, { ok: false, error: '二维码无效或已更新，请使用最新二维码扫码。' });
    }
    if (Date.now() > Number(qr.expiresAt)) {
      return sendJson(res, 400, { ok: false, error: '该二维码已过期（每24小时更新），请联系管理员获取最新二维码。' });
    }

    const now = new Date();
    const settings = data.settings || { date: todayStr(), start: '08:30', end: '09:00' };
    const recordDate = settings.date || todayStr();
    const today = todayStr();
    if (recordDate !== today) {
      return sendJson(res, 400, { ok: false, error: '考勤日期（' + recordDate + '）不是今天，请联系管理员确认设置。' });
    }

    const windowCheck = isWithinWindow(now, settings);
    if (!windowCheck.ok) {
      return sendJson(res, 400, { ok: false, error: windowCheck.reason });
    }

    const duplicate = data.records.find(r => r.name === name && r.date === recordDate);
    if (duplicate) {
      return sendJson(res, 409, { ok: false, error: '“' + name + '”今日已打卡（' + duplicate.time + '），无需重复打卡。', record: duplicate });
    }

    const t = timeStr(now);
    const record = {
      id: Date.now().toString(36) + '_' + crypto.randomBytes(4).toString('hex'),
      name,
      date: recordDate,
      time: t,
      status: statusForTime(t, settings),
      source: 'qr',
      createdAt: nowIso()
    };
    data.records.push(record);
    saveData(data);
    return sendJson(res, 200, { ok: true, message: '打卡成功', record });
  }

  return sendJson(res, 404, { ok: false, error: 'Not Found' });
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
    if (urlObj.pathname.startsWith('/api/')) {
      await handleApi(req, res, urlObj);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405); res.end('Method Not Allowed'); return;
    }
    serveStatic(req, res, urlObj.pathname);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: '服务器内部错误' });
  }
});

ensureDataFile();
server.listen(PORT, HOST, () => {
  console.log('Attendance server running at http://' + HOST + ':' + PORT);
  console.log('Open admin page: http://localhost:' + PORT + '/index.html');
});
