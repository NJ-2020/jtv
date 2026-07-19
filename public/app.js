const searchInput = document.getElementById('searchInput');
const searchBtn = document.getElementById('searchBtn');
const resultsSection = document.getElementById('resultsSection');
const playerSection = document.getElementById('playerSection');
const resultsEl = document.getElementById('results');
const videoEl = document.getElementById('videoEl');
const videoTitle = document.getElementById('videoTitle');
const qualitySelector = document.getElementById('qualitySelector');
const backBtn = document.getElementById('backBtn');
const statusMsg = document.getElementById('statusMsg');

let playerData = null, ms = null, vSB = null, aSB = null;
let vFmt = null, aFmt = null;
let vSegs = [], aSegs = [];
let vLoaded = new Set(), aLoaded = new Set();
let session = 0;
let hlsInstance = null;
let currentVideoId = null;
// AbortController used to cancel all in-flight segment fetches on seek/stall/switch.
let abortCtrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;

// ========== Status / error surfacing ==========
function showError(msg) {
  if (statusMsg) { statusMsg.textContent = msg; statusMsg.className = 'status-msg error'; }
}
function showStatus(msg) {
  if (statusMsg) { statusMsg.textContent = msg; statusMsg.className = 'status-msg info'; }
}
function clearStatus() {
  if (statusMsg) { statusMsg.textContent = ''; statusMsg.className = 'status-msg hidden'; }
}
function humanizePlayerError(code) {
  switch (code) {
    case 'UNPLAYABLE': return 'This video is unplayable (region, copyright, or age restriction).';
    case 'NO_STREAMING_DATA': return 'No streaming data was returned for this video.';
    case 'NO_PLAYABLE_CLIENT': return 'No playable client was found for this video.';
    default: return code || 'Unknown error.';
  }
}
function teardownMse() {
  try { if (ms?.readyState === 'open') ms.endOfStream(); } catch(e) {}
  if (videoEl.src && videoEl.src.startsWith('blob:')) {
    try { URL.revokeObjectURL(videoEl.src); } catch(e) {}
  }
  try { videoEl.removeAttribute('src'); videoEl.load(); } catch(e) {}
}

// ========== Search ==========
async function doSearch(query) {
  resultsEl.innerHTML = '<div class="loading">Searching...</div>';
  try {
    const res = await fetch('/api/search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) });
    const data = await res.json();
    if (data.videos?.length) { resultsEl.innerHTML = ''; data.videos.forEach(v => resultsEl.appendChild(makeCard(v))); }
    else resultsEl.innerHTML = '<div class="loading">No results</div>';
  } catch(e) { resultsEl.innerHTML = '<div class="loading">Error: ' + e.message + '</div>'; }
}

function makeCard(v) {
  const div = document.createElement('div'); div.className = 'video-card';
  div.innerHTML = '<div class="thumb-wrap"><img src="'+v.thumbnail+'" alt="" loading="lazy"><span class="duration">'+v.duration+'</span></div><div class="info"><div class="title">'+v.title+'</div><div class="meta">'+v.channel+'</div><div class="meta">'+v.views+' · '+v.published+'</div></div>';
  div.onclick = () => playVideo(v.videoId, v.title);
  return div;
}

// ========== Fetch range ==========
// vid is sent so the server can refresh expired upstream URLs on 403.
function fetchRange(url, start, end, vid) {
  vid = vid || currentVideoId;
  const streamUrl = '/api/stream?url=' + encodeURIComponent(url) + (vid ? '&vid=' + encodeURIComponent(vid) : '');
  const opts = { headers: { Range: 'bytes=' + start + '-' + end } };
  if (abortCtrl) opts.signal = abortCtrl.signal;
  return fetch(streamUrl, opts)
    .then(r => { if (!r.ok && r.status !== 206) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); });
}

// Cancel every in-flight segment request and arm a fresh controller for the
// next batch of fetches. Used on seek, stall recovery, and quality switch.
function abortAllFetches() {
  if (abortCtrl) { try { abortCtrl.abort(); } catch (e) {} }
  abortCtrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
}

