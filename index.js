/**
 * 腾讯云 CloudBase 云函数：打卡后端接口
 * ============================================
 * 功能：
 *   POST /           提交打卡，写入云数据库
 *   GET  /?action=list    查询打卡记录（需管理口令）
 *   GET  /?action=stats   查询统计概览（需管理口令）
 *   GET  /?action=export  导出 CSV（需管理口令）
 *
 * 通过「HTTP 访问服务」暴露为公网地址，例如：
 *   https://<环境ID>.service.tcloudbase.com/checkin
 *
 * 环境变量：
 *   ADMIN_TOKEN   管理口令（查询/导出接口用），例如 mysecret2026
 *   COLLECTION    集合名，默认 checkins
 *   MAX_PER_DAY   同一人每日最多提交次数，默认 3（0 表示不限）
 */
const cloud = require('@cloudbase/node-sdk');

const app = cloud.init({ env: cloud.SYMBOL_CURRENT_ENV });
const db = app.database();

const COLLECTION = process.env.COLLECTION || 'checkins';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const MAX_PER_DAY = parseInt(process.env.MAX_PER_DAY || '3', 10);

/* ---------------- HTTP 响应工具 ---------------- */
function json(statusCode, obj) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Token'
    },
    body: JSON.stringify(obj)
  };
}

function csv(statusCode, text) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition':
        'attachment; filename="checkins-' + new Date().toISOString().slice(0, 10) + '.csv"',
      'Access-Control-Allow-Origin': '*'
    },
    body: '\ufeff' + text // BOM，防止 Excel 打开中文乱码
  };
}

/* ---------------- 解析请求体 ---------------- */
function parseBody(event) {
  let raw = event.body || '';
  if (event.isBase64Encoded && raw) {
    raw = Buffer.from(raw, 'base64').toString('utf8');
  }
  if (typeof raw !== 'string') return raw || {};
  try {
    return JSON.parse(raw);
  } catch (e) {
    return {};
  }
}

/* ---------------- 客户端 IP ---------------- */
function getClientIp(event) {
  const h = event.headers || {};
  return (
    h['x-forwarded-for'] ||
    h['X-Forwarded-For'] ||
    (event.requestContext && event.requestContext.sourceIp) ||
    ''
  ).toString().split(',')[0].trim();
}

/* ---------------- 北京时间 ---------------- */
function beijingNow() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000);
}
function dateKey(d) {
  return (
    d.getUTCFullYear() +
    '-' +
    String(d.getUTCMonth() + 1).padStart(2, '0') +
    '-' +
    String(d.getUTCDate()).padStart(2, '0')
  );
}

/* ---------------- 提交打卡 ---------------- */
async function handleCheckin(body, event) {
  const name = String(body.name || '').trim();
  if (!name) return json(400, { ok: false, msg: '缺少姓名' });
  if (name.length > 20) return json(400, { ok: false, msg: '姓名过长' });

  const now = beijingNow();
  const today = dateKey(now);

  // 防重复：同一人当天提交次数限制
  if (MAX_PER_DAY > 0) {
    const todayStart = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const exist = await db
      .collection(COLLECTION)
      .where({
        name,
        createdAt: db.command.gte(todayStart)
      })
      .count();
    if (exist.total >= MAX_PER_DAY) {
      return json(429, { ok: false, msg: '今日打卡次数已达上限' });
    }
  }

  const record = {
    name,
    dept: String(body.dept || '').slice(0, 30),
    no: String(body.no || '').slice(0, 20),
    note: String(body.note || '').slice(0, 200),
    location: String(body.location || '').slice(0, 100),
    lat: typeof body.lat === 'number' ? body.lat : null,
    lng: typeof body.lng === 'number' ? body.lng : null,
    date: today,
    clientTime: String(body.time || ''),
    ip: getClientIp(event),
    ua: String((event.headers && (event.headers['user-agent'] || event.headers['User-Agent'])) || '').slice(0, 200),
    createdAt: now
  };

  await db.collection(COLLECTION).add({ data: record });
  return json(200, { ok: true, msg: '打卡成功', date: today });
}

