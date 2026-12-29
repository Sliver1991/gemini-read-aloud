import { buildBatchWeightModel } from './text-weights.js';

/**
 * Builds a pure weight-based alignment (used during live streaming before the full PCM finishes).
 */
export function buildEstimatedAlignment(batchItems, totalDurationSec) {
  const safeDuration = Math.max(0.1, totalDurationSec);
  const model = buildBatchWeightModel(batchItems);
  const scale = safeDuration / model.totalWeight;

  const items = batchItems.map((item, idx) => {
    const mw = model.items[idx];
    const startSec = mw.startWeight * scale;
    const endSec = mw.endWeight * scale;
    const sentencesRaw =
      item.sentences && item.sentences.length > 0
        ? item.sentences
        : [{ text: item.text, startChar: 0, endChar: item.text.length }];

    let sCursor = startSec;
    const sScale = (endSec - startSec) / Math.max(0.01, mw.sentenceWeights.reduce((a, b) => a + b, 0));
    const sentences = sentencesRaw.map((s, sIdx) => {
      const sDur = mw.sentenceWeights[sIdx] * sScale;
      const sStart = sCursor;
      const sEnd = sIdx === sentencesRaw.length - 1 ? endSec : sStart + sDur;
      sCursor = sEnd;
      return {
        startChar: s.startChar,
        endChar: s.endChar,
        startSec: sStart,
        endSec: sEnd,
      };
    });

    return {
      paraIndex: item.paraIndex,
      charOffsetInPara: item.charOffsetInPara ?? 0,
      startSec,
      endSec,
      sentences,
    };
  });

  return {
    totalDurationSec: safeDuration,
    isEstimated: true,
    items,
  };
}

/**
 * Monotonic Dynamic Programming (Viterbi) aligner matching expected boundary times
 * to detected silence midpoints. Optimizes local segment duration ratios AND rewards
 * longer natural pauses to eliminate cumulative drift across long chapters.
 */
