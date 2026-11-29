#!/usr/bin/env node
'use strict';
// main.js — bản JavaScript của main.py (Delta Cardkey Solver)
// Cách dùng: node main.js "<auth_url_or_ticket>" | ticket.txt | --generate N

const AUTH = require('./auth_client');
const LG = require('./link_generator');

const FALLBACK_SERVICES = [3];
const MAX_ROUNDS = 3;
const MAX_ROUNDS_HARD_CAP = 12;  // 12 vòng, chống vòng lặp vô hạn
const POLL_MAX_ATTEMPTS = 10;    // số lần poll key sau about:blank
const POLL_INTERVAL = 0.1;       // khoảng nghỉ giữa 2 lần poll (giây)
const POLL_OVERLAP_DELAY = 0.05; // sau khi step gửi đi bao lâu thì bắt đầu poll xen kẽ
const STEP_THROTTLE_RETRIES = 2; // số lần retry khi bị rate-limit
const STEP_THROTTLE_SLEEP = 2.0; // thời gian backoff khi bị rate-limit (giây)
const MIN_STEP_GAP = 5.0;        // khoảng cách tối thiểu giữa 2 step liền nhau (giây)

// ---------------------------- Bộ đếm thời gian ----------------------------
class Timer {
  constructor() {
    this.phases = {};          // tên giai đoạn -> tổng số giây
    this.t0 = null;
    this.current_phase = null;
    this.invalid_reason = null; // nếu dừng vì "liên kết không hợp lệ/hết hạn" thì lưu lý do từ phía server
  }

  start(phase) {
    if (this.current_phase !== null) this.stop();
    this.current_phase = phase;
    this.t0 = Date.now() / 1000;
  }

  stop() {
    if (this.current_phase !== null && this.t0 !== null) {
      const dt = Date.now() / 1000 - this.t0;
      this.phases[this.current_phase] = (this.phases[this.current_phase] || 0) + dt;
      this.current_phase = null;
      this.t0 = null;
    }
  }

  add(name, seconds) {
    this.phases[name] = (this.phases[name] || 0) + seconds;
  }

  total() {
    return Object.values(this.phases).reduce((a, b) => a + b, 0);
  }

  summary() {
    const names = Object.keys(this.phases)
      .sort((a, b) => this.phases[b] - this.phases[a]);
    const tot = this.total();
    return names.map((n) => {
      const s = this.phases[n];
      const pct = tot > 0 ? (s / tot) * 100 : 0;
      return `    ${n}: ${s.toFixed(1)}s (${pct.toFixed(0)}%)`;
    }).join('\n');
  }

  toString() {
    return `Timer(${this.total().toFixed(1)}s total, ${Object.keys(this.phases).length} phases)`;
  }
}

// (Bản Python đã bỏ bước captcha: captcha phía server mới không còn được kiểm tra.)

// ----------------------- Giải mã Service từ Metadata -----------------------
async function resolve_service(ticket, session = null, verbose = true) {
  const [svc, cp] = await resolve_meta(ticket, session, verbose);
  return [svc, cp];
}

async function resolve_meta(ticket, session = null, verbose = true) {
  // Một lần gọi metadata trả về cùng lúc (service, checkpointCount, valid, invalid_reason)
  let cp = null;
  try {
    const meta = await AUTH.get_session_metadata(ticket, session);
    if (meta && typeof meta === 'object') {
      // phát hiện rõ ràng liên kết không hợp lệ/hết hạn
      if (meta.success === false && !meta.transient) {
        const msg = String(meta.message || meta.error || '').toLowerCase();
        if (AUTH.INVALID_MARKERS.some((m) => msg.includes(m))) {
          const reason = String(meta.message || meta.error || 'invalid link');
          if (verbose) console.log(`  [meta] Liên kết không hợp lệ: ${reason}`);
          return [null, cp, false, reason];
        }
      }
      const data = ('data' in meta) ? meta.data : meta;
      if (data && typeof data === 'object') {
        const profile = data.activeRevenueProfile || {};
        if (profile && typeof profile === 'object' && ('service' in profile)) {
          const svc = parseInt(profile.service, 10);
          try {
            const cpn = profile.checkpointCount;
            cp = cpn ? parseInt(cpn, 10) : null;
          } catch (e) { cp = null; }
          if (verbose) {
            const dur = ('duration' in data) ? data.duration : '?';
            console.log(`  [meta] service=${svc} checkpointCount=${cp} duration=${dur}h`);
          }
          return [svc, cp, true, null];
        }
      }
    }
  } catch (e) {
    if (verbose) console.log(`  [meta] Không lấy được: ${e.message || e}`);
  }
  return [null, cp, true, null];
}

