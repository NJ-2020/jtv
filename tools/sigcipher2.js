const https = require('https');
const http = require('http');
const { URL } = require('url');
const { descrambleFormats, ensureTransform } = require('../ndescramble');

function get(url, headers) {
  return new Promise((resolve) => {
    const h = headers || { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' };
    const req = https.get(url, { headers: h }, res => { let d = ''; res.on('data', c => d += c); res.on('end', () => resolve(d)); res.on('error', () => resolve('')); });
    req.on('error', () => resolve(''));
  });
}
function extractYTPR(html) {
  const i = html.indexOf('ytInitialPlayerResponse');
  if (i < 0) return null;
  const j = html.indexOf('{', i);
  if (j < 0) return null;
  let depth = 0, k = j;
  for (; k < html.length; k++) { if (html[k] === '{') depth++; else if (html[k] === '}') { depth--; if (depth === 0) break; } }
  return html.slice(j, k + 1);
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
  const json = JSON.parse(extractYTPR(page));
  const sd = json?.streamingData;
  const all = [...(sd.formats || []), ...(sd.adaptiveFormats || [])];
  const f = all.find(x => x.signatureCipher && x.mimeType && x.mimeType.startsWith('video/') && x.initRange)
    || all.find(x => x.signatureCipher && x.mimeType && x.mimeType.startsWith('video/'))
    || all.find(x => x.signatureCipher);
  if (!f) { console.log('no signatureCipher format found; keys of first:', Object.keys(all[0] || {})); return; }
  const sc = Object.fromEntries(new URLSearchParams(f.signatureCipher.replace(/&amp;/g, '&')));
  console.log('sp =', sc.sp, 'sLen =', (sc.s || '').length, 'baseUrlHasN =', (sc.url || '').includes('n='));
  const transformFn = await ensureTransform(id);
  if (!transformFn || !sc.s) { console.log('no transform or no s'); return; }
  const newN = transformFn(sc.s);
  const u = new URL(sc.url);
  u.searchParams.set(sc.sp, newN);
  const candidate = u.toString();
  const res = await proxyRange(candidate, 0, 8 * 1024 * 1024);
  console.log('DESCIPHERED signatureCipher large range ->', res.status, res.len, res.status === 206 ? 'UNTHROTTLED - FIX WORKS' : 'still throttled');
})();
