import { BATCH_LIMITS } from './constants.js';

/**
 * Parses a Gemini audio MIME type dynamically (e.g. "audio/l16;codec=pcm;rate=24000" or "audio/wav").
 */
export function parseAudioMimeType(mimeType = '') {
  const lower = String(mimeType || '').toLowerCase();
  const rateMatch = lower.match(/rate\s*=\s*(\d+)/);
  const chMatch = lower.match(/channels\s*=\s*(\d+)/);
  const bitsMatch = lower.match(/audio\/l(\d+)/);

  const isWav = lower.includes('wav') || lower.includes('x-wav');
  const sampleRate = rateMatch ? Number(rateMatch[1]) : BATCH_LIMITS.DEFAULT_SAMPLE_RATE;
  const numChannels = chMatch ? Number(chMatch[1]) : BATCH_LIMITS.DEFAULT_CHANNELS;
  const bitsPerSample = bitsMatch ? Number(bitsMatch[1]) : BATCH_LIMITS.DEFAULT_BITS_PER_SAMPLE;

  return {
    format: isWav ? 'wav' : 'pcm',
    sampleRate: Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : BATCH_LIMITS.DEFAULT_SAMPLE_RATE,
    numChannels: Number.isFinite(numChannels) && numChannels > 0 ? numChannels : BATCH_LIMITS.DEFAULT_CHANNELS,
    bitsPerSample: Number.isFinite(bitsPerSample) && bitsPerSample > 0 ? bitsPerSample : BATCH_LIMITS.DEFAULT_BITS_PER_SAMPLE,
  };
}

/**
 * Concatenates an array of Uint8Arrays into a single contiguous Uint8Array.
 */
export function concatUint8Arrays(chunks) {
  let total = 0;
  for (let i = 0; i < chunks.length; i++) total += chunks[i].byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }
  return out;
}

/**
 * Detects a RIFF/WAVE header, parses fmt & data subchunks (safely skipping LIST/JUNK),
 * and returns the raw PCM payload and audio format metadata.
 */
export function stripWavHeaderIfPresent(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (
    u8.byteLength >= 44 &&
    u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46 && // "RIFF"
    u8[8] === 0x57 && u8[9] === 0x41 && u8[10] === 0x56 && u8[11] === 0x45   // "WAVE"
  ) {
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let sampleRate = BATCH_LIMITS.DEFAULT_SAMPLE_RATE;
    let numChannels = BATCH_LIMITS.DEFAULT_CHANNELS;
    let bitsPerSample = BATCH_LIMITS.DEFAULT_BITS_PER_SAMPLE;
    let dataStart = 44;
    let dataSize = Math.max(0, u8.byteLength - 44);

    let offset = 12;
    while (offset + 8 <= u8.byteLength) {
      const chunkId =
        String.fromCharCode(u8[offset], u8[offset + 1], u8[offset + 2], u8[offset + 3]);
      const chunkSize = view.getUint32(offset + 4, true);
      const payloadOffset = offset + 8;

      if (chunkId === 'fmt ' && chunkSize >= 16 && payloadOffset + 16 <= u8.byteLength) {
        numChannels = view.getUint16(payloadOffset + 2, true) || 1;
        sampleRate = view.getUint32(payloadOffset + 4, true) || BATCH_LIMITS.DEFAULT_SAMPLE_RATE;
        bitsPerSample = view.getUint16(payloadOffset + 14, true) || 16;
      } else if (chunkId === 'data') {
        dataStart = payloadOffset;
        dataSize = Math.min(chunkSize, u8.byteLength - payloadOffset);
        break;
      }

      // Chunks are padded to even byte boundaries
      offset = payloadOffset + chunkSize + (chunkSize % 2);
    }

    return {
      pcmBytes: u8.subarray(dataStart, dataStart + dataSize),
      sampleRate,
      numChannels,
      bitsPerSample,
      hadWavHeader: true,
    };
  }

  return {
    pcmBytes: u8,
    sampleRate: BATCH_LIMITS.DEFAULT_SAMPLE_RATE,
    numChannels: BATCH_LIMITS.DEFAULT_CHANNELS,
    bitsPerSample: BATCH_LIMITS.DEFAULT_BITS_PER_SAMPLE,
    hadWavHeader: false,
  };
}

