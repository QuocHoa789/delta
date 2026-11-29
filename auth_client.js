#!/usr/bin/env node
'use strict';
// auth_client.js — bản JavaScript của auth_client.py (Delta Cardkey Solver)
// Chạy trên Node.js 18+ : dùng fetch + crypto có sẵn, KHÔNG cần npm install.

const crypto = require('crypto');
const fs = require('fs');

const AUTH_API = 'https://auth.platorelay.com/api';

// ---------------------------------------------------------------------------
// Client version: tự bám theo upstream.
// Giống bản Python: lấy HTML trang /a -> tìm /assets/index-<hash>.js ->
// Range lấy 256KB đầu -> bóc các chuỗi dạng x.y.z trong ngoặc kép đơn ->
// probe lần lượt bằng fake ticket (server check version trước ticket:
// "outdated client" = version cũ, "invalid payload" = version đã qua).
// Cache 1 giờ, refresh chỉ chạy nền, đường submit không bao giờ bị chậm.
// ---------------------------------------------------------------------------
const APP_URL = 'https://auth.platorelay.com/a';
const FALLBACK_VERSION = '5.4.0';
const VER_TTL = 3600.0; // giây

let _client_version = FALLBACK_VERSION;
let _client_version_at = Date.now() / 1000; // coi như mới: request đầu dùng fallback
let _ver_lock = false;      // cờ chống refresh đồng thời
let _watcher_started = false;

const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

async function _http_get(url, headers = {}) {
  // timeout ngắn: extract version hỏng thì không được làm chậm đường submit
  try {
    const r = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(8000) });
    if (r.status !== 200) return null;
    return await r.text();
  } catch (e) {
    return null;
  }
}

