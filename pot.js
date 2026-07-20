'use strict';
// PO Token provider - generates proof-of-origin tokens via bgutil-ytdlp-pot-provider.
//
// Root cause: YouTube throttles IOS/ANDROID streaming URLs to ~8-23MB per video.
// The throttle is bypassed only when the googlevideo URL carries a valid `pot`
// (proof-of-origin) param, which proves the request came from a real browser
// that solved YouTube's BotGuard challenge.
//
// This module calls a bgutil-ytdlp-pot-provider Docker sidecar to generate
// PO tokens. Start it with:
//   docker run -d --name bgutil -p 4416:4416 brainicism/bgutil-ytdlp-pot-provider:latest
//
// The PO_TOKEN_URL env var can override the default endpoint.

const http = require('http');
const { URL } = require('url');

const POT_URL = process.env.POT_URL || 'http://127.0.0.1:4416';

// Cache: visitorData -> { poToken, visitorData, expiresAt }
const potCache = new Map();
const POT_TTL = 10 * 60 * 1000; // 10 minutes

// Only cache SUCCESS (true). Failures are re-probed each call so bgutil
// can come online after the server starts.
let enabled = null;
let enabledAt = 0;

function isEnabled() {
  if (enabled === true && (Date.now() - enabledAt) < 60000) return Promise.resolve(true);
  return new Promise((resolve) => {
    const u = new URL(POT_URL);
    const req = http.request({ hostname: u.hostname, port: u.port, path: '/ping', method: 'GET', timeout: 3000 }, res => {
      const ok = (res.statusCode === 200);
      if (ok) { enabled = true; enabledAt = Date.now(); }
      else { enabled = null; }
      resolve(ok);
    });
    req.on('error', () => { enabled = null; resolve(false); });
    req.on('timeout', () => { enabled = null; req.destroy(); resolve(false); });
    req.end();
  });
}

// Get a visitorData + poToken pair from the bgutil provider.
// Returns { visitorData, poToken } or null on failure.
function getPoToken() {
  return new Promise((resolve) => {
    const u = new URL(POT_URL);
    const body = JSON.stringify({});
    const req = http.request({ hostname: u.hostname, port: u.port, path: '/get_pot', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, timeout: 60000 }, res => {
      let s = '';
      res.on('data', c => s += c);
      res.on('end', () => {
        try {
          const r = JSON.parse(s);
          if (r && r.poToken && r.contentBinding) {
            resolve({ visitorData: r.contentBinding, poToken: r.poToken });
          } else { resolve(null); }
        } catch (e) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.write(body); req.end();
  });
}

// Get a cached or fresh PO token session.
async function getSession() {
  const ok = await isEnabled();
  if (!ok) return null;
  const now = Date.now();
  // Check cache
  for (const [key, val] of potCache) {
    if (now < val.expiresAt) return val;
    potCache.delete(key);
  }
  // Fetch fresh
  const r = await getPoToken();
  if (!r) return null;
  r.expiresAt = now + POT_TTL;
  potCache.set(r.visitorData, r);
  return r;
}

module.exports = { getSession, isEnabled, POT_URL };