// ========== sidx parser ==========
function parseSidx(buf, idxAbsStart) {
  const b = new Uint8Array(buf), dv = new DataView(buf);
  let off = 0;
  while (off < b.length - 8) {
    const sz = dv.getUint32(off);
    const tp = String.fromCharCode(b[off+4],b[off+5],b[off+6],b[off+7]);
    if (tp === 'sidx') {
      const ver = b[off+8]; let p = off + 12; p += 4;
      const ts = dv.getUint32(p); p += 4;
      let ept, fo;
      if (ver === 0) { ept = dv.getUint32(p); p += 4; fo = dv.getUint32(p); p += 4; }
      else { ept = dv.getUint32(p)*0x100000000+dv.getUint32(p+4); p += 8; fo = dv.getUint32(p)*0x100000000+dv.getUint32(p+4); p += 8; }
      p += 2; const rc = dv.getUint16(p); p += 2;
      const sidxEnd = idxAbsStart + off + sz;
      let bp = sidxEnd + fo, tp2 = ept;
      const segs = [];
      for (let i = 0; i < rc; i++) {
        const ri = dv.getUint32(p); p += 4;
        const size = ri & 0x7FFFFFFF;
        const dur = dv.getUint32(p); p += 4; p += 4;
        segs.push({ s: bp, e: bp + size - 1, t0: tp2 / ts, t1: (tp2 + dur) / ts });
        bp += size; tp2 += dur;
      }
      return segs;
    }
    if (sz === 0) break; off += sz;
  }
  return [];
}

// ========== MSE append helper ==========
function appendBuf(sb, data) {
  return new Promise((resolve, reject) => {
    const onEnd = () => { cleanup(); resolve(); };
    const onErr = (e) => { cleanup(); reject(e); };
    const cleanup = () => { sb.removeEventListener('updateend', onEnd); sb.removeEventListener('error', onErr); };
    sb.addEventListener('updateend', onEnd);
    sb.addEventListener('error', onErr);
    try { sb.appendBuffer(data); }
    catch(e) { cleanup(); reject(e); }
  });
}

// Wait for sb to be not updating
function waitReady(sb) {
  return new Promise(r => { if (!sb.updating) return r(); sb.addEventListener('updateend', r, { once: true }); });
}

// ========== Find segment by time ==========
function findSeg(segs, t) {
  let lo = 0, hi = segs.length - 1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (t < segs[m].t0) hi = m - 1;
    else if (t >= segs[m].t1) lo = m + 1;
    else return m;
  }
  return Math.min(lo, segs.length - 1);
}

// ========== Per-segment loading (one segment = one Range request) ==========
// Large multi-segment Range requests get rejected (HTTP 403) by the upstream,
// so every segment is fetched by its own byte range (seg.s..seg.e).
const SEG_MAX_RETRIES = 4;
const SEG_BACKOFF_MS = 300;
const BUFFER_AHEAD_SEC = 60;
const SEG_CONCURRENCY = 3;     // parallel segment fetches per track
const MAX_CONSEC_FAILS = 5;    // skip single bad segs, error only after a run of fails

// Simple counting semaphore to cap concurrent fetches per track.
function makeSemaphore(max) {
  let active = 0;
  const waiters = [];
  return {
    acquire() {
      if (active < max) { active++; return Promise.resolve(); }
      return new Promise(r => waiters.push(r));
    },
    release() {
      if (waiters.length) { waiters.shift()(); } // hand slot to next waiter
      else { active--; }
    }
  };
}

