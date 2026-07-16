const https = require('https');
const http = require('http');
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
function postYT(apiPath, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request({ hostname: 'www.youtube.com', path: apiPath, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } }); });
    req.on('error', reject); req.write(data); req.end();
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
  const m = /"visitorData":"([^"]+)"/.exec(page.body);
  const visitorData = m ? m[1] : null;
  console.log('visitorData found:', !!visitorData, visitorData ? visitorData.slice(0, 20) + '...' : '');
  if (!visitorData) { console.log('NO visitorData'); return; }

  const r = await postYT('/youtubei/v1/player?prettyPrint=false', {
    videoId: id,
    context: { client: { hl: 'en', gl: 'ID', clientName: 'WEB', clientVersion: '2.20260606.02.00', visitorData } },
    contentCheckOk: true, racyCheckOk: true
  });
  const sd = r?.streamingData;
  const st = r?.playabilityStatus?.status;
  console.log('WEB+visitorData playable=', st, 'hasStreamingData=', !!sd);
  if (!sd) { console.log('NO SD'); return; }
  const f = [...(sd.formats || []), ...(sd.adaptiveFormats || [])].find(x => x.url && (x.url.includes('&n=') || x.url.includes('?n=')) && x.mimeType && x.mimeType.startsWith('video/') && x.initRange);
  console.log('found n-bearing video format:', !!f, 'hasN=', !!(f && (f.url.includes('&n=') || f.url.includes('?n='))));
  if (!f) {
    const any = [...(sd.formats || []), ...(sd.adaptiveFormats || [])].find(x => x.url);
    console.log('first url hasN=', any ? (any.url.includes('&n=') || any.url.includes('?n=')) : 'no url');
    return;
  }
  const before = await proxyRange(f.url, 0, 8 * 1024 * 1024);
  const arr = [{ url: f.url, mimeType: f.mimeType, itag: f.itag }];
  await descrambleFormats(id, arr, []);
  const after = await proxyRange(arr[0].url, 0, 8 * 1024 * 1024);
  console.log('BEFORE descramble large range ->', before.status, before.len);
  console.log('AFTER  descramble large range ->', after.status, after.len);
})();
