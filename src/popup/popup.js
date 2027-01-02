import { MSG, SPEED_PRESETS, VOICES, resolveCachePolicy } from '../shared/constants.js';
import { formatResetCountdown } from '../shared/quota-manager.js';

const els = {
  toggleBtn: document.getElementById('toggleBtn'),
  tierBadge: document.getElementById('tierBadge'),
  resetCountdown: document.getElementById('resetCountdown'),
  freeLiteText: document.getElementById('freeLiteText'),
  freeLiteBar: document.getElementById('freeLiteBar'),
  freeFlashText: document.getElementById('freeFlashText'),
  freeFlashBar: document.getElementById('freeFlashBar'),
  paidLiteText: document.getElementById('paidLiteText'),
  cacheStats: document.getElementById('cacheStats'),
  clearCacheBtn: document.getElementById('clearCacheBtn'),
  cacheMaxMb: document.getElementById('cacheMaxMb'),
  cacheTtlEnabled: document.getElementById('cacheTtlEnabled'),
  cacheTtlHours: document.getElementById('cacheTtlHours'),
  freeApiKey: document.getElementById('freeApiKey'),
  paidApiKey: document.getElementById('paidApiKey'),
  allowPaidFallback: document.getElementById('allowPaidFallback'),
  prefetchPolicy: document.getElementById('prefetchPolicy'),
  voiceName: document.getElementById('voiceName'),
  speed: document.getElementById('speed'),
  autoScroll: document.getElementById('autoScroll'),
  continueInfiniteScroll: document.getElementById('continueInfiniteScroll'),
  saveStatus: document.getElementById('saveStatus'),
};

let saveTimer = null;

function formatSpeed(s) {
  return Number.isInteger(s) ? `${s}.0x` : `${s}x`;
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0.0 MB';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function populateSelects() {
  for (const v of VOICES) {
    const opt = document.createElement('option');
    opt.value = v.name;
    opt.textContent = `${v.name} — ${v.style}`;
    els.voiceName.appendChild(opt);
  }
  for (const sp of SPEED_PRESETS) {
    const opt = document.createElement('option');
    opt.value = String(sp);
    opt.textContent = formatSpeed(sp);
    els.speed.appendChild(opt);
  }
}

function renderQuota(quotaState) {
  const fl = quotaState?.tiers?.['free-lite'] || { count: 0, exhausted: false };
  const ff = quotaState?.tiers?.['free-flash'] || { count: 0, exhausted: false };
  const pl = quotaState?.tiers?.['paid-lite'] || { count: 0, estimatedCostUsd: 0 };

  els.freeLiteText.textContent = `${fl.count} / 10${fl.exhausted ? ' (full)' : ''}`;
  els.freeLiteBar.style.width = `${Math.min(100, (fl.count / 10) * 100)}%`;
  els.freeLiteBar.classList.toggle('exhausted', fl.exhausted || fl.count >= 10);

  els.freeFlashText.textContent = `${ff.count} / 10${ff.exhausted ? ' (full)' : ''}`;
  els.freeFlashBar.style.width = `${Math.min(100, (ff.count / 10) * 100)}%`;
  els.freeFlashBar.classList.toggle('exhausted', ff.exhausted || ff.count >= 10);

  els.paidLiteText.textContent = `${pl.count} req${pl.count === 1 ? '' : 's'} (~$${(pl.estimatedCostUsd || 0).toFixed(3)})`;
  els.resetCountdown.textContent = `resets in ${formatResetCountdown()}`;

  const freeLeft =
    (fl.exhausted ? 0 : Math.max(0, 10 - fl.count)) +
    (ff.exhausted ? 0 : Math.max(0, 10 - ff.count));
  els.tierBadge.textContent = freeLeft > 0 ? `${freeLeft} Free left` : 'Free used';
}

function flashSaved(msg = 'Saved') {
  els.saveStatus.textContent = msg;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    els.saveStatus.textContent = '';
  }, 1800);
}

async function savePatch(patch) {
  const res = await chrome.runtime.sendMessage({ type: MSG.SAVE_SETTINGS, patch });
  if (res?.ok) {
    renderQuota(res.quotaState);
    flashSaved('Saved');
  }
}

