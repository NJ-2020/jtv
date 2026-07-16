const https = require('https');
const http = require('http');

function postYT(apiPath, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request({ hostname: 'www.youtube.com', path: apiPath, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } }); });
    req.on('error', reject); req.write(data); req.end();
  });
}
function player(videoId) {
  return postYT('/youtubei/v1/player?prettyPrint=false', {
    videoId,
    context: { client: { hl: 'en', gl: 'ID', clientName: 'IOS', clientVersion: '20.29.4', deviceModel: 'iPhone16,2' } },
    playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
    contentCheckOk: true, racyCheckOk: true
  });
}
function proxyRange(url, start, end) {
  return new Promise((resolve) => {
    const target = 'http://localhost:3200/api/stream?url=' + encodeURIComponent(url);
    const req = http.get(target, { headers: { Range: 'bytes=' + start + '-' + end } }, res => {
      let b = 0; res.on('data', c => b += c.length); res.on('end', () => resolve({ status: res.statusCode, len: b })); res.on('error', () => resolve({ status: 'ERR' }));
    });
    req.on('error', () => resolve({ status: 'ERR' }));
  });
}
(async () => {
  const r = await player('ed1RJCuNWAo');
  const f = [...(r.streamingData.formats || []), ...(r.streamingData.adaptiveFormats || [])]
    .find(x => x.url && x.mimeType && x.mimeType.startsWith('video/') && x.initRange && x.itag === 137)
    || [...(r.streamingData.formats || []), ...(r.streamingData.adaptiveFormats || [])].find(x => x.url && x.mimeType && x.mimeType.startsWith('video/') && x.initRange);
  const url = f.url;
  const start = 9930, end = 7044118;
  console.log('TEST A: single big range', start + '-' + end);
  console.log('  ->', await proxyRange(url, start, end));
  const CHUNK = 1024 * 1024;
  console.log('TEST B: same range in 1MB chunks');
  let pos = start, fails = 0, total = 0;
  while (pos <= end) {
    const e = Math.min(pos + CHUNK - 1, end);
    const res = await proxyRange(url, pos, e);
    total++;
    if (res.status !== 206) { fails++; console.log('  chunk', pos + '-' + e, '->', res.status); }
    pos = e + 1;
  }
  console.log('  chunks:', total, 'fails:', fails, fails === 0 ? 'ALL 206 (chunking fixes 403)' : 'STILL FAILING');
})();
