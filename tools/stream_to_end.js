'use strict';
// Verify a video can be streamed from START to END through the proxy without
// stalling: fetches every segment of the first video + first audio track via
// the sidx and asserts each returns 206 with the expected bytes.
//
// Usage: node tools/stream_to_end.js [videoId] [port]
//   videoId default 'dQw4w9WgXcQ'
//   port     default argv[2] or env PORT or 3000
//
// Exit code 0 iff the last segment of BOTH tracks streams OK (playback would
// reach the end); non-zero otherwise.

const http = require('http');
const { URL } = require('url');

const VIDEO_ID = process.argv[2] || 'dQw4w9WgXcQ';
const PORT = Number(process.argv[3] || process.env.PORT || 3000);
const BASE = 'http://localhost:' + PORT;

// ---------- low-level helpers ----------
function apiPlayer(videoId) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({ videoId });
    const req = http.request({
      hostname: 'localhost', port: PORT, path: '/api/player', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
    }, res => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(d) }); }
        catch (e) { reject(new Error('bad player JSON: ' + e.message)); }
      });
    });
    req.on('error', reject); req.write(data); req.end();
  });
}

// Fetch a byte range through the proxy. Returns { status, bytes, contentRange }.
function proxyRange(url, start, end) {
  return new Promise(resolve => {
    const target = BASE + '/api/stream?url=' + encodeURIComponent(url) + (VIDEO_ID ? '&vid=' + VIDEO_ID : '');
    const range = 'bytes=' + start + '-' + end;
    const req = http.get(target, { headers: { Range: range } }, res => {
      let b = 0; res.on('data', c => b += c.length);
      res.on('end', () => resolve({
        status: res.statusCode, bytes: b,
        contentRange: res.headers['content-range'] || '',
        contentLength: res.headers['content-length'] || ''
      }));
      res.on('error', () => resolve({ status: 'ERR', bytes: 0 }));
    });
    req.on('error', () => resolve({ status: 'ERR', bytes: 0 }));
    req.setTimeout(30000, () => { try { req.destroy(); } catch (_) {} resolve({ status: 'TIMEOUT', bytes: 0 }); });
  });
}

// Fetch a byte range and return the raw Buffer (for sidx parsing).
function proxyRangeBuf(url, start, end) {
  return new Promise(resolve => {
    const target = BASE + '/api/stream?url=' + encodeURIComponent(url) + (VIDEO_ID ? '&vid=' + VIDEO_ID : '');
    const range = 'bytes=' + start + '-' + end;
    const chunks = [];
    const req = http.get(target, { headers: { Range: range } }, res => {
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, buf: Buffer.concat(chunks) }));
      res.on('error', () => resolve({ status: 'ERR', buf: Buffer.alloc(0) }));
    });
    req.on('error', () => resolve({ status: 'ERR', buf: Buffer.alloc(0) }));
    req.setTimeout(30000, () => { try { req.destroy(); } catch (_) {} resolve({ status: 'TIMEOUT', buf: Buffer.alloc(0) }) });
  });
}

// ---------- sidx parser (ported from public/app.js parseSidx) ----------
// buf: Buffer of the index range. idxAbsStart: absolute byte offset of buf in file.
function parseSidx(buf, idxAbsStart) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let off = 0;
  while (off < buf.length - 8) {
    const sz = dv.getUint32(off);
    const tp = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
    if (tp === 'sidx') {
      const ver = buf[off + 8]; let p = off + 12; p += 4;
      const ts = dv.getUint32(p); p += 4;
      let ept, fo;
      if (ver === 0) { ept = dv.getUint32(p); p += 4; fo = dv.getUint32(p); p += 4; }
      else { ept = dv.getUint32(p) * 0x100000000 + dv.getUint32(p + 4); p += 8; fo = dv.getUint32(p) * 0x100000000 + dv.getUint32(p + 4); p += 8; }
      p += 2; const rc = dv.getUint16(p); p += 2;
      const sidxEnd = idxAbsStart + off + sz;
      let bp = sidxEnd + fo, tp2 = ept;
      const segs = [];
      for (let i = 0; i < rc; i++) {
        const ri = dv.getUint32(p); p += 4;
        const size = ri & 0x7FFFFFFF;
        const dur = dv.getUint32(p); p += 4; p += 4;
        segs.push({ s: bp, e: bp + size - 1, t0: tp2 / ts, t1: (tp2 + dur) / ts });
        bp += size; tp2 += dur;
      }
      return segs;
    }
    if (sz === 0) break; off += sz;
  }
  return [];
}

