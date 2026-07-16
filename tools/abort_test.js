// Phase test: prove the slot limiter does NOT leak when the client cancels
// (browser seek/cancel). Phase 1: abort many requests against a STALLED mock.
// Phase 2: send normal requests to a HEALTHY mock; if the limiter leaked,
// these hang (TIMEOUT) or 502.
const http = require('http');
const { spawn } = require('child_process');
const net = require('net');

const MOCK_SLOW = 9995, MOCK_FAST = 9996, PROXY = 3105;
function waitPort(p){return new Promise((res,rej)=>{const t0=Date.now();const f=()=>{const s=net.connect(p,'127.0.0.1');s.on('connect',()=>{s.destroy();res();});s.on('error',()=>{Date.now()-t0>8000?rej(new Error('timeout')):setTimeout(f,120);});};f();});}
function hit(mockPort, range, abortMs){return new Promise(resolve=>{const target=`http://127.0.0.1:${mockPort}/vid.bin`;const url=`http://127.0.0.1:${PROXY}/api/stream?url=${encodeURIComponent(target)}`;const t0=Date.now();let done=false,b=0;const fin=r=>{if(!done){done=true;resolve(r);}};const req=http.get(url,{headers:range?{Range:`bytes=${range}`}:{}},res=>{res.on('data',c=>b+=c.length);res.on('end',()=>fin({status:res.statusCode,bytes:b,ms:Date.now()-t0}));res.on('error',()=>fin({status:'ERR',ms:Date.now()-t0}));if(abortMs)setTimeout(()=>{try{req.destroy();}catch(e){}fin({status:'ABORT',ms:Date.now()-t0});},abortMs);});req.on('error',()=>fin({status:'ERR',ms:Date.now()-t0}));setTimeout(()=>fin({status:'TIMEOUT',bytes:b,ms:Date.now()-t0}),8000);});}

(async()=>{
  const mockSlow=spawn('node',['tools/mock_gv.js'],{env:{...process.env,MOCK_PORT:String(MOCK_SLOW),FAIL_MODE:'none',SLOW_MS:'50',KEEP_ALIVE:'true'},stdio:'ignore'});
  const mockFast=spawn('node',['tools/mock_gv.js'],{env:{...process.env,MOCK_PORT:String(MOCK_FAST),FAIL_MODE:'none'},stdio:'ignore'});
  const srv=spawn('node',['server.js'],{env:{...process.env,PORT:String(PROXY)},stdio:'ignore'});
  await Promise.all([waitPort(MOCK_SLOW),waitPort(MOCK_FAST),waitPort(PROXY)]);
  console.log('PHASE 1: abort 12 stalled requests (simulate browser seek/cancel)');
  const p1=[];for(let i=0;i<12;i++)p1.push(hit(MOCK_SLOW,null,40));
  const r1=await Promise.all(p1);
  const aborts=r1.filter(r=>r.status==='ABORT').length;
  console.log(`  aborted=${aborts}/12`);
  console.log('PHASE 2: 12 NORMAL requests to healthy mock (leak => hang/502)');
  const p2=[];for(let i=0;i<12;i++)p2.push(hit(MOCK_FAST,`${(i*65536)%9000000}-${(i*65536)%9000000+65535}`,0));
  const r2=await Promise.all(p2);
  const ok=r2.filter(r=>r.status===200).length;
  const bad=r2.filter(r=>r.status!==200);
  console.log(`  normal 200=${ok}/12  failures=${JSON.stringify(bad.map(r=>r.status))}`);
  const pass = aborts>0 && ok===12;
  console.log(pass?'RESULT: PASS - aborts occurred AND limiter stayed healthy':'RESULT: FAIL');
  mockSlow.kill();mockFast.kill();srv.kill();process.exit(pass?0:1);
})();
