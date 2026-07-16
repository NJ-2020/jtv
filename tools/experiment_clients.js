// Experiment: try context variants to make ANDROID / TVHTML5 / WEB yield playable URLs in gl='ID'.
const https = require('https');
function postYT(body, headers) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const h = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36', ...(headers||{}) };
    const req = https.request({ hostname: 'www.youtube.com', path: '/youtubei/v1/player?prettyPrint=false', method: 'POST', headers: h },
      res => { let d=''; res.on('data',c=>d+=c); res.on('end',()=>{try{resolve(JSON.parse(d));}catch(e){reject(e);}}); });
    req.on('error', reject); req.write(data); req.end();
  });
}
const baseCtx = () => ({ playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } }, contentCheckOk: true, racyCheckOk: true });
const VID = process.argv[2] || 'dQw4w9WgXcQ';

function summarize(name, r) {
  const st = r?.playabilityStatus?.status;
  const sd = r?.streamingData;
  const fmts = sd ? [...(sd.formats||[]),...(sd.adaptiveFormats||[])] : [];
  const withUrl = fmts.filter(f=>f.url).length;
  const withCipher = fmts.filter(f=>f.cipher||f.signatureCipher).length;
  const vidInit = fmts.filter(f=>f.mimeType&&f.mimeType.startsWith('video/')&&f.initRange).length;
  console.log(name.padEnd(34), 'status=', st, 'url=', withUrl, 'cipher=', withCipher, 'vidInit=', vidInit, st&&st!=='OK'?('reason='+String(r?.playabilityStatus?.reason).slice(0,40)):'');
  return { st, withUrl, vidInit };
}

(async () => {
  // ---- ANDROID variants ----
  const androidVariants = {
    'ANDROID.base': { hl:'en', gl:'ID', clientName:'ANDROID', clientVersion:'19.09.37', androidSdkVersion:30, userAgent:'com.google.android.youtube/19.09.37 (Linux; U; Android 11) gzip' },
    'ANDROID.noSdk': { hl:'en', gl:'ID', clientName:'ANDROID', clientVersion:'19.09.37', userAgent:'com.google.android.youtube/19.09.37 (Linux; U; Android 11) gzip' },
    'ANDROID.v2': { hl:'en', gl:'ID', clientName:'ANDROID', clientVersion:'20.02.38', androidSdkVersion:31, userAgent:'com.google.android.youtube/20.02.38 (Linux; U; Android 12) gzip', osVersion:'12', deviceModel:'Pixel 6' },
    'ANDROID.v3': { hl:'en', gl:'ID', clientName:'ANDROID', clientVersion:'19.09.37', androidSdkVersion:30, userAgent:'com.google.android.youtube/19.09.37 (Linux; U; Android 11)' },
  };
  for (const [n,c] of Object.entries(androidVariants)) {
    const r = await postYT({ videoId: VID, ...baseCtx(), context: { client: c } });
    summarize(n, r);
  }

  // ---- TVHTML5 variants (some with visitorData from a probe response) ----
  const tvProbe = await postYT({ videoId: VID, ...baseCtx(), context: { client: { hl:'en', gl:'ID', clientName:'TVHTML5', clientVersion:'7.20250101', tvAppVersion:'7.20250101' } } });
  const vd = tvProbe?.responseContext?.visitorData;
  console.log('  TVHTML5 probe visitorData=', vd);
  const tvVariants = {
    'TVHTML5.base': { hl:'en', gl:'ID', clientName:'TVHTML5', clientVersion:'7.20250101', tvAppVersion:'7.20250101' },
    'TVHTML5.visitorData': { hl:'en', gl:'ID', clientName:'TVHTML5', clientVersion:'7.20250101', tvAppVersion:'7.20250101', visitorData: vd },
    'TVHTML5.ua': { hl:'en', gl:'ID', clientName:'TVHTML5', clientVersion:'7.20250101', tvAppVersion:'7.20250101', userAgent:'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' },
    'TVHTML5.screen': { hl:'en', gl:'ID', clientName:'TVHTML5', clientVersion:'7.20250101', tvAppVersion:'7.20250101', clientScreen:'WATCH' },
  };
  for (const [n,c] of Object.entries(tvVariants)) {
    const r = await postYT({ videoId: VID, ...baseCtx(), context: { client: c } });
    summarize(n, r);
  }

  // ---- WEB variants ----
  const webVariants = {
    'WEB.base': { hl:'en', gl:'ID', clientName:'WEB', clientVersion:'2.20260606.02.00' },
    'WEB.visitorData': { hl:'en', gl:'ID', clientName:'WEB', clientVersion:'2.20260606.02.00', visitorData: vd },
    'WEB.newver': { hl:'en', gl:'ID', clientName:'WEB', clientVersion:'2.20250915.01.00', visitorData: vd },
  };
  for (const [n,c] of Object.entries(webVariants)) {
    const r = await postYT({ videoId: VID, ...baseCtx(), context: { client: c } });
    summarize(n, r);
  }
})();
