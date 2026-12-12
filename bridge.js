(() => {
  'use strict';

  const INIT_EVENT = '__stopcue_init__';
  const READY_EVENT = '__stopcue_ready__';
  const ACK_EVENT = '__stopcue_ack__';
  const ASYNC_RESPONSE_TIMEOUT_MS = 15000;
  const ALLOWED_RUNTIME_MSG_TYPES = new Set([
    'GET_VIDEO_INFO',
    'SAVE_DRAFT',
    'SET_RANGE',
    'CLEAR_RANGE'
  ]);
  const hasOwn = Object.prototype.hasOwnProperty;

  const generateChannelToken = () => {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    return `${Math.random().toString(36).slice(2)}${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  };

  const CHANNEL_TOKEN = generateChannelToken();
  const REQ_EVENT = `__stopcue_req_${CHANNEL_TOKEN}__`;
  const RES_EVENT = `__stopcue_res_${CHANNEL_TOKEN}__`;
  let seq = 0;
  let resolvedSiteHost = null;

  // 在 document_start 完成一次性通道握手，握手完成后不保留任何可重放的监听器
  let handshakeDone = false;
  const sendHandshake = () => {
    if (handshakeDone) return false;
    const onAck = () => {
      handshakeDone = true;
    };
    document.addEventListener(ACK_EVENT, onAck);
    try {
      document.dispatchEvent(
        new CustomEvent(INIT_EVENT, {
          detail: JSON.stringify({ token: CHANNEL_TOKEN })
        })
      );
    } finally {
      document.removeEventListener(ACK_EVENT, onAck);
    }
    return handshakeDone;
  };

  if (!sendHandshake()) {
    const onEngineReady = () => {
      document.removeEventListener(READY_EVENT, onEngineReady);
      sendHandshake();
    };
    document.addEventListener(READY_EVENT, onEngineReady);
  }

  const getLocalTopHost = () => {
    try {
      if (window.top?.location?.hostname) {
        return { host: window.top.location.hostname.toLowerCase(), needsFallback: false };
      }
    } catch (_) {
      try {
        const origins = location.ancestorOrigins;
        if (origins && origins.length > 0) {
          const topOrigin = origins[origins.length - 1];
          if (topOrigin && topOrigin !== 'null') {
            return { host: new URL(topOrigin).hostname.toLowerCase(), needsFallback: false };
          }
        }
      } catch (_) {}
      // 跨源且 ancestorOrigins 为 "null"（如 referrerpolicy="no-referrer"）
      return { host: (location.hostname || '').toLowerCase(), needsFallback: true };
    }
    return { host: (location.hostname || '').toLowerCase(), needsFallback: false };
  };

  const resolveSiteHost = () => {
    if (resolvedSiteHost !== null) {
      return Promise.resolve(resolvedSiteHost);
    }
    const local = getLocalTopHost();
    if (!local.needsFallback || !chrome?.runtime?.sendMessage) {
      resolvedSiteHost = local.host;
      return Promise.resolve(resolvedSiteHost);
    }
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'GET_TOP_HOST' }, (res) => {
        if (chrome.runtime.lastError || !res?.host) {
          resolvedSiteHost = local.host;
        } else {
          resolvedSiteHost = res.host;
        }
        resolve(resolvedSiteHost);
      });
    });
  };

  const sendToEngine = (msg, onAsyncResult) => {
    const reqId = ++seq;
    let syncResult = null;
    let isPending = false;
    let timeoutId = null;

    const cleanup = () => {
      document.removeEventListener(RES_EVENT, onRes);
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
    };

    const onRes = (e) => {
      if (typeof e.detail !== 'string') return;
      let data;
      try {
        data = JSON.parse(e.detail);
      } catch (_) {
        return;
      }
      if (!data || data.reqId !== reqId) return;

      if (data.res && data.res.__pending) {
        if (!isPending) {
          isPending = true;
          timeoutId = setTimeout(() => {
            cleanup();
            if (onAsyncResult) onAsyncResult({ ok: false, error: '操作超时，请重试。' });
          }, ASYNC_RESPONSE_TIMEOUT_MS);
        }
        return;
      }

      if (isPending) {
        cleanup();
        if (onAsyncResult) onAsyncResult(data.res);
      } else {
        syncResult = data.res;
      }
    };

    document.addEventListener(RES_EVENT, onRes);
    document.dispatchEvent(
      new CustomEvent(REQ_EVENT, {
        detail: JSON.stringify({ reqId, msg })
      })
    );

    if (!isPending) {
      cleanup();
      return { pending: false, result: syncResult };
    }

    return { pending: true, result: null };
  };

  const syncSiteEnabled = async (disabledHosts) => {
    const host = await resolveSiteHost();
    const isDisabled = Boolean(disabledHosts && hasOwn.call(disabledHosts, host) && disabledHosts[host]);
    sendToEngine({ type: 'SET_SITE_ENABLED', enabled: !isDisabled });
  };

  if (chrome?.storage?.local) {
    chrome.storage.local.get({ disabledHosts: {} }, (data) => {
      syncSiteEnabled(data?.disabledHosts || {});
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.disabledHosts) return;
      syncSiteEnabled(changes.disabledHosts.newValue || {});
    });
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender?.id !== chrome?.runtime?.id) return;
    if (!msg || typeof msg.type !== 'string' || !ALLOWED_RUNTIME_MSG_TYPES.has(msg.type)) return;

    const outcome = sendToEngine(msg, (asyncRes) => {
      sendResponse(asyncRes);
    });

    if (outcome.pending) {
      return true;
    }

    if (outcome.result !== null && outcome.result !== undefined) {
      sendResponse(outcome.result);
    }
  });
})();
