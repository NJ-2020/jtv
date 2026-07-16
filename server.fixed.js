// server.fixed.js — corrected streaming proxy for jamali-tv.
// Demonstrates fixes for the "first few OK then 502" cascade:
//   * 5xx (incl. 502) treated as transient and retried on a FRESH socket
//   * 403/429 from googlevideo treated as fatal-fast (signed URL won't change)
//   * client abort (seek/cancel) destroys the upstream socket (no leak)
//   * redirect recursion stays on one concurrency slot and is capped
//   * hop-by-hop headers (Connection/Keep-Alive/Transfer-Encoding) are NOT forwarded
//   * double-release guarded; limiter stays consistent
// TEST COPY ONLY — provides /api/_limiter for instrumentation.
const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const PORT = +(process.env.PORT || 3000);

function postYT(apiPath, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request({
      hostname: 'www.youtube.com', path: apiPath, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' }
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}
function search(query) {
  return postYT('/youtubei/v1/search?prettyPrint=false', {
    context: { client: { hl: 'en', gl: 'ID', clientName: 'WEB', clientVersion: '2.20260606.02.00' } }, query
  });
}
function player(videoId) {
  return postYT('/youtubei/v1/player?prettyPrint=false', {
    videoId,
    context: { client: { hl: 'en', gl: 'ID', clientName: 'IOS', clientVersion: '20.29.4', deviceModel: 'iPhone16,2' } },
    playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
    contentCheckOk: true, racyCheckOk: true
  });
}
function parseSearch(r) {
  const items = r?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents?.[0]?.itemSectionRenderer?.contents || [];
  return items.filter(c => c.videoRenderer).map(c => {
    const v = c.videoRenderer, th = v.thumbnail?.thumbnails || [];
    return { videoId: v.videoId, title: v.title?.runs?.[0]?.text || '', thumbnail: th.length ? th[th.length - 1].url : '', channel: v.ownerText?.runs?.[0]?.text || '', views: v.viewCountText?.simpleText || '', duration: v.lengthText?.simpleText || '', published: v.publishedTimeText?.simpleText || '' };
  });
}
function parsePlayer(r) {
  const fmts = [...(r?.streamingData?.formats || []), ...(r?.streamingData?.adaptiveFormats || [])].filter(f => f.url);
  const videos = fmts.filter(f => f.mimeType?.startsWith('video/') && f.width).sort((a, b) => (b.height || 0) - (a.height || 0)).map(f => ({
    itag: f.itag, url: f.url, quality: f.qualityLabel || '', height: f.height, fps: f.fps, mimeType: f.mimeType,
    initRange: f.initRange || null, indexRange: f.indexRange || null, contentLength: f.contentLength || 0
  }));
  const audios = fmts.filter(f => f.mimeType?.startsWith('audio/')).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0)).map(f => ({
    itag: f.itag, url: f.url, quality: f.audioQuality || '', bitrate: f.bitrate, mimeType: f.mimeType,
    initRange: f.initRange || null, indexRange: f.indexRange || null, contentLength: f.contentLength || 0
  }));
  return { title: r?.videoDetails?.title || '', duration: Number(r?.videoDetails?.lengthSeconds || 0), videos, audios };
}

// Keep-alive agent to reuse TCP connections to googlevideo (used for the FIRST attempt only).
const keepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 6 });

// Concurrency limiter: max 4 concurrent requests to googlevideo.
let activeReqs = 0;
const queue = [];
function acquire() {
  return new Promise(resolve => {
    if (activeReqs < 4) { activeReqs++; resolve(); }
    else queue.push(resolve);
  });
}
// NOTE: callers MUST pair each acquire() with exactly one release() (guarded by a
// per-request `released` flag in proxyStream) to avoid the negative-counter leak.
function release() {
  activeReqs--;
  if (queue.length) { activeReqs++; queue.shift()(); }
}
global.__limiter = {
  get active() { return activeReqs; },
  get q() { return queue.length; },
  snapshot() { return { activeReqs, queued: queue.length }; }
};

// Statuses worth retrying: genuine upstream/transport transients.
const RETRYABLE_STATUS = new Set([500, 502, 503, 504]);
const MAX_ATTEMPTS = 4;
const BACKOFF_BASE = 500; // ms: 500, 1000, 1500, 2000

