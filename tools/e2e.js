'use strict';
// End-to-end playback verification harness.
//
// Reproduces the EXACT browser playback flow from public/app.js server-side and
// asserts every request the web UI would make returns HTTP 206 (never
// 403/416/502). This proves a video will actually play.
//
// Flow per video (mirrors app.js initPlayback / loadBatch / parseSidx):
//   1. POST /api/player {videoId}
//   2. pick best video + audio format (first with initRange/indexRange; prefer
//      avc1 / mp4a like app.js pickFormat, else highest height / bitrate)
//   3. for each format:
//        a. fetch initRange   via /api/stream?url=<enc>  Range: bytes=<init>
//        b. fetch indexRange  via /api/stream            Range: bytes=<index>
//        c. parse sidx -> segment byte-ranges, then fetch ~3 batches
//           (each batch = up to 20 segments as ONE range request, like
//           loadBatch) via /api/stream. Fallback: fixed 500KB chunks if no sidx.
//   4. per-video + overall PASS/FAIL. Any non-206 is a FAILURE with the exact
//      request captured.
//
// No Origin header is sent (the spoofed Origin that caused 403 was removed and
// must NOT be re-added). We only exercise the server's own API.
//
// Usage: node tools/e2e.js [port] [videoId...]

const http = require('http');
const PORT = Number(process.argv[2]) || Number(process.env.PORT) || 3200;
const ARG_VIDEOS = process.argv.slice(3);

const DEFAULT_VIDEOS = [
  'dQw4w9WgXcQ', 'ed1RJCuNWAo', 'S4G7QEWDIng', 'RGVBl3q6GsU',
  '4ONfrkskNp4', 'jNQXAC9IVRw', 'kJQP7kiw5Fk', '9bZkp7q19f0'
];
const VIDEOS = ARG_VIDEOS.length ? ARG_VIDEOS : DEFAULT_VIDEOS;

// ---------- low level http helpers ----------
function apiPlayer(videoId) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({ videoId });
    const req = http.request({
      hostname: 'localhost', port: PORT, path: '/api/player', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
    }, res => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(d) }); } catch (e) { reject(e); } });
    });
    req.on('error', reject); req.write(data); req.end();
  });
}

