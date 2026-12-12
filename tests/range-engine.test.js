'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function createFrame(url = 'https://example.com/watch') {
  let onMessage;
  let onStorageChange;
  let timerId = 0;
  const location = new URL(url);
  const window = new EventTarget();
  window.top = window;
  window.location = location;
  window.innerWidth = 800;
  window.innerHeight = 600;
  const document = new EventTarget();

  class Media extends EventTarget {
    isConnected = true;
    paused = true;
    ended = false;
    loop = false;
    duration = 100;
    readyState = 3;
    playbackRate = 1;
    src = 'https://example.com/first.mp4';
    currentSrc = this.src;
    srcObject = null;
    currentTime = 0;
    nextPlay = null;

    getRootNode() { return document; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 640, bottom: 360 }; }
    hasAttribute() { return this.loop; }

    play() {
      this.paused = false;
      const result = this.nextPlay;
      this.nextPlay = null;
      return result || Promise.resolve();
    }

    pause() { this.paused = true; }

    deferPlay() {
      let resolve, reject;
      this.nextPlay = new Promise((ok, fail) => {
        resolve = ok;
        reject = fail;
      });
      return { resolve, reject };
    }
  }

  class Video extends Media {}
  class Audio extends Media {}
  const media = new Video();
  document.querySelectorAll = (selector) => selector === 'video, audio' ? [media] : [];
  const chrome = {
    runtime: { onMessage: { addListener(listener) { onMessage = listener; } } },
    storage: {
      local: { get(defaults, respond) { respond(defaults); } },
      onChanged: { addListener(listener) { onStorageChange = listener; } }
    }
  };

  const context = vm.createContext({
    chrome, document, window, location, URL,
    CustomEvent: class extends Event {
      constructor(type, { detail }) {
        super(type);
        this.detail = detail;
      }
    },
    Element: Media, HTMLMediaElement: Media, HTMLVideoElement: Video, HTMLAudioElement: Audio,
    ShadowRoot: class {},
    setTimeout: () => ++timerId, clearTimeout() {},
    requestAnimationFrame: () => ++timerId, cancelAnimationFrame() {}
  });

  for (const file of ['core.js', 'engine.js', 'bridge.js']) {
    const filename = path.join(__dirname, '..', file);
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  }

  const send = (type, fields = {}) => new Promise((resolve) => {
    const pending = onMessage({ type, ...fields }, {}, (reply) => {
      // Match Chrome's JSON serialization across extension contexts.
      resolve(JSON.parse(JSON.stringify(reply)));
    });
    if (!pending) resolve(undefined);
  });

  return {
    media,
    send,
    disable() {
      onStorageChange({ disabledHosts: { newValue: { 'example.com': true } } }, 'local');
    }
  };
}

async function target(frame) {
  const { instanceId, mediaId, mediaKey } = await frame.send('GET_VIDEO_INFO');
  return { targetInstanceId: instanceId, targetMediaId: mediaId, targetMediaKey: mediaKey };
}

test('two failed starts restore the confirmed interval and the position before either seek', async () => {
  const frame = createFrame();
  const selected = await target(frame);
  const setRange = (start, end) => frame.send('SET_RANGE', { ...selected, start, end });
  assert.equal((await setRange(1, 5)).ok, true);
  frame.media.currentTime = 3;

  const firstPlay = frame.media.deferPlay();
  const first = setRange(12, 15);
  const secondPlay = frame.media.deferPlay();
  const second = setRange(20, 25);
  assert.equal(frame.media.currentTime, 20);
  frame.media.pause();
  firstPlay.reject(new Error('First play aborted'));
  secondPlay.reject(new Error('Second play aborted'));

  assert.deepEqual(await first, { ok: false, stale: true });
  assert.equal((await second).ok, false);
  const info = await frame.send('GET_VIDEO_INFO');
  assert.deepEqual(info.range, { start: 1, end: 5, active: true });
  assert.equal(info.currentTime, 3);
});

test('an aborted start cannot seek the replacement while currentSrc still points to the old source', async () => {
  const frame = createFrame();
  const selected = await target(frame);
  frame.media.currentTime = 7;
  const play = frame.media.deferPlay();
  const start = frame.send('SET_RANGE', { ...selected, start: 12, end: 15 });

  // Setting src can abort the play promise before currentSrc reports the new resource.
  frame.media.src = 'https://example.com/second.mp4';
  frame.media.readyState = 0;
  frame.media.currentTime = 0;
  frame.media.pause();
  play.reject(new DOMException('A new load interrupted playback', 'AbortError'));
  assert.deepEqual(await start, { ok: false, stale: true });
  assert.equal(frame.media.currentTime, 0);

  frame.media.currentSrc = frame.media.src;
  frame.media.readyState = 1;
  const info = await frame.send('GET_VIDEO_INFO');
  assert.equal(info.mediaKey, 'https://example.com/second.mp4');
  assert.equal(info.range, null);
});

