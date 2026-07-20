const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { descrambleFormats, getWatchPageFormats, decipherFormats } = require('./ndescramble');
const pot = require('./pot');
const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;

// ---- HTTP proxy support ----
// PROXY_URL routes ALL requests (API + streaming) through a proxy so the
// streaming URLs' IP param matches the proxy exit IP. This avoids both
// googlevideo IP-throttling and YouTube's bot-detection (LOGIN_REQUIRED).
const PROXY_URL = process.env.PROXY_URL || '';
let proxyConfig = null;
if (PROXY_URL) {
  try {
    const u = new URL(PROXY_URL);
    proxyConfig = { hostname: u.hostname, port: u.port || 8080, auth: u.username ? 'Basic ' + Buffer.from(u.username + ':' + (u.password || '')).toString('base64') : null };
    console.log('Using proxy:', proxyConfig.hostname + ':' + proxyConfig.port);
  } catch (e) { console.error('Invalid PROXY_URL:', e.message); }
}

function tunnelConnect(targetHost) {
  return new Promise((resolve, reject) => {
    const proxyReq = http.request({ hostname: proxyConfig.hostname, port: proxyConfig.port, method: 'CONNECT', path: targetHost + ':443', headers: proxyConfig.auth ? { 'Proxy-Authorization': proxyConfig.auth } : {} });
    proxyReq.on('connect', (proxyRes, socket) => {
      if (proxyRes.statusCode !== 200) { reject(new Error('CONNECT_FAIL:' + proxyRes.statusCode)); return; }
      resolve(socket);
    });
    proxyReq.on('error', reject);
    proxyReq.setTimeout(15000, () => { proxyReq.destroy(new Error('proxy connect timeout')); });
    proxyReq.end();
  });
}

function makeProxyAgent(targetHost) {
  return tunnelConnect(targetHost).then(socket => new https.Agent({ socket, keepAlive: false, rejectUnauthorized: false }));
}

const UA_BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';
const UA_IOS = 'com.google.ios.youtube/20.29.4 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X)';
const UA_WEB = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';

function postYT(apiPath, body, extraHeaders) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const baseHeaders = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'User-Agent': UA_IOS, ...(extraHeaders || {}) };
    const doRequest = (agent) => {
      const req = https.request({
        hostname: 'www.youtube.com', path: apiPath, method: 'POST',
        headers: baseHeaders, ...(agent ? { agent } : {})
      }, res => {
        let d = '';
        res.on('data', c => d += c);
        res.on('end', () => { try { resolve(JSON.parse(d)); } catch(e) { reject(e); } });
      });
      req.on('error', reject);
      req.write(data);
      req.end();
    };
    if (proxyConfig) { makeProxyAgent('www.youtube.com').then(doRequest).catch(reject); }
    else { doRequest(null); }
  });
}

function search(query) {
  return postYT('/youtubei/v1/search?prettyPrint=false', {
    context: { client: { hl: 'en', gl: 'US', clientName: 'WEB', clientVersion: '2.20260606.02.00' } }, query
  });
}

const PLAYER_CLIENTS = [
  { name: 'IOS',
    client: { hl: 'en', gl: 'US', clientName: 'IOS', clientVersion: '20.29.4', deviceModel: 'iPhone16,2' } },
  { name: 'ANDROID',
    client: { hl: 'en', gl: 'US', clientName: 'ANDROID', clientVersion: '20.02.38', androidSdkVersion: 31, osVersion: '12', deviceModel: 'Pixel 6', userAgent: 'com.google.android.youtube/20.02.38 (Linux; U; Android 12) gzip' } },
  { name: 'TVHTML5',
    client: { hl: 'en', gl: 'US', clientName: 'TVHTML5', clientVersion: '7.20250101', tvAppVersion: '7.20250101' } },
  { name: 'WEB',
    client: { hl: 'en', gl: 'US', clientName: 'WEB', clientVersion: '2.20260606.02.00' } }
];

