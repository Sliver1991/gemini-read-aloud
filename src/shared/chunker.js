import { BATCH_LIMITS } from './constants.js';
import { splitSentences } from './text-weights.js';

export function countWords(text) {
  if (!text) return 0;
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export function normalizeForTts(text) {
  if (!text) return '';
  return text
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Splits a single oversized paragraph cleanly on sentence boundaries (and hard word boundary if needed)
 * so every emitted chunk satisfies maxWords and maxChars.
 */
function splitOversizedParagraph(para, maxWords, maxChars) {
  const sentences = splitSentences(para.text);
  if (sentences.length === 0) return [];

  const slices = [];
  let curStart = sentences[0].startChar;
  let curEnd = sentences[0].endChar;
  let curWords = countWords(sentences[0].text);

  const flush = () => {
    const sliceText = para.text.slice(curStart, curEnd).trim();
    if (!sliceText) return;
    // Offset adjustment if leading whitespace was trimmed
    const raw = para.text.slice(curStart, curEnd);
    const leadWs = raw.length - raw.trimStart().length;
    const adjustedStart = curStart + leadWs;
    const sliceSentences = splitSentences(sliceText);
    slices.push({
      paraIndex: para.paraIndex,
      charOffsetInPara: adjustedStart,
      text: sliceText,
      isHeading: Boolean(para.isHeading),
      sentences: sliceSentences,
      wordCount: countWords(sliceText),
    });
  };

  for (let i = 1; i < sentences.length; i++) {
    const s = sentences[i];
    const sWords = countWords(s.text);
    const nextCharLen = s.endChar - curStart;
    if (curWords + sWords > maxWords || nextCharLen > maxChars) {
      flush();
      curStart = s.startChar;
      curEnd = s.endChar;
      curWords = sWords;
    } else {
      curEnd = s.endChar;
      curWords += sWords;
    }
  }
  flush();

  // Safety guard: if a single sentence still exceeds maxChars/maxWords, split on whitespace
  const safeSlices = [];
  for (const slice of slices) {
    if (slice.text.length <= maxChars && slice.wordCount <= maxWords) {
      safeSlices.push(slice);
      continue;
    }
    let pos = 0;
    while (pos < slice.text.length) {
      let end = Math.min(slice.text.length, pos + maxChars);
      if (end < slice.text.length) {
        const lastSpace = slice.text.lastIndexOf(' ', end);
        if (lastSpace > pos + Math.floor(maxChars * 0.5)) {
          end = lastSpace;
        }
      }
      let part = slice.text.slice(pos, end);
      // Enforce maxWords as well
      const wordsArr = part.trim().split(/\s+/).filter(Boolean);
      if (wordsArr.length > maxWords) {
        const limitMatch = part.match(new RegExp(`^(\\s*\\S+(?:\\s+\\S+){0,${maxWords - 1}})`));
        if (limitMatch) {
          end = pos + limitMatch[1].length;
          part = slice.text.slice(pos, end);
        }
      }
      const trimmed = part.trim();
      if (trimmed) {
        const leadWs = part.length - part.trimStart().length;
        safeSlices.push({
          paraIndex: slice.paraIndex,
          charOffsetInPara: slice.charOffsetInPara + pos + leadWs,
          text: trimmed,
          isHeading: slice.isHeading,
          sentences: splitSentences(trimmed),
          wordCount: countWords(trimmed),
        });
      }
      pos = end;
      while (pos < slice.text.length && /\s/.test(slice.text[pos])) pos++;
    }
  }

  return safeSlices;
}

/**
 * Creates a single forward batch starting at (startParaIndex, startCharOffset)
 * packing consecutive paragraphs up to maxWords / maxChars.
 */
export function createForwardBatch(paragraphs, startParaIndex = 0, options = {}) {
  const maxWords = options.maxWords ?? BATCH_LIMITS.MAX_WORDS;
  const maxChars = options.maxChars ?? BATCH_LIMITS.MAX_CHARS;

  if (!Array.isArray(paragraphs) || paragraphs.length === 0) return null;
  const clampedStart = Math.max(0, Math.min(startParaIndex, paragraphs.length - 1));

  const items = [];
  let totalWords = 0;
  let totalChars = 0;

  for (let i = clampedStart; i < paragraphs.length; i++) {
    const p = paragraphs[i];
    const pText = (p.text || '').trim();
    if (!pText) continue;

    const pWords = countWords(pText);
    const separatorChars = items.length > 0 ? 2 : 0; // "\n\n"
    const wouldExceed =
      totalWords + pWords > maxWords || totalChars + separatorChars + pText.length > maxChars;

    if (wouldExceed) {
      if (items.length === 0) {
        // First paragraph itself is oversized: emit its first valid sentence slice
        const slices = splitOversizedParagraph({ ...p, text: pText }, maxWords, maxChars);
        if (slices.length > 0) {
          const first = slices[0];
          items.push({
            paraIndex: first.paraIndex,
            charOffsetInPara: first.charOffsetInPara,
            endCharOffsetInPara: first.charOffsetInPara + first.text.length,
            isPartialPara: first.text.length < pText.length,
            text: first.text,
            isHeading: first.isHeading,
            startCharInBatch: 0,
            endCharInBatch: first.text.length,
            sentences: first.sentences,
            wordCount: first.wordCount,
          });
          totalWords = first.wordCount;
          totalChars = first.text.length;
        }
      }
      break;
    }

    const startCharInBatch = items.length > 0 ? totalChars + 2 : 0;
    items.push({
      paraIndex: p.paraIndex ?? i,
      charOffsetInPara: 0,
      endCharOffsetInPara: pText.length,
      isPartialPara: false,
      text: pText,
      isHeading: Boolean(p.isHeading),
      startCharInBatch,
      endCharInBatch: startCharInBatch + pText.length,
      sentences: splitSentences(pText),
      wordCount: pWords,
    });
    totalWords += pWords;
    totalChars = startCharInBatch + pText.length;
  }

  if (items.length === 0) return null;

  const text = items.map((it) => it.text).join('\n\n');
  const normalizedText = normalizeForTts(text);
  const lastItem = items[items.length - 1];
  const hasMoreAfter =
    lastItem.paraIndex < (paragraphs[paragraphs.length - 1].paraIndex ?? paragraphs.length - 1) ||
    lastItem.isPartialPara;

  return {
    startParaIndex: items[0].paraIndex,
    endParaIndex: lastItem.paraIndex,
    nextParaIndex: lastItem.isPartialPara ? lastItem.paraIndex : lastItem.paraIndex + 1,
    nextCharOffset: lastItem.isPartialPara ? lastItem.endCharOffsetInPara : 0,
    hasMoreAfter,
    totalWords,
    totalChars: text.length,
    text,
    normalizedText,
    items,
  };
}

/**
 * Computes a model-agnostic SHA-256 hex cache key from normalized text and voice name.
 * Intentionally omits model name so switching Free Lite -> Free Flash -> Paid Lite reuses cached audio.
 */
export async function computeBatchHash(normalizedText, voiceName) {
  const input = `${voiceName || 'Kore'}|${normalizeForTts(normalizedText)}`;
  const encoded = new TextEncoder().encode(input);
  const hashBuffer = await globalThis.crypto.subtle.digest('SHA-256', encoded);
  const bytes = new Uint8Array(hashBuffer);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}
