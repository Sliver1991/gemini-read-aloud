import { BATCH_LIMITS, GEMINI_API_BASE } from '../shared/constants.js';
import {
  base64ToUint8Array,
  parseAudioMimeType,
  stripWavHeaderIfPresent,
} from '../shared/wav-utils.js';
import { classifyApiError } from '../shared/quota-manager.js';

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function buildRequestBody(text, voiceName) {
  return JSON.stringify({
    contents: [{ parts: [{ text }] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: voiceName || 'Kore' },
        },
      },
    },
  });
}

async function readErrorPayload(res) {
  const text = await res.text().catch(() => '');
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Extracts raw PCM audio bytes + format info from a single Gemini candidate payload,
 * dynamically checking inlineData.mimeType so both audio/l16 streaming chunks and
 * audio/wav payloads are handled seamlessly.
 */
function extractAudioParts(payload, defaultFormat) {
  const results = [];
  const candidates = payload?.candidates || [];
  for (const cand of candidates) {
    const parts = cand?.content?.parts || [];
    for (const part of parts) {
      const inline = part?.inlineData || part?.inline_data;
      if (!inline?.data) continue;
      const mimeType = inline.mimeType || inline.mime_type || '';
      const parsedMime = parseAudioMimeType(mimeType);
      const rawBytes = base64ToUint8Array(inline.data);
      const stripped = stripWavHeaderIfPresent(rawBytes);

      const sampleRate = stripped.hadWavHeader
        ? stripped.sampleRate
        : (mimeType ? parsedMime.sampleRate : defaultFormat.sampleRate);
      const numChannels = stripped.hadWavHeader
        ? stripped.numChannels
        : (mimeType ? parsedMime.numChannels : defaultFormat.numChannels);
      const bitsPerSample = stripped.hadWavHeader
        ? stripped.bitsPerSample
        : (mimeType ? parsedMime.bitsPerSample : defaultFormat.bitsPerSample);

      if (stripped.pcmBytes.byteLength > 0) {
        results.push({
          pcmBytes: stripped.pcmBytes,
          sampleRate,
          numChannels,
          bitsPerSample,
          hadWavHeader: stripped.hadWavHeader,
        });
      }
    }
  }
  return results;
}

/**
 * Streams audio using v1beta :streamGenerateContent?alt=sse.
 */
async function streamSingleTier({ candidate, text, voiceName, signal, onChunk }) {
  const url = `${GEMINI_API_BASE}/models/${candidate.model}:streamGenerateContent?alt=sse&key=${encodeURIComponent(candidate.apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: buildRequestBody(text, voiceName),
    signal,
  });

  if (!res.ok) {
    const payload = await readErrorPayload(res);
    const classified = classifyApiError(res.status, payload);
    const err = new Error(classified.message);
    err.status = res.status;
    err.classified = classified;
    throw err;
  }

  const format = {
    sampleRate: BATCH_LIMITS.DEFAULT_SAMPLE_RATE,
    numChannels: BATCH_LIMITS.DEFAULT_CHANNELS,
    bitsPerSample: BATCH_LIMITS.DEFAULT_BITS_PER_SAMPLE,
  };
  const pcmChunks = [];
  let totalPcmBytes = 0;

  if (!res.body) {
    // Rare environment without ReadableStream body
    const fullText = await res.text();
    processSseBuffer(fullText + '\n\n', format, pcmChunks, (chunk) => {
      totalPcmBytes += chunk.pcmBytes.byteLength;
      if (onChunk) onChunk(chunk);
    });
  } else {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = processSseBuffer(buffer, format, pcmChunks, (chunk) => {
        totalPcmBytes += chunk.pcmBytes.byteLength;
        if (onChunk) onChunk(chunk);
      });
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      processSseBuffer(buffer + '\n\n', format, pcmChunks, (chunk) => {
        totalPcmBytes += chunk.pcmBytes.byteLength;
        if (onChunk) onChunk(chunk);
      });
    }
  }

  return {
    ...format,
    pcmChunks,
    totalPcmBytes,
  };
}

function processSseBuffer(buffer, format, pcmChunks, emit) {
  // Handle both CRLF and LF SSE delimiters
  let normalized = buffer.replace(/\r\n/g, '\n');
  let boundary = normalized.indexOf('\n\n');

  while (boundary !== -1) {
    const eventBlock = normalized.slice(0, boundary);
    normalized = normalized.slice(boundary + 2);

    const dataLines = [];
    for (const line of eventBlock.split('\n')) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      const jsonStr = dataLines.join('\n').trim();
      if (jsonStr && jsonStr !== '[DONE]') {
        try {
          const payload = JSON.parse(jsonStr);
          if (payload?.error) {
            const classified = classifyApiError(payload.error.code || 500, payload);
            const err = new Error(classified.message);
            err.classified = classified;
            throw err;
          }
          const audioParts = extractAudioParts(payload, format);
          for (const part of audioParts) {
            format.sampleRate = part.sampleRate;
            format.numChannels = part.numChannels;
            format.bitsPerSample = part.bitsPerSample;
            pcmChunks.push(part.pcmBytes);
            emit(part);
          }
        } catch (err) {
          if (err?.classified) throw err;
          // Ignore malformed keepalive lines
        }
      }
    }

    boundary = normalized.indexOf('\n\n');
  }

  return normalized;
}

/**
 * Unary fallback using v1beta :generateContent (returns complete audio/wav).
 */
async function unarySingleTier({ candidate, text, voiceName, signal, onChunk }) {
  const url = `${GEMINI_API_BASE}/models/${candidate.model}:generateContent?key=${encodeURIComponent(candidate.apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: buildRequestBody(text, voiceName),
    signal,
  });

  if (!res.ok) {
    const payload = await readErrorPayload(res);
    const classified = classifyApiError(res.status, payload);
    const err = new Error(classified.message);
    err.status = res.status;
    err.classified = classified;
    throw err;
  }

  const payload = await res.json();
  const format = {
    sampleRate: BATCH_LIMITS.DEFAULT_SAMPLE_RATE,
    numChannels: BATCH_LIMITS.DEFAULT_CHANNELS,
    bitsPerSample: BATCH_LIMITS.DEFAULT_BITS_PER_SAMPLE,
  };
  const audioParts = extractAudioParts(payload, format);
  const pcmChunks = [];
  let totalPcmBytes = 0;

  for (const part of audioParts) {
    format.sampleRate = part.sampleRate;
    format.numChannels = part.numChannels;
    format.bitsPerSample = part.bitsPerSample;
    pcmChunks.push(part.pcmBytes);
    totalPcmBytes += part.pcmBytes.byteLength;
    if (onChunk) onChunk(part);
  }

  return { ...format, pcmChunks, totalPcmBytes };
}

/**
 * Executes TTS synthesis across the ordered 3-tier cascade:
 *   free-lite -> free-flash -> paid-lite
 * Enforces gentle client-side RPM spacing for free tiers, retries once on transient RPM 429,
 * and cascades immediately on RPD exhaustion.
 */
export async function streamTtsWithFallback({
  text,
  voiceName,
  candidates,
  rpmTimestamps,
  signal,
  onTierStart,
  onChunk,
  onTierExhausted,
  onRpmWait,
}) {
  if (!candidates || candidates.length === 0) {
    throw new Error('No available API tier or quota remaining. Check your API keys in the extension popup.');
  }

  let lastError = null;

  for (const candidate of candidates) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    // Gentle client-side spacing for 3 RPM free-tier models
    if (candidate.minSpacingMs > 0 && rpmTimestamps) {
      const lastTs = rpmTimestamps.get(candidate.id) || 0;
      const waitMs = candidate.minSpacingMs - (Date.now() - lastTs);
      if (waitMs > 0) {
        if (onRpmWait) onRpmWait({ tierId: candidate.id, waitMs });
        await sleep(waitMs, signal);
      }
    }

    if (onTierStart) onTierStart(candidate);

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (rpmTimestamps) rpmTimestamps.set(candidate.id, Date.now());
        let result;
        try {
          result = await streamSingleTier({ candidate, text, voiceName, signal, onChunk });
        } catch (streamErr) {
          if (streamErr?.name === 'AbortError') throw streamErr;
          // If streaming endpoint isn't supported for this request, try unary fallback on same tier
          if (streamErr.status === 404 || (streamErr.status === 400 && /stream/i.test(streamErr.message))) {
            result = await unarySingleTier({ candidate, text, voiceName, signal, onChunk });
          } else {
            throw streamErr;
          }
        }

        // If SSE returned 0 bytes cleanly, try unary fallback once
        if (result.totalPcmBytes === 0) {
          result = await unarySingleTier({ candidate, text, voiceName, signal, onChunk });
        }

        if (result.totalPcmBytes === 0) {
          throw new Error(`Gemini (${candidate.label}) returned an empty audio response.`);
        }

        return {
          tierId: candidate.id,
          label: candidate.label,
          model: candidate.model,
          tier: candidate.tier,
          ...result,
        };
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        lastError = err;
        const kind = err?.classified?.kind || 'network_error';

        if (kind === 'auth_error') {
          throw new Error(`${candidate.label}: ${err.message}`);
        }

        if (kind === 'rpd_exhausted') {
          if (onTierExhausted) onTierExhausted(candidate.id, err.message);
          break; // cascade immediately to next tier
        }

        if (kind === 'rpm_limited') {
          if (attempt === 0) {
            const waitMs = err.classified.retryAfterMs || 15000;
            if (onRpmWait) onRpmWait({ tierId: candidate.id, waitMs });
            await sleep(waitMs, signal);
            continue;
          }
          // Second consecutive 429 on this tier -> treat as exhausted for today and cascade
          if (onTierExhausted) onTierExhausted(candidate.id, err.message);
          break;
        }

        if (kind === 'server_error' && attempt === 0) {
          await sleep(1500, signal);
          continue;
        }

        // Non-retryable error on this tier -> cascade if another tier exists, else throw
        break;
      }
    }
  }

  throw lastError || new Error('All configured Gemini TTS tiers failed or reached their daily quota.');
}
