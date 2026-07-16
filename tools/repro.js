// Master reproduction orchestrator for jamali-tv streaming-proxy bug.
// Spawns the mock googlevideo + the (real or fixed) server as child processes,
// waits until both are ready, drives N /api/stream requests in-process, prints
// per-request + summary, then cleans up. Eliminates cross-tool process flakiness.
//
// Usage:
//   SERVER=server.js FAIL_MODE=reset FAIL_AFTER=3 MOCK_PORT=9991 PROXY_PORT=3100 \
//     N=20 PARALLEL=false RANGE_FUN=same ABORT=false node tools/repro.js
//
// Env:
//   SERVER      server file to test (default server.js)
//   FAIL_MODE   none|status502|reset|close|throttle|status403 (mock)
//   FAIL_AFTER  inject failure after this many mock requests (default 3)
//   KEEP_ALIVE  mock keep-alive toggle (default true)
//   MOCK_PORT   (default 9991)
//   PROXY_PORT  (default 3100)
//   N           number of requests (default 20)
//   PARALLEL    true => fire all at once (default false)
//   RANGE_FUN   same|sequential|random (default same)
//   ABORT       true => destroy client socket after ABORT_MS (simulate seek/cancel)
//   ABORT_MS    (default 40)
//   LIMITER     true => also query /api/_limiter (only on instrumented copies)
//   BURST       if set, mock fails only for requests (FAIL_AFTER, FAIL_AFTER+BURST] (recoverable)

const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SIZE = 10 * 1024 * 1024;

const cfg = {
  server: process.env.SERVER || 'server.js',
  failMode: process.env.FAIL_MODE || 'none',
  failAfter: process.env.FAIL_AFTER ? +process.env.FAIL_AFTER : 3,
  keepAlive: process.env.KEEP_ALIVE !== 'false',
  mockPort: +(process.env.MOCK_PORT || 9991),
  proxyPort: +(process.env.PROXY_PORT || 3100),
  N: +(process.env.N || 20),
  parallel: process.env.PARALLEL === 'true',
  rangeFun: process.env.RANGE_FUN || 'same',
  abort: process.env.ABORT === 'true',
  abortMs: +(process.env.ABORT_MS || 40),
  limiter: process.env.LIMITER === 'true',
  burst: process.env.BURST ? +process.env.BURST : 0,
};

function rangeFor(i) {
  if (cfg.rangeFun === 'sequential') { const s = (i * 65536) % (SIZE - 65536); return `${s}-${s + 65535}`; }
  if (cfg.rangeFun === 'random') { const s = Math.floor(Math.random() * (SIZE - 65536)); return `${s}-${s + 65535}`; }
  return '0-1023';
}

function waitPort(port, timeout = 8000) {
  // Raw TCP connect (not HTTP) so we don't pollute the mock's request counter.
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tryOnce = () => {
      const s = net.connect(port, '127.0.0.1');
      s.on('connect', () => { s.destroy(); resolve(); });
      s.on('error', () => { if (Date.now() - t0 > timeout) reject(new Error('timeout waiting ' + port)); else setTimeout(tryOnce, 120); });
    };
    tryOnce();
  });
}

function hit(range, idx) {
  const target = `http://127.0.0.1:${cfg.mockPort}/vid.bin`;
  const url = `http://127.0.0.1:${cfg.proxyPort}/api/stream?url=${encodeURIComponent(target)}`;
  return new Promise(resolve => {
    const t0 = Date.now();
    let bytes = 0;
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    const req = http.get(url, { headers: range ? { Range: `bytes=${range}` } : {} }, res => {
      res.on('data', c => bytes += c.length);
      res.on('end', () => finish({ idx, status: res.statusCode, bytes, ms: Date.now() - t0 }));
      res.on('error', e => finish({ idx, status: 'ERR', err: e.message, ms: Date.now() - t0 }));
      if (cfg.abort) setTimeout(() => { try { req.destroy(); } catch (e) {} finish({ idx, status: 'ABORT', ms: Date.now() - t0 }); }, cfg.abortMs);
    });
    req.on('error', e => finish({ idx, status: 'ERR', err: e.message, ms: Date.now() - t0 }));
    if (cfg.abort && !range) {
      setTimeout(() => { try { req.destroy(); } catch (e) {} finish({ idx, status: 'ABORT', ms: Date.now() - t0 }); }, cfg.abortMs);
    }
    // Guard against stalled responses (e.g. throttle: 200 + Content-Length but 0 bytes)
    setTimeout(() => finish({ idx, status: 'TIMEOUT', bytes, ms: Date.now() - t0 }), 8000);
  });
}

