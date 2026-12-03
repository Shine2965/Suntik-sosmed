/**
 * Shine Shop SMM Reseller API — pure fetch
 * GET/POST /api/smm
 *
 */

function env(name, fallback) {
  const v = process.env[name];
  if (v == null || String(v).trim() === '') return fallback || '';
  return String(v).trim().replace(/^["']|["']$/g, '');
}

function normalizeSupabaseUrl(raw) {
  let u = (raw || '').trim().replace(/\/+$/, '');
  // buang suffix yang sering salah di-paste
  u = u.replace(/\/rest\/v1$/i, '');
  u = u.replace(/\/auth\/v1$/i, '');
  return u;
}

const SUPABASE_URL = normalizeSupabaseUrl(
  env('SUPABASE_URL') || env('NEXT_PUBLIC_SUPABASE_URL')
);
const SERVICE_KEY =
  env('SUPABASE_SERVICE_ROLE_KEY') ||
  env('SUPABASE_SERVICE_KEY') ||
  '';
const FAYU_KEY = env('FAYUPEDIA_API_KEY');
const FAYU_ID = parseInt(env('FAYUPEDIA_API_ID') || '0', 10) || 0;
const MARKUP = Math.max(0, parseFloat(env('SMM_MARKUP_PCT') || '8') || 8) / 100;

const FAYU_SERVICES = 'https://fayupedia.id/api/services';
const FAYU_ORDER = 'https://fayupedia.id/api/order';
const FAYU_STATUS = 'https://fayupedia.id/api/status';
const FAYU_REFILL = 'https://fayupedia.id/api/refill';

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key, X-Api-Key');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
}

function send(res, code, body) {
  try {
    cors(res);
    res.statusCode = code;
    res.end(JSON.stringify(body));
  } catch (_) {
    try {
      res.statusCode = code;
      res.end('{"status":false,"error":"encode failed"}');
    } catch (__) {}
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      resolve(req.body);
      return;
    }
    if (typeof req.body === 'string') {
      try {
        resolve(JSON.parse(req.body || '{}'));
      } catch (_) {
        resolve({});
      }
      return;
    }
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 2e6) raw = raw.slice(0, 2e6);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch (_) {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function pickKey(req, body) {
  const h = req.headers || {};
  const q = req.query || {};
  const auth = h.authorization || h.Authorization || '';
  return String(
    h['x-api-key'] ||
      h['X-Api-Key'] ||
      (auth ? auth.replace(/^Bearer\s+/i, '').trim() : '') ||
      q.key ||
      q.api_key ||
      q.apikey ||
      (body && (body.key || body.api_key || body.apikey)) ||
      ''
  ).trim();
}

function markupPrice(raw, discountPct) {
  const n = parseFloat(raw);
  if (!isFinite(n) || n < 0) return 0;
  let p = n * (1 + MARKUP);
  const d = Math.max(0, Math.min(50, parseFloat(discountPct) || 0));
  if (d > 0) p = p * (1 - d / 100);
  return Math.max(1, Math.ceil(p));
}

/** Diskon langganan 4% jika plan aktif */
function subDiscountFromProfile(profile) {
  if (!profile) return 0;
  const plan = profile.subscription_plan;
  const exp = profile.subscription_expires_at
    ? new Date(profile.subscription_expires_at).getTime()
    : 0;
  if (plan && exp && exp > Date.now()) return 4;
  return 0;
}

/** PostgREST filter value (quote jika perlu) */
function eqFilter(value) {
  const s = String(value);
  // aman untuk sk_live_hex
  if (/^[a-zA-Z0-9_.:-]+$/.test(s)) return 'eq.' + s;
  return 'eq.' + '"' + s.replace(/"/g, '\\"') + '"';
}

async function sbFetch(pathname, options) {
  if (!SUPABASE_URL) throw new Error('SUPABASE_URL kosong');
  if (!SERVICE_KEY) throw new Error('SUPABASE_SERVICE_ROLE_KEY kosong');

  // pathname harus mulai /rest/v1/...
  let path = pathname.startsWith('/') ? pathname : '/' + pathname;
  if (!path.startsWith('/rest/v1')) {
    path = '/rest/v1' + (path.startsWith('/') ? path : '/' + path);
  }

  const url = SUPABASE_URL + path;
  const method = (options && options.method) || 'GET';
  const headers = {
    apikey: SERVICE_KEY,
    Authorization: 'Bearer ' + SERVICE_KEY,
    Accept: 'application/json',
    'Content-Type': 'application/json'
  };
  if (options && options.headers) Object.assign(headers, options.headers);
  if (method === 'POST' || method === 'PATCH') {
    headers.Prefer = (options && options.prefer) || 'return=representation';
  }

  const r = await fetch(url, {
    method,
    headers,
    body: options && options.body != null ? options.body : undefined
  });
  const text = await r.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (_) {
    json = null;
  }
  return { ok: r.ok, status: r.status, json, text, url };
}

async function fayuPost(url, payload) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload)
  });
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {}
  return { ok: r.ok, status: r.status, json, text };
}

