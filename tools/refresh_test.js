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
function videoUrl(r) {
  const sd = r?.streamingData;
  return [...(sd.formats || []), ...(sd.adaptiveFormats || [])].find(x => x.url && x.mimeType && x.mimeType.startsWith('video/') && x.initRange);
}
(async () => {
  const id = 'ed1RJCuNWAo';
  const r1 = await player(id);
  const u1 = videoUrl(r1).url;
  console.log('call#1 large range 0-8MB ->', (await proxyRange(u1, 0, 8 * 1024 * 1024)).status);
  const r2 = await player(id);
  const u2 = videoUrl(r2).url;
  console.log('call#2 (fresh) large range 0-8MB ->', (await proxyRange(u2, 0, 8 * 1024 * 1024)).status);
  const r3 = await player(id);
  const u3 = videoUrl(r3).url;
  console.log('call#3 (fresh) large range 0-8MB ->', (await proxyRange(u3, 0, 8 * 1024 * 1024)).status);
  console.log('u1===u2 ?', u1 === u2, ' u2===u3 ?', u2 === u3);
})();
