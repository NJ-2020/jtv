// Exercise the REAL proxy path: player() -> /api/stream?url=<real googlevideo url>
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
function proxyGet(url, range){
  return new Promise((resolve)=>{
    const target=`http://localhost:${process.env.PROXY_PORT||3000}/api/stream?url=${encodeURIComponent(url)}`;
    const req=http.get(target,{headers:range?{Range:`bytes=${range}`}:{}},res=>{
      let b=0; res.on('data',c=>b+=c.length); res.on('end',()=>resolve({status:res.statusCode,len:b,ct:res.headers['content-type']}));
      res.on('error',e=>resolve({status:'ERR',err:e.message}));
    });
    req.on('error',e=>resolve({status:'ERR',err:e.message}));
  });
}
(async()=>{
  const r=await player(process.argv[2]||'dQw4w9WgXcQ');
  const sd=r?.streamingData;
  const fmts=[...(sd.formats||[]),...(sd.adaptiveFormats||[])].filter(f=>f.url);
  console.log('total urls', fmts.length);
  for (let i=0;i<Math.min(5,fmts.length);i++){
    const f=fmts[i];
    console.log(`url#${i} itag=${f.itag} mime=${(f.mimeType||'').slice(0,20)} ->`, await proxyGet(f.url,'0-1023'));
  }
  // also test repeated requests to the SAME url (simulate seeking/playback)
  if(fmts[0]){
    console.log('--- 5 repeated requests to same url (playback simulation) ---');
    for(let i=0;i<5;i++) console.log(`repeat#${i}`, await proxyGet(fmts[0].url,`${i*1000}-${i*1000+999}`));
  }
})();
