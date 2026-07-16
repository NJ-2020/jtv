// Offline mock of googlevideo.com for reproducing jamali-tv streaming bugs.
// Run:  MOCK_PORT=9999 FAIL_MODE=reset FAIL_AFTER=3 node tools/mock_gv.js
//
// FAIL_MODE:
//   none     - always serve correct range (baseline)
//   status502- return HTTP 502 after FAIL_AFTER requests
//   reset    - destroy() the socket (abrupt RST) after FAIL_AFTER requests
//   close    - send truncated body after FAIL_AFTER requests
//   throttle - end response with 0 bytes after FAIL_AFTER requests
//   recycle  - (always) respond 200 keep-alive then destroy the socket after
//              the response, simulating googlevideo silently recycling a
//              keep-alive connection. A client that reuses the pooled socket
//              gets RST on its next request (the classic stale-socket bug).
// KEEP_ALIVE=false forces Connection: close on every response.
const http = require('http');

const PORT = +(process.env.MOCK_PORT || 9999);
const SIZE = 10 * 1024 * 1024;
const buf = Buffer.alloc(SIZE, 7);

const cfg = {
  failAfter: process.env.FAIL_AFTER ? +process.env.FAIL_AFTER : Infinity,
  failMode: process.env.FAIL_MODE || 'none',
  keepAlive: process.env.KEEP_ALIVE !== 'false',
  // Recoverable failure window: inject only for reqCount in (failAfter, failAfter+burst].
  // Used to prove a proxy that recovers from transient blips vs one that cascades.
  burst: process.env.FAIL_BURST ? +process.env.FAIL_BURST : 0,
};

let reqCount = 0;
const conns = new Set();

const server = http.createServer((req, res) => {
  reqCount++;
  const n = reqCount;
  const range = req.headers['range'];
  let start = 0, end = SIZE - 1;
  if (range) {
    const m = /bytes=(\d+)-(\d*)/.exec(range);
    if (m) { start = +m[1]; end = m[2] ? +m[2] : SIZE - 1; }
  }
  end = Math.min(end, SIZE - 1);
  const len = end - start + 1;

  const injecting = n > cfg.failAfter && (cfg.burst === 0 || n <= cfg.failAfter + cfg.burst);
  if (process.env.DEBUG) console.error(`[mock] n=${n} injecting=${injecting} mode=${cfg.failMode} range=${range}`);
  if (injecting) {
    if (cfg.failMode === 'status502') { res.writeHead(502); res.end('mock 502'); return; }
    if (cfg.failMode === 'status403') { res.writeHead(403); res.end('mock 403'); return; }
    if (cfg.failMode === 'reset') { res.socket.destroy(); return; }
    if (cfg.failMode === 'close') {
      res.writeHead(200, { 'Content-Length': len, 'Content-Type': 'video/mp4' });
      res.end(buf.slice(start, start + Math.min(len, 1024))); return;
    }
    if (cfg.failMode === 'throttle') { res.writeHead(200, { 'Content-Length': len, 'Content-Type': 'video/mp4' }); res.end(); return; }
    if (cfg.failMode === 'midreset') {
      // Serve headers + a chunk of body, then RST mid-stream (simulates a
      // stale keep-alive socket dying while data is being piped to the browser).
      res.writeHead(200, { 'Content-Length': len, 'Content-Type': 'video/mp4' });
      res.write(buf.slice(start, start + Math.min(len, 4096)));
      setTimeout(() => { try { res.socket.destroy(); } catch (_) {} }, 50);
      return;
    }
  }

  // recycle: respond 200 on a keep-alive socket, then silently destroy it so a
  // client that pools/reuses the socket gets RST on the next request.
  if (cfg.failMode === 'recycle' && cfg.keepAlive) {
    res.once('finish', () => { try { res.socket.destroy(); } catch (_) {} });
  }

  res.writeHead(200, {
    'Content-Type': 'video/mp4',
    'Content-Length': len,
    'Content-Range': `bytes ${start}-${end}/${SIZE}`,
    'Accept-Ranges': 'bytes',
    'Connection': cfg.keepAlive ? 'keep-alive' : 'close',
  });
  // SLOW_MS: trickle the body in chunks so upstream transfers take seconds.
  // Used to make client-abort socket/slot leaks durable & observable.
  const slow = process.env.SLOW_MS ? +process.env.SLOW_MS : 0;
  if (slow > 0 && !range) {
    let off = start;
    const chunk = 65536;
    const tick = () => {
      if (off > end) { res.end(); return; }
      res.write(buf.slice(off, Math.min(off + chunk, end + 1)));
      off += chunk;
      setTimeout(tick, slow);
    };
    tick();
    return;
  }
  res.end(buf.slice(start, end + 1));
});

server.on('connection', s => { conns.add(s); s.on('close', () => conns.delete(s)); });

server.listen(PORT, () => console.log(`mock googlevideo :${PORT} cfg=`, cfg));

if (process.env.METRICS) {
  setInterval(() => console.log(`[mock] reqCount=${reqCount} openSockets=${conns.size}`), 1000).unref();
}