// WEB client with PO token - bypasses the 23MB throttle by returning URLs
// with a valid `pot` param. Requires bgutil-ytdlp-pot-provider running.
// IMPORTANT: the player API does NOT inject pot into the URLs it returns.
// We must append &pot=<sessionToken> to every googlevideo URL ourselves.
// This session token (bound to visitorData) is what unthrottles streaming.
async function playerWithPot(videoId) {
  const session = await pot.getSession();
  if (!session) return null;
  try {
    const client = { hl: 'en', gl: 'US', clientName: 'WEB', clientVersion: '2.20260715.04.00', visitorData: session.visitorData };
    const r = await postYT('/youtubei/v1/player?prettyPrint=false', {
      videoId,
      context: { client, serviceIntegrityDimensions: { poToken: session.poToken } },
      playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
      contentCheckOk: true, racyCheckOk: true
    }, { 'User-Agent': UA_WEB, 'Origin': 'https://www.youtube.com', 'Referer': 'https://www.youtube.com/' });
    if (isUsable(r)) { r.__pot = session.poToken; return r; }
  } catch (e) {}
  return null;
}

// Append the session PO token to a googlevideo URL so the CDN does not
// throttle it. Idempotent: skips URLs that already carry pot.
function appendPot(url, token) {
  if (!url || !token) return url;
  try {
    const u = new URL(url);
    if (u.searchParams.has('pot')) return url;
    u.searchParams.set('pot', token);
    return u.toString();
  } catch (e) { return url; }
}

function getVisitorData(client) {
  return postYT('/youtubei/v1/visitor?prettyPrint=false', { context: { client } })
    .then(r => r?.responseContext?.visitorData || r?.visitorData || null)
    .catch(() => null);
}

function isUsable(r) {
  const st = r?.playabilityStatus?.status;
  if (st && st !== 'OK') return false;
  const sd = r?.streamingData;
  if (!sd) return false;
  const fmts = [...(sd.formats || []), ...(sd.adaptiveFormats || [])];
  return fmts.some(f => f.url && f.mimeType && f.mimeType.startsWith('video/') && f.initRange);
}

async function player(videoId) {
  const tried = [];
  // Try WEB+POT first (unthrottled URLs) when bgutil is available
  const potR = await playerWithPot(videoId);
  if (potR) { tried.push({ client: 'WEB_POT', status: potR?.playabilityStatus?.status, usable: true }); return { r: potR, tried }; }
  tried.push({ client: 'WEB_POT', status: 'SKIP', usable: false });
  // Fall back to IOS/ANDROID (throttled after ~23MB without a valid pot)
  for (const entry of PLAYER_CLIENTS) {
    const note = { client: entry.name, status: null, usable: false };
    try {
      let client = entry.client;
      if (entry.name === 'WEB') {
        const vd = await getVisitorData(entry.client);
        if (vd) client = { ...entry.client, visitorData: vd };
      }
      const r = await postYT('/youtubei/v1/player?prettyPrint=false', {
        videoId,
        context: { client },
        playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
        contentCheckOk: true, racyCheckOk: true
      });
      const st = r?.playabilityStatus?.status;
      note.status = st || 'MISSING';
      note.usable = isUsable(r);
      tried.push(note);
      if (note.usable) {
        // Best-effort: tag the pot token onto the IOS/ANDROID response so
        // parsePlayer can append it to URLs. On IOS/ANDROID the pot usually
        // has no effect (the token is validated against the WEB session), but
        // it costs nothing and helps on some setups.
        const session = await pot.getSession();
        if (session && session.poToken) {
          r.__pot = session.poToken;
          if (process.env.DEBUG) console.error('POT attached to', entry.name, 'response');
        } else {
          if (process.env.DEBUG) console.error('POT session unavailable for', entry.name);
        }
        return { r, tried };
      }
    } catch (e) {
      note.error = e.message;
      tried.push(note);
    }
  }
  return { r: null, tried };
}

function parseSearch(r) {
  const items = r?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents?.[0]?.itemSectionRenderer?.contents || [];
  return items.filter(c => c.videoRenderer).map(c => {
    const v = c.videoRenderer, th = v.thumbnail?.thumbnails || [];
    return { videoId: v.videoId, title: v.title?.runs?.[0]?.text || '', thumbnail: th.length ? th[th.length - 1].url : '', channel: v.ownerText?.runs?.[0]?.text || '', views: v.viewCountText?.simpleText || '', duration: v.lengthText?.simpleText || '', published: v.publishedTimeText?.simpleText || '' };
  });
}

