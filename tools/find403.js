// Scan many real videos through the REAL proxy (port 3200) to find a reproducible 403
// (n-throttling). Uses the app's own /api/search + /api/player + /api/stream.
const http = require('http');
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
function player(videoId){return postYT('/youtubei/v1/player?prettyPrint=false',{videoId,context:{client:{hl:'en',gl:'ID',clientName:'IOS',clientVersion:'20.29.4',deviceModel:'iPhone16,2'}},playbackContext:{contentPlaybackContext:{html5Preference:'HTML5_PREF_WANTS'}},contentCheckOk:true,racyCheckOk:true});}
function proxyGet(url,range){return new Promise((resolve)=>{const target=`http://localhost:3200/api/stream?url=${encodeURIComponent(url)}`;const req=http.get(target,{headers:{Range:`bytes=${range}`}},res=>{let b=0;res.on('data',c=>b+=c.length);res.on('end',()=>resolve(res.statusCode));res.on('error',()=>resolve('ERR'));});req.on('error',()=>resolve('ERR'));});}
(async()=>{
  const queries = ['music','news','gaming','lofi','interview','tutorial'];
  const ids = [];
  for (const q of queries) {
    const r = await postYT('/youtubei/v1/search?prettyPrint=false', { context: { client: { hl: 'en', gl: 'ID', clientName: 'WEB', clientVersion: '2.20260606.02.00' } }, query: q });
    const items = r?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents?.[0]?.itemSectionRenderer?.contents || [];
    items.filter(c=>c.videoRenderer).forEach(c=>ids.push(c.videoRenderer.videoId));
    if (ids.length >= 12) break;
  }
  console.log('scanning', ids.length, 'videos');
  for (const id of ids.slice(0,12)) {
    try {
      const r = await player(id);
      const sd = r?.streamingData;
      const st = r?.playabilityStatus?.status;
      if (!sd) { console.log(id, 'NO_STREAMING_DATA status=', st); continue; }
      const f = [...(sd.formats||[]),...(sd.adaptiveFormats||[])].find(x=>x.url && x.mimeType && x.mimeType.startsWith('video/') && x.initRange);
      if (!f) { console.log(id, 'no adaptive w/ initRange status=', st); continue; }
      const initS=+f.initRange.start, initE=+f.initRange.end;
      const status = await proxyGet(f.url, `${initS}-${initE}`);
      console.log(id, 'playable=', st, 'initStatus=', status, 'hasN=', (f.url||'').includes('n='), 'itag=', f.itag);
    } catch(e){ console.log(id,'ERR',e.message); }
  }
})();
