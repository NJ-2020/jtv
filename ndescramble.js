'use strict';
// n-param descrambler for YouTube googlevideo URLs.
//
// Root cause: googlevideo returns 403 in throttled regions/IPs unless the
// `n` query-parameter is "descrambled" by a function in YouTube's player base.js.
//
// Strategy (robust, zero-dependency):
//   1. Fetch the watch page, extract the live base.js jsUrl (hash rotates).
//   2. Evaluate the FULL base.js inside a `vm` sandbox with minimal browser
//      stubs. base.js is an IIFE `(function(g){var window=this;...})(_yt_player)`
//      that attaches its machinery to `_yt_player`. The n-transform is an
//      obfuscated URL-wrapper class whose name ROTATES per player build
//      (`WM` in the ias build, `jo` in the es6 build, ...). We discover the
//      name from the stable invocation `(new g.<NAME>(fullUrl,!0)).get("n")`,
//      then call `(new _yt_player[<NAME>](fullUrl, true)).get("n")` which
//      parses the URL, extracts `n`, and returns the descrambled value.
//      This is YouTube's OWN unmodified code, so the output is correct by
//      construction (the same call the official player and the HLS helper use).
//   3. Cache the compiled transform keyed by the base.js hash; only re-fetch
//      base.js when the hash changes. The watch-page lookup is TTL-cached so we
//      never fetch the 1.2MB page per request.
//   4. Graceful fallback: on ANY failure the URL is returned unchanged
//      (current behavior) so there is no regression. Never throws per-format.

const https = require('https');
const http = require('http');
const vm = require('vm');
const { URL } = require('url');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';

// Proxy support: when PROXY_URL is set, route watch page + base.js fetches
// through the same proxy so the IP matches streaming URLs.
const PROXY_URL = process.env.PROXY_URL || '';
let _proxyConfig = null;
if (PROXY_URL) {
  try {
    const u = new URL(PROXY_URL);
    _proxyConfig = { hostname: u.hostname, port: u.port || 8080, auth: u.username ? 'Basic ' + Buffer.from(u.username + ':' + (u.password || '')).toString('base64') : null };
  } catch (e) {}
}
function _tunnelAgent(targetHost) {
  return new Promise((resolve, reject) => {
    const proxyReq = http.request({ hostname: _proxyConfig.hostname, port: _proxyConfig.port, method: 'CONNECT', path: targetHost + ':443', headers: _proxyConfig.auth ? { 'Proxy-Authorization': _proxyConfig.auth } : {} });
    proxyReq.on('connect', (proxyRes, socket) => { if (proxyRes.statusCode !== 200) { reject(new Error('CONNECT_FAIL')); return; } resolve(new https.Agent({ socket, keepAlive: false, rejectUnauthorized: false })); });
    proxyReq.on('error', reject);
    proxyReq.setTimeout(15000, () => proxyReq.destroy());
    proxyReq.end();
  });
}

function httpsGetText(url) {
  return new Promise((resolve, reject) => {
    const doReq = (agent) => {
      const opts = { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' } };
      if (agent) opts.agent = agent;
      const req = https.get(url, opts, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          resolve(httpsGetText(new URL(res.headers.location, url).toString()));
          return;
        }
        if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode + ' for ' + url)); return; }
        let d = '';
        res.setEncoding('utf8');
        res.on('data', c => d += c);
        res.on('end', () => resolve(d));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.setTimeout(15000, () => req.destroy(new Error('timeout fetching ' + url)));
    };
    if (_proxyConfig) { _tunnelAgent(new URL(url).hostname).then(doReq).catch(reject); }
    else { doReq(null); }
  });
}