/**
 * Builds a standard 44-byte RIFF/WAVE PCM header.
 */
export function encodeWavHeader(
  pcmByteLength,
  sampleRate = BATCH_LIMITS.DEFAULT_SAMPLE_RATE,
  numChannels = BATCH_LIMITS.DEFAULT_CHANNELS,
  bitsPerSample = BATCH_LIMITS.DEFAULT_BITS_PER_SAMPLE
) {
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;

  // "RIFF"
  header.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, 36 + pcmByteLength, true);
  // "WAVE"
  header.set([0x57, 0x41, 0x56, 0x45], 8);
  // "fmt "
  header.set([0x66, 0x6d, 0x74, 0x20], 12);
  view.setUint32(16, 16, true); // PCM subchunk size
  view.setUint16(20, 1, true);  // AudioFormat = 1 (PCM)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  // "data"
  header.set([0x64, 0x61, 0x74, 0x61], 36);
  view.setUint32(40, pcmByteLength, true);

  return header;
}

/**
 * Wraps raw PCM chunks in a single RIFF/WAVE Uint8Array (zero-copy friendly helper).
 */
export function pcmChunksToWavBytes(
  chunks,
  sampleRate = BATCH_LIMITS.DEFAULT_SAMPLE_RATE,
  numChannels = BATCH_LIMITS.DEFAULT_CHANNELS,
  bitsPerSample = BATCH_LIMITS.DEFAULT_BITS_PER_SAMPLE
) {
  const frameBytes = numChannels * (bitsPerSample / 8);
  let totalBytes = 0;
  for (let i = 0; i < chunks.length; i++) totalBytes += chunks[i].byteLength;
  const alignedBytes = totalBytes - (totalBytes % frameBytes);
  const header = encodeWavHeader(alignedBytes, sampleRate, numChannels, bitsPerSample);
  const wav = new Uint8Array(44 + alignedBytes);
  wav.set(header, 0);

  let offset = 44;
  let remaining = alignedBytes;
  for (let i = 0; i < chunks.length && remaining > 0; i++) {
    const chunk = chunks[i];
    const take = Math.min(chunk.byteLength, remaining);
    wav.set(take === chunk.byteLength ? chunk : chunk.subarray(0, take), offset);
    offset += take;
    remaining -= take;
  }
  return wav;
}

/**
 * Computes duration in seconds of raw 16-bit PCM bytes.
 */
export function pcmByteLengthToSeconds(
  byteLength,
  sampleRate = BATCH_LIMITS.DEFAULT_SAMPLE_RATE,
  numChannels = BATCH_LIMITS.DEFAULT_CHANNELS,
  bitsPerSample = BATCH_LIMITS.DEFAULT_BITS_PER_SAMPLE
) {
  const bytesPerSec = sampleRate * numChannels * (bitsPerSample / 8);
  return bytesPerSec > 0 ? byteLength / bytesPerSec : 0;
}

/**
 * Scans 16-bit signed little-endian PCM bytes in 20 ms windows to detect silence intervals.
 * Uses an adaptive noise floor combined with an absolute minimum threshold.
 */
