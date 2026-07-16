// Driver: drives the REAL jamali-tv server.js /api/stream endpoint against the mock.
// Usage (start mock + server first):
//   node tools/mock_gv.js &
//   PORT=3000 node server.js &
//   node tools/drive.js
//
// Env:
//   PROXY_PORT   (default 3000)
//   MOCK_PORT    (default 9999)
//   N            number of stream requests (default 20)
//   PARALLEL     'true' to fire all at once, else sequential
//   RANGE_FUN    'same' (repeat 0-1023) | 'sequential' (walk file) | 'random'
const http = require('http');

const PROXY = +(process.env.PROXY_PORT || 3000);
const MOCK = +(process.env.MOCK_PORT || 9999);
const N = +(process.env.N || 20);
const PARALLEL = process.env.PARALLEL === 'true';
const RF = process.env.RANGE_FUN || 'same';
const SIZE = 10 * 1024 * 1024;

function rangeFor(i) {
  if (RF === 'sequential') { const s = (i * 65536) % (SIZE - 65536); return `${s}-${s + 65535}`; }
  if (RF === 'random') { const s = Math.floor(Math.random() * (SIZE - 65536)); return `${s}-${s + 65535}`; }
  return '0-1023';
}

function hit(range, idx) {
  return new Promise(resolve => {
    const target = `http://localhost:${MOCK}/vid.bin`;
    const url = `http://localhost:${PROXY}/api/stream?url=${encodeURIComponent(target)}`;
    const t0 = Date.now();
    const req = http.get(url, { headers: range ? { Range: `bytes=${range}` } : {} }, res => {
      let bytes = 0;
      res.on('data', c => bytes += c.length);
      res.on('end', () => resolve({ idx, status: res.statusCode, bytes, ms: Date.now() - t0 }));
      res.on('error', e => resolve({ idx, status: 'ERR', err: e.message, ms: Date.now() - t0 }));
    });
    req.on('error', e => resolve({ idx, status: 'ERR', err: e.message, ms: Date.now() - t0 }));
  });
}

(async () => {
  const results = [];
  if (PARALLEL) {
    const ps = [];
    for (let i = 0; i < N; i++) ps.push(hit(rangeFor(i), i));
    results.push(...await Promise.all(ps));
  } else {
    for (let i = 0; i < N; i++) {
      const r = await hit(rangeFor(i), i);
      results.push(r);
      console.log(`req ${String(i).padStart(3)}: status=${r.status} bytes=${r.bytes} ms=${r.ms}${r.err ? ' err=' + r.err : ''}`);
    }
  }
  const byStatus = {};
  results.forEach(r => { const k = String(r.status); byStatus[k] = (byStatus[k] || 0) + 1; });
  console.log('SUMMARY', byStatus);
})();
