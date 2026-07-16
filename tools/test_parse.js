'use strict';
// Loads the REAL parsePlayer from ../server.js (without starting the server)
// and runs it against sample_player.json to verify split logic and n-handling.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
// Strip the auto-start line 'server.listen(...)' so requiring does not bind a port.
const stripped = serverSrc
  .split('\n')
  .filter(l => !l.includes('server.listen'))
  .join('\n');

const sandbox = {
  https: {}, http: {}, fs, path, URL: require('url').URL, console,
  module: { exports: {} }, exports: {}, require,
};
sandbox.global = sandbox;
vm.createContext(sandbox);
vm.runInContext(stripped + '\nthis.parsePlayer = parsePlayer;', sandbox);

const parsePlayer = sandbox.parsePlayer;

const r = JSON.parse(fs.readFileSync(path.join(__dirname, 'sample_player.json'), 'utf8'));
const out = parsePlayer(r);

console.log('=== parsePlayer output ===');
console.log('title:', out.title, '| duration:', out.duration);
console.log('videos count:', out.videos.length, '(should be 2 progressive)');
console.log('audios count:', out.audios.length, '(should be 3 adaptive: 2 video + 1 audio)');

const hasN = s => /[?&]n=/.test(s);
const vN = out.videos.filter(v => hasN(v.url)).length;
const aN = out.audios.filter(a => hasN(a.url)).length;

console.log('\nvideos with raw &n= (un-descrambled):', vN, '/', out.videos.length);
console.log('audios with raw &n= (un-descrambled):', aN, '/', out.audios.length);

console.log('\n--- sample URLs as emitted to client ---');
console.log('video[0].url (progressive itag18):');
console.log('  ', out.videos.find(v => v.itag === 18)?.url.slice(0, 140), '...');
const audio = out.audios.find(a => a.itag === 140);
console.log('audio[140].url contains &n= :', hasN(audio.url));
console.log('  n value emitted verbatim:', decodeURIComponent((audio.url.match(/[?&]n=([^&]+)/) || [])[1] || 'NONE'));

console.log('\n=== VERDICT ===');
console.log('parsePlayer performs NO n-descramble: it passes f.url raw (server.js:49).');
console.log('Adaptive audio/video URLs still carry the throttling n param untouched.');