function _version_candidates(text) {
  // bóc các token trong ngoặc kép đơn, giữ lại dạng x.y.z (3 đoạn toàn số)
  const found = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    if (text[i] === "'") {
      const j = text.indexOf("'", i + 1);
      if (j < 0) break;
      const token = text.slice(i + 1, j);
      const parts = token.split('.');
      if (parts.length === 3 && parts.every((p) => /^\d+$/.test(p)) && !found.includes(token)) {
        found.push(token);
      }
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return found;
}

async function _version_works(version, ua) {
  // probe bằng fake ticket: đúng format nhưng không trỏ tới session thật
  const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let fake = '';
  for (let i = 0; i < 64; i++) fake += letters[crypto.randomInt(letters.length)];
  const built = build_meta_stream(fake, null, ua);
  if (built === null) return false;
  const [meta, stream] = built;
  const url = `${AUTH_API}/session/step?ticket=${encodeURIComponent(fake)}&service=3`;
  const body = JSON.stringify({ captcha: null, meta, stream, resolved: true });
  try {
    const r = await fetch(url, {
      method: 'PUT',
      body,
      redirect: 'manual',
      headers: {
        'User-Agent': ua,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'x-client-name': 'platoboost webclient',
        'x-client-version': version,
      },
      signal: AbortSignal.timeout(8000),
    });
    const text = await r.text();
    return !text.includes('outdated client');
  } catch (e) {
    return false;
  }
}

async function _refresh_client_version() {
  try {
    const html = await _http_get(APP_URL, { 'User-Agent': FALLBACK_UA });
    if (!html) return;
    const i = html.indexOf('/assets/index-');
    if (i < 0) return;
    const j = html.indexOf('"', i);
    if (j < 0) return;
    const script_url = 'https://auth.platorelay.com' + html.slice(i, j);

    // Range lấy 256KB đầu; không ra ứng viên thì fallback full body
    let candidates = [];
    try {
      const r = await fetch(script_url, {
        headers: { 'User-Agent': FALLBACK_UA, Range: 'bytes=0-262143' },
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      });
      if (r.status === 200 || r.status === 206) {
        candidates = _version_candidates(await r.text());
      }
    } catch (e) { /* bỏ qua */ }
    if (candidates.length === 0) {
      const body = await _http_get(script_url, { 'User-Agent': FALLBACK_UA });
      if (body) candidates = _version_candidates(body);
    }
    if (candidates.length === 0) return;

    const ua = FALLBACK_UA;
    for (const cand of candidates) {
      if (await _version_works(cand, ua)) {
        global_set(cand);
        return;
      }
    }
  } catch (e) { /* bỏ qua */ }
}

function global_set(version) {
  if (version !== _client_version) {
    console.log(`[版本] 客户端版本更新: ${_client_version} -> ${version}`);
  }
  _client_version = version;
  _client_version_at = Date.now() / 1000;
}

function client_version() {
  // JS là single-thread + refresh chạy nền nên ở đây chỉ đọc cache.
  // Python bản gốc có self-refresh khi quá hạn; watcher nền đã đảm nhiệm việc đó.
  return _client_version;
}

function start_version_watcher() {
  // chạy nền: refresh 1 lần lúc start, sau đó mỗi giờ một lần
  if (_watcher_started) return;
  _watcher_started = true;
  (async () => {
    for (;;) {
      try {
        await _refresh_client_version();
        _client_version_at = Date.now() / 1000;
      } catch (e) {
        _client_version_at = Date.now() / 1000;
      }
      await sleep(VER_TTL);
    }
  })();
}

// ticket phải đủ dài để cắt ra 2 bộ khóa AES.
// Bộ thứ 2 tính từ ký tự thứ 2 tới ký tự 33 (ticket[1:17], ticket[17:33]),
// nên 33 là sàn cứng. Ticket ngắn hơn thì block sớm ở đây, đỡ lãng phí token.
const MIN_TICKET_LEN = 33;

// Python dùng fake_useragent (tuỳ chọn). Trên JS dùng sẵn một pool UA mobile
// cứng, hành vi ngoài (đa dạng UA) tương đương.
const SCREENS_IPHONE = ['390x844', '393x852', '375x812', '414x896', '430x932', '428x926', '360x780'];
const SCREENS_IPAD = ['820x1180', '834x1194', '768x1024', '744x1133', '1024x1366'];
const SCREENS_ANDROID = ['360x800', '412x915', '393x873', '384x854', '360x780', '412x892', '432x960'];

const FALLBACK_UA = ('Mozilla/5.0 (iPhone; CPU iPhone OS 18_3_2 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3.1 Mobile/15E148 Safari/604.1');

const STATIC_UA_POOL = [
  FALLBACK_UA,
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.82 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.6422.52 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 12; SM-A536B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.6312.118 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.82 Mobile Safari/537.36',
];

const UA_SCREEN = {};
const UA_POOL = [];
let UA_IDX = 0;

// Python hash() không tái lập được trên JS: dùng hash chuỗi xác định thay thế
// (cùng mục đích: cùng một UA luôn ra cùng một độ phân giải màn hình).
function hash_str(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

function screens_for(platform, os_name) {
  const p = (platform || '').toLowerCase();
  const o = (os_name || '').toLowerCase();
  if (p.includes('ipad') || p.includes('tablet')) return SCREENS_IPAD;
  if (p.includes('iphone') || p.includes('ipod') || o.includes('ios')) return SCREENS_IPHONE;
  return SCREENS_ANDROID;
}

function build_ua_pool(size = 32) {
  // gán sẵn một màn hình cho từng UA (cùng ý "pool + screen cố định theo UA")
  const pool = [];
  for (const s of STATIC_UA_POOL) {
    if (!(s in UA_SCREEN)) {
      const low = s.toLowerCase();
      const cands = screens_for(low.includes('ipad') ? 'ipad' : (low.includes('iphone') || low.includes('ipod') ? 'iphone' : 'android'), '');
      UA_SCREEN[s] = cands[hash_str(s) % cands.length];
    }
    pool.push(s);
  }
  return pool;
}

function rand_ua() {
  if (UA_POOL.length === 0) UA_POOL.push(...build_ua_pool());
  const ua = UA_POOL[UA_IDX % UA_POOL.length];
  UA_IDX += 1;
  return ua;
}

function pick_screen(user_agent) {
  const s = UA_SCREEN[user_agent];
  if (s) return s;
  const low = (user_agent || '').toLowerCase();
  let cands;
  if (low.includes('ipad')) cands = SCREENS_IPAD;
  else if (low.includes('iphone') || low.includes('ipod')) cands = SCREENS_IPHONE;
  else cands = SCREENS_ANDROID;
  return cands[hash_str(user_agent || '') % cands.length];
}

// ---------------------------- AES-CTR ----------------------------
function aes_ctr_encrypt(plaintext, key_bytes, iv_bytes) {
  // AES-128-CTR chuẩn (counter tăng big-endian từ byte cuối, như vòng lặp tay
  // trong bản Python). Node crypto làm đúng điều đó nên dùng luôn.
  const key = Buffer.from(key_bytes);        // 16 bytes
  const iv = Buffer.from(iv_bytes);          // 16 bytes
  const data = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, 'utf8');
  const c = crypto.createCipheriv('aes-128-ctr', key, iv);
  return Buffer.concat([c.update(data), c.final()]);
}

function build_meta_stream(ticket, now_ms = null, user_agent = null, screen = null) {
  // ticket quá ngắn -> trả null thay vì để nổ sau khi token đã bị tiêu
  if (ticket.length < MIN_TICKET_LEN) return null;

  if (now_ms === null) now_ms = Math.floor(Date.now());
  if (user_agent === null) user_agent = rand_ua();
  if (screen === null) screen = pick_screen(user_agent);

  const key_meta = ticket.slice(0, 16);
  const ctr_meta = ticket.slice(16, 32);
  const key_stream = ticket.slice(1, 17);
  const ctr_stream = ticket.slice(17, 33);

  // JSON.stringify mặc định không có khoảng trắng ~ separators=(',', ':')
  const meta_plain = JSON.stringify({
    browserInfo: [{ screen: screen, ua: user_agent, time: now_ms }],
  });

  const stream_plain = JSON.stringify({
    events: [{ event: 1, data: { time: now_ms } }],
  });

  const meta = aes_ctr_encrypt(
    meta_plain,
    Buffer.from(key_meta, 'utf8'),
    Buffer.from(ctr_meta, 'utf8'),
  ).toString('hex');

  const stream = aes_ctr_encrypt(
    stream_plain,
    Buffer.from(key_stream, 'utf8'),
    Buffer.from(ctr_stream, 'utf8'),
  ).toString('hex');

  return [meta, stream];
}

// ---------------------------- Lấy ticket ----------------------------

function _parse_qs(u) {
  try {
    return new URL(u).searchParams;
  } catch (e) {
    const q = u.includes('?') ? u.slice(u.indexOf('?') + 1) : '';
    return new URLSearchParams(q);
  }
}

function extract_ticket(arg) {
  // lấy ticket từ auth URL hoặc chuỗi ticket thô. KHÔNG đọc file nào cả.
  // Route HTTP chỉ được dùng hàm này.
  const t = String(arg).trim();
  if (t.startsWith('http')) {
    const qs = _parse_qs(t);
    const d = qs.get('d');
    if (d) return d;
    return t;
  }
  return t;
}

function extract_ticket_from_arg(arg) {
  // dành cho CLI: giống extract_ticket nhưng input giống đường dẫn thì đọc file
  // HTTP API tuyệt đối không gọi hàm này.
  const t = String(arg).trim();
  if (t.startsWith('http')) return extract_ticket(t);
  if (t.endsWith('.txt') || t.includes('/') || t.includes('\\')) {
    try {
      const content = fs.readFileSync(t, 'utf8').trim();
      if (content) return extract_ticket_from_arg(content);
    } catch (e) { /* bỏ qua, trả t như cũ */ }
  }
  return t;
}

function decode_callback_url(loot_url) {
  // giải mã tham số r= trong loot URL thành callback URL
  const qs = _parse_qs(loot_url);
  const r_param = qs.get('r') || '';
  if (!r_param) return null;
  const b64 = r_param.replace(/-/g, '+').replace(/_/g, '/');
  const padding = (4 - (b64.length % 4)) % 4;
  try {
    const dec = Buffer.from(b64 + '='.repeat(padding), 'base64').toString('utf8');
    if (dec.startsWith('http')) return dec;
  } catch (e) { /* bỏ qua */ }
  return null;
}

function extract_ticket_from_callback(callback_url) {
  // lấy ticket kế tiếp từ callback URL
  if (!callback_url) return null;
  return _parse_qs(callback_url).get('d');
}

// ---------------------------- Step ----------------------------

function create_session() {
  // requests.Session bản Python chỉ dùng để mang UA + header JSON.
  // Trong JS (fetch) không có session bền, trả về object mang header tương đương.
  return {
    user_agent: rand_ua(),
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/plain, */*',
    },
  };
}

const STEP_HTTP_RETRIES = 3;
const STEP_RETRY_SLEEP = 0.5;

async function do_step(ticket, service = 3, session = null, now_ms = null) {
  // PUT /api/session/step — captcha luôn null (bản mới không còn kiểm tra)
  const step_ua = rand_ua();

  const built = build_meta_stream(ticket, now_ms, step_ua);
  if (built === null) {
    return { success: false, error: `ticket 长度不足（${ticket.length} 字符，至少要 ${MIN_TICKET_LEN} 个）` };
  }
  const [meta, stream] = built;

  const url = `${AUTH_API}/session/step?ticket=${encodeURIComponent(ticket)}&service=${service}`;
  const body = JSON.stringify({ captcha: null, meta, stream, resolved: true });

  let last_err = null;
  for (let attempt = 0; attempt <= STEP_HTTP_RETRIES; attempt++) {
    try {
      const r = await fetch(url, {
        method: 'PUT',
        body,
        redirect: 'manual',
        headers: {
          'User-Agent': step_ua,
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/plain, */*',
          'x-client-name': 'platoboost webclient',
          'x-client-version': client_version(),
        },
        signal: AbortSignal.timeout(8000),
      });
      if (r.status !== 200) {
        last_err = `http ${r.status}`;
        if (attempt < STEP_HTTP_RETRIES) { await sleep(STEP_RETRY_SLEEP); continue; }
        return { success: false, error: last_err };
      }
      const text = await r.text();
      try {
        return JSON.parse(text);
      } catch (e) {
        last_err = 'non-json response';
        if (attempt < STEP_HTTP_RETRIES) { await sleep(STEP_RETRY_SLEEP); continue; }
        return { success: false, error: last_err };
      }
    } catch (e) {
      last_err = (e && e.message) ? e.message : String(e);
      if (attempt < STEP_HTTP_RETRIES) { await sleep(STEP_RETRY_SLEEP); continue; }
      return { success: false, error: last_err };
    }
  }
  return { success: false, error: last_err || 'step failed' };
}