async function fetchSegmentRetry(url, seg, sid) {
  let lastErr;
  for (let attempt = 0; attempt <= SEG_MAX_RETRIES; attempt++) {
    if (sid !== session) throw new Error('aborted');
    try {
      return await fetchRange(url, seg.s, seg.e);
    } catch (e) {
      lastErr = e;
      // Cancellation: do not retry, just stop.
      if (e && (e.name === 'AbortError' || e.message === 'aborted')) throw e;
      // All other errors (incl. 403/402) are retried: the server refreshes the
      // upstream URL using the vid param, so a retry may now succeed.
      if (attempt < SEG_MAX_RETRIES) {
        await new Promise(r => setTimeout(r, SEG_BACKOFF_MS * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

// Load one track forward, fetching SEG_CONCURRENCY segments at a time while
// still appending to the SourceBuffer in strict order. Failed segments are
// skipped so a single bad range cannot halt the whole track.
async function loadTrack(sb, url, segs, loaded, startIdx, sid, untilTime) {
  // Inclusive end index = first segment reaching untilTime (or last segment).
  let endIdx = segs.length - 1;
  for (let i = startIdx; i < segs.length; i++) {
    if (segs[i].t1 >= untilTime) { endIdx = i; break; }
  }

  // Build the list of segments still to fetch (mark them early to avoid
  // double-fetching the same range from two workers).
  const toFetch = [];
  for (let i = startIdx; i <= endIdx; i++) {
    if (!loaded.has(i)) { loaded.add(i); toFetch.push(i); }
  }
  if (!toFetch.length) return 0;

  // One result slot per index, created synchronously so a consumer's await
  // never sees `undefined`. Each slot resolves once that fetch settles.
  const slots = new Map();
  const slotFor = (idx) => {
    if (!slots.has(idx)) {
      let resolve;
      const p = new Promise(r => { resolve = r; });
      slots.set(idx, { p, resolve, done: false });
    }
    return slots.get(idx);
  };

  const sem = makeSemaphore(SEG_CONCURRENCY);
  let consecFails = 0;
  let giveUp = false; // set when the consumer abandons the track

  // Producer: launch fetches with bounded concurrency, resolve their slots.
  const producer = (async () => {
    let broke = false;
    for (const idx of toFetch) {
      if (sid !== session || giveUp) { broke = true; break; }
      await sem.acquire();
      if (sid !== session || giveUp) { sem.release(); broke = true; break; }
      const slot = slotFor(idx);
      fetchSegmentRetry(url, segs[idx], sid)
        .then(buf => { slot.resolve({ ok: true, buf }); })
        .catch(err => { slot.resolve({ ok: false, err }); })
        .then(() => { if (!slot.done) { slot.done = true; sem.release(); } });
    }
    // On abort/session change/give-up, resolve any slots that never launched so
    // the consumer is never left awaiting forever.
    if (broke) {
      for (const idx of toFetch) {
        const slot = slots.get(idx);
        if (slot && !slot.done) {
          slot.done = true;
          slot.resolve({ ok: false, err: { name: 'AbortError', message: 'aborted' } });
        }
      }
    }
  })();

  // Consumer: append results in order, skipping failures.
  for (const idx of toFetch) {
    if (sid !== session) break;
    const slot = slotFor(idx);
    const res = await slot.p;
    if (sid !== session) break;
    if (!res.ok) {
      const aborted = res.err && (res.err.name === 'AbortError' || res.err.message === 'aborted');
      if (aborted) break;
      loaded.delete(idx);
      consecFails++;
      if (consecFails >= MAX_CONSEC_FAILS) { giveUp = true; break; } // too many in a row
      continue; // skip this bad segment, carry on with the next
    }
    consecFails = 0;
    try {
      await waitReady(sb);
      if (sid !== session) break;
      await appendBuf(sb, new Uint8Array(res.buf));
    } catch (e) {
      loaded.delete(idx); // append failed; allow a later retry to re-fetch
    }
  }
  giveUp = true; // make sure the producer stops launching new fetches

  await producer.catch(() => {});
  return consecFails;
}

// ========== Load from time (video + audio in parallel, sequential per track) ==========
async function loadFromTime(t, sid) {
  if (sid !== session) return;
  const untilTime = t + BUFFER_AHEAD_SEC;
  const vStart = findSeg(vSegs, t);
  const aStart = findSeg(aSegs, t);
  const [vFails, aFails] = await Promise.all([
    loadTrack(vSB, vFmt.url, vSegs, vLoaded, vStart, sid, untilTime),
    loadTrack(aSB, aFmt.url, aSegs, aLoaded, aStart, sid, untilTime)
  ]);
  if (sid !== session) return;
  if (vSegs.length && aSegs.length && vLoaded.size >= vSegs.length && aLoaded.size >= aSegs.length) {
    try { if (ms?.readyState === 'open') ms.endOfStream(); } catch (e) {}
  }
  if (vFails >= MAX_CONSEC_FAILS || aFails >= MAX_CONSEC_FAILS) {
    showError('Too many segments failed to load; playback may be incomplete.');
  }
}

// ========== Pick best supported format ==========
function pickFormat(formats) {
  if (!formats || !formats.length) return null;
  // Prefer H.264 (avc1) for widest MSE support, highest resolution first
  for (const f of formats) {
    if (f.mimeType.includes('avc1') && MediaSource.isTypeSupported(f.mimeType)) return f;
  }
  // Fall back to any supported
  for (const f of formats) {
    if (MediaSource.isTypeSupported(f.mimeType)) return f;
  }
  // Last resort
  return formats[0];
}

// ========== Init playback ==========
async function initPlayback(vf, af) {
  const sid = ++session;
  abortAllFetches(); // cancel any fetches from a previous video/quality
  vFmt = vf; aFmt = af;
  vSegs = []; aSegs = [];
  vLoaded = new Set(); aLoaded = new Set();

  // Check codec support
  console.log('Video codec:', vf.mimeType, 'supported:', MediaSource.isTypeSupported(vf.mimeType));
  console.log('Audio codec:', af.mimeType, 'supported:', MediaSource.isTypeSupported(af.mimeType));

  if (ms?.readyState === 'open') try { ms.endOfStream(); } catch(e) {}
  ms = new MediaSource();
  videoEl.src = URL.createObjectURL(ms);

  await new Promise((resolve, reject) => {
    ms.addEventListener('sourceopen', resolve, { once: true });
    setTimeout(() => reject(new Error('sourceopen timeout')), 5000);
  });
  if (sid !== session) return;

  // Create source buffers
  try { vSB = ms.addSourceBuffer(vf.mimeType); }
  catch(e) { vSB = ms.addSourceBuffer('video/mp4; codecs="avc1.42E01E"'); }

  try { aSB = ms.addSourceBuffer(af.mimeType); }
  catch(e) { aSB = ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"'); }

  vSB.mode = 'sequence'; aSB.mode = 'sequence';

  // Error logging
  vSB.addEventListener('error', e => { console.error('vSB error:', e); showError('Video SourceBuffer error: ' + (e.message || e)); });
  aSB.addEventListener('error', e => { console.error('aSB error:', e); showError('Audio SourceBuffer error: ' + (e.message || e)); });

  // Step 1: Fetch init segments (ftyp + moov) - REQUIRED for SourceBuffer
  console.log('Fetching init segments...');
  const [vInit, aInit] = await Promise.all([
    fetchRange(vf.url, +vf.initRange.start, +vf.initRange.end),
    fetchRange(af.url, +af.initRange.start, +af.initRange.end)
  ]);
  if (sid !== session) return;
  console.log('Init sizes: video', vInit.byteLength, 'audio', aInit.byteLength);

  // Step 2: Fetch index range (sidx) - parse only, DO NOT append to SourceBuffer
  const [vIdx, aIdx] = await Promise.all([
    fetchRange(vf.url, +vf.indexRange.start, +vf.indexRange.end),
    fetchRange(af.url, +af.indexRange.start, +af.indexRange.end)
  ]);
  if (sid !== session) return;
  vSegs = parseSidx(vIdx, +vf.indexRange.start);
  aSegs = parseSidx(aIdx, +af.indexRange.start);
  console.log('Parsed sidx: video', vSegs.length, 'segs, audio', aSegs.length, 'segs');
  if (vSegs.length === 0) { throw new Error('No video segments parsed from sidx (incomplete or unsupported stream).'); }

  // Step 3: Append init segments to SourceBuffer
  console.log('Appending init...');
  await appendBuf(vSB, vInit);
  if (sid !== session) return;
  await appendBuf(aSB, aInit);
  if (sid !== session) return;
  console.log('Init appended OK');

  // Step 4: Load first media segments
  console.log('Loading first segments...');
  await loadFromTime(0, sid);
  if (sid !== session) return;
  console.log('First segments loaded, starting playback');

  videoEl.play().catch(e => console.warn('autoplay blocked:', e.message));
}

// ========== Seek ==========
videoEl.addEventListener('seeking', () => {
  if (!vSegs.length) return;
  const t = videoEl.currentTime;
  const buf = vSB?.buffered;
  if (buf?.length) {
    for (let i = 0; i < buf.length; i++) {
      if (t >= buf.start(i) && t <= buf.end(i)) return; // target already buffered
    }
  }
  // Invalidate the previous position's loading and cancel its network requests.
  const sid = ++session;
  abortAllFetches();
  showStatus('Buffering...');
  loadFromTime(t, sid);
});

let prefetching = false;
videoEl.addEventListener('timeupdate', () => {
  if (!vSB || !vSegs.length) return;
  const buf = vSB.buffered;
  if (!buf?.length) return;
  const sid = session;
  const end = buf.end(buf.length - 1);
  if (videoEl.currentTime > end - 15 && !prefetching) {
    prefetching = true;
    loadFromTime(end, sid).finally(() => { prefetching = false; });
  }
});

// ========== Stall recovery ==========
// If the video is stuck (currentTime not advancing while not paused and the
// playhead is not inside buffered data), show a buffering status and reload
// segments from the current position.
let lastTime = 0, stallCount = 0;
setInterval(() => {
  if (videoEl.paused || videoEl.ended || !vSegs.length) return;
  const buf = vSB?.buffered;
  const inBuf = buf?.length && videoEl.currentTime >= buf.start(0) && videoEl.currentTime <= buf.end(buf.length - 1);
  if (Math.abs(videoEl.currentTime - lastTime) < 0.1) {
    if (!inBuf) {
      stallCount++;
      showStatus('Buffering...');
      if (stallCount >= 3) {
        stallCount = 0;
        console.warn('Playback stalled at', videoEl.currentTime, '- reloading segments');
        const sid = ++session;
        abortAllFetches();
        loadFromTime(videoEl.currentTime, sid);
      }
    }
  } else {
    stallCount = 0;
  }
  lastTime = videoEl.currentTime;
}, 2000);

// Reset stall state and clear the buffering hint once playback resumes.
videoEl.addEventListener('playing', () => { stallCount = 0; clearStatus(); });
videoEl.addEventListener('canplay', () => { if (!videoEl.paused) clearStatus(); });
videoEl.addEventListener('waiting', () => {
  if (vSegs.length) showStatus('Buffering...');
});

videoEl.addEventListener('error', e => { console.error('Video error:', videoEl.error); showError('Video playback error: ' + (videoEl.error?.message || 'media failed to load')); });

// ========== Play video ==========
async function playVideo(videoId, title) {
  currentVideoId = videoId;
  resultsSection.classList.add('hidden'); playerSection.classList.remove('hidden');
  videoTitle.textContent = 'Loading...'; qualitySelector.innerHTML = '';
  clearStatus();
  try {
    const res = await fetch('/api/player', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ videoId }) });
    if (!res.ok) {
      let errData = {};
      try { errData = await res.json(); } catch(e) {}
      const code = errData.error || ('HTTP ' + res.status);
      const detail = errData.message || errData.reason || '';
      const msg = humanizePlayerError(code) + (detail ? ' (' + detail + ')' : '');
      videoTitle.textContent = title || 'Unavailable';
      showError('Cannot play this video: ' + msg);
      console.error('player API error:', res.status, errData);
      return;
    }
    playerData = await res.json();
    videoTitle.textContent = playerData.title || title;

    // Build quality buttons for every MSE-supported video format (up to 4K),
    // highest resolution first, de-duplicated by height.
    const seen = new Set();
    const supportedVideo = (playerData.videos || [])
      .map((v, i) => ({ v, i }))
      .filter(o => o.v.mimeType && MediaSource.isTypeSupported(o.v.mimeType))
      .sort((a, b) => (b.v.height || 0) - (a.v.height || 0));
    let firstBtn = true;
    supportedVideo.forEach(({ v, i }) => {
      if (seen.has(v.height)) return;
      seen.add(v.height);
      const btn = document.createElement('button');
      btn.textContent = v.height + 'p' + (v.fps > 30 ? v.fps : '');
      btn.dataset.idx = i;
      btn.onclick = () => switchQuality(i);
      if (firstBtn) { btn.classList.add('active'); firstBtn = false; }
      qualitySelector.appendChild(btn);
    });

    // Pick best supported format
    const bestV = pickFormat(playerData.videos);
    const bestA = pickFormat(playerData.audios);

    // Determine whether DASH/MSE is usable at all
    const mseAvailable = typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported;
    const dashUsable = !!(bestV && bestA && mseAvailable &&
      bestV.initRange && bestA.initRange && bestV.indexRange && bestA.indexRange &&
      (supportedVideo.length > 0 || MediaSource.isTypeSupported(bestV.mimeType)));

    if (dashUsable) {
      try {
        console.log('Using video:', bestV.height + 'p', bestV.mimeType);
        console.log('Using audio:', bestA.mimeType);
        await initPlayback(bestV, bestA);
        // DASH succeeded as primary path
        return;
      } catch(e) {
        console.warn('DASH/MSE playback failed, attempting HLS fallback:', e.message);
        showStatus('DASH playback failed (' + e.message + '). Trying HLS fallback...');
      }
    } else {
      showStatus('No compatible DASH format found. Trying HLS fallback...');
    }

    // ---- HLS fallback (only reached when DASH is unusable or failed) ----
    if (playerData.hlsManifestUrl) {
      try { await startHls(playerData.hlsManifestUrl, playerData.title || title); return; }
      catch(e) { showError('HLS fallback failed: ' + e.message); console.error(e); }
    } else {
      showError('This video cannot be played: no compatible DASH format and no HLS fallback is available.');
    }
  } catch(e) {
    // Network / unexpected error during player fetch or DASH setup
    if (playerData && playerData.hlsManifestUrl) {
      try { await startHls(playerData.hlsManifestUrl, title); return; }
      catch(e2) { console.error(e2); }
    }
    videoTitle.textContent = 'Error: ' + e.message;
    showError('Error loading video: ' + e.message);
    console.error(e);
  }
}

// ========== HLS fallback ==========
async function startHls(manifestUrl, title) {
  videoTitle.textContent = title || 'Playing (HLS)';
  qualitySelector.innerHTML = '';
  teardownMse();
  vSB = null; aSB = null;
  if (window.Hls && window.Hls.isSupported()) {
    const hls = new Hls();
    hlsInstance = hls;
    hls.on(Hls.Events.ERROR, (evt, data) => {
      if (!data.fatal) return;
      switch (data.type) {
        case Hls.ErrorTypes.NETWORK_ERROR:
          console.warn('HLS network error, retrying...'); hls.startLoad(); break;
        case Hls.ErrorTypes.MEDIA_ERROR:
          console.warn('HLS media error, recovering...'); hls.recoverMediaError(); break;
        default:
          showError('HLS playback failed: ' + (data.details || data.type));
          hls.destroy(); hlsInstance = null; break;
      }
    });
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      clearStatus();
      videoEl.play().catch(e => console.warn('autoplay blocked:', e.message));
    });
    hls.loadSource(manifestUrl);
    hls.attachMedia(videoEl);
  } else if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
    // Native HLS (Safari / iOS)
    videoEl.src = manifestUrl;
    videoEl.addEventListener('loadedmetadata', () => {
      clearStatus();
      videoEl.play().catch(e => console.warn('autoplay blocked:', e.message));
    }, { once: true });
  } else {
    throw new Error('HLS is not supported in this browser');
  }
}

function switchQuality(idx) {
  destroyHls();
  const t = videoEl.currentTime;
  qualitySelector.querySelectorAll('button').forEach(b => b.classList.toggle('active', +b.dataset.idx === idx));
  const vf = playerData.videos[idx];
  const af = pickFormat(playerData.audios);
  initPlayback(vf, af).then(() => {
    if (t > 0 && videoEl.duration) videoEl.currentTime = Math.min(t, videoEl.duration - 0.5);
  });
}

function destroyHls() {
  if (hlsInstance) { try { hlsInstance.destroy(); } catch(e) {} hlsInstance = null; }
}

searchBtn.onclick = () => { const q = searchInput.value.trim(); if (q) doSearch(q); };
searchInput.onkeydown = (e) => { if (e.key === 'Enter') searchBtn.click(); };
backBtn.onclick = () => {
  session++;
  abortAllFetches();
  prefetching = false;
  destroyHls();
  videoEl.pause(); videoEl.src = '';
  if (ms?.readyState === 'open') try { ms.endOfStream(); } catch(e) {}
  clearStatus();
  playerSection.classList.add('hidden'); resultsSection.classList.remove('hidden');
};
