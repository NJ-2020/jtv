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

function player(videoId) {
  return postYT('/youtubei/v1/player?prettyPrint=false', {
    videoId,
    context: { client: { hl: 'en', gl: 'ID', clientName: 'IOS', clientVersion: '20.29.4', deviceModel: 'iPhone16,2' } },
    playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
    contentCheckOk: true, racyCheckOk: true
  });
}

function fetchStatus(url, range) {
  return new Promise((resolve) => {
    const H = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36', 'Accept': '*/*', 'Referer': 'https://www.youtube.com/' };
    const opts = { headers: { ...H } };
    if (range) opts.headers['Range'] = 'bytes=' + range;
    const req = https.get(url, opts, res => { let b = 0; res.on('data', c => b += c.length); res.on('end', () => resolve(res.statusCode)); res.on('error', () => resolve('ERR')); });
    req.on('error', () => resolve('ERR'));
  });
}

(async () => {
  const r = await player(process.argv[2] || 'dQw4w9WgXcQ');
  const sd = r?.streamingData;
  const f = [...(sd.formats || []), ...(sd.adaptiveFormats || [])].find(x => x.url && x.mimeType && x.mimeType.startsWith('video/') && x.initRange);
  console.log('itag', f.itag, 'initRange', f.initRange.start + '-' + f.initRange.end, 'clen', f.contentLength);
  let codes = {};
  const s0 = await fetchStatus(f.url, f.initRange.start + '-' + f.initRange.end);
  codes[s0] = (codes[s0] || 0) + 1; console.log('init', s0);
  const start = +f.initRange.end + 1, total = +f.contentLength;
  for (let i = 0; i < 40; i++) {
    const a = start + i * 500000, b = Math.min(a + 499999, total - 1);
    const st = await fetchStatus(f.url, a + '-' + b);
    codes[st] = (codes[st] || 0) + 1;
    if (i < 6 || st !== 206) console.log('seg#' + i, a + '-' + b, '->', st);
  }
  console.log('STATUS COUNTS:', codes);
})();