async function resolveApiUser(key) {
  if (!key || key.length < 16) return { error: 'API key invalid' };

  // Jangan encode "eq." — PostgREST butuh literal eq.value di query string
  const r2 = await sbFetch(
    '/rest/v1/smm_api_keys?select=id,user_id,key,is_active,label&key=' +
      eqFilter(key) +
      '&limit=1'
  );

  if (!r2.ok) {
    const msg = (r2.json && r2.json.message) || r2.text || '';
    return {
      error:
        'DB keys HTTP ' +
        r2.status +
        ': ' +
        msg +
        (r2.status === 404
          ? ' — cek SUPABASE_URL (https://PROJECT.supabase.co tanpa /rest/v1) & tabel smm_api_keys + SQL smm-api-keys.sql'
          : '')
    };
  }
  const row = Array.isArray(r2.json) ? r2.json[0] : null;
  if (!row) return { error: 'API key tidak ditemukan' };
  if (row.is_active === false) return { error: 'API key nonaktif' };

  const p = await sbFetch(
    '/rest/v1/profiles?select=id,email,balance,role,subscription_plan,subscription_expires_at&id=eq.' +
      encodeURIComponent(row.user_id) +
      '&limit=1'
  );
  if (!p.ok) {
    return {
      error: 'DB profile HTTP ' + p.status + ': ' + ((p.json && p.json.message) || p.text || '')
    };
  }
  const profile = Array.isArray(p.json) ? p.json[0] : null;
  if (!profile) return { error: 'User tidak ditemukan' };
  // kolom ban opsional — cek jika ada
  if (profile.is_banned || profile.banned || profile.ban_status === 'banned') {
    return { error: 'Akun dibanned' };
  }
  return { keyRow: row, user: profile };
}

async function getServiceRate(serviceId) {
  if (!global.__fayuSvcCache || Date.now() - (global.__fayuSvcCacheAt || 0) > 5 * 60 * 1000) {
    const r = await fayuPost(FAYU_SERVICES, { api_id: FAYU_ID, api_key: FAYU_KEY });
    let list = [];
    if (r.json) {
      if (Array.isArray(r.json)) list = r.json;
      else if (Array.isArray(r.json.data)) list = r.json.data;
      else if (Array.isArray(r.json.services)) list = r.json.services;
    }
    global.__fayuSvcCache = list;
    global.__fayuSvcCacheAt = Date.now();
  }
  const sid = String(serviceId);
  const found = (global.__fayuSvcCache || []).find(
    (s) => String(s.service || s.id || s.service_id) === sid
  );
  if (!found) return null;
  const rate = parseFloat(found.rate || found.price || found.harga || 0) || 0;
  return { raw: found, rate, rate_markup: markupPrice(rate, 0) };
}

async function getServiceRateForUser(serviceId, discountPct) {
  const base = await getServiceRate(serviceId);
  if (!base) return null;
  return {
    raw: base.raw,
    rate: base.rate,
    rate_markup: markupPrice(base.rate, discountPct)
  };
}

function mapService(s, discountPct) {
  const rate = parseFloat(s.rate || s.price || s.harga || 0) || 0;
  return {
    service: parseInt(s.service || s.id || s.service_id, 10) || s.service || s.id,
    name: s.name || s.service_name || '',
    type: s.type || s.category || '',
    category: s.category || s.type || s.category_name || '',
    rate: markupPrice(rate, discountPct),
    min: parseInt(s.min, 10) || 0,
    max: parseInt(s.max, 10) || 0,
    refill: !!(s.refill === true || s.refill === 1 || s.refill === 'true')
  };
}

