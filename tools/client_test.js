// Test multiple InnerTube clients: does each return googlevideo URLs that actually
// play (206) or get throttled (403)? A client that yields working URLs = minimal fix.
const https = require('https');
function postYT(apiPath, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request({ hostname: 'www.youtube.com', path: apiPath, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' } },
      res => { let d=''; res.on('data',c=>d+=c); res.on('end',()=>{try{resolve(JSON.parse(d));}catch(e){reject(e);}}); });
    req.on('error', reject); req.write(data); req.end();
  });
}
function player(videoId, client) {
  const base = { videoId, playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } }, contentCheckOk: true, racyCheckOk: true };
  const clients = {
    IOS: { client: { hl: 'en', gl: 'ID', clientName: 'IOS', clientVersion: '20.29.4', deviceModel: 'iPhone16,2' } },
    ANDROID: { client: { hl: 'en', gl: 'ID', clientName: 'ANDROID', clientVersion: '19.09.37', androidSdkVersion: 30, userAgent: 'com.google.android.youtube/19.09.37 (Linux; U; Android 11) gzip' } },
    ANDROID_VR: { client: { hl: 'en', gl: 'ID', clientName: 'ANDROID_VR', clientVersion: '1.56.17', deviceModel: 'Quest 2', osVersion: '11' } },
    TVHTML5: { client: { hl: 'en', gl: 'ID', clientName: 'TVHTML5', clientVersion: '7.20250101', tvAppVersion: '7.20250101' } },
    WEB: { client: { hl: 'en', gl: 'ID', clientName: 'WEB', clientVersion: '2.20260606.02.00' } }
  };
  return postYT('/youtubei/v1/player?prettyPrint=false', { ...base, context: { client: clients[client].client } });
}
function fetchStatus(url, range) {
  return new Promise((resolve) => {
    const H = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36', 'Accept': '*/*', 'Referer': 'https://www.youtube.com/' };
    const opts = { headers: { ...H } }; if (range) opts.headers['Range'] = range;
    const req = https.get(url, opts, res => { let b=0; res.on('data',c=>b+=c.length); res.on('end',()=>resolve(res.statusCode)); res.on('error',()=>resolve('ERR')); });
    req.on('error',()=>resolve('ERR'));
  });
}
(async () => {
  const vid = process.argv[2] || 'dQw4w9WgXcQ';
  for (const client of ['IOS','ANDROID','ANDROID_VR','TVHTML5','WEB']) {
    try {
      const r = await player(vid, client);
      const sd = r?.streamingData;
      const st = r?.playabilityStatus?.status;
      const f = sd ? [...(sd.formats||[]),...(sd.adaptiveFormats||[])].find(x=>x.url && x.mimeType && x.mimeType.startsWith('video/')) : null;
      if (!f) { console.log(client.padEnd(10), 'status=', st, 'no url'); continue; }
      const status = await fetchStatus(f.url, 'bytes=0-1023');
      const hasN = (f.url||'').includes('n=');
      console.log(client.padEnd(10), 'playable=', st, 'status=', status, 'hasN=', hasN, 'itag=', f.itag);
    } catch (e) { console.log(client.padEnd(10), 'ERR', e.message); }
  }
})();
