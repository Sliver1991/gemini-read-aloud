import { buildBatchWeightModel } from './text-weights.js';

/**
 * Builds a pause-aware weight-based alignment (used during live streaming before full PCM finishes).
 * Preserves realistic leading silence and inter-paragraph pause gaps so highlights never jump ahead.
 */
export function buildEstimatedAlignment(
  batchItems,
  totalDurationSec = 0,
  { leadingSilenceSec = 0.28, secPerWeight = 1.0 } = {}
) {
  const model = buildBatchWeightModel(batchItems);
  const autoDuration = model.totalWeight * secPerWeight + leadingSilenceSec;
  const safeDuration = Math.max(0.25, totalDurationSec > 0 ? totalDurationSec : autoDuration);
  const speechStart = Math.min(leadingSilenceSec, safeDuration * 0.1);
  const usableDuration = Math.max(0.15, safeDuration - speechStart);
  const scale = usableDuration / model.totalWeight;

  const items = batchItems.map((item, idx) => {
    const mw = model.items[idx];
    const startSec = speechStart + mw.startWeight * scale;
    const speechEndSec = speechStart + mw.endWeight * scale;
    const endSec =
      idx === batchItems.length - 1 ? safeDuration : speechStart + mw.endWithBreakWeight * scale;

    const sentencesRaw =
      item.sentences && item.sentences.length > 0
        ? item.sentences
        : [{ text: item.text, startChar: 0, endChar: item.text.length }];

    const bodyDur = Math.max(0.05, speechEndSec - startSec);
    const sWeightSum = Math.max(0.01, mw.sentenceWeights.reduce((a, b) => a + b, 0));
    const sScale = bodyDur / sWeightSum;
    let sCursor = startSec;

    const sentences = sentencesRaw.map((s, sIdx) => {
      const sDur = mw.sentenceWeights[sIdx] * sScale;
      const sStart = sCursor;
      const sEnd = sIdx === sentencesRaw.length - 1 ? speechEndSec : sStart + sDur;
      // Reserve a small tail pause inside multi-sentence paragraphs
      const sSpeechEnd =
        sIdx === sentencesRaw.length - 1 ? speechEndSec : Math.max(sStart + 0.05, sEnd - Math.min(0.22, sDur * 0.12));
      sCursor = sEnd;
      return {
        startChar: s.startChar,
        endChar: s.endChar,
        startSec: sStart,
        speechEndSec: sSpeechEnd,
        endSec: sEnd,
      };
    });

    return {
      paraIndex: item.paraIndex,
      charOffsetInPara: item.charOffsetInPara ?? 0,
      endCharOffsetInPara: item.endCharOffsetInPara ?? ((item.charOffsetInPara ?? 0) + (item.text?.length || 0)),
      startSec,
      speechEndSec,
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
 * to detected silence intervals. Returns matched interval objects `{ time, startSec, endSec }`
 * so speech holds until silence ends instead of jumping ahead mid-pause.
 */
function alignBoundariesWithDP(expectedBoundaries, expectedDurations, candidates, totalDurationSec, options = {}) {
  const M = expectedBoundaries.length;
  if (M === 0) return [];
  if (candidates.length === 0) {
    return expectedBoundaries.map((t) => ({ time: t, startSec: t, endSec: t, isFallback: true }));
  }

  const maxDriftRatio = options.maxDriftRatio ?? 0.35;
  const maxDriftAbs = options.maxDriftAbs ?? 12.0;
  const pauseRewardWeight = options.pauseRewardWeight ?? 0.9;
  const ratioPenaltyWeight = options.ratioPenaltyWeight ?? 2.2;
  const globalPenaltyWeight = options.globalPenaltyWeight ?? 0.45;
  const minSegmentSec = options.minSegmentSec ?? 0.15;
  const baseStartSec = options.baseStartSec ?? 0;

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
          startSec: s.startSec ?? s.midSec,
          endSec: s.endSec ?? s.midSec,
          pauseDur: s.durationSec,
          silenceIdx: c,
          isFallback: false,
        });
      }
    }

    layer.push({
      time: expTime,
      startSec: expTime,
      endSec: expTime,
      pauseDur: 0,
      silenceIdx: -1,
      isFallback: true,
    });

    layers.push(layer);
  }

  const dp = layers.map((layer) => new Float64Array(layer.length).fill(Infinity));
  const back = layers.map((layer) => new Int32Array(layer.length).fill(-1));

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

  for (let b = 1; b < M; b++) {
    const prevLayer = layers[b - 1];
    const curLayer = layers[b];
    const expDur = Math.max(0.4, expectedDurations[b]);

    for (let j = 0; j < curLayer.length; j++) {
      const cur = curLayer[j];
      const globalErr =
        Math.abs(cur.time - expectedBoundaries[b]) / Math.max(3.0, (totalDurationSec - baseStartSec) * 0.12);
      const pauseBonus = cur.isFallback ? -0.9 : Math.min(1.2, cur.pauseDur) * pauseRewardWeight;

      let bestCost = Infinity;
      let bestPrev = -1;

      for (let i = 0; i < prevLayer.length; i++) {
        if (!Number.isFinite(dp[b - 1][i])) continue;
        const prev = prevLayer[i];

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

  const result = new Array(M);
  let idx = bestEndIdx;
  for (let b = M - 1; b >= 0; b--) {
    if (idx < 0 || idx >= layers[b].length) {
      const t = expectedBoundaries[b];
      result[b] = { time: t, startSec: t, endSec: t, isFallback: true };
      continue;
    }
    const node = layers[b][idx];
    result[b] = {
      time: node.time,
      startSec: node.startSec,
      endSec: node.endSec,
      isFallback: node.isFallback,
    };
    idx = back[b][idx];
  }

  for (let b = 0; b < M; b++) {
    const lo = b === 0 ? baseStartSec + 0.05 : result[b - 1].time + 0.05;
    if (result[b].time < lo) {
      const t = expectedBoundaries[b];
      result[b] = { time: t, startSec: t, endSec: t, isFallback: true };
    }
  }
  return result;
}

/**
 * Aligns batch items (paragraphs/slices) and their internal sentences against detected PCM silences.
 * Holds each item/sentence through the pause until the next speech onset to prevent early highlight jumps.
 */
export function alignBatch(batchItems, silences, totalDurationSec) {
  const safeDuration = Math.max(0.1, totalDurationSec);
  if (!Array.isArray(batchItems) || batchItems.length === 0) {
    return { totalDurationSec: safeDuration, isEstimated: false, items: [] };
  }

  if (!Array.isArray(silences) || silences.length === 0) {
    return { ...buildEstimatedAlignment(batchItems, safeDuration), isEstimated: false };
  }

  // Detect leading and trailing silences so item 0 doesn't start early during dead air
  let speechStartSec = 0;
  let speechEndSec = safeDuration;
  if (silences[0].startSec <= 0.08 && silences[0].endSec < safeDuration * 0.25) {
    speechStartSec = Math.min(silences[0].endSec, safeDuration * 0.15);
  }
  const lastSil = silences[silences.length - 1];
  if (lastSil.endSec >= safeDuration - 0.08 && lastSil.startSec > speechStartSec + 0.2) {
    speechEndSec = lastSil.startSec;
  }

  const usableDuration = Math.max(0.15, speechEndSec - speechStartSec);
  const model = buildBatchWeightModel(batchItems);
  const scale = usableDuration / model.totalWeight;

  // Exclude leading/trailing silence from internal boundary candidates
  const internalSilences = silences.filter(
    (s) => s.midSec > speechStartSec + 0.12 && s.midSec < speechEndSec - 0.12
  );

  let paraCandidates = internalSilences.filter((s) => s.durationSec >= 0.18);
  if (paraCandidates.length < Math.max(1, Math.floor((batchItems.length - 1) * 0.5))) {
    paraCandidates = internalSilences.filter((s) => s.durationSec >= 0.12);
  }

  const expectedParaBounds = [];
  const expectedParaDurs = model.items.map((mw) => mw.totalWeight * scale);
  for (let i = 0; i < batchItems.length - 1; i++) {
    expectedParaBounds.push(speechStartSec + model.items[i].endWithBreakWeight * scale);
  }

  const alignedParaBounds =
    batchItems.length > 1
      ? alignBoundariesWithDP(expectedParaBounds, expectedParaDurs, paraCandidates, speechEndSec, {
          baseStartSec: speechStartSec,
          minSegmentSec: 0.2,
          pauseRewardWeight: 1.0,
          ratioPenaltyWeight: 2.3,
          globalPenaltyWeight: 0.4,
        })
      : [];

  const items = batchItems.map((item, idx) => {
    const startSec =
      idx === 0
        ? speechStartSec
        : Math.max(alignedParaBounds[idx - 1].time, alignedParaBounds[idx - 1].endSec - 0.03);
    const itemSpeechEndSec =
      idx === batchItems.length - 1
        ? speechEndSec
        : Math.max(startSec + 0.05, alignedParaBounds[idx].startSec);
    const endSec =
      idx === batchItems.length - 1
        ? safeDuration
        : Math.max(alignedParaBounds[idx].time, alignedParaBounds[idx].endSec - 0.03);

    const paraBodyDur = Math.max(0.1, itemSpeechEndSec - startSec);
    const endCharOffsetInPara =
      item.endCharOffsetInPara ?? ((item.charOffsetInPara ?? 0) + (item.text?.length || 0));

    const sentencesRaw =
      item.sentences && item.sentences.length > 0
        ? item.sentences
        : [{ text: item.text, startChar: 0, endChar: item.text.length }];

    if (sentencesRaw.length === 1) {
      return {
        paraIndex: item.paraIndex,
        charOffsetInPara: item.charOffsetInPara ?? 0,
        endCharOffsetInPara,
        startSec,
        speechEndSec: itemSpeechEndSec,
        endSec,
        sentences: [
          {
            startChar: sentencesRaw[0].startChar,
            endChar: sentencesRaw[0].endChar,
            startSec,
            speechEndSec: itemSpeechEndSec,
            endSec,
          },
        ],
      };
    }

    const sWeights = model.items[idx].sentenceWeights;
    const sTotalWeight = Math.max(0.01, sWeights.reduce((a, b) => a + b, 0));
    const sScale = paraBodyDur / sTotalWeight;
    const expectedSentenceDurs = sWeights.map((w) => w * sScale);
    const expectedSentenceBounds = [];
    let cum = startSec;
    for (let s = 0; s < sentencesRaw.length - 1; s++) {
      cum += expectedSentenceDurs[s];
      expectedSentenceBounds.push(cum);
    }

    const innerSilences = internalSilences.filter(
      (s) => s.durationSec >= 0.1 && s.midSec > startSec + 0.12 && s.midSec < itemSpeechEndSec - 0.12
    );

    const alignedSentenceBounds = alignBoundariesWithDP(
      expectedSentenceBounds,
      expectedSentenceDurs,
      innerSilences,
      itemSpeechEndSec,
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

    const sentences = sentencesRaw.map((s, sIdx) => {
      const sStart =
        sIdx === 0
          ? startSec
          : Math.max(alignedSentenceBounds[sIdx - 1].time, alignedSentenceBounds[sIdx - 1].endSec - 0.02);
      const sSpeechEnd =
        sIdx === sentencesRaw.length - 1
          ? itemSpeechEndSec
          : Math.max(sStart + 0.05, alignedSentenceBounds[sIdx].startSec);
      const sEnd =
        sIdx === sentencesRaw.length - 1
          ? endSec
          : Math.max(alignedSentenceBounds[sIdx].time, alignedSentenceBounds[sIdx].endSec - 0.02);
      return {
        startChar: s.startChar,
        endChar: s.endChar,
        startSec: sStart,
        speechEndSec: sSpeechEnd,
        endSec: sEnd,
      };
    });

    return {
      paraIndex: item.paraIndex,
      charOffsetInPara: item.charOffsetInPara ?? 0,
      endCharOffsetInPara,
      startSec,
      speechEndSec: itemSpeechEndSec,
      endSec,
      sentences,
    };
  });

  return {
    totalDurationSec: safeDuration,
    measuredSecPerWeight: usableDuration / model.totalWeight,
    isEstimated: false,
    items,
  };
}

/**
 * Looks up the active paragraph, sentence, and interpolated character offset for a playback time.
 * Applies a small audio-output latency compensation so highlighting tracks what you hear.
 */
export function lookupTime(alignment, currentSec, { latencyCompSec = 0.08 } = {}) {
  if (!alignment || !Array.isArray(alignment.items) || alignment.items.length === 0) {
    return null;
  }

  const rawT = Math.max(0, Math.min(currentSec, alignment.totalDurationSec));
  const t = Math.max(0, rawT - latencyCompSec);
  const items = alignment.items;

  // Hold item 0 start during leading silence
  if (t < items[0].startSec) {
    const firstSentence = items[0].sentences?.[0] || { startChar: 0, endChar: 0 };
    return {
      itemIndex: 0,
      paraIndex: items[0].paraIndex,
      charOffsetInPara: (items[0].charOffsetInPara ?? 0) + (firstSentence.startChar ?? 0),
      sentenceStartChar: (items[0].charOffsetInPara ?? 0) + (firstSentence.startChar ?? 0),
      sentenceEndChar: (items[0].charOffsetInPara ?? 0) + (firstSentence.endChar ?? 0),
      progressRatio: alignment.totalDurationSec > 0 ? rawT / alignment.totalDurationSec : 0,
    };
  }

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
    speechEndSec: item.speechEndSec ?? item.endSec,
    endSec: item.endSec,
  };

  // Interpolate strictly across the active spoken window [startSec .. speechEndSec],
  // holding at sentence end during trailing pauses rather than jumping ahead.
  const activeEnd = sentence.speechEndSec ?? sentence.endSec;
  const sDur = Math.max(0.01, activeEnd - sentence.startSec);
  const ratio = Math.max(0, Math.min(1, (t - sentence.startSec) / sDur));
  const localOffset = Math.round(sentence.startChar + ratio * (sentence.endChar - sentence.startChar));

  return {
    itemIndex: lo,
    paraIndex: item.paraIndex,
    charOffsetInPara: (item.charOffsetInPara ?? 0) + localOffset,
    sentenceStartChar: (item.charOffsetInPara ?? 0) + sentence.startChar,
    sentenceEndChar: (item.charOffsetInPara ?? 0) + sentence.endChar,
    progressRatio: alignment.totalDurationSec > 0 ? rawT / alignment.totalDurationSec : 0,
  };
}

/**
 * Looks up the audio timestamp (in seconds) corresponding to a (paraIndex, charOffsetInPara).
 * Subtracts a tiny 40 ms pre-roll so speech onset is never clipped.
 */
export function lookupCharTime(alignment, paraIndex, charOffsetInPara = 0, { preRollSec = 0.04 } = {}) {
  if (!alignment || !Array.isArray(alignment.items)) return null;

  const matching = alignment.items.filter((it) => it.paraIndex === paraIndex);
  if (matching.length === 0) return null;

  let item = matching[0];
  if (matching.length > 1) {
    for (const m of matching) {
      const base = m.charOffsetInPara ?? 0;
      const lastS = m.sentences[m.sentences.length - 1];
      const maxEnd = m.endCharOffsetInPara ?? (base + (lastS ? lastS.endChar : 0));
      if (charOffsetInPara >= base && charOffsetInPara <= maxEnd) {
        item = m;
        break;
      }
    }
  }

  const localChar = Math.max(0, charOffsetInPara - (item.charOffsetInPara ?? 0));
  if (localChar === 0 || !item.sentences || item.sentences.length === 0) {
    return Math.max(0, item.startSec - preRollSec);
  }

  for (const s of item.sentences) {
    if (localChar <= s.endChar) {
      if (localChar <= s.startChar) return Math.max(0, s.startSec - preRollSec);
      const sChars = Math.max(1, s.endChar - s.startChar);
      const activeEnd = s.speechEndSec ?? s.endSec;
      const ratio = (localChar - s.startChar) / sChars;
      return Math.max(0, s.startSec + ratio * (activeEnd - s.startSec) - preRollSec);
    }
  }

  return Math.max(0, item.startSec - preRollSec);
}
