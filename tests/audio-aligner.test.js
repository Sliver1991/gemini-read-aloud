import test from 'node:test';
import assert from 'node:assert/strict';
import { alignBatch, lookupTime, lookupCharTime } from '../src/shared/audio-aligner.js';
import { createForwardBatch } from '../src/shared/chunker.js';

test('alignBatch snaps drifted paragraphs accurately to true silence midpoints', () => {
  const paras = [
    { paraIndex: 0, text: 'The morning was cold and quiet across the entire northern valley.' },
    { paraIndex: 1, text: 'She opened the wooden door slowly and stepped out onto the frosted porch.' },
    { paraIndex: 2, text: 'Far away, a single bell tolled three times through the drifting mist.' },
    { paraIndex: 3, text: 'Wait here, she whispered to herself before walking down the gravel path.' },
  ];

  const batch = createForwardBatch(paras, 0);

  // True paragraph boundaries deliberately drift away from linear prior
  // e.g. slow dramatic narration in P0, faster in P1, slow in P2, brisk in P3
  const trueBounds = [6.2, 11.4, 18.1];
  const totalDuration = 22.8;

  // Include both true paragraph pauses (0.6-0.8s) and shorter decoy comma/sentence pauses (0.14s)
  const silences = [
    { startSec: 2.0, endSec: 2.14, midSec: 2.07, durationSec: 0.14 },
    { startSec: 5.85, endSec: 6.55, midSec: 6.2, durationSec: 0.7 }, // True P0->P1
    { startSec: 8.1, endSec: 8.24, midSec: 8.17, durationSec: 0.14 },
    { startSec: 11.1, endSec: 11.7, midSec: 11.4, durationSec: 0.6 }, // True P1->P2
    { startSec: 14.3, endSec: 14.44, midSec: 14.37, durationSec: 0.14 },
    { startSec: 17.7, endSec: 18.5, midSec: 18.1, durationSec: 0.8 }, // True P2->P3
    { startSec: 20.0, endSec: 20.14, midSec: 20.07, durationSec: 0.14 },
  ];

  const alignment = alignBatch(batch.items, silences, totalDuration);
  assert.equal(alignment.items.length, 4);
  assert.equal(alignment.items[0].startSec, 0);
  assert.equal(alignment.items[3].endSec, totalDuration);

  // DP must snap precisely to all 3 true paragraph pauses
  assert.ok(Math.abs(alignment.items[0].endSec - trueBounds[0]) < 0.01);
  assert.ok(Math.abs(alignment.items[1].endSec - trueBounds[1]) < 0.01);
  assert.ok(Math.abs(alignment.items[2].endSec - trueBounds[2]) < 0.01);

  // Lookup round-trip
  const pos = lookupTime(alignment, 12.0);
  assert.equal(pos.paraIndex, 2);
  const t = lookupCharTime(alignment, 2, 0);
  assert.ok(Math.abs(t - 11.4) < 0.01);
});

test('alignBatch falls back cleanly when no silences exist', () => {
  const paras = [
    { paraIndex: 0, text: 'First short paragraph.' },
    { paraIndex: 1, text: 'Second slightly longer paragraph with more words inside it.' },
  ];
  const batch = createForwardBatch(paras, 0);
  const alignment = alignBatch(batch.items, [], 10.0);
  assert.equal(alignment.items.length, 2);
  assert.ok(alignment.items[0].endSec > 0 && alignment.items[0].endSec < 10.0);
  assert.equal(alignment.items[1].endSec, 10.0);
});
