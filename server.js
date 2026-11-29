#!/usr/bin/env node
'use strict';
// server.js — bản JavaScript của server.py (Delta Cardkey HTTP API)
// Khởi động: node server.js --port 2233
// Chỉ dùng thư viện có sẵn của Node.js 18+ (http, crypto, fs).

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { solve_chain } = require('./main');
const { extract_ticket, MIN_TICKET_LEN, start_version_watcher, sleep } = require('./auth_client');

// --------------------------- tham số dòng lệnh ---------------------------
const args = { port: 2233, host: '0.0.0.0', workers: 10 };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === '--port' || a === '-p') args.port = parseInt(process.argv[++i], 10) || 2233;
  else if (a === '--host') args.host = process.argv[++i] || '0.0.0.0';
  else if (a === '--workers' || a === '-w') args.workers = parseInt(process.argv[++i], 10) || 10;
}

// --------------------- executor: giới hạn số solve song song ---------------------
// tương đương ThreadPoolExecutor(max_workers=N)
const _exec = (() => {
  let active = 0;
  const queue = [];
  const next = () => {
    if (queue.length && active < args.workers) {
      active++;
      const job = queue.shift();
      job.fn().then(job.resolve, job.reject).finally(() => { active--; next(); });
    }
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
})();

// ------------------------------- cache -------------------------------
const CACHE_FILE = path.join(__dirname, '.key_cache.json');
let key_cache = {};
const CACHE_TTL = 24 * 3600; // key bị tiêu trong 24h, cache giữ 24h
let cache_dirty = false;
let save_timer = null;
const SAVE_DEBOUNCE = 2.0; // tối đa mỗi 2s ghi đĩa một lần

function load_cache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const data = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      const now = Date.now() / 1000;
      key_cache = {};
      for (const [h, v] of Object.entries(data)) {
        if (v && typeof v === 'object' && now - (v.ts || 0) < CACHE_TTL) key_cache[h] = v;
      }
    }
  } catch (e) {
    key_cache = {};
  }
}

function save_cache_now() {
  try {
    // trước khi ghi cũng dọn luôn các entry hết hạn
    const now = Date.now() / 1000;
    for (const h of Object.keys(key_cache)) {
      if (now - (key_cache[h].ts || 0) >= CACHE_TTL) delete key_cache[h];
    }
    const snapshot = { ...key_cache };
    const tmp = CACHE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(snapshot));
    fs.renameSync(tmp, CACHE_FILE);
  } catch (e) { /* bỏ qua */ }
}

async function cache_writer_loop() {
  for (;;) {
    if (!cache_dirty) { await sleep(0.2); continue; }
    await sleep(SAVE_DEBOUNCE);
    cache_dirty = false;
    save_cache_now();
  }
}

function md5hex(s) {
  return crypto.createHash('md5').update(s, 'utf8').digest('hex');
}

function cache_get(ticket, h = null) {
  h = h || md5hex(ticket);
  const rec = key_cache[h];
  if (rec) {
    if (Date.now() / 1000 - (rec.ts || 0) < CACHE_TTL) {
      return [rec.key, true, rec.solve_time || 0.0];
    }
    delete key_cache[h];
  }
  return [null, false, 0.0];
}

function cache_put(ticket, key, solve_time, h = null) {
  if (!key) return;
  h = h || md5hex(ticket);
  key_cache[h] = { key: key, ts: Date.now() / 1000, solve_time: solve_time };
  cache_dirty = true; // giao cho thread nền gộp写入, không chặn request hiện tại
}

load_cache();
cache_writer_loop();

const MADE_BY = 'Hasl_Team';
const QQ_GROUP = '277707901';
const inflight = {};

function fmt_t(secs) {
  return `${Number(secs || 0.0).toFixed(12)}s`;
}

