/**
 * Node Function: 只做一件事 —— 通过 SMTP 发信。
 * 放在 node-functions 下是为了能用完整 Node 运行时（net/tls），
 * Edge Functions 无法直接建 SMTP 长连接。
 */
import nodemailer from 'nodemailer';

let cachedTransport = null;

function getTransport() {
  if (cachedTransport) return cachedTransport;
  const port = Number(process.env.SMTP_PORT || 465);
  cachedTransport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: String(process.env.SMTP_SECURE || 'true') === 'true' || port === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 20000,
  });
  return cachedTransport;
}

export default async function onRequest(context) {
  const { request } = context;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (request.method !== 'POST') {
    return reply({ ok: false, error: 'method_not_allowed' }, 405);
  }

  const secret = request.headers.get('x-internal-secret') || '';
  if (!process.env.INTERNAL_SECRET || secret !== process.env.INTERNAL_SECRET) {
    return reply({ ok: false, error: 'unauthorized' }, 401);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return reply({ ok: false, error: 'invalid_json' }, 400);
  }

  const to = String(body.to || '').trim();
  const subject = String(body.subject || '').slice(0, 200);
  const html = String(body.html || '');
  if (!to || !subject || !html) {
    return reply({ ok: false, error: 'to_subject_html_required' }, 400);
  }
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER) {
    return reply({ ok: false, error: 'smtp_not_configured' }, 500);
  }

  try {
    const info = await getTransport().sendMail({
      from: process.env.MAIL_FROM || process.env.SMTP_USER,
      to,
      subject,
      html,
    });
    return reply({ ok: true, messageId: info.messageId || null, accepted: info.accepted || [] });
  } catch (err) {
    return reply({ ok: false, error: 'smtp_error', message: String(err && err.message ? err.message : err) }, 502);
  }
}

function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type,x-internal-secret',
    'access-control-allow-methods': 'POST,OPTIONS',
  };
}

function reply(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...corsHeaders() },
  });
}
