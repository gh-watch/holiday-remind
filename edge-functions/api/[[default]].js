/**
 * Edge Function: 统一 API 入口。
 * 文件位于 edge-functions/api/[[default]].js，兜住 /api/* 的所有请求。
 *
 * 这里承担：账号、提醒配置、KV 读写、AI 文案、定时任务调度。
 * 真正的 SMTP 发信交给 node-functions/api/mail.js（Edge 运行时建不了 SMTP 连接）。
 */

/* ------------------------------- 基础工具 ------------------------------- */

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type,authorization,x-cron-secret',
  'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function getKV(env) {
  // 控制台绑定命名空间时把变量名设为 HOLIDAY_KV；
  // 部分运行时把绑定挂在 env 上，两种都兼容。
  if (typeof HOLIDAY_KV !== 'undefined' && HOLIDAY_KV) return HOLIDAY_KV;
  if (env && env.HOLIDAY_KV) return env.HOLIDAY_KV;
  return null;
}

async function kvGetJSON(kv, key) {
  const raw = await kv.get(key);
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function kvPutJSON(kv, key, value) {
  await kv.put(key, JSON.stringify(value));
}

/*
 * EdgeOne KV 的 key 只允许数字、字母和下划线（官方限制），
 * 所以所有 key 都在这里拼，避免冒号、邮箱里的 @ 和 . 被拒绝。
 */
const KEY = {
  user: (uid) => `u_${uid}`,
  session: (token) => `t_${token}`,
  eventPrefix: (uid) => `v_${uid}_`,
  event: (uid, eid) => `v_${uid}_${eid}`,
  logPrefix: (uid) => `l_${uid}_`,
  stat: (year) => `hol_stat_${year}`,
  sent: (uid, eid, ymd, d) => `s_${uid}_${eid}_${String(ymd).replace(/-/g, '')}_${d}`,
  metaLastRun: 'meta_lastRun',
  metaSync: 'meta_holSync',
};

/** 邮箱索引：邮箱里有 @ 和 .，不适合直接做 key，用散列前缀 */
async function emailIndexKey(email) {
  return `e_${(await sha256Hex(email)).slice(0, 40)}`;
}

async function listAll(kv, prefix) {
  const keys = [];
  let cursor;
  for (let i = 0; i < 50; i++) {
    const res = await kv.list({ prefix, limit: 200, cursor });
    if (res && Array.isArray(res.keys)) {
      for (const k of res.keys) keys.push(k.name || k.key || k);
    }
    if (!res || res.complete || !res.cursor) break;
    cursor = res.cursor;
  }
  return keys;
}

function randomHex(bytes) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(input) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

// 演示级口令散列：固定 pepper + 每个账号独立 salt，成本低、够用。
// 上线请换成 PBKDF2 / Argon2。
async function hashPassword(password, salt) {
  const pepper = 'holiday-radar-v1';
  return sha256Hex(`${pepper}:${salt}:${password}`);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 当前北京时间日期 YYYY-MM-DD */
function todayCN() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function addDays(dateStr, n) {
  const t = Date.parse(`${dateStr}T00:00:00Z`) + n * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

function daysUntil(dateStr, fromStr) {
  const a = Date.parse(`${dateStr}T00:00:00Z`);
  const b = Date.parse(`${fromStr}T00:00:00Z`);
  return Math.round((a - b) / 86400000);
}

function isValidDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function readBody(request) {
  try {
    return (await request.json()) || {};
  } catch {
    return null;
  }
}

/* --------------------------------- 鉴权 --------------------------------- */

async function authUser(context) {
  const { request, env } = context;
  const kv = getKV(env);
  if (!kv) return { error: json({ ok: false, error: 'kv_not_bound', hint: '在项目里绑定 KV，变量名用 HOLIDAY_KV' }, 500) };

  const header = request.headers.get('authorization') || '';
  const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  if (!token) return { error: json({ ok: false, error: 'unauthorized' }, 401) };

  const session = await kvGetJSON(kv, KEY.session(token));
  if (!session || !session.u || (session.exp && session.exp < Date.now())) {
    return { error: json({ ok: false, error: 'session_expired' }, 401) };
  }
  const user = await kvGetJSON(kv, KEY.user(session.u));
  if (!user) return { error: json({ ok: false, error: 'user_not_found' }, 401) };

  return { kv, user, token };
}

/* ------------------------------- 节日数据 ------------------------------- */

const FIXED_FESTIVALS = [
  ['元旦', '01-01', '法定'],
  ['情人节', '02-14', '国外'],
  ['劳动节', '05-01', '法定'],
  ['520', '05-20', '购物'],
  ['儿童节', '06-01', '大众'],
  ['618', '06-18', '购物'],
  ['教师节', '09-10', '大众'],
  ['国庆节', '10-01', '法定'],
  ['万圣节', '10-31', '国外'],
  ['双十一', '11-11', '购物'],
  ['双十二', '12-12', '购物'],
  ['平安夜', '12-24', '国外'],
  ['圣诞节', '12-25', '国外'],
  ['跨年夜', '12-31', '大众'],
];

const STATUTORY_NAMES = ['元旦', '春节', '清明节', '劳动节', '端午节', '中秋节', '国庆节'];

function nthWeekdayOfMonth(year, month, weekday, n) {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const offset = (weekday - first.getUTCDay() + 7) % 7;
  const day = 1 + offset + (n - 1) * 7;
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function ruleBasedFestivals(year) {
  const thanksgiving = nthWeekdayOfMonth(year, 11, 4, 4); // 11 月第 4 个周四
  return [
    { title: '母亲节', date: nthWeekdayOfMonth(year, 5, 0, 2), tag: '国外' },
    { title: '父亲节', date: nthWeekdayOfMonth(year, 6, 0, 3), tag: '国外' },
    { title: '感恩节', date: thanksgiving, tag: '国外' },
    { title: '黑色星期五', date: addDays(thanksgiving, 1), tag: '购物' },
    { title: '网络星期一', date: addDays(thanksgiving, 4), tag: '购物' },
  ];
}

async function fetchJsonWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 8000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 从 holiday-cn 拉当年法定节假日；失败返回空数组，不阻断流程。
 * 依次尝试 jsDelivr 镜像与 GitHub 原始地址（国内访问 jsDelivr 更稳）。
 */
async function fetchStatutory(year) {
  const urls = [
    `https://fastly.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json`,
    `https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json`,
    `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${year}.json`,
  ];
  for (const url of urls) {
    try {
      const data = await fetchJsonWithTimeout(url, 9000);
      const days = Array.isArray(data && data.days) ? data.days : [];
      const byName = new Map();
      for (const d of days) {
        if (!d || !d.name || !d.date) continue;
        if (!String(d.date).startsWith(String(year))) continue;
        if (!STATUTORY_NAMES.includes(d.name)) continue;
        if (!isValidDate(d.date)) continue;

        const prev = byName.get(d.name);
        // 同一天连续休假的区间里取假期首日；跳过调休补班的日期
        const better =
          !prev ||
          (d.isOffDay === true && prev.isOffDay !== true) ||
          (d.isOffDay === prev.isOffDay && d.date < prev.date);
        if (better) byName.set(d.name, { date: d.date, isOffDay: d.isOffDay });
      }
      const out = Array.from(byName, ([title, v]) => ({ title, date: v.date, tag: '法定' }));
      if (out.length) return { list: out, source: url };
    } catch {
      // 换下一个源
    }
  }
  return { list: [], source: null };
}

/* 法定节假日缓存：7 天内直接读 KV，避免每天巡检都去打 GitHub */
const STAT_TTL = 7 * 86400000;

async function getStatutoryCached(kv, year, force) {
  const key = KEY.stat(year);
  const cached = kv ? await kvGetJSON(kv, key) : null;
  const fresh = Date.now() - ((cached && cached.ts) || 0) < STAT_TTL;
  const usable = cached && Array.isArray(cached.list) && cached.list.length > 0;

  if (!force && usable && fresh) return { ...cached, cached: true };

  const pulled = await fetchStatutory(year);
  if (pulled.list.length) {
    const rec = { year, ts: Date.now(), source: pulled.source, list: pulled.list };
    if (kv) await kvPutJSON(kv, key, rec);
    return { ...rec, cached: false };
  }
  if (usable) return { ...cached, cached: true, stale: true };
  return { year, ts: 0, source: null, list: [], cached: false, missing: true };
}

function summarizeStat(stat) {
  return {
    year: stat.year,
    count: (stat.list || []).length,
    published: (stat.list || []).length > 0,
    source: stat.source || null,
    cached: !!stat.cached,
    stale: !!stat.stale,
    syncedAt: stat.ts ? new Date(stat.ts).toISOString() : null,
  };
}

async function collectFestivals(kv, year, force) {
  const statutory = await getStatutoryCached(kv, year, force);
  const map = new Map();

  for (const item of statutory.list) map.set(item.title, { ...item, src: 'statutory' });

  for (const [title, mmdd, tag] of FIXED_FESTIVALS) {
    if (!map.has(title)) map.set(title, { title, date: `${year}-${mmdd}`, tag, src: 'builtin' });
  }
  for (const item of ruleBasedFestivals(year)) {
    if (!map.has(item.title)) map.set(item.title, { ...item, src: 'builtin' });
  }

  const list = Array.from(map.values()).sort((a, b) => a.date.localeCompare(b.date));
  return {
    list,
    year,
    source: statutory.source,
    cached: !!statutory.cached,
    published: statutory.list.length > 0,
    syncedAt: statutory.ts ? new Date(statutory.ts).toISOString() : null,
  };
}

/* -------------------------------- AI 文案 -------------------------------- */

function fallbackCopy(event, days, brief) {
  const when = days === 0 ? '就是今天' : `还有 ${days} 天`;
  const angle = brief || '结合产品卖点做场景化表达';
  return [
    `${event.title}${when}。提前把内容排期定下来，别等到当天临时找素材。`,
    '',
    `文案一｜${event.title}${days === 0 ? '当天' : `倒计时 ${days} 天`}`,
    `把「${event.title}」变成一次具体的用户对话：${angle}。留一个明确的行动指令，比喊口号有效。`,
    '',
    '文案二｜轻量互动',
    `问一句和节日相关的小问题，评论区会比单向发布更热闹。`,
    '',
    '文案三｜临门一脚',
    days <= 1
      ? '今天最后一条：时间、入口、权益，三句话说清楚。'
      : `距离${event.title}还有 ${days} 天，今天适合先放预告，把期待攒起来。`,
    '',
    `选题角度｜${angle}`,
  ].join('\n');
}

async function generateCopy(env, user, event, days) {
  const brief = (event.ai && event.ai.brief) || user.aiBrief || '';
  const apiKey = env.AI_API_KEY || env.MAKERS_MODELS_KEY || '';
  const enabled = !event.ai || event.ai.enabled !== false;
  if (!enabled || !apiKey) {
    return { text: fallbackCopy(event, days, brief), source: 'template' };
  }

  const base = (env.AI_BASE_URL || 'https://ai-gateway.edgeone.link/v1').replace(/\/$/, '');
  const model = env.AI_MODEL || '@makers/deepseek-v4-flash';

  const system =
    '你是一名资深社交媒体运营。输出中文，语气自然、具体，避免空话和过度使用 emoji。' +
    '严格按下面结构输出纯文本，不要 markdown 代码块，不要加标题符号：\n' +
    '第一行：一句话说明这个节日的内容机会\n' +
    '然后输出三条文案，分别以「文案一｜」「文案二｜」「文案三｜」开头，每条不超过 80 字\n' +
    '最后一行以「选题角度｜」开头，给一个可执行的拍摄或选题建议';

  const userPrompt =
    `节日：${event.title}\n日期：${event.date}\n距离今天还有 ${days} 天\n` +
    `节日类型：${(event.tags || []).join('、') || '通用'}\n` +
    (brief ? `运营侧补充要求：${brief}\n` : '') +
    '请按要求输出。';

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.8,
        max_tokens: 700,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) throw new Error(`AI HTTP ${res.status}`);
    const data = await res.json();
    const text =
      data && data.choices && data.choices[0] && data.choices[0].message
        ? String(data.choices[0].message.content || '').trim()
        : '';
    if (!text) throw new Error('empty completion');
    return { text, source: model };
  } catch (err) {
    return {
      text: fallbackCopy(event, days, brief),
      source: 'template',
      error: String(err && err.message ? err.message : err),
    };
  }
}

/* -------------------------------- 邮件模板 ------------------------------- */

function copyToHtml(text) {
  return String(text)
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (!t) return '<div style="height:10px"></div>';
      if (/^文案[一二三]｜/.test(t)) {
        return `<div style="margin:18px 0 6px;font-size:13px;letter-spacing:1px;color:#c2410c;font-weight:600">${esc(
          t.split('｜')[0]
        )}</div><div>${esc(t.split('｜').slice(1).join('｜'))}</div>`;
      }
      if (/^选题角度｜/.test(t)) {
        return `<div style="margin-top:22px;padding:14px 16px;background:#faf6f0;border-left:3px solid #c2410c;border-radius:6px;font-size:14px;color:#57534e">${esc(
          t
        )}</div>`;
      }
      return `<div>${esc(t)}</div>`;
    })
    .join('');
}

