import test from 'node:test';
import assert from 'node:assert/strict';
import { alignBatch, buildEstimatedAlignment, lookupTime, lookupCharTime } from '../src/shared/audio-aligner.js';
import { createForwardBatch } from '../src/shared/chunker.js';

test('alignBatch snaps drifted paragraphs accurately and holds during pauses', () => {
  const paras = [
    { paraIndex: 0, text: 'The morning was cold and quiet across the entire northern valley.' },
    { paraIndex: 1, text: 'She opened the wooden door slowly and stepped out onto the frosted porch.' },
    { paraIndex: 2, text: 'Far away, a single bell tolled three times through the drifting mist.' },
    { paraIndex: 3, text: 'Wait here, she whispered to herself before walking down the gravel path.' },
  ];

  const batch = createForwardBatch(paras, 0);

  // Leading dead air 0..0.5s + true paragraph pauses that drift away from linear prior
  const totalDuration = 23.3;
  const silences = [
    { startSec: 0.0, endSec: 0.5, midSec: 0.25, durationSec: 0.5 }, // Leading silence
    { startSec: 2.5, endSec: 2.64, midSec: 2.57, durationSec: 0.14 },
    { startSec: 6.35, endSec: 7.05, midSec: 6.7, durationSec: 0.7 }, // True P0->P1
    { startSec: 8.6, endSec: 8.74, midSec: 8.67, durationSec: 0.14 },
    { startSec: 11.6, endSec: 12.2, midSec: 11.9, durationSec: 0.6 }, // True P1->P2
    { startSec: 14.8, endSec: 14.94, midSec: 14.87, durationSec: 0.14 },
    { startSec: 18.2, endSec: 19.0, midSec: 18.6, durationSec: 0.8 }, // True P2->P3
    { startSec: 20.5, endSec: 20.64, midSec: 20.57, durationSec: 0.14 },
  ];

  const alignment = alignBatch(batch.items, silences, totalDuration);
  assert.equal(alignment.items.length, 4);
  assert.ok(Math.abs(alignment.items[0].startSec - 0.5) < 0.01);
  assert.equal(alignment.items[3].endSec, totalDuration);

  // Item boundaries hold until silence ends (speech onset of next paragraph)
  assert.ok(Math.abs(alignment.items[0].speechEndSec - 6.35) < 0.01);
  assert.ok(Math.abs(alignment.items[1].startSec - 7.02) < 0.02);
  assert.ok(Math.abs(alignment.items[2].startSec - 12.17) < 0.02);
  assert.ok(Math.abs(alignment.items[3].startSec - 18.97) < 0.02);

  // During leading silence (t = 0.2s), highlight stays on P0 char 0
  const lead = lookupTime(alignment, 0.2);
  assert.equal(lead.paraIndex, 0);
  assert.equal(lead.charOffsetInPara, 0);

  // During pause between P0 and P1 (t = 6.6s), highlight holds on P0 (never jumps ahead!)
  const midPause = lookupTime(alignment, 6.6);
  assert.equal(midPause.paraIndex, 0);

  // Once P1 speech starts (t = 7.2s), highlight advances to P1
  const p1 = lookupTime(alignment, 7.2);
  assert.equal(p1.paraIndex, 1);

  // Seek includes slight pre-roll before P2 speech onset (~12.17s)
  const t = lookupCharTime(alignment, 2, 0);
  assert.ok(t >= 12.05 && t <= 12.2, `t=${t}`);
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

test('buildEstimatedAlignment scales linearly with secPerWeight and alignBatch reports measured rate', () => {
  const paras = [
    { paraIndex: 0, text: 'The morning was cold and quiet across the northern valley.' },
    { paraIndex: 1, text: 'She opened the wooden door slowly and stepped outside.' },
  ];
  const batch = createForwardBatch(paras, 0);

  const baseEst = buildEstimatedAlignment(batch.items, 0, { secPerWeight: 1.0, leadingSilenceSec: 0.28 });
  const slowEst = buildEstimatedAlignment(batch.items, 0, { secPerWeight: 1.25, leadingSilenceSec: 0.28 });
  assert.ok(Math.abs((slowEst.totalDurationSec - 0.28) / (baseEst.totalDurationSec - 0.28) - 1.25) < 0.01);

  const silences = [{ startSec: 0.0, endSec: 0.3, midSec: 0.15, durationSec: 0.3 }];
  const measured = alignBatch(batch.items, silences, 10.3);
  assert.ok(Number.isFinite(measured.measuredSecPerWeight) && measured.measuredSecPerWeight > 0);
});
