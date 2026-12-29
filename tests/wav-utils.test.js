import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAudioMimeType,
  encodeWavHeader,
  pcmChunksToWavBytes,
  stripWavHeaderIfPresent,
  detectSilences,
  findSilenceCutByteOffset,
} from '../src/shared/wav-utils.js';

function synthTone(durationSec, sampleRate = 24000, freq = 440, amp = 0.25) {
  const samples = Math.round(durationSec * sampleRate);
  const bytes = new Uint8Array(samples * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples; i++) {
    const val = Math.sin((2 * Math.PI * freq * i) / sampleRate) * amp;
    view.setInt16(i * 2, Math.round(val * 32767), true);
  }
  return bytes;
}

function synthSilence(durationSec, sampleRate = 24000) {
  return new Uint8Array(Math.round(durationSec * sampleRate) * 2);
}

test('parseAudioMimeType handles PCM and WAV variations dynamically', () => {
  assert.deepEqual(parseAudioMimeType('audio/l16;codec=pcm;rate=24000'), {
    format: 'pcm',
    sampleRate: 24000,
    numChannels: 1,
    bitsPerSample: 16,
  });
  assert.deepEqual(parseAudioMimeType('audio/L16;rate=16000;channels=2'), {
    format: 'pcm',
    sampleRate: 16000,
    numChannels: 2,
    bitsPerSample: 16,
  });
  assert.equal(parseAudioMimeType('audio/wav').format, 'wav');
  assert.equal(parseAudioMimeType('').sampleRate, 24000);
});

test('encodeWavHeader and stripWavHeaderIfPresent round-trip cleanly', () => {
  const pcm = synthTone(0.25, 24000);
  const wav = pcmChunksToWavBytes([pcm.subarray(0, 1000), pcm.subarray(1000)], 24000, 1, 16);
  assert.equal(wav.byteLength, 44 + pcm.byteLength);

  const view = new DataView(wav.buffer);
  assert.equal(String.fromCharCode(...wav.subarray(0, 4)), 'RIFF');
  assert.equal(view.getUint32(4, true), 36 + pcm.byteLength);
  assert.equal(String.fromCharCode(...wav.subarray(8, 12)), 'WAVE');
  assert.equal(view.getUint32(24, true), 24000);
  assert.equal(view.getUint32(40, true), pcm.byteLength);

  const stripped = stripWavHeaderIfPresent(wav);
  assert.equal(stripped.hadWavHeader, true);
  assert.equal(stripped.sampleRate, 24000);
  assert.equal(stripped.numChannels, 1);
  assert.equal(stripped.bitsPerSample, 16);
  assert.equal(stripped.pcmBytes.byteLength, pcm.byteLength);

  // Also test raw headerless PCM passthrough
  const rawRes = stripWavHeaderIfPresent(pcm);
  assert.equal(rawRes.hadWavHeader, false);
  assert.equal(rawRes.pcmBytes.byteLength, pcm.byteLength);

  // Verify standalone encodeWavHeader byte length
  assert.equal(encodeWavHeader(pcm.byteLength).byteLength, 44);
});

test('detectSilences locates pause intervals accurately', () => {
  const sampleRate = 24000;
  const parts = [
    synthTone(1.0, sampleRate),
    synthSilence(0.4, sampleRate), // 1.0 .. 1.4 (mid 1.2)
    synthTone(0.8, sampleRate),
    synthSilence(0.15, sampleRate), // 2.2 .. 2.35 (mid 2.275)
    synthTone(0.6, sampleRate),
  ];
  const totalLen = parts.reduce((s, p) => s + p.byteLength, 0);
  const full = new Uint8Array(totalLen);
  let off = 0;
  for (const p of parts) {
    full.set(p, off);
    off += p.byteLength;
  }

  const silences = detectSilences(full, sampleRate, { minSilenceSec: 0.1 });
  assert.equal(silences.length, 2);
  assert.ok(Math.abs(silences[0].midSec - 1.2) < 0.04);
  assert.ok(Math.abs(silences[0].durationSec - 0.4) < 0.05);
  assert.ok(Math.abs(silences[1].midSec - 2.275) < 0.04);
});

test('findSilenceCutByteOffset picks frame-aligned silence point between minSec and maxSec', () => {
  const sampleRate = 24000;
  const parts = [
    synthTone(3.0, sampleRate),
    synthSilence(0.25, sampleRate), // 3.0 .. 3.25
    synthTone(1.5, sampleRate),
  ];
  const full = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
  let off = 0;
  for (const p of parts) {
    full.set(p, off);
    off += p.byteLength;
  }

  const cutByte = findSilenceCutByteOffset(full, sampleRate, 2.5, 7.0);
  assert.ok(cutByte !== null);
  assert.equal(cutByte % 2, 0); // 16-bit aligned
  const cutSec = cutByte / (sampleRate * 2);
  assert.ok(cutSec >= 2.95 && cutSec <= 3.3, `cutSec=${cutSec}`);
});
