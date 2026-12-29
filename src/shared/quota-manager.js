import { PRICING, TTS_TIERS } from './constants.js';

/**
 * Returns the current date string in Pacific Time (YYYY-MM-DD), matching Google AI Studio's
 * midnight Pacific Time daily RPD reset.
 */
export function getPacificDateKey(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(date);
}

/**
 * Returns a clean default quota state object for the given date.
 */
export function createEmptyQuotaState(now = new Date()) {
  return {
    dateKey: getPacificDateKey(now),
    tiers: {
      'free-lite': { count: 0, exhausted: false },
      'free-flash': { count: 0, exhausted: false },
      'paid-lite': { count: 0, exhausted: false, audioSec: 0, inputChars: 0, estimatedCostUsd: 0 },
    },
  };
}

/**
 * Ensures daily counters automatically reset whenever Pacific Time rolls past midnight.
 */
export function normalizeQuotaState(quotaState, now = new Date()) {
  const todayKey = getPacificDateKey(now);
  if (!quotaState || quotaState.dateKey !== todayKey || !quotaState.tiers) {
    return createEmptyQuotaState(now);
  }
  return {
    dateKey: todayKey,
    tiers: {
      'free-lite': {
        count: quotaState.tiers['free-lite']?.count ?? 0,
        exhausted: Boolean(quotaState.tiers['free-lite']?.exhausted),
      },
      'free-flash': {
        count: quotaState.tiers['free-flash']?.count ?? 0,
        exhausted: Boolean(quotaState.tiers['free-flash']?.exhausted),
      },
      'paid-lite': {
        count: quotaState.tiers['paid-lite']?.count ?? 0,
        exhausted: Boolean(quotaState.tiers['paid-lite']?.exhausted),
        audioSec: quotaState.tiers['paid-lite']?.audioSec ?? 0,
        inputChars: quotaState.tiers['paid-lite']?.inputChars ?? 0,
        estimatedCostUsd: quotaState.tiers['paid-lite']?.estimatedCostUsd ?? 0,
      },
    },
  };
}

/**
 * Returns ordered candidate tiers for a TTS request:
 *   1. Free Tier gemini-3.8-flash-lite-tts
 *   2. Free Tier gemini-3.8-flash-tts
 *   3. Paid Tier gemini-3.8-flash-lite-tts (only when paidApiKey is set & allowPaidFallback === true)
 */
export function selectCandidateTiers(settings, quotaState, now = new Date()) {
  const normalized = normalizeQuotaState(quotaState, now);
  const freeKey = (settings?.freeApiKey || '').trim();
  const paidKey = (settings?.paidApiKey || '').trim();
  const allowPaid = Boolean(settings?.allowPaidFallback);
  const candidates = [];

  for (const tier of TTS_TIERS) {
    const state = normalized.tiers[tier.id];
    if (tier.tier === 'free') {
      if (!freeKey) continue;
      if (state.exhausted) continue;
      if (tier.dailyLimit !== null && state.count >= tier.dailyLimit) continue;
      candidates.push({ ...tier, apiKey: freeKey });
    } else if (tier.tier === 'paid') {
      if (!allowPaid || !paidKey) continue;
      if (state.exhausted) continue;
      candidates.push({ ...tier, apiKey: paidKey });
    }
  }

  return candidates;
}

/**
 * Estimates USD cost for paid gemini-3.8-flash-lite-tts usage.
 * Automatically switches from 2026 rates to 2027 rates at 2027-01-01T00:00:00Z.
 */
export function estimatePaidCostUsd(audioSec, inputChars, now = new Date()) {
  const ts = now instanceof Date ? now.getTime() : Number(now);
  const rate = ts >= PRICING.RATE_CHANGE_UTC_MS ? PRICING.FROM_2027 : PRICING.THROUGH_2026;
  const audioTokens = Math.max(0, audioSec) * PRICING.AUDIO_TOKENS_PER_SEC;
  const inputTokens = Math.max(0, inputChars) / PRICING.CHARS_PER_INPUT_TOKEN;
  return (audioTokens / 1_000_000) * rate.audioOutputPerMillion + (inputTokens / 1_000_000) * rate.inputPerMillion;
}

/**
 * Records a successful API request against the daily quota state.
 */
export function recordRequestSuccess(quotaState, tierId, audioSec = 0, inputChars = 0, now = new Date()) {
  const next = normalizeQuotaState(quotaState, now);
  const tierState = next.tiers[tierId];
  if (!tierState) return next;

  tierState.count += 1;
  const tierDef = TTS_TIERS.find((t) => t.id === tierId);
  if (tierDef?.dailyLimit !== null && tierDef?.dailyLimit !== undefined && tierState.count >= tierDef.dailyLimit) {
    tierState.exhausted = true;
  }

  if (tierId === 'paid-lite') {
    const cost = estimatePaidCostUsd(audioSec, inputChars, now);
    tierState.audioSec += audioSec;
    tierState.inputChars += inputChars;
    tierState.estimatedCostUsd += cost;
  }
  return next;
}

