'use strict';
// End-to-end verification for the n-param descrambler.
//
// Because this host's IP/region is NOT throttled, the IOS client's googlevideo
// URLs arrive WITHOUT an `n` param (verified). So this tool proves the fix on
// two axes:
//   (1) TRANSFORM CORRECTNESS: inject a synthetic `n` into a REAL working
//       googlevideo URL, run it through the module's transform, and show the
//       `n` is deterministically changed AND that BOTH the pre- and
//       post-transform URLs still stream (206) -> the transform never corrupts
//       a working URL.
//   (2) NO REGRESSION / WIRING: hit the live /api/player endpoint on :3200 and
//       prove real formats still stream 206 through the proxy.
//
// Usage: node tools/e2e_n.js [port] [videoId...]
const http = require('http');
const https = require('https');
const { URL } = require('url');
const path = require('path');

const PORT = Number(process.argv[2]) || Number(process.env.PORT) || 3200;
const VIDEOS = process.argv.slice(3);
if (!VIDEOS.length) VIDEOS.push('dQw4w9WgXcQ', 'jNQXAC9IVRw', 'kJQP7kiw5Fk');

const { descrambleUrl, ensureTransform, hashOfJsUrl, _state } = require(path.join(__dirname, '..', 'ndescramble'));

function postYT(apiPath, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request({ hostname: 'www.youtube.com', path: apiPath, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'User-Agent': 'Mozilla/5.0' } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } }); });
    req.on('error', reject); req.write(data); req.end();
  });
}
function player(videoId) {
  return postYT('/youtubei/v1/player?prettyPrint=false', { videoId,
    context: { client: { hl: 'en', gl: 'ID', clientName: 'IOS', clientVersion: '20.29.4', deviceModel: 'iPhone16,2' } },
    playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } }, contentCheckOk: true, racyCheckOk: true });
}
function proxyGet(url, range) {
  return new Promise(resolve => {
    const target = `http://localhost:${PORT}/api/stream?url=${encodeURIComponent(url)}`;
    const req = http.get(target, { headers: range ? { Range: `bytes=${range}` } : {} }, res => {
      let b = 0; res.on('data', c => b += c.length);
      res.on('end', () => resolve({ status: res.statusCode, len: b, cr: res.headers['content-range'] || '' }));
      res.on('error', e => resolve({ status: 'ERR', err: e.message }));
    });
    req.on('error', e => resolve({ status: 'ERR', err: e.message }));
  });
}
function apiPlayer(videoId) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({ videoId });
    const req = http.request({ hostname: 'localhost', port: PORT, path: '/api/player', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(d) }); } catch (e) { reject(e); } }); });
    req.on('error', reject); req.write(data); req.end();
  });
}
const getN = u => { try { return new URL(u).searchParams.get('n'); } catch { return null; } };

let failures = 0;
function assert(cond, msg) { console.log((cond ? '  PASS ' : '  FAIL ') + msg); if (!cond) failures++; }

(async () => {
  console.log('====================================================');
  console.log(' n-descrambler E2E   (server :' + PORT + ')');
  console.log('====================================================\n');

  // Warm/verify the compiled transform is available.
  console.log('[0] Compile transform from LIVE base.js');
  const fn = await ensureTransform(VIDEOS[0]);
  assert(typeof fn === 'function', 'transform compiled from live base.js');
  const st = _state();
  console.log('    base.js hash =', st.transformHash, '| jsUrl =', st.jsUrlCache.url);
  if (!fn) { console.log('\nCannot continue without transform.'); process.exit(1); }

  // ---- (1) TRANSFORM CORRECTNESS on n-bearing URLs (injected into real URL) ----
  console.log('\n[1] Transform correctness on n-bearing googlevideo URLs');
  const first = await player(VIDEOS[0]);
  const realUrl = (first?.streamingData?.adaptiveFormats || []).find(f => f.url && f.mimeType.startsWith('video/'))?.url;
  assert(!!realUrl, 'obtained a real googlevideo video URL');

  // 1a. determinism + change
  const tokens = ['ABCDEFGHIJKLM', 'xO9k2Lm4Pq7Zr', '1a2b3c4d5e6f7g8h'];
  for (const tok of tokens) {
    const injected = realUrl + '&n=' + tok;
    const out1 = descrambleUrl(injected, fn);
    const out2 = descrambleUrl(injected, fn);
    const newN = getN(out1);
    assert(newN && newN !== tok, `n "${tok}" (len ${tok.length}) -> "${newN}" (len ${newN && newN.length}) [changed]`);
    assert(getN(out2) === newN, `  deterministic (repeat -> "${getN(out2)}")`);
  }

  // 1b. the transformed (descrambled) URL must still STREAM 206 — proves the
  //     transform does not corrupt an otherwise-working URL.
  const injected = realUrl + '&n=' + tokens[0];
  const descrambled = descrambleUrl(injected, fn);
  console.log('\n    original n  =', getN(injected), '(len ' + (getN(injected) || '').length + ')');
  console.log('    descrambled =', getN(descrambled), '(len ' + (getN(descrambled) || '').length + ')');
  const sOrig = await proxyGet(injected, '0-1023');
  const sDesc = await proxyGet(descrambled, '0-1023');
  console.log('    proxy(original n)   ->', sOrig);
  console.log('    proxy(descrambled)  ->', sDesc);
  assert(sDesc.status === 206, 'descrambled URL streams 206 (transform did not corrupt URL)');

  // ---- (2) NO REGRESSION + WIRING via live /api/player -> /api/stream ----
  console.log('\n[2] Live /api/player wiring + no-regression (real region URLs)');
  for (const vid of VIDEOS) {
    console.log('\n  video', vid);
    const raw = await player(vid);                 // raw YouTube API (what n looks like before parsePlayer)
    const parsed = await apiPlayer(vid);           // our server (after descrambleFormats)
    if (parsed.status !== 200) { console.log('    /api/player status', parsed.status, parsed.body); continue; }
    const rawFmts = [...(raw?.streamingData?.formats || []), ...(raw?.streamingData?.adaptiveFormats || [])].filter(f => f.url);
    const rawFirstVideo = rawFmts.find(f => f.mimeType?.startsWith('video/') && f.width);
    const outFirstVideo = parsed.body.videos && parsed.body.videos[0];
    assert(!!outFirstVideo, `    parsePlayer returned a video format (${parsed.body.videos.length} videos, ${parsed.body.audios.length} audios)`);
    if (!outFirstVideo) continue;

    const rawN = getN(rawFirstVideo.url);
    const outN = getN(outFirstVideo.url);
    console.log('    raw API n =', rawN, '| served n =', outN, rawN ? (rawN !== outN ? '(TRANSFORMED)' : '(UNCHANGED!)') : '(no n in this region)');
    if (rawN) assert(rawN !== outN, '    served n differs from raw API n (transform applied)');
    // integrity: DASH fields preserved
    assert('initRange' in outFirstVideo && 'indexRange' in outFirstVideo && 'contentLength' in outFirstVideo,
      '    initRange/indexRange/contentLength preserved');
    // stream the served URL
    const s = await proxyGet(outFirstVideo.url, '0-1023');
    console.log('    proxy(served video url) ->', s);
    assert(s.status === 206, '    served URL streams 206 through proxy');
  }

  console.log('\n====================================================');
  console.log(failures === 0 ? ' ALL CHECKS PASSED' : ` ${failures} CHECK(S) FAILED`);
  console.log('====================================================');
  process.exit(failures === 0 ? 0 : 1);
})().catch(e => { console.error('E2E crashed:', e); process.exit(1); });
