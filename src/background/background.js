import { DEFAULT_SETTINGS, MSG, STORAGE_KEYS, resolveCachePolicy } from '../shared/constants.js';
import { computeBatchHash, createForwardBatch } from '../shared/chunker.js';
import {
  normalizeQuotaState,
  recordRequestSuccess,
  recordTierExhausted,
  selectCandidateTiers,
  shouldPrefetchNextBatch,
} from '../shared/quota-manager.js';

const OFFSCREEN_URL = 'src/offscreen/offscreen.html';
const CONTENT_SCRIPTS = [
  'src/content/extractor.js',
  'src/content/highlighter.js',
  'src/content/toolbar.js',
  'src/content/content.js',
];

let creatingOffscreenPromise = null;
let activeTabId = null;
let activeSessionId = 0;
let activeTierLabel = null;
let activeBatchMeta = null; // { batchKey, startParaIndex, endParaIndex, nextParaIndex, nextCharOffset, hasMoreAfter }
let storageQueue = Promise.resolve();

async function getSettings() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
  return { ...DEFAULT_SETTINGS, ...(res[STORAGE_KEYS.SETTINGS] || {}) };
}

async function saveSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: next });
  return next;
}

async function getQuotaState() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.QUOTA);
  const normalized = normalizeQuotaState(res[STORAGE_KEYS.QUOTA]);
  if (!res[STORAGE_KEYS.QUOTA] || res[STORAGE_KEYS.QUOTA].dateKey !== normalized.dateKey) {
    await chrome.storage.local.set({ [STORAGE_KEYS.QUOTA]: normalized });
  }
  return normalized;
}

async function getVoiceRates() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.VOICE_RATES);
  return res[STORAGE_KEYS.VOICE_RATES] || {};
}

async function recordVoiceRate(voiceName, measuredSecPerWeight) {
  if (!voiceName || !Number.isFinite(measuredSecPerWeight)) return;
  const clamped = Math.max(0.55, Math.min(1.75, measuredSecPerWeight));
  const rates = await getVoiceRates();
  const prev = rates[voiceName];
  rates[voiceName] = Number.isFinite(prev) ? prev * 0.35 + clamped * 0.65 : clamped;
  await chrome.storage.local.set({ [STORAGE_KEYS.VOICE_RATES]: rates });
}

function updateQuotaState(updater) {
  const task = storageQueue.then(async () => {
    const current = await getQuotaState();
    const next = updater(current);
    await chrome.storage.local.set({ [STORAGE_KEYS.QUOTA]: next });
    broadcastQuotaUpdate(next);
    return next;
  });
  storageQueue = task.catch(() => {});
  return task;
}

function broadcastQuotaUpdate(quotaState) {
  if (activeTabId !== null) {
    sendToTab(activeTabId, {
      type: MSG.QUOTA_UPDATE,
      quotaState,
      activeTierLabel,
    });
  }
}

function sendToTab(tabId, message) {
  chrome.tabs.sendMessage(tabId, message).catch(() => {});
}

async function ensureOffscreenDocument() {
  // Prefer getContexts in Chrome 116+
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
    });
    if (contexts.length > 0) return;
  } else if (chrome.offscreen.hasDocument && (await chrome.offscreen.hasDocument())) {
    return;
  }

  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }

  creatingOffscreenPromise = chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['AUDIO_PLAYBACK'],
    justification: 'Stream, cache in IndexedDB, and play Gemini TTS audio with pitch preservation.',
  });

  try {
    await creatingOffscreenPromise;
  } finally {
    creatingOffscreenPromise = null;
  }
}

async function sendToOffscreen(message) {
  await ensureOffscreenDocument();
  return chrome.runtime.sendMessage({ ...message, target: 'offscreen' });
}

async function toggleTabReadAloud(tabId) {
  let alive = false;
  try {
    const pong = await chrome.tabs.sendMessage(tabId, { type: MSG.PING });
    alive = Boolean(pong?.ok);
  } catch {
    alive = false;
  }

  if (!alive) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: CONTENT_SCRIPTS,
    });
  }

  const [settings, quotaState] = await Promise.all([getSettings(), getQuotaState()]);
  await chrome.tabs.sendMessage(tabId, {
    type: MSG.TOGGLE_BAR,
    settings: sanitizeSettingsForContent(settings),
    quotaState,
    hasFreeKey: Boolean(settings.freeApiKey?.trim()),
    hasPaidKey: Boolean(settings.paidApiKey?.trim() && settings.allowPaidFallback),
  });
}

