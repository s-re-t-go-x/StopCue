(() => {
  'use strict';

  if (window.__STOPCUE_ENGINE_LOADED__) return;
  window.__STOPCUE_ENGINE_LOADED__ = true;

  const Core = globalThis.StopCueCore;
  if (!Core) return;
  try {
    delete globalThis.StopCueCore;
  } catch (_) {}

  const INIT_EVENT = '__stopcue_init__';
  const READY_EVENT = '__stopcue_ready__';
  const ACK_EVENT = '__stopcue_ack__';
  const MAX_DRAFT_LEN = 32;

  // 在 document_start 缓存原生内置方法，防止页面脚本篡改全局对象干扰扩展通信与计时
  const nativeJSONParse = JSON.parse;
  const nativeJSONStringify = JSON.stringify;
  const NativeCustomEvent = CustomEvent;
  const nativeDocDispatch = document.dispatchEvent.bind(document);
  const nativeDocAddListener = document.addEventListener.bind(document);
  const nativeDocRemoveListener = document.removeEventListener.bind(document);
  const nativeDateNow = Date.now;
  const nativeSetTimeout = setTimeout;
  const nativeClearTimeout = clearTimeout;
  const nativeRAF = requestAnimationFrame;
  const nativeCancelRAF = cancelAnimationFrame;
  const hasOwn = Object.prototype.hasOwnProperty;

  const generateInstanceId = () => {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(12);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    return `${Math.random().toString(36).slice(2)}${nativeDateNow().toString(36)}`;
  };

  const INSTANCE_ID = generateInstanceId();
  const USER_INTENT_WINDOW_MS = 1800;
  const AUTO_NEXT_BLOCK_WINDOW_MS = 4000;
  const MAX_TIMEOUT_MS = 2147483647;
  const PLAY_KEYS = new Set([
    ' ', 'k', 'K', 'Enter', 'MediaPlayPause',
    'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'
  ]);

  const adapter = Core.createSiteAdapter(location.hostname, location, document);
  const origPlay = HTMLMediaElement.prototype.play;
  const origPause = HTMLMediaElement.prototype.pause;
  const origAttachShadow = Element.prototype.attachShadow;

  let siteEnabled = true;
  let resetEpoch = 0;
  let mediaIdSeq = 0;
  let lastUserActionTime = 0;
  let autoNextBlockedUntil = 0;
  let lastInteractedMedia = null;
  let lastActiveMedia = null;

  const mediaState = new WeakMap();
  const attachedTargets = new WeakSet();
  const activeMediaSet = new Set();
  const playingMediaSet = new Set(); // 精确记录已处于正常播放状态的媒体
  const directMediaSet = new Set();  // 游离 new Audio() + Shadow DOM 媒体
  const loopModifiedMedia = new Set();

  // ==========================================
  // 1. 记录真实的用户主动交互（仅限 isTrusted 事件，防自触发与伪造）
  // ==========================================
  const markUserAction = (e) => {
    if (!e || !e.isTrusted) return;
    lastUserActionTime = nativeDateNow();
    autoNextBlockedUntil = 0;
    if (e.target instanceof Element) {
      const nearest = e.target.closest('video, audio') ||
        e.target.parentElement?.querySelector('video, audio');
      if (nearest instanceof HTMLMediaElement) {
        lastInteractedMedia = nearest;
      }
    }
  };

  window.addEventListener('pointerdown', markUserAction, true);
  window.addEventListener('click', markUserAction, true);
  window.addEventListener('keydown', (e) => {
    if (PLAY_KEYS.has(e.key)) markUserAction(e);
  }, true);

  const hasRecentUserIntent = (windowMs = USER_INTENT_WINDOW_MS) =>
    nativeDateNow() - lastUserActionTime <= windowMs;

  // ==========================================
  // 2. 媒体识别与状态管理（区分已移除的 DOM 播放器与游离 new Audio()）
  // ==========================================
  const isRemovedFromDom = (media) => {
    const st = mediaState.get(media);
    return Boolean(st && st.wasConnected && !media.isConnected);
  };

  const isManagedMedia = (el) => {
    if (!(el instanceof HTMLMediaElement)) return false;
    if (isRemovedFromDom(el)) return false;
    return Core.isManagedDuration(el instanceof HTMLAudioElement, el.duration);
  };

  const getState = (media) => {
    let state = mediaState.get(media);
    if (!state) {
      state = {
        id: ++mediaIdSeq,
        wasConnected: Boolean(media.isConnected),
        epoch: resetEpoch,
        ended: false,
        stoppedNearEnd: false,
        nativeLoopKey: null,
        lastTime: 0,
        lastDuration: 0,
        range: null,             // 当前监控使用的区间
        pendingRangeStart: null, // 等待浏览器确认起播的操作
        rangeSource: null,       // 最近一次已确认的媒体来源
        sourceChanging: false,
        draft: null,          // { startText, endText, mediaKey, duringSwitch? }
        rafId: null,
        timerId: null
      };
      mediaState.set(media, state);
      return state;
    }

    if (media.isConnected) {
      state.wasConnected = true;
    }

    if (state.epoch !== resetEpoch) {
      state.epoch = resetEpoch;
      state.ended = false;
      state.stoppedNearEnd = false;
      state.pendingRangeStart = null;
      if (state.range) state.range.active = false;
    }
    return state;
  };

  const syncMediaKey = (media, state) => {
    const key = adapter.getMediaKey(media);
    const hasMetadata = media.readyState > 0;
    const wasChanging = state.sourceChanging;
    const previous = state.rangeSource;
    const selectingUrl = !media.srcObject && media.src && media.currentSrc && media.src !== media.currentSrc;
    state.sourceChanging = Boolean(selectingUrl || (!hasMetadata && (wasChanging || previous?.hasMetadata)));

    if (!previous || (!state.sourceChanging && (
      wasChanging || previous.key !== key || previous.hasMetadata !== hasMetadata
    ))) {
      state.rangeSource = { key, hasMetadata };
    }
    if (wasChanging && !state.sourceChanging) {
      // 新来源就绪后，使用新 ID 拒绝旧目标的迟到命令。
      state.id = ++mediaIdSeq;
      if (state.draft?.duringSwitch) {
        state.draft.mediaKey = key;
        state.draft.duringSwitch = false;
      } else {
        state.draft = null;
      }
    }

    const source = state.pendingRangeStart?.source;
    // 换源时 src 可能先于 currentSrc 更新。
    const sourceChanged = source && (
      source.key !== key ||
      source.src !== media.src ||
      source.srcObject !== media.srcObject ||
      (source.currentSrc && source.currentSrc !== media.currentSrc) ||
      (source.hadMetadata && media.readyState === 0)
    );
    if (state.range && (state.sourceChanging || sourceChanged || state.range.mediaKey !== key)) {
      state.range = null;
      state.pendingRangeStart = null;
      stopAllTimers(media, state);
    }
    if (state.draft && !state.sourceChanging && state.draft.mediaKey !== key) {
      state.draft = null;
    }
    return key;
  };

  const disableLoopIfNeeded = (media, state) => {
    if (media.loop || media.hasAttribute('loop')) {
      state.nativeLoopKey = adapter.getMediaKey(media);
      loopModifiedMedia.add(media);
      media.loop = false;
      if (media.hasAttribute('loop')) media.removeAttribute('loop');
    }
  };

  // ==========================================
  // 3. 前台高精度监控（rAF） + 后台剩余时长定时器兜底（setTimeout）
  // ==========================================
  const stopMonitor = (state) => {
    if (state.rafId !== null) {
      nativeCancelRAF(state.rafId);
      state.rafId = null;
    }
  };

  const stopTimer = (state) => {
    if (state.timerId !== null) {
      nativeClearTimeout(state.timerId);
      state.timerId = null;
    }
  };

  const stopAllTimers = (media, state) => {
    stopMonitor(state);
    stopTimer(state);
    activeMediaSet.delete(media);
  };

  const pauseAndLock = (media, state, { snapTo = null, nearEnd = false } = {}) => {
    if (state.range) state.range.active = false;
    state.pendingRangeStart = null;
    state.ended = true;
    state.stoppedNearEnd = nearEnd;
    autoNextBlockedUntil = nativeDateNow() + AUTO_NEXT_BLOCK_WINDOW_MS;
    playingMediaSet.delete(media);
    stopAllTimers(media, state);
    origPause.call(media);
    if (snapTo !== null && Number.isFinite(snapTo)) {
      try {
        media.currentTime = snapTo;
      } catch (_) {}
    }
    adapter.onStopped();
  };

  const checkStopThresholds = (media, state) => {
    if (!siteEnabled) return false;
    syncMediaKey(media, state);

    const target = Core.getTargetStopInfo(media.duration, state.range);
    if (!target) return false;

    const tolerance = target.snapTo !== null ? 0.03 : 0;
    if (media.currentTime >= target.targetTime - tolerance) {
      if (adapter.isAd(media)) return false;
      pauseAndLock(media, state, {
        snapTo: target.snapTo,
        nearEnd: target.nearEnd
      });
      return true;
    }

    return false;
  };

  const scheduleBackgroundTimer = (media, state) => {
    stopTimer(state);
    if (!siteEnabled || media.paused || media.ended) {
      activeMediaSet.delete(media);
      return;
    }

    const target = Core.getTargetStopInfo(media.duration, state.range);
    if (!target) return;

    const remainingSec = target.targetTime - media.currentTime;
    if (remainingSec <= 0) {
      checkStopThresholds(media, state);
      return;
    }

    const rate = media.playbackRate > 0 ? media.playbackRate : 1;
    const delayMs = Math.min(MAX_TIMEOUT_MS, Math.max(20, Math.floor((remainingSec / rate) * 1000)));

    activeMediaSet.add(media);
    state.timerId = nativeSetTimeout(() => {
      state.timerId = null;
      if (!siteEnabled || media.paused || media.ended) {
        activeMediaSet.delete(media);
        return;
      }
      if (!checkStopThresholds(media, state)) {
        scheduleBackgroundTimer(media, state);
      }
    }, delayMs);
  };

  const shouldRunHighPrecisionMonitor = (media, state) => {
    if (!siteEnabled || document.hidden || media.paused || media.ended) return false;
    if (state.range && state.range.active && state.range.end !== null) return true;

    const duration = media.duration;
    return Number.isFinite(duration) && duration > 1.2 && duration - media.currentTime <= 1.5;
  };

  const ensureMonitor = (media, state) => {
    if (state.rafId !== null) return;
    if (!shouldRunHighPrecisionMonitor(media, state)) return;

    const tick = () => {
      if (!shouldRunHighPrecisionMonitor(media, state)) {
        state.rafId = null;
        return;
      }
      if (checkStopThresholds(media, state)) return;
      state.rafId = nativeRAF(tick);
    };
    state.rafId = nativeRAF(tick);
  };

  const syncTimers = (media, state) => {
    if (!siteEnabled) return;
    ensureMonitor(media, state);
    scheduleBackgroundTimer(media, state);
  };

  document.addEventListener('visibilitychange', () => {
    if (!siteEnabled) return;
    for (const media of Array.from(activeMediaSet)) {
      if (media.paused || media.ended) {
        activeMediaSet.delete(media);
        continue;
      }
      const state = mediaState.get(media);
      if (state) syncTimers(media, state);
    }
  });

  // ==========================================
  // 4. 统一媒体事件处理
  // ==========================================
  const isBlockedAutoPlay = (media, state) => {
    if (hasRecentUserIntent()) return false;
    if (state.ended) return true;
    if (nativeDateNow() < autoNextBlockedUntil && !playingMediaSet.has(media)) {
      return true;
    }
    return false;
  };

  const handlePlay = (e) => {
    const media = e.target;
    if (!isManagedMedia(media)) return;
    const state = getState(media);
    if (isNonLightDom(media)) {
      directMediaSet.add(media);
      pruneDirectSet();
    }
    lastActiveMedia = media;
    if (!siteEnabled) {
      playingMediaSet.add(media);
      return;
    }

    disableLoopIfNeeded(media, state);
    syncMediaKey(media, state);

    if (isBlockedAutoPlay(media, state)) {
      playingMediaSet.delete(media);
      origPause.call(media);
      return;
    }

    if (state.ended || nativeDateNow() < autoNextBlockedUntil) {
      if (
        state.stoppedNearEnd &&
        (!state.range || !state.range.active) &&
        Number.isFinite(media.duration) &&
        media.currentTime >= media.duration - 0.5
      ) {
        try {
          media.currentTime = 0;
        } catch (_) {}
      }
      state.ended = false;
      state.stoppedNearEnd = false;
      if (hasRecentUserIntent()) autoNextBlockedUntil = 0;
    }

    playingMediaSet.add(media);
    syncTimers(media, state);
  };

  const handlePause = (e) => {
    const media = e.target;
    if (!(media instanceof HTMLMediaElement)) return;
    playingMediaSet.delete(media);
    const state = mediaState.get(media);
    if (state) stopAllTimers(media, state);
  };

  const handleTimingChange = (e) => {
    const media = e.target;
    if (!siteEnabled || !isManagedMedia(media)) return;
    if (media.paused || media.ended) return;
    syncTimers(media, getState(media));
  };

  const handleEnded = (e) => {
    const media = e.target;
    if (!isManagedMedia(media)) return;
    playingMediaSet.delete(media);
    if (!siteEnabled || adapter.isAd(media)) return;

    e.stopImmediatePropagation();
    e.preventDefault();

    const state = getState(media);
    pauseAndLock(media, state, {
      snapTo: Core.getPreEndStopTime(media.duration),
      nearEnd: true
    });
  };

  const handleTimeUpdate = (e) => {
    const media = e.target;
    if (!isManagedMedia(media)) return;
    const state = getState(media);
    if (isNonLightDom(media)) {
      directMediaSet.add(media);
      pruneDirectSet();
    }
    lastActiveMedia = media;
    if (!siteEnabled) return;

    disableLoopIfNeeded(media, state);

    if (checkStopThresholds(media, state)) return;

    ensureMonitor(media, state);
    if (state.timerId === null && !media.paused && !media.ended) {
      scheduleBackgroundTimer(media, state);
    }

    const duration = media.duration;
    const current = media.currentTime;
    const isSameDuration =
      Number.isFinite(duration) &&
      duration > 1 &&
      Math.abs(state.lastDuration - duration) < 0.5;

    if (
      isSameDuration &&
      state.lastTime > duration - 0.8 &&
      current < 0.5 &&
      !hasRecentUserIntent(1500) &&
      !adapter.isAd(media)
    ) {
      pauseAndLock(media, state, { nearEnd: true });
    }

    state.lastTime = current;
    state.lastDuration = Number.isFinite(duration) ? duration : 0;
  };

  const attachMediaListeners = (target) => {
    if (!target || attachedTargets.has(target)) return;
    attachedTargets.add(target);
    target.addEventListener('play', handlePlay, true);
    target.addEventListener('playing', handlePlay, true);
    target.addEventListener('pause', handlePause, true);
    target.addEventListener('seeked', handleTimingChange, true);
    target.addEventListener('ratechange', handleTimingChange, true);
    target.addEventListener('durationchange', handleTimingChange, true);
    target.addEventListener('ended', handleEnded, true);
    target.addEventListener('timeupdate', handleTimeUpdate, true);
  };

  attachMediaListeners(document);

  // ==========================================
  // 5. 捕获 Shadow DOM（含 closed 与原生 autoplay）及游离 new Audio()
  // ==========================================
  const isNonLightDom = (media) =>
    !media.isConnected || media.getRootNode() instanceof ShadowRoot;

  const pruneDirectSet = () => {
    if (directMediaSet.size <= 12) return;
    for (const m of Array.from(directMediaSet)) {
      if (directMediaSet.size <= 8) break;
      if (isRemovedFromDom(m) || (m !== lastActiveMedia && m.paused && !m.isConnected)) {
        directMediaSet.delete(m);
      }
    }
  };

  const registerDirectMedia = (media) => {
    if (!(media instanceof HTMLMediaElement) || !isNonLightDom(media) || isRemovedFromDom(media)) {
      return;
    }
    directMediaSet.add(media);
    pruneDirectSet();
    attachMediaListeners(media);
  };

  if (typeof origAttachShadow === 'function') {
    Element.prototype.attachShadow = function (...args) {
      const shadow = origAttachShadow.apply(this, args);
      attachMediaListeners(shadow);
      return shadow;
    };
  }

  HTMLMediaElement.prototype.play = function (...args) {
    registerDirectMedia(this);

    if (siteEnabled && isManagedMedia(this)) {
      const state = getState(this);
      if (isBlockedAutoPlay(this, state)) {
        playingMediaSet.delete(this);
        origPause.call(this);
        return Promise.resolve();
      }
    }

    return origPlay.apply(this, args);
  };

  // ==========================================
  // 6. 媒体查找（排除曾挂载后已被 DOM 移除的旧播放器）
  // ==========================================
  const queryShadowMedia = (root = document, results = [], inShadow = false) => {
    const elements = root.querySelectorAll ? root.querySelectorAll('video, audio') : [];
    for (const el of elements) {
      if (inShadow) registerDirectMedia(el);
      results.push(el);
    }
    const allNodes = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (const node of allNodes) {
      if (node.shadowRoot) queryShadowMedia(node.shadowRoot, results, true);
    }
    return results;
  };

  const collectMedia = (includeShadowScan = false) => {
    const seen = new Set();
    const list = [];
    const add = (m) => {
      if (!m || seen.has(m) || isRemovedFromDom(m)) return;
      seen.add(m);
      list.push(m);
    };

    const domMedia = includeShadowScan
      ? queryShadowMedia()
      : document.querySelectorAll('video, audio');

    for (const m of domMedia) {
      if (m.isConnected) getState(m);
      add(m);
    }
    for (const m of directMediaSet) add(m);
    add(lastActiveMedia);
    return list;
  };

  const getVisibleArea = (el) => {
    if (!el.isConnected) return 0;
    const rect = el.getBoundingClientRect();
    const w = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
    const h = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
    return w * h;
  };

  const isReadyMedia = (m) =>
    isManagedMedia(m) && (m.readyState >= 1 || Number.isFinite(m.duration) || m.currentSrc || m.src || m.srcObject);

  const findMediaById = (targetMediaId) => {
    for (const m of collectMedia(false)) {
      const st = mediaState.get(m);
      if (st && st.id === targetMediaId) return m;
    }
    for (const m of collectMedia(true)) {
      const st = mediaState.get(m);
      if (st && st.id === targetMediaId) return m;
    }
    return null;
  };

  const findTargetMedia = () => {
    let mediaList = collectMedia(false).filter(isReadyMedia);
    let playing = mediaList.filter((m) => !m.paused && !m.ended);

    if (playing.length === 0 && (mediaList.length === 0 || directMediaSet.size === 0)) {
      const fullList = collectMedia(true).filter(isReadyMedia);
      if (fullList.length > mediaList.length) {
        mediaList = fullList;
        playing = mediaList.filter((m) => !m.paused && !m.ended);
      }
    }

    if (mediaList.length === 0) return null;

    if (playing.length > 0) {
      playing.sort((a, b) => {
        const aArea = a instanceof HTMLVideoElement ? getVisibleArea(a) : 0;
        const bArea = b instanceof HTMLVideoElement ? getVisibleArea(b) : 0;
        if (bArea !== aArea) return bArea - aArea;
        return (b === lastActiveMedia ? 1 : 0) - (a === lastActiveMedia ? 1 : 0);
      });
      return playing[0];
    }

    const visibleVideos = mediaList
      .filter((m) => m instanceof HTMLVideoElement)
      .map((m) => ({ m, area: getVisibleArea(m) }))
      .filter((item) => item.area > 0)
      .sort((a, b) => b.area - a.area);
    if (visibleVideos.length > 0) return visibleVideos[0].m;

    if (lastActiveMedia && isManagedMedia(lastActiveMedia)) return lastActiveMedia;
    if (lastInteractedMedia && isManagedMedia(lastInteractedMedia)) return lastInteractedMedia;
    return mediaList[0];
  };

  // ==========================================
  // 7. 命令映射表（校验 mediaId + mediaKey，失败同时回滚播放位置与区间）
  // ==========================================
  const applySiteEnabled = (enabled) => {
    siteEnabled = enabled !== false;
    if (!siteEnabled) {
      resetEpoch += 1;
      autoNextBlockedUntil = 0;

      for (const media of Array.from(activeMediaSet)) {
        const state = mediaState.get(media);
        if (state) stopAllTimers(media, state);
      }
      activeMediaSet.clear();

      for (const media of Array.from(loopModifiedMedia)) {
        const state = mediaState.get(media);
        if (state && state.nativeLoopKey && adapter.getMediaKey(media) === state.nativeLoopKey) {
          media.loop = true;
        }
        if (state) state.nativeLoopKey = null;
      }
      loopModifiedMedia.clear();
      return;
    }

    for (const media of collectMedia(false)) {
      if (!media.paused && !media.ended && isManagedMedia(media)) {
        const state = getState(media);
        playingMediaSet.add(media);
        disableLoopIfNeeded(media, state);
        syncTimers(media, state);
      }
    }
  };

  const finishRangeStart = (media, state, operation, error = null) => {
    if (
      state.pendingRangeStart !== operation ||
      !siteEnabled || state.epoch !== resetEpoch || isRemovedFromDom(media)
    ) {
      return { ok: false, stale: true };
    }

    syncMediaKey(media, state);
    if (state.pendingRangeStart !== operation) {
      return { ok: false, stale: true };
    }

    state.pendingRangeStart = null;
    if (error === null) {
      const { start, end } = state.range;
      return { ok: true, range: { start, end, active: true } };
    }

    const { range, time } = operation.before;
    state.range = range;
    if (Number.isFinite(time) && media.currentTime !== time) {
      try {
        media.currentTime = time;
      } catch (_) {}
    }
    if (range) {
      syncTimers(media, state);
    } else {
      stopAllTimers(media, state);
    }
    return { ok: false, error };
  };

  const MEDIA_COMMANDS = Object.assign(Object.create(null), {
    GET_VIDEO_INFO: (media, state, _msg, key) => ({
      ok: true,
      instanceId: INSTANCE_ID,
      mediaId: state.id,
      mediaKey: key,
      sourceChanging: state.sourceChanging,
      mediaType: media instanceof HTMLAudioElement ? 'audio' : 'video',
      currentTime: media.currentTime || 0,
      duration: Number.isFinite(media.duration) ? media.duration : null,
      paused: media.paused,
      range: state.range
        ? { start: state.range.start, end: state.range.end, active: state.range.active }
        : null,
      draft: state.draft
        ? { startText: state.draft.startText, endText: state.draft.endText }
        : null
    }),

    SAVE_DRAFT: (_media, state, msg, key) => {
      state.draft = {
        startText: typeof msg.startText === 'string' ? msg.startText.slice(0, MAX_DRAFT_LEN) : '',
        endText: typeof msg.endText === 'string' ? msg.endText.slice(0, MAX_DRAFT_LEN) : '',
        mediaKey: key,
        duringSwitch: state.sourceChanging
      };
      return { ok: true };
    },

    SET_RANGE: (media, state, msg, key) => {
      if (!siteEnabled) {
        return { ok: false, error: '当前网站已关闭 StopCue，请先打开上方开关。' };
      }
      if (state.sourceChanging) {
        return { ok: false, sourceChanging: true, error: '正在切换媒体，请等新媒体就绪后再开始区间播放。' };
      }

      const check = Core.validateRange(msg.start, msg.end, media.duration);
      if (!check.ok) {
        return { ok: false, error: check.error };
      }

      disableLoopIfNeeded(media, state);
      const operation = {
        source: {
          key,
          src: media.src,
          srcObject: media.srcObject,
          currentSrc: media.currentSrc,
          hadMetadata: media.readyState > 0
        },
        // 连续起播共用第一次跳转前的区间和位置。
        before: state.pendingRangeStart?.before ?? {
          range: state.range?.active ? state.range : null,
          time: media.currentTime
        }
      };
      state.pendingRangeStart = operation;
      state.range = { start: check.start, end: check.end, active: true, mediaKey: key };
      if (typeof msg.startText === 'string' || typeof msg.endText === 'string') {
        state.draft = {
          startText: typeof msg.startText === 'string' ? msg.startText.slice(0, MAX_DRAFT_LEN) : '',
          endText: typeof msg.endText === 'string' ? msg.endText.slice(0, MAX_DRAFT_LEN) : '',
          mediaKey: key
        };
      }
      state.ended = false;
      state.stoppedNearEnd = false;
      autoNextBlockedUntil = 0;
      lastUserActionTime = nativeDateNow();

      try {
        media.currentTime = check.start;
      } catch (_) {
        return finishRangeStart(media, state, operation, '当前播放器暂不支持跳转时间点。');
      }

      const playPromise = origPlay.call(media);
      syncTimers(media, state);

      if (playPromise && typeof playPromise.then === 'function') {
        return playPromise.then(
          () => finishRangeStart(media, state, operation),
          () => finishRangeStart(media, state, operation, '浏览器阻止了播放，请先手动点一次播放器后再试。')
        );
      }

      return finishRangeStart(media, state, operation);
    },

    CLEAR_RANGE: (media, state) => {
      state.pendingRangeStart = null;
      state.range = null;
      state.draft = null;
      stopMonitor(state);
      if (siteEnabled && !media.paused && !media.ended) {
        scheduleBackgroundTimer(media, state);
      } else {
        stopTimer(state);
      }
      return { ok: true };
    }
  });

  let reqEventName = null;
  let resEventName = null;

  const dispatchRes = (reqId, res) => {
    if (!resEventName) return;
    nativeDocDispatch(
      new NativeCustomEvent(resEventName, {
        detail: nativeJSONStringify({ reqId, res })
      })
    );
  };

  const handleBridgeCommand = (msg) => {
    if (!msg || typeof msg.type !== 'string') return null;

    if (msg.type === 'SET_SITE_ENABLED') {
      applySiteEnabled(msg.enabled);
      return { ok: true };
    }

    if (msg.targetInstanceId && msg.targetInstanceId !== INSTANCE_ID) {
      return null;
    }

    if (!hasOwn.call(MEDIA_COMMANDS, msg.type)) {
      return null;
    }

    let media;
    if (msg.type !== 'GET_VIDEO_INFO' && typeof msg.targetMediaId === 'number') {
      media = findMediaById(msg.targetMediaId);
      if (!media) {
        return { ok: false, error: '当前播放器已切换或失效，请重新打开弹窗确认。' };
      }
    } else {
      media = findTargetMedia();
      if (!media) return null;
    }

    const state = getState(media);
    const currentKey = syncMediaKey(media, state);
    const key = state.sourceChanging ? state.rangeSource.key : currentKey;

    if (
      msg.type !== 'GET_VIDEO_INFO' &&
      ((typeof msg.targetMediaId === 'number' && msg.targetMediaId !== state.id) ||
        (typeof msg.targetMediaKey === 'string' && msg.targetMediaKey !== key))
    ) {
      return { ok: false, error: '当前播放内容已切换，请重新确认时间区间。' };
    }

    return MEDIA_COMMANDS[msg.type](media, state, msg, key);
  };

  const onBridgeRequest = (e) => {
    if (typeof e.detail !== 'string') return;
    let payload;
    try {
      payload = nativeJSONParse(e.detail);
    } catch (_) {
      return;
    }
    if (!payload || typeof payload !== 'object') return;

    const res = handleBridgeCommand(payload.msg);
    if (res && typeof res.then === 'function') {
      dispatchRes(payload.reqId, { __pending: true });
      res.then(
        (finalRes) => dispatchRes(payload.reqId, finalRes),
        () => dispatchRes(payload.reqId, { ok: false, error: '操作失败，请重试。' })
      );
    } else {
      dispatchRes(payload.reqId, res);
    }
  };

  // 一次性接收 bridge.js 在 document_start 下发的随机通道令牌，随后立即移除握手监听
  const onInitHandshake = (e) => {
    if (reqEventName !== null || typeof e.detail !== 'string') return;
    let payload;
    try {
      payload = nativeJSONParse(e.detail);
    } catch (_) {
      return;
    }
    if (!payload || typeof payload.token !== 'string' || payload.token.length < 16) return;

    reqEventName = `__stopcue_req_${payload.token}__`;
    resEventName = `__stopcue_res_${payload.token}__`;
    nativeDocRemoveListener(INIT_EVENT, onInitHandshake);
    nativeDocAddListener(reqEventName, onBridgeRequest);
    nativeDocDispatch(new NativeCustomEvent(ACK_EVENT, { detail: 'ok' }));
  };

  nativeDocAddListener(INIT_EVENT, onInitHandshake);
  nativeDocDispatch(new NativeCustomEvent(READY_EVENT, { detail: 'ready' }));
})();