// ---------- track verification ----------
// Fetch every segment sequentially, recording per-segment status/bytes.
// ok = status 206 AND bytes === expected (e.end - e.s + 1).
async function verifyTrack(kind, fmt) {
  const url = fmt.url;
  const label = kind + ' (itag ' + fmt.itag + ')';
  const summary = { kind, itag: fmt.itag, total: 0, ok: 0, failed: 0, lastOk: false, failures: [] };

  // init + index
  const is = +fmt.initRange.start, ie = +fmt.initRange.end;
  const rInit = await proxyRange(url, is, ie);
  if (rInit.status !== 206) {
    console.log('  ' + label + ' init FAILED -> ' + rInit.status);
    summary.failures.push({ seg: 'init', status: rInit.status });
    return summary;
  }
  const xs = +fmt.indexRange.start, xe = +fmt.indexRange.end;
  const rIdx = await proxyRange(url, xs, xe);
  if (rIdx.status !== 206) {
    console.log('  ' + label + ' index FAILED -> ' + rIdx.status);
    summary.failures.push({ seg: 'index', status: rIdx.status });
    return summary;
  }

  // parse sidx
  const idx = await proxyRangeBuf(url, xs, xe);
  let segs = [];
  if (idx.status === 206 && idx.buf.length) segs = parseSidx(idx.buf, xs);
  summary.total = segs.length;

  if (segs.length === 0) {
    console.log('  ' + label + ' no sidx segments parsed (index bytes=' + idx.buf.length + ')');
    return summary;
  }

  console.log('  ' + label + ': ' + segs.length + ' segments, streaming start->end ...');

  // Fetch every segment sequentially. Each segment expected 206 + exact bytes.
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const expect = seg.e - seg.s + 1;
    const r = await proxyRange(url, seg.s, seg.e);
    const ok = r.status === 206 && r.bytes === expect;
    if (ok) {
      summary.ok++;
    } else {
      summary.failed++;
      summary.failures.push({ seg: i, s: seg.s, e: seg.e, expect, status: r.status, got: r.bytes });
    }
    if (i % 25 === 0 || i === segs.length - 1) {
      process.stdout.write('\r  ' + label + ' seg ' + (i + 1) + '/' + segs.length +
        ' [' + summary.ok + ' ok, ' + summary.failed + ' fail]    ');
    }
  }
  process.stdout.write('\n');
  summary.lastOk = segs.length > 0 && (summary.failures.length === 0 || !summary.failures.some(f => f.seg === segs.length - 1));
  return summary;
}

// ---------- main ----------
(async () => {
  console.log('============================================================');
  console.log(' STREAM-TO-END VERIFICATION');
  console.log(' proxy: ' + BASE + ' | video: ' + VIDEO_ID);
  console.log('============================================================\n');

  const pr = await apiPlayer(VIDEO_ID);
  if (pr.status !== 200 || !pr.body || !pr.body.videos) {
    console.log('FAIL: /api/player -> HTTP ' + pr.status, pr.body ? JSON.stringify(pr.body).slice(0, 200) : '');
    process.exit(1);
  }
  const body = pr.body;
  const vf = body.videos && body.videos[0];
  const af = body.audios && body.audios[0];
  if (!vf || !af || !vf.initRange || !vf.indexRange || !af.initRange || !af.indexRange) {
    console.log('FAIL: missing first video/audio format or its init/index ranges');
    console.log('  videos:', (body.videos || []).length, 'audios:', (body.audios || []).length);
    process.exit(1);
  }
  console.log('title: ' + (body.title || '(none)'));
  console.log('video: itag=' + vf.itag + ' ' + (vf.height || '?') + 'p ' + (vf.mimeType || '').split(';')[0]);
  console.log('audio: itag=' + af.itag + ' ' + (af.mimeType || '').split(';')[0] + '\n');

  // Run both tracks in parallel; each track fetches sequentially internally.
  const [vSum, aSum] = await Promise.all([
    verifyTrack('VIDEO', vf),
    verifyTrack('AUDIO', af)
  ]);

  // ---------- per-track summary ----------
  function printSummary(s) {
    const last = s.lastOk ? 'YES' : 'NO';
    console.log('  ' + s.kind + ' itag=' + s.itag +
      ': total=' + s.total + ' ok=' + s.ok + ' failed=' + s.failed + ' last-seg-ok=' + last);
    if (s.failures.length) {
      console.log('    failures:');
      for (const f of s.failures.slice(0, 10)) {
        const seg = typeof f.seg === 'number' ? '#' + f.seg : f.seg;
        const range = (f.s != null && f.e != null) ? ('bytes=' + f.s + '-' + f.e + ' expect=' + f.expect + ' ') : '';
        console.log('      ' + seg + ' -> ' + f.status + (f.got != null ? ' got=' + f.got + 'b' : '') + (range ? ' (' + range + ')' : ''));
      }
      if (s.failures.length > 10) console.log('      ... +' + (s.failures.length - 10) + ' more');
    }
  }

  console.log('\n============================================================');
  console.log(' PER-TRACK SUMMARY');
  console.log('============================================================');
  printSummary(vSum);
  printSummary(aSum);

  // ---------- verdict ----------
  // Pass iff both tracks streamed ALL segments to the last segment with 206
  // and the expected byte counts (i.e. playback would reach the end).
  const vPass = vSum.total > 0 && vSum.failed === 0 && vSum.lastOk;
  const aPass = aSum.total > 0 && aSum.failed === 0 && aSum.lastOk;
  const overall = vPass && aPass;

  console.log('\n============================================================');
  console.log(' VERDICT');
  console.log('============================================================');
  console.log('  video reached end : ' + (vPass ? 'YES' : 'NO'));
  console.log('  audio reached end : ' + (aPass ? 'YES' : 'NO'));
  console.log('  OVERALL            : ' + (overall ? 'PASS' : 'FAIL'));
  console.log('============================================================');

  process.exit(overall ? 0 : 1);
})().catch(e => { console.error('stream_to_end crashed:', e); process.exit(1); });