// ------------------------------- Thực hiện bước -------------------------------
function throttled(r) {
  // đánh giá xem bước thực hiện có bị server rate-limit không ("finishing checkpoints too fast"...)
  if (!r || typeof r !== 'object') return false;
  const msg = ['message', 'error', 'detail'].map((k) => String(r[k] ?? '')).join(' ').toLowerCase();
  return msg.includes('too fast') || msg.includes('slow down') || msg.includes('too many');
}

async function do_step_with_retry(ticket, service = null, session = null, verbose = true, timer = null,
                                  gap_state = null, overlap_poll = false, poll_session = null) {
  // Nếu thực hiện bước thất bại thì thử fallback; nếu bị rate-limit thì backoff rồi retry lại
  const services_to_try = [];
  if (service !== null) services_to_try.push(service);
  for (const svc of FALLBACK_SERVICES) {
    if (!services_to_try.includes(svc)) services_to_try.push(svc);
  }

  if (timer) timer.start('step');

  // Chủ động đảm bảo khoảng cách tối thiểu giữa 2 bước liền nhau trong cùng một chuỗi
  if (gap_state !== null && gap_state.ts) {
    const gap = Date.now() / 1000 - gap_state.ts;
    if (gap < MIN_STEP_GAP) {
      if (verbose) console.log(`  [step] Cách bước thực hiện trước chỉ ${gap.toFixed(1)}s, đợi ${(MIN_STEP_GAP - gap).toFixed(1)}s...`);
      await AUTH.sleep(MIN_STEP_GAP - gap);
    }
  }

  const overlap_box = {};
  let overlap_thread_started = false;

  const overlap_poll_worker = async () => {
    // Chờ một chút sau khi bước thực hiện gửi đi rồi mới bắt đầu poll, tránh request thừa quá sớm
    await AUTH.sleep(POLL_OVERLAP_DELAY);
    const sess = poll_session !== null ? poll_session : session;
    for (let i = 0; i < POLL_MAX_ATTEMPTS; i++) {
      if (overlap_box.stop) return;
      try {
        const st = await AUTH.get_session_status(ticket, sess);
        const data = (st && typeof st === 'object' && 'data' in st) ? st.data : {};
        const k = (data && data.key) ? data.key : '';
        if (k && k !== 'KEY_NOT_FOUND') {
          overlap_box.key = k;
          return;
        }
      } catch (e) { /* bỏ qua */ }
      await AUTH.sleep(POLL_INTERVAL);
    }
  };

  for (const svc of services_to_try) {
    for (let attempt = 0; attempt <= STEP_THROTTLE_RETRIES; attempt++) {
      try {
        const t0 = Date.now() / 1000;
        if (overlap_poll && !overlap_thread_started) {
          overlap_thread_started = true;
          overlap_poll_worker(); // chạy song song, cố tình không await
        }
        const r = await AUTH.do_step(ticket, svc, session);
        const dt = Date.now() / 1000 - t0;
        if (gap_state !== null) gap_state.ts = Date.now() / 1000;
        if (r && typeof r === 'object' && r.success) {
          if (timer) timer.stop();
          if (verbose) console.log(`  [step] service=${svc} -> thành công (${Math.round(dt * 1000)}ms)`);
          return [svc, r, overlap_box];
        }
        if (throttled(r)) {
          if (attempt < STEP_THROTTLE_RETRIES) {
            if (verbose) console.log(`  [step] service=${svc}: bị rate-limit, backoff ${STEP_THROTTLE_SLEEP}s rồi thử lại (${attempt + 1}/${STEP_THROTTLE_RETRIES})`);
            await AUTH.sleep(STEP_THROTTLE_SLEEP);
            continue;
          }
        }
        if (verbose) {
          const err = (r && typeof r === 'object') ? JSON.stringify(r).slice(0, 200) : String(r).slice(0, 200);
          console.log(`  [step] service=${svc}: ${err} (${Math.round(dt * 1000)}ms)`);
        }
        break;
      } catch (e) {
        if (verbose) console.log(`  [step] service=${svc} lỗi: ${e.message || e}`);
        break;
      }
    }
  }

  if (timer) timer.stop();
  overlap_box.stop = true;
  return [null, { success: false, error: 'all services failed' }, overlap_box];
}

