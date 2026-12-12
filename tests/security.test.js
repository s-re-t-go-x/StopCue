'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function createSecurityFrame({ url = 'https://example.com/watch', loadOrder = ['core.js', 'engine.js', 'bridge.js'] } = {}) {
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
    getRootNode() { return document; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 640, bottom: 360 }; }
    hasAttribute() { return this.loop; }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
  }

  class Video extends Media {}
  class Audio extends Media {}
  const media = new Video();
  document.querySelectorAll = (selector) => selector === 'video, audio' ? [media] : [];

  const extId = 'test-extension-id';
  const chrome = {
    runtime: {
      id: extId,
      onMessage: { addListener(listener) { onMessage = listener; } }
    },
    storage: {
      local: { get(defaults, respond) { respond(defaults); } },
      onChanged: { addListener(listener) { onStorageChange = listener; } }
    }
  };

  class CustomEventPolyfill extends Event {
    constructor(type, init = {}) {
      super(type);
      this.detail = init.detail;
    }
  }

  const context = vm.createContext({
    chrome,
    crypto: { getRandomValues: (arr) => crypto.randomFillSync(arr) },
    document,
    window,
    location,
    URL,
    CustomEvent: CustomEventPolyfill,
    Element: Media,
    HTMLMediaElement: Media,
    HTMLVideoElement: Video,
    HTMLAudioElement: Audio,
    ShadowRoot: class {},
    setTimeout: () => ++timerId,
    clearTimeout() {},
    requestAnimationFrame: () => ++timerId,
    cancelAnimationFrame() {}
  });

  for (const file of loadOrder) {
    const filename = path.join(__dirname, '..', file);
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  }

  const send = (type, fields = {}, sender = { id: extId }) => new Promise((resolve) => {
    const pending = onMessage({ type, ...fields }, sender, (reply) => {
      resolve(JSON.parse(JSON.stringify(reply)));
    });
    if (!pending) resolve(undefined);
  });

  return { context, document, media, send, CustomEventPolyfill, extId, onStorageChange };
}

test('bridge/engine handshake works when bridge.js loads before engine.js', async () => {
  const frame = createSecurityFrame({ loadOrder: ['bridge.js', 'core.js', 'engine.js'] });
  const info = await frame.send('GET_VIDEO_INFO');
  assert.equal(info.ok, true);
  assert.equal(info.mediaType, 'video');
});

test('page scripts cannot disable StopCue via forged legacy event or replay handshake to leak token', async () => {
  const frame = createSecurityFrame();
  let leakedToken = null;
  frame.document.addEventListener('__stopcue_init__', (e) => {
    leakedToken = e.detail;
  });

  // Page attempts to trigger bridge to re-broadcast token
  frame.document.dispatchEvent(new frame.CustomEventPolyfill('__stopcue_ready__', { detail: 'spoof' }));
  assert.equal(leakedToken, null);

  // Page attempts to re-init engine with an attacker-chosen token
  frame.document.dispatchEvent(
    new frame.CustomEventPolyfill('__stopcue_init__', { detail: JSON.stringify({ token: '0123456789abcdef0123456789abcdef' }) })
  );
  frame.document.dispatchEvent(
    new frame.CustomEventPolyfill('__stopcue_req_0123456789abcdef0123456789abcdef__', {
      detail: JSON.stringify({ reqId: 1, msg: { type: 'SET_SITE_ENABLED', enabled: false } })
    })
  );

  // Page attempts legacy hardcoded event
  frame.document.dispatchEvent(
    new frame.CustomEventPolyfill('__stopcue_req__', {
      detail: JSON.stringify({ reqId: 1, msg: { type: 'SET_SITE_ENABLED', enabled: false } })
    })
  );

  // StopCue must still be enabled and accept SET_RANGE
  const info = await frame.send('GET_VIDEO_INFO');
  const rangeRes = await frame.send('SET_RANGE', {
    targetInstanceId: info.instanceId,
    targetMediaId: info.mediaId,
    targetMediaKey: info.mediaKey,
    start: 1,
    end: 5
  });
  assert.equal(rangeRes.ok, true);
});

test('bridge.js rejects runtime messages from foreign senders or non-allowlisted types', async () => {
  const frame = createSecurityFrame();

  const foreignRes = await frame.send('GET_VIDEO_INFO', {}, { id: 'other-extension-id' });
  assert.equal(foreignRes, undefined);

  const disallowedRes = await frame.send('SET_SITE_ENABLED', { enabled: false });
  assert.equal(disallowedRes, undefined);

  // Site remains enabled
  const info = await frame.send('GET_VIDEO_INFO');
  const rangeRes = await frame.send('SET_RANGE', {
    targetInstanceId: info.instanceId,
    targetMediaId: info.mediaId,
    targetMediaKey: info.mediaKey,
    start: 2,
    end: 6
  });
  assert.equal(rangeRes.ok, true);
});

test('prototype property hostnames like constructor are not falsely treated as disabled', async () => {
  const frame = createSecurityFrame({ url: 'https://constructor/watch' });
  const info = await frame.send('GET_VIDEO_INFO');
  const rangeRes = await frame.send('SET_RANGE', {
    targetInstanceId: info.instanceId,
    targetMediaId: info.mediaId,
    targetMediaKey: info.mediaKey,
    start: 1,
    end: 5
  });
  assert.equal(rangeRes.ok, true);
});

test('background.js verifies sender.id before returning top host', () => {
  let listener;
  const chrome = {
    runtime: {
      id: 'my-ext-id',
      onMessage: { addListener(fn) { listener = fn; } }
    }
  };
  const context = vm.createContext({ chrome, URL });
  const filename = path.join(__dirname, '..', 'background.js');
  vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });

  let foreignReply = 'not-called';
  listener({ type: 'GET_TOP_HOST' }, { id: 'evil-ext', tab: { url: 'https://example.com/a' } }, (res) => {
    foreignReply = res;
  });
  assert.equal(foreignReply, 'not-called');

  let validReply = null;
  listener({ type: 'GET_TOP_HOST' }, { id: 'my-ext-id', tab: { url: 'https://Example.COM/a' } }, (res) => {
    validReply = res;
  });
  assert.deepEqual(JSON.parse(JSON.stringify(validReply)), { host: 'example.com' });
});