async function refreshCacheStats() {
  try {
    const stats = await chrome.runtime.sendMessage({ type: MSG.GET_CACHE_STATS });
    const policy = resolveCachePolicy({
      cacheMaxMb: els.cacheMaxMb.value,
      cacheTtlEnabled: els.cacheTtlEnabled.checked,
      cacheTtlHours: els.cacheTtlHours.value,
    });
    if (stats?.ok) {
      const label = stats.count === 1 ? 'chapter' : 'chapters';
      els.cacheStats.textContent = `Cache: ${stats.count} ${label} (${formatBytes(stats.totalBytes)} / ${policy.maxMb} MB)`;
    } else {
      els.cacheStats.textContent = `Cache: 0 chapters (0.0 MB / ${policy.maxMb} MB)`;
    }
  } catch {
    els.cacheStats.textContent = 'Cache: unavailable';
  }
}

async function init() {
  populateSelects();

  const res = await chrome.runtime.sendMessage({ type: MSG.GET_STATE, includeKeys: true });
  if (res?.ok) {
    const s = res.settings || {};
    els.freeApiKey.value = s.freeApiKey || '';
    els.paidApiKey.value = s.paidApiKey || '';
    els.allowPaidFallback.checked = Boolean(s.allowPaidFallback);
    els.prefetchPolicy.value = s.prefetchPolicy || 'free-only';
    els.voiceName.value = s.voiceName || 'Kore';
    els.speed.value = String(s.speed ?? 1.0);
    els.autoScroll.checked = s.autoScroll !== false;
    els.continueInfiniteScroll.checked = Boolean(s.continueInfiniteScroll);
    const cachePolicy = resolveCachePolicy(s);
    els.cacheMaxMb.value = String(cachePolicy.maxMb);
    els.cacheTtlEnabled.checked = cachePolicy.ttlEnabled;
    els.cacheTtlHours.value = String(cachePolicy.ttlHours);
    els.cacheTtlHours.disabled = !cachePolicy.ttlEnabled;
    renderQuota(res.quotaState);
  }

  refreshCacheStats();

  els.toggleBtn.addEventListener('click', async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    await chrome.runtime.sendMessage({ type: MSG.TOGGLE_TAB, tabId: tab.id });
    window.close();
  });

  // Show/hide API keys
  for (const btn of document.querySelectorAll('.eye-btn')) {
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.dataset.toggle);
      if (!input) return;
      const hidden = input.type === 'password';
      input.type = hidden ? 'text' : 'password';
      btn.textContent = hidden ? 'Hide' : 'Show';
    });
  }

  // Save settings cleanly on change/blur
  els.freeApiKey.addEventListener('change', () => savePatch({ freeApiKey: els.freeApiKey.value.trim() }));
  els.paidApiKey.addEventListener('change', () => savePatch({ paidApiKey: els.paidApiKey.value.trim() }));
  els.allowPaidFallback.addEventListener('change', () =>
    savePatch({ allowPaidFallback: els.allowPaidFallback.checked })
  );
  els.prefetchPolicy.addEventListener('change', () =>
    savePatch({ prefetchPolicy: els.prefetchPolicy.value })
  );
  els.voiceName.addEventListener('change', () => savePatch({ voiceName: els.voiceName.value }));
  els.speed.addEventListener('change', () => {
    const speed = Number(els.speed.value);
    savePatch({ speed });
    chrome.runtime.sendMessage({ type: MSG.SET_SPEED, speed }).catch(() => {});
  });
  els.autoScroll.addEventListener('change', () =>
    savePatch({ autoScroll: els.autoScroll.checked })
  );
  els.continueInfiniteScroll.addEventListener('change', () =>
    savePatch({ continueInfiniteScroll: els.continueInfiniteScroll.checked })
  );

  const saveCachePolicy = async () => {
    const policy = resolveCachePolicy({
      cacheMaxMb: els.cacheMaxMb.value,
      cacheTtlEnabled: els.cacheTtlEnabled.checked,
      cacheTtlHours: els.cacheTtlHours.value,
    });
    els.cacheMaxMb.value = String(policy.maxMb);
    els.cacheTtlHours.value = String(policy.ttlHours);
    els.cacheTtlHours.disabled = !policy.ttlEnabled;
    await savePatch({
      cacheMaxMb: policy.maxMb,
      cacheTtlEnabled: policy.ttlEnabled,
      cacheTtlHours: policy.ttlHours,
    });
    await refreshCacheStats();
  };

  els.cacheMaxMb.addEventListener('change', saveCachePolicy);
  els.cacheTtlEnabled.addEventListener('change', saveCachePolicy);
  els.cacheTtlHours.addEventListener('change', saveCachePolicy);

  els.clearCacheBtn.addEventListener('click', async () => {
    const res = await chrome.runtime.sendMessage({ type: MSG.CLEAR_CACHE });
    if (res?.ok) {
      await refreshCacheStats();
      flashSaved('Cache cleared');
    }
  });
}

init();
