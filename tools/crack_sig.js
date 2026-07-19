'use strict';
// Crack YouTube signatureCipher: build a playable googlevideo URL that
// bypasses the 23MB-per-IP throttle.
//
// Pipeline:
//   signatureCipher = "s=ENC_SIG&sp=sig&url=ENCODED_URL"
//   1) Parse s, sp, url from the signatureCipher via URLSearchParams.
//      NOTE: parts.url is ALREADY correctly URL-encoded -- do NOT call
//      decodeURIComponent(parts.url) (over-decodes -> malformed URL).
//   2) Decipher s -> decipheredSig via the player's 3-stage transform pipeline
//      (in the current base.js: Oc -> af -> C5, but names rotate per build).
//   3) Build URL via RAW STRING CONCAT:
//        parts.url + '&alr=yes&' + sp + '=' + decipheredSig
//      The deciphered sig is ALREADY URL-encoded (fnC calls encodeURIComponent
//      internally), so do NOT use URLSearchParams.set (double-encodes % -> %25)
//      and do NOT use g.sh.mk() (doesn't URL-encode values at all).
//   4) Descramble the URL's `n` param via ndescramble.js. ESSENTIAL: the
//      original n -> HTTP 403; only the descrambled n -> HTTP 206.
//   5) Fetch a byte range. 206 = OK, 403 = throttled/bad sig/n.
//
// The transform function names ROTATE per base.js build, so we discover them
// at runtime by parsing the source: find the function whose body contains
// `set("alr","yes")` + `new g.<CLS>(<arg>,!0)` + a sig transform chain, then
// expose that function (and its callees) by injecting
// `;_yt_player.__NAME=NAME;` after each definition.
//
// Usage: node tools/crack_sig.js [videoId]

const https = require('https');
const vm = require('vm');
const { URL, URLSearchParams } = require('url');
const ndesc = require('../ndescramble');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';

// ---------------- HTTPS helpers (force IPv4, follow redirects) ----------------
function httpsGetText(targetUrl, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    let redirects = 0;
    const go = (currentUrl) => {
      const u = new URL(currentUrl);
      const reqOpts = {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: 'GET',
        family: 4,
        headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', ...(opts.headers || {}) }
      };
      const req = https.request(reqOpts, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 5) {
          redirects++; res.resume();
          go(new URL(res.headers.location, currentUrl).toString());
          return;
        }
        if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode + ' for ' + currentUrl)); return; }
        let d = '';
        res.setEncoding('utf8');
        res.on('data', c => d += c);
        res.on('end', () => resolve(d));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.setTimeout(60000, () => req.destroy(new Error('timeout fetching ' + currentUrl)));
      req.end();
    };
    go(targetUrl);
  });
}

// Fetch a byte range; resolve {status, bytes, contentRange, finalUrl, body}.
function fetchRange(targetUrl, start, end) {
  return new Promise(resolve => {
    let redirects = 0; let finalUrl = targetUrl;
    const go = (currentUrl) => {
      const u = new URL(currentUrl);
      const reqOpts = {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: 'GET',
        family: 4,
        headers: {
          'User-Agent': UA,
          'Accept': '*/*',
          'Range': 'bytes=' + start + '-' + end,
          'Referer': 'https://www.youtube.com/'
        }
      };
      const req = https.request(reqOpts, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 5) {
          redirects++; res.resume();
          finalUrl = new URL(res.headers.location, currentUrl).toString();
          go(finalUrl);
          return;
        }
        const chunks = [];
        res.on('data', c => { chunks.push(c); });
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          // For unexpected small responses, capture the body for debugging.
          let body = '';
          if (buf.length < 4096 && res.statusCode !== 206) {
            try { body = buf.toString('utf8'); } catch (e) {}
          }
          resolve({ status: res.statusCode, bytes: buf.length, contentRange: res.headers['content-range'] || '', finalUrl, body });
        });
        res.on('error', () => resolve({ status: 'ERR', bytes: 0, finalUrl }));
      });
      req.on('error', () => resolve({ status: 'ERR', bytes: 0, finalUrl }));
      req.setTimeout(120000, () => { try { req.destroy(); } catch (e) {} resolve({ status: 'TIMEOUT', bytes: 0, finalUrl }); });
      req.end();
    };
    go(targetUrl);
  });
}

