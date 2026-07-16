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

function proxyGet(url, range) {
  return new Promise((resolve) => {
    const target = 'http://localhost:3200/api/stream?url=' + encodeURIComponent(url);
    const req = http.get(target, { headers: { Range: 'bytes=' + range } }, res => {
      let b = 0; res.on('data', c => b += c.length); res.on('end', () => resolve(res.statusCode)); res.on('error', () => resolve('ERR'));
    });
    req.on('error', () => resolve('ERR'));
  });
}

(async () => {
  const ids = ['dQw4w9WgXcQ', 'ed1RJCuNWAo', 'S4G7QEWDIng', 'RGVBl3q6GsU', '4ONfrkskNp4'];
  for (const id of ids) {
    const r = await player(id);
    const sd = r?.streamingData;
    const st = r?.playabilityStatus?.status;
    if (!sd) { console.log(id, 'NO_SD', st); continue; }
    const v = [...(sd.formats || []), ...(sd.adaptiveFormats || [])].find(x => x.url && x.mimeType && x.mimeType.startsWith('video/') && x.initRange);
    const a = (sd.adaptiveFormats || []).concat(sd.formats || []).find(x => x.url && x.mimeType && x.mimeType.startsWith('audio/') && x.initRange);
    const vS = v ? await proxyGet(v.url, v.initRange.start + '-' + v.initRange.end) : 'noV';
    const aS = a ? await proxyGet(a.url, a.initRange.start + '-' + a.initRange.end) : 'noA';
    console.log(id.padEnd(12), 'Vstatus=', vS, 'Astatus=', aS, 'hasN(v)=', (v?.url || '').includes('&n='), 'hasN(a)=', (a?.url || '').includes('&n='));
  }
})();
