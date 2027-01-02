export const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export const TTS_TIERS = [
  {
    id: 'free-lite',
    label: 'Free Lite',
    shortLabel: 'Free Lite',
    model: 'gemini-3.8-flash-lite-tts',
    tier: 'free',
    dailyLimit: 10,
    rpmLimit: 3,
    minSpacingMs: 21000,
  },
  {
    id: 'free-flash',
    label: 'Free Flash',
    shortLabel: 'Free Flash',
    model: 'gemini-3.8-flash-tts',
    tier: 'free',
    dailyLimit: 10,
    rpmLimit: 3,
    minSpacingMs: 21000,
  },
  {
    id: 'paid-lite',
    label: 'Paid Lite',
    shortLabel: 'Paid Lite',
    model: 'gemini-3.8-flash-lite-tts',
    tier: 'paid',
    dailyLimit: null,
    rpmLimit: null,
    minSpacingMs: 0,
  },
];

export const TIER_MAP = Object.fromEntries(TTS_TIERS.map((t) => [t.id, t]));

export const VOICES = [
  { name: 'Zephyr', style: 'Bright' },
  { name: 'Puck', style: 'Upbeat' },
  { name: 'Charon', style: 'Informative' },
  { name: 'Kore', style: 'Firm' },
  { name: 'Fenrir', style: 'Excitable' },
  { name: 'Leda', style: 'Youthful' },
  { name: 'Orus', style: 'Firm' },
  { name: 'Aoede', style: 'Breezy' },
  { name: 'Callirrhoe', style: 'Easy-going' },
  { name: 'Autonoe', style: 'Bright' },
  { name: 'Enceladus', style: 'Breathy' },
  { name: 'Iapetus', style: 'Clear' },
  { name: 'Umbriel', style: 'Easy-going' },
  { name: 'Algieba', style: 'Smooth' },
  { name: 'Despina', style: 'Smooth' },
  { name: 'Erinome', style: 'Clear' },
  { name: 'Algenib', style: 'Gravelly' },
  { name: 'Rasalgethi', style: 'Informative' },
  { name: 'Laomedeia', style: 'Upbeat' },
  { name: 'Achernar', style: 'Soft' },
  { name: 'Alnilam', style: 'Firm' },
  { name: 'Schedar', style: 'Even' },
  { name: 'Gacrux', style: 'Mature' },
  { name: 'Pulcherrima', style: 'Forward' },
  { name: 'Achird', style: 'Friendly' },
  { name: 'Zubenelgenubi', style: 'Casual' },
  { name: 'Vindemiatrix', style: 'Gentle' },
  { name: 'Sadachbia', style: 'Lively' },
  { name: 'Sadaltager', style: 'Knowledgeable' },
  { name: 'Sulafat', style: 'Warm' },
];

export const SPEED_PRESETS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0];

export const BATCH_LIMITS = {
  MAX_WORDS: 1150,
  MAX_CHARS: 7200,
  MIN_SEGMENT_SEC: 2.5,
  MAX_SEGMENT_SEC: 7.0,
  DEFAULT_CACHE_MAX_BYTES: 150 * 1024 * 1024, // 150 MB
  PREFETCH_PROGRESS_RATIO: 0.8,
  DEFAULT_SAMPLE_RATE: 24000,
  DEFAULT_CHANNELS: 1,
  DEFAULT_BITS_PER_SAMPLE: 16,
  ESTIMATED_WORDS_PER_SEC: 2.5, // ~150 wpm baseline prior during streaming
};

export const PRICING = {
  AUDIO_TOKENS_PER_SEC: 25,
  CHARS_PER_INPUT_TOKEN: 4,
  // Rates in USD per 1M tokens for gemini-3.8-flash-lite-tts
  THROUGH_2026: {
    inputPerMillion: 0.5,
    audioOutputPerMillion: 6.0,
  },
  FROM_2027: {
    inputPerMillion: 1.0,
    audioOutputPerMillion: 12.0,
  },
  RATE_CHANGE_UTC_MS: Date.UTC(2027, 0, 1, 0, 0, 0),
};

export const DEFAULT_SETTINGS = {
  freeApiKey: '',
  paidApiKey: '',
  allowPaidFallback: false,
  prefetchPolicy: 'free-only', // 'free-only' | 'always' | 'off'
  voiceName: 'Kore',
  speed: 1.0,
  autoScroll: true,
  continueInfiniteScroll: false,
  cacheMaxMb: 150,
  cacheTtlEnabled: false,
  cacheTtlHours: 168,
};

/**
 * Resolves and clamps cache retention settings into safe byte/millisecond limits.
 */
