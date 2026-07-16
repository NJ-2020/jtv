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
const vm = require('vm');
const { URL } = require('url');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';

function httpsGetText(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' } }, res => {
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
  const m = /new\s+[A-Za-z0-9_$]+\.([A-Za-z0-9_$]+)\([^())]*\)\)\.get\("n"\)/.exec(src);
  return m ? m[1] : null;
}

// Evaluate base.js and return a function (fullUrl) => descrambledN | null.
function compileTransform(baseJsSource) {
  const prop = findTransformProp(baseJsSource);
  if (!prop) throw new Error('n-transform invocation (new g.X(x,!0)).get("n") not found');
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

  const ctx = vm.createContext(sandbox);
  vm.runInContext(baseJsSource, ctx, { timeout: 20000, filename: 'base.js' });

  const player = sandbox._yt_player;
  if (!player || typeof player[prop] !== 'function') {
    throw new Error('n-transform class _yt_player.' + prop + ' not found after eval');
  }
  const WM = player[prop];
  // Smoke test: prove the machinery actually descrambles.
  const probe = new WM('https://x.googlevideo.com/videoplayback?n=ABCDEFGHIJKLM&x=1', true).get('n');
  if (!probe || probe === 'ABCDEFGHIJKLM') {
    throw new Error('n-transform smoke test failed (prop=' + prop + ', got: ' + probe + ')');
  }
  return function transform(fullUrl) {
    return new WM(fullUrl, true).get('n');
  };
}

// ---- caches ----
let jsUrlCache = { url: null, at: 0 };
const JSURL_TTL = 30 * 60 * 1000; // 30 min: base.js hash rotates on the order of hours/days.
let transformCache = { hash: null, fn: null };
let inflight = null; // de-dupe concurrent (re)loads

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

// Returns the compiled transform fn, or null if unavailable (caller must
// fall back to leaving URLs unchanged).
async function ensureTransform(videoId) {
  try {
    const jsUrl = await resolveJsUrl(videoId);
    const hash = hashOfJsUrl(jsUrl);
    if (transformCache.fn && transformCache.hash === hash) return transformCache.fn;
    if (inflight && inflight.hash === hash) return inflight.promise;

    const promise = (async () => {
      const src = await httpsGetText(jsUrl);
      const fn = compileTransform(src);
      transformCache = { hash, fn };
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

// Descramble the `n` param on every format URL in-place.
// `formatsGroups` is an array of arrays (e.g., [videos, audios]); each item
// must have a `.url` string. Safe & idempotent-ish; leaves URLs unchanged on
// any failure.
async function descrambleFormats(videoId, ...formatsGroups) {
  const transformFn = await ensureTransform(videoId);
  if (!transformFn) return; // graceful fallback: leave everything unchanged
  for (const group of formatsGroups) {
    if (!group) continue;
    for (const f of group) {
      if (f && typeof f.url === 'string') f.url = descrambleUrl(f.url, transformFn);
    }
  }
}

module.exports = {
  descrambleFormats,
  descrambleUrl,
  ensureTransform,
  extractJsUrl,
  compileTransform,
  findTransformProp,
  hashOfJsUrl,
  _state: () => ({ jsUrlCache, transformHash: transformCache.hash })
};
