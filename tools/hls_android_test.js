const https = require('https');

function postYT(apiPath, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request({ hostname: 'www.youtube.com', path: apiPath, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } }); });
    req.on('error', reject); req.write(data); req.end();
  });
}
function player(videoId, client) {
  const ctx = client === 'ANDROID'
    ? { hl: 'en', gl: 'ID', clientName: 'ANDROID', clientVersion: '20.02.38', androidSdkVersion: 31, osVersion: '12', deviceModel: 'Pixel 6', userAgent: 'com.google.android.youtube/20.02.38 (Linux; U; Android 12) gzip' }
    : { hl: 'en', gl: 'ID', clientName: 'IOS', clientVersion: '20.29.4', deviceModel: 'iPhone16,2' };
  return postYT('/youtubei/v1/player?prettyPrint=false', { videoId, context: { client: ctx }, contentCheckOk: true, racyCheckOk: true });
}
function get(url, headers) {
  return new Promise((resolve) => {
    const h = headers || { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' };
    const req = https.get(url, { headers: h }, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ status: res.statusCode, body: d })); res.on('error', () => resolve({ status: 'ERR' }));
    });
    req.on('error', () => resolve({ status: 'ERR' }));
  });
}
(async () => {
  const id = 'ed1RJCuNWAo';
  for (const client of ['ANDROID', 'IOS']) {
    const r = await player(id, client);
    const hls = r?.streamingData?.hlsManifestUrl;
    console.log(client, 'hlsManifestUrl:', !!hls);
    if (!hls) continue;
    const m = await get(hls);
    console.log('  manifest status', m.status, 'len', m.body.length);
    const lines = m.body.split('\n').map(s => s.trim()).filter(Boolean);
    let media = hls;
    for (const l of lines) if (l.endsWith('.m3u8')) media = new URL(l, hls).toString();
    const m2 = await get(media);
    const lines2 = m2.body.split('\n').map(s => s.trim()).filter(Boolean);
    const seg = lines2.find(l => l.endsWith('.ts') || l.endsWith('.m4s'));
    if (!seg) { console.log('  no segment'); console.log(m2.body.slice(0, 300)); continue; }
    const segUrl = new URL(seg, media).toString();
    const s1 = await get(segUrl);
    console.log('  segment status', s1.status, 'len', (s1.body || '').length);
    const s2 = await get(segUrl, { 'User-Agent': 'Mozilla/5.0', 'Range': 'bytes=0-8000000' });
    console.log('  segment LARGE range status', s2.status, 'len', (s2.body || '').length);
  }
})();
