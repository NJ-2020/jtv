// Diagnostic: call the REAL InnerTube player API (the app's own code path) and
// inspect what googlevideo URLs look like. No web-searching — just the youtube script.
const https = require('https');
function postYT(apiPath, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request({
      hostname: 'www.youtube.com', path: apiPath, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' }
    }, res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d)); } catch(e){ reject(e); } }); });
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
(async () => {
  const videoId = process.argv[2] || 'dQw4w9WgXcQ';
  console.log('videoId=', videoId);
  let r;
  try { r = await player(videoId); } catch (e) { console.log('PLAYER REQUEST ERROR:', e.message); return; }
  console.log('playabilityStatus:', JSON.stringify(r?.playabilityStatus));
  console.log('playerErrors:', JSON.stringify(r?.playerErrors));
  const sd = r?.streamingData;
  console.log('streamingData present:', !!sd);
  if (!sd) { console.log('NO STREAMING DATA'); return; }
  console.log('formats:', (sd.formats||[]).length, 'adaptiveFormats:', (sd.adaptiveFormats||[]).length);
  const all = [...(sd.formats||[]), ...(sd.adaptiveFormats||[])];
  let withN = 0, withSig = 0;
  all.forEach(f => {
    const u = f.url || '';
    if (u.includes('&n=') || u.includes('?n=')) withN++;
    if (f.signatureCipher) withSig++;
  });
  console.log('formats with n= param:', withN, '/', all.length);
  console.log('formats with signatureCipher:', withSig);
  const sample = all.find(f => f.url);
  if (sample) {
    const u = sample.url;
    console.log('--- sample url (truncated) ---');
    console.log(u.slice(0, 200));
    console.log('contains n=', u.includes('n='));
  }
  if (sd.hlsManifestUrl) console.log('hlsManifestUrl present:', sd.hlsManifestUrl.slice(0,80));
})();
