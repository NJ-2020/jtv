const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { descrambleFormats } = require('./ndescramble');
const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;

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

const PLAYER_CLIENTS = [
  { name: 'IOS',
    client: { hl: 'en', gl: 'ID', clientName: 'IOS', clientVersion: '20.29.4', deviceModel: 'iPhone16,2' } },
  { name: 'ANDROID',
    client: { hl: 'en', gl: 'ID', clientName: 'ANDROID', clientVersion: '20.02.38', androidSdkVersion: 31, osVersion: '12', deviceModel: 'Pixel 6', userAgent: 'com.google.android.youtube/20.02.38 (Linux; U; Android 12) gzip' } },
  { name: 'TVHTML5',
    client: { hl: 'en', gl: 'ID', clientName: 'TVHTML5', clientVersion: '7.20250101', tvAppVersion: '7.20250101' } },
  { name: 'WEB',
    client: { hl: 'en', gl: 'ID', clientName: 'WEB', clientVersion: '2.20260606.02.00' } }
];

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
      if (note.usable) return { r, tried };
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
  const fmts = [...(r?.streamingData?.formats || []), ...(r?.streamingData?.adaptiveFormats || [])].filter(f => f.url);
  const videos = fmts.filter(f => f.mimeType?.startsWith('video/') && f.width).sort((a, b) => (b.height || 0) - (a.height || 0)).map(f => ({
    itag: f.itag, url: f.url, quality: f.qualityLabel || '', height: f.height, fps: f.fps, mimeType: f.mimeType,
    initRange: f.initRange || null, indexRange: f.indexRange || null, contentLength: f.contentLength || 0
  }));
  const audios = fmts.filter(f => f.mimeType?.startsWith('audio/')).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0)).map(f => ({
    itag: f.itag, url: f.url, quality: f.audioQuality || '', bitrate: f.bitrate, mimeType: f.mimeType,
    initRange: f.initRange || null, indexRange: f.indexRange || null, contentLength: f.contentLength || 0
  }));
  // Descramble the `n` throttling param on every format URL so googlevideo
  // does not return 403 in throttled regions. Never throws; on any failure
  // URLs are left unchanged (no regression). initRange/indexRange/contentLength
  // are preserved untouched (the DASH/MSE UI depends on them).
  await descrambleFormats(r?.videoDetails?.videoId, videos, audios);
  return { title: r?.videoDetails?.title || '', duration: Number(r?.videoDetails?.lengthSeconds || 0), videos, audios };
}

const keepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 6, maxFreeSockets: 0 });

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

async function proxyStream(streamUrl, req, res) {
  const range = req.headers['range'];
  const proxyH = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
    'Accept': '*/*',
    'Referer': 'https://www.youtube.com/'
  };
  if (range) proxyH['Range'] = range;

  let acquired = false;
  const rel = () => { if (acquired) { acquired = false; release(); } };

  let aborted = false;
  let currentPr = null;
  req.on('close', () => {
    if (aborted) return;
    aborted = true;
    if (currentPr) currentPr.destroy();
    rel();
  });

  await acquire();
  acquired = true;

  const RETRYABLE = new Set([500, 502, 503, 504]);
  const MAX_ATTEMPTS = 4;
  const BACKOFF = 500;
  let attempts = 0;

  function fetchOnce(url, redirects) {
    return new Promise((resolve, reject) => {
      if (redirects <= 0) { rel(); reject(new Error('too many redirects')); return; }
      const u = new URL(url), isHttps = u.protocol === 'https:';
      const opts = { headers: { ...proxyH } };
      if (isHttps) opts.agent = attempts > 0 ? new https.Agent({ keepAlive: false }) : keepAliveAgent;
      if (process.env.DEBUG) console.error('PROXY ->', u.host, 'range=', range);
      const mod = isHttps ? https : http;
      const r = mod.get(url, opts, pr => {
        if (process.env.DEBUG) console.error('PROXY <-', pr.statusCode, 'range=', range, 'cl=', pr.headers['content-length']);
        if (aborted) { pr.destroy(); rel(); reject(new Error('client aborted')); return; }
        currentPr = pr;
        if (pr.statusCode >= 300 && pr.statusCode < 400 && pr.headers.location) {
          pr.resume();
          fetchOnce(new URL(pr.headers.location, url).toString(), redirects - 1).then(resolve, reject);
          return;
        }
        if (pr.statusCode === 403 || pr.statusCode === 429) { rel(); resolve(pr); return; }
        if (RETRYABLE.has(pr.statusCode)) { pr.resume(); reject(new Error('upstream ' + pr.statusCode)); return; }
        rel();
        resolve(pr);
      });
      r.on('error', e => { rel(); reject(e); });
    });
  }

  (async () => {
    try {
      let url = streamUrl;
      while (true) {
        let pr;
        try {
          pr = await fetchOnce(url, 5);
        } catch (e) {
          rel();
          if (aborted) { if (!res.headersSent) res.end(); return; }
          if (attempts < MAX_ATTEMPTS) {
            attempts++;
            await new Promise(r => setTimeout(r, BACKOFF * attempts));
            await acquire(); acquired = true;
            continue;
          }
          if (!res.headersSent) { res.writeHead(502); res.end(e.message); }
          return;
        }
        const h = {
          'Content-Type': pr.headers['content-type'] || 'video/mp4',
          'Content-Length': pr.headers['content-length'] || '',
          'Content-Range': pr.headers['content-range'] || '',
          'Accept-Ranges': 'bytes'
        };
        res.writeHead(pr.statusCode, h);
        pr.pipe(res);
        pr.on('end', rel);
        pr.on('error', rel);
        pr.on('close', rel);
        return;
      }
    } catch (e) {
      if (!res.headersSent) { res.writeHead(502); res.end(e.message); }
      rel();
    }
  })();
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
        const { r, tried } = await player(JSON.parse(body).videoId);
        if (!r) {
          res.writeHead(422, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'NO_PLAYABLE_CLIENT', tried }));
          return;
        }
        const st = r?.playabilityStatus?.status;
        if (st && st !== 'OK') {
          res.writeHead(422, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'UNPLAYABLE', status: st, reason: r?.playabilityStatus?.reason || '', tried }));
          return;
        }
        if (!r?.streamingData?.formats?.length && !r?.streamingData?.adaptiveFormats?.length) {
          res.writeHead(422, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'NO_STREAMING_DATA', status: st || '', tried }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(await parsePlayer(r)));
      } catch(e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
    });
    return;
  }

  // GET /api/stream?url=ENCODED_URL
  if (req.method === 'GET' && url.pathname === '/api/stream') {
    const su = url.searchParams.get('url');
    if (!su) { res.writeHead(400); res.end('Missing url'); return; }
    proxyStream(su, req, res);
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

server.listen(PORT, '0.0.0.0', () => console.log('Jamali TV on http://localhost:' + PORT));
