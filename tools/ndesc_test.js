const https = require('https');
const http = require('http');
const { descrambleFormats } = require('../ndescramble');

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
  const map = {
    ANDROID: { hl: 'en', gl: 'ID', clientName: 'ANDROID', clientVersion: '20.02.38', androidSdkVersion: 31, osVersion: '12', deviceModel: 'Pixel 6', userAgent: 'com.google.android.youtube/20.02.38 (Linux; U; Android 12) gzip' },
    ANDROID_VR: { hl: 'en', gl: 'ID', clientName: 'ANDROID_VR', clientVersion: '1.56.17', deviceModel: 'Quest 2', osVersion: '11' },
    TVHTML5: { hl: 'en', gl: 'ID', clientName: 'TVHTML5', clientVersion: '7.20250101', tvAppVersion: '7.20250101' },
    WEB: { hl: 'en', gl: 'ID', clientName: 'WEB', clientVersion: '2.20260606.02.00' }
  };
  return postYT('/youtubei/v1/player?prettyPrint=false', { videoId, context: { client: map[client] }, contentCheckOk: true, racyCheckOk: true });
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
  const id = 'ed1RJCuNWAo';
  for (const client of ['ANDROID_VR', 'TVHTML5', 'WEB', 'ANDROID']) {
    try {
      const r = await player(id, client);
      const sd = r?.streamingData;
      const st = r?.playabilityStatus?.status;
      if (!sd) { console.log(client, 'NO_SD', st); continue; }
      const f = [...(sd.formats || []), ...(sd.adaptiveFormats || [])].find(x => x.url && (x.url.includes('&n=') || x.url.includes('?n=')));
      console.log(client, 'playable=', st, 'hasN=', !!f);
      if (!f) continue;
      const before = await proxyRange(f.url, 0, 8 * 1024 * 1024);
      const arr = [{ url: f.url, mimeType: f.mimeType, itag: f.itag }];
      await descrambleFormats(id, arr, []);
      const after = await proxyRange(arr[0].url, 0, 8 * 1024 * 1024);
      console.log('   BEFORE descramble large range ->', before.status, ' len', before.len);
      console.log('   AFTER  descramble large range ->', after.status, ' len', after.len);
    } catch (e) { console.log(client, 'ERR', e.message); }
  }
})();
