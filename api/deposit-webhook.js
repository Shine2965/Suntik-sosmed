/**
 * POST /api/deposit-webhook
 * Webhook/callback deposit (SyahPay / provider).
 *
 * Verifikasi: HMAC-SHA256
 * Header: X-Webhook-Signature  (hex, atau "sha256=<hex>")
 * Secret: env DEPOSIT_WEBHOOK_SECRET / WEBHOOK_SECRET
 *         (default dari setup user — ganti di Vercel ENV)
 *
 * Body contoh (fleksibel):
 * {
 *   "status": "paid",
 *   "invoice_id": "...",
 *   "amount": 50500,
 *   "data": { "invoice_id": "...", "status": "paid" }
 * }
 *
 * ENV:
 *   DEPOSIT_WEBHOOK_SECRET
 *   SYAHPAY_API_KEY (opsional: re-cek status ke provider)
 *   SUPABASE_URL
 *   SUPABASE_SERVICE_ROLE_KEY
 */

const crypto = require('crypto');

const DEFAULT_SECRET = 'whsec_c71dfec4ba7928f1241e40f43d18cbb7a19992a8';

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-Webhook-Signature, x-webhook-signature'
  );
  res.end(JSON.stringify(body));
}

function readRawBody(req) {
  return new Promise((resolve) => {
    if (Buffer.isBuffer(req.body)) {
      resolve(req.body.toString('utf8'));
      return;
    }
    if (typeof req.body === 'string') {
      resolve(req.body);
      return;
    }
    if (req.body && typeof req.body === 'object') {
      try {
        resolve(JSON.stringify(req.body));
        return;
      } catch (_) {}
    }
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 2e6) raw = raw.slice(0, 2e6);
    });
    req.on('end', () => resolve(raw || ''));
    req.on('error', () => resolve(''));
  });
}

function timingSafeEqualStr(a, b) {
  try {
    const ba = Buffer.from(String(a), 'utf8');
    const bb = Buffer.from(String(b), 'utf8');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
  } catch (_) {
    return false;
  }
}

function normalizeSig(sig) {
  let s = String(sig || '').trim();
  if (!s) return '';
  // sha256=hex / v1=hex
  const m = s.match(/^(?:sha256|v1)=(.+)$/i);
  if (m) s = m[1].trim();
  return s.toLowerCase();
}

function computeHmacHex(secret, raw) {
  return crypto.createHmac('sha256', secret).update(raw, 'utf8').digest('hex');
}

function verifySignature(secret, raw, headerSig) {
  const got = normalizeSig(headerSig);
  if (!got || !secret) return false;
  const expect = computeHmacHex(secret, raw);
  if (timingSafeEqualStr(got, expect)) return true;
  // Beberapa provider pakai base64
  try {
    const b64 = crypto.createHmac('sha256', secret).update(raw, 'utf8').digest('base64');
    if (timingSafeEqualStr(got, b64.toLowerCase()) || timingSafeEqualStr(headerSig.trim(), b64)) {
      return true;
    }
  } catch (_) {}
  return false;
}

async function sb(url, key, path, opts = {}) {
  const r = await fetch(url.replace(/\/$/, '') + path, {
    ...opts,
    headers: {
      apikey: key,
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
      ...(opts.headers || {})
    }
  });
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {}
  return { ok: r.ok, status: r.status, json, text };
}

async function sbRpc(url, key, fn, args) {
  return sb(url, key, '/rest/v1/rpc/' + fn, {
    method: 'POST',
    body: JSON.stringify(args || {})
  });
}

function pick(obj, keys) {
  for (const k of keys) {
    if (obj && obj[k] != null && String(obj[k]).trim() !== '') return obj[k];
  }
  return null;
}