export function resolveCachePolicy(settings = {}) {
  const defaultMb = Math.round(BATCH_LIMITS.DEFAULT_CACHE_MAX_BYTES / (1024 * 1024));
  const rawMb = Number(settings?.cacheMaxMb);
  const maxMb = Number.isFinite(rawMb)
    ? Math.max(10, Math.min(4096, Math.round(rawMb)))
    : defaultMb;

  const rawHours = Number(settings?.cacheTtlHours);
  const ttlHours = Number.isFinite(rawHours)
    ? Math.max(1, Math.min(8760, Math.round(rawHours)))
    : 168;

  const ttlEnabled = Boolean(settings?.cacheTtlEnabled);

  return {
    maxMb,
    maxBytes: maxMb * 1024 * 1024,
    ttlEnabled,
    ttlHours,
    ttlMs: ttlEnabled ? ttlHours * 3600 * 1000 : null,
  };
}

export const STORAGE_KEYS = {
  SETTINGS: 'geminiRaSettings',
  QUOTA: 'geminiRaQuota',
  VOICE_RATES: 'geminiRaVoiceRates',
};

export const MSG = {
  // Tab / popup -> background
  PING: 'GEMINI_RA_PING',
  TOGGLE_TAB: 'GEMINI_RA_TOGGLE_TAB',
  TOGGLE_BAR: 'GEMINI_RA_TOGGLE_BAR',
  GET_STATE: 'GEMINI_RA_GET_STATE',
  SAVE_SETTINGS: 'GEMINI_RA_SAVE_SETTINGS',
  PLAY_FROM: 'GEMINI_RA_PLAY_FROM',
  PREFETCH_FROM: 'GEMINI_RA_PREFETCH_FROM',
  PAUSE: 'GEMINI_RA_PAUSE',
  RESUME: 'GEMINI_RA_RESUME',
  STOP: 'GEMINI_RA_STOP',
  SEEK: 'GEMINI_RA_SEEK',
  SET_SPEED: 'GEMINI_RA_SET_SPEED',
  SET_VOICE: 'GEMINI_RA_SET_VOICE',
  SET_AUTO_SCROLL: 'GEMINI_RA_SET_AUTO_SCROLL',
  SET_INFINITE_SCROLL: 'GEMINI_RA_SET_INFINITE_SCROLL',
  GET_CACHE_STATS: 'GEMINI_RA_GET_CACHE_STATS',
  CLEAR_CACHE: 'GEMINI_RA_CLEAR_CACHE',
  BAR_CLOSED: 'GEMINI_RA_BAR_CLOSED',

  // Background -> content script
  BATCH_STARTED: 'GEMINI_RA_BATCH_STARTED',
  ALIGNMENT_READY: 'GEMINI_RA_ALIGNMENT_READY',
  TIME_UPDATE: 'GEMINI_RA_TIME_UPDATE',
  STATE_CHANGED: 'GEMINI_RA_STATE_CHANGED',
  BATCH_ENDED: 'GEMINI_RA_BATCH_ENDED',
  QUOTA_UPDATE: 'GEMINI_RA_QUOTA_UPDATE',
  PREFETCH_STATUS: 'GEMINI_RA_PREFETCH_STATUS',
  MEDIA_ACTION: 'GEMINI_RA_MEDIA_ACTION',
  ERROR: 'GEMINI_RA_ERROR',

  // Background <-> offscreen
  OFFSCREEN_PLAY_BATCH: 'OFFSCREEN_PLAY_BATCH',
  OFFSCREEN_PREFETCH_BATCH: 'OFFSCREEN_PREFETCH_BATCH',
  OFFSCREEN_PAUSE: 'OFFSCREEN_PAUSE',
  OFFSCREEN_RESUME: 'OFFSCREEN_RESUME',
  OFFSCREEN_STOP: 'OFFSCREEN_STOP',
  OFFSCREEN_SEEK: 'OFFSCREEN_SEEK',
  OFFSCREEN_SET_SPEED: 'OFFSCREEN_SET_SPEED',
  OFFSCREEN_SET_METADATA: 'OFFSCREEN_SET_METADATA',
  OFFSCREEN_GET_CACHE_STATS: 'OFFSCREEN_GET_CACHE_STATS',
  OFFSCREEN_APPLY_CACHE_POLICY: 'OFFSCREEN_APPLY_CACHE_POLICY',
  OFFSCREEN_CLEAR_CACHE: 'OFFSCREEN_CLEAR_CACHE',

  // Offscreen -> background
  OFFSCREEN_TIME_UPDATE: 'OFFSCREEN_TIME_UPDATE',
  OFFSCREEN_STATE_CHANGED: 'OFFSCREEN_STATE_CHANGED',
  OFFSCREEN_ALIGNMENT_READY: 'OFFSCREEN_ALIGNMENT_READY',
  OFFSCREEN_BATCH_ENDED: 'OFFSCREEN_BATCH_ENDED',
  OFFSCREEN_QUOTA_EVENT: 'OFFSCREEN_QUOTA_EVENT',
  OFFSCREEN_PREFETCH_DONE: 'OFFSCREEN_PREFETCH_DONE',
  OFFSCREEN_MEDIA_ACTION: 'OFFSCREEN_MEDIA_ACTION',
  OFFSCREEN_ERROR: 'OFFSCREEN_ERROR',
};