async function parsePlayer(r) {
  const videoId = r?.videoDetails?.videoId;
  const fmts = [...(r?.streamingData?.formats || []), ...(r?.streamingData?.adaptiveFormats || [])].filter(f => f.url);
  const videos = fmts.filter(f => f.mimeType?.startsWith('video/') && f.width).sort((a, b) => (b.height || 0) - (a.height || 0)).map(f => ({
    itag: f.itag, url: f.url, quality: f.qualityLabel || '', height: f.height, fps: f.fps, mimeType: f.mimeType,
    initRange: f.initRange || null, indexRange: f.indexRange || null, contentLength: f.contentLength || 0
  }));
  const audios = fmts.filter(f => f.mimeType?.startsWith('audio/')).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0)).map(f => ({
    itag: f.itag, url: f.url, quality: f.audioQuality || '', bitrate: f.bitrate, mimeType: f.mimeType,
    initRange: f.initRange || null, indexRange: f.indexRange || null, contentLength: f.contentLength || 0
  }));
  // Legacy n-descramble for IOS urls (injects n where missing). Acts as the
  // fallback for any itag we cannot upgrade below.
  await descrambleFormats(videoId, videos, audios);
  // PRIMARY source: decipher the watch page's signatureCipher URLs. These
  // carry a valid signature AND a descrambled n param, which together bypass
  // the ~23MB-per-IP throttle that the IOS-only URLs hit. For each IOS itag,
  // if a matching watch-page format (same itag) has a signatureCipher, run
  // the 3-stage decipher + n descramble and OVERWRITE the url. The init/index
  // ranges stay from the IOS format (they describe the same media bytes).
  // Failures are swallowed so we fall back to the IOS url above.
  if (videoId) {
    try {
      const wp = await getWatchPageFormats(videoId);
      const wpFmts = wp && [...(wp.formats || []), ...(wp.adaptiveFormats || [])];
      if (wpFmts && wpFmts.length) {
        // Shallow-clone each watch-page format that has a signatureCipher so
        // the cached snapshot is never mutated by decipherFormats (which sets
        // .url on each item). Cloning the full object also preserves the
        // metadata needed to append a muxed itag 18 below.
        const byItag = new Map();
        for (const wf of wpFmts) {
          if (wf && wf.itag && wf.signatureCipher && !byItag.has(wf.itag)) {
            byItag.set(wf.itag, Object.assign({}, wf));
          }
        }
        if (byItag.size) {
          await decipherFormats(videoId, Array.from(byItag.values()));
          for (const v of videos) {
            const d = byItag.get(v.itag);
            if (d && d.url) v.url = d.url;
          }
          for (const a of audios) {
            const d = byItag.get(a.itag);
            if (d && d.url) a.url = d.url;
          }
          // Muxed itag 18 (video+audio in one stream) straight from the watch
          // page for clients that cannot play separate tracks. IOS does not
          // expose itag 18, so append it when the decipher produced a URL and
          // it is not already in the list.
          const d18 = byItag.get(18);
          if (d18 && d18.url && !videos.some(v => v.itag === 18) && !audios.some(a => a.itag === 18)) {
            videos.push({
              itag: 18, url: d18.url,
              quality: d18.qualityLabel || '360p', height: d18.height || 360, fps: d18.fps || 30,
              mimeType: d18.mimeType || 'video/mp4',
              initRange: d18.initRange || null, indexRange: d18.indexRange || null,
              contentLength: d18.contentLength || 0
            });
          }
        }
      }
    } catch (e) {
      if (process.env.DEBUG) console.error('parsePlayer decipher upgrade failed:', e.message);
    }
  }
  // Apply the session PO token to every googlevideo URL. The player API does
  // NOT inject pot into the URLs it returns, so we must append &pot=<token>
  // ourselves. This is what unthrottles streaming past the ~23MB cap.
  // r.__pot is set by playerWithPot when the WEB+POT path succeeded.
  const poToken = r && r.__pot;
  if (process.env.DEBUG) console.error('parsePlayer poToken:', poToken ? poToken.slice(0, 20) : 'NONE');
  if (poToken) {
    for (const v of videos) v.url = appendPot(v.url, poToken);
    for (const a of audios) a.url = appendPot(a.url, poToken);
  }
  return { title: r?.videoDetails?.title || '', duration: Number(r?.videoDetails?.lengthSeconds || 0), videos, audios };
}