// Fetch a single byte-range through the proxy. No Origin header.
function proxyRange(url, start, end) {
  return new Promise(resolve => {
    const target = `http://localhost:${PORT}/api/stream?url=${encodeURIComponent(url)}`;
    const range = `bytes=${start}-${end}`;
    const req = http.get(target, { headers: { Range: range } }, res => {
      let b = 0; res.on('data', c => b += c.length);
      res.on('end', () => resolve({
        status: res.statusCode, bytes: b,
        contentRange: res.headers['content-range'] || '',
        contentLength: res.headers['content-length'] || ''
      }));
      res.on('error', e => resolve({ status: 'ERR', err: e.message }));
    });
    req.on('error', e => resolve({ status: 'ERR', err: e.message }));
    // safety: never hang forever
    req.setTimeout(25000, () => { try { req.destroy(); } catch (_) {} resolve({ status: 'TIMEOUT' }); });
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

// ---------- format picking (mirrors app.js pickFormat reasonably in node) ----------
function pickVideo(videos) {
  const withIdx = videos.filter(v => v.initRange && v.indexRange);
  if (!withIdx.length) return null;
  // prefer avc1 (widest MSE support), highest height
  const avc = withIdx.filter(v => (v.mimeType || '').includes('avc1')).sort((a, b) => (b.height || 0) - (a.height || 0));
  if (avc.length) return avc[0];
  return withIdx.sort((a, b) => (b.height || 0) - (a.height || 0))[0];
}
function pickAudio(audios) {
  const withIdx = audios.filter(a => a.initRange && a.indexRange);
  if (!withIdx.length) return null;
  const mp4a = withIdx.filter(a => (a.mimeType || '').includes('mp4a')).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  if (mp4a.length) return mp4a[0];
  return withIdx.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
}

// ---------- main ----------
let failures = 0;
let totalAsserted = 0;
const FAILURES = [];

function assert206(label, url, range, result) {
  totalAsserted++;
  const ok = result.status === 206;
  if (!ok) {
    failures++;
    const detail = { label, url, range, status: result.status, contentRange: result.contentRange, err: result.err || result.status };
    FAILURES.push(detail);
    console.log(`    FAIL ${label} -> HTTP ${result.status} range=${range}` + (result.err ? ` (${result.err})` : ''));
  } else {
    console.log(`    PASS ${label} -> 206 range=${range} bytes=${result.bytes}`);
  }
  return ok;
}

async function verifyFormat(kind, fmt) {
  const url = fmt.url;
  const results = { init: null, index: null, segs: [] };

  // a. init range
  const is = +fmt.initRange.start, ie = +fmt.initRange.end;
  const rInit = await proxyRange(url, is, ie);
  results.init = rInit.status;
  assert206(`${kind}-init`, url, `${is}-${ie}`, rInit);

  // b. index range
  const xs = +fmt.indexRange.start, xe = +fmt.indexRange.end;
  const rIdx = await proxyRange(url, xs, xe);
  results.index = rIdx.status;
  assert206(`${kind}-index`, url, `${xs}-${xe}`, rIdx);

  // c. parse sidx to get segment byte ranges
  let segs = [];
  if (rIdx.status === 206) {
    // re-fetch index bytes into a buffer for parsing (we only measured length above)
    segs = await fetchAndParseSidx(url, xs, xe);
  }

  let batches = 0;
  if (segs.length) {
    // simulate app.js loadBatch: up to 20 segments per batch, 3 batches
    for (let batch = 0; batch < 3; batch++) {
      const startIdx = batch * 20;
      if (startIdx >= segs.length) break;
      const idxs = [];
      for (let i = startIdx; i < segs.length && idxs.length < 20; i++) idxs.push(i);
      const first = segs[idxs[0]], last = segs[idxs[idxs.length - 1]];
      const r = await proxyRange(url, first.s, last.e);
      results.segs.push(r.status);
      batches++;
      assert206(`${kind}-segs[batch${batch}]`, url, `${first.s}-${last.e}`, r);
    }
    if (batches === 0) {
      // segments parsed but too few; fetch the first segment anyway
      const r = await proxyRange(url, segs[0].s, segs[0].e);
      results.segs.push(r.status); batches++;
      assert206(`${kind}-segs[0]`, url, `${segs[0].s}-${segs[0].e}`, r);
    }
  } else {
    // fallback: fixed 500KB chunks within contentLength
    const cl = +(fmt.contentLength || 0);
    if (cl > 0) {
      const chunk = 500 * 1024;
      for (let batch = 0; batch < 3; batch++) {
        const s = batch * chunk;
        if (s >= cl) break;
        const e = Math.min(s + chunk - 1, cl - 1);
        const r = await proxyRange(url, s, e);
        results.segs.push(r.status); batches++;
        assert206(`${kind}-segs[chunk${batch}]`, url, `${s}-${e}`, r);
      }
    }
  }
  results.segCount = batches;
  return results;
}

// fetch index range fully and parse sidx
function fetchAndParseSidx(url, xs, xe) {
  return new Promise(resolve => {
    const target = `http://localhost:${PORT}/api/stream?url=${encodeURIComponent(url)}`;
    const range = `bytes=${xs}-${xe}`;
    http.get(target, { headers: { Range: range } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode !== 206) { resolve([]); return; }
        const buf = Buffer.concat(chunks);
        resolve(parseSidx(buf, xs));
      });
      res.on('error', () => resolve([]));
    }).on('error', () => resolve([]));
  });
}