function alignBoundariesWithDP(expectedBoundaries, expectedDurations, candidates, totalDurationSec, options = {}) {
  const M = expectedBoundaries.length; // number of internal boundaries (items - 1)
  if (M === 0 || candidates.length === 0) {
    return expectedBoundaries.slice();
  }

  const maxDriftRatio = options.maxDriftRatio ?? 0.35;
  const maxDriftAbs = options.maxDriftAbs ?? 12.0;
  const pauseRewardWeight = options.pauseRewardWeight ?? 0.9;
  const ratioPenaltyWeight = options.ratioPenaltyWeight ?? 2.2;
  const globalPenaltyWeight = options.globalPenaltyWeight ?? 0.45;
  const minSegmentSec = options.minSegmentSec ?? 0.15;
  const baseStartSec = options.baseStartSec ?? 0;

  // Build candidate list per boundary: subset of silences within generous window + one prior fallback node
  const layers = [];
  for (let b = 0; b < M; b++) {
    const expTime = expectedBoundaries[b];
    const windowRadius = Math.max(3.5, Math.min(maxDriftAbs, (expTime - baseStartSec) * maxDriftRatio));
    const lo = Math.max(baseStartSec + 0.05, expTime - windowRadius);
    const hi = Math.min(totalDurationSec - 0.05, expTime + windowRadius);

    const layer = [];
    for (let c = 0; c < candidates.length; c++) {
      const s = candidates[c];
      if (s.midSec >= lo && s.midSec <= hi) {
        layer.push({
          time: s.midSec,
          pauseDur: s.durationSec,
          silenceIdx: c,
          isFallback: false,
        });
      }
    }

    // Always allow a fallback prior node (penalized) so DP never gets stuck if a pause is absent
    layer.push({
      time: expTime,
      pauseDur: 0,
      silenceIdx: -1,
      isFallback: true,
    });

    layers.push(layer);
  }

  // Forward DP pass
  const dp = layers.map((layer) => new Float64Array(layer.length).fill(Infinity));
  const back = layers.map((layer) => new Int32Array(layer.length).fill(-1));

  // Boundary 0 (end of segment 0)
  for (let j = 0; j < layers[0].length; j++) {
    const node = layers[0][j];
    const segDur = node.time - baseStartSec;
    if (segDur < minSegmentSec) continue;
    const expDur = Math.max(0.4, expectedDurations[0]);
    const ratioErr = Math.abs(Math.log(segDur / expDur));
    const globalErr = Math.abs(node.time - expectedBoundaries[0]) / Math.max(2.0, expDur * 1.5);
    const pauseBonus = node.isFallback ? -0.9 : Math.min(1.2, node.pauseDur) * pauseRewardWeight;
    dp[0][j] = ratioPenaltyWeight * ratioErr + globalPenaltyWeight * globalErr - pauseBonus;
  }

  // Boundaries 1..M-1
  for (let b = 1; b < M; b++) {
    const prevLayer = layers[b - 1];
    const curLayer = layers[b];
    const expDur = Math.max(0.4, expectedDurations[b]);

    for (let j = 0; j < curLayer.length; j++) {
      const cur = curLayer[j];
      const globalErr = Math.abs(cur.time - expectedBoundaries[b]) / Math.max(3.0, (totalDurationSec - baseStartSec) * 0.12);
      const pauseBonus = cur.isFallback ? -0.9 : Math.min(1.2, cur.pauseDur) * pauseRewardWeight;

      let bestCost = Infinity;
      let bestPrev = -1;

      for (let i = 0; i < prevLayer.length; i++) {
        if (!Number.isFinite(dp[b - 1][i])) continue;
        const prev = prevLayer[i];

        // Strictly monotonic and don't reuse the same silence
        if (cur.time - prev.time < minSegmentSec) continue;
        if (!cur.isFallback && !prev.isFallback && cur.silenceIdx <= prev.silenceIdx) continue;

        const segDur = cur.time - prev.time;
        const ratioErr = Math.abs(Math.log(segDur / expDur));
        const transitionCost =
          dp[b - 1][i] + ratioPenaltyWeight * ratioErr + globalPenaltyWeight * globalErr - pauseBonus;

        if (transitionCost < bestCost) {
          bestCost = transitionCost;
          bestPrev = i;
        }
      }

      dp[b][j] = bestCost;
      back[b][j] = bestPrev;
    }
  }

  // Choose best final node (including penalty for last segment duration ratio)
  const lastLayer = layers[M - 1];
  const lastExpDur = Math.max(0.4, expectedDurations[M]);
  let bestEndCost = Infinity;
  let bestEndIdx = lastLayer.length - 1;

  for (let j = 0; j < lastLayer.length; j++) {
    if (!Number.isFinite(dp[M - 1][j])) continue;
    const remDur = totalDurationSec - lastLayer[j].time;
    if (remDur < 0.05) continue;
    const lastRatioErr = Math.abs(Math.log(remDur / lastExpDur));
    const totalCost = dp[M - 1][j] + ratioPenaltyWeight * lastRatioErr;
    if (totalCost < bestEndCost) {
      bestEndCost = totalCost;
      bestEndIdx = j;
    }
  }

  // Backtrack
  const result = new Array(M);
  let idx = bestEndIdx;
  for (let b = M - 1; b >= 0; b--) {
    if (idx < 0 || idx >= layers[b].length) {
      result[b] = expectedBoundaries[b];
      continue;
    }
    result[b] = layers[b][idx].time;
    idx = back[b][idx];
  }

  // Ensure strictly monotonic safety
  for (let b = 0; b < M; b++) {
    const lo = b === 0 ? baseStartSec + 0.05 : result[b - 1] + 0.05;
    if (result[b] < lo) result[b] = expectedBoundaries[b];
  }
  return result;
}

/**
 * Aligns batch items (paragraphs/slices) and their internal sentences against detected PCM silences.
 * Cost: O(M * K) in ~2–8ms locally with zero extra API calls.
 */
