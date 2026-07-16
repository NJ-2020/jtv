const https = require('https');
const http = require('http');
const { URL } = require('url');
const { descrambleFormats } = require('../ndescramble');

function get(url, headers) {
  return new Promise((resolve) => {
    const h = headers || { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' };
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
  const m = /ytInitialPlayerResponse\s*=\s*({.+?});/.exec(page.body);
  const json = JSON.parse(m[1]);
  const sd = json?.streamingData;
  const f = [...(sd.formats || []), ...(sd.adaptiveFormats || [])].find(x => x.signatureCipher && x.mimeType && x.mimeType.startsWith('video/') && x.initRange);
  if (!f) { console.log('no signatureCipher video format'); return; }
  const sc = Object.fromEntries(new URLSearchParams(f.signatureCipher.replace(/&amp;/g, '&')));
  console.log('sp =', sc.sp, ' s(len)=', (sc.s || '').length, ' url has n?', (sc.url || '').includes('n='));
  // Build candidate url: base url + &sp=deciphered(s)
  // Use the n-transform on sc.s (treat s as the n token)
  const arr = [{ url: sc.url }];
  await descrambleFormats(id, arr, []);
  // descrambleFormats only transforms an `n` query param in url; our url has none.
  // So instead, manually apply the transform to sc.s:
  const transformFn = await require('../ndescramble').ensureTransform(id);
  let candidate;
  if (transformFn && sc.s) {
    const newN = transformFn(sc.s);
    const u = new URL(sc.url);
    u.searchParams.set(sc.sp, newN);
    candidate = u.toString();
    console.log('built candidate with', sc.sp, '=', (newN || '').slice(0, 12) + '...');
  } else {
    candidate = sc.url + '&' + sc.sp + '=' + sc.s;
    console.log('no transform; using raw s');
  }
  const before = await proxyRange(candidate, 0, 8 * 1024 * 1024);
  console.log('candidate large range ->', before.status, before.len, before.status === 206 ? 'UNTHROTTLED - WORKS' : 'still throttled');
})();
