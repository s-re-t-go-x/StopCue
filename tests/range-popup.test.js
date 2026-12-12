'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { setImmediate: flush } = require('node:timers/promises');

async function createPopup() {
  const elements = new Map();
  const messages = [];
  let poll;

  const element = (id) => {
    if (!elements.has(id)) {
      const control = new EventTarget();
      Object.assign(control, {
        className: '',
        value: '',
        textContent: '',
        classList: { contains: (name) => control.className.split(' ').includes(name) }
      });
      elements.set(id, control);
    }
    return elements.get(id);
  };

  const context = vm.createContext({
    URL,
    document: { getElementById: element },
    setInterval(callback) { poll = callback; },
    chrome: {
      tabs: {
        async query() { return [{ id: 7, url: 'https://example.com/watch' }]; },
        sendMessage(_tab, message) {
          return new Promise((reply) => messages.push({ ...message, reply }));
        }
      },
      storage: { local: { async get() { return { disabledHosts: {} }; } } }
    }
  });

  for (const file of ['core.js', 'popup.js']) {
    const filename = path.join(__dirname, '..', file);
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  }
  await flush();

  const takeMessage = (type) => {
    const index = messages.findIndex((message) => message.type === type);
    assert.notEqual(index, -1, `Expected ${type}`);
    return messages.splice(index, 1)[0];
  };
  return { element, poll, takeMessage };
}

function mediaInfo(instanceId, startText) {
  return {
    ok: true,
    instanceId,
    mediaId: 1,
    mediaKey: `https://example.com/${instanceId}.mp4`,
    mediaType: 'video',
    paused: false,
    currentTime: 2,
    duration: 100,
    draft: { startText, endText: '80' }
  };
}

test('a late clear response preserves a newer draft for the same player', async () => {
  const popup = await createPopup();
  popup.takeMessage('GET_VIDEO_INFO').reply(mediaInfo('a', '10'));
  await flush();

  popup.element('clearRangeBtn').dispatchEvent(new Event('click'));
  const clear = popup.takeMessage('CLEAR_RANGE');
  const input = popup.element('startInput');
  input.value = '55';
  input.dispatchEvent(new Event('input'));
  const draft = popup.takeMessage('SAVE_DRAFT');
  assert.equal(draft.startText, '55');
  draft.reply({ ok: true });
  clear.reply({ ok: true });
  await flush();

  assert.equal(input.value, '55');
  assert.equal(popup.element('endInput').value, '80');
});

test('a late play acknowledgement cannot overwrite the clear confirmation', async () => {
  const popup = await createPopup();
  popup.takeMessage('GET_VIDEO_INFO').reply(mediaInfo('a', '10'));
  await flush();

  popup.element('playRangeBtn').dispatchEvent(new Event('click'));
  const play = popup.takeMessage('SET_RANGE');
  popup.element('clearRangeBtn').dispatchEvent(new Event('click'));
  popup.takeMessage('CLEAR_RANGE').reply({ ok: true });
  await flush();

  play.reply({ ok: true, range: { start: 10, end: 80, active: true } });
  await flush();
  assert.equal(popup.element('statusBox').textContent, '已清除时间区间限制。');
  assert.equal(popup.element('startInput').value, '');
  assert.equal(popup.element('endInput').value, '');
});

test('a late clear response cannot erase the draft displayed after switching players', async () => {
  const popup = await createPopup();
  popup.takeMessage('GET_VIDEO_INFO').reply(mediaInfo('a', '10'));
  await flush();

  popup.element('clearRangeBtn').dispatchEvent(new Event('click'));
  const clear = popup.takeMessage('CLEAR_RANGE');
  assert.equal(clear.targetInstanceId, 'a');
  popup.poll();
  popup.takeMessage('GET_VIDEO_INFO').reply(mediaInfo('b', '20'));
  await flush();

  clear.reply({ ok: true });
  await flush();
  assert.equal(popup.element('startInput').value, '20');
  assert.equal(popup.element('endInput').value, '80');
});

test('an older polling response cannot restore the previous interval target', async () => {
  const popup = await createPopup();
  const older = popup.takeMessage('GET_VIDEO_INFO');
  popup.poll();
  popup.takeMessage('GET_VIDEO_INFO').reply(mediaInfo('b', '20'));
  await flush();
  older.reply(mediaInfo('a', '10'));
  await flush();

  assert.equal(popup.element('startInput').value, '20');
  popup.element('clearRangeBtn').dispatchEvent(new Event('click'));
  const clear = popup.takeMessage('CLEAR_RANGE');
  assert.equal(clear.targetInstanceId, 'b');
  clear.reply({ ok: true });
});
