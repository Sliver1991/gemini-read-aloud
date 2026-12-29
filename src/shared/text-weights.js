const COMMON_ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc', 'inc', 'ltd',
  'co', 'fig', 'eq', 'vol', 'no', 'pp', 'ch', 'jan', 'feb', 'mar', 'apr', 'jun',
  'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec', 'eg', 'ie', 'cf', 'al',
]);

/**
 * Splits a paragraph into non-empty sentence spans preserving exact character offsets.
 */
export function splitSentences(text) {
  if (!text) return [];
  const spans = [];
  const len = text.length;
  let start = 0;

  while (start < len && /\s/.test(text[start])) start++;

  for (let i = start; i < len; i++) {
    const ch = text[i];
    if (ch !== '.' && ch !== '!' && ch !== '?' && ch !== '…') continue;

    // Consume repeated terminal punctuation (. . . / ... / ?! / !!)
    let punctEnd = i;
    while (
      punctEnd + 1 < len &&
      (text[punctEnd + 1] === '.' ||
        text[punctEnd + 1] === '!' ||
        text[punctEnd + 1] === '?' ||
        text[punctEnd + 1] === '…')
    ) {
      punctEnd++;
    }

    // Consume closing quotes or parentheses immediately after punctuation
    let closeEnd = punctEnd;
    while (
      closeEnd + 1 < len &&
      '"\'”’)]}»›'.includes(text[closeEnd + 1])
    ) {
      closeEnd++;
    }

    const nextIdx = closeEnd + 1;
    // Sentence boundary only at end of string or before whitespace
    if (nextIdx < len && !/\s/.test(text[nextIdx])) {
      i = closeEnd;
      continue;
    }

    const isEllipsis = ch === '…' || (ch === '.' && punctEnd > i);
    // Avoid splitting on mid-sentence ellipsis followed by a lowercase letter
    if (isEllipsis) {
      let afterWs = nextIdx;
      while (afterWs < len && /\s/.test(text[afterWs])) afterWs++;
      if (afterWs < len && /[a-z]/.test(text[afterWs]) && closeEnd === punctEnd) {
        i = closeEnd;
        continue;
      }
    }

    // Avoid splitting on decimals like "3.14" or common abbreviations like "Dr. Smith"
    if (ch === '.' && punctEnd === i) {
      const prevChar = i > 0 ? text[i - 1] : '';
      let wordStart = i - 1;
      while (wordStart >= 0 && /[A-Za-z.]/.test(text[wordStart])) wordStart--;
      const rawToken = text.slice(wordStart + 1, i).toLowerCase();
      const token = rawToken.replace(/\./g, '');
      let afterWs = nextIdx;
      while (afterWs < len && /\s/.test(text[afterWs])) afterWs++;
      const nextChar = afterWs < len ? text[afterWs] : '';
      const isAmPm = (rawToken === 'p.m' || rawToken === 'a.m') && /[A-Z"'“‘(\[]/.test(nextChar);
      const isInitialism =
        !isAmPm &&
        /^[A-Za-z]$/.test(prevChar) &&
        (i - wordStart === 2 || text.slice(wordStart + 1, i).includes('.'));
      if (COMMON_ABBREVIATIONS.has(token) || isInitialism) {
        i = closeEnd;
        continue;
      }
      // If followed by whitespace + lowercase letter, probably not a sentence end unless quote closed
      if (nextChar && /[a-z]/.test(nextChar) && closeEnd === punctEnd) {
        i = closeEnd;
        continue;
      }
    }

    // Emit sentence span
    const raw = text.slice(start, nextIdx);
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      const leadingWs = raw.length - raw.trimStart().length;
      const trailingWs = raw.length - raw.trimEnd().length;
      spans.push({
        text: trimmed,
        startChar: start + leadingWs,
        endChar: nextIdx - trailingWs,
      });
    }

    start = nextIdx;
    while (start < len && /\s/.test(text[start])) start++;
    i = start - 1;
  }

  // Trailing fragment
  if (start < len) {
    const raw = text.slice(start);
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      const leadingWs = raw.length - raw.trimStart().length;
      const trailingWs = raw.length - raw.trimEnd().length;
      spans.push({
        text: trimmed,
        startChar: start + leadingWs,
        endChar: len - trailingWs,
      });
    }
  }

  return spans;
}

/**
 * Estimates relative spoken duration weight in approximate seconds (baseline ~150 WPM).
 * Combines speakable character count, digit/number expansion, punctuation pause bonuses,
 * and optional paragraph/heading break weight.
 */
export function computeTextWeight(text, { isHeading = false, trailingBreak = false } = {}) {
  if (!text) return trailingBreak ? 0.85 : 0;

  // Speakable letters & word units
  const words = text.match(/[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu) || [];
  let charWeight = 0;

  for (const w of words) {
    if (/^\d+$/.test(w)) {
      // Numbers take significantly longer to read aloud than digit count suggests
      charWeight += Math.max(0.45, w.length * 0.24);
    } else if (/^[A-Z]{2,5}$/.test(w)) {
      // Acronyms pronounced letter-by-letter
      charWeight += w.length * 0.22;
    } else {
      // Average English char ~0.068s, with small floor for short words
      charWeight += Math.max(0.16, w.length * 0.068);
    }
  }

  // Punctuation pause bonuses
  const commaCount = (text.match(/[,;:]/g) || []).length;
  const terminalCount = (text.match(/[.!?]+/g) || []).length;
  const dashEllipsisCount = (text.match(/[—–…]/g) || []).length;

  let pauseWeight = commaCount * 0.22 + terminalCount * 0.42 + dashEllipsisCount * 0.30;

  // Headings tend to be delivered slightly slower with a cleaner pause
  if (isHeading) {
    charWeight *= 1.1;
    pauseWeight += 0.35;
  }

  if (trailingBreak) {
    pauseWeight += isHeading ? 0.75 : 0.65;
  }

  return Math.max(0.15, charWeight + pauseWeight);
}

/**
 * Computes normalized weight breakdown for a batch of items (each having text, isHeading, sentences).
 */
export function buildBatchWeightModel(batchItems) {
  const itemWeights = [];
  let totalWeight = 0;

  for (let i = 0; i < batchItems.length; i++) {
    const item = batchItems[i];
    const isLast = i === batchItems.length - 1;
    const sentences = item.sentences && item.sentences.length > 0
      ? item.sentences
      : [{ text: item.text, startChar: 0, endChar: item.text.length }];

    const sentenceWeights = sentences.map((s) =>
      computeTextWeight(s.text, { isHeading: item.isHeading, trailingBreak: false })
    );
    const bodyWeight = sentenceWeights.reduce((sum, w) => sum + w, 0);
    const breakWeight = isLast ? 0 : (item.isHeading ? 0.75 : 0.65);
    const itemTotal = Math.max(0.25, bodyWeight + breakWeight);

    itemWeights.push({
      startWeight: totalWeight,
      endWeight: totalWeight + bodyWeight,
      endWithBreakWeight: totalWeight + itemTotal,
      bodyWeight: Math.max(0.2, bodyWeight),
      breakWeight,
      totalWeight: itemTotal,
      sentenceWeights,
    });

    totalWeight += itemTotal;
  }

  return {
    totalWeight: Math.max(0.25, totalWeight),
    items: itemWeights,
  };
}