// Proxy stream endpoint: fetches a range from googlevideo, serves to browser.
async function proxyStream(streamUrl, reqHeaders, res) {
  const range = reqHeaders['range'];
  const proxyH = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
    'Accept': '*/*',
    'Referer': 'https://www.youtube.com/'
  };
  if (range) proxyH['Range'] = range;

  // Track how many concurrency slots THIS request currently holds. The top-level
  // acquire() below grants one; retries release+re-acquire (net zero). rel() only
  // releases if a slot is still held, so it is always safe to call.
  let acquired = 1;
  const rel = () => { if (acquired > 0) { acquired--; release(); } };
  let aborted = false;
  let currentPr = null;

  // Browser seek / cancel: kill the upstream socket immediately so it cannot leak
  // (the original never destroyed pr on client 'close' -> upstream fd held open).
  res.on('close', () => {
    if (aborted) return;
    aborted = true;
    if (currentPr) { try { currentPr.destroy(); } catch (e) {} }
  });

  const slot = await acquire();
  let attempts = 0;

  // One upstream attempt. Resolves {kind:'stream', pr} on a streamable response,
  // {kind:'aborted'} if the client went away, or rejects on a retryable error.
  function fetchOnce(url, redirects) {
    return new Promise((resolve, reject) => {
      if (redirects <= 0) return reject(new Error('too many redirects'));
      const p = new URL(url);
      const isHttps = p.protocol === 'https:';
      const opts = { headers: { ...proxyH } };
      // Force a FRESH socket on every retry so we never reuse a dead keep-alive
      // connection pulled from the pool (the classic "one blip -> permanent 502").
      if (isHttps) opts.agent = attempts > 0 ? new https.Agent({ keepAlive: false }) : keepAliveAgent;
      const mod = isHttps ? https : http;
      const req = mod.get(url, opts, pr => {
        currentPr = pr;
        if (aborted) { pr.destroy(); return resolve({ kind: 'aborted' }); }

        // 3xx: follow redirect on the SAME slot; do NOT consume a retry attempt.
        if (pr.statusCode >= 300 && pr.statusCode < 400 && pr.headers.location) {
          pr.resume();
          return fetchOnce(new URL(pr.headers.location, url).toString(), redirects - 1)
            .then(resolve, reject);
        }

        // 403/429 from googlevideo: the signed URL is invalid/expired/throttled.
        // Re-fetching the SAME url cannot succeed -> pass it through, fatal-fast.
        if (pr.statusCode === 403 || pr.statusCode === 429) {
          return resolve({ kind: 'stream', pr });
        }

        // 5xx: treat as transient; let the outer loop retry on a fresh socket.
        if (RETRYABLE_STATUS.has(pr.statusCode)) {
          pr.resume(); // discard the (possibly large) error body
          return reject(new Error('upstream ' + pr.statusCode));
        }

        // 2xx (and any other status): stream through to the client.
        return resolve({ kind: 'stream', pr });
      });
      req.on('error', e => { try { req.destroy(); } catch (e2) {} reject(e); });
    });
  }

  function pump(pr, status) {
    // Strip hop-by-hop headers so the client does not inherit a keep-alive /
    // content-length contract the proxy cannot honour (prevents the close/throttle hang).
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
    // Release the concurrency slot on ANY terminal upstream event. `rel` only releases
    // if a slot is still held (acquired counter), so end/error/close are all safe.
    pr.on('end', () => {
      if (cl != null && received < cl) { try { res.destroy(); } catch (e) {} }
      rel();
    });
    pr.on('error', rel);
    pr.on('close', rel);
  }

  (async () => {
    let url = streamUrl;
    while (true) {
      try {
        const r = await fetchOnce(url, 5);
        if (r.kind === 'aborted') { rel(); return; }
        if (r.kind === 'stream') { pump(r.pr, r.pr.statusCode); return; }
      } catch (e) {
        if (attempts < MAX_ATTEMPTS) {
          attempts++;
          rel();                                                       // release current slot
          await new Promise(r => setTimeout(r, BACKOFF_BASE * attempts));
          await acquire();                                             // re-acquire for the retry
          acquired++;                                                  // track the re-acquired slot
          continue;                                                    // retry SAME url on a FRESH socket
        }
        if (!res.headersSent) { res.writeHead(502); res.end(e.message); }
        rel();
        return;
      }
    }
  })();
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/api/_limiter') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(global.__limiter.snapshot()));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/search') {
    let body = ''; req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const r = await search(JSON.parse(body).query);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ videos: parseSearch(r) }));
      } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/player') {
    let body = ''; req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const r = await player(JSON.parse(body).videoId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(parsePlayer(r)));
      } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/stream') {
    const su = url.searchParams.get('url');
    if (!su) { res.writeHead(400); res.end('Missing url'); return; }
    proxyStream(su, req.headers, res);
    return;
  }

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

server.listen(PORT, '0.0.0.0', () => console.log('Jamali TV (FIXED) on http://localhost:' + PORT));
