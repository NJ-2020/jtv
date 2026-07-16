const https = require('https');
const http = require('http');
const { descrambleFormats } = require('../ndescramble');

function get(url, headers) {
  return new Promise((resolve) => {
    const h = headers || { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36' };
    const req = https.get(url, { headers: h }, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ status: res.statusCode, body: d })); res.on('error', () => resolve({ status: 'ERR' }));
    });
    req.on('error', () => resolve({ status: 'ERR' }));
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
  const id = 'ed1RJCuNWAo';
  const page = await get('https://www.youtube.com/watch?v=' + id);
  console.log('watch page status', page.status, 'len', page.body.length);
  const m = /ytInitialPlayerResponse\s*=\s*({.+?});/.exec(page.body) || /"player_response":"(.+?)"}/.exec(page.body);
  if (!m) { console.log('NO ytInitialPlayerResponse'); return; }
  let json;
  try { json = JSON.parse(m[1]); } catch (e) { console.log('parse fail', e.message); return; }
  const sd = json?.streamingData;
  console.log('hasStreamingData', !!sd, 'playable', json?.playabilityStatus?.status);
  if (!sd) { console.log('NO SD'); return; }
  const f = [...(sd.formats || []), ...(sd.adaptiveFormats || [])].find(x => x.url && (x.url.includes('&n=') || x.url.includes('?n=')) && x.mimeType && x.mimeType.startsWith('video/') && x.initRange);
  console.log('found n-bearing video format:', !!f, 'hasN=', !!(f && (f.url.includes('&n=') || f.url.includes('?n='))));
  if (!f) {
    const any = [...(sd.formats || []), ...(sd.adaptiveFormats || [])].find(x => x.url);
    console.log('any url hasN=', any ? (any.url.includes('&n=') || any.url.includes('?n=')) : 'no url', 'urlCount=', (sd.formats||[]).length + (sd.adaptiveFormats||[]).length);
    return;
  }
  const before = await proxyRange(f.url, 0, 8 * 1024 * 1024);
  const arr = [{ url: f.url, mimeType: f.mimeType, itag: f.itag }];
  await descrambleFormats(id, arr, []);
  const after = await proxyRange(arr[0].url, 0, 8 * 1024 * 1024);
  console.log('BEFORE descramble large range ->', before.status, before.len);
  console.log('AFTER  descramble large range ->', after.status, after.len, after.status === 206 ? 'UNTHROTTLED - FIX WORKS' : 'still throttled');
})();