function readLimiter() {
  return new Promise(resolve => {
    http.get(`http://127.0.0.1:${cfg.proxyPort}/api/_limiter`, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { resolve({ error: d }); } });
    }).on('error', e => resolve({ error: e.message }));
  });
}

(async () => {
  const mockEnv = {
    ...process.env,
    MOCK_PORT: String(cfg.mockPort),
    FAIL_MODE: cfg.failMode,
    FAIL_AFTER: String(cfg.failAfter),
    KEEP_ALIVE: cfg.keepAlive ? 'true' : 'false',
  };
  if (cfg.burst) mockEnv.FAIL_BURST = String(cfg.burst);
  const mock = spawn('node', [path.join(ROOT, 'tools', 'mock_gv.js')], { env: mockEnv, stdio: 'inherit' });

  const serverEnv = { ...process.env, PORT: String(cfg.proxyPort) };
  const server = spawn('node', [path.join(ROOT, cfg.server)], { cwd: ROOT, env: serverEnv, stdio: 'inherit' });

  const watchdog = setTimeout(() => {
    console.error('WATCHDOG: run exceeded 90s, force exiting');
    mock.kill('SIGKILL'); server.kill('SIGKILL');
    process.exit(2);
  }, 90000);
  watchdog.unref();

  try {
    await waitPort(cfg.mockPort);
    await waitPort(cfg.proxyPort);
  } catch (e) {
    console.error('READY ERROR', e.message);
    mock.kill('SIGKILL'); server.kill('SIGKILL');
    process.exit(1);
  }

  console.log(`\n=== SERVER=${cfg.server} FAIL_MODE=${cfg.failMode} FAIL_AFTER=${cfg.failAfter} BURST=${cfg.burst} PARALLEL=${cfg.parallel} N=${cfg.N} RANGE_FUN=${cfg.rangeFun} ABORT=${cfg.abort} ===`);

  const results = [];
  // In ABORT mode, fetch the full file (no Range) so the transfer is large/slow
  // enough that a client cancel leaves a durable upstream socket/slot leak.
  const rfun = (i) => (cfg.abort ? undefined : rangeFor(i));
  if (cfg.parallel) {
    const ps = [];
    for (let i = 0; i < cfg.N; i++) ps.push(hit(rfun(i), i));
    results.push(...await Promise.all(ps));
  } else {
    for (let i = 0; i < cfg.N; i++) {
      const r = await hit(rfun(i), i);
      results.push(r);
      console.log(`req ${String(i).padStart(3)}: status=${r.status} bytes=${r.bytes} ms=${r.ms}${r.err ? ' err=' + r.err : ''}`);
    }
  }
  const byStatus = {};
  results.forEach(r => { const k = String(r.status); byStatus[k] = (byStatus[k] || 0) + 1; });
  console.log('SUMMARY', JSON.stringify(byStatus));

  if (cfg.limiter) {
    // Settle so aborted upstreams either finish (original: keeps streaming) or are
    // destroyed (fixed: pr.destroy() on client close). Makes the leak durable/observable.
    const settle = process.env.SETTLE ? +process.env.SETTLE : 4000;
    await new Promise(r => setTimeout(r, settle));
    const lim = await readLimiter();
    console.log('LIMITER', JSON.stringify(lim));
    if (lim.active > 0 || lim.queued > 0) console.log('>>> LEAK: slots consumed / waiters stuck');
    else console.log('>>> CLEAN');
  }

  mock.kill('SIGKILL'); server.kill('SIGKILL');
  setTimeout(() => process.exit(0), 200);
})();
