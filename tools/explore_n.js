const https = require('https');

function get(url, headers) {
  return new Promise((resolve, reject) => {
    const h = headers || { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' };
    const req = https.get(url, { headers: h }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => resolve({ status: res.statusCode, body: d, headers: res.headers }));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

(async () => {
  const vid = process.argv[2] || 'dQw4w9WgXcQ';
  const page = await get('https://www.youtube.com/watch?v=' + vid);
  console.log('watch page status', page.status, 'len', page.body.length);
  let m = /"jsUrl":"([^"]+base\.js)"/.exec(page.body) || /"js":"([^"]+base\.js)"/.exec(page.body);
  if (!m) { console.log('NO jsUrl found'); console.log(page.body.slice(0, 300)); return; }
  let jsPath = m[1].replace(/\\u0026/g, '&').replace(/\\\//g, '/');
  if (jsPath.startsWith('//')) jsPath = 'https:' + jsPath;
  if (jsPath.startsWith('/')) jsPath = 'https://www.youtube.com' + jsPath;
  console.log('JS URL:', jsPath);
  const js = await get(jsPath);
  console.log('base.js status', js.status, 'len', js.body.length);
  const body = js.body;
  const idx = body.search(/\.get\("n"\)/);
  console.log('get("n") index:', idx);
  if (idx > 0) console.log('--- around get("n") ---\n' + body.slice(idx - 300, idx + 300));
  const idx2 = body.search(/function\(a\)\{a=a\.split\(""\)/);
  console.log('split-transform index:', idx2);
  if (idx2 > 0) console.log('--- transform candidate ---\n' + body.slice(idx2 - 50, idx2 + 400));
})();
