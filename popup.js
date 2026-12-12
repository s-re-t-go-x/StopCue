(() => {
  'use strict';

  const { formatTime, parseTimeInput } = globalThis.StopCueCore;
  const hasOwn = Object.prototype.hasOwnProperty;
  const MAX_STATUS_LEN = 120;
  const MAX_DRAFT_LEN = 32;

  const sanitizeErrorText = (raw, fallback) => {
    if (typeof raw !== 'string') return fallback;
    const trimmed = raw.trim();
    return trimmed ? trimmed.slice(0, MAX_STATUS_LEN) : fallback;
  };

  const siteHostText = document.getElementById('siteHostText');
  const siteToggle = document.getElementById('siteToggle');
  const videoStateText = document.getElementById('videoStateText');
  const timeText = document.getElementById('timeText');
  const startInput = document.getElementById('startInput');
  const endInput = document.getElementById('endInput');
  const setStartNowBtn = document.getElementById('setStartNow');
  const setEndNowBtn = document.getElementById('setEndNow');
  const playRangeBtn = document.getElementById('playRangeBtn');
  const clearRangeBtn = document.getElementById('clearRangeBtn');
  const statusBox = document.getElementById('statusBox');

  let activeTabId = null;
  let currentHost = '';
  let targetInstanceId = null;
  let targetMediaId = null;
  let targetMediaKey = null;
  let actionSeq = 0;
  let mediaInfoSeq = 0;
  let latestMediaInfoSeq = 0;
  let siteEnabled = true;
  let latestInfo = null;
  let statusSource = ''; // 'poll' | 'action'

  const showStatus = (text, type = 'info', source = 'action') => {
    if (!text) {
      statusSource = '';
      statusBox.className = 'status';
      statusBox.textContent = '';
      return;
    }
    statusSource = source;
    statusBox.className = `status ${type}`;
    statusBox.textContent = text;
  };

  const setControlsEnabled = (enabled) => {
    const canUse = enabled && siteEnabled;
    startInput.disabled = !canUse;
    endInput.disabled = !canUse;
    setStartNowBtn.disabled = !canUse;
    setEndNowBtn.disabled = !canUse;
    playRangeBtn.disabled = !canUse || latestInfo?.sourceChanging === true;
    clearRangeBtn.disabled = !canUse;
  };

  const syncInputsFromInfo = (res) => {
    if (res.draft && (typeof res.draft.startText === 'string' || typeof res.draft.endText === 'string') && (res.draft.startText || res.draft.endText)) {
      startInput.value = typeof res.draft.startText === 'string' ? res.draft.startText.slice(0, MAX_DRAFT_LEN) : '';
      endInput.value = typeof res.draft.endText === 'string' ? res.draft.endText.slice(0, MAX_DRAFT_LEN) : '';
    } else if (res.range) {
      startInput.value = formatTime(res.range.start, true);
      endInput.value = res.range.end !== null ? formatTime(res.range.end, true) : '';
    } else {
      startInput.value = '';
      endInput.value = '';
    }

    if (siteEnabled && res.range && res.range.active) {
      const endLabel = res.range.end !== null ? formatTime(res.range.end, true) : '结尾';
      showStatus(`区间生效中：${formatTime(res.range.start, true)} → ${endLabel}`, 'info', 'poll');
    } else if (statusSource === 'poll') {
      showStatus('');
    }
  };

  const initActiveTab = async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.id === undefined) {
      throw new Error('NO_TAB');
    }
    activeTabId = tab.id;

    try {
      const url = new URL(tab.url || '');
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        currentHost = url.hostname.toLowerCase();
      }
    } catch (_) {
      currentHost = '';
    }

    if (!currentHost) {
      siteHostText.textContent = '非网页页面';
      siteToggle.disabled = true;
      videoStateText.textContent = '当前页面不支持';
      return false;
    }

    siteHostText.textContent = currentHost;
    siteToggle.disabled = false;

    const data = await chrome.storage.local.get({ disabledHosts: {} });
    const storedHosts = data?.disabledHosts;
    const disabled = Boolean(storedHosts && hasOwn.call(storedHosts, currentHost) && storedHosts[currentHost]);
    siteEnabled = !disabled;
    siteToggle.checked = siteEnabled;

    if (!siteEnabled) {
      showStatus(`已在 ${currentHost} 关闭 StopCue，音视频将正常连播。`, 'info', 'action');
    }
    return true;
  };

  const sendToActiveTab = async (message) => {
    if (activeTabId === null) {
      await initActiveTab();
    }
    return chrome.tabs.sendMessage(activeTabId, message);
  };

  const saveDraft = () => {
    actionSeq += 1;
    sendToActiveTab({
      type: 'SAVE_DRAFT',
      targetInstanceId,
      targetMediaId,
      targetMediaKey,
      startText: startInput.value,
      endText: endInput.value
    }).catch(() => {});
  };

  const refreshMediaInfo = async () => {
    const seq = ++mediaInfoSeq;
    const res = await sendToActiveTab({ type: 'GET_VIDEO_INFO' }).catch(() => null);
    if (seq < latestMediaInfoSeq) return;
    latestMediaInfoSeq = seq;

    if (!res?.ok) {
      if (latestInfo) actionSeq += 1;
      latestInfo = null;
      targetInstanceId = null;
      targetMediaId = null;
      targetMediaKey = null;
      setControlsEnabled(false);
      videoStateText.textContent = '未检测到音视频';
      timeText.textContent = '--:-- / --:--';
      if (siteEnabled) {
        showStatus('当前页面未找到可控制的音视频，或请刷新页面后重试。', 'error', 'poll');
      }
      return;
    }

    const targetChanged =
      res.instanceId !== targetInstanceId ||
      res.mediaId !== targetMediaId ||
      res.mediaKey !== targetMediaKey;

    latestInfo = res;
    targetInstanceId = res.instanceId ?? null;
    targetMediaId = res.mediaId ?? null;
    targetMediaKey = res.mediaKey ?? null;
    setControlsEnabled(true);

    const label = res.mediaType === 'audio' ? '当前音频' : '当前视频';
    videoStateText.textContent = res.sourceChanging
      ? '正在切换媒体…'
      : `${label}（${res.paused ? '已暂停' : '播放中'}）`;
    timeText.textContent = `${formatTime(res.currentTime)} / ${formatTime(res.duration)}`;

    if (statusSource === 'poll' && statusBox.classList.contains('error')) {
      showStatus('');
    }

    if (targetChanged) {
      actionSeq += 1;
      syncInputsFromInfo(res);
    }
  };

  siteToggle.addEventListener('change', async () => {
    if (!currentHost) return;
    actionSeq += 1;
    siteEnabled = siteToggle.checked;

    const data = await chrome.storage.local.get({ disabledHosts: {} });
    const disabledHosts = { ...(data?.disabledHosts || {}) };
    if (siteEnabled) {
      delete disabledHosts[currentHost];
    } else {
      disabledHosts[currentHost] = true;
    }
    await chrome.storage.local.set({ disabledHosts });

    setControlsEnabled(Boolean(latestInfo));
    if (siteEnabled) {
      showStatus(`已在 ${currentHost} 开启 StopCue。`, 'success', 'action');
    } else {
      showStatus(`已在 ${currentHost} 关闭 StopCue，音视频将正常连播。`, 'info', 'action');
    }
  });

  const applyRange = async () => {
    const mySeq = ++actionSeq;
    if (!siteEnabled) {
      showStatus('当前网站已关闭 StopCue，请先打开上方开关。', 'error', 'action');
      return;
    }
    if (latestInfo?.sourceChanging) return;

    const parsedStart = parseTimeInput(startInput.value);
    if (parsedStart.error) {
      showStatus(`开始时间错误：${parsedStart.error}`, 'error', 'action');
      return;
    }

    const parsedEnd = parseTimeInput(endInput.value);
    if (parsedEnd.error) {
      showStatus(`结束时间错误：${parsedEnd.error}`, 'error', 'action');
      return;
    }

    const start = parsedStart.empty ? 0 : parsedStart.value;
    const end = parsedEnd.empty ? null : parsedEnd.value;

    if (end !== null && end <= start) {
      showStatus('结束时间必须大于开始时间。', 'error', 'action');
      return;
    }

    try {
      const res = await sendToActiveTab({
        type: 'SET_RANGE',
        targetInstanceId,
        targetMediaId,
        targetMediaKey,
        start,
        end,
        startText: startInput.value,
        endText: endInput.value
      });
      if (mySeq !== actionSeq || res?.stale) return;
      if (res?.sourceChanging) {
        showStatus(sanitizeErrorText(res.error, '正在切换媒体，请稍候重试。'), 'info', 'poll');
        refreshMediaInfo();
        return;
      }
      if (!res || !res.ok) {
        showStatus(sanitizeErrorText(res?.error, '设置区间失败，请刷新页面后重试。'), 'error', 'action');
        return;
      }
      const endLabel = res.range.end !== null ? formatTime(res.range.end, true) : '结尾';
      showStatus(`已开始播放：${formatTime(res.range.start, true)} → ${endLabel}，到点自动停止。`, 'success', 'action');
      refreshMediaInfo();
    } catch (_) {
      if (mySeq !== actionSeq) return;
      showStatus('无法连接到当前页面音视频，请刷新页面后重试。', 'error', 'action');
    }
  };

  setStartNowBtn.addEventListener('click', () => {
    if (latestInfo) {
      startInput.value = formatTime(latestInfo.currentTime);
      saveDraft();
      showStatus(`已记录开始时间：${startInput.value}，可去拖动进度条再设结束时间。`, 'info', 'action');
    }
  });

  setEndNowBtn.addEventListener('click', () => {
    if (latestInfo) {
      endInput.value = formatTime(latestInfo.currentTime);
      saveDraft();
      showStatus(`已记录结束时间：${endInput.value}，点击“开始区间播放”即可生效。`, 'info', 'action');
    }
  });

  startInput.addEventListener('input', saveDraft);
  endInput.addEventListener('input', saveDraft);

  playRangeBtn.addEventListener('click', applyRange);

  clearRangeBtn.addEventListener('click', async () => {
    const mySeq = ++actionSeq;
    try {
      const res = await sendToActiveTab({
        type: 'CLEAR_RANGE',
        targetInstanceId,
        targetMediaId,
        targetMediaKey
      });
      if (mySeq !== actionSeq) return;
      if (!res || !res.ok) {
        showStatus(sanitizeErrorText(res?.error, '清除失败，请刷新页面后重试。'), 'error', 'action');
        return;
      }
      startInput.value = '';
      endInput.value = '';
      showStatus('已清除时间区间限制。', 'info', 'action');
    } catch (_) {
      if (mySeq !== actionSeq) return;
      showStatus('无法连接到当前页面音视频。', 'error', 'action');
    }
  });

  [startInput, endInput].forEach((input) => {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') applyRange();
    });
  });

  setControlsEnabled(false);
  initActiveTab()
    .then((isWebPage) => {
      if (!isWebPage) return;
      refreshMediaInfo();
      setInterval(refreshMediaInfo, 500);
    })
    .catch(() => {
      siteHostText.textContent = '无法读取当前标签页';
      siteToggle.disabled = true;
    });
})();
