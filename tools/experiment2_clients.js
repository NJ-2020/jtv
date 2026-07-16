// Experiment 2: obtain a fresh visitorData and try harder on TVHTML5 / WEB.
const https = require('https');
function postYT(path, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request({ hostname: 'www.youtube.com', path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' } },
      res => { let d=''; res.on('data',c=>d+=c); res.on('end',()=>{try{resolve(JSON.parse(d));}catch(e){reject(e);}}); });
    req.on('error', reject); req.write(data); req.end();
  });
}
const baseCtx = (client) => ({ context: { client }, playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } }, contentCheckOk: true, racyCheckOk: true });
const VID = process.argv[2] || 'dQw4w9WgXcQ';

function summarize(name, r) {
  const st = r?.playabilityStatus?.status;
  const sd = r?.streamingData;
  const fmts = sd ? [...(sd.formats||[]),...(sd.adaptiveFormats||[])] : [];
  const withUrl = fmts.filter(f=>f.url).length;
  const withCipher = fmts.filter(f=>f.cipher||f.signatureCipher).length;
  const vidInit = fmts.filter(f=>f.mimeType&&f.mimeType.startsWith('video/')&&f.initRange).length;
  console.log(name.padEnd(34), 'status=', st, 'url=', withUrl, 'cipher=', withCipher, 'vidInit=', vidInit, st&&st!=='OK'?('reason='+String(r?.playabilityStatus?.reason).slice(0,40)):'');
}

(async () => {
  // Get fresh visitorData from /youtubei/v1/visitor for WEB and TVHTML5 clients
  for (const cname of ['WEB','TVHTML5']) {
    const client = cname==='WEB' ? { clientName:'WEB', clientVersion:'2.20260606.02.00', hl:'en', gl:'ID' } : { clientName:'TVHTML5', clientVersion:'7.20250101', tvAppVersion:'7.20250101', hl:'en', gl:'ID' };
    try {
      const v = await postYT('/youtubei/v1/visitor?prettyPrint=false', { context: { client } });
      const vd = v?.responseContext?.visitorData || v?.visitorData;
      console.log('visitor for', cname, '=', vd);
      const r = await postYT('/youtubei/v1/player?prettyPrint=false', { videoId: VID, ...baseCtx({ ...client, visitorData: vd }) });
      summarize(cname+'.withVisitor', r);
    } catch(e){ console.log(cname, 'visitor ERR', e.message); }
  }

  // TVHTML5 variants
  const tvVariants = {
    'TVHTML5.us': { hl:'en', gl:'US', clientName:'TVHTML5', clientVersion:'7.20250101', tvAppVersion:'7.20250101' },
    'TVHTML5.oldver': { hl:'en', gl:'ID', clientName:'TVHTML5', clientVersion:'5.20230313', tvAppVersion:'5.20230313' },
    'TVHTML5.ua2': { hl:'en', gl:'ID', clientName:'TVHTML5', clientVersion:'7.20250101', tvAppVersion:'7.20250101', userAgent:'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' },
  };
  for (const [n,c] of Object.entries(tvVariants)) {
    const r = await postYT('/youtubei/v1/player?prettyPrint=false', { videoId: VID, ...baseCtx(c) });
    summarize(n, r);
  }

  // WEB variants
  const webVariants = {
    'WEB.us': { hl:'en', gl:'US', clientName:'WEB', clientVersion:'2.20260606.02.00' },
    'WEB.embed': { hl:'en', gl:'ID', clientName:'WEB', clientVersion:'2.20260606.02.00', clientScreen:'EMBED' },
    'WEB.old': { hl:'en', gl:'ID', clientName:'WEB', clientVersion:'2.20240101.00.00' },
  };
  for (const [n,c] of Object.entries(webVariants)) {
    const r = await postYT('/youtubei/v1/player?prettyPrint=false', { videoId: VID, ...baseCtx(c) });
    summarize(n, r);
  }
})();