// ---- Player response cache + URL refresh mechanism ----
// googlevideo URLs die after ~23MB per video on a given IP (HTTP 403). To keep
// long streams alive we: (1) cache the parsed player response per videoId for a
// short TTL so segments reuse the same URLs, and (2) when a segment gets 403,
// re-call the player API to obtain FRESH URLs, re-descramble, and retry the
// same byte range. The original client URL never changes, so a urlRefreshMap
// remembers old-url -> latest-working-url so later segments skip straight to it.
const PLAYER_TTL = 5 * 60 * 1000;        // cache parsed formats for 5 min
const URLREFRESH_TTL = 5 * 60 * 1000;     // remember a refreshed url for 5 min
const playerCache = new Map();            // videoId -> { parsed, at, urls }
const urlToVideo = new Map();             // exact format url -> { videoId, itag }
const urlRefreshMap = new Map();          // client url -> { freshUrl, at }
const refreshInflight = new Map();        // "videoId:itag" -> Promise<freshUrl|null>

class PlayerError extends Error {
  constructor(body, httpStatus) { super((body && body.error) || 'PLAYER_ERROR'); this.httpStatus = httpStatus; this.body = body; this.isPlayer = true; }
}

function itagFromUrl(u) {
  try { return new URL(u).searchParams.get('itag'); } catch (e) { return null; }
}

// Build/refresh the reverse map (format url -> videoId+itag) for a parsed
// response. Removes any previously stored urls for this entry to keep the map
// bounded and stale-free. Returns the list of urls now mapped.
function indexFormats(videoId, parsed, prevUrls) {
  if (prevUrls) for (const u of prevUrls) urlToVideo.delete(u);
  const newUrls = [];
  for (const f of [...(parsed.videos || []), ...(parsed.audios || [])]) {
    if (f && f.url) { urlToVideo.set(f.url, { videoId, itag: f.itag }); newUrls.push(f.url); }
  }
  return newUrls;
}

// Cached player lookup with the same validation/error semantics as the old
// inline handler. `force` bypasses the cache (used by refresh).
async function getCachedPlayer(videoId, opts) {
  const force = opts && opts.force;
  const now = Date.now();
  if (!force) {
    const hit = playerCache.get(videoId);
    if (hit && (now - hit.at) < PLAYER_TTL) return hit.parsed;
  }
  const { r, tried } = await player(videoId);
  if (!r) throw new PlayerError({ error: 'NO_PLAYABLE_CLIENT', tried }, 422);
  const st = r?.playabilityStatus?.status;
  if (st && st !== 'OK') throw new PlayerError({ error: 'UNPLAYABLE', status: st, reason: r?.playabilityStatus?.reason || '', tried }, 422);
  if (!r?.streamingData?.formats?.length && !r?.streamingData?.adaptiveFormats?.length) {
    throw new PlayerError({ error: 'NO_STREAMING_DATA', status: st || '', tried }, 422);
  }
  const parsed = await parsePlayer(r);
  const prev = playerCache.get(videoId);
  const urls = indexFormats(videoId, parsed, prev ? prev.urls : null);
  playerCache.set(videoId, { parsed, at: Date.now(), urls });
  return parsed;
}

// If we already refreshed this client url, reuse the working url immediately.
function lookupRefresh(oldUrl) {
  const e = urlRefreshMap.get(oldUrl);
  if (!e) return null;
  if (Date.now() - e.at > URLREFRESH_TTL) { urlRefreshMap.delete(oldUrl); return null; }
  return e.freshUrl;
}