module.exports = async (req, res) => {
  try {
    if (req.method === 'OPTIONS') return send(res, 204, {});
    if (req.method !== 'POST') {
      return send(res, 405, { success: false, message: 'POST only' });
    }

    const SECRET = (
      process.env.DEPOSIT_WEBHOOK_SECRET ||
      process.env.WEBHOOK_SECRET ||
      process.env.SYAHPAY_WEBHOOK_SECRET ||
      DEFAULT_SECRET
    ).trim();

    const SUPABASE_URL = (
      process.env.SUPABASE_URL ||
      process.env.NEXT_PUBLIC_SUPABASE_URL ||
      ''
    ).replace(/\/$/, '');
    const SUPABASE_KEY =
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.SUPABASE_ANON_KEY ||
      '';
    const SYAHPAY_KEY = (
      process.env.SYAHPAY_API_KEY ||
      process.env.SYAHPAY_APIKEY ||
      ''
    ).trim();

    if (!SUPABASE_URL || !SUPABASE_KEY) {
      return send(res, 500, {
        success: false,
        message: 'SUPABASE_URL / SERVICE_ROLE_KEY belum di-set'
      });
    }

    const raw = await readRawBody(req);
    const headerSig =
      req.headers['x-webhook-signature'] ||
      req.headers['X-Webhook-Signature'] ||
      req.headers['x-signature'] ||
      '';

    if (!verifySignature(SECRET, raw, headerSig)) {
      // Beberapa proxy mengubah body — coba verifikasi ulang dari JSON stringify stabil
      let altOk = false;
      try {
        const parsed = JSON.parse(raw || '{}');
        const stable = JSON.stringify(parsed);
        altOk = verifySignature(SECRET, stable, headerSig);
      } catch (_) {}
      if (!altOk) {
        console.warn('deposit-webhook invalid signature');
        return send(res, 401, {
          success: false,
          message: 'Invalid X-Webhook-Signature'
        });
      }
    }

    let body = {};
    try {
      body = JSON.parse(raw || '{}');
    } catch (_) {
      body = {};
    }
    const data = body.data && typeof body.data === 'object' ? body.data : {};

    let status = String(
      pick(body, ['status', 'payment_status', 'invoice_status']) ||
        pick(data, ['status', 'payment_status']) ||
        ''
    ).toLowerCase();

    let invoiceId = String(
      pick(body, ['invoice_id', 'invoiceId', 'invoice', 'ref', 'refid', 'trx_id', 'id']) ||
        pick(data, ['invoice_id', 'invoiceId', 'invoice', 'refid', 'id']) ||
        ''
    ).trim();

    const amountHook = Number(
      pick(body, ['amount', 'total', 'total_amount', 'nominal']) ||
        pick(data, ['amount', 'total', 'total_amount']) ||
        0
    );

    // Opsional: re-cek status ke SyahPay biar tidak percaya payload mentah saja
    if (invoiceId && SYAHPAY_KEY) {
      try {
        const stUrl =
          'https://syahpay.biz.id/api/invoice/status?invoice_id=' +
          encodeURIComponent(invoiceId) +
          '&apikey=' +
          encodeURIComponent(SYAHPAY_KEY) +
          '&api_key=' +
          encodeURIComponent(SYAHPAY_KEY);
        const r = await fetch(stUrl, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'x-api-key': SYAHPAY_KEY,
            Authorization: 'Bearer ' + SYAHPAY_KEY
          }
        });
        const t = await r.text();
        let j = null;
        try {
          j = JSON.parse(t);
        } catch (_) {}
        if (j && j.status) status = String(j.status).toLowerCase();
        if (j && j.invoice_id) invoiceId = String(j.invoice_id).trim();
      } catch (e) {
        console.warn('syahpay recheck', e.message || e);
      }
    }

    if (!invoiceId) {
      return send(res, 400, { success: false, message: 'invoice_id tidak ada di payload' });
    }

    // Cari deposit
    let dep = null;
    const q1 = await sb(
      SUPABASE_URL,
      SUPABASE_KEY,
      '/rest/v1/deposits?invoice_number=eq.' +
        encodeURIComponent(invoiceId) +
        '&select=*&order=created_at.desc&limit=1',
      { method: 'GET' }
    );
    if (Array.isArray(q1.json) && q1.json[0]) dep = q1.json[0];

    if (!dep) {
      const q2 = await sb(
        SUPABASE_URL,
        SUPABASE_KEY,
        '/rest/v1/deposits?or=(invoice_number.eq.' +
          encodeURIComponent(invoiceId) +
          ',request_id.eq.' +
          encodeURIComponent(invoiceId) +
          ')&select=*&order=created_at.desc&limit=1',
        { method: 'GET' }
      );
      if (Array.isArray(q2.json) && q2.json[0]) dep = q2.json[0];
    }

    if (!dep) {
      return send(res, 404, {
        success: false,
        message: 'Deposit tidak ditemukan untuk invoice ' + invoiceId,
        status
      });
    }

    const paid =
      status === 'paid' ||
      status === 'success' ||
      status === 'completed' ||
      status === 'done' ||
      status === 'settlement';

    if (!paid) {
      // update status non-paid (expired/cancelled) tanpa kredit
      if (status === 'expired' || status === 'cancelled' || status === 'canceled' || status === 'failed') {
        await sb(
          SUPABASE_URL,
          SUPABASE_KEY,
          '/rest/v1/deposits?id=eq.' + encodeURIComponent(dep.id),
          {
            method: 'PATCH',
            body: JSON.stringify({
              status: status === 'canceled' ? 'cancelled' : status,
              updated_at: new Date().toISOString()
            })
          }
        );
      }
      return send(res, 200, {
        success: true,
        credited: false,
        status,
        deposit_id: dep.id,
        message: 'Webhook diterima, status belum paid'
      });
    }

    // Sudah dikredit?
    if (dep.balance_credited === true || dep.status === 'success' || dep.status === 'completed') {
      return send(res, 200, {
        success: true,
        credited: true,
        already: true,
        deposit_id: dep.id,
        message: 'Sudah dikredit sebelumnya'
      });
    }

    const baseAmt = Math.floor(Number(dep.amount) || 0);
    const cashback =
      Math.floor(Number(dep.cashback_unique) || 0) ||
      Math.floor((Number(dep.unique_code) || 0) * 0.1);
    const creditAmt = baseAmt + cashback;

    // RPC kredit (coba beberapa nama/signature)
    const attempts = [
      ['complete_deposit', { p_deposit_id: dep.id }],
      [
        'complete_deposit',
        {
          p_deposit_id: dep.id,
          p_user_id: dep.user_id,
          p_amount: creditAmt,
          p_invoice: invoiceId,
          p_provider: 'webhook'
        }
      ],
      ['complete_deposit_with_mutasi', { p_deposit_id: dep.id }],
      ['force_credit_deposit_admin', { p_deposit_id: dep.id, p_mutasi_ref: 'webhook:' + invoiceId }]
    ];

    let credited = false;
    let detail = null;
    let lastErr = '';

    for (const [fn, args] of attempts) {
      const r = await sbRpc(SUPABASE_URL, SUPABASE_KEY, fn, args);
      if (r.ok && r.json && r.json.success !== false) {
        credited = true;
        detail = r.json;
        break;
      }
      lastErr = (r.json && (r.json.message || r.json.error)) || r.text || ('HTTP ' + r.status);
    }

    if (!credited) {
      // Fallback: update deposits + balance manual via RPC accrue not available
      return send(res, 500, {
        success: false,
        message: 'Gagal kredit saldo: ' + (lastErr || 'unknown'),
        deposit_id: dep.id,
        invoice_id: invoiceId
      });
    }

    // Side effects
    try {
      await sbRpc(SUPABASE_URL, SUPABASE_KEY, 'credit_unique_share', { p_deposit_id: dep.id });
    } catch (_) {}
    try {
      await sbRpc(SUPABASE_URL, SUPABASE_KEY, 'pay_referral_bonus_for_deposit', {
        p_deposit_id: dep.id
      });
    } catch (_) {}
    try {
      await sbRpc(SUPABASE_URL, SUPABASE_KEY, 'accrue_referral_deposit_bonus', {
        p_deposit_id: String(dep.id)
      });
    } catch (_) {}

    // Pastikan status paid
    try {
      await sb(
        SUPABASE_URL,
        SUPABASE_KEY,
        '/rest/v1/deposits?id=eq.' + encodeURIComponent(dep.id),
        {
          method: 'PATCH',
          body: JSON.stringify({
            status: 'paid',
            balance_credited: true,
            updated_at: new Date().toISOString(),
            webhook_at: new Date().toISOString()
          })
        }
      );
    } catch (_) {}

    return send(res, 200, {
      success: true,
      credited: true,
      already: !!(detail && (detail.already || detail.already_credited)),
      deposit_id: dep.id,
      invoice_id: invoiceId,
      credit_amount: creditAmt,
      amount_hook: amountHook || null,
      detail: detail || null,
      message: 'Webhook OK — saldo dikredit'
    });
  } catch (e) {
    console.error('deposit-webhook', e);
    return send(res, 500, { success: false, message: e.message || String(e) });
  }
};
