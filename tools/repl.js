const https = require('https');

function postYT(apiPath, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request({
      hostname: 'www.youtube.com', path: apiPath, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' }
    }, res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } }); });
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

const agent = new https.Agent({ keepAlive: true, maxSockets: 6, maxFreeSockets: 0 });

function fetchWith(url, headers, range, useAgent) {
  return new Promise((resolve) => {
    const opts = { headers: { ...headers } };
    if (range) opts.headers['Range'] = range;
    if (useAgent) opts.agent = agent;
    const req = https.get(url, opts, res => {
      let b = 0; res.on('data', c => b += c.length);
      res.on('end', () => resolve({ status: res.statusCode, len: b }));
      res.on('error', e => resolve({ status: 'ERR', err: e.message }));
    });
    req.on('error', e => resolve({ status: 'ERR', err: e.message }));
  });
}

(async () => {
  const r = await player('dQw4w9WgXcQ');
  const f = [...(r.streamingData.formats || []), ...(r.streamingData.adaptiveFormats || [])].find(x => x.url && x.mimeType && x.mimeType.startsWith('video/'));
  console.log('FULL URL:\n' + f.url + '\n');
  console.log('has range= param:', /[?&]range=/.test(f.url));
  console.log('has clen= param:', /[?&]clen=/.test(f.url));
  const H = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36', 'Accept': '*/*', 'Origin': 'https://www.youtube.com/', 'Referer': 'https://www.youtube.com/' };
  console.log('no agent, Range 0-1023 :', await fetchWith(f.url, H, 'bytes=0-1023', false));
  console.log('WITH agent, Range 0-1023:', await fetchWith(f.url, H, 'bytes=0-1023', true));
  console.log('WITH agent, NO range   :', await fetchWith(f.url, H, null, true));
  console.log('no agent, NO range      :', await fetchWith(f.url, H, null, false));
})();