// On 403: invalidate the cache, re-fetch the player response (via proxy, with
// n-descramble applied inside parsePlayer), and return the fresh url matching
// the stream's itag. Returns null on any failure so the caller can pass the
// 403 through. De-dupes concurrent refreshes for the same video+itag.
async function refreshFormatUrl(videoId, oldUrl) {
  const itag = itagFromUrl(oldUrl);
  if (!itag) return null;
  const key = videoId + ':' + itag;
  const existing = refreshInflight.get(key);
  if (existing) return existing;
  const p = (async () => {
    playerCache.delete(videoId);
    try {
      const parsed = await getCachedPlayer(videoId);
      const all = [...(parsed.videos || []), ...(parsed.audios || [])];
      const f = all.find(x => String(x.itag) === String(itag));
      return f && f.url ? f.url : null;
    } catch (e) {
      if (process.env.DEBUG) console.error('STREAM refresh failed', key, e.message);
      return null;
    }
  })();
  refreshInflight.set(key, p);
  try { return await p; } finally { refreshInflight.delete(key); }
}

const keepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 6 });

const MAX_CONCURRENCY = 4;
let activeReqs = 0;
const queue = [];
function acquire() {
  return new Promise(resolve => {
    if (activeReqs < MAX_CONCURRENCY) { activeReqs++; resolve(); }
    else queue.push(resolve);
  });
}
function release() {
  activeReqs = Math.max(0, activeReqs - 1);
  if (queue.length && activeReqs < MAX_CONCURRENCY) { activeReqs++; queue.shift()(); }
}

const RETRYABLE_STATUS = new Set([500, 502, 503, 504]);
const MAX_ATTEMPTS = 4;
const BACKOFF_BASE = 500;