test('a range command during a source switch cannot seek or play the replacement', async () => {
  const frame = createFrame();
  const selected = await target(frame);
  const draft = { startText: '00:12', endText: '00:15' };
  await frame.send('SAVE_DRAFT', { ...selected, ...draft });
  await frame.send('SET_RANGE', { ...selected, start: 1, end: 5 });
  frame.media.pause();
  frame.media.src = 'https://example.com/second.mp4';
  frame.media.readyState = 0;
  frame.media.currentTime = 0;

  const reply = await frame.send('SET_RANGE', { ...selected, start: 12, end: 15 });
  assert.equal(reply.ok, false);
  assert.equal(reply.sourceChanging, true);
  assert.equal(frame.media.currentTime, 0);
  assert.equal(frame.media.paused, true);

  frame.media.currentSrc = frame.media.src;
  const loading = await frame.send('GET_VIDEO_INFO');
  assert.equal(loading.sourceChanging, true);
  assert.equal(loading.mediaKey, selected.targetMediaKey);
  assert.deepEqual(loading.draft, draft);
  const stillLoading = await frame.send('SET_RANGE', { ...selected, start: 12, end: 15 });
  assert.equal(stillLoading.sourceChanging, true);
  assert.equal(frame.media.currentTime, 0);
  assert.deepEqual(await frame.send('CLEAR_RANGE', selected), { ok: true });
  assert.equal((await frame.send('GET_VIDEO_INFO')).draft, null);
  await frame.send('SAVE_DRAFT', { ...selected, ...draft });

  frame.media.readyState = 1;
  const confirmed = await frame.send('GET_VIDEO_INFO');
  assert.equal(confirmed.sourceChanging, false);
  assert.deepEqual(confirmed.draft, draft);
  const next = await target(frame);
  assert.equal((await frame.send('SET_RANGE', { ...next, start: 12, end: 15 })).ok, true);
  assert.equal(frame.media.currentTime, 12);
});

test('an unedited draft is cleared once a replacement with the same media key is ready', async () => {
  const frame = createFrame('https://www.youtube.com/watch?v=same-key');
  const selected = await target(frame);
  const draft = { startText: '00:12', endText: '00:15' };
  await frame.send('SAVE_DRAFT', { ...selected, ...draft });

  frame.media.src = 'https://example.com/second.mp4';
  frame.media.readyState = 0;
  const loading = await frame.send('GET_VIDEO_INFO');
  assert.equal(loading.sourceChanging, true);
  assert.deepEqual(loading.draft, draft);

  frame.media.currentSrc = frame.media.src;
  frame.media.readyState = 1;
  const confirmed = await frame.send('GET_VIDEO_INFO');
  assert.equal(confirmed.sourceChanging, false);
  assert.notEqual(confirmed.mediaId, selected.targetMediaId);
  assert.equal(confirmed.mediaKey, selected.targetMediaKey);
  assert.equal(confirmed.draft, null);
});

test('a successful play result does not commit an interval after the source changes', async () => {
  const frame = createFrame();
  const selected = await target(frame);
  const play = frame.media.deferPlay();
  const start = frame.send('SET_RANGE', { ...selected, start: 12, end: 15 });

  frame.media.src = 'https://example.com/second.mp4';
  frame.media.currentSrc = frame.media.src;
  frame.media.currentTime = 0;
  play.resolve();

  assert.deepEqual(await start, { ok: false, stale: true });
  assert.equal((await frame.send('GET_VIDEO_INFO')).range, null);
  assert.equal(frame.media.currentTime, 0);
});

test('a play result that arrives after the site is disabled cannot confirm an interval', async () => {
  const frame = createFrame();
  const selected = await target(frame);
  const play = frame.media.deferPlay();
  const start = frame.send('SET_RANGE', { ...selected, start: 12, end: 15 });

  frame.disable();
  await Promise.resolve();
  play.resolve();

  assert.deepEqual(await start, { ok: false, stale: true });
  assert.equal((await frame.send('GET_VIDEO_INFO')).range.active, false);
});

for (const result of ['success', 'failure']) {
  test(`clearing an interval discards a late play ${result}`, async () => {
    const frame = createFrame();
    const selected = await target(frame);
    assert.equal((await frame.send('SET_RANGE', { ...selected, start: 1, end: 5 })).ok, true);
    frame.media.currentTime = 3;
    const play = frame.media.deferPlay();
    const start = frame.send('SET_RANGE', { ...selected, start: 12, end: 15 });

    assert.deepEqual(await frame.send('CLEAR_RANGE', selected), { ok: true });
    frame.media.currentTime = 16;
    if (result === 'success') {
      play.resolve();
    } else {
      frame.media.pause();
      play.reject(new DOMException('Playback was interrupted', 'AbortError'));
    }

    assert.deepEqual(await start, { ok: false, stale: true });
    const info = await frame.send('GET_VIDEO_INFO');
    assert.equal(info.range, null);
    assert.equal(info.currentTime, 16);
  });
}
