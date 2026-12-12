((root) => {
  'use strict';

  const MIN_AUDIO_DURATION_SEC = 3;

  const formatTime = (sec, preserveDecimal = false) => {
    if (sec === null || sec === undefined || !Number.isFinite(sec) || sec < 0) {
      return '--:--';
    }
    const whole = Math.floor(sec);
    const frac = preserveDecimal ? Math.round((sec - whole) * 10) / 10 : 0;
    const adjustedWhole = frac >= 1 ? whole + 1 : whole;
    const h = Math.floor(adjustedWhole / 3600);
    const m = Math.floor((adjustedWhole % 3600) / 60);
    const s = adjustedWhole % 60;
    const pad = (n) => String(n).padStart(2, '0');
    const secStr = frac > 0 && frac < 1
      ? `${pad(s)}.${String(Math.round(frac * 10))}`
      : pad(s);
    return h > 0 ? `${h}:${pad(m)}:${secStr}` : `${pad(m)}:${secStr}`;
  };

  const parseTimeInput = (raw) => {
    if (typeof raw !== 'string') return { empty: true, value: null };
    const text = raw.trim().replace(/：/g, ':');
    if (!text) return { empty: true, value: null };

    if (/^\d+(\.\d+)?$/.test(text)) {
      return { empty: false, value: parseFloat(text) };
    }

    const parts = text.split(':');
    if (parts.length < 2 || parts.length > 3) {
      return { error: '时间格式无效，请输入如 90、1:30 或 1:02:30。' };
    }

    // 仅允许最后一段（秒）带小数，小时和分钟必须为整数
    const intParts = parts.slice(0, -1);
    const secPart = parts[parts.length - 1];
    if (intParts.some((p) => !/^\d+$/.test(p)) || !/^\d+(\.\d+)?$/.test(secPart)) {
      return { error: '时间格式错误（仅秒数允许小数，小时与分钟须为整数）。' };
    }

    const ints = intParts.map((p) => parseInt(p, 10));
    const sec = parseFloat(secPart);

    if (parts.length === 2) {
      const [m] = ints;
      if (sec >= 60) return { error: '秒数应小于 60（若直接输总秒数请勿加冒号）。' };
      return { empty: false, value: m * 60 + sec };
    }

    const [h, m] = ints;
    if (m >= 60 || sec >= 60) return { error: '分钟和秒数应小于 60。' };
    return { empty: false, value: h * 3600 + m * 60 + sec };
  };

  // 在真正触发 ended 前约 0.25s 主动暂停，防止平台触发下一集/下一首跳转
  const getPreEndStopTime = (duration) => {
    if (!Number.isFinite(duration) || duration <= 1.2) return null;
    const margin = duration <= 3 ? 0.15 : 0.25;
    return duration - margin;
  };

  const getTargetStopInfo = (duration, range) => {
    const preEnd = getPreEndStopTime(duration);

    if (range && range.active && range.end !== null) {
      const effectiveEnd = preEnd !== null ? Math.min(range.end, preEnd) : range.end;
      return {
        targetTime: effectiveEnd,
        snapTo: effectiveEnd,
        nearEnd: preEnd !== null && effectiveEnd >= preEnd - 0.05
      };
    }

    if (preEnd !== null) {
      return {
        targetTime: preEnd,
        snapTo: null,
        nearEnd: true
      };
    }

    return null;
  };

  const validateRange = (rawStart, rawEnd, rawDuration) => {
    const duration = Number.isFinite(rawDuration) ? rawDuration : null;
    const start = typeof rawStart === 'number' && Number.isFinite(rawStart) && rawStart >= 0 ? rawStart : 0;
    let end = typeof rawEnd === 'number' && Number.isFinite(rawEnd) && rawEnd >= 0 ? rawEnd : null;

    const preEnd = duration !== null ? getPreEndStopTime(duration) : null;
    const effectiveMax = preEnd !== null ? preEnd : duration;

    if (effectiveMax !== null && start >= effectiveMax) {
      return { ok: false, error: '开始时间不能大于或过于接近总时长结尾。' };
    }
    if (end !== null && end <= start) {
      return { ok: false, error: '结束时间必须大于开始时间。' };
    }
    if (effectiveMax !== null && end !== null && end > effectiveMax) {
      end = effectiveMax;
    }

    return { ok: true, start, end };
  };

  const isManagedDuration = (isAudio, duration) => {
    if (!isAudio) return true;
    if (Number.isFinite(duration) && duration > 0 && duration <= MIN_AUDIO_DURATION_SEC) {
      return false;
    }
    return true;
  };

  const isYouTubeHost = (hostname = '') => {
    const host = String(hostname).toLowerCase();
    return host === 'youtube.com' || host.endsWith('.youtube.com');
  };

  // 策略模式：按站点提供平台特判，核心引擎保持平台无关
  const createSiteAdapter = (hostname = '', loc = null, doc = null) => {
    if (isYouTubeHost(hostname)) {
      return Object.freeze({
        name: 'youtube',
        getMediaKey: () => {
          const l = loc || (typeof location !== 'undefined' ? location : { pathname: '', search: '' });
          return `${l.pathname}${l.search}`;
        },
        isAd: (media) => Boolean(media && media.isConnected && media.closest('.ad-showing, .ad-interrupting')),
        onStopped: () => {
          const d = doc || (typeof document !== 'undefined' ? document : null);
          if (!d) return;
          const tryCancel = () => {
            const btn = d.querySelector('.ytp-autonav-endscreen-upnext-cancel-button');
            if (btn && btn.offsetParent !== null) {
              btn.click();
            }
          };
          tryCancel();
          setTimeout(tryCancel, 400);
          setTimeout(tryCancel, 1200);
        }
      });
    }

    return Object.freeze({
      name: 'default',
      getMediaKey: (media) => {
        const l = loc || (typeof location !== 'undefined' ? location : { href: '' });
        return (media && (media.currentSrc || media.src)) || l.href;
      },
      isAd: () => false,
      onStopped: () => {}
    });
  };

  const api = Object.freeze({
    MIN_AUDIO_DURATION_SEC,
    formatTime,
    parseTimeInput,
    getPreEndStopTime,
    getTargetStopInfo,
    validateRange,
    isManagedDuration,
    isYouTubeHost,
    createSiteAdapter
  });

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.StopCueCore = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