module.exports = async function handler(req, res) {
  try {
    cors(res);
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      return res.end();
    }

    const body = req.method === 'POST' ? await readBody(req) : {};
    const q = req.query || {};
    const action = String(q.action || body.action || body.act || 'services')
      .toLowerCase()
      .trim();

    if (action === 'health' || action === 'ping') {
      // test rest path ringan
      let rest_ok = false;
      let rest_err = null;
      if (SUPABASE_URL && SERVICE_KEY) {
        try {
          const t = await sbFetch('/rest/v1/smm_api_keys?select=id&limit=1');
          rest_ok = t.ok || t.status === 200 || t.status === 206;
          if (!t.ok) rest_err = (t.json && t.json.message) || t.text || String(t.status);
        } catch (e) {
          rest_err = e.message || String(e);
        }
      }
      return send(res, 200, {
        status: true,
        service: 'shine-smm-api',
        supabase_url_host: SUPABASE_URL ? SUPABASE_URL.replace(/^https?:\/\//, '').split('/')[0] : null,
        has_supabase: !!(SUPABASE_URL && SERVICE_KEY),
        has_fayu: !!(FAYU_KEY && FAYU_ID),
        rest_ok,
        rest_err,
        actions: ['services', 'add', 'status', 'balance', 'refill']
      });
    }

    if (!FAYU_KEY || !FAYU_ID) {
      return send(res, 500, {
        status: false,
        error: 'ENV FAYUPEDIA_API_KEY / FAYUPEDIA_API_ID belum di-set di Vercel'
      });
    }
    if (!SUPABASE_URL || !SERVICE_KEY) {
      return send(res, 500, {
        status: false,
        error: 'ENV SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY belum di-set di Vercel'
      });
    }

    const apiKey = pickKey(req, body);
    let auth;
    try {
      auth = await resolveApiUser(apiKey);
    } catch (e) {
      return send(res, 500, { status: false, error: 'Auth DB: ' + (e.message || String(e)) });
    }
    if (auth.error) return send(res, 401, { status: false, error: auth.error });

    const { user, keyRow } = auth;
    // Diskon langganan 4% jika subscription aktif
    const subDiscount = subDiscountFromProfile(user);

    if (action === 'balance') {
      const p = await sbFetch(
        '/rest/v1/profiles?select=balance,email,subscription_plan,subscription_expires_at&id=eq.' +
          encodeURIComponent(user.id) +
          '&limit=1'
      );
      const row = Array.isArray(p.json) ? p.json[0] : null;
      const bal = Number(row && row.balance != null ? row.balance : user.balance) || 0;
      const disc = subDiscountFromProfile(row || user);
      return send(res, 200, {
        status: true,
        balance: bal,
        currency: 'IDR',
        email: (row && row.email) || user.email,
        member_discount_pct: disc,
        subscription_active: disc > 0
      });
    }

    if (action === 'services') {
      const r = await fayuPost(FAYU_SERVICES, { api_id: FAYU_ID, api_key: FAYU_KEY });
      let list = [];
      if (r.json) {
        if (Array.isArray(r.json)) list = r.json;
        else if (Array.isArray(r.json.data)) list = r.json.data;
        else if (Array.isArray(r.json.services)) list = r.json.services;
      }
      if (!list.length && !r.ok) {
        return send(res, 502, {
          status: false,
          error: 'Gagal ambil services provider',
          detail: (r.text || '').slice(0, 200)
        });
      }
      global.__fayuSvcCache = list;
      global.__fayuSvcCacheAt = Date.now();
      return send(res, 200, {
        status: true,
        count: list.length,
        member_discount_pct: subDiscount,
        data: list.map(function (s) { return mapService(s, subDiscount); })
      });
    }

    if (action === 'add' || action === 'order') {
      const service = body.service || q.service || body.service_id;
      const target = body.target || body.link || q.target || q.link || '';
      const quantity = parseInt(body.quantity || body.qty || q.quantity || q.qty || 0, 10) || 0;
      const comments = body.custom_comments || body.comments || body.comment || '';

      if (!service || !target || quantity <= 0) {
        return send(res, 400, { status: false, error: 'Param wajib: service, target, quantity' });
      }

      const svc = await getServiceRateForUser(service, subDiscount);
      if (!svc) return send(res, 400, { status: false, error: 'Service ID tidak ditemukan' });

      const unit = svc.rate;
      const unitMarkup = svc.rate_markup; // sudah termasuk diskon member jika aktif
      const costProvider = Math.ceil((unit * quantity) / 1000);
      const priceUser = Math.ceil((unitMarkup * quantity) / 1000);

      const p = await sbFetch(
        '/rest/v1/profiles?select=balance,email&id=eq.' + encodeURIComponent(user.id) + '&limit=1'
      );
      const prof = Array.isArray(p.json) ? p.json[0] : null;
      const bal = Number(prof && prof.balance) || 0;
      if (bal < priceUser) {
        return send(res, 402, {
          status: false,
          error: 'Saldo tidak cukup',
          balance: bal,
          required: priceUser
        });
      }

      const payload = {
        api_id: FAYU_ID,
        api_key: FAYU_KEY,
        service: parseInt(service, 10) || service,
        target: String(target),
        quantity: quantity
      };
      if (comments) payload.custom_comments = comments;

      const pr = await fayuPost(FAYU_ORDER, payload);
      const j = pr.json || {};
      const orderId =
        j.order ||
        j.order_id ||
        (j.data && (j.data.order || j.data.order_id || j.data.id)) ||
        j.id ||
        null;
      const ok = !!(pr.ok && (j.status === true || j.status === 'success' || orderId));
      if (!ok) {
        return send(res, 502, {
          status: false,
          error: (j && (j.msg || j.message || j.error)) || 'Provider menolak order',
          provider: j
        });
      }

      const newBal = bal - priceUser;
      await sbFetch('/rest/v1/profiles?id=eq.' + encodeURIComponent(user.id), {
        method: 'PATCH',
        body: JSON.stringify({ balance: newBal })
      });

      try {
        await sbFetch('/rest/v1/balance_mutations', {
          method: 'POST',
          body: JSON.stringify({
            user_id: user.id,
            email: (prof && prof.email) || user.email,
            amount: -priceUser,
            type: 'purchase',
            note: 'SMM API order #' + orderId + ' service ' + service
          })
        });
      } catch (_) {}

      const trx = 'SMM-' + Date.now() + '-' + String(orderId);
      try {
        await sbFetch('/rest/v1/orders_detail', {
          method: 'POST',
          body: JSON.stringify({
            user_id: user.id,
            email: (prof && prof.email) || user.email,
            trx_id: trx,
            order_id: String(orderId),
            provider_order_id: String(orderId),
            service_id: String(service),
            service_name: (svc.raw && (svc.raw.name || svc.raw.service_name)) || '',
            target: String(target),
            quantity: quantity,
            total_payment: priceUser,
            provider_cost: costProvider,
            provider_charge: costProvider,
            charge: costProvider,
            order_status: 'pending',
            status: 'pending',
            sosmed_type: 'sosmed-2'
          })
        });
      } catch (_) {}

      try {
        await sbFetch('/rest/v1/smm_api_orders', {
          method: 'POST',
          body: JSON.stringify({
            user_id: user.id,
            api_key_id: keyRow.id,
            provider_order_id: String(orderId),
            service_id: String(service),
            target: String(target),
            quantity: quantity,
            charge: priceUser,
            provider_cost: costProvider,
            status: 'pending'
          })
        });
      } catch (_) {}

      return send(res, 200, {
        status: true,
        order: orderId,
        charge: priceUser,
        currency: 'IDR',
        balance: newBal,
        msg: 'Order #' + orderId + ' berhasil'
      });
    }

    if (action === 'status') {
      const orderId = body.order || body.order_id || q.order || q.order_id || body.id || q.id;
      if (!orderId) return send(res, 400, { status: false, error: 'Param wajib: order' });

      const r = await fayuPost(FAYU_STATUS, {
        api_id: FAYU_ID,
        api_key: FAYU_KEY,
        id: orderId
      });
      const j = r.json || {};
      const d = j.data || j;
      const charge = parseFloat(d.charge) || 0;

      try {
        const patch = { last_checked_at: new Date().toISOString() };
        if (d.status) {
          patch.order_status = String(d.status).toLowerCase();
          patch.status = String(d.status).toLowerCase();
        }
        if (d.start_count != null) patch.start_count = parseInt(d.start_count, 10) || 0;
        if (d.remains != null) patch.remains = parseInt(d.remains, 10) || 0;
        if (charge) {
          patch.charge = charge;
          patch.provider_charge = charge;
          patch.provider_cost = charge;
        }
        await sbFetch(
          '/rest/v1/orders_detail?order_id=eq.' + encodeURIComponent(String(orderId)),
          { method: 'PATCH', body: JSON.stringify(patch) }
        );
      } catch (_) {}

      return send(res, 200, {
        status: true,
        order: orderId,
        data: {
          status: d.status || j.status || 'unknown',
          start_count: parseInt(d.start_count, 10) || 0,
          remains: parseInt(d.remains, 10) || 0,
          charge: charge,
          currency: 'IDR'
        }
      });
    }

    if (action === 'refill') {
      const orderId = body.order || body.order_id || q.order || q.order_id || body.id;
      if (!orderId) return send(res, 400, { status: false, error: 'Param wajib: order' });

      const r = await fayuPost(FAYU_REFILL, {
        api_id: FAYU_ID,
        api_key: FAYU_KEY,
        id: orderId
      });
      const j = r.json || {};
      const ok = !!(r.ok && (j.status === true || j.status === 'success' || j.refill));
      return send(res, ok ? 200 : 502, {
        status: ok,
        order: orderId,
        refill: j.refill || j.id || null,
        msg: j.msg || j.message || (ok ? 'Refill requested' : 'Refill gagal'),
        provider: j
      });
    }

    return send(res, 400, {
      status: false,
      error: 'Action tidak dikenal: ' + action,
      allowed: ['services', 'add', 'status', 'balance', 'refill', 'health']
    });
  } catch (e) {
    console.error('smm api fatal', e);
    return send(res, 500, {
      status: false,
      error: e && e.message ? e.message : String(e)
    });
  }
};
