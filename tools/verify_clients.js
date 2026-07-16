// Direct per-client evidence: for each PLAYER_CLIENTS context (mirrors
// server.js), fetch a real video's first adaptive VIDEO format and proxy its
// initRange through the server. Reports 206 (usable) / 403 / 416 / other.
const https = require('https');
const http = require('http');
const PORT = process.env.PORT || 3300;

const PLAYER_CLIENTS = [
  { name: 'IOS', client: { hl: 'en', gl: 'ID', clientName: 'IOS', clientVersion: '20.29.4', deviceModel: 'iPhone16,2' } },
  { name: 'ANDROID', client: { hl: 'en', gl: 'ID', clientName: 'ANDROID', clientVersion: '20.02.38', androidSdkVersion: 31, osVersion: '12', deviceModel: 'Pixel 6', userAgent: 'com.google.android.youtube/20.02.38 (Linux; U; Android 12) gzip' } },
  { name: 'TVHTML5', client: { hl: 'en', gl: 'ID', clientName: 'TVHTML5', clientVersion: '7.20250101', tvAppVersion: '7.20250101' } },
  { name: 'WEB', client: { hl: 'en', gl: 'ID', clientName: 'WEB', clientVersion: '2.20260606.02.00' } }
];

function postYT(path, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request({ hostname: 'www.youtube.com', path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' } },
      res => { let d=''; res.on('data',c=>d+=c); res.on('end',()=>{try{resolve(JSON.parse(d));}catch(e){reject(e);}}); });
    req.on('error', reject); req.write(data); req.end();
  });
}
function getVisitorData(client) {
  return postYT('/youtubei/v1/visitor?prettyPrint=false', { context: { client } })
    .then(r => r?.responseContext?.visitorData || r?.visitorData || null).catch(() => null);
}
function proxyStatus(url, range) {
  return new Promise((resolve) => {
    const target = 'http://localhost:' + PORT + '/api/stream?url=' + encodeURIComponent(url);
    const req = http.get(target, { headers: { Range: 'bytes=' + range } }, res => {
      let b=0; res.on('data',c=>b+=c.length); res.on('end',()=>resolve(res.statusCode)); res.on('error',()=>resolve('ERR'));
    });
    req.on('error',()=>resolve('ERR'));
  });
}

(async () => {
  const vid = process.argv[2] || 'dQw4w9WgXcQ';
  console.log('video=', vid, ' proxied via :' + PORT + '/api/stream (initRange)\n');
  for (const entry of PLAYER_CLIENTS) {
    let client = entry.client;
    if (entry.name === 'WEB') { const vd = await getVisitorData(entry.client); if (vd) client = { ...entry.client, visitorData: vd }; }
    const r = await postYT('/youtubei/v1/player?prettyPrint=false', {
      videoId: vid, context: { client },
      playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } }, contentCheckOk: true, racyCheckOk: true
    });
    const st = r?.playabilityData?.status || r?.playabilityStatus?.status;
    const st2 = r?.playabilityStatus?.status;
    const sd = r?.streamingData;
    const fmts = sd ? [...(sd.formats||[]),...(sd.adaptiveFormats||[])] : [];
    const v = fmts.find(f => f.url && f.mimeType && f.mimeType.startsWith('video/') && f.initRange);
    let proxied = 'n/a';
    if (v) proxied = await proxyStatus(v.url, v.initRange.start + '-' + v.initRange.end);
    console.log(entry.name.padEnd(10), 'playable=', st2, 'hasVideoInit=', !!v, 'proxy(initRange)=', proxied);
  }
})();