export function alignBatch(batchItems, silences, totalDurationSec) {
  const safeDuration = Math.max(0.1, totalDurationSec);
  if (!Array.isArray(batchItems) || batchItems.length === 0) {
    return { totalDurationSec: safeDuration, isEstimated: false, items: [] };
  }

  if (!Array.isArray(silences) || silences.length === 0) {
    return { ...buildEstimatedAlignment(batchItems, safeDuration), isEstimated: false };
  }

  const model = buildBatchWeightModel(batchItems);
  const scale = safeDuration / model.totalWeight;

  // Paragraph boundary DP alignment using pauses >= 0.18s (fall back to >= 0.12s if sparse)
  let paraCandidates = silences.filter((s) => s.durationSec >= 0.18 && s.midSec > 0.1 && s.midSec < safeDuration - 0.1);
  if (paraCandidates.length < Math.max(1, Math.floor((batchItems.length - 1) * 0.5))) {
    paraCandidates = silences.filter((s) => s.durationSec >= 0.12 && s.midSec > 0.1 && s.midSec < safeDuration - 0.1);
  }

  const expectedParaBounds = [];
  const expectedParaDurs = model.items.map((mw) => mw.totalWeight * scale);
  for (let i = 0; i < batchItems.length - 1; i++) {
    expectedParaBounds.push(model.items[i].endWithBreakWeight * scale);
  }

  const alignedParaBounds =
    batchItems.length > 1
      ? alignBoundariesWithDP(expectedParaBounds, expectedParaDurs, paraCandidates, safeDuration, {
          baseStartSec: 0,
          minSegmentSec: 0.2,
          pauseRewardWeight: 1.0,
          ratioPenaltyWeight: 2.3,
          globalPenaltyWeight: 0.4,
        })
      : [];

  // Align sentences within each paragraph using shorter pauses (>= 0.10s)
  const items = batchItems.map((item, idx) => {
    const startSec = idx === 0 ? 0 : alignedParaBounds[idx - 1];
    const endSec = idx === batchItems.length - 1 ? safeDuration : alignedParaBounds[idx];
    const paraDur = Math.max(0.1, endSec - startSec);

    const sentencesRaw =
      item.sentences && item.sentences.length > 0
        ? item.sentences
        : [{ text: item.text, startChar: 0, endChar: item.text.length }];

    if (sentencesRaw.length === 1) {
      return {
        paraIndex: item.paraIndex,
        charOffsetInPara: item.charOffsetInPara ?? 0,
        startSec,
        endSec,
        sentences: [
          {
            startChar: sentencesRaw[0].startChar,
            endChar: sentencesRaw[0].endChar,
            startSec,
            endSec,
          },
        ],
      };
    }

    const sWeights = model.items[idx].sentenceWeights;
    const sTotalWeight = Math.max(0.01, sWeights.reduce((a, b) => a + b, 0));
    const sScale = paraDur / sTotalWeight;
    const expectedSentenceDurs = sWeights.map((w) => w * sScale);
    const expectedSentenceBounds = [];
    let cum = startSec;
    for (let s = 0; s < sentencesRaw.length - 1; s++) {
      cum += expectedSentenceDurs[s];
      expectedSentenceBounds.push(cum);
    }

    const innerSilences = silences.filter(
      (s) => s.durationSec >= 0.1 && s.midSec > startSec + 0.12 && s.midSec < endSec - 0.12
    );

    const alignedSentenceBounds = alignBoundariesWithDP(
      expectedSentenceBounds,
      expectedSentenceDurs,
      innerSilences,
      endSec,
      {
        baseStartSec: startSec,
        minSegmentSec: 0.15,
        pauseRewardWeight: 0.65,
        ratioPenaltyWeight: 2.0,
        globalPenaltyWeight: 0.35,
        maxDriftRatio: 0.4,
        maxDriftAbs: 5.0,
      }
    );

    const sentences = sentencesRaw.map((s, sIdx) => ({
      startChar: s.startChar,
      endChar: s.endChar,
      startSec: sIdx === 0 ? startSec : alignedSentenceBounds[sIdx - 1],
      endSec: sIdx === sentencesRaw.length - 1 ? endSec : alignedSentenceBounds[sIdx],
    }));

    return {
      paraIndex: item.paraIndex,
      charOffsetInPara: item.charOffsetInPara ?? 0,
      startSec,
      endSec,
      sentences,
    };
  });

  return {
    totalDurationSec: safeDuration,
    isEstimated: false,
    items,
  };
}