/**
 * Marks a tier exhausted for the current Pacific Time day (e.g. after RPD 429).
 */
export function recordTierExhausted(quotaState, tierId, now = new Date()) {
  const next = normalizeQuotaState(quotaState, now);
  const tierState = next.tiers[tierId];
  if (!tierState) return next;
  tierState.exhausted = true;
  const tierDef = TTS_TIERS.find((t) => t.id === tierId);
  if (tierDef?.dailyLimit && tierState.count < tierDef.dailyLimit) {
    tierState.count = tierDef.dailyLimit;
  }
  return next;
}

/**
 * Classifies Gemini API HTTP errors so the fallback runner knows whether to retry (RPM),
 * cascade immediately (RPD exhausted), or surface a fatal message (invalid API key).
 */
export function classifyApiError(httpStatus, errorPayload) {
  let rawMessage = '';
  let retryDelayMs = null;
  let quotaStrings = '';

  if (typeof errorPayload === 'string') {
    rawMessage = errorPayload;
  } else if (errorPayload?.error) {
    rawMessage = errorPayload.error.message || '';
    const details = errorPayload.error.details || [];
    for (const d of details) {
      if (d?.retryDelay) {
        const match = String(d.retryDelay).match(/([\d.]+)s/);
        if (match) retryDelayMs = Math.ceil(Number(match[1]) * 1000);
      }
      if (Array.isArray(d?.violations)) {
        quotaStrings += ' ' + d.violations.map((v) => `${v.quotaId || ''} ${v.quotaMetric || ''} ${v.description || ''}`).join(' ');
      }
    }
  }

  const combined = `${rawMessage} ${quotaStrings}`.toLowerCase();

  if (httpStatus === 401 || httpStatus === 403 || combined.includes('api key not valid') || combined.includes('api_key_invalid')) {
    return {
      kind: 'auth_error',
      retryAfterMs: 0,
      message: rawMessage || `Invalid API key or permission denied (HTTP ${httpStatus}).`,
    };
  }

  if (httpStatus === 429 || combined.includes('resource_exhausted')) {
    const looksDaily =
      combined.includes('perday') ||
      combined.includes('per day') ||
      combined.includes('rpd') ||
      combined.includes('daily');
    const looksMinute =
      combined.includes('perminute') ||
      combined.includes('per minute') ||
      combined.includes('rpm') ||
      combined.includes('tpm');

    if (looksDaily && !looksMinute) {
      return {
        kind: 'rpd_exhausted',
        retryAfterMs: 0,
        message: rawMessage || 'Daily request quota (RPD) reached for this model.',
      };
    }
    if (looksMinute) {
      return {
        kind: 'rpm_limited',
        retryAfterMs: Math.min(25000, Math.max(2000, retryDelayMs ?? 15000)),
        message: rawMessage || 'Rate limit (RPM/TPM) reached; retrying shortly.',
      };
    }
    // Ambiguous 429: if retryDelay is explicitly given and short, treat as RPM; else RPD
    if (retryDelayMs !== null && retryDelayMs <= 60000) {
      return {
        kind: 'rpm_limited',
        retryAfterMs: Math.min(25000, Math.max(2000, retryDelayMs)),
        message: rawMessage || 'Rate limit hit; retrying shortly.',
      };
    }
    return {
      kind: 'rpd_exhausted',
      retryAfterMs: 0,
      message: rawMessage || 'Quota exhausted for this model.',
    };
  }

  if (httpStatus >= 500) {
    return {
      kind: 'server_error',
      retryAfterMs: 2000,
      message: rawMessage || `Gemini API server error (HTTP ${httpStatus}).`,
    };
  }

  if (httpStatus >= 400) {
    return {
      kind: 'bad_request',
      retryAfterMs: 0,
      message: rawMessage || `Request error (HTTP ${httpStatus}).`,
    };
  }

  return {
    kind: 'network_error',
    retryAfterMs: 1500,
    message: rawMessage || 'Network error while contacting Gemini API.',
  };
}

/**
 * Decides whether to auto-prefetch the next batch based on prefetchPolicy and remaining free quota.
 * By default ('free-only'), never auto-prefetches if only Paid Tier remains.
 */
export function shouldPrefetchNextBatch(prefetchPolicy, progressRatio, settings, quotaState, now = new Date()) {
  if (prefetchPolicy === 'off') return false;
  if (progressRatio < 0.8) return false;

  const candidates = selectCandidateTiers(settings, quotaState, now);
  if (candidates.length === 0) return false;

  if (prefetchPolicy === 'always') return true;
  // Default 'free-only': only prefetch if a Free Tier model is currently available
  return candidates.some((c) => c.tier === 'free');
}

/**
 * Computes human-readable countdown string until next midnight Pacific Time.
 */
export function formatResetCountdown(now = new Date()) {
  // Get current PT wall-clock hour/minute via Intl
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0) % 24;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  const minsLeft = (23 - hour) * 60 + (60 - minute);
  const h = Math.floor(minsLeft / 60);
  const m = minsLeft % 60;
  return `${h}h ${m}m`;
}