async function solo_pass(ticket) {
  const t0 = Date.now() / 1000;
  let key = null, solved_timer = null, err = null;
  try {
    const r = await solve_chain(ticket, false, 3);
    key = r[0]; solved_timer = r[1];
    if (key) err = null;
    else {
      const reason = solved_timer ? solved_timer.invalid_reason : null;
      err = reason ? `无效链接: ${reason}` : 'solve failed';
    }
  } catch (e) {
    key = null;
    err = `solve exception: ${e.name || 'Error'}`;
  }
  const st = (solved_timer && solved_timer.total() > 0) ? solved_timer.total() : Date.now() / 1000 - t0;
  return [key, err, st];
}

async function run_solves(ticket) {
  const [key, err, st] = await solo_pass(ticket);
  if (key || err.startsWith('solve exception')) return [key, err, st];
  if (err.startsWith('无效链接')) return [key, err, st];
  await sleep(0.3);
  return solo_pass(ticket);
}

async function drive(h, fut, ticket) {
  let key = null, err = null, st = 0.0;
  try {
    const r = await _exec(() => run_solves(ticket));
    key = r[0]; err = r[1]; st = r[2];
  } catch (e) {
    key = null; err = `solve exception: ${e.name || 'Error'}`; st = 0.0;
  }
  if (key) cache_put(ticket, key, st, h);
  delete inflight[h];
  if (!fut.done) {
    fut.done = true;
    fut.resolve([key, err, st]);
  }
}

function send_json(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function handle_delta(req, res, u) {
  const t0 = Date.now() / 1000;
  const url_param = u.searchParams.get('url') || '';

  let ticket;
  try {
    ticket = extract_ticket(url_param);
  } catch (e) {
    return send_json(res, { key: null, error: 'invalid url', cached: false, made_by: MADE_BY, qq_group: QQ_GROUP, times: fmt_t(Date.now() / 1000 - t0) });
  }
  // Ticket quá ngắn thì chặn ở đây, đừng đưa vào flow giải
  // (giải một lần mất hơn 5s, link như vậy chắc chắn thất bại)
  if (ticket.length < MIN_TICKET_LEN) {
    return send_json(res, { key: null, error: 'invalid url (no ticket)', cached: false, made_by: MADE_BY, qq_group: QQ_GROUP, times: fmt_t(Date.now() / 1000 - t0) });
  }

  const h = md5hex(ticket);
  const [cached, found, cached_solve_time] = cache_get(ticket, h);
  if (found) {
    return send_json(res, { key: cached, cached: true, error: null, made_by: MADE_BY, qq_group: QQ_GROUP, times: fmt_t(cached_solve_time) });
  }

  let fut = inflight[h];
  if (!fut) {
    let resolve_fn;
    const p = new Promise((r) => { resolve_fn = r; });
    p.done = false;
    p.resolve = resolve_fn;
    inflight[h] = p;
    fut = p;
    drive(h, fut, ticket); // chạy nền, không await
  }

  let key = null, err = null, solve_time;
  try {
    const r = await fut;
    key = r[0]; err = r[1]; solve_time = r[2];
  } catch (e) {
    key = null; err = `internal: ${e.name || 'Error'}`; solve_time = Date.now() / 1000 - t0;
  }

  return send_json(res, { key: key, cached: false, error: err, made_by: MADE_BY, qq_group: QQ_GROUP, times: fmt_t(solve_time) });
}

const server = http.createServer((req, res) => {
  let u;
  try {
    u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch (e) {
    return send_json(res, { detail: 'Bad Request' }, 400);
  }
  if (req.method === 'GET' && u.pathname === '/delta') {
    handle_delta(req, res, u).catch((e) => {
      try { send_json(res, { detail: 'Internal Server Error' }, 500); } catch (e2) { /* bỏ qua */ }
    });
    return;
  }
  send_json(res, { detail: 'Not Found' }, 404);
});

server.listen(args.port, args.host, () => {
  console.log(`[server] Delta Cardkey HTTP API -> http://${args.host}:${args.port}/delta?url=<auth_url_or_ticket>`);
});

// Theo dõi phiên bản client của server: refresh 1 lần lúc start, sau đó mỗi giờ một lần
start_version_watcher();
