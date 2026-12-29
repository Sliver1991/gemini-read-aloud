import test from 'node:test';
import assert from 'node:assert/strict';
import { createForwardBatch, computeBatchHash, countWords } from '../src/shared/chunker.js';
import { splitSentences } from '../src/shared/text-weights.js';

test('splitSentences handles abbreviations, quotes, and ellipses', () => {
  const text = 'Dr. Smith arrived at 3.14 p.m. He asked, "Are you ready?" Wait... yes!';
  const sentences = splitSentences(text);
  assert.equal(sentences.length, 3);
  assert.equal(sentences[0].text, 'Dr. Smith arrived at 3.14 p.m.');
  assert.equal(sentences[1].text, 'He asked, "Are you ready?"');
  assert.equal(sentences[2].text, 'Wait... yes!');
  for (const s of sentences) {
    assert.equal(text.slice(s.startChar, s.endChar), s.text);
  }
});

test('createForwardBatch packs paragraphs within limits and preserves offsets', () => {
  const paras = [
    { paraIndex: 0, text: 'Chapter One', isHeading: true },
    { paraIndex: 1, text: 'First paragraph has several words. Second sentence here.' },
    { paraIndex: 2, text: 'Second paragraph continues the story with more text.' },
    { paraIndex: 3, text: 'Third paragraph wraps up this test article cleanly.' },
  ];

  const batch = createForwardBatch(paras, 0, { maxWords: 18, maxChars: 200 });
  assert.ok(batch);
  assert.equal(batch.startParaIndex, 0);
  assert.equal(batch.endParaIndex, 2);
  assert.equal(batch.hasMoreAfter, true);
  assert.equal(batch.nextParaIndex, 3);
  assert.ok(batch.totalWords <= 18);
  assert.ok(batch.totalChars <= 200);
  for (const item of batch.items) {
    assert.equal(batch.text.slice(item.startCharInBatch, item.endCharInBatch), item.text);
  }
});

test('createForwardBatch splits oversized single paragraph on sentence boundaries', () => {
  const longPara = {
    paraIndex: 0,
    text: Array.from({ length: 10 }, (_, i) => `Sentence number ${i + 1} has exactly seven words now.`).join(' '),
  };
  const batch = createForwardBatch([longPara], 0, { maxWords: 25, maxChars: 500 });
  assert.ok(batch);
  assert.equal(batch.items.length, 1);
  assert.equal(batch.items[0].isPartialPara, true);
  assert.equal(batch.hasMoreAfter, true);
  assert.ok(countWords(batch.text) <= 25);
  assert.equal(batch.nextParaIndex, 0);
  assert.ok(batch.nextCharOffset > 0 && batch.nextCharOffset < longPara.text.length);
});

test('computeBatchHash is deterministic and model-agnostic', async () => {
  const h1 = await computeBatchHash('Hello   world.\n\nSecond paragraph.', 'Kore');
  const h2 = await computeBatchHash('Hello world.\n\nSecond paragraph.', 'Kore');
  const h3 = await computeBatchHash('Hello world.\n\nSecond paragraph.', 'Puck');
  assert.equal(h1.length, 64);
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
});
