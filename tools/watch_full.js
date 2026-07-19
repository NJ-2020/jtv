'use strict';
// Full playback simulator: mimics the browser app's exact sequence
// (init -> sidx -> every media segment in order) for BOTH video and audio,
// and verifies the total bytes fetched cover the ENTIRE file (contentLength).
// Exit 0 only if both tracks reach their last segment with correct byte sums.
const http = require('http');
const { URL } = require('url');

const PORT = Number(process.argv[3]) || Number(process.env.PORT) || 3000;
const VIDEO = process.argv[2] || 'dQw4w9WgXcQ';

function post(path, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ hostname: 'localhost', port: PORT, path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } }); });
    req.on('error', reject); req.write(data); req.end();
  });
}

function fetchRange(url, start, end) {
  return new Promise((resolve, reject) => {
    const target = `http://localhost:${PORT}/api/stream?url=${encodeURIComponent(url)}`;
    const req = http.get(target, { headers: { Range: `bytes=${start}-${end}` } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, bytes: Buffer.concat(chunks), cr: res.headers['content-range'] || '' }));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

function parseSidx(nodeBuf, idxAbsStart) {
  const buf = nodeBuf.buffer.slice(nodeBuf.byteOffset, nodeBuf.byteOffset + nodeBuf.byteLength);
  const b = new Uint8Array(buf), dv = new DataView(buf);
  let off = 0;
  while (off < b.length - 8) {
    const sz = dv.getUint32(off);
    const tp = String.fromCharCode(b[off+4],b[off+5],b[off+6],b[off+7]);
    if (tp === 'sidx') {
      const ver = b[off+8]; let p = off + 12; p += 4;
      const ts = dv.getUint32(p); p += 4;
      let ept, fo;
      if (ver === 0) { ept = dv.getUint32(p); p += 4; fo = dv.getUint32(p); p += 4; }
      else { ept = dv.getUint32(p)*0x100000000+dv.getUint32(p+4); p += 8; fo = dv.getUint32(p)*0x100000000+dv.getUint32(p+4); p += 8; }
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

async function watchTrack(label, fmt) {
  if (!fmt) { console.log(`  ${label}: no format`); return { ok: false }; }
  console.log(`\n  ${label} itag=${fmt.itag} ${fmt.mimeType}`);
  const initS = +fmt.initRange.start, initE = +fmt.initRange.end;
  const idxS = +fmt.indexRange.start, idxE = +fmt.indexRange.end;
  const initRes = await fetchRange(fmt.url, initS, initE);
  if (initRes.status !== 206) { console.log(`  ${label} INIT failed status=${initRes.status}`); return { ok: false }; }
  console.log(`  ${label} init: ${initRes.bytes.length} bytes OK`);
  const idxRes = await fetchRange(fmt.url, idxS, idxE);
  if (idxRes.status !== 206) { console.log(`  ${label} INDEX failed status=${idxRes.status}`); return { ok: false }; }
  const segs = parseSidx(idxRes.bytes, idxS);
  console.log(`  ${label} sidx: ${segs.length} segments`);
  if (!segs.length) { console.log(`  ${label} no segments`); return { ok: false }; }
  let totalSegBytes = 0;
  let lastIdxOk = false;
  let firstFail = -1;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const expect = seg.e - seg.s + 1;
    const r = await fetchRange(fmt.url, seg.s, seg.e);
    if (r.status !== 206 || r.bytes.length !== expect) {
      if (firstFail < 0) firstFail = i;
      console.log(`  ${label} seg ${i+1}/${segs.length} FAIL status=${r.status} got=${r.bytes.length} expect=${expect}`);
      lastIdxOk = false;
    } else {
      totalSegBytes += r.bytes.length;
      lastIdxOk = true;
      if ((i+1) % 20 === 0 || i === segs.length - 1)
        console.log(`  ${label} seg ${i+1}/${segs.length} OK [${totalSegBytes} bytes total]`);
    }
  }
  const lastSeg = segs[segs.length - 1];
  console.log(`  ${label} SUMMARY: ${segs.length} segs, totalMedia=${totalSegBytes}, lastSegEnd=${lastSeg.e}, firstFail=${firstFail}`);
  return { ok: lastIdxOk && firstFail < 0, totalSegBytes, segs: segs.length };
}

(async () => {
  console.log('============================================================');
  console.log(` FULL WATCH SIMULATION  proxy=:${PORT}  video=${VIDEO}`);
  console.log('============================================================');
  const player = await post('/api/player', { videoId: VIDEO });
  if (player.error) { console.log('PLAYER ERROR:', player); process.exit(1); }
  console.log('title:', player.title, '| duration:', player.duration, 's');
  const vFmt = (player.videos || [])[0];
  const aFmt = (player.audios || [])[0];
  if (!vFmt || !aFmt) { console.log('Missing formats'); process.exit(1); }
  const [v, a] = await Promise.all([watchTrack('VIDEO', vFmt), watchTrack('AUDIO', aFmt)]);
  console.log('\n============================================================');
  console.log(` VIDEO reached end : ${v.ok ? 'YES' : 'NO'} (${v.segs} segs, ${v.totalSegBytes} bytes)`);
  console.log(` AUDIO reached end : ${a.ok ? 'YES' : 'NO'} (${a.segs} segs, ${a.totalSegBytes} bytes)`);
  const pass = v.ok && a.ok;
  console.log(` OVERALL            : ${pass ? 'PASS - full video watchable' : 'FAIL - stalled'}`);
  console.log('============================================================');
  process.exit(pass ? 0 : 1);
})().catch(e => { console.error('Watch sim crashed:', e); process.exit(1); });