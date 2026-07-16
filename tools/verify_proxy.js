// Verify /api/player returns the unchanged shape AND that video+audio init
// ranges proxy to 206 through the modified server (port 3300 by default).
const http = require('http');
const PORT = process.env.PORT || 3300;

function player(id) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ videoId: id });
    const req = http.request({ host: 'localhost', port: PORT, path: '/api/player', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let d=''; res.on('data',c=>d+=c); res.on('end',()=>{try{resolve({code:res.statusCode, body:JSON.parse(d)});}catch(e){reject(e);}}); });
    req.on('error', reject); req.write(body); req.end();
  });
}
function proxyStatus(url, range) {
  return new Promise((resolve) => {
    const target = 'http://localhost:' + PORT + '/api/stream?url=' + encodeURIComponent(url);
    const req = http.get(target, { headers: { Range: 'bytes=' + range } }, res => {
      let b = 0; res.on('data', c => b += c.length);
      res.on('end', () => resolve(res.statusCode)); res.on('error', () => resolve('ERR'));
    });
    req.on('error', () => resolve('ERR'));
  });
}

(async () => {
  const ids = ['dQw4w9WgXcQ', 'ed1RJCuNWAo', 'S4G7QEWDIng', 'RGVBl3q6GsU', '4ONfrkskNp4', 'jNQXAC9IVRw'];
  let pass = 0, fail = 0;
  for (const id of ids) {
    const { code, body } = await player(id);
    if (code !== 200) { console.log(id.padEnd(12), 'player HTTP', code, JSON.stringify(body).slice(0,120)); fail++; continue; }
    const v = body.videos.find(x => x.initRange);
    const a = body.audios.find(x => x.initRange);
    const shapeOk = ['title','duration','videos','audios'].every(k => k in body);
    const vS = v ? await proxyStatus(v.url, v.initRange.start + '-' + v.initRange.end) : 'noV';
    const aS = a ? await proxyStatus(a.url, a.initRange.start + '-' + a.initRange.end) : 'noA';
    const ok = shapeOk && vS === 206 && aS === 206;
    if (ok) pass++; else fail++;
    console.log(id.padEnd(12), 'shapeOK=', shapeOk, 'Vinit=', vS, 'Ainit=', aS, 'nv=', body.videos.length, 'na=', body.audios.length);
  }
  console.log('\nRESULT pass=', pass, 'fail=', fail);
  process.exit(fail ? 1 : 0);
})();
