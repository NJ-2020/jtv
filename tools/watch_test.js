const https = require('https');
const http = require('http');
const { descrambleFormats } = require('../ndescramble');

function get(url, headers) {
  return new Promise((resolve, reject) => {
    const h = headers || { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36', 'Accept-Language': 'en-US,en;q=0.9' };
    const req = https.get(url, { headers: h }, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ status: res.statusCode, body: d, headers: res.headers })); res.on('error', reject);
    });
    req.on('error', reject);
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
  const m = /ytInitialPlayerResponse\s*=\s*(\{[\s\S]*?\});\s*<\/script>/.exec(page.body)
    || /"ytInitialPlayerResponse"\s*:\s*(\{[\s\S]*?\})\s*\n/.exec(page.body);
  if (!m) { console.log('NO ytInitialPlayerResponse'); console.log(page.body.slice(0, 300)); return; }
  let ypr;
  try { ypr = JSON.parse(m[1]); } catch (e) { console.log('parse fail', e.message); return; }
  const sd = ypr?.streamingData;
  const st = ypr?.playabilityStatus?.status;
  console.log('playability', st, 'hasSD', !!sd);
  if (!sd) { console.log('NO streamingData'); return; }
  const all = [...(sd.formats || []), ...(sd.adaptiveFormats || [])];
  const withN = all.filter(f => f.url && (f.url.includes('&n=') || f.url.includes('?n=')));
  console.log('total formats', all.length, 'with n=', withN.length);
  if (!withN.length) { console.log('NO n-bearing formats on watch page'); return; }
  const f = withN.find(x => x.mimeType && x.mimeType.startsWith('video/')) || withN[0];
  console.log('chosen itag', f.itag, 'mime', (f.mimeType || '').slice(0, 20));
  const before = await proxyRange(f.url, 0, 8 * 1024 * 1024);
  const arr = [{ url: f.url, mimeType: f.mimeType, itag: f.itag }];
  await descrambleFormats(id, arr, []);
  const after = await proxyRange(arr[0].url, 0, 8 * 1024 * 1024);
  console.log('BEFORE descramble large range ->', before.status, 'len', before.len);
  console.log('AFTER  descramble large range ->', after.status, 'len', after.len);
})();