function buildEmail({ event, days, copy, user }) {
  const badge = days === 0 ? '今天就是' : `还有 ${days} 天`;
  const subject = days === 0 ? `【今天】${event.title}` : `【T-${days}】${event.title} · ${event.date}`;

  const html = `<!doctype html>
<html><body style="margin:0;padding:24px 12px;background:#f4f1ea;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;">
  <div style="max-width:620px;margin:0 auto;background:#ffffff;border:1px solid #e7e0d6;border-radius:16px;overflow:hidden;">
    <div style="padding:24px 28px 22px;background:#1c1917;color:#faf8f5;">
      <div style="font-size:11px;letter-spacing:3px;color:#a8a29e;">HOLIDAY RADAR</div>
      <div style="font-size:26px;font-weight:700;margin-top:8px;line-height:1.25;">${esc(event.title)}</div>
      <div style="margin-top:10px;font-size:13px;color:#d6cdc0;">${esc(event.date)} · ${badge}</div>
    </div>
    <div style="padding:26px 28px;color:#292524;font-size:15px;line-height:1.8;">
      ${copyToHtml(copy)}
    </div>
    <div style="padding:16px 28px;border-top:1px solid #f1ece3;color:#a8a29e;font-size:12px;line-height:1.7;">
      发送给 ${esc(user.email)} · 由节日雷达自动生成并投递<br/>
      如果不希望继续接收，可在提醒设置里关闭邮件渠道。
    </div>
  </div>
</body></html>`;

  return { subject, html };
}