// ------------------------------- Trích xuất Key -------------------------------
async function check_key_in_response(ticket, session = null, verbose = true, timer = null) {
  // kiểm tra xem trong phiên đã có key hay chưa
  try {
    if (timer) timer.start('poll');
    const st = await AUTH.get_session_status(ticket, session);
    if (timer) timer.stop();
    const st_data = (st && typeof st === 'object' && 'data' in st) ? st.data : {};
    const key = (st_data && st_data.key) ? st_data.key : '';
    if (key && key !== 'KEY_NOT_FOUND') {
      if (verbose) console.log(`  [key] Đã tìm thấy KEY: ${key}`);
      return key;
    }
    if (verbose && key) console.log(`  [key] Chưa sẵn sàng: ${key}`);
  } catch (e) {
    if (verbose) console.log(`  [key] Kiểm tra bị lỗi: ${e.message || e}`);
  }
  return null;
}

async function poll_for_key(ticket, session = null, max_attempts = 3, interval = 0, verbose = true, timer = null) {
  // Poll chờ key: lần đầu hỏi ngay, các lần sau cách nhau interval giây
  for (let i = 0; i < max_attempts; i++) {
    const key = await check_key_in_response(ticket, session, verbose, timer);
    if (key) return key;
    if (interval > 0 && i < max_attempts - 1) await AUTH.sleep(interval);
  }
  return null;
}

// ------------------------------- Vòng lặp chính -------------------------------
const withTimeout = (p, ms) => Promise.race([
  p,
  AUTH.sleep(ms / 1000).then(() => { throw new Error('timeout'); }),
]);

