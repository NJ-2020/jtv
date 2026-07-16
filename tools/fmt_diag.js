const https = require('https');
function get(url, headers) {
  return new Promise((resolve) => {
    const h = headers || { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' };
    const req = https.get(url, { headers: h }, res => { let d=''; res.on('data',c=>d+=c); res.on('end',()=>resolve(d)); res.on('error',()=>resolve('')); }); req.on('error',()=>resolve(''));
  });
}
(async () => {
  const id = 'ed1RJCuNWAo';
  const page = await get('https://www.youtube.com/watch?v=' + id);
  const m = /ytInitialPlayerResponse\s*=\s*({.+?});/.exec(page.body);
  const json = JSON.parse(m[1]);
  const sd = json?.streamingData;
  const all = [...(sd.formats||[]), ...(sd.adaptiveFormats||[])];
  console.log('format count', all.length);
  let withSC=0, withUrl=0;
  for (const f of all.slice(0,4)) {
    console.log('--- format keys:', Object.keys(f).join(','));
    console.log('   mime:', f.mimeType, 'hasUrl:', !!f.url, 'hasSC:', !!f.signatureCipher, 'initRange:', !!f.initRange);
    if (f.signatureCipher) {
      withSC++;
      const sc = Object.fromEntries(new URLSearchParams(f.signatureCipher.replace(/&amp;/g,'&')));
      console.log('   sp=', sc.sp, 'sLen=', (sc.s||'').length, 'urlHasN=', (sc.url||'').includes('n='));
    }
    if (f.url) withUrl++;
  }
  console.log('total withSC', withSC, 'withUrl', withUrl);
})();
