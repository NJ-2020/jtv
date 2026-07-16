const https = require('https');

function getText(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' } }, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve(d)); res.on('error', reject);
    });
    req.on('error', reject);
  });
}

(async () => {
  const vid = 'ed1RJCuNWAo';
  const page = await getText('https://www.youtube.com/watch?v=' + vid);
  let m = /"jsUrl":"([^"]+base\.js)"/.exec(page) || /"js":"([^"]+base\.js)"/.exec(page);
  let js = m[1].replace(/\\u0026/g, '&').replace(/\\\//g, '/');
  if (js.startsWith('//')) js = 'https:' + js; else if (js.startsWith('/')) js = 'https://www.youtube.com' + js;
  console.log('JS:', js);
  const src = await getText(js);
  console.log('base.js len', src.length);
  // find where signatureCipher is consumed
  const idx = src.search(/signatureCipher/);
  console.log('signatureCipher idx', idx);
  if (idx > 0) console.log('--- around signatureCipher ---\n' + src.slice(idx - 200, idx + 200));
  // find functions that look like ciphers: take(a){a=a.split("")  (legacy s) OR the n WM class
  const idxS = src.search(/function\(a\)\{a=a\.split\(""\)/);
  console.log('legacy split-fn idx', idxS);
  if (idxS > 0) console.log('--- legacy split-fn ---\n' + src.slice(idxS - 100, idxS + 500));
  // find the "sp" usage / decipher call: often `var sp=` or `.get(` patterns
  const idxSp = src.search(/\.get\(["']?sp["']?\)/);
  console.log('sp getter idx', idxSp);
  if (idxSp > 0) console.log('--- around sp getter ---\n' + src.slice(idxSp - 300, idxSp + 100));
})();
