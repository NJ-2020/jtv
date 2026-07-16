// Diagnostic: dump raw player response structure per client to understand failures.
const https = require('https');
function postYT(body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request({ hostname: 'www.youtube.com', path: '/youtubei/v1/player?prettyPrint=false', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' } },
      res => { let d=''; res.on('data',c=>d+=c); res.on('end',()=>{try{resolve(JSON.parse(d));}catch(e){reject(e);}}); });
    req.on('error', reject); req.write(data); req.end();
  });
}
const base = { playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } }, contentCheckOk: true, racyCheckOk: true };
const clients = {
  IOS: { client: { hl: 'en', gl: 'ID', clientName: 'IOS', clientVersion: '20.29.4', deviceModel: 'iPhone16,2' } },
  ANDROID: { client: { hl: 'en', gl: 'ID', clientName: 'ANDROID', clientVersion: '19.09.37', androidSdkVersion: 30, userAgent: 'com.google.android.youtube/19.09.37 (Linux; U; Android 11) gzip' } },
  TVHTML5: { client: { hl: 'en', gl: 'ID', clientName: 'TVHTML5', clientVersion: '7.20250101', tvAppVersion: '7.20250101' } },
  WEB: { client: { hl: 'en', gl: 'ID', clientName: 'WEB', clientVersion: '2.20260606.02.00' } }
};
(async () => {
  const vid = process.argv[2] || 'dQw4w9WgXcQ';
  for (const name of Object.keys(clients)) {
    const r = await postYT({ videoId: vid, ...base, context: { client: clients[name].client } });
    const st = r?.playabilityStatus?.status;
    const sd = r?.streamingData;
    const fmts = sd ? [...(sd.formats||[]),...(sd.adaptiveFormats||[])] : [];
    const withUrl = fmts.filter(f=>f.url).length;
    const withCipher = fmts.filter(f=>f.cipher || f.signatureCipher).length;
    const vidInit = fmts.filter(f=>f.mimeType&&f.mimeType.startsWith('video/')&&f.initRange).length;
    const reasons = (r?.playabilityStatus?.messages||[]).concat(r?.messages||[]);
    console.log('===', name, '===');
    console.log('  status=', st, 'formatsTotal=', fmts.length, 'withUrl=', withUrl, 'withCipher=', withCipher, 'videoInit=', vidInit);
    if (st && st !== 'OK') console.log('  reason=', r?.playabilityStatus?.reason, 'msgs=', JSON.stringify(reasons));
    if (fmts.length && !withUrl) console.log('  sampleKeys=', JSON.stringify(Object.keys(fmts[0])));
  }
})();