function sanitizeSettingsForContent(settings) {
  // Never expose API keys to webpage content scripts
  return {
    voiceName: settings.voiceName,
    speed: settings.speed,
    autoScroll: settings.autoScroll,
    continueInfiniteScroll: Boolean(settings.continueInfiniteScroll),
    prefetchPolicy: settings.prefetchPolicy,
    allowPaidFallback: settings.allowPaidFallback,
  };
}

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-read-aloud') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) {
    toggleTabReadAloud(tab.id).catch((err) => {
      console.warn('[GeminiReadAloud] Toggle command failed:', err);
    });
  }
});

// Stop playback if the active reading tab closes or navigates to a different page
chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === activeTabId) {
    activeTabId = null;
    activeBatchMeta = null;
    sendToOffscreen({ type: MSG.OFFSCREEN_STOP }).catch(() => {});
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // Only stop on real full-page navigations/reloads, not SPA history.pushState URL updates
  if (tabId === activeTabId && changeInfo.status === 'loading') {
    activeBatchMeta = null;
    sendToOffscreen({ type: MSG.OFFSCREEN_STOP }).catch(() => {});
  }
});

async function handlePlayFrom(msg, sender) {
  const tabId = sender.tab?.id;
  if (!tabId) return { ok: false, error: 'Missing sender tab ID' };

  const [settings, quotaState, voiceRates] = await Promise.all([
    getSettings(),
    getQuotaState(),
    getVoiceRates(),
  ]);
  const voiceName = msg.voiceName || settings.voiceName;
  const speed = Number.isFinite(msg.speed) ? msg.speed : settings.speed;
  const voiceSecPerWeight = voiceRates[voiceName] ?? 1.0;

  // Build batch in background (single source of truth via src/shared/chunker.js)
  const batch = createForwardBatch(msg.paragraphs || [], msg.startParaIndex || 0);
  if (!batch) {
    return { ok: false, error: 'No readable text found starting at that position.' };
  }

  const batchKey = await computeBatchHash(batch.normalizedText, voiceName);
  const candidates = selectCandidateTiers(settings, quotaState);

  activeTabId = tabId;
  activeSessionId += 1;
  const sessionId = activeSessionId;
  activeBatchMeta = {
    batchKey,
    startParaIndex: batch.startParaIndex,
    endParaIndex: batch.endParaIndex,
    nextParaIndex: batch.nextParaIndex,
    nextCharOffset: batch.nextCharOffset,
    hasMoreAfter: batch.hasMoreAfter,
  };

  sendToTab(tabId, {
    type: MSG.BATCH_STARTED,
    batchKey,
    sessionId,
    startParaIndex: batch.startParaIndex,
    endParaIndex: batch.endParaIndex,
    nextParaIndex: batch.nextParaIndex,
    nextCharOffset: batch.nextCharOffset,
    hasMoreAfter: batch.hasMoreAfter,
    totalWords: batch.totalWords,
  });

  const resp = await sendToOffscreen({
    type: MSG.OFFSCREEN_PLAY_BATCH,
    batchKey,
    batch,
    voiceName,
    voiceSecPerWeight,
    cachePolicy: resolveCachePolicy(settings),
    speed,
    candidates,
    seekParaIndex: msg.seekParaIndex ?? msg.startParaIndex ?? 0,
    seekCharOffset: msg.seekCharOffset ?? 0,
    seekSec: msg.seekSec,
    autoStart: msg.autoStart !== false,
    onlyIfCached: Boolean(msg.onlyIfCached),
    pageTitle: msg.pageTitle || sender.tab?.title || '',
    pageUrl: msg.pageUrl || sender.tab?.url || '',
    sessionId,
  });

  // If onlyIfCached missed (e.g. cache cleared during long pause), caller can retry normally
  return { ...resp, batchKey, sessionId };
}