/* ---------------- 鉴权 ---------------- */
function checkAdmin(event) {
  if (!ADMIN_TOKEN) return true; // 未设置口令则不校验（不推荐生产环境）
  const h = event.headers || {};
  const token = h['x-admin-token'] || h['X-Admin-Token'] || '';
  return token === ADMIN_TOKEN;
}

/* ---------------- 查询列表 ---------------- */
async function handleList(event) {
  const q = event.queryStringParameters || {};
  const filter = {};
  if (q.name) filter.name = db.command.RegExp('^' + escapeReg(q.name));
  if (q.dept) filter.dept = db.command.RegExp(escapeReg(q.dept));
  if (q.date) filter.date = q.date;

  const page = Math.max(1, parseInt(q.page || '1', 10));
  const pageSize = Math.min(100, Math.max(1, parseInt(q.pageSize || '20', 10)));

  const res = await db
    .collection(COLLECTION)
    .where(filter)
    .orderBy('createdAt', 'desc')
    .skip((page - 1) * pageSize)
    .limit(pageSize)
    .get();

  const total = await db.collection(COLLECTION).where(filter).count();
  return json(200, {
    ok: true,
    total: total.total,
    page,
    pageSize,
    data: res.data
  });
}

function escapeReg(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/* ---------------- 统计概览 ---------------- */
async function handleStats() {
  const $ = db.command.aggregate;
  const res = await db
    .collection(COLLECTION)
    .aggregate()
    .group({
      _id: '$date',
      count: $.sum(1),
      people: $.addToSet('$name')
    })
    .sort({ _id: -1 })
    .limit(30)
    .end();

  const total = await db.collection(COLLECTION).count();
  const byDate = (res.list || []).map(r => ({
    date: r._id,
    count: r.count,
    people: (r.people || []).length
  }));

  const deptAgg = await db
    .collection(COLLECTION)
    .aggregate()
    .group({ _id: '$dept', count: $.sum(1) })
    .sort({ count: -1 })
    .limit(20)
    .end();

  return json(200, {
    ok: true,
    total: total.total,
    byDate,
    byDept: (deptAgg.list || []).map(r => ({ dept: r._id || '(未填)', count: r.count }))
  });
}

/* ---------------- 导出 CSV ---------------- */
async function handleExport() {
  const res = await db
    .collection(COLLECTION)
    .orderBy('createdAt', 'desc')
    .limit(10000)
    .get();

  const header = ['姓名', '部门', '工号', '备注', '位置', '日期', '提交时间', 'IP'];
  const rows = res.data.map(r =>
    [
      r.name,
      r.dept,
      r.no,
      r.note,
      r.location,
      r.date,
      r.clientTime || new Date(r.createdAt).toLocaleString('zh-CN'),
      r.ip
    ]
      .map(v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"')
      .join(',')
  );
  return csv(200, [header.join(','), ...rows].join('\n'));
}

/* ---------------- 云函数入口 ---------------- */
exports.main = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return json(200, {});
  }

  const method = event.httpMethod || 'GET';
  const params = event.queryStringParameters || {};
  const action = params.action || '';

  try {
    // 提交打卡
    if (method === 'POST' && !action) {
      return await handleCheckin(parseBody(event), event);
    }

    // 以下为管理接口，需鉴权
    if (action && !checkAdmin(event)) {
      return json(401, { ok: false, msg: '管理口令错误' });
    }

    if (action === 'list') return await handleList(event);
    if (action === 'stats') return await handleStats();
    if (action === 'export') return await handleExport();

    return json(404, { ok: false, msg: '未知接口' });
  } catch (err) {
    return json(500, { ok: false, msg: err.message });
  }
};