async function solve_chain(ticket, verbose = true, max_rounds = MAX_ROUNDS, session = null) {
  // Toàn bộ chuỗi: ticket -> step -> decode -> lặp lại -> key
  if (session === null) session = AUTH.create_session();
  let current_ticket = ticket;
  let current_service = null;
  const timer = new Timer();
  let round_cap = Math.max(max_rounds, 1);
  let round_idx = 0;
  let last_exit = 'round-exhausted';
  const gap_state = { ts: 0.0 };

  while (round_idx < round_cap) {
    if (verbose) console.log(`  [${round_idx + 1}/${round_cap}]`);
    if (timer) timer.start('meta');
    const meta_session = AUTH.create_session();
    let cpc = null;
    let early = null;
    let mvalid = true, mreason = null;
    try {
      // Tương đương ThreadPoolExecutor(2): meta và status chạy song song
      const meta_p = resolve_meta(current_ticket, meta_session, verbose)
        .catch(() => [null, null, true, null]);
      let stat_p = null;
      if (round_idx === 0) {
        const stat_session = AUTH.create_session();
        stat_p = check_key_in_response(current_ticket, stat_session, verbose, null)
          .catch(() => null);
      }

      if (stat_p !== null) {
        try {
          early = await withTimeout(stat_p, 6000);
        } catch (e) { early = null; }
        if (early) {
          if (verbose) console.log(`  [early] Liên kết này đã hoàn thành, trả về KEY có sẵn`);
          return [early, timer];
        }
      }

      try {
        const [svc, cpc_v, vld, rsn] = await withTimeout(meta_p, 6000);
        current_service = svc;
        cpc = cpc_v;
        mvalid = vld;
        mreason = rsn;
        if (!mvalid) {
          // Liên kết không hợp lệ/hết hạn rõ ràng
          timer.invalid_reason = mreason;
          last_exit = 'invalid-link';
          return [null, timer];
        }
      } catch (e) {
        current_service = null;
        cpc = null;
      }
    } finally {
      // fetch không cần close session, chỉ dừng timer
    }
    if (timer) timer.stop();

    // Tăng số vòng động dựa trên checkpointCount
    if (cpc !== null) {
      const need = cpc + 1;
      if (need > round_cap) {
        round_cap = Math.min(need, MAX_ROUNDS_HARD_CAP);
        if (verbose) console.log(`  [rounds] checkpointCount=${cpc} -> cần ${need} vòng (cap hiện tại=${round_cap})`);
      }
    }

    if (current_service !== null && verbose) console.log(`  [service] metadata: ${current_service}`);

    // Bước cuối bật overlap step/poll, gộp 2 RTT tuần tự thành 1
    const last_step = round_idx > 0;
    const [service, resp, overlap] = await do_step_with_retry(
      current_ticket,
      current_service,
      session,
      verbose,
      timer,
      gap_state,
      last_step,
      null,
    );
    if (overlap.key) {
      if (verbose) console.log(`  [key] Đã tìm thấy KEY (poll xen kẽ): ${overlap.key}`);
      return [overlap.key, timer];
    }
    if (service === null) {
      if (verbose) console.log(`  [-] Bước thực hiện vòng ${round_idx + 1} thất bại hết, bỏ qua`);
      last_exit = 'step-failed';
      round_idx += 1;
      continue;
    }

    current_service = service;
    // Trích xuất URL
    const url = ((resp && resp.data) ? resp.data.url : '') || '';
    if (!url) {
      if (verbose) console.log(`  [-] Không có URL trong phản hồi`);
      last_exit = 'no-url';
      round_idx += 1;
      continue;
    }

    if (verbose) {
      const url_short = url.length > 80 ? url.slice(0, 80) + '...' : url;
      console.log(`  [url] ${url_short}`);
    }

    if (url === 'about:blank') {
      if (verbose) console.log(`  [poll] (about:blank) poll key, tối đa ${POLL_MAX_ATTEMPTS} lần/cách nhau ${POLL_INTERVAL}s...`);
      const key = await poll_for_key(current_ticket, session, POLL_MAX_ATTEMPTS, POLL_INTERVAL, verbose, timer);
      if (key) return [key, timer];
      if (verbose) console.log(`  [-] Poll ${POLL_MAX_ATTEMPTS} lần vẫn chưa lấy được key`);
      last_exit = 'poll-timeout';
      round_idx += 1;
      continue;
    }

    // Giải mã tham số r= -> ticket kế tiếp
    const callback = AUTH.decode_callback_url(url);
    if (callback) {
      const next_ticket = AUTH.extract_ticket_from_callback(callback);
      if (next_ticket && next_ticket.length > 50) {
        if (verbose) console.log(`  [next] Ticket mới: ${next_ticket.slice(0, 24)}... (${next_ticket.length} ký tự)`);
        current_ticket = next_ticket;
        round_idx += 1;
        continue;
      }
    }

    // Không có callback r= -> lootlabs, chuyển sang poll key
    if (verbose) console.log(`  [info] Không có callback r=, thử poll key...`);
    const key = await check_key_in_response(current_ticket, session, verbose, timer);
    if (key) return [key, timer];
    last_exit = 'no-callback-no-key';
    break;
  }

  // Kiểm tra lần cuối
  const key = await check_key_in_response(current_ticket, session, verbose, timer);
  if (key) return [key, timer];

  if (verbose) console.log(`\n[-] Không lấy được key (lý do: ${last_exit}; đã chạy ${round_idx}/${round_cap} vòng)`);
  return [null, timer];
}

// ------------------------------- CLI -------------------------------
function print_help() {
  console.log(`Sử dụng: node main.js [tùy chọn] [đích]

Delta Cardkey Solver (bản JavaScript)

Vị trí:
  target                 auth URL / ticket / đường dẫn file (mỗi dòng 1 ticket)

Tùy chọn:
  -g, --generate <N>     tạo N liên kết test qua Platoboost API
  -q, --quiet            chế độ im lặng (chỉ in kết quả)
      --max-rounds <N>   số vòng tối đa (mặc định ${MAX_ROUNDS})
      --no-auto          chỉ tạo liên kết, không giải
  -h, --help             hiển thị hướng dẫn này

Ví dụ:
  node main.js "https://auth.platorelay.com/a?d=<ticket>"
  node main.js "<raw_ticket>"
  node main.js ticket.txt
  node main.js --generate 3`);
}

