// Driver for limiter audit. Modes:
//   MODE=normal  -> fire N requests that COMPLETE, then read limiter (expect active=0,q=0)
//   MODE=abort   -> fire N requests, destroy client socket early (simulate browser seek/cancel),
//                   wait for settle, then read limiter (BUG => active stays > 0 / q stuck)
// Env: PROXY_PORT, MOCK_PORT, N, ABORT_MS
const http = require('http');
const PROXY = +(process.env.PROXY_PORT || 3100);
const MOCK = +(process.env.MOCK_PORT || 9999);
const N = +(process.env.N || 50);
const MODE = process.env.MODE || 'normal';
const ABORT_MS = +(process.env.ABORT_MS || 40);
const SIZE = 10 * 1024 * 1024;

function target() { return `http://localhost:${MOCK}/vid.bin`; }

// Full-file fetch (no Range) so the transfer is long enough to be aborted mid-stream.
function normalHit(idx) {
  const url = `http://localhost:${PROXY}/api/stream?url=${encodeURIComponent(target())}`;
  return new Promise(resolve => {
    const t0 = Date.now();
    const req = http.get(url, {}, res => {
      let bytes = 0;
      res.on('data', c => bytes += c.length);
      res.on('end', () => resolve({ idx, status: res.statusCode, bytes, ms: Date.now() - t0 }));
      res.on('error', e => resolve({ idx, status: 'ERR', err: e.message }));
    });
    req.on('error', e => resolve({ idx, status: 'ERR', err: e.message }));
  });
}

function abortHit(idx) {
  const url = `http://localhost:${PROXY}/api/stream?url=${encodeURIComponent(target())}`;
  return new Promise(resolve => {
    const req = http.get(url, {}, res => {
      // destroy the client connection early (browser seeks / cancels)
      setTimeout(() => { req.destroy(); resolve(idx); }, ABORT_MS);
      res.on('error', () => resolve(idx));
    });
    req.on('error', () => resolve(idx));
    // safety: if no response within 1.5s, abort anyway
    setTimeout(() => { try { req.destroy(); } catch (e) {} resolve(idx); }, 1500);
  });
}

function readLimiter() {
  return new Promise(resolve => {
    http.get(`http://localhost:${PROXY}/api/_limiter`, {}, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve(JSON.parse(d)));
    }).on('error', e => resolve({ error: e.message }));
  });
}

(async () => {
  console.log(`\n=== MODE=${MODE} N=${N} ABORT_MS=${ABORT_MS} ===`);
  const t0 = Date.now();
  const ps = [];
  for (let i = 0; i < N; i++) ps.push(MODE === 'abort' ? abortHit(i) : normalHit(i));
  const results = await Promise.all(ps);
  const byStatus = {};
  results.forEach(r => { const k = String(r.status); byStatus[k] = (byStatus[k] || 0) + 1; });

  if (MODE === 'normal') {
    console.log('requests done in', Date.now() - t0, 'ms', 'byStatus=', byStatus);
  } else {
    console.log('client aborts issued in', Date.now() - t0, 'ms');
  }

  // give in-flight upstream transfers time to finish/settle
  await new Promise(r => setTimeout(r, 3000));
  const lim = await readLimiter();
  console.log('LIMITER SNAPSHOT AFTER SETTLE:', lim);
  if (lim.active > 0 || lim.queued > 0) {
    console.log('>>> LEAK DETECTED: slots permanently consumed / waiters stuck');
  } else {
    console.log('>>> CLEAN: no leak in this scenario');
  }
})();
