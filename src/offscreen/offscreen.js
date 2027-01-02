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
import { clearCache, evictToLimit, getCachedBatch, getCacheStats, putCachedBatch } from './cache.js';
import { streamTtsWithFallback } from './gemini-tts.js';
import { AudioPlayer } from './audio-player.js';

const rpmTimestamps = new Map();
let activeStreamAbort = null;
let prefetchAbort = null;
let activeBatchKey = null;
let activeSessionId = 0;
let currentAlignment = null;
let activeStreamState = null; // tracks live received PCM for mid-stream seeks (0 extra API calls)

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
  activeStreamState = null;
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
    voiceSecPerWeight = 1.0,
    cachePolicy = {},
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
  const cached = await getCachedBatch(batchKey, cachePolicy).catch(() => null);
  if (cached?.wavBlob) {
    currentAlignment = cached.alignment || null;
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
  // Use calibrated per-voice pause-aware weight model instead of flat 150 WPM
  let estAlignment = buildEstimatedAlignment(batch.items, 0, { secPerWeight: voiceSecPerWeight });
  let estDurationSec = estAlignment.totalDurationSec;
  currentAlignment = estAlignment;

  notifyBackground({
    type: MSG.OFFSCREEN_ALIGNMENT_READY,
    batchKey,
    sessionId: activeSessionId,
    voiceName,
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

  const emitSlicedBuffer = async (slicePcm, actualStartSec, fmt, wantAutoStart) => {
    const frameBytes = fmt.numChannels * (fmt.bitsPerSample / 8);
    const bytesPerSec = fmt.sampleRate * frameBytes;
    const minSeg = BATCH_LIMITS.MIN_SEGMENT_SEC;
    const maxSeg = Math.min(6.5, BATCH_LIMITS.MAX_SEGMENT_SEC);

    // Slice into short <=6.5s silence-cut segments so full-WAV upgrade happens quickly at the next boundary
    let firstCut = slicePcm.byteLength;
    if (slicePcm.byteLength > maxSeg * bytesPerSec) {
      const cut = findSilenceCutByteOffset(slicePcm, fmt.sampleRate, minSeg, maxSeg, {
        numChannels: fmt.numChannels,
        bitsPerSample: fmt.bitsPerSample,
      });
      if (cut !== null && cut > frameBytes) firstCut = cut;
    }

    const firstPcm = slicePcm.subarray(0, firstCut);
    const firstDur = firstPcm.byteLength / bytesPerSec;
    const firstWav = pcmChunksToWavBytes([firstPcm], fmt.sampleRate, fmt.numChannels, fmt.bitsPerSample);
    await player.seekStreamingToSlice(
      new Blob([firstWav], { type: 'audio/wav' }),
      actualStartSec,
      firstDur,
      { autoStart: wantAutoStart }
    );

    let offset = firstCut;
    let cursorSec = actualStartSec + firstDur;
    while (offset < slicePcm.byteLength) {
      const rem = slicePcm.subarray(offset);
      let nextCut = rem.byteLength;
      if (rem.byteLength > maxSeg * bytesPerSec) {
        const cut = findSilenceCutByteOffset(rem, fmt.sampleRate, minSeg, maxSeg, {
          numChannels: fmt.numChannels,
          bitsPerSample: fmt.bitsPerSample,
        });
        if (cut !== null && cut > frameBytes) nextCut = cut;
      }
      const segPcm = rem.subarray(0, nextCut);
      const segDur = segPcm.byteLength / bytesPerSec;
      const segWav = pcmChunksToWavBytes([segPcm], fmt.sampleRate, fmt.numChannels, fmt.bitsPerSample);
      player.enqueueSegment(new Blob([segWav], { type: 'audio/wav' }), segDur, cursorSec);
      cursorSec += segDur;
      offset += nextCut;
    }
  };

  const streamState = {
    batchKey,
    sessionId: activeSessionId,
    batch,
    receivedChunks: [],
    receivedBytes: 0,
    pendingSeekSec: null,
    pendingSeekAutoStart: true,
    emitSlicedBuffer,
    get format() { return activeFormat; },
    get emittedSec() { return emittedSec; },
    set emittedSec(v) { emittedSec = v; },
    clearPending() {
      pendingChunks = [];
      pendingBytes = 0;
    },
  };
  activeStreamState = streamState;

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

  const applyPendingForwardSeekIfReady = () => {
    if (streamState.pendingSeekSec === null) return false;
    const frameBytes = activeFormat.numChannels * (activeFormat.bitsPerSample / 8);
    const bytesPerSec = activeFormat.sampleRate * frameBytes;
    const bufferedSec = streamState.receivedBytes / bytesPerSec;
    if (bufferedSec < streamState.pendingSeekSec + 0.6) return false;

    const targetSec = streamState.pendingSeekSec;
    const wantAutoStart = streamState.pendingSeekAutoStart;
    streamState.pendingSeekSec = null;

    const fullSoFar = concatUint8Arrays(streamState.receivedChunks);
    const startByte = Math.max(0, Math.floor(targetSec * bytesPerSec)) & ~(frameBytes - 1);
    const slicePcm = fullSoFar.subarray(startByte);
    if (slicePcm.byteLength <= frameBytes) return false;

    const actualStartSec = startByte / bytesPerSec;
    emittedSec = bufferedSec;
    pendingChunks = [];
    pendingBytes = 0;
    emitSlicedBuffer(slicePcm, actualStartSec, activeFormat, wantAutoStart).catch(() => {});
    return true;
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
        streamState.receivedChunks.push(part.pcmBytes);
        streamState.receivedBytes += part.pcmBytes.byteLength;
        pendingChunks.push(part.pcmBytes);
        pendingBytes += part.pcmBytes.byteLength;

        const bytesPerSec =
          activeFormat.sampleRate * activeFormat.numChannels * (activeFormat.bitsPerSample / 8);
        const receivedSec = streamState.receivedBytes / bytesPerSec;

        // Only gently extend estimated duration if received audio actually exceeds it (no premature +25% jump)
        if (receivedSec > estDurationSec + 1.5) {
          estDurationSec = receivedSec + 3.0;
          estAlignment = buildEstimatedAlignment(batch.items, estDurationSec);
          currentAlignment = estAlignment;
          notifyBackground({
            type: MSG.OFFSCREEN_ALIGNMENT_READY,
            batchKey,
            sessionId: activeSessionId,
            voiceName,
            alignment: estAlignment,
            durationSec: estDurationSec,
            source: 'streaming',
          });
        }

        // If user sought forward inside this still-streaming batch, jump as soon as audio arrives
        if (streamState.pendingSeekSec !== null) {
          applyPendingForwardSeekIfReady();
          return;
        }

        const minSeg = emittedSec === 0 ? 1.8 : BATCH_LIMITS.MIN_SEGMENT_SEC;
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

    const pendingSeek = streamState.pendingSeekSec;
    const pendingAutoStart = streamState.pendingSeekAutoStart;
    if (activeStreamState === streamState) {
      activeStreamState = null;
    }

    // Flush remaining trailing PCM segment (only if no pending forward seek supersedes it)
    if (pendingSeek === null && pendingBytes > 0) {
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
    currentAlignment = alignment;

    // Save to IndexedDB (model-agnostic cache key)
    putCachedBatch(
      {
        key: batchKey,
        wavBlob: fullWavBlob,
        durationSec: totalDurationSec,
        alignment,
        tierId: result.tierId,
      },
      cachePolicy
    ).catch((err) => console.warn('[GeminiReadAloud] Cache write failed:', err));

    // Upgrade player to full WAV for instant gapless seeking (or apply deferred forward seek)
    if (pendingSeek !== null) {
      await player.loadFullWav(fullWavBlob, {
        startSec: Math.min(pendingSeek, Math.max(0, totalDurationSec - 0.05)),
        durationSec: totalDurationSec,
        autoStart: pendingAutoStart,
      });
    } else {
      player.finishStreamingWithFullWav(fullWavBlob, totalDurationSec);
    }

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
      voiceName,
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
    if (activeStreamState === streamState) {
      activeStreamState = null;
    }
  }
}

async function handlePrefetchBatch({ batchKey, batch, voiceName, candidates, cachePolicy = {} }) {
  const existing = await getCachedBatch(batchKey, cachePolicy).catch(() => null);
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

    await putCachedBatch(
      {
        key: batchKey,
        wavBlob: new Blob([fullWavBytes], { type: 'audio/wav' }),
        durationSec: totalDurationSec,
        alignment,
        tierId: result.tierId,
      },
      cachePolicy
    );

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
        currentAlignment = null;
        return { ok: true };
      case MSG.OFFSCREEN_SEEK: {
        // Recompute exact seekSec from the latest alignment if paraIndex is provided
        let targetSec = msg.seekSec;
        if (msg.paraIndex !== undefined && currentAlignment) {
          const recomputed = lookupCharTime(currentAlignment, msg.paraIndex, msg.charOffset || 0);
          if (recomputed !== null) targetSec = recomputed;
        }
        const autoStart = msg.autoStart;

        // 1. Full WAV ready (or pending upgrade): instant gapless seek
        if (player.mode === 'full' || player.pendingFullUpgrade) {
          const ok = await player.seek(targetSec, { autoStart });
          return { ok };
        }

        // 2. Actively streaming: seek inside already-downloaded PCM OR queue forward seek (0 extra API calls!)
        if (player.mode === 'streaming' && activeStreamState) {
          const st = activeStreamState;
          const fmt = st.format;
          const frameBytes = fmt.numChannels * (fmt.bitsPerSample / 8);
          const bytesPerSec = fmt.sampleRate * frameBytes;
          const bufferedSec = st.receivedBytes / bytesPerSec;

          if (targetSec < bufferedSec - 0.15 && st.receivedChunks.length > 0) {
            st.pendingSeekSec = null;
            const fullSoFar = concatUint8Arrays(st.receivedChunks);
            const startByte = Math.max(0, Math.floor(targetSec * bytesPerSec)) & ~(frameBytes - 1);
            const slicePcm = fullSoFar.subarray(startByte);
            if (slicePcm.byteLength > frameBytes) {
              const actualStartSec = startByte / bytesPerSec;
              st.emittedSec = bufferedSec;
              st.clearPending();
              await st.emitSlicedBuffer(
                slicePcm,
                actualStartSec,
                fmt,
                autoStart === null ? player.state === 'playing' : autoStart
              );
              return { ok: true };
            }
          }

          // Target is ahead in the same still-downloading batch -> wait for bytes instead of restarting!
          st.pendingSeekSec = targetSec;
          st.pendingSeekAutoStart = autoStart === null ? player.state !== 'paused' : autoStart;
          if (st.pendingSeekAutoStart) {
            player.elA.pause();
            player.elB.pause();
            player.waitingForNextSegment = true;
            player._setPlaybackState('loading');
          }
          return { ok: true, buffering: true };
        }

        const ok = await player.seek(targetSec, { autoStart });
        return { ok };
      }
      case MSG.OFFSCREEN_SET_SPEED:
        player.setSpeed(msg.speed);
        return { ok: true };
      case MSG.OFFSCREEN_SET_METADATA:
        player.setMetadata(msg.metadata);
        return { ok: true };
      case MSG.OFFSCREEN_GET_CACHE_STATS:
        return { ok: true, ...(await getCacheStats(msg.cachePolicy || {})) };
      case MSG.OFFSCREEN_APPLY_CACHE_POLICY:
        return { ok: true, ...(await evictToLimit(msg.cachePolicy || {})) };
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