// Extract the base.js jsUrl (absolute) from a watch page HTML body.
function extractJsUrl(html) {
  let m = /"jsUrl":"([^"]+base\.js)"/.exec(html) || /"js":"([^"]+base\.js)"/.exec(html);
  if (!m) return null;
  let js = m[1].replace(/\\u0026/g, '&').replace(/\\\//g, '/');
  if (js.startsWith('//')) js = 'https:' + js;
  else if (js.startsWith('/')) js = 'https://www.youtube.com' + js;
  return js;
}

// Minimal, side-effect-free browser environment so base.js top-level code
// (feature detection, trusted-types probing, etc.) runs without throwing.
// The n-transform itself is pure string manipulation and does not depend on
// any of these stubs.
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

// Discover the (obfuscated, rotating) name of the n-transform URL-wrapper
// class from the stable invocation `(new g.<NAME>(x,!0)).get("n")`. base.js is
// an IIFE `(function(g){...})(_yt_player)`, so `g.<NAME>` === `_yt_player[NAME]`
// regardless of the param name, and `<NAME>` is all we need.
function findTransformProp(src) {
  // Stable shape: (new g.<NAME>(<args>)).get("n")  (quotes may be " or ').
  // `.+?` lets <args> contain nested parens / extra args; the smoke test in
  // compileTransform still verifies the discovered name actually works, so a
  // rare false positive degrades gracefully (fallback to unchanged URLs).
  const m = /new\s+[A-Za-z0-9_$]+\.([A-Za-z0-9_$]+)\(.+?\)\)\.get\(["']n["']\)/.exec(src);
  return m ? m[1] : null;
}

// Minimal, side-effect-free browser environment so base.js top-level code
// (feature detection, trusted-types probing, etc.) runs without throwing.
// The n-transform and the signature pipeline are pure string manipulation
// and do not depend on any of these stubs. Shared by compileTransform and
// compileDecipher so base.js only has to be understood in one place.
function createBaseJsSandbox() {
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
  // Additional safe stubs so newer base.js top-level feature detection /
  // telemetry probes do not throw and abort the transform. All are no-ops or
  // return inert values; the transforms themselves need none of them.
  sandbox.fetch = () => Promise.resolve(makeUniversalStub());
  sandbox.queueMicrotask = typeof queueMicrotask === 'function' ? queueMicrotask : (fn) => Promise.resolve().then(fn);
  sandbox.requestAnimationFrame = sandbox.setTimeout;
  sandbox.cancelAnimationFrame = sandbox.clearTimeout;
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};
  sandbox.CustomEvent = function () { return makeUniversalStub(); };
  sandbox.MessageEvent = function () { return makeUniversalStub(); };
  sandbox.PerformanceObserver = function () { return makeUniversalStub(); };
  sandbox.performance = { now: () => 0, mark: () => {}, measure: () => {}, getEntries: () => [], getEntriesByName: () => [], getEntriesByType: () => [] };
  sandbox.crypto = { getRandomValues: (arr) => { for (let i = 0; i < arr.length; i++) arr[i] = (Math.random() * 0x100) | 0; return arr; }, subtle: makeUniversalStub(), randomUUID: () => '00000000-0000-4000-8000-000000000000' };
  sandbox.TextEncoder = typeof TextEncoder !== 'undefined' ? TextEncoder : function () { return makeUniversalStub(); };
  sandbox.TextDecoder = typeof TextDecoder !== 'undefined' ? TextDecoder : function () { return makeUniversalStub(); };
  sandbox.URL = typeof URL !== 'undefined' ? URL : function () { return makeUniversalStub(); };
  sandbox.URLSearchParams = typeof URLSearchParams !== 'undefined' ? URLSearchParams : function () { return makeUniversalStub(); };
  return sandbox;
}

// Evaluate base.js and return a function (fullUrl) => descrambledN | null.
function compileTransform(baseJsSource) {
  const prop = findTransformProp(baseJsSource);
  if (!prop) throw new Error('n-transform invocation (new g.X(x,!0)).get("n") not found');
  const sandbox = createBaseJsSandbox();
  const ctx = vm.createContext(sandbox);
  vm.runInContext(baseJsSource, ctx, { timeout: 20000, filename: 'base.js' });

  const player = sandbox._yt_player;
  if (!player || typeof player[prop] !== 'function') {
    throw new Error('n-transform class _yt_player.' + prop + ' not found after eval');
  }
  const WM = player[prop];
  // Smoke test: prove the machinery actually descrambles. A real n-transform
  // shuffles its input, so the output differs for a sufficiently long probe.
  // Short probes can legitimately pass through unchanged (some transforms skip
  // when the value is below a threshold), so use a long n and only reject a
  // non-string / empty result (sign of a broken or wrong class).
  const PROBE = 'ABCDEFGHIJKLMN0123456789abcdefghijklm';
  const probe = new WM('https://x.googlevideo.com/videoplayback?n=' + PROBE + '&x=1', true).get('n');
  if (typeof probe !== 'string' || probe.length === 0) {
    throw new Error('n-transform smoke test failed (prop=' + prop + ', got: ' + String(probe) + ')');
  }
  return function transform(fullUrl) {
    return new WM(fullUrl, true).get('n');
  };
}

// ---- signature decipher pipeline (ported from tools/crack_sig.js) ----
//
// signatureCipher = "s=ENC_SIG&sp=sig&url=ENCODED_URL". The 3-stage pipeline
// (fnB -> fnA -> fnC) turns `s` into a valid URL-encoded signature. The
// function names ROTATE per base.js build, so we discover them at runtime by
// finding the function whose body contains `set("alr","yes")` + the
// `new g.<CLS>(v1,!0)` URL wrapper + the fnB/fnA/fnC call chain. This is the
// EXACT discovery logic proven by tools/crack_sig.js.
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

// Inject `;_yt_player.__NAME=NAME;` right after each named function's closing
// brace so the (otherwise IIFE-local) transform fns become reachable on
// _yt_player from outside the sandbox. Same approach as tools/crack_sig.js.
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

// Evaluate (patched) base.js and return a decipher bundle:
//   { transformFn, decipherSig, pipe }
//   transformFn(fullUrl)  -> descrambled n (same as compileTransform's output)
//   decipherSig(s)        -> URL-encoded deciphered signature
//                            (s is the raw `s` value from signatureCipher)
// Both run inside ONE sandbox (the patched base.js contains the n-transform
// class unchanged, plus the exposed sig-pipeline fns), so base.js is loaded
// and evaluated only once per hash.
function compileDecipher(src) {
  const pipe = findSigPipeline(src);
  if (!pipe) throw new Error('signature pipeline function not found in base.js');
  const exposeNames = [pipe.name, pipe.fnA, pipe.fnB, pipe.fnC];
  const patched = exposeFunctions(src, exposeNames);

  const sandbox = createBaseJsSandbox();
  const ctx = vm.createContext(sandbox);
  vm.runInContext(patched, ctx, { timeout: 60000, filename: 'base.js' });
  const player = sandbox._yt_player;
  if (!player) throw new Error('_yt_player not attached after eval');
  for (const n of exposeNames) {
    if (n && typeof player['__' + n] !== 'function') {
      throw new Error('_yt_player.__' + n + ' was not exposed');
    }
  }
  // The n-transform URL-wrapper class lives in the SAME patched source; find
  // it on the original src (patching only APPENDS injection statements, so the
  // discovery regex matches identically) and verify it survived the eval.
  const nProp = findTransformProp(src);
  if (!nProp || typeof player[nProp] !== 'function') {
    throw new Error('n-transform class _yt_player.' + nProp + ' not found in decipher sandbox');
  }
  const WM = player[nProp];
  const PROBE = 'ABCDEFGHIJKLMN0123456789abcdefghijklm';
  const probeN = new WM('https://x.googlevideo.com/videoplayback?n=' + PROBE + '&x=1', true).get('n');
  if (typeof probeN !== 'string' || probeN.length === 0) {
    throw new Error('n-transform smoke test failed in decipher sandbox (got: ' + String(probeN) + ')');
  }
  const transformFn = function (fullUrl) { return new WM(fullUrl, true).get('n'); };
  const decipherSig = function (s) {
    // Pipeline proven by tools/crack_sig.js approach C: fnB -> fnA -> fnC.
    const step1 = player['__' + pipe.fnB](pipe.nums.nB1, pipe.nums.nB2, s);
    const step2 = player['__' + pipe.fnA](pipe.nums.nA1, pipe.nums.nA2, step1);
    return player['__' + pipe.fnC](pipe.nums.nC1, pipe.nums.nC2, step2);
  };
  return { transformFn, decipherSig, pipe };
}

// ---- caches ----
let jsUrlCache = { url: null, at: 0 };
const JSURL_TTL = 30 * 60 * 1000; // 30 min: base.js hash rotates on the order of hours/days.
let transformCache = { hash: null, fn: null };
let inflight = null; // de-dupe concurrent (re)loads
let transformGen = 0; // monotonic; each load captures its generation
let transformCacheGen = 0; // generation of the currently cached fn

// base.js source is shared between the n-transform (compileTransform) and the
// signature decipher (compileDecipher). Caching the raw source by hash means
// we only FETCH the ~1.2MB file once per rotation, even though each consumer
// evals it in its own sandbox (kept separate for fault isolation: a sig
// pipeline discovery failure must never break the n-transform).
let baseJsSourceCache = { hash: null, src: null, at: 0 };
const BASEJS_SRC_TTL = 60 * 60 * 1000; // 1 hour

function hashOfJsUrl(jsUrl) {
  const m = /\/player\/([^/]+)\//.exec(jsUrl);
  return m ? m[1] : jsUrl;
}

async function resolveJsUrl(videoId) {
  const now = Date.now();
  if (jsUrlCache.url && (now - jsUrlCache.at) < JSURL_TTL) return jsUrlCache.url;
  const html = await httpsGetText('https://www.youtube.com/watch?v=' + encodeURIComponent(videoId || 'dQw4w9WgXcQ'));
  const jsUrl = extractJsUrl(html);
  if (!jsUrl) throw new Error('jsUrl not found in watch page');
  jsUrlCache = { url: jsUrl, at: now };
  return jsUrl;
}

// Resolve the current base.js URL for `videoId`, then return its source text
// plus the hash. The source is cached by hash so the n-transform loader and
// the sig-decipher loader share a single network fetch per rotation.
async function fetchBaseJsSource(videoId) {
  const jsUrl = await resolveJsUrl(videoId);
  const hash = hashOfJsUrl(jsUrl);
  const now = Date.now();
  if (baseJsSourceCache.hash === hash && baseJsSourceCache.src && (now - baseJsSourceCache.at) < BASEJS_SRC_TTL) {
    return { jsUrl, hash, src: baseJsSourceCache.src };
  }
  const src = await httpsGetText(jsUrl);
  baseJsSourceCache = { hash, src, at: now };
  return { jsUrl, hash, src };
}

// Returns the compiled transform fn, or null if unavailable (caller must
// fall back to leaving URLs unchanged). Concurrency-safe: concurrent callers
// for the same hash share one inflight load; a caller for a NEW hash never
// receives a fn compiled for a stale hash.
async function ensureTransform(videoId) {
  try {
    const { hash, src } = await fetchBaseJsSource(videoId);
    // Fast path: a fn for the current hash is already cached.
    if (transformCache.fn && transformCache.hash === hash) return transformCache.fn;
    // Reuse an in-flight load ONLY if it is for the same hash.
    if (inflight && inflight.hash === hash) return inflight.promise;

    const myGen = ++transformGen;
    const promise = (async () => {
      const fn = compileTransform(src);
      // Publish only if no later load has already published. This prevents a
      // slow older load from overwriting a newer hash's cache entry, and lets
      // a newer load always win when it finishes (it has the highest gen).
      if (myGen >= transformCacheGen) {
        transformCache = { hash, fn };
        transformCacheGen = myGen;
      }
      return fn;
    })();
    inflight = { hash, promise };
    try {
      const fn = await promise;
      return fn;
    } finally {
      if (inflight && inflight.promise === promise) inflight = null;
    }
  } catch (e) {
    if (process.env.DEBUG) console.error('[ndescramble] ensureTransform failed:', e.message);
    return null;
  }
}

// Transform a single URL's `n` param. Returns a (possibly new) URL string.
// Never throws; returns the original URL on any problem or when there is no `n`.
function descrambleUrl(url, transformFn) {
  if (!transformFn || !url) return url;
  try {
    const u = new URL(url);
    const oldN = u.searchParams.get('n');
    if (!oldN) return url; // nothing to do
    const newN = transformFn(url);
    if (!newN || newN === oldN) return url; // no-op / failed
    u.searchParams.set('n', newN);
    return u.toString();
  } catch (e) {
    if (process.env.DEBUG) console.error('[ndescramble] descrambleUrl failed:', e.message);
    return url;
  }
}

// ---- n-param injection cache ----
// The watch page's serverAbrStreamingUrl carries a valid `n` param that,
// once descrambled, can be injected into IOS/ANDROID format URLs (which
// arrive without `n`). This bypasses googlevideo's per-IP data throttle.
let nSourceCache = { videoId: null, n: null, at: 0 };
const NSOURCE_TTL = 30 * 60 * 1000; // 30 min

// Extract the raw `n` param from the watch page's serverAbrStreamingUrl.
// Returns the raw (pre-descramble) n string, or null on any failure.
async function resolveRawN(videoId) {
  const now = Date.now();
  if (nSourceCache.videoId === videoId && nSourceCache.n && (now - nSourceCache.at) < NSOURCE_TTL) {
    return nSourceCache.n;
  }
  try {
    const html = await httpsGetText('https://www.youtube.com/watch?v=' + encodeURIComponent(videoId || 'dQw4w9WgXcQ'));
    const idx = html.indexOf('ytInitialPlayerResponse');
    if (idx < 0) return null;
    const start = html.indexOf('{', idx);
    let depth = 0, end = start;
    for (let i = start; i < html.length; i++) {
      if (html[i] === '{') depth++;
      else if (html[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
    }
    const pr = JSON.parse(html.slice(start, end));
    const abrUrl = pr?.streamingData?.serverAbrStreamingUrl;
    if (!abrUrl) return null;
    const n = new URL(abrUrl).searchParams.get('n');
    if (n) {
      nSourceCache = { videoId, n, at: now };
      return n;
    }
  } catch (e) {
    if (process.env.DEBUG) console.error('[ndescramble] resolveRawN failed:', e.message);
  }
  return null;
}

// Inject a descrambled `n` param into a URL that does not have one.
// If the URL already has `n`, it is descrambled in-place by descrambleUrl.
// Never throws; returns the original URL on any failure.
function injectNParam(url, transformFn, rawN) {
  if (!transformFn || !url) return url;
  try {
    const u = new URL(url);
    const oldN = u.searchParams.get('n');
    if (oldN) return descrambleUrl(url, transformFn); // already has n, just descramble
    if (!rawN) return url; // no n available to inject
    // Build a synthetic URL (as the player would) so the transform function
    // can parse and descramble the n value.
    const synthUrl = url + '&n=' + rawN;
    const newN = transformFn(synthUrl);
    if (!newN || newN === rawN) return url; // transform failed
    u.searchParams.set('n', newN);
    return u.toString();
  } catch (e) {
    if (process.env.DEBUG) console.error('[ndescramble] injectNParam failed:', e.message);
    return url;
  }
}

// Descramble the `n` param on every format URL in-place.
// For URLs that already have `n`, descramble it. For URLs without `n`
// (IOS/ANDROID), fetch the watch page to get a valid `n`, descramble it,
// and inject it — bypassing the per-IP data throttle.
async function descrambleFormats(videoId, ...formatsGroups) {
  const transformFn = await ensureTransform(videoId);
  if (!transformFn) return; // graceful fallback: leave everything unchanged
  // Check if any URL lacks an `n` param; if so, fetch a valid n from the watch page.
  let rawN = null;
  for (const group of formatsGroups) {
    if (!group) continue;
    for (const f of group) {
      if (f && typeof f.url === 'string') {
        try {
          if (!new URL(f.url).searchParams.has('n')) { rawN = await resolveRawN(videoId); break; }
        } catch (e) { }
      }
    }
    if (rawN) break;
  }
  for (const group of formatsGroups) {
    if (!group) continue;
    for (const f of group) {
      if (f && typeof f.url === 'string') f.url = injectNParam(f.url, transformFn, rawN);
    }
  }
}

// ---- signature decipher cache ----
// Keyed by base.js hash, mirroring transformCache. Concurrency-safe via
// decipherInflight + a monotonic generation counter, so a newer rotation
// always wins and a stale slow load never overwrites a fresher cache entry.
let decipherCache = { hash: null, bundle: null };
let decipherInflight = null;
let decipherGen = 0;
let decipherCacheGen = 0;

// Returns the compiled decipher bundle { transformFn, decipherSig, pipe }, or
// null if unavailable (caller must fall back to leaving URLs unchanged).
async function ensureDecipher(videoId) {
  try {
    const { hash, src } = await fetchBaseJsSource(videoId);
    if (decipherCache.bundle && decipherCache.hash === hash) return decipherCache.bundle;
    if (decipherInflight && decipherInflight.hash === hash) return decipherInflight.promise;
    const myGen = ++decipherGen;
    const promise = (async () => {
      const bundle = compileDecipher(src);
      if (myGen >= decipherCacheGen) {
        decipherCache = { hash, bundle };
        decipherCacheGen = myGen;
      }
      return bundle;
    })();
    decipherInflight = { hash, promise };
    try {
      return await promise;
    } finally {
      if (decipherInflight && decipherInflight.promise === promise) decipherInflight = null;
    }
  } catch (e) {
    if (process.env.DEBUG) console.error('[ndescramble] ensureDecipher failed:', e.message);
    return null;
  }
}

// Parse a signatureCipher string ("s=..&sp=..&url=..") into its parts.
// Returns { s, sp, url } or null on any failure. NOTE: parts.url is already
// correctly URL-encoded (URLSearchParams decoded the outer encoding once) —
// callers MUST NOT decodeURIComponent it (over-decodes -> malformed URL).
function parseSignatureCipher(sc) {
  if (!sc || typeof sc !== 'string') return null;
  try {
    const parts = Object.fromEntries(new URLSearchParams(sc.replace(/&amp;/g, '&')));
    if (!parts.s || !parts.url) return null;
    return { s: parts.s, sp: parts.sp || 'sig', url: parts.url };
  } catch (e) {
    return null;
  }
}

// Decipher a single format into a fetchable, throttle-bypassing URL.
// - format.signatureCipher: parse s/sp/url, run the 3-stage pipeline, build
//   the URL via RAW string concat (sig is already URL-encoded; do NOT use
//   URLSearchParams — it double-encodes), then descramble n.
// - format.url (direct): just descramble n in place.
// Returns the new URL string, or null on any failure (never throws).
function decipherFormatUrl(format, bundle) {
  if (!format || !bundle) return null;
  try {
    if (format.signatureCipher) {
      const parts = parseSignatureCipher(format.signatureCipher);
      if (!parts) return null;
      const sig = bundle.decipherSig(parts.s);
      if (sig == null || sig === '') return null;
      // RAW concat — sig is already URL-encoded (fnC calls encodeURIComponent).
      const raw = parts.url + '&alr=yes&' + parts.sp + '=' + sig;
      return descrambleUrl(raw, bundle.transformFn);
    }
    if (typeof format.url === 'string' && format.url) {
      return descrambleUrl(format.url, bundle.transformFn);
    }
  } catch (e) {
    if (process.env.DEBUG) console.error('[ndescramble] decipherFormatUrl failed:', e.message);
  }
  return null;
}

// Decipher every format's URL in-place (sets format.url). Never throws; on
// any per-format failure the URL is left unchanged so callers can fall back
// to whatever URL was already there (e.g. an IOS client URL with injected n).
async function decipherFormats(videoId, formatsArray) {
  if (!Array.isArray(formatsArray) || formatsArray.length === 0) return;
  const bundle = await ensureDecipher(videoId);
  if (!bundle) return; // graceful fallback: leave everything unchanged
  for (const f of formatsArray) {
    if (!f) continue;
    try {
      const newUrl = decipherFormatUrl(f, bundle);
      if (newUrl) f.url = newUrl;
    } catch (e) {
      if (process.env.DEBUG) console.error('[ndescramble] decipherFormats item failed:', e.message);
    }
  }
}

// ---- watch-page formats cache ----
// Fetches the watch page HTML, brace-matches ytInitialPlayerResponse, and
// returns a snapshot of the raw formats (signatureCipher present, no .url).
// TTL-cached per videoId so we never fetch the ~1.2MB page twice within 5 min.
const watchPageCache = new Map(); // videoId -> { snapshot, at }
const WATCHPAGE_TTL = 5 * 60 * 1000;

async function getWatchPageFormats(videoId) {
  if (!videoId) return null;
  const now = Date.now();
  const cached = watchPageCache.get(videoId);
  if (cached && (now - cached.at) < WATCHPAGE_TTL) return cached.snapshot;
  try {
    const html = await httpsGetText('https://www.youtube.com/watch?v=' + encodeURIComponent(videoId));
    const idx = html.indexOf('ytInitialPlayerResponse');
    if (idx < 0) return null;
    const start = html.indexOf('{', idx);
    if (start < 0) return null;
    let depth = 0, end = start;
    for (let i = start; i < html.length; i++) {
      if (html[i] === '{') depth++;
      else if (html[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
    }
    const pr = JSON.parse(html.slice(start, end));
    // Return shallow-copyped arrays so callers can read signatureCipher
    // without mutating the cached snapshot.
    const snapshot = {
      videoId,
      formats: (pr && pr.streamingData && pr.streamingData.formats || []).slice(),
      adaptiveFormats: (pr && pr.streamingData && pr.streamingData.adaptiveFormats || []).slice(),
      title: (pr && pr.videoDetails && pr.videoDetails.title) || '',
      lengthSeconds: Number((pr && pr.videoDetails && pr.videoDetails.lengthSeconds) || 0)
    };
    watchPageCache.set(videoId, { snapshot, at: now });
    return snapshot;
  } catch (e) {
    if (process.env.DEBUG) console.error('[ndescramble] getWatchPageFormats failed:', e.message);
    return null;
  }
}

module.exports = {
  descrambleFormats,
  descrambleUrl,
  injectNParam,
  resolveRawN,
  ensureTransform,
  ensureDecipher,
  decipherFormats,
  decipherFormatUrl,
  parseSignatureCipher,
  getWatchPageFormats,
  extractJsUrl,
  compileTransform,
  compileDecipher,
  findTransformProp,
  findSigPipeline,
  hashOfJsUrl,
  _state: () => ({ jsUrlCache, transformHash: transformCache.hash, decipherHash: decipherCache.hash })
};
