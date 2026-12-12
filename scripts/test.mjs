/**
 * 本地逻辑自测：不联网、不发信，只用内存版 KV 跑一遍主流程。
 * 运行：npm test
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const entry = join(root, 'edge-functions', 'api', '[[default]].js');

/* ----------------------------- 内存版 KV ----------------------------- */
class MockKV {
  constructor() {
    this.map = new Map();
  }
  async get(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }
  async put(key, value) {
    this.map.set(key, String(value));
  }
  async delete(key) {
    this.map.delete(key);
  }
  async list({ prefix = '', limit = 100, cursor = null } = {}) {
    const all = [...this.map.keys()].filter((k) => k.startsWith(prefix)).sort();
    const start = Number(cursor || 0);
    const slice = all.slice(start, start + limit);
    const next = start + limit < all.length ? String(start + limit) : null;
    return { keys: slice.map((name) => ({ name })), complete: !next, cursor: next };
  }
}

/* ------------------------------ 测试脚手架 ----------------------------- */
const kv = new MockKV();
const env = {
  HOLIDAY_KV: kv,
  CRON_SECRET: 'cron-secret-for-test',
  INTERNAL_SECRET: 'internal-secret-for-test',
  AI_API_KEY: '', // 故意留空：应走模板兜底
  AI_BASE_URL: 'https://example.invalid/v1',
  AI_MODEL: 'test-model',
};

let pass = 0;
let fail = 0;

function check(name, cond, extra) {
  if (cond) {
    pass++;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail++;
    console.log(`  \x1b[31m✗\x1b[0m ${name}${extra ? ' → ' + JSON.stringify(extra) : ''}`);
  }
}