/* -------------------------------- 发送渠道 ------------------------------- */

async function sendEmail(context, user, mail) {
  const { request, env } = context;
  if (!env.SMTP_HOST) return { ok: false, error: 'smtp_not_configured' };

  const origin = new URL(request.url).origin;
  try {
    const res = await fetch(`${origin}/api/mail`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-secret': env.INTERNAL_SECRET || '',
      },
      body: JSON.stringify({ to: user.email, subject: mail.subject, html: mail.html }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.error || `mail_http_${res.status}`, message: data.message };
    }
    return { ok: true, id: data.messageId };
  } catch (err) {
    return { ok: false, error: 'mail_fetch_failed', message: String(err && err.message ? err.message : err) };
  }
}

async function sendFeishu(webhook, text) {
  if (!webhook) return { ok: false, error: 'no_webhook' };
  try {
    const res = await fetch(webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text } }),
    });
    const data = await res.json().catch(() => ({}));
    const code = data && (data.code !== undefined ? data.code : data.StatusCode);
    if (!res.ok || (code !== undefined && code !== 0)) {
      return { ok: false, error: `feishu_${code !== undefined ? code : res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: 'feishu_failed', message: String(err && err.message ? err.message : err) };
  }
}

async function deliver(context, user, event, days, copy) {
  const results = [];
  const channels = event.channels || {};
  const mail = buildEmail({ event, days, copy, user });

  if (channels.email !== false) {
    results.push({ channel: 'email', ...(await sendEmail(context, user, mail)) });
  }
  if (channels.feishu) {
    const text = `【${days === 0 ? '今天' : `T-${days}`}】${event.title}（${event.date}）\n\n${copy}`;
    results.push({ channel: 'feishu', ...(await sendFeishu(channels.feishu, text)) });
  }
  return results;
}

/* --------------------------------- 主路由 -------------------------------- */

export default async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api/, '') || '/';

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: JSON_HEADERS });
  }

  const kv = getKV(env);
  if (!kv) {
    return json(
      { ok: false, error: 'kv_not_bound', hint: '在 EdgeOne 控制台的 KV 存储里绑定命名空间，变量名填 HOLIDAY_KV' },
      500
    );
  }

  // ---------- 公开接口 ----------

  if (path === '/health' && request.method === 'GET') {
    return json({
      ok: true,
      today: todayCN(),
      kv: true,
      smtp: Boolean(env.SMTP_HOST),
      ai: Boolean(env.AI_API_KEY || env.MAKERS_MODELS_KEY),
      aiModel: env.AI_MODEL || '@makers/deepseek-v4-flash',
      cronConfigured: Boolean(env.CRON_SECRET),
    });
  }

  if (path === '/register' && request.method === 'POST') {
    const body = await readBody(request);
    if (!body) return json({ ok: false, error: 'invalid_json' }, 400);

    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ ok: false, error: 'invalid_email' }, 400);
    if (password.length < 6) return json({ ok: false, error: 'password_too_short' }, 400);

    const existing = await kv.get(await emailIndexKey(email));
    if (existing) return json({ ok: false, error: 'email_exists' }, 409);

    const uid = randomHex(8);
    const salt = randomHex(8);
    const user = {
      u: uid,
      email,
      salt,
      hash: await hashPassword(password, salt),
      createdAt: Date.now(),
      ai: { enabled: true, brief: '' },
    };

    await kvPutJSON(kv, KEY.user(uid), user);
    await kv.put(await emailIndexKey(email), uid);

    const token = randomHex(24);
    await kvPutJSON(kv, KEY.session(token), { u: uid, exp: Date.now() + 30 * 86400000 });

    return json({ ok: true, token, user: publicUser(user) });
  }

  if (path === '/login' && request.method === 'POST') {
    const body = await readBody(request);
    if (!body) return json({ ok: false, error: 'invalid_json' }, 400);

    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const uid = await kv.get(await emailIndexKey(email));
    if (!uid) return json({ ok: false, error: 'invalid_credentials' }, 401);

    const user = await kvGetJSON(kv, KEY.user(uid));
    if (!user) return json({ ok: false, error: 'invalid_credentials' }, 401);
    if ((await hashPassword(password, user.salt)) !== user.hash) {
      return json({ ok: false, error: 'invalid_credentials' }, 401);
    }

    const token = randomHex(24);
    await kvPutJSON(kv, KEY.session(token), { u: uid, exp: Date.now() + 30 * 86400000 });
    return json({ ok: true, token, user: publicUser(user) });
  }

  // ---------- 定时任务 ----------

  if (path === '/cron/tick' && request.method === 'POST') {
    const body = (await readBody(request)) || {};
    const headerSecret = request.headers.get('x-cron-secret') || '';
    const secret = headerSecret || body.cron_secret || '';
    if (!env.CRON_SECRET) {
      return json({ ok: false, error: 'cron_secret_not_set', hint: '先配置环境变量 CRON_SECRET' }, 500);
    }
    if (secret !== env.CRON_SECRET) return json({ ok: false, error: 'forbidden' }, 403);

    return json(await runCron(context, { dry: Boolean(body.dry), force: Boolean(body.force) }));
  }

  // ---------- 以下需要登录 ----------

  const auth = await authUser(context);
  if (auth.error) return auth.error;
  const { user, token } = auth;

  if (path === '/me' && request.method === 'GET') {
    return json({ ok: true, user: publicUser(user) });
  }

  if (path === '/me' && request.method === 'PUT') {
    const body = await readBody(request);
    if (!body) return json({ ok: false, error: 'invalid_json' }, 400);
    if (body.ai && typeof body.ai === 'object') {
      user.ai = {
        enabled: body.ai.enabled !== false,
        brief: String(body.ai.brief || '').slice(0, 200),
      };
    }
    await kvPutJSON(kv, KEY.user(user.u), user);
    return json({ ok: true, user: publicUser(user) });
  }

  if (path === '/logout' && request.method === 'POST') {
    await kv.delete(KEY.session(token));
    return json({ ok: true });
  }

  if (path === '/events' && request.method === 'GET') {
    const events = await loadEvents(kv, user.u);
    const today = todayCN();
    const enriched = events
      .map((e) => ({ ...e, days: daysUntil(e.date, today) }))
      .sort((a, b) => a.days - b.days);
    return json({ ok: true, today, events: enriched });
  }

  if (path === '/events' && request.method === 'POST') {
    const body = await readBody(request);
    if (!body) return json({ ok: false, error: 'invalid_json' }, 400);
    const normalized = normalizeEvent(body);
    if (normalized.error) return json({ ok: false, error: normalized.error }, 400);

    const eid = randomHex(6);
    const event = { eid, ...normalized.value, createdAt: Date.now() };
    await kvPutJSON(kv, KEY.event(user.u, eid), event);
    return json({ ok: true, event });
  }

  if (path.startsWith('/events/') && path.split('/').length === 3) {
    const eid = path.split('/')[2];
    const key = KEY.event(user.u, eid);
    const event = await kvGetJSON(kv, key);
    if (!event) return json({ ok: false, error: 'not_found' }, 404);

    if (request.method === 'PUT') {
      const body = await readBody(request);
      if (!body) return json({ ok: false, error: 'invalid_json' }, 400);
      const normalized = normalizeEvent({ ...event, ...body });
      if (normalized.error) return json({ ok: false, error: normalized.error }, 400);
      const next = { ...event, ...normalized.value };
      // 用户手动改过日期就不再让同步覆盖
      if (body.date && body.date !== event.date) next.dateEdited = true;
      await kvPutJSON(kv, key, next);
      return json({ ok: true, event: next });
    }

    if (request.method === 'DELETE') {
      await kv.delete(key);
      return json({ ok: true });
    }

    if (request.method === 'GET') {
      return json({ ok: true, event, days: daysUntil(event.date, todayCN()) });
    }
  }

  // 立刻发一次，用于验证渠道是否打通
  if (path.startsWith('/events/') && path.endsWith('/test') && request.method === 'POST') {
    const eid = path.split('/')[2];
    const event = await kvGetJSON(kv, KEY.event(user.u, eid));
    if (!event) return json({ ok: false, error: 'not_found' }, 404);

    const days = daysUntil(event.date, todayCN());
    if (days < 0) return json({ ok: false, error: 'event_passed', days }, 400);
    const copy = await generateCopy(env, user, event, days);
    const results = await deliver(context, user, event, days, copy.text);
    await writeLog(kv, user.u, { title: event.title, kind: 'manual', days, copySource: copy.source, results });
    return json({ ok: results.some((r) => r.ok), results, copy: copy.text, source: copy.source });
  }

  if (path === '/preview' && request.method === 'POST') {
    const body = (await readBody(request)) || {};
    const draft = {
      title: String(body.title || '示例节日').slice(0, 60),
      date: isValidDate(body.date) ? body.date : todayCN(),
      tags: Array.isArray(body.tags) ? body.tags : [],
      ai: { enabled: true, brief: String(body.brief || '').slice(0, 200) },
    };
    const days = daysUntil(draft.date, todayCN());
    const copy = await generateCopy(env, user, draft, days);
    return json({ ok: true, days, copy: copy.text, source: copy.source, error: copy.error || null });
  }

  if (path === '/logs' && request.method === 'GET') {
    const keys = await listAll(kv, KEY.logPrefix(user.u));
    const sliced = keys.sort().slice(-60).reverse();
    const logs = [];
    for (const key of sliced) {
      const item = await kvGetJSON(kv, key);
      if (item) logs.push(item);
    }
    const run = await kvGetJSON(kv, KEY.metaLastRun);
    return json({ ok: true, logs, lastRun: run });
  }

  if (path === '/seed' && request.method === 'POST') {
    const body = (await readBody(request)) || {};
    const year = Number(body.year) || Number(todayCN().slice(0, 4));
    const stat = await collectFestivals(kv, year, Boolean(body.force));
    const { list, source } = stat;

    if (!body.create) {
      return json({
        ok: true,
        year,
        source,
        cached: stat.cached,
        published: stat.published,
        syncedAt: stat.syncedAt,
        festivals: list,
      });
    }

    const existing = await loadEvents(kv, user.u);
    const seen = new Set(existing.map((e) => `${e.title}|${e.date}`));
    const created = [];
    for (const item of list) {
      if (seen.has(`${item.title}|${item.date}`)) continue;
      const eid = randomHex(6);
      const event = {
        eid,
        title: item.title,
        date: item.date,
        tags: [item.tag],
        src: item.src || 'builtin',
        srcName: item.title,
        advance: [7, 3, 1, 0],
        channels: { email: true, feishu: '' },
        ai: { enabled: true, brief: '' },
        enabled: true,
        createdAt: Date.now(),
      };
      await kvPutJSON(kv, KEY.event(user.u, eid), event);
      created.push(event);
    }
    return json({
      ok: true,
      year,
      source,
      cached: stat.cached,
      published: stat.published,
      created: created.length,
      skipped: list.length - created.length,
    });
  }

  // 法定节假日同步：拉最新数据，并把「源自法定节日」的提醒日期对齐
  if (path === '/sync') {
    const body = request.method === 'POST' ? (await readBody(request)) || {} : {};
    const thisYear = Number(todayCN().slice(0, 4));

    let years = Array.isArray(body.years) && body.years.length
      ? body.years.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 2000 && n < 2100)
      : [thisYear, thisYear + 1];
    years = Array.from(new Set(years)).sort();

    const force = Boolean(body.force);
    const stats = [];
    for (const y of years) stats.push(await getStatutoryCached(kv, y, force));

    if (request.method === 'GET') {
      return json({ ok: true, today: todayCN(), years: stats.map(summarizeStat) });
    }

    const yearsInfo = stats.map(summarizeStat);

    if (body.apply === false) {
      return json({ ok: true, years: yearsInfo, applied: [], skipped: [] });
    }

    const existing = await loadEvents(kv, user.u);
    const applied = [];
    const skipped = [];

    for (const stat of stats) {
      if (!stat.list || !stat.list.length) continue;
      for (const ev of existing) {
        if (ev.src !== 'statutory' || !ev.srcName) continue;
        if (!String(ev.date).startsWith(String(stat.year))) continue;

        const hit = stat.list.find((s) => s.title === ev.srcName);
        if (!hit || hit.date === ev.date) continue;

        if (ev.dateEdited) {
          skipped.push({ title: ev.title, from: ev.date, to: hit.date, reason: 'manual_edit' });
          continue;
        }
        const from = ev.date;
        const next = { ...ev, date: hit.date, syncedAt: Date.now() };
        await kvPutJSON(kv, KEY.event(user.u, ev.eid), next);
        ev.date = hit.date;
        applied.push({ title: ev.title, from, to: hit.date });
      }
    }

    await kvPutJSON(kv, KEY.metaSync, {
      ts: new Date().toISOString(),
      years: yearsInfo.map((y) => ({ year: y.year, count: y.count, published: y.published })),
    });

    return json({ ok: true, years: yearsInfo, applied, skipped });
  }

  // 手动触发一次巡检（只发自己）
  if (path === '/run-now' && request.method === 'POST') {
    const body = (await readBody(request)) || {};
    return json(await runCron(context, { dry: Boolean(body.dry), force: true, onlyUid: user.u }));
  }

  return json({ ok: false, error: 'not_found', path }, 404);
}

/* --------------------------------- 内部逻辑 -------------------------------- */

function publicUser(user) {
  return {
    u: user.u,
    email: user.email,
    createdAt: user.createdAt,
    ai: user.ai || { enabled: true, brief: '' },
  };
}

function normalizeEvent(input) {
  const title = String(input.title || '').trim();
  if (!title) return { error: 'title_required' };
  if (title.length > 60) return { error: 'title_too_long' };

  const date = String(input.date || '').trim();
  if (!isValidDate(date)) return { error: 'invalid_date' };

  let advance = Array.isArray(input.advance) ? input.advance : [7, 3, 1, 0];
  advance = Array.from(
    new Set(
      advance
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n >= 0 && n <= 90)
    )
  ).sort((a, b) => b - a);
  if (!advance.length) advance = [0];

  const channels = {
    email: !(input.channels && input.channels.email === false),
    feishu: String((input.channels && input.channels.feishu) || '').trim().slice(0, 300),
  };

  const ai = {
    enabled: !(input.ai && input.ai.enabled === false),
    brief: String((input.ai && input.ai.brief) || '').slice(0, 200),
  };

  return {
    value: {
      title,
      date,
      tags: Array.isArray(input.tags) ? input.tags.slice(0, 5).map((t) => String(t).slice(0, 20)) : [],
      advance,
      channels,
      ai,
      enabled: input.enabled !== false,
    },
  };
}

async function loadEvents(kv, uid) {
  const keys = await listAll(kv, KEY.eventPrefix(uid));
  const events = [];
  for (const key of keys) {
    const item = await kvGetJSON(kv, key);
    if (item) events.push(item);
  }
  return events;
}

async function writeLog(kv, uid, payload) {
  const ts = new Date().toISOString();
  const key = `l_${uid}_${Date.now()}_${randomHex(3)}`;
  await kvPutJSON(kv, key, { ts, ...payload });
}

async function runCron(context, options) {
  const { env } = context;
  const kv = getKV(env);
  const today = todayCN();
  const dry = Boolean(options.dry);
  const force = Boolean(options.force);
  const onlyUid = options.onlyUid || null;

  // 每次巡检顺带刷新法定节假日缓存（7 天内有缓存就不联网，失败不影响提醒）
  const syncYears = [];
  try {
    const y = Number(today.slice(0, 4));
    for (const yy of [y, y + 1]) {
      const stat = await getStatutoryCached(kv, yy, false);
      syncYears.push(summarizeStat(stat));
    }
  } catch {
    // 数据源不可用时继续走提醒流程
  }

  const keys = await listAll(kv, 'v_');
  const targets = [];

  for (const key of keys) {
    const [, uid, eid] = key.split('_');
    if (!uid || !eid) continue;
    if (onlyUid && uid !== onlyUid) continue;

    const event = await kvGetJSON(kv, key);
    if (!event || event.enabled === false) continue;

    const days = daysUntil(event.date, today);
    if (days < 0 || days > 90) continue;
    if (!Array.isArray(event.advance) || !event.advance.includes(days)) continue;

    const sentKey = KEY.sent(uid, eid, today, days);
    if (!force && (await kv.get(sentKey))) continue;

    targets.push({ uid, eid, event, days, sentKey });
  }

  const details = [];
  let sent = 0;
  let failed = 0;

  for (const target of targets) {
    const user = await kvGetJSON(kv, KEY.user(target.uid));
    if (!user) continue;

    const copy = await generateCopy(env, user, target.event, target.days);

    if (dry) {
      details.push({ title: target.event.title, days: target.days, email: user.email, source: copy.source, dry: true });
      continue;
    }

    const results = await deliver(context, user, target.event, target.days, copy.text);
    const ok = results.some((r) => r.ok);
    if (ok) sent++;
    else failed++;

    await writeLog(kv, target.uid, {
      title: target.event.title,
      kind: 'cron',
      days: target.days,
      copySource: copy.source,
      results,
    });

    if (ok) await kv.put(target.sentKey, '1');
    details.push({ title: target.event.title, days: target.days, email: user.email, results, source: copy.source });
  }

  const summary = { ok: true, today, matched: targets.length, sent, failed, dry, details, holidays: syncYears };

  if (!dry) {
    await kvPutJSON(kv, KEY.metaLastRun, {
      ts: new Date().toISOString(),
      today,
      matched: targets.length,
      sent,
      failed,
      holidays: syncYears,
    });
  }

  return summary;
}
