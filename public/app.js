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
function fetchRange(url, start, end) {
  return fetch('/api/stream?url=' + encodeURIComponent(url), { headers: { Range: 'bytes=' + start + '-' + end } })
    .then(r => { if (!r.ok && r.status !== 206) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); });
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

// ========== Load batch of segments as one request ==========
async function loadBatch(sb, url, segs, startIdx, loaded, sid) {
  const idxs = [];
  for (let i = startIdx; i < segs.length && idxs.length < 20; i++) {
    if (!loaded.has(i)) idxs.push(i); else break;
  }
  if (!idxs.length) return;
  idxs.forEach(i => loaded.add(i));
  const first = segs[idxs[0]], last = segs[idxs[idxs.length - 1]];
  try {
    const raw = await fetchRange(url, first.s, last.e);
    if (sid !== session) return;
    const full = new Uint8Array(raw);
    for (const i of idxs) {
      if (sid !== session) break;
      const seg = segs[i];
      const sOff = seg.s - first.s, eOff = seg.e - first.s + 1;
      await waitReady(sb);
      if (sid !== session) break;
      await appendBuf(sb, full.slice(sOff, eOff).buffer);
    }
  } catch(e) {
    console.warn('batch fetch err:', e.message);
    idxs.forEach(i => loaded.delete(i));
    showStatus('Stream request failed (' + e.message + '). Will retry on next seek/play.');
  }
}

// ========== Load from time ==========
async function loadFromTime(t, sid) {
  if (sid !== session) return;
  const vStart = findSeg(vSegs, t);
  const aStart = findSeg(aSegs, t);
  await Promise.all([
    loadBatch(vSB, vFmt.url, vSegs, vStart, vLoaded, sid),
    loadBatch(aSB, aFmt.url, aSegs, aStart, aLoaded, sid)
  ]);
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
  const sid = session;
  const t = videoEl.currentTime;
  const buf = vSB?.buffered;
  if (buf?.length) {
    for (let i = 0; i < buf.length; i++) {
      if (t >= buf.start(i) && t <= buf.end(i)) return;
    }
  }
  loadFromTime(t, sid);
});

videoEl.addEventListener('timeupdate', () => {
  if (!vSB) return;
  const buf = vSB.buffered;
  if (buf?.length > 0 && videoEl.currentTime > buf.end(buf.length-1) - 15) {
    loadFromTime(videoEl.currentTime, session);
  }
});

videoEl.addEventListener('error', e => { console.error('Video error:', videoEl.error); showError('Video playback error: ' + (videoEl.error?.message || 'media failed to load')); });

// ========== Play video ==========
async function playVideo(videoId, title) {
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

    // Build quality buttons with supported codecs only
    const seen = new Set();
    const validFormats = [];
    (playerData.videos || []).forEach((v, i) => {
      if (seen.has(v.height)) return;
      // Only show formats supported by MSE
      if (!MediaSource.isTypeSupported(v.mimeType)) return;
      seen.add(v.height);
      validFormats.push(i);
      const btn = document.createElement('button');
      btn.textContent = v.height + 'p' + (v.fps > 30 ? v.fps : '');
      btn.dataset.idx = i;
      btn.onclick = () => switchQuality(i);
      if (validFormats.length === 1) btn.classList.add('active');
      qualitySelector.appendChild(btn);
    });

    // Pick best supported format
    const bestV = pickFormat(playerData.videos);
    const bestA = pickFormat(playerData.audios);

    // Determine whether DASH/MSE is usable at all
    const mseAvailable = typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported;
    const dashUsable = !!(bestV && bestA && mseAvailable &&
      bestV.initRange && bestA.initRange && bestV.indexRange && bestA.indexRange &&
      (validFormats.length > 0 || MediaSource.isTypeSupported(bestV.mimeType)));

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
  destroyHls();
  videoEl.pause(); videoEl.src = '';
  if (ms?.readyState === 'open') try { ms.endOfStream(); } catch(e) {}
  clearStatus();
  playerSection.classList.add('hidden'); resultsSection.classList.remove('hidden');
};