function ctx(pathname, { method = 'GET', body, token, headers = {} } = {}) {
  const h = new Headers({ ...headers });
  if (body !== undefined) h.set('content-type', 'application/json');
  if (token) h.set('authorization', `Bearer ${token}`);
  const request = new Request(`https://demo.example.com${pathname}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { request, env, params: {}, waitUntil() {} };
}

async function call(onRequest, pathname, opts) {
  const res = await onRequest(ctx(pathname, opts));
  const data = await res.json();
  return { status: res.status, data };
}

function todayCN() {
  return new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
}

/* -------------------------------- 主流程 ------------------------------- */
const source = readFileSync(entry, 'utf8');
const mod = await import('data:text/javascript;base64,' + Buffer.from(source, 'utf8').toString('base64'));
const onRequest = mod.default;

console.log('\n节日雷达 · 本地逻辑自测\n');

const email = `tester_${Date.now()}@example.com`;
const password = 'secret123';

let token = '';
let eid = '';

{
  const r = await call(onRequest, '/api/health');
  check('GET /health 可用', r.status === 200 && r.data.ok === true, r.data);
  check('/health 正确识别 SMTP 未配置', r.data.smtp === false, r.data);
  check('/health 正确识别 AI Key 未配置', r.data.ai === false, r.data);
}

{
  const r = await call(onRequest, '/api/register', { method: 'POST', body: { email, password } });
  check('注册成功并下发 token', r.status === 200 && !!r.data.token, r.data);
  token = r.data.token || '';
  check('注册后不返回口令散列', JSON.stringify(r.data).indexOf('hash') === -1, r.data.user);
}

{
  const r = await call(onRequest, '/api/register', { method: 'POST', body: { email, password } });
  check('重复邮箱被拒绝（409）', r.status === 409 && r.data.error === 'email_exists', r.data);
}

{
  const r = await call(onRequest, '/api/register', { method: 'POST', body: { email: 'bad-email', password } });
  check('非法邮箱被拒绝', r.status === 400 && r.data.error === 'invalid_email', r.data);
}

{
  const r = await call(onRequest, '/api/register', { method: 'POST', body: { email: 'x' + email, password: '123' } });
  check('过短密码被拒绝', r.status === 400 && r.data.error === 'password_too_short', r.data);
}

{
  const r = await call(onRequest, '/api/login', { method: 'POST', body: { email, password: 'wrong-pass' } });
  check('错误密码登录失败（401）', r.status === 401, r.data);
}

{
  const r = await call(onRequest, '/api/login', { method: 'POST', body: { email, password } });
  check('正确密码登录成功', r.status === 200 && !!r.data.token, r.data);
  token = r.data.token || token;
}

{
  const r = await call(onRequest, '/api/events');
  check('无 token 访问被拒绝（401）', r.status === 401, r.data);
}

{
  const r = await call(onRequest, '/api/me', { token });
  check('GET /me 返回当前账号', r.status === 200 && r.data.user.email === email, r.data);
}

{
  const r = await call(onRequest, '/api/events', {
    method: 'POST',
    token,
    body: { title: '测试节日', date: 'not-a-date' },
  });
  check('非法日期被拒绝', r.status === 400 && r.data.error === 'invalid_date', r.data);
}

{
  const r = await call(onRequest, '/api/events', {
    method: 'POST',
    token,
    body: {
      title: '测试节日',
      date: todayCN(),
      tags: ['购物'],
      advance: [3, 0],
      channels: { email: true, feishu: '' },
      ai: { enabled: true, brief: '面向 B 端' },
    },
  });
  check('创建提醒成功', r.status === 200 && !!r.data.event.eid, r.data);
  eid = r.data.event ? r.data.event.eid : '';
  check('提前天数被去重排序', JSON.stringify(r.data.event.advance) === '[3,0]', r.data.event && r.data.event.advance);
}

{
  const r = await call(onRequest, '/api/events', { token });
  const ev = (r.data.events || [])[0];
  check('列表返回倒计时 days=0', r.status === 200 && ev && ev.days === 0, r.data.events);
}

{
  const r = await call(onRequest, '/api/preview', {
    method: 'POST',
    token,
    body: { title: '双十一', date: todayCN(), brief: '大促预热' },
  });
  check('文案预览走模板兜底', r.status === 200 && r.data.source === 'template', r.data);
  check('兜底文案包含可读内容', String(r.data.copy || '').length > 40, String(r.data.copy || '').length);
}

{
  const r = await call(onRequest, '/api/cron/tick', {
    method: 'POST',
    body: { cron_secret: 'wrong' },
  });
  check('定时入口拒绝错误口令（403）', r.status === 403, r.data);
}

{
  const r = await call(onRequest, '/api/cron/tick', {
    method: 'POST',
    body: { cron_secret: 'cron-secret-for-test', dry: true },
  });
  check('定时入口接受正确口令', r.status === 200 && r.data.ok === true, r.data);
  check('dry run 命中当天提醒', r.data.matched >= 1, r.data);
  check('dry run 不实际发送', r.data.sent === 0, r.data);
}

{
  const r = await call(onRequest, '/api/cron/tick', {
    method: 'POST',
    headers: { 'x-cron-secret': 'cron-secret-for-test' },
    body: { force: true },
  });
  check('无 SMTP 时发送失败但流程不崩', r.status === 200 && r.data.failed >= 1, r.data);
  const detail = (r.data.details || [])[0] || {};
  const res = (detail.results || [])[0] || {};
  check('失败原因标记为 smtp_not_configured', res.ok === false && res.error === 'smtp_not_configured', res);
}

{
  const r = await call(onRequest, '/api/logs', { token });
  check('发送记录已落库', r.status === 200 && (r.data.logs || []).length >= 1, r.data.logs && r.data.logs.length);
  check('巡检状态已记录', !!(r.data.lastRun && r.data.lastRun.ts), r.data.lastRun);
}

{
  const r = await call(onRequest, '/api/events/' + eid, { method: 'PUT', token, body: { title: '改名后的节日' } });
  check('修改提醒成功', r.status === 200 && r.data.event.title === '改名后的节日', r.data);
}

{
  const r = await call(onRequest, '/api/events/' + eid, { method: 'PUT', token, body: { enabled: false } });
  check('停用提醒成功', r.status === 200 && r.data.event.enabled === false, r.data);
}

{
  const r = await call(onRequest, '/api/cron/tick', {
    method: 'POST',
    body: { cron_secret: 'cron-secret-for-test', dry: true },
  });
  check('停用后不再命中', r.data.matched === 0, r.data);
}

{
  const r = await call(onRequest, '/api/events/' + eid, { method: 'DELETE', token });
  check('删除提醒成功', r.status === 200 && r.data.ok === true, r.data);
  const list = await call(onRequest, '/api/events', { token });
  check('删除后列表为空', (list.data.events || []).length === 0, list.data.events);
}

{
  // 多用户隔离
  const other = await call(onRequest, '/api/register', {
    method: 'POST',
    body: { email: 'other_' + email, password },
  });
  const otherToken = other.data.token;
  const mine = await call(onRequest, '/api/events', { token });
  const theirs = await call(onRequest, '/api/events', { token: otherToken });
  check('新用户看不到别人的提醒', (theirs.data.events || []).length === 0 && (mine.data.events || []).length === 0, {
    mine: mine.data.events.length,
    theirs: theirs.data.events.length,
  });
}

{
  // 法定节假日同步：预置缓存，避免测试依赖网络
  const u = await call(onRequest, '/api/register', {
    method: 'POST',
    body: { email: 'sync_' + email, password },
  });
  const t = u.data.token;
  const uid = u.data.user.u;
  const eid = 'sync001';

  await kv.put(
    `v_${uid}_${eid}`,
    JSON.stringify({
      eid,
      title: '春节',
      date: '2027-02-05',
      tags: ['法定'],
      src: 'statutory',
      srcName: '春节',
      advance: [7, 3, 1, 0],
      channels: { email: true },
      ai: { enabled: true },
      enabled: true,
    })
  );
  await kv.put(
    'hol_stat_2027',
    JSON.stringify({
      year: 2027,
      ts: Date.now(),
      source: 'test-fixture',
      list: [{ title: '春节', date: '2027-02-06', tag: '法定' }],
    })
  );

  const r = await call(onRequest, '/api/sync', { method: 'POST', token: t, body: { years: [2027] } });
  check('同步返回数据状态', r.status === 200 && r.data.years[0].published === true, r.data.years);
  check('同步对齐法定节日日期', r.data.applied.length === 1, r.data);
  const after = JSON.parse(await kv.get(`v_${uid}_${eid}`));
  check('提醒日期被更新为最新安排', after.date === '2027-02-06', after.date);

  // 手动改过日期后，同步不应覆盖
  after.date = '2027-02-05';
  after.dateEdited = true;
  await kv.put(`v_${uid}_${eid}`, JSON.stringify(after));
  await kv.put(
    'hol_stat_2027',
    JSON.stringify({
      year: 2027,
      ts: Date.now(),
      source: 'test-fixture',
      list: [{ title: '春节', date: '2027-02-07', tag: '法定' }],
    })
  );
  const r2 = await call(onRequest, '/api/sync', { method: 'POST', token: t, body: { years: [2027] } });
  const kept = JSON.parse(await kv.get(`v_${uid}_${eid}`));
  check('手动改过日期的提醒不被覆盖', r2.data.skipped.length === 1 && kept.date === '2027-02-05', {
    skipped: r2.data.skipped,
    date: kept.date,
  });

  const thisYear = new Date(Date.now() + 8 * 3600e3).getUTCFullYear();
  await kv.put(
    `hol_stat_${thisYear}`,
    JSON.stringify({ year: thisYear, ts: Date.now(), source: 'test-fixture', list: [{ title: '元旦', date: `${thisYear}-01-01`, tag: '法定' }] })
  );
  const g = await call(onRequest, '/api/sync', { token: t });
  check('GET /sync 返回年份状态', g.status === 200 && Array.isArray(g.data.years), g.data);

  // EdgeOne KV 只接受数字/字母/下划线组成的 key，这里兜住，别等上线才炸
  const badKeys = [...kv.map.keys()].filter((k) => !/^[A-Za-z0-9_]+$/.test(k));
  check('所有 KV key 只含字母数字下划线', badKeys.length === 0, badKeys);
}

console.log(`\n结果：${pass} 通过，${fail} 失败\n`);
process.exit(fail ? 1 : 0);
