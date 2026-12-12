'use strict';

// 仅在跨源 no-referrer iframe 无法读取顶层域名时按需唤醒一次，零常驻开销
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender?.id !== chrome.runtime.id) return;
  if (!msg || msg.type !== 'GET_TOP_HOST') return;
  try {
    const tabUrl = sender?.tab?.url;
    if (tabUrl) {
      const url = new URL(tabUrl);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        sendResponse({ host: url.hostname.toLowerCase() });
        return;
      }
    }
  } catch (_) {}
  sendResponse({ host: '' });
});
