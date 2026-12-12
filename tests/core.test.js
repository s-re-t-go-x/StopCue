'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../core.js');

test('Core export is frozen against mutation', () => {
  assert.equal(Object.isFrozen(Core), true);
});

test('parseTimeInput handles seconds, mm:ss, hh:mm:ss, Chinese colons, decimal seconds, and rejects invalid inputs', () => {
  assert.deepEqual(Core.parseTimeInput('   '), { empty: true, value: null });
  assert.deepEqual(Core.parseTimeInput('90'), { empty: false, value: 90 });
  assert.deepEqual(Core.parseTimeInput('12.5'), { empty: false, value: 12.5 });
  assert.deepEqual(Core.parseTimeInput('1:30'), { empty: false, value: 90 });
  assert.deepEqual(Core.parseTimeInput('1:30.5'), { empty: false, value: 90.5 });
  assert.deepEqual(Core.parseTimeInput('1：02：30'), { empty: false, value: 3750 });

  assert.ok(Core.parseTimeInput('1.5:30').error);
  assert.ok(Core.parseTimeInput('1.2:00:00').error);
  assert.ok(Core.parseTimeInput('1:65').error);
  assert.ok(Core.parseTimeInput('1:75:00').error);
  assert.ok(Core.parseTimeInput('abc').error);
  assert.ok(Core.parseTimeInput('1:2:3:4').error);
});

test('formatTime formats durations and supports optional decimal preservation', () => {
  assert.equal(Core.formatTime(null), '--:--');
  assert.equal(Core.formatTime(NaN), '--:--');
  assert.equal(Core.formatTime(-5), '--:--');
  assert.equal(Core.formatTime(65), '01:05');
  assert.equal(Core.formatTime(90.5), '01:30');
  assert.equal(Core.formatTime(90.5, true), '01:30.5');
  assert.equal(Core.formatTime(90, true), '01:30');
  assert.equal(Core.formatTime(3725), '1:02:05');
});

test('getPreEndStopTime protects short clips and ignores streams/unknown durations', () => {
  assert.equal(Core.getPreEndStopTime(NaN), null);
  assert.equal(Core.getPreEndStopTime(Infinity), null);
  assert.equal(Core.getPreEndStopTime(1.0), null);
  assert.equal(Core.getPreEndStopTime(2.5), 2.35);
  assert.equal(Core.getPreEndStopTime(60), 59.75);
});

test('getTargetStopInfo prioritizes active range and caps at pre-end threshold', () => {
  assert.deepEqual(Core.getTargetStopInfo(60, null), {
    targetTime: 59.75,
    snapTo: null,
    nearEnd: true
  });

  assert.deepEqual(Core.getTargetStopInfo(60, { active: true, start: 10, end: 30 }), {
    targetTime: 30,
    snapTo: 30,
    nearEnd: false
  });

  assert.deepEqual(Core.getTargetStopInfo(60, { active: true, start: 10, end: 60 }), {
    targetTime: 59.75,
    snapTo: 59.75,
    nearEnd: true
  });
});

test('validateRange enforces preEnd upper bound and clamps end to effectiveMax', () => {
  assert.equal(Core.validateRange(60, 70, 60).ok, false);
  assert.equal(Core.validateRange(99.9, 100, 100).ok, false);
  assert.equal(Core.validateRange(20, 10, 60).ok, false);
  assert.deepEqual(Core.validateRange(10, 80, 60), { ok: true, start: 10, end: 59.75 });
  assert.deepEqual(Core.validateRange(10, null, 60), { ok: true, start: 10, end: null });
});

test('isManagedDuration skips <= 3s sound effects for audio only', () => {
  assert.equal(Core.isManagedDuration(true, 1.5), false);
  assert.equal(Core.isManagedDuration(true, 3), false);
  assert.equal(Core.isManagedDuration(true, 3.1), true);
  assert.equal(Core.isManagedDuration(true, NaN), true);
  assert.equal(Core.isManagedDuration(false, 1.5), true);
});

test('createSiteAdapter matches YouTube domains strictly and rejects lookalikes', () => {
  const yt = Core.createSiteAdapter('www.youtube.com', { pathname: '/watch', search: '?v=abc' });
  assert.equal(yt.name, 'youtube');
  assert.equal(yt.getMediaKey(), '/watch?v=abc');

  const rootYt = Core.createSiteAdapter('youtube.com', { pathname: '/shorts/1', search: '' });
  assert.equal(rootYt.name, 'youtube');

  const fakeYt = Core.createSiteAdapter('notyoutube.com', { href: 'https://notyoutube.com/a' });
  assert.equal(fakeYt.name, 'default');
  assert.equal(fakeYt.isAd(), false);
});