export function detectSilences(
  pcmBytes,
  sampleRate = BATCH_LIMITS.DEFAULT_SAMPLE_RATE,
  options = {}
) {
  const u8 = pcmBytes instanceof Uint8Array ? pcmBytes : new Uint8Array(pcmBytes);
  const numChannels = options.numChannels ?? 1;
  const windowMs = options.windowMs ?? 20;
  const minSilenceSec = options.minSilenceSec ?? 0.08;
  const absThreshold = options.absThreshold ?? 0.009; // ~-41 dBFS

  const totalSamples = Math.floor(u8.byteLength / 2);
  const totalFrames = Math.floor(totalSamples / numChannels);
  const windowFrames = Math.max(1, Math.round((sampleRate * windowMs) / 1000));
  const numWindows = Math.floor(totalFrames / windowFrames);

  if (numWindows === 0) return [];

  const view = new DataView(u8.buffer, u8.byteOffset, totalSamples * 2);
  const rmsValues = new Float32Array(numWindows);

  for (let w = 0; w < numWindows; w++) {
    let sumSq = 0;
    const frameStart = w * windowFrames;
    const sampleCount = windowFrames * numChannels;
    const startSample = frameStart * numChannels;
    for (let s = 0; s < sampleCount; s++) {
      const sample = view.getInt16((startSample + s) * 2, true) / 32768;
      sumSq += sample * sample;
    }
    rmsValues[w] = Math.sqrt(sumSq / sampleCount);
  }

  // Adaptive threshold from speech energy percentiles
  let threshold = absThreshold;
  if (!options.fixedThreshold && numWindows >= 10) {
    const sorted = Array.from(rmsValues).sort((a, b) => a - b);
    const p80 = sorted[Math.floor(sorted.length * 0.8)];
    const p15 = sorted[Math.floor(sorted.length * 0.15)];
    threshold = Math.max(absThreshold, Math.min(p80 * 0.12, p15 * 2.5 + absThreshold));
  }

  const windowSec = windowFrames / sampleRate;
  const silences = [];
  let inSilence = false;
  let silenceStartWin = 0;
  let minRms = Infinity;

  for (let w = 0; w <= numWindows; w++) {
    const isSilent = w < numWindows && rmsValues[w] <= threshold;
    if (isSilent) {
      if (!inSilence) {
        inSilence = true;
        silenceStartWin = w;
        minRms = rmsValues[w];
      } else if (rmsValues[w] < minRms) {
        minRms = rmsValues[w];
      }
    } else if (inSilence) {
      const startSec = silenceStartWin * windowSec;
      const endSec = w * windowSec;
      const durationSec = endSec - startSec;
      if (durationSec >= minSilenceSec) {
        silences.push({
          startSec,
          endSec,
          midSec: (startSec + endSec) * 0.5,
          durationSec,
          minRms,
        });
      }
      inSilence = false;
    }
  }

  return silences;
}

/**
 * Finds a clean byte offset (aligned to frame boundary) to slice live streaming PCM
 * at a natural >=80ms silence between minSec and maxSec.
 * Returns null if not enough audio has arrived yet and no silence is found.
 */
export function findSilenceCutByteOffset(
  pcmBytes,
  sampleRate = BATCH_LIMITS.DEFAULT_SAMPLE_RATE,
  minSec = BATCH_LIMITS.MIN_SEGMENT_SEC,
  maxSec = BATCH_LIMITS.MAX_SEGMENT_SEC,
  options = {}
) {
  const numChannels = options.numChannels ?? 1;
  const bitsPerSample = options.bitsPerSample ?? 16;
  const frameBytes = numChannels * (bitsPerSample / 8);
  const bytesPerSec = sampleRate * frameBytes;
  const totalSec = pcmBytes.byteLength / bytesPerSec;

  if (totalSec < minSec) return null;

  const searchEndSec = Math.min(totalSec, maxSec);
  const startByte = Math.floor(minSec * bytesPerSec) & ~(frameBytes - 1);
  const endByte = Math.min(pcmBytes.byteLength, Math.floor(searchEndSec * bytesPerSec)) & ~(frameBytes - 1);

  if (endByte <= startByte) return null;

  const region = pcmBytes.subarray(startByte, endByte);
  const silences = detectSilences(region, sampleRate, {
    numChannels,
    minSilenceSec: options.minSilenceSec ?? 0.08,
    absThreshold: options.absThreshold ?? 0.012,
    fixedThreshold: true,
  });

  if (silences.length > 0) {
    // Prefer the silence with the longest duration (or earliest if similar)
    const best = silences.reduce((acc, s) => (s.durationSec > acc.durationSec ? s : acc), silences[0]);
    const cutSec = minSec + best.midSec;
    return Math.floor(cutSec * bytesPerSec) & ~(frameBytes - 1);
  }

  // Fallback hard cut if we exceeded maxSec without a clean pause
  if (totalSec >= maxSec) {
    return endByte;
  }

  return null;
}

/**
 * Decodes a base64 string into a Uint8Array safely without stack overflow on large payloads.
 */
export function base64ToUint8Array(base64) {
  const binStr = globalThis.atob(base64);
  const len = binStr.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binStr.charCodeAt(i);
  }
  return bytes;
}