// ---------------- ytInitialPlayerResponse brace-match ----------------
function extractYTPR(html) {
  const idx = html.indexOf('ytInitialPlayerResponse');
  if (idx < 0) return null;
  const start = html.indexOf('{', idx);
  if (start < 0) return null;
  let depth = 0, end = start;
  for (let i = start; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  return html.slice(start, end);
}

// ---------------- Universal browser stub (from ndescramble.js) ----------------
function makeUniversalStub() {
  const fn = function () { return proxy; };
  const proxy = new Proxy(fn, {
    get(t, k) {
      if (k === Symbol.toPrimitive) return () => '';
      if (k === 'toString' || k === 'valueOf') return () => '';
      if (k === 'length') return 0;
      return proxy;
    },
    set() { return true; },
    apply() { return proxy; },
    construct() { return proxy; },
    has() { return true; }
  });
  return proxy;
}

// ---------------- Discover the signature pipeline (XQ-equivalent) ----------------
// Stable shape of the XQ-equivalent function in base.js:
//   NAME=function(V1,V2="",V3=""){V1=new g.<CLS>(V1,!0);V1.set("alr","yes");
//     V3&&(V3=FN_A(N1,N2,FN_B(N3,N4,V3)),V1[...](V2,FN_C(N5,N6,V3)));return V1}
// Returns { name, body, bodyStart, bodyEnd, urlClass, fnA, fnB, fnC, nums }.
function findSigPipeline(src) {
  const setRe = /set\("alr","yes"\)/g;
  let m;
  while ((m = setRe.exec(src)) !== null) {
    const upto = src.slice(0, m.index);
    const fdecl = upto.lastIndexOf('=function(');
    if (fdecl < 0) continue;
    let nameStart = fdecl - 1;
    while (nameStart >= 0 && /[A-Za-z0-9_$]/.test(src[nameStart])) nameStart--;
    nameStart++;
    if (nameStart === fdecl) continue;
    const name = src.slice(nameStart, fdecl);

    // params
    const parenOpen = fdecl + '=function('.length;
    let pdepth = 1, i = parenOpen;
    while (i < src.length && pdepth > 0) { if (src[i] === '(') pdepth++; else if (src[i] === ')') pdepth--; i++; }
    const params = src.slice(parenOpen, i - 1);
    const paramList = params.split(',').map(s => s.trim());
    if (paramList.length !== 3) continue;
    const v1 = paramList[0].split('=')[0].trim();
    const v2 = paramList[1].split('=')[0].trim();
    const v3 = paramList[2].split('=')[0].trim();

    const bodyStart = src.indexOf('{', i);
    if (bodyStart < 0) continue;
    let bd = 1, j = bodyStart + 1;
    while (j < src.length && bd > 0) { if (src[j] === '{') bd++; else if (src[j] === '}') bd--; j++; }
    const bodyEnd = j;
    const body = src.slice(bodyStart, bodyEnd);

    // must construct g.CLS(v1,!0) and conditionally transform v3
    const newRe = new RegExp('new\\s+g\\.([A-Za-z0-9_$]+)\\(' + v1 + ',!0\\)');
    const nm = newRe.exec(body);
    if (!nm) continue;
    const urlClass = nm[1];

    // Find v3&&(v3=FN_A(N1,N2,FN_B(N3,N4,v3)),...FN_C(N5,N6,v3)...)
    // NOTE: the &&(...) block continues with more code AFTER FN_A closes,
    // so we only match through FN_A's closing paren (NOT the && grouping paren).
    const chainRe = new RegExp(
      v3 + '\\s*&&\\s*\\(\\s*' + v3 + '\\s*=\\s*([A-Za-z0-9_$]+)\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*([A-Za-z0-9_$]+)\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*' + v3 + '\\s*\\)\\s*\\)'
    );
    const cm = chainRe.exec(body);
    if (!cm) continue;
    const fnA = cm[1], nA1 = +cm[2], nA2 = +cm[3], fnB = cm[4], nB1 = +cm[5], nB2 = +cm[6];

    // FN_C: appears after the chain as FN_C(N5,N6,v3)
    const after = body.slice(cm.index + cm[0].length);
    const fcRe = new RegExp('([A-Za-z0-9_$]+)\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*' + v3 + '\\s*\\)');
    const fcm = fcRe.exec(after);
    if (!fcm) continue;
    const fnC = fcm[1], nC1 = +fcm[2], nC2 = +fcm[3];

    // Sanity: body must end with `return V1` (optionally followed by `}`).
    if (!new RegExp('return\\s+' + v1 + '\\s*;?\\s*}\\s*$').test(body)) continue;

    return { name, body, bodyStart, bodyEnd, urlClass, v1, v2, v3, fnA, fnB, fnC, nums: { nA1, nA2, nB1, nB2, nC1, nC2 } };
  }
  return null;
}

// Inject `;_yt_player.__NAME=NAME;` after each named function definition.
function exposeFunctions(src, names) {
  const injections = [];
  for (const name of names) {
    if (!name || !/^[A-Za-z0-9_$]+$/.test(name)) continue;
    const findRe = new RegExp('\\b' + name.replace(/[$]/g, '\\$&') + '=function\\s*\\(');
    const m = findRe.exec(src);
    if (!m) continue;
    const bodyStart = src.indexOf('{', m.index);
    if (bodyStart < 0) continue;
    let depth = 1, i = bodyStart + 1;
    while (i < src.length && depth > 0) { if (src[i] === '{') depth++; else if (src[i] === '}') depth--; i++; }
    injections.push({ insertAt: i, name });
  }
  injections.sort((a, b) => b.insertAt - a.insertAt);
  let out = src;
  for (const inj of injections) {
    out = out.slice(0, inj.insertAt) + ';_yt_player.__' + inj.name + '=' + inj.name + ';' + out.slice(inj.insertAt);
  }
  return out;
}

// ---------------- main ----------------
(async () => {
  const VIDEO_ID = process.argv[2] || 'dQw4w9WgXcQ';
  console.log('============================================================');
  console.log(' YouTube signatureCipher cracker');
  console.log(' video: ' + VIDEO_ID);
  console.log('============================================================\n');

  console.log('[1] Fetching watch page...');
  const html = await httpsGetText('https://www.youtube.com/watch?v=' + VIDEO_ID);
  console.log('    watch page bytes: ' + html.length);

  console.log('[2] Extracting ytInitialPlayerResponse...');
  const pr = JSON.parse(extractYTPR(html));
  const sd = pr.streamingData;
  const all = [...(sd.formats || []), ...(sd.adaptiveFormats || [])];
  console.log('    formats=' + (sd.formats || []).length + ' adaptive=' + (sd.adaptiveFormats || []).length);

  let fmt = all.find(f => f.itag === 18 && f.signatureCipher) || all.find(f => f.signatureCipher);
  if (!fmt) throw new Error('no signatureCipher format found');
  console.log('    selected itag=' + fmt.itag + ' ' + (fmt.mimeType || '').split(';')[0]);

  console.log('[3] Parsing signatureCipher...');
  const parts = Object.fromEntries(new URLSearchParams(fmt.signatureCipher.replace(/&amp;/g, '&')));
  const s = parts.s, sp = parts.sp || 'sig', urlEnc = parts.url;
  if (!s || !urlEnc) throw new Error('malformed signatureCipher');
  // NOTE: parts.url is ALREADY the correctly URL-encoded fetchable URL
  // (URLSearchParams decoded the signatureCipher's outer encoding once).
  // Do NOT call decodeURIComponent(parts.url) -- that would over-decode and
  // turn e.g. "xpc=EgVo2aDSNQ%3D%3D" into the malformed "xpc=EgVo2aDSNQ==".
  console.log('    sp  = ' + sp);
  console.log('    s   = ' + s.slice(0, 48) + '... (len=' + s.length + ')');
  console.log('    url = ' + urlEnc.slice(0, 80) + '...');
  console.log('    base url has n param? ' + /[?&]n=/.test(urlEnc));

  console.log('[4] Extracting base.js URL...');
  const jsUrl = ndesc.extractJsUrl(html);
  if (!jsUrl) throw new Error('jsUrl not found');
  console.log('    jsUrl = ' + jsUrl);

  console.log('[5] Fetching base.js...');
  const baseJs = await httpsGetText(jsUrl);
  console.log('    base.js bytes: ' + baseJs.length);

  console.log('[6] Discovering signature pipeline...');
  const pipe = findSigPipeline(baseJs);
  if (!pipe) throw new Error('signature pipeline function not found in base.js');
  console.log('    XQ-equivalent fn : ' + pipe.name + '(' + [pipe.v1, pipe.v2 + '=""', pipe.v3 + '=""'].join(',') + ')');
  console.log('    URL wrapper class: g.' + pipe.urlClass);
  console.log('    fnA (xX-eq)      : ' + pipe.fnA + '(' + pipe.nums.nA1 + ',' + pipe.nums.nA2 + ', fnB(...))');
  console.log('    fnB (Ya-eq)      : ' + pipe.fnB + '(' + pipe.nums.nB1 + ',' + pipe.nums.nB2 + ', sig)');
  console.log('    fnC (Of-eq)      : ' + pipe.fnC + '(' + pipe.nums.nC1 + ',' + pipe.nums.nC2 + ', pre-transformed)');

  console.log('[7] Patching base.js to expose pipeline functions...');
  const exposeNames = [pipe.name, pipe.fnA, pipe.fnB, pipe.fnC];
  const patched = exposeFunctions(baseJs, exposeNames);
  // sanity: count injections
  const injected = (patched.match(/_yt_player\.__[A-Za-z0-9_$]+=[A-Za-z0-9_$]+;/g) || []).length;
  console.log('    injected ' + injected + ' exposure statements for: ' + exposeNames.join(', '));

  console.log('[8] Running patched base.js in vm sandbox...');
  const sandbox = {};
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  sandbox.document = makeUniversalStub();
  sandbox.navigator = { userAgent: UA, userAgentData: null };
  sandbox.location = { href: 'https://www.youtube.com/', protocol: 'https:', hostname: 'www.youtube.com' };
  sandbox.XMLHttpRequest = function () { return makeUniversalStub(); };
  sandbox.setTimeout = () => 0;
  sandbox.clearTimeout = () => {};
  sandbox.setInterval = () => 0;
  sandbox.clearInterval = () => {};
  sandbox.fetch = () => Promise.resolve(makeUniversalStub());
  sandbox.queueMicrotask = (fn) => Promise.resolve().then(fn);
  sandbox.requestAnimationFrame = sandbox.setTimeout;
  sandbox.cancelAnimationFrame = sandbox.clearTimeout;
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};
  sandbox.CustomEvent = function () { return makeUniversalStub(); };
  sandbox.MessageEvent = function () { return makeUniversalStub(); };
  sandbox.PerformanceObserver = function () { return makeUniversalStub(); };
  sandbox.performance = { now: () => 0, mark: () => {}, measure: () => {}, getEntries: () => [], getEntriesByName: () => [], getEntriesByType: () => [] };
  sandbox.crypto = {
    getRandomValues: (arr) => { for (let i = 0; i < arr.length; i++) arr[i] = (Math.random() * 0x100) | 0; return arr; },
    subtle: makeUniversalStub(),
    randomUUID: () => '00000000-0000-4000-8000-000000000000'
  };
  sandbox.TextEncoder = TextEncoder;
  sandbox.TextDecoder = TextDecoder;
  sandbox.URL = URL;
  sandbox.URLSearchParams = URLSearchParams;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(patched, ctx, { timeout: 60000, filename: 'base.js' });
  const player = sandbox._yt_player;
  if (!player) throw new Error('_yt_player not attached after eval');
  for (const n of exposeNames) {
    if (n && typeof player['__' + n] !== 'function') {
      throw new Error('_yt_player.__' + n + ' was not exposed');
    }
  }
  console.log('    all functions exposed OK');

  console.log('[9] Loading n-descramble transform...');
  const transformFn = await ndesc.ensureTransform(VIDEO_ID);
  if (!transformFn) throw new Error('n-transform unavailable');
  console.log('    n-transform ready');

  // Helper: build URL via RAW STRING concat.
  // IMPORTANT: the deciphered sig returned by fnC is ALREADY URL-encoded
  // (fnC dispatches to encodeURIComponent internally), so we must NOT use
  // URLSearchParams.set (which would re-encode the % in %3D -> %253D).
  // We also cannot use new URL().toString() to set the sig because that
  // round-trips through decode+encode and would also mangle values that are
  // already encoded. So: append sig as a raw string, then run the result
  // through ndesc.descrambleUrl (which DOES correctly round-trip encoding).
  function buildUrl(baseUrl, sigValue) {
    const raw = baseUrl + '&alr=yes&' + sp + '=' + sigValue;
    return ndesc.descrambleUrl(raw, transformFn);
  }

  // Strip the existing n param so we can control it explicitly in the n-test.
  function urlWithoutN(u) { return u.replace(/&n=[^&]*/, '').replace(/(\?)n=[^&]*&/, '$1'); }

  const results = [];

  // ============ APPROACH A: Use XQ-equivalent (j1) to GET the sig ============
  // We use j1() ONLY to obtain the deciphered sig via wrapper.get(sp).
  // We do NOT use wrapper.mk() to build the URL, because g.sh.mk() serializes
  // params via template literals WITHOUT URL-encoding, producing malformed
  // URLs (e.g. "xpc=EgVo2aDSNQ==" instead of "xpc=EgVo2aDSNQ%3D%3D") that
  // googlevideo rejects with 403. Instead we build the URL via raw string
  // concat (same as Approach C).
  console.log('\n--- APPROACH A: j1() for sig, manual URL build, n-descramble ---');
  let urlA = null;
  try {
    const xq = player['__' + pipe.name];
    const wrapper = xq(parts.url, sp, s);
    const sigFromWrapper = wrapper.get(sp);
    urlA = buildUrl(parts.url, sigFromWrapper);
    console.log('    deciphered sig (via wrapper.get) = ' + sigFromWrapper);
    const aParams = new URL(urlA).searchParams;
    console.log('    final url n  = ' + aParams.get('n'));
    console.log('    final url sig (decoded) = ' + aParams.get(sp));
    const r = await fetchRange(urlA, 0, 1023);
    console.log('    1KB fetch: HTTP ' + r.status + ' bytes=' + r.bytes);
    results.push({ approach: 'A (j1.get(sp) + raw build)', status: r.status, bytes: r.bytes, url: urlA, sig: sigFromWrapper });
  } catch (e) {
    console.log('    ERROR: ' + e.message);
    results.push({ approach: 'A', status: 'ERR', error: e.message });
  }

  // ============ APPROACH B: Call fnC (Of) directly with RAW sig (no pre-transform) ============
  // NOTE: per the source this is wrong (Of expects the pre-transformed sig), but test it anyway.
  console.log('\n--- APPROACH B: call fnC (Of) directly with RAW sig (expected to fail) ---');
  try {
    const sigB = player['__' + pipe.fnC](pipe.nums.nC1, pipe.nums.nC2, s);
    const urlB = buildUrl(parts.url, sigB);
    console.log('    sig (raw->fnC) = ' + sigB);
    const r = await fetchRange(urlB, 0, 1023);
    console.log('    1KB fetch: HTTP ' + r.status + ' bytes=' + r.bytes);
    results.push({ approach: 'B (fnC raw)', status: r.status, bytes: r.bytes, url: urlB, sig: sigB });
  } catch (e) {
    console.log('    ERROR: ' + e.message);
    results.push({ approach: 'B', status: 'ERR', error: e.message });
  }

  // ============ APPROACH C: Trace pipeline: fnB(Ya) -> fnA(xX) -> fnC(Of) ============
  console.log('\n--- APPROACH C: manual pipeline fnB -> fnA -> fnC ---');
  try {
    const step1 = player['__' + pipe.fnB](pipe.nums.nB1, pipe.nums.nB2, s);
    const step2 = player['__' + pipe.fnA](pipe.nums.nA1, pipe.nums.nA2, step1);
    const sigC = player['__' + pipe.fnC](pipe.nums.nC1, pipe.nums.nC2, step2);
    const urlC = buildUrl(parts.url, sigC);
    console.log('    step1 (fnB) = ' + step1);
    console.log('    step2 (fnA) = ' + step2);
    console.log('    sigC  (fnC) = ' + sigC);
    const r = await fetchRange(urlC, 0, 1023);
    console.log('    1KB fetch: HTTP ' + r.status + ' bytes=' + r.bytes);
    results.push({ approach: 'C (fnB->fnA->fnC)', status: r.status, bytes: r.bytes, url: urlC, sig: sigC });
  } catch (e) {
    console.log('    ERROR: ' + e.message);
    results.push({ approach: 'C', status: 'ERR', error: e.message });
  }

  // ============ PROOF: n-descramble is essential ============
  // Use the winner's sig; build two URLs that differ ONLY in the n param.
  console.log('\n--- PROOF: original n vs descrambled n (same valid sig) ---');
  try {
    const winnerSoFar = results.find(r => r.status === 206);
    if (winnerSoFar) {
      const sig = winnerSoFar.sig;
      const oldN = new URL(parts.url).searchParams.get('n');
      const newN = transformFn(parts.url);
      const baseNoN = urlWithoutN(parts.url) + '&alr=yes&' + sp + '=' + sig;
      const urlOrigN = new URL(baseNoN + '&n=' + oldN).toString();
      const urlDescram = new URL(baseNoN + '&n=' + newN).toString();
      console.log('    original n   = ' + oldN);
      console.log('    descrambled n = ' + newN);
      await new Promise(r => setTimeout(r, 800));
      const r1 = await fetchRange(urlOrigN, 0, 1023);
      console.log('    1KB with ORIGINAL n    : HTTP ' + r1.status + ' (expected 403: n must be descrambled)');
      await new Promise(r => setTimeout(r, 800));
      const r2 = await fetchRange(urlDescram, 0, 1023);
      console.log('    1KB with DESCRAMBLED n : HTTP ' + r2.status + ' (expected 206: throttle bypass)');
    }
  } catch (e) {
    console.log('    ERROR: ' + e.message);
  }

  // ============ Summary + 50MB test on winner ============
  console.log('\n============================================================');
  console.log(' 1KB FETCH SUMMARY');
  console.log('============================================================');
  for (const r of results) {
    const tag = r.status === 206 ? 'OK  ' : (String(r.status).startsWith('4') ? 'FAIL' : '????');
    console.log(' [' + tag + '] approach ' + r.approach + ' -> HTTP ' + r.status + ' (' + (r.bytes || 0) + ' bytes)');
  }

  const winner = results.find(r => r.status === 206);
  if (!winner) {
    console.log('\nNo approach produced HTTP 206. Printing failure bodies for diagnosis:');
    for (const r of results) {
      if (r.status !== 206) console.log('  ' + r.approach + ': HTTP ' + r.status);
    }
    process.exit(1);
  }
  console.log('\nWinner: approach ' + winner.approach);
  console.log('Deciphered sig: ' + winner.sig);
  console.log('Final URL (first 300 chars): ' + winner.url.slice(0, 300) + '...');

  // Small pause before the big fetch to avoid back-to-back request bursts that
  // can momentarily trigger googlevideo's per-IP heuristic.
  await new Promise(r => setTimeout(r, 1500));

  console.log('\n============================================================');
  console.log(' 50MB THROTTLE TEST (Range: bytes=0-52428800)');
  console.log('============================================================');
  const big = await fetchRange(winner.url, 0, 52428800);
  const fiftyMB = 50 * 1024 * 1024;
  let verdict = 'UNKNOWN';
  let totalFromRange = null;
  const cm = /bytes\s+\d+-\d+\/(\d+)/i.exec(big.contentRange || '');
  if (cm) totalFromRange = +cm[1];
  if (big.status === 206) {
    if (big.bytes >= fiftyMB) verdict = 'PASS - throttle BYPASSED (got full 50MB)';
    else if (totalFromRange != null && totalFromRange < fiftyMB && big.bytes >= totalFromRange) {
      verdict = 'PASS - throttle BYPASSED (file is only ' + totalFromRange + ' bytes; got all of it)';
    } else if (totalFromRange != null && totalFromRange < fiftyMB) {
      verdict = 'PARTIAL - file is ' + totalFromRange + ' bytes but only got ' + big.bytes;
    } else {
      verdict = 'PARTIAL - got 206 but only ' + big.bytes + ' bytes (out of ' + (totalFromRange || '?') + ')';
    }
  } else {
    verdict = 'FAIL - HTTP ' + big.status + ' (throttled/bad)';
  }
  console.log(' HTTP ' + big.status + ' | bytes=' + big.bytes + ' | contentRange=' + big.contentRange);
  if (big.body) console.log(' body (first 500): ' + big.body.slice(0, 500));
  console.log(' VERDICT: ' + verdict);

  // Cumulative throttle test: fetch the full file 3 times back-to-back.
  // 3 x ~12MB = ~36MB cumulative, which exceeds the ~23MB per-IP throttle.
  // If the URL truly bypasses the throttle, the fetches should return 206
  // with the full file. (Occasional HTTP 200 + tiny body is googlevideo's
  // rate-limit on rapid back-to-back requests, NOT the 403 throttle.)
  console.log('\n============================================================');
  console.log(' CUMULATIVE THROTTLE TEST (3x full-file fetch = ~36MB, exceeds 23MB limit)');
  console.log('============================================================');
  let okCount = 0;
  for (let i = 1; i <= 3; i++) {
    const r = await fetchRange(winner.url, 0, 52428800);
    const pass = r.status === 206 && (totalFromRange == null || r.bytes >= (totalFromRange || 0));
    console.log(' fetch #' + i + ': HTTP ' + r.status + ' bytes=' + r.bytes + (pass ? ' OK' : ' (non-206)'));
    if (r.body) console.log('   body: ' + r.body.slice(0, 200).replace(/\s+/g, ' '));
    if (pass) okCount++;
    await new Promise(r => setTimeout(r, 1500));  // longer gap to avoid rate-limit
  }
  console.log(' CUMULATIVE VERDICT: ' + okCount + '/3 fetches returned 206 with full file');
  console.log('   (The 403 throttle would show as 0/3. Occasional non-206 is just');
  console.log('    googlevideo rate-limiting rapid successive requests.)');

  console.log('\n============================================================');
  console.log(' FINAL');
  console.log('============================================================');
  console.log('Working approach: ' + winner.approach);
  console.log('');
  console.log('The signature decipher pipeline (names rotate per base.js build,');
  console.log('discovered at runtime):');
  console.log('  fnB(Ya-eq)=' + pipe.fnB + '  fnA(xX-eq)=' + pipe.fnA + '  fnC(Of-eq)=' + pipe.fnC);
  console.log('');
  console.log('Working URL-building code:');
  console.log('  // 1) decipher the sig through the 3-stage pipeline:');
  console.log('  const step1 = player.__' + pipe.fnB + '(' + pipe.nums.nB1 + ', ' + pipe.nums.nB2 + ', parts.s);');
  console.log('  const step2 = player.__' + pipe.fnA + '(' + pipe.nums.nA1 + ', ' + pipe.nums.nA2 + ', step1);');
  console.log('  const sig   = player.__' + pipe.fnC + '(' + pipe.nums.nC1 + ', ' + pipe.nums.nC2 + ', step2);');
  console.log('  // 2) build URL via RAW concat (sig is already URL-encoded; do NOT');
  console.log('  //    use URLSearchParams or g.sh.mk() -- both corrupt the encoding):');
  console.log("  const raw = parts.url + '&alr=yes&' + parts.sp + '=' + sig;");
  console.log('  // 3) descramble the n param (ESSENTIAL: original n -> 403):');
  console.log('  const finalUrl = descrambleUrl(raw, transformFn);');
  console.log('');
  console.log('Key gotchas:');
  console.log('  * parts.url is ALREADY correctly URL-encoded by URLSearchParams.');
  console.log('    Do NOT call decodeURIComponent(parts.url) -- it over-decodes.');
  console.log('  * The deciphered sig is ALREADY URL-encoded (fnC calls');
  console.log('    encodeURIComponent internally). Append it via raw string concat.');
  console.log('  * g.sh.mk() does NOT URL-encode values -- its output is malformed.');
  console.log('  * The n param MUST be descrambled. Original n -> HTTP 403.');
  process.exit(verdict.startsWith('PASS') ? 0 : 2);
})().catch(e => {
  console.error('crack_sig crashed:', e);
  process.exit(1);
});