async function get_json(path_qs, retries = 3, sleep_s = 0.25) {
  let last_err = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const r = await fetch(`${AUTH_API}/${path_qs}`, {
        redirect: 'manual',
        headers: { 'User-Agent': rand_ua(), 'Accept': 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (r.status !== 200) {
        last_err = `http ${r.status}`;
        if (attempt < retries) { await sleep(sleep_s); continue; }
        return { success: false, error: last_err, transient: true };
      }
      const text = await r.text();
      try {
        return JSON.parse(text);
      } catch (e) {
        last_err = 'non-json response';
        if (attempt < retries) { await sleep(sleep_s); continue; }
        return { success: false, error: last_err, transient: true };
      }
    } catch (e) {
      last_err = (e && e.message) ? e.message : String(e);
      if (attempt < retries) { await sleep(sleep_s); continue; }
      return { success: false, error: last_err, transient: true };
    }
  }
  return { success: false, error: last_err || 'get failed', transient: true };
}

async function get_session_status(ticket, session = null) {
  // GET /api/session/status
  return get_json(`session/status?ticket=${encodeURIComponent(ticket)}`);
}

async function get_session_metadata(ticket, session = null) {
  // GET /api/session/metadata
  return get_json(`session/metadata?ticket=${encodeURIComponent(ticket)}`);
}

const INVALID_MARKERS = [
  'invalid payload', 'expired', 'not found', 'invalid session',
  'invalid ticket', 'does not exist',
];

async function check_ticket_valid(ticket, session = null) {
  let meta;
  try {
    meta = await get_session_metadata(ticket, session);
  } catch (e) {
    return [true, null];
  }
  if (typeof meta !== 'object' || meta === null) return [true, null];
  if (meta.success === true) return [true, null];
  if (meta.transient) return [true, null];
  if (meta.success === false) {
    const msg = String(meta.message || meta.error || '').toLowerCase();
    if (INVALID_MARKERS.some((m) => msg.includes(m))) {
      return [false, String(meta.message || meta.error || 'invalid link')];
    }
    return [true, null];
  }
  return [true, null];
}

module.exports = {
  AUTH_API, APP_URL, FALLBACK_VERSION, VER_TTL, MIN_TICKET_LEN, INVALID_MARKERS,
  FALLBACK_UA, SCREENS_IPHONE, SCREENS_IPAD, SCREENS_ANDROID,
  sleep, extract_ticket, extract_ticket_from_arg, decode_callback_url,
  extract_ticket_from_callback, create_session, do_step, get_json,
  get_session_status, get_session_metadata, check_ticket_valid,
  build_meta_stream, aes_ctr_encrypt, rand_ua, pick_screen, client_version,
  global_set, start_version_watcher,
};