async function handlePrefetchFrom(msg) {
  const [settings, quotaState] = await Promise.all([getSettings(), getQuotaState()]);
  if (!shouldPrefetchNextBatch(settings.prefetchPolicy, msg.progressRatio ?? 1, settings, quotaState)) {
    return { ok: false, skipped: true };
  }

  const batch = createForwardBatch(msg.paragraphs || [], msg.startParaIndex || 0);
  if (!batch) return { ok: false, skipped: true };

  const voiceName = msg.voiceName || settings.voiceName;
  const batchKey = await computeBatchHash(batch.normalizedText, voiceName);
  const candidates = selectCandidateTiers(settings, quotaState);
  // Enforce free-only candidate list when policy is 'free-only'
  const allowedCandidates =
    settings.prefetchPolicy === 'free-only'
      ? candidates.filter((c) => c.tier === 'free')
      : candidates;

  if (allowedCandidates.length === 0) return { ok: false, skipped: true };

  return sendToOffscreen({
    type: MSG.OFFSCREEN_PREFETCH_BATCH,
    batchKey,
    batch,
    voiceName,
    cachePolicy: resolveCachePolicy(settings),
    candidates: allowedCandidates,
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;
  // Ignore messages explicitly targeted at offscreen
  if (msg.target === 'offscreen') return false;

  // Messages from offscreen document -> route to active tab + update quota
  if (msg.type.startsWith('OFFSCREEN_')) {
    if (msg.type === MSG.OFFSCREEN_TIME_UPDATE && activeTabId !== null && msg.sessionId === activeSessionId) {
      sendToTab(activeTabId, {
        type: MSG.TIME_UPDATE,
        batchKey: msg.batchKey,
        sessionId: msg.sessionId,
        currentSec: msg.currentSec,
        durationSec: msg.durationSec,
      });
    } else if (msg.type === MSG.OFFSCREEN_STATE_CHANGED && activeTabId !== null && msg.sessionId === activeSessionId) {
      sendToTab(activeTabId, {
        type: MSG.STATE_CHANGED,
        batchKey: msg.batchKey,
        sessionId: msg.sessionId,
        state: msg.state,
      });
    } else if (msg.type === MSG.OFFSCREEN_ALIGNMENT_READY && activeTabId !== null && msg.sessionId === activeSessionId) {
      if (msg.source === 'cached') activeTierLabel = 'Cached';
      if (msg.source === 'streamed' && msg.voiceName && Number.isFinite(msg.alignment?.measuredSecPerWeight)) {
        recordVoiceRate(msg.voiceName, msg.alignment.measuredSecPerWeight).catch(() => {});
      }
      sendToTab(activeTabId, {
        type: MSG.ALIGNMENT_READY,
        batchKey: msg.batchKey,
        sessionId: msg.sessionId,
        alignment: msg.alignment,
        durationSec: msg.durationSec,
        source: msg.source,
        tierId: msg.tierId,
      });
    } else if (msg.type === MSG.OFFSCREEN_BATCH_ENDED && activeTabId !== null && msg.sessionId === activeSessionId) {
      sendToTab(activeTabId, {
        type: MSG.BATCH_ENDED,
        batchKey: msg.batchKey,
        sessionId: msg.sessionId,
      });
    } else if (msg.type === MSG.OFFSCREEN_PREFETCH_DONE && activeTabId !== null) {
      sendToTab(activeTabId, {
        type: MSG.PREFETCH_STATUS,
        batchKey: msg.batchKey,
        source: msg.source,
      });
    } else if (msg.type === MSG.OFFSCREEN_ERROR && activeTabId !== null && msg.sessionId === activeSessionId) {
      sendToTab(activeTabId, {
        type: MSG.ERROR,
        message: msg.message,
        tierId: msg.tierId,
      });
    } else if (msg.type === MSG.OFFSCREEN_MEDIA_ACTION && activeTabId !== null) {
      sendToTab(activeTabId, {
        type: MSG.MEDIA_ACTION,
        action: msg.action,
      });
    } else if (msg.type === MSG.OFFSCREEN_QUOTA_EVENT) {
      if (msg.event === 'tier_active') {
        activeTierLabel = msg.label;
        if (activeTabId !== null) {
          sendToTab(activeTabId, {
            type: MSG.QUOTA_UPDATE,
            activeTierLabel: msg.label,
            activeTierId: msg.tierId,
            activeTier: msg.tier,
          });
        }
      } else if (msg.event === 'rpm_wait' && activeTabId !== null) {
        sendToTab(activeTabId, {
          type: MSG.QUOTA_UPDATE,
          rpmWaitMs: msg.waitMs,
          activeTierId: msg.tierId,
        });
      } else if (msg.event === 'exhausted') {
        updateQuotaState((q) => recordTierExhausted(q, msg.tierId));
      } else if (msg.event === 'success') {
        updateQuotaState((q) =>
          recordRequestSuccess(q, msg.tierId, msg.audioSec || 0, msg.inputChars || 0)
        );
      }
    }
    return false;
  }

  // Request-response messages from content script or popup
  (async () => {
    switch (msg.type) {
      case MSG.TOGGLE_TAB: {
        const targetTabId = msg.tabId;
        if (!targetTabId) {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab?.id) return { ok: false, error: 'No active tab' };
          await toggleTabReadAloud(tab.id);
          return { ok: true };
        }
        await toggleTabReadAloud(targetTabId);
        return { ok: true };
      }

      case MSG.GET_STATE: {
        const [settings, quotaState] = await Promise.all([getSettings(), getQuotaState()]);
        return {
          ok: true,
          settings: msg.includeKeys ? settings : sanitizeSettingsForContent(settings),
          quotaState,
          hasFreeKey: Boolean(settings.freeApiKey?.trim()),
          hasPaidKey: Boolean(settings.paidApiKey?.trim() && settings.allowPaidFallback),
          activeTabId,
          activeTierLabel,
        };
      }

      case MSG.SAVE_SETTINGS: {
        const patch = msg.patch || {};
        const updated = await saveSettings(patch);
        if ('cacheMaxMb' in patch || 'cacheTtlEnabled' in patch || 'cacheTtlHours' in patch) {
          await sendToOffscreen({
            type: MSG.OFFSCREEN_APPLY_CACHE_POLICY,
            cachePolicy: resolveCachePolicy(updated),
          }).catch(() => {});
        }
        const quotaState = await getQuotaState();
        broadcastQuotaUpdate(quotaState);
        return { ok: true, settings: updated, quotaState };
      }

      case MSG.PLAY_FROM:
        return await handlePlayFrom(msg, sender);

      case MSG.PREFETCH_FROM:
        return await handlePrefetchFrom(msg);

      case MSG.PAUSE:
        return await sendToOffscreen({ type: MSG.OFFSCREEN_PAUSE });

      case MSG.RESUME: {
        const res = await sendToOffscreen({ type: MSG.OFFSCREEN_RESUME });
        // Transparently detect Chrome's 30s offscreen teardown so content script can rehydrate from IndexedDB
        if (!res?.ok) {
          return { ok: false, needsReload: true };
        }
        return res;
      }

      case MSG.STOP:
        activeBatchMeta = null;
        return await sendToOffscreen({ type: MSG.OFFSCREEN_STOP });

      case MSG.SEEK: {
        const res = await sendToOffscreen({
          type: MSG.OFFSCREEN_SEEK,
          seekSec: msg.seekSec,
          paraIndex: msg.paraIndex,
          charOffset: msg.charOffset,
          autoStart: msg.autoStart,
        });
        if (!res?.ok) return { ok: false, needsReload: true };
        return res;
      }

      case MSG.SET_SPEED: {
        await saveSettings({ speed: msg.speed });
        await sendToOffscreen({ type: MSG.OFFSCREEN_SET_SPEED, speed: msg.speed }).catch(() => {});
        return { ok: true };
      }

      case MSG.SET_VOICE: {
        await saveSettings({ voiceName: msg.voiceName });
        return { ok: true };
      }

      case MSG.SET_AUTO_SCROLL: {
        await saveSettings({ autoScroll: Boolean(msg.autoScroll) });
        return { ok: true };
      }

      case MSG.SET_INFINITE_SCROLL: {
        await saveSettings({ continueInfiniteScroll: Boolean(msg.continueInfiniteScroll) });
        return { ok: true };
      }

      case MSG.GET_CACHE_STATS: {
        const settings = await getSettings();
        return await sendToOffscreen({
          type: MSG.OFFSCREEN_GET_CACHE_STATS,
          cachePolicy: resolveCachePolicy(settings),
        });
      }

      case MSG.CLEAR_CACHE:
        return await sendToOffscreen({ type: MSG.OFFSCREEN_CLEAR_CACHE });

      case MSG.BAR_CLOSED:
        if (sender.tab?.id === activeTabId) {
          activeTabId = null;
          activeBatchMeta = null;
          await sendToOffscreen({ type: MSG.OFFSCREEN_STOP }).catch(() => {});
        }
        return { ok: true };

      default:
        return { ok: false, error: `Unknown message type: ${msg.type}` };
    }
  })()
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));

  return true;
});
