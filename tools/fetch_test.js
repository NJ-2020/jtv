// Fetch a REAL googlevideo URL the way server.js proxyStream does, to see if it 403s
// and why. Uses the same headers as server.js (lines 93-97).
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
function get(url, headers, range){
  return new Promise((resolve)=>{
    const u=new URL(url);
    const opts={headers:{...headers}};
    if(range) opts.headers['Range']=range;
    const req=https.get(url,opts,res=>{
      let b=0; res.on('data',c=>b+=c.length); res.on('end',()=>resolve({status:res.statusCode,len:b,ct:res.headers['content-type'],cl:res.headers['content-length']}));
      res.on('error',e=>resolve({status:'ERR',err:e.message}));
    });
    req.on('error',e=>resolve({status:'ERR',err:e.message}));
  });
}
(async()=>{
  const r=await player(process.argv[2]||'dQw4w9WgXcQ');
  const sd=r?.streamingData;
  const fmt=(sd.adaptiveFormats||[]).find(f=>f.url&&f.mimeType&&f.mimeType.startsWith('video/'))||sd.adaptiveFormats[0];
  console.log('FORMAT itag',fmt.itag,'mime',fmt.mimeType,'has n=', (fmt.url||'').includes('n='));
  const proxyH={'User-Agent':'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36','Accept':'*/*','Referer':'https://www.youtube.com/'};
  const proxyH2={...proxyH,'Origin':'https://www.youtube.com/'};
  console.log('--- with Referer only (server.js current) ---');
  console.log(await get(fmt.url, proxyH, 'bytes=0-1023'));
  console.log('--- with Referer + Origin ---');
  console.log(await get(fmt.url, proxyH2, 'bytes=0-1023'));
})();