/**
 * Looks up the active paragraph, sentence, and interpolated character offset for a playback time.
 */
export function lookupTime(alignment, currentSec) {
  if (!alignment || !Array.isArray(alignment.items) || alignment.items.length === 0) {
    return null;
  }

  const t = Math.max(0, Math.min(currentSec, alignment.totalDurationSec));
  const items = alignment.items;

  // Binary search for item
  let lo = 0;
  let hi = items.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (items[mid].startSec <= t) lo = mid;
    else hi = mid - 1;
  }
  const item = items[lo];

  // Binary search for sentence within item
  const sentences = item.sentences || [];
  let sIdx = 0;
  if (sentences.length > 1) {
    let slo = 0;
    let shi = sentences.length - 1;
    while (slo < shi) {
      const smid = (slo + shi + 1) >> 1;
      if (sentences[smid].startSec <= t) slo = smid;
      else shi = smid - 1;
    }
    sIdx = slo;
  }

  const sentence = sentences[sIdx] || {
    startChar: 0,
    endChar: 0,
    startSec: item.startSec,
    endSec: item.endSec,
  };

  const sDur = Math.max(0.01, sentence.endSec - sentence.startSec);
  const ratio = Math.max(0, Math.min(1, (t - sentence.startSec) / sDur));
  const localOffset = Math.round(sentence.startChar + ratio * (sentence.endChar - sentence.startChar));

  return {
    itemIndex: lo,
    paraIndex: item.paraIndex,
    charOffsetInPara: (item.charOffsetInPara ?? 0) + localOffset,
    sentenceStartChar: (item.charOffsetInPara ?? 0) + sentence.startChar,
    sentenceEndChar: (item.charOffsetInPara ?? 0) + sentence.endChar,
    progressRatio: alignment.totalDurationSec > 0 ? t / alignment.totalDurationSec : 0,
  };
}

/**
 * Looks up the audio timestamp (in seconds) corresponding to a (paraIndex, charOffsetInPara).
 * Returns null if the paragraph is not inside this batch's alignment.
 */
export function lookupCharTime(alignment, paraIndex, charOffsetInPara = 0) {
  if (!alignment || !Array.isArray(alignment.items)) return null;

  const matching = alignment.items.filter((it) => it.paraIndex === paraIndex);
  if (matching.length === 0) return null;

  // For partial-paragraph slices, choose the slice that contains charOffsetInPara
  let item = matching[0];
  if (matching.length > 1) {
    for (const m of matching) {
      const base = m.charOffsetInPara ?? 0;
      const lastS = m.sentences[m.sentences.length - 1];
      const maxEnd = base + (lastS ? lastS.endChar : 0);
      if (charOffsetInPara >= base && charOffsetInPara <= maxEnd) {
        item = m;
        break;
      }
    }
  }

  const localChar = Math.max(0, charOffsetInPara - (item.charOffsetInPara ?? 0));
  if (localChar === 0 || !item.sentences || item.sentences.length === 0) {
    return item.startSec;
  }

  for (const s of item.sentences) {
    if (localChar <= s.endChar) {
      if (localChar <= s.startChar) return s.startSec;
      const sChars = Math.max(1, s.endChar - s.startChar);
      const ratio = (localChar - s.startChar) / sChars;
      return s.startSec + ratio * (s.endSec - s.startSec);
    }
  }

  return item.startSec;
}