async function proxyStream(streamUrl, req, res, videoId) {
  const range = req.headers['range'];
  const proxyH = {
    'User-Agent': UA_BROWSER,
    'Accept': '*/*',
    'Referer': 'https://www.youtube.com/'
  };
  if (range) proxyH['Range'] = range;

  let acquired = 0;
  const rel = () => { if (acquired > 0) { acquired--; release(); } };

  let aborted = false;
  let currentPr = null;

  req.on('aborted', () => {
    if (aborted) return;
    aborted = true;
    if (currentPr) { try { currentPr.destroy(); } catch (e) {} }
    rel();
  });
  req.on('close', () => {
    if (aborted) return;
    aborted = true;
    if (currentPr) { try { currentPr.destroy(); } catch (e) {} }
    rel();
  });

  await acquire();
  acquired++;
  let attempts = 0;

  function fetchOnce(url, redirects) {
    return new Promise((resolve, reject) => {
      if (redirects <= 0) return reject(new Error('too many redirects'));
      const u = new URL(url), isHttps = u.protocol === 'https:';
      const mod = isHttps ? https : http;
      if (process.env.DEBUG) console.error('PROXY ->', u.host, 'range=', range);
      const makeReq = (agent) => {
        const opts = { headers: { ...proxyH } };
        if (agent) opts.agent = agent;
        else if (isHttps) opts.agent = attempts > 0 ? new https.Agent({ keepAlive: false }) : keepAliveAgent;
        const r = mod.get(url, opts, pr => {
          if (process.env.DEBUG) console.error('PROXY <-', pr.statusCode, 'range=', range, 'cl=', pr.headers['content-length']);
          currentPr = pr;
          if (aborted) { try { pr.destroy(); } catch (e) {} return resolve({ kind: 'aborted' }); }
          if (pr.statusCode >= 300 && pr.statusCode < 400 && pr.headers.location) {
            pr.resume();
            return fetchOnce(new URL(pr.headers.location, url).toString(), redirects - 1).then(resolve, reject);
          }
          if (pr.statusCode >= 400 && pr.statusCode < 500) {
            return resolve({ kind: 'stream', pr });
          }
          if (RETRYABLE_STATUS.has(pr.statusCode)) { pr.resume(); return reject(new Error('upstream ' + pr.statusCode)); }
          return resolve({ kind: 'stream', pr });
        });
        r.on('error', e => { try { r.destroy(); } catch (e2) {} reject(e); });
      };
      if (proxyConfig) { makeProxyAgent(u.hostname).then(makeReq).catch(e => reject(e)); }
      else { makeReq(null); }
    });
  }

  function pump(pr, status) {
    const h = {
      'Content-Type': pr.headers['content-type'] || 'video/mp4',
      'Content-Length': pr.headers['content-length'] || '',
      'Content-Range': pr.headers['content-range'] || '',
      'Accept-Ranges': 'bytes'
    };
    res.writeHead(status, h);
    let received = 0;
    const cl = pr.headers['content-length'] ? Number(pr.headers['content-length']) : null;
    pr.on('data', c => { received += c.length; });
    pr.pipe(res);
    pr.on('end', () => {
      if (cl != null && received < cl) { try { res.destroy(); } catch (e) {} }
      rel();
    });
    pr.on('error', rel);
    pr.on('close', rel);
  }

  (async () => {
    let url = streamUrl;
    // Fast path: if we already refreshed this client url, go straight to the
    // latest working url (avoids re-hitting the dead url -> 403 every segment).
    const known = lookupRefresh(streamUrl);
    if (known) url = known;
    let refreshed = false;
    while (true) {
      try {
        const r = await fetchOnce(url, 5);
        if (r.kind === 'aborted') { rel(); return; }
        if (r.kind === 'stream') {
          const code = r.pr.statusCode;
          // googlevideo 402/403 after ~23MB: get a FRESH url and retry the
          // same byte range once. Only attempt when we know the videoId.
          if ((code === 402 || code === 403) && !refreshed && videoId) {
            refreshed = true;
            let fresh = null;
            try { fresh = await refreshFormatUrl(videoId, streamUrl); } catch (e2) { fresh = null; }
            if (fresh && fresh !== url) {
              if (process.env.DEBUG) console.error('STREAM refresh', videoId, '403 -> new url');
              try { r.pr.resume(); } catch (e3) {}
              url = fresh;
              if (urlRefreshMap.size > 256) {
                for (const [k, v] of urlRefreshMap) if (Date.now() - v.at > URLREFRESH_TTL) urlRefreshMap.delete(k);
              }
              urlRefreshMap.set(streamUrl, { freshUrl: fresh, at: Date.now() });
              continue;
            }
            // refresh failed (or returned the same url): pass the 403 through
            pump(r.pr, code);
            return;
          }
          pump(r.pr, code);
          return;
        }
      } catch (e) {
        if (aborted) { rel(); if (!res.headersSent) { try { res.end(); } catch (er) {} } return; }
        if (attempts < MAX_ATTEMPTS) {
          attempts++;
          rel();
          await new Promise(r => setTimeout(r, BACKOFF_BASE * attempts));
          await acquire();
          acquired++;
          continue;
        }
        if (!res.headersSent) { try { res.writeHead(502); res.end(e.message); } catch (er) {} }
        rel();
        return;
      }
    }
  })().catch(e => {
    if (!res.headersSent) { try { res.writeHead(502); res.end(e.message); } catch (er) {} }
    rel();
  });
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const url = new URL(req.url, `http://localhost:${PORT}`);

  // POST /api/search
  if (req.method === 'POST' && url.pathname === '/api/search') {
    let body = ''; req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const r = await search(JSON.parse(body).query);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ videos: parseSearch(r) }));
      } catch(e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
    });
    return;
  }

  // POST /api/player
  if (req.method === 'POST' && url.pathname === '/api/player') {
    let body = ''; req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const parsed = await getCachedPlayer(JSON.parse(body).videoId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(parsed));
      } catch(e) {
        if (e && e.isPlayer) { res.writeHead(e.httpStatus, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(e.body)); }
        else { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
      }
    });
    return;
  }

  // GET /api/stream?url=ENCODED_URL
  if (req.method === 'GET' && url.pathname === '/api/stream') {
    const su = url.searchParams.get('url');
    if (!su) { res.writeHead(400); res.end('Missing url'); return; }
    // Prefer an explicit ?vid= param; otherwise reverse-lookup the videoId from
    // the format url we previously served. Either lets us refresh on 403.
    let vid = url.searchParams.get('vid');
    if (!vid) { const m = urlToVideo.get(su); if (m) vid = m.videoId; }
    proxyStream(su, req, res, vid);
    return;
  }

  // Static files
  let fp = url.pathname === '/' ? '/index.html' : url.pathname;
  fp = path.join(__dirname, 'public', fp);
  const ext = path.extname(fp);
  const mimes = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript' };
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': mimes[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

server.listen(PORT, '0.0.0.0', () => console.log('Jamali TV on http://localhost:' + PORT + (proxyConfig ? ' (proxy: ' + proxyConfig.hostname + ')' : '')));