function parse_args(argv) {
  const args = { target: null, generate: 0, quiet: false, 'max-rounds': MAX_ROUNDS, 'no-auto': false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-g' || a === '--generate') {
      const v = argv[++i];
      if (v !== undefined && /^\d+$/.test(v)) args.generate = parseInt(v, 10);
    } else if (a === '-q' || a === '--quiet') {
      args.quiet = true;
    } else if (a === '--max-rounds') {
      const v = argv[++i];
      if (v !== undefined && /^\d+$/.test(v)) args['max-rounds'] = parseInt(v, 10);
    } else if (a === '--no-auto') {
      args['no-auto'] = true;
    } else if (a === '-h' || a === '--help') {
      args.help = true;
    } else if (!a.startsWith('-') && args.target === null) {
      args.target = a;
    }
  }
  return args;
}

async function main() {
  const args = parse_args(process.argv.slice(2));
  if (args.help) { print_help(); process.exit(0); }
  const verbose = !args.quiet;

  // Theo dõi phiên bản client của phía server: refresh 1 lần lúc start, sau đó mỗi giờ một lần
  AUTH.start_version_watcher();

  let tickets = [];
  const gen_start = Date.now() / 1000;

  if (args.generate > 0) {
    if (verbose) console.log(`[*] Đang tạo ${args.generate} liên kết...`);
    try {
      const urls = await LG.batch_links(args.generate);
      tickets = urls.map((u) => AUTH.extract_ticket(u));
      if (verbose) console.log(`[*] Đã lấy thành công ${tickets.length} ticket`);
    } catch (e) {
      console.error(`[-] Tạo liên kết thất bại: ${e.message || e}`);
      process.exit(1);
    }
  } else if (args.target) {
    // Chỉ cho phép CLI đọc file (dạng mỗi dòng 1 ticket).
    // Route HTTP dùng extract_ticket, không đọc file.
    tickets.push(AUTH.extract_ticket_from_arg(args.target));
  } else {
    print_help();
    process.exit(1);
  }

  if (args['no-auto']) {
    for (const t of tickets) console.log(`https://auth.platorelay.com/a?d=${t}`);
    process.exit(0);
  }

  // Giải từng cái một
  const results = [];
  for (let i = 0; i < tickets.length; i++) {
    const ticket = tickets[i];
    const t0 = Date.now() / 1000;
    const [key, timer] = await solve_chain(ticket, verbose, args['max-rounds'], null);
    const dt = Date.now() / 1000 - t0;
    results.push([i, key, timer, dt]);

    if (key) {
      console.log(`\n${'='.repeat(60)}`);
      console.log(`[+] DELTA KEY #${i + 1}: ${key}`);
      console.log(`[+] Thời gian: ${dt.toFixed(1)}s`);
      console.log(`[+] Chi tiết các giai đoạn:`);
      console.log(timer.summary());
      console.log(`${'='.repeat(60)}`);
    } else if (verbose) {
      console.log(`\n[-] Liên kết ${i + 1}: không lấy được key`);
      if (timer.total() > 0) {
        console.log(`[-] Thời gian: ${dt.toFixed(1)}s`);
        console.log(`[-] Chi tiết các giai đoạn:`);
        console.log(timer.summary());
      }
    }
  }

  // Tổng hợp
  const total_elapsed = Date.now() / 1000 - gen_start;
  const success_count = results.filter(([, key]) => key).length;
  const total_timer = new Timer();
  for (const [, , timer] of results) {
    for (const [name, secs] of Object.entries(timer.phases)) total_timer.add(name, secs);
  }

  console.log(`\n${'='.repeat(60)}`);
  console.log(`[+] Tổng hợp: ${success_count}/${tickets.length} thành công`);
  console.log(`[+] Tổng thời gian: ${total_elapsed.toFixed(1)}s`);
  if (tickets.length > 0) console.log(`[+] Trung bình mỗi liên kết: ${(total_elapsed / tickets.length).toFixed(1)}s`);
  if (total_timer.total() > 0) {
    console.log(`[+] Chi tiết tổng các giai đoạn:`);
    console.log(total_timer.summary());
  }
  console.log(`${'='.repeat(60)}`);

  process.exit(0); // watcher nền giữ event loop, phải chủ động thoát
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { solve_chain, Timer, resolve_meta, resolve_service };
