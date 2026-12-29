import { BATCH_LIMITS, MSG } from '../shared/constants.js';
import {
  concatUint8Arrays,
  detectSilences,
  findSilenceCutByteOffset,
  pcmByteLengthToSeconds,
  pcmChunksToWavBytes,
} from '../shared/wav-utils.js';
import {
  alignBatch,
  buildEstimatedAlignment,
  lookupCharTime,
} from '../shared/audio-aligner.js';
import { clearCache, getCachedBatch, getCacheStats, putCachedBatch } from './cache.js';
import { streamTtsWithFallback } from './gemini-tts.js';
import { AudioPlayer } from './audio-player.js';

const rpmTimestamps = new Map();
let activeStreamAbort = null;
let prefetchAbort = null;
let activeBatchKey = null;
let activeSessionId = 0;

function notifyBackground(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

const player = new AudioPlayer({
  onTimeUpdate: (currentSec) => {
    notifyBackground({
      type: MSG.OFFSCREEN_TIME_UPDATE,
      batchKey: activeBatchKey,
      sessionId: activeSessionId,
      currentSec,
      durationSec: player.totalDurationSec,
    });
  },
  onStateChange: (state) => {
    notifyBackground({
      type: MSG.OFFSCREEN_STATE_CHANGED,
      batchKey: activeBatchKey,
      sessionId: activeSessionId,
      state,
    });
  },
  onEnded: () => {
    notifyBackground({
      type: MSG.OFFSCREEN_BATCH_ENDED,
      batchKey: activeBatchKey,
      sessionId: activeSessionId,
    });
  },
  onMediaAction: (action) => {
    notifyBackground({
      type: MSG.OFFSCREEN_MEDIA_ACTION,
      action,
    });
  },
});

function abortActiveStream() {
  if (activeStreamAbort) {
    activeStreamAbort.abort();
    activeStreamAbort = null;
  }
}

function abortPrefetch() {
  if (prefetchAbort) {
    prefetchAbort.abort();
    prefetchAbort = null;
  }
}

async function handlePlayBatch(msg) {
  const {
    batchKey,
    batch,
    voiceName,
    candidates,
    speed,
    seekParaIndex,
    seekCharOffset,
    seekSec: explicitSeekSec,
    autoStart = true,
    onlyIfCached = false,
    pageTitle,
    pageUrl,
    sessionId,
  } = msg;

  activeSessionId = sessionId ?? activeSessionId + 1;
  activeBatchKey = batchKey;
  if (Number.isFinite(speed)) player.setSpeed(speed);
  player.setMetadata({
    title: pageTitle || 'Gemini Read Aloud',
    artist: `${voiceName || 'Kore'} • Gemini 3.8 TTS`,
    album: pageUrl ? safeHostname(pageUrl) : 'Webpage',
  });

  abortActiveStream();

  // 1. Check IndexedDB cache first (model-agnostic!)
  const cached = await getCachedBatch(batchKey).catch(() => null);
  if (cached?.wavBlob) {
    let startSec = Number.isFinite(explicitSeekSec) ? explicitSeekSec : 0;
    if (!Number.isFinite(explicitSeekSec) && seekParaIndex !== undefined && cached.alignment) {
      const t = lookupCharTime(cached.alignment, seekParaIndex, seekCharOffset || 0);
      if (t !== null) startSec = t;
    }

    notifyBackground({
      type: MSG.OFFSCREEN_ALIGNMENT_READY,
      batchKey,
      sessionId: activeSessionId,
      alignment: cached.alignment,
      durationSec: cached.durationSec,
      source: 'cached',
      tierId: cached.tierId || null,
    });

    await player.loadFullWav(cached.wavBlob, {
      startSec,
      durationSec: cached.durationSec,
      autoStart,
    });
    return { ok: true, source: 'cached' };
  }

  if (onlyIfCached) {
    return { ok: false, reason: 'not_cached' };
  }

  // 2. Cache miss: stream from Gemini TTS with 3-tier fallback
  const estDurationSec = Math.max(2, batch.totalWords / BATCH_LIMITS.ESTIMATED_WORDS_PER_SEC);
  const estAlignment = buildEstimatedAlignment(batch.items, estDurationSec);
  notifyBackground({
    type: MSG.OFFSCREEN_ALIGNMENT_READY,
    batchKey,
    sessionId: activeSessionId,
    alignment: estAlignment,
    durationSec: estDurationSec,
    source: 'streaming',
  });

  const controller = new AbortController();
  activeStreamAbort = controller;
  player.beginStreaming();

  // Pending raw PCM buffer for live silence-cut segment emission
  let pendingChunks = [];
  let pendingBytes = 0;
  let emittedSec = 0;
  let activeFormat = {
    sampleRate: BATCH_LIMITS.DEFAULT_SAMPLE_RATE,
    numChannels: BATCH_LIMITS.DEFAULT_CHANNELS,
    bitsPerSample: BATCH_LIMITS.DEFAULT_BITS_PER_SAMPLE,
  };
  let streamTierInfo = null;

  const flushSegment = (cutByteCount) => {
    const merged = concatUint8Arrays(pendingChunks);
    const segPcm = merged.subarray(0, cutByteCount);
    const leftover = merged.subarray(cutByteCount);
    const segDur = pcmByteLengthToSeconds(
      segPcm.byteLength,
      activeFormat.sampleRate,
      activeFormat.numChannels,
      activeFormat.bitsPerSample
    );
    const wavBytes = pcmChunksToWavBytes(
      [segPcm],
      activeFormat.sampleRate,
      activeFormat.numChannels,
      activeFormat.bitsPerSample
    );
    player.enqueueSegment(new Blob([wavBytes], { type: 'audio/wav' }), segDur, emittedSec);
    emittedSec += segDur;
    pendingChunks = leftover.byteLength > 0 ? [leftover] : [];
    pendingBytes = leftover.byteLength;
  };

  try {
    const result = await streamTtsWithFallback({
      text: batch.text,
      voiceName,
      candidates,
      rpmTimestamps,
      signal: controller.signal,
      onTierStart: (cand) => {
        streamTierInfo = cand;
        notifyBackground({
          type: MSG.OFFSCREEN_QUOTA_EVENT,
          event: 'tier_active',
          tierId: cand.id,
          label: cand.label,
          model: cand.model,
          tier: cand.tier,
          sessionId: activeSessionId,
        });
      },
      onRpmWait: ({ tierId, waitMs }) => {
        notifyBackground({
          type: MSG.OFFSCREEN_QUOTA_EVENT,
          event: 'rpm_wait',
          tierId,
          waitMs,
          sessionId: activeSessionId,
        });
      },
      onTierExhausted: (tierId, reason) => {
        notifyBackground({
          type: MSG.OFFSCREEN_QUOTA_EVENT,
          event: 'exhausted',
          tierId,
          reason,
          sessionId: activeSessionId,
        });
      },
      onChunk: (part) => {
        if (controller.signal.aborted) return;
        activeFormat = {
          sampleRate: part.sampleRate,
          numChannels: part.numChannels,
          bitsPerSample: part.bitsPerSample,
        };
        pendingChunks.push(part.pcmBytes);
        pendingBytes += part.pcmBytes.byteLength;

        const minSeg = emittedSec === 0 ? 1.8 : BATCH_LIMITS.MIN_SEGMENT_SEC;
        const bytesPerSec =
          activeFormat.sampleRate * activeFormat.numChannels * (activeFormat.bitsPerSample / 8);
        if (pendingBytes >= minSeg * bytesPerSec) {
          const merged = concatUint8Arrays(pendingChunks);
          const cutOffset = findSilenceCutByteOffset(
            merged,
            activeFormat.sampleRate,
            minSeg,
            BATCH_LIMITS.MAX_SEGMENT_SEC,
            {
              numChannels: activeFormat.numChannels,
              bitsPerSample: activeFormat.bitsPerSample,
            }
          );
          if (cutOffset !== null && cutOffset > 0) {
            pendingChunks = [merged];
            pendingBytes = merged.byteLength;
            flushSegment(cutOffset);
          }
        }
      },
    });

    if (controller.signal.aborted || activeSessionId !== (sessionId ?? activeSessionId)) {
      return { ok: false, aborted: true };
    }

    // Flush remaining trailing PCM segment
    if (pendingBytes > 0) {
      const frameBytes = result.numChannels * (result.bitsPerSample / 8);
      const aligned = pendingBytes - (pendingBytes % frameBytes);
      if (aligned > 0) flushSegment(aligned);
    }

    // Build complete WAV + run local DP silence-boundary alignment
    const fullPcm = concatUint8Arrays(result.pcmChunks);
    const totalDurationSec = pcmByteLengthToSeconds(
      fullPcm.byteLength,
      result.sampleRate,
      result.numChannels,
      result.bitsPerSample
    );
    const fullWavBytes = pcmChunksToWavBytes(
      [fullPcm],
      result.sampleRate,
      result.numChannels,
      result.bitsPerSample
    );
    const fullWavBlob = new Blob([fullWavBytes], { type: 'audio/wav' });
    const silences = detectSilences(fullPcm, result.sampleRate, {
      numChannels: result.numChannels,
      minSilenceSec: 0.08,
    });
    const alignment = alignBatch(batch.items, silences, totalDurationSec);

    // Save to IndexedDB (model-agnostic cache key)
    putCachedBatch({
      key: batchKey,
      wavBlob: fullWavBlob,
      durationSec: totalDurationSec,
      alignment,
      tierId: result.tierId,
    }).catch((err) => console.warn('[GeminiReadAloud] Cache write failed:', err));

    // Upgrade player to full WAV for instant gapless seeking
    player.finishStreamingWithFullWav(fullWavBlob, totalDurationSec);

    notifyBackground({
      type: MSG.OFFSCREEN_QUOTA_EVENT,
      event: 'success',
      tierId: result.tierId,
      model: result.model,
      tier: result.tier,
      audioSec: totalDurationSec,
      inputChars: batch.text.length,
      sessionId: activeSessionId,
    });

    notifyBackground({
      type: MSG.OFFSCREEN_ALIGNMENT_READY,
      batchKey,
      sessionId: activeSessionId,
      alignment,
      durationSec: totalDurationSec,
      source: 'streamed',
      tierId: result.tierId,
    });

    return { ok: true, source: 'streamed', tierId: result.tierId };
  } catch (err) {
    if (err?.name === 'AbortError') {
      return { ok: false, aborted: true };
    }
    player.stop();
    notifyBackground({
      type: MSG.OFFSCREEN_ERROR,
      sessionId: activeSessionId,
      message: err?.message || 'Gemini TTS request failed.',
      tierId: streamTierInfo?.id || null,
    });
    return { ok: false, error: err?.message || String(err) };
  } finally {
    if (activeStreamAbort === controller) {
      activeStreamAbort = null;
    }
  }
}

async function handlePrefetchBatch({ batchKey, batch, voiceName, candidates }) {
  const existing = await getCachedBatch(batchKey).catch(() => null);
  if (existing?.wavBlob) {
    notifyBackground({ type: MSG.OFFSCREEN_PREFETCH_DONE, batchKey, source: 'cached' });
    return { ok: true, source: 'cached' };
  }

  abortPrefetch();
  const controller = new AbortController();
  prefetchAbort = controller;

  try {
    const result = await streamTtsWithFallback({
      text: batch.text,
      voiceName,
      candidates,
      rpmTimestamps,
      signal: controller.signal,
      onTierExhausted: (tierId, reason) => {
        notifyBackground({ type: MSG.OFFSCREEN_QUOTA_EVENT, event: 'exhausted', tierId, reason });
      },
    });

    const fullPcm = concatUint8Arrays(result.pcmChunks);
    const totalDurationSec = pcmByteLengthToSeconds(
      fullPcm.byteLength,
      result.sampleRate,
      result.numChannels,
      result.bitsPerSample
    );
    const fullWavBytes = pcmChunksToWavBytes(
      [fullPcm],
      result.sampleRate,
      result.numChannels,
      result.bitsPerSample
    );
    const silences = detectSilences(fullPcm, result.sampleRate, {
      numChannels: result.numChannels,
      minSilenceSec: 0.08,
    });
    const alignment = alignBatch(batch.items, silences, totalDurationSec);

    await putCachedBatch({
      key: batchKey,
      wavBlob: new Blob([fullWavBytes], { type: 'audio/wav' }),
      durationSec: totalDurationSec,
      alignment,
      tierId: result.tierId,
    });

    notifyBackground({
      type: MSG.OFFSCREEN_QUOTA_EVENT,
      event: 'success',
      tierId: result.tierId,
      model: result.model,
      tier: result.tier,
      audioSec: totalDurationSec,
      inputChars: batch.text.length,
    });
    notifyBackground({
      type: MSG.OFFSCREEN_PREFETCH_DONE,
      batchKey,
      source: 'streamed',
      tierId: result.tierId,
    });
    return { ok: true, source: 'streamed' };
  } catch (err) {
    if (err?.name === 'AbortError') return { ok: false, aborted: true };
    return { ok: false, error: err?.message || String(err) };
  } finally {
    if (prefetchAbort === controller) prefetchAbort = null;
  }
}

function safeHostname(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return 'Webpage';
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;

  (async () => {
    switch (msg.type) {
      case MSG.OFFSCREEN_PLAY_BATCH:
        return await handlePlayBatch(msg);
      case MSG.OFFSCREEN_PREFETCH_BATCH:
        return await handlePrefetchBatch(msg);
      case MSG.OFFSCREEN_PAUSE:
        await player.pause();
        return { ok: true };
      case MSG.OFFSCREEN_RESUME: {
        const resumed = await player.resume();
        return { ok: resumed, activeBatchKey };
      }
      case MSG.OFFSCREEN_STOP:
        abortActiveStream();
        abortPrefetch();
        player.stop();
        activeBatchKey = null;
        return { ok: true };
      case MSG.OFFSCREEN_SEEK: {
        const ok = await player.seek(msg.seekSec, { autoStart: msg.autoStart });
        return { ok };
      }
      case MSG.OFFSCREEN_SET_SPEED:
        player.setSpeed(msg.speed);
        return { ok: true };
      case MSG.OFFSCREEN_SET_METADATA:
        player.setMetadata(msg.metadata);
        return { ok: true };
      case MSG.OFFSCREEN_GET_CACHE_STATS:
        return { ok: true, ...(await getCacheStats()) };
      case MSG.OFFSCREEN_CLEAR_CACHE:
        await clearCache();
        return { ok: true };
      default:
        return { ok: false, error: `Unknown offscreen message: ${msg.type}` };
    }
  })()
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));

  return true;
});
