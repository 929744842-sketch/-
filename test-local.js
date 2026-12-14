/**
 * 本地模拟测试（无需真实云环境）
 * 用 mock 替换 cloud SDK，验证云函数各接口逻辑。
 * 运行： node test-local.js
 */
const Module = require('module');
const path = require('path');

/* ---- 内存数据库 mock ---- */
const store = [];
let seq = 1;
function whereMatch(item, where) {
  if (!where) return true;
  return Object.keys(where).every(k => {
    const cond = where[k];
    if (cond && typeof cond === 'object') {
      if ('$gte' in cond) return new Date(item[k]) >= new Date(cond.$gte);
      if ('regexp' in cond || '$regex' in cond) return true;
    }
    return item[k] === cond;
  });
}

const collection = {
  add: async ({ data }) => {
    store.push({ ...data, _id: String(seq++) });
    return { id: seq - 1 };
  },
  where: function (w) {
    const self = this;
    return {
      count: async () => ({ total: store.filter(i => whereMatch(i, w)).length }),
      get: async () => ({ data: store.filter(i => whereMatch(i, w)) }),
      orderBy: self.orderBy.bind(self)
    };
  },
  orderBy: function (field, dir) {
    return {
      where: w => this.where(w),
      get: async () => {
        const arr = [...store].sort((a, b) =>
          dir === 'desc' ? new Date(b[field]) - new Date(a[field]) : new Date(a[field]) - new Date(b[field])
        );
        return { data: arr };
      },
      skip: n => ({ limit: m => ({ get: async () => ({ data: [...store].slice(n, n + m) }) }) }),
      limit: m => ({ get: async () => ({ data: [...store].slice(0, m) }) })
    };
  },
  count: async () => ({ total: store.length }),
  aggregate: () => ({ group: () => ({ sort: () => ({ limit: () => ({ end: async () => ({ list: [] }) }) }) }) })
};

const mockSdk = {
  init: () => ({
    database: () => ({
      collection: () => collection,
      command: {
        gte: v => ({ $gte: v }),
        RegExp: v => ({ regexp: v }),
        aggregate: { sum: () => 1, addToSet: () => [] }
      }
    })
  }),
  SYMBOL_CURRENT_ENV: Symbol('env')
};

/* ---- 注入 mock ---- */
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@cloudbase/node-sdk') return mockSdk;
  return origLoad.apply(this, arguments);
};

process.env.ADMIN_TOKEN = 'test123';
process.env.MAX_PER_DAY = '3';

const fn = require('./index.js');

function ev(method, query, body, headers) {
  return {
    httpMethod: method,
    queryStringParameters: query || {},
    body: body ? JSON.stringify(body) : '',
    headers: headers || {}
  };
}

(async () => {
  console.log('=== 1. 提交打卡 ===');
  let r = await fn.main(ev('POST', {}, { name: '张三', dept: '麻醉科', note: '交班' }));
  console.log(r.statusCode, r.body);

  r = await fn.main(ev('POST', {}, { name: '李四', dept: '麻醉科' }));
  console.log(r.statusCode, r.body);

  console.log('\n=== 2. 缺少姓名（应 400）===');
  r = await fn.main(ev('POST', {}, { dept: '麻醉科' }));
  console.log(r.statusCode, r.body);

  console.log('\n=== 3. 无口令查询（应 401）===');
  r = await fn.main(ev('GET', { action: 'list' }));
  console.log(r.statusCode, r.body);

  console.log('\n=== 4. 带口令查询 ===');
  r = await fn.main(ev('GET', { action: 'list' }, null, { 'x-admin-token': 'test123' }));
  console.log(r.statusCode, r.body);

  console.log('\n=== 5. 统计（mock 聚合返回空，看结构）===');
  r = await fn.main(ev('GET', { action: 'stats' }, null, { 'x-admin-token': 'test123' }));
  console.log(r.statusCode, r.body);

  console.log('\n=== 6. 导出 CSV ===');
  r = await fn.main(ev('GET', { action: 'export' }, null, { 'x-admin-token': 'test123' }));
  console.log(r.statusCode, '\n' + r.body.slice(0, 300));

  console.log('\n=== 7. OPTIONS 预检 ===');
  r = await fn.main(ev('OPTIONS'));
  console.log(r.statusCode, r.headers['Access-Control-Allow-Origin']);

  console.log('\n测试完成。');
})();
