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
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch(e) { reject(e); } });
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

// Keep-alive agent to reuse TCP connections to googlevideo
const keepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 6 });

// In-memory cache for init/index bytes (avoid re-fetching on every seek)
const cache = new Map();
const CACHE_MAX = 50;

function cacheGet(key) { return cache.get(key); }
function cacheSet(key, val) {
  if (cache.size >= CACHE_MAX) { const fk = cache.keys().next().value; cache.delete(fk); }
  cache.set(key, val);
}

// Concurrency limiter: max 4 concurrent requests to googlevideo
let activeReqs = 0;
const queue = [];
function acquire() {
  return new Promise(resolve => {
    if (activeReqs < 4) { activeReqs++; resolve(); }
    else queue.push(resolve);
  });
}
function release() {
  activeReqs--;
  if (queue.length) { activeReqs++; queue.shift()(); }
}
// INSTRUMENTATION (test copy only): expose limiter state
global.__limiter = {
  get active() { return activeReqs; },
  get q() { return queue.length; },
  snapshot() { return { activeReqs, queued: queue.length }; }
};

// Fetch a range from googlevideo with retry on 403
function fetchGv(url, rangeHeader) {
  return new Promise((resolve, reject) => {
    let attempts = 0;
    const maxAttempts = 4;

    async function attempt() {
      const slot = await acquire();
      const proxyH = {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
        'Accept': '*/*',
        'Referer': 'https://www.youtube.com/'
      };
      if (rangeHeader) proxyH['Range'] = rangeHeader;

      function doFetch(u, redirects) {
        if (redirects <= 0) { release(); reject(new Error('redirects')); return; }
        const p = new URL(u), isHttps = p.protocol === 'https:';
        const opts = { headers: { ...proxyH } };
        if (isHttps) opts.agent = keepAliveAgent;
        const mod = isHttps ? https : http;
        mod.get(u, opts, pr => {
          if (pr.statusCode >= 300 && pr.statusCode < 400 && pr.headers.location) {
            pr.resume();
            return doFetch(new URL(pr.headers.location, u).toString(), redirects - 1);
          }
          if ((pr.statusCode === 403 || pr.statusCode === 429) && attempts < maxAttempts) {
            attempts++;
            pr.resume();
            release();
            // Exponential backoff: 500ms, 1s, 2s, 4s
            const delay = 500 * Math.pow(2, attempts - 1);
            setTimeout(attempt, delay);
            return;
          }
          // Read the body into a buffer (these are small range requests)
          const chunks = [];
          pr.on('data', c => chunks.push(c));
          pr.on('end', () => {
            release();
            resolve({
              status: pr.statusCode,
              headers: pr.headers,
              body: Buffer.concat(chunks)
            });
          });
          pr.on('error', e => { release(); reject(e); });
        }).on('error', e => {
          release();
          if (attempts < maxAttempts) { attempts++; setTimeout(attempt, 500 * attempts); }
          else reject(e);
        });
      }
      doFetch(url, 5);
    }
    attempt();
  });
}

// Proxy stream endpoint: fetches range from googlevideo, serves to browser
async function proxyStream(streamUrl, reqHeaders, res) {
  const range = reqHeaders['range'];
  const cacheKey = streamUrl + '|' + (range || 'full');

  // Check cache first (for init/index ranges that are requested repeatedly)
  const cached = cacheGet(cacheKey);
  if (cached) {
    const h = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': cached.body.length };
    if (cached.range) h['Content-Range'] = cached.range;
    res.writeHead(cached.status, h);
    res.end(cached.body);
    return;
  }

  // For larger ranges, stream directly (no buffering) to minimize latency
  const proxyH = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
    'Accept': '*/*',
    'Referer': 'https://www.youtube.com/'
  };
  if (range) proxyH['Range'] = range;

  const slot = await acquire();
  let attempts = 0;
  const maxAttempts = 4;

  function doFetch(url, redirects) {
    if (redirects <= 0) { release(); res.writeHead(502); res.end('redirects'); return; }
    const p = new URL(url), isHttps = p.protocol === 'https:';
    const opts = { headers: { ...proxyH } };
    if (isHttps) opts.agent = keepAliveAgent;
    const mod = isHttps ? https : http;
    mod.get(url, opts, pr => {
      if (pr.statusCode >= 300 && pr.statusCode < 400 && pr.headers.location) {
        pr.resume();
        return doFetch(new URL(pr.headers.location, url).toString(), redirects - 1);
      }
      if ((pr.statusCode === 403 || pr.statusCode === 429) && attempts < maxAttempts) {
        attempts++;
        pr.resume();
        release();
        setTimeout(() => { acquire().then(() => doFetch(url, redirects)); }, 500 * Math.pow(2, attempts - 1));
        return;
      }
      // Stream directly to browser
      const h = {
        'Content-Type': pr.headers['content-type'] || 'video/mp4',
        'Content-Length': pr.headers['content-length'] || '',
        'Content-Range': pr.headers['content-range'] || '',
        'Accept-Ranges': 'bytes'
      };
      res.writeHead(pr.statusCode, h);
      pr.pipe(res);
      pr.on('end', () => release());
      pr.on('error', () => release());
    }).on('error', e => {
      release();
      if (attempts < maxAttempts) { attempts++; setTimeout(() => { acquire().then(() => doFetch(url, redirects)); }, 500 * attempts); }
      else { res.writeHead(502); res.end(e.message); }
    });
  }
  doFetch(streamUrl, 5);
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const url = new URL(req.url, `http://localhost:${PORT}`);

  // INSTRUMENTATION endpoint (test copy only)
  if (req.method === 'GET' && url.pathname === '/api/_limiter') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(global.__limiter.snapshot()));
    return;
  }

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
        const r = await player(JSON.parse(body).videoId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(parsePlayer(r)));
      } catch(e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
    });
    return;
  }

  // GET /api/stream?url=ENCODED_URL
  if (req.method === 'GET' && url.pathname === '/api/stream') {
    const su = url.searchParams.get('url');
    if (!su) { res.writeHead(400); res.end('Missing url'); return; }
    proxyStream(su, req.headers, res);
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

server.listen(PORT, '0.0.0.0', () => console.log('Jamali TV (TEST COPY) on http://localhost:' + PORT));