(async () => {
  console.log('============================================================');
  console.log(` E2E PLAYBACK VERIFICATION   (server :${PORT})`);
  console.log(` videos under test: ${VIDEOS.length}`);
  console.log('============================================================\n');

  const summary = [];
  let playerFails = 0;

  for (const vid of VIDEOS) {
    console.log(`\n### video ${vid}`);
    const pr = await apiPlayer(vid);
    if (pr.status !== 200 || !pr.body || !pr.body.videos) {
      console.log(`    /api/player -> HTTP ${pr.status}`, pr.body ? JSON.stringify(pr.body).slice(0, 200) : '');
      playerFails++; failures++; totalAsserted++;
      summary.push({ vid, player: pr.status, vInit: '-', vIndex: '-', vSegs: '-', aInit: '-', aIndex: '-', aSegs: '-', result: 'FAIL(player)', detail: `player HTTP ${pr.status}` });
      continue;
    }
    const body = pr.body;
    console.log(`    title: ${body.title ? body.title.slice(0, 60) : '(none)'} | ${body.videos.length} video / ${body.audios.length} audio formats`);

    const vf = pickVideo(body.videos);
    const af = pickAudio(body.audios);
    if (!vf || !af) {
      console.log(`    no suitable video/audio format (need initRange+indexRange)`);
      failures++; totalAsserted++;
      summary.push({ vid, player: 200, vInit: '-', vIndex: '-', vSegs: '-', aInit: '-', aIndex: '-', aSegs: '-', result: 'FAIL(noformat)' });
      continue;
    }
    console.log(`    video: itag=${vf.itag} ${vf.height}p ${(vf.mimeType || '').split(';')[0]} | audio: itag=${af.itag} ${(af.mimeType || '').split(';')[0]}`);

    const vRes = await verifyFormat('V', vf);
    const aRes = await verifyFormat('A', af);

    const vSegStr = `${vRes.segCount} (${vRes.segs.join(',')})`;
    const aSegStr = `${aRes.segCount} (${aRes.segs.join(',')})`;
    const pass = vRes.init === 206 && vRes.index === 206 && aRes.init === 206 && aRes.index === 206 &&
      vRes.segs.every(s => s === 206) && aRes.segs.every(s => s === 206);
    const result = pass ? 'PASS' : 'FAIL';
    console.log(`    -> ${result} | V-init=${vRes.init} V-index=${vRes.index} V-segs=${vSegStr} | A-init=${aRes.init} A-index=${aRes.index} A-segs=${aSegStr}`);
    summary.push({
      vid, player: 200,
      vInit: vRes.init, vIndex: vRes.index, vSegs: vSegStr,
      aInit: aRes.init, aIndex: aRes.index, aSegs: aSegStr,
      result
    });
  }

  // ---------- per-video table ----------
  console.log('\n============================================================');
  console.log(' PER-VIDEO RESULTS');
  console.log('============================================================');
  console.log('video       | player | V-init | V-index | V-segs            | A-init | A-index | A-segs            | result');
  console.log('------------|--------|--------|---------|-------------------|--------|---------|-------------------|-------');
  for (const s of summary) {
    const cell = (x, w) => String(x).padEnd(w).slice(0, w);
    console.log(
      cell(s.vid, 11) + ' | ' +
      cell(s.player, 6) + ' | ' +
      cell(s.vInit, 6) + ' | ' +
      cell(s.vIndex, 7) + ' | ' +
      cell(s.vSegs, 17) + ' | ' +
      cell(s.aInit, 6) + ' | ' +
      cell(s.aIndex, 7) + ' | ' +
      cell(s.aSegs, 17) + ' | ' +
      s.result
    );
  }

  // ---------- overall ----------
  console.log('\n============================================================');
  console.log(' FAILURES DETAIL (exact failing requests)');
  console.log('============================================================');
  if (FAILURES.length === 0) {
    console.log('  (none)');
  } else {
    for (const f of FAILURES) {
      console.log(`  - ${f.label}`);
      console.log(`      status : ${f.status}`);
      console.log(`      range  : ${f.range}`);
      console.log(`      url    : ${f.url}`);
      console.log(`      cr     : ${f.contentRange || '(n/a)'}`);
    }
  }

  const any403 = FAILURES.some(f => f.status === 403);
  const any416 = FAILURES.some(f => f.status === 416);
  const any502 = FAILURES.some(f => f.status === 502);

  console.log('\n============================================================');
  console.log(' SUMMARY');
  console.log('============================================================');
  console.log(` videos tested        : ${VIDEOS.length}`);
  console.log(` requests asserted    : ${totalAsserted} (incl. player fetches + stream range GETs)`);
  console.log(` 403 (forbidden)      : ${any403 ? 'YES <-- CRITICAL' : 'none'}`);
  console.log(` 416 (range invalid)  : ${any416 ? 'YES' : 'none'}`);
  console.log(` 502 (bad gateway)    : ${any502 ? 'YES' : 'none'}`);
  console.log(` total failures       : ${failures}`);
  const overall = failures === 0;
  console.log(` OVERALL              : ${overall ? 'PASS' : 'FAIL'}`);
  console.log('============================================================');

  process.exit(overall ? 0 : 1);
})().catch(e => { console.error('E2E crashed:', e); process.exit(1); });
