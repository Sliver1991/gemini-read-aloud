(() => {
  const ns = (globalThis.__geminiReadAloud = globalThis.__geminiReadAloud || {});
  if (ns.controllerInitialized) return;
  ns.controllerInitialized = true;

  const MSG = {
    PING: 'GEMINI_RA_PING',
    TOGGLE_BAR: 'GEMINI_RA_TOGGLE_BAR',
    PLAY_FROM: 'GEMINI_RA_PLAY_FROM',
    PREFETCH_FROM: 'GEMINI_RA_PREFETCH_FROM',
    PAUSE: 'GEMINI_RA_PAUSE',
    RESUME: 'GEMINI_RA_RESUME',
    STOP: 'GEMINI_RA_STOP',
    SEEK: 'GEMINI_RA_SEEK',
    SET_SPEED: 'GEMINI_RA_SET_SPEED',
    SET_VOICE: 'GEMINI_RA_SET_VOICE',
    SET_AUTO_SCROLL: 'GEMINI_RA_SET_AUTO_SCROLL',
    SET_INFINITE_SCROLL: 'GEMINI_RA_SET_INFINITE_SCROLL',
    BAR_CLOSED: 'GEMINI_RA_BAR_CLOSED',
    BATCH_STARTED: 'GEMINI_RA_BATCH_STARTED',
    ALIGNMENT_READY: 'GEMINI_RA_ALIGNMENT_READY',
    TIME_UPDATE: 'GEMINI_RA_TIME_UPDATE',
    STATE_CHANGED: 'GEMINI_RA_STATE_CHANGED',
    BATCH_ENDED: 'GEMINI_RA_BATCH_ENDED',
    QUOTA_UPDATE: 'GEMINI_RA_QUOTA_UPDATE',
    PREFETCH_STATUS: 'GEMINI_RA_PREFETCH_STATUS',
    MEDIA_ACTION: 'GEMINI_RA_MEDIA_ACTION',
    ERROR: 'GEMINI_RA_ERROR',
  };

  const INTERACTIVE_SELECTOR =
    'a, button, input, textarea, select, option, label, summary, [role="button"], [role="link"], [contenteditable="true"]';

  let state = {
    isOpen: false,
    status: 'idle', // 'idle' | 'loading' | 'playing' | 'paused' | 'error'
    extraction: null,
    currentParaIndex: 0,
    currentCharOffset: 0,
    activeBatch: null, // { batchKey, sessionId, startParaIndex, endParaIndex, nextParaIndex, nextCharOffset, hasMoreAfter, alignment, durationSec, source }
    prefetchedNextKey: null,
    prefetchTriggeredForBatch: null,
    speed: 1.0,
    voiceName: 'Kore',
    autoScroll: true,
    continueInfiniteScroll: false,
    quotaState: null,
    activeTierLabel: null,
    hasFreeKey: false,
    hasPaidKey: false,
    lastTimeSec: 0,
  };

  function sendMsg(msg) {
    return chrome.runtime.sendMessage(msg).catch((err) => ({ ok: false, error: err?.message }));
  }

  function lookupTime(alignment, currentSec) {
    if (!alignment?.items?.length) return null;
    const rawT = Math.max(0, Math.min(currentSec, alignment.totalDurationSec || currentSec));
    // Small audio-output latency compensation so highlight tracks what you actually hear
    const t = Math.max(0, rawT - 0.08);
    const items = alignment.items;

    // Hold item 0 start during leading silence
    if (t < items[0].startSec) {
      const firstS = items[0].sentences?.[0] || { startChar: 0 };
      return {
        paraIndex: items[0].paraIndex,
        charOffsetInPara: (items[0].charOffsetInPara ?? 0) + (firstS.startChar ?? 0),
        progressRatio: alignment.totalDurationSec > 0 ? rawT / alignment.totalDurationSec : 0,
      };
    }

    let lo = 0;
    let hi = items.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (items[mid].startSec <= t) lo = mid;
      else hi = mid - 1;
    }
    const item = items[lo];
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
    const s = sentences[sIdx] || {
      startChar: 0,
      endChar: 0,
      startSec: item.startSec,
      speechEndSec: item.speechEndSec ?? item.endSec,
      endSec: item.endSec,
    };
    const activeEnd = s.speechEndSec ?? s.endSec;
    const ratio = Math.max(0, Math.min(1, (t - s.startSec) / Math.max(0.01, activeEnd - s.startSec)));
    const localOffset = Math.round(s.startChar + ratio * (s.endChar - s.startChar));
    return {
      paraIndex: item.paraIndex,
      charOffsetInPara: (item.charOffsetInPara ?? 0) + localOffset,
      progressRatio: alignment.totalDurationSec > 0 ? rawT / alignment.totalDurationSec : 0,
    };
  }

  function lookupCharTime(alignment, paraIndex, charOffsetInPara = 0) {
    if (!alignment?.items?.length) return null;
    const preRoll = 0.04;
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
    const local = Math.max(0, charOffsetInPara - (item.charOffsetInPara ?? 0));
    if (local === 0 || !item.sentences?.length) return Math.max(0, item.startSec - preRoll);
    for (const s of item.sentences) {
      if (local <= s.endChar) {
        if (local <= s.startChar) return Math.max(0, s.startSec - preRoll);
        const activeEnd = s.speechEndSec ?? s.endSec;
        const r = (local - s.startChar) / Math.max(1, s.endChar - s.startChar);
        return Math.max(0, s.startSec + r * (activeEnd - s.startSec) - preRoll);
      }
    }
    return Math.max(0, item.startSec - preRoll);
  }

  function isPositionInActiveBatch(paraIndex, charOffset = 0) {
    const ab = state.activeBatch;
    if (!ab?.alignment || paraIndex < ab.startParaIndex || paraIndex > ab.endParaIndex) return false;
    const matches = (ab.alignment.items || []).filter((it) => it.paraIndex === paraIndex);
    if (matches.length === 0) return false;
    if (matches.length === 1 && matches[0].charOffsetInPara === 0) return true;
    return matches.some((m) => {
      const base = m.charOffsetInPara ?? 0;
      const maxEnd = m.endCharOffsetInPara ?? Infinity;
      return charOffset >= base && charOffset <= maxEnd;
    });
  }

  function getParagraphByIndex(paraIndex) {
    const paras = state.extraction?.paragraphs || [];
    return paras.find((p) => p.paraIndex === paraIndex) || paras[paraIndex] || null;
  }

  function updatePillDisplay() {
    if (!ns.toolbar.isMounted()) return;
    if (state.status === 'error') return;

    if (state.activeBatch?.source === 'cached') {
      ns.toolbar.setPill('Cached • 0 req', 'cached', 'Playing from local IndexedDB cache (0 API requests)');
      return;
    }

    const label = state.activeTierLabel;
    if (label) {
      const q = state.quotaState?.tiers;
      let text = label;
      let kind = 'default';
      if (label === 'Free Lite' && q?.['free-lite']) {
        const rem = Math.max(0, 10 - q['free-lite'].count);
        text = `Free Lite • ${rem}/10 left`;
      } else if (label === 'Free Flash' && q?.['free-flash']) {
        const rem = Math.max(0, 10 - q['free-flash'].count);
        text = `Free Flash • ${rem}/10 left`;
      } else if (label === 'Paid Lite') {
        const est = q?.['paid-lite']?.estimatedCostUsd ?? 0;
        text = `Paid Lite • $${est.toFixed(3)}`;
        kind = 'paid';
      }
      const isSyncing = state.activeBatch?.source === 'streaming';
      const displayText = isSyncing ? `${label} • syncing…` : text;
      const tip = isSyncing
        ? `${text} — streaming audio (timestamps lock in when stream completes)`
        : text;
      ns.toolbar.setPill(displayText, kind, tip);
      return;
    }

    if (!state.hasFreeKey && !state.hasPaidKey) {
      ns.toolbar.setPill('Add API key in popup', 'paid', 'Open the extension popup to add your Gemini API key');
      return;
    }

    const total = state.extraction?.paragraphs?.length || 0;
    const freeLeft = state.hasFreeKey
      ? Math.max(0, 10 - (state.quotaState?.tiers?.['free-lite']?.count ?? 0)) +
        Math.max(0, 10 - (state.quotaState?.tiers?.['free-flash']?.count ?? 0))
      : 0;
    if (total > 0 && freeLeft > 0) {
      ns.toolbar.setPill(`Ready • ${freeLeft}/20 free`, 'default', `${total} paragraphs detected • ${freeLeft} free requests left today`);
    } else if (total > 0) {
      ns.toolbar.setPill(state.hasPaidKey ? 'Ready • Paid fallback' : 'Free quota reached', state.hasPaidKey ? 'paid' : 'error');
    } else {
      ns.toolbar.setPill('No text found', 'default');
    }
  }

  function setStatus(newStatus) {
    state.status = newStatus;
    ns.toolbar.setStatus(newStatus);
  }

  function highlightCurrent(forceScroll = false) {
    const para = getParagraphByIndex(state.currentParaIndex);
    if (para) {
      ns.highlighter.highlightPosition(para, state.currentCharOffset, { forceScroll });
    }
  }

  function ensureExtracted() {
    if (!state.extraction || !state.extraction.paragraphs?.length) {
      state.extraction = ns.extractor.extractPage(false);
    }
    return state.extraction;
  }

  async function requestNewBatch(paraIndex, charOffset, autoStart) {
    const extraction = ensureExtracted();
    if (!extraction.paragraphs.length) {
      ns.toolbar.setPill('No readable text found', 'error');
      return;
    }

    state.currentParaIndex = paraIndex;
    state.currentCharOffset = charOffset;
    state.prefetchTriggeredForBatch = null;
    ns.highlighter.resumeAutoScrollNow();
    highlightCurrent(true);

    if (autoStart) setStatus('loading');

    const res = await sendMsg({
      type: MSG.PLAY_FROM,
      paragraphs: ns.extractor.serializeParagraphs(extraction.paragraphs),
      startParaIndex: paraIndex,
      seekParaIndex: paraIndex,
      seekCharOffset: charOffset,
      voiceName: state.voiceName,
      speed: state.speed,
      autoStart,
      pageTitle: document.title,
      pageUrl: location.href,
    });

    if (!res?.ok && !res?.aborted) {
      setStatus('error');
      ns.toolbar.setPill('Error (click for info)', 'error', res?.error || 'Could not start playback.');
    }
  }

  async function playFrom(paraIndex, charOffset = 0, autoStart = true) {
    ensureExtracted();
    const clampedIdx = Math.max(0, Math.min(paraIndex, Math.max(0, (state.extraction?.paragraphs?.length || 1) - 1)));

    // 0-request seek if target is inside currently loaded or streaming batch!
    if (isPositionInActiveBatch(clampedIdx, charOffset)) {
      const seekSec = lookupCharTime(state.activeBatch.alignment, clampedIdx, charOffset);
      if (seekSec !== null) {
        state.currentParaIndex = clampedIdx;
        state.currentCharOffset = charOffset;
        state.lastTimeSec = seekSec;
        ns.highlighter.resumeAutoScrollNow();
        highlightCurrent(true);

        const seekRes = await sendMsg({
          type: MSG.SEEK,
          seekSec,
          paraIndex: clampedIdx,
          charOffset,
          autoStart,
        });
        if (seekRes?.ok) {
          setStatus(seekRes.buffering ? 'loading' : (autoStart ? 'playing' : 'paused'));
          return;
        }
        // If Chrome tore down offscreen after >30s pause, rehydrate from IndexedDB at exact seekSec (0 API calls!)
        if (seekRes?.needsReload) {
          const reloadRes = await sendMsg({
            type: MSG.PLAY_FROM,
            paragraphs: ns.extractor.serializeParagraphs(state.extraction.paragraphs),
            startParaIndex: state.activeBatch.startParaIndex,
            seekParaIndex: clampedIdx,
            seekCharOffset: charOffset,
            seekSec,
            voiceName: state.voiceName,
            speed: state.speed,
            autoStart,
            onlyIfCached: true,
            pageTitle: document.title,
            pageUrl: location.href,
          });
          if (reloadRes?.ok) return;
        }
      }
    }

    await requestNewBatch(clampedIdx, charOffset, autoStart);
  }

  async function moveCursorWithoutAutoStart(paraIndex, charOffset = 0) {
    ensureExtracted();
    const clampedIdx = Math.max(0, Math.min(paraIndex, Math.max(0, (state.extraction?.paragraphs?.length || 1) - 1)));
    state.currentParaIndex = clampedIdx;
    state.currentCharOffset = charOffset;
    ns.highlighter.resumeAutoScrollNow();
    highlightCurrent(true);

    // If inside active batch (streaming or fully cached), seek paused audio so Play resumes instantaneously
    if (isPositionInActiveBatch(clampedIdx, charOffset)) {
      const seekSec = lookupCharTime(state.activeBatch.alignment, clampedIdx, charOffset);
      if (seekSec !== null) {
        state.lastTimeSec = seekSec;
        await sendMsg({
          type: MSG.SEEK,
          seekSec,
          paraIndex: clampedIdx,
          charOffset,
          autoStart: false,
        });
      }
    } else {
      // Stage cursor outside batch WITHOUT spending an API call until user hits Play!
      state.activeBatch = null;
      await sendMsg({ type: MSG.STOP });
      if (state.status !== 'idle') setStatus('paused');
    }
  }

  async function togglePlayPause() {
    if (state.status === 'playing' || state.status === 'loading') {
      await sendMsg({ type: MSG.PAUSE });
      setStatus('paused');
      return;
    }

    if (state.status === 'paused' && state.activeBatch) {
      const res = await sendMsg({ type: MSG.RESUME });
      if (res?.ok) {
        setStatus('playing');
        return;
      }
      // Handle Chrome MV3's 30s offscreen teardown seamlessly via IndexedDB reload
      if (res?.needsReload) {
        const reloadRes = await sendMsg({
          type: MSG.PLAY_FROM,
          paragraphs: ns.extractor.serializeParagraphs(state.extraction.paragraphs),
          startParaIndex: state.activeBatch.startParaIndex,
          seekSec: state.lastTimeSec,
          voiceName: state.voiceName,
          speed: state.speed,
          autoStart: true,
          onlyIfCached: true,
          pageTitle: document.title,
          pageUrl: location.href,
        });
        if (reloadRes?.ok) return;
      }
    }

    await playFrom(state.currentParaIndex, state.currentCharOffset, true);
  }

  async function stopPlayback() {
    await sendMsg({ type: MSG.STOP });
    state.activeBatch = null;
    state.currentParaIndex = 0;
    state.currentCharOffset = 0;
    state.lastTimeSec = 0;
    setStatus('idle');
    ns.highlighter.clear();
    updatePillDisplay();
  }

  async function prevParagraph() {
    const target = Math.max(0, state.currentParaIndex - 1);
    const keepPlaying = state.status === 'playing' || state.status === 'loading';
    if (keepPlaying) {
      await playFrom(target, 0, true);
    } else {
      await moveCursorWithoutAutoStart(target, 0);
    }
  }

  async function restartParagraph() {
    const keepPlaying = state.status === 'playing' || state.status === 'loading';
    if (keepPlaying) {
      await playFrom(state.currentParaIndex, 0, true);
    } else {
      await moveCursorWithoutAutoStart(state.currentParaIndex, 0);
    }
  }

  async function nextParagraph() {
    ensureExtracted();
    let maxIdx = Math.max(0, (state.extraction?.paragraphs?.length || 1) - 1);
    if (state.currentParaIndex >= maxIdx && ns.extractor.refreshExtraction) {
      const refreshed = ns.extractor.refreshExtraction(state.extraction, state.currentParaIndex);
      if (refreshed.newlyAppendedStartIndex !== null) {
        state.extraction = refreshed.extraction;
        state.activeBatch = null;
        maxIdx = Math.max(0, state.extraction.paragraphs.length - 1);
      }
    }
    const target = Math.min(maxIdx, state.currentParaIndex + 1);
    const keepPlaying = state.status === 'playing' || state.status === 'loading';
    if (keepPlaying) {
      await playFrom(target, 0, true);
    } else {
      await moveCursorWithoutAutoStart(target, 0);
    }
  }

  function handleSpeedChange(speed) {
    state.speed = speed;
    sendMsg({ type: MSG.SET_SPEED, speed });
  }

  async function handleVoiceChange(voiceName) {
    if (voiceName === state.voiceName) return;
    state.voiceName = voiceName;
    await sendMsg({ type: MSG.SET_VOICE, voiceName });
    // Invalidate current batch (different voice = different cache hash)
    const wasPlaying = state.status === 'playing' || state.status === 'loading';
    state.activeBatch = null;
    if (wasPlaying) {
      await requestNewBatch(state.currentParaIndex, state.currentCharOffset, true);
    } else {
      await sendMsg({ type: MSG.STOP });
      updatePillDisplay();
    }
  }

  function handleAutoScrollChange(enabled) {
    state.autoScroll = Boolean(enabled);
    ns.highlighter.setAutoScroll(state.autoScroll);
    sendMsg({ type: MSG.SET_AUTO_SCROLL, autoScroll: state.autoScroll });
  }

  function handleInfiniteScrollChange(enabled) {
    state.continueInfiniteScroll = Boolean(enabled);
    sendMsg({ type: MSG.SET_INFINITE_SCROLL, continueInfiniteScroll: state.continueInfiniteScroll });
  }

  function openBar(payload) {
    state.isOpen = true;
    if (payload?.settings) {
      state.speed = payload.settings.speed ?? 1.0;
      state.voiceName = payload.settings.voiceName ?? 'Kore';
      state.autoScroll = payload.settings.autoScroll ?? true;
      state.continueInfiniteScroll = Boolean(payload.settings.continueInfiniteScroll);
    }
    if (payload?.quotaState) state.quotaState = payload.quotaState;
    if (payload?.hasFreeKey !== undefined) state.hasFreeKey = payload.hasFreeKey;
    if (payload?.hasPaidKey !== undefined) state.hasPaidKey = payload.hasPaidKey;

    state.extraction = ns.extractor.extractPage(false);
    state.currentParaIndex = 0;
    state.currentCharOffset = 0;
    ns.highlighter.setAutoScroll(state.autoScroll);

    ns.toolbar.mount({
      onPrev: prevParagraph,
      onRestart: restartParagraph,
      onPlayPause: togglePlayPause,
      onStop: stopPlayback,
      onNext: nextParagraph,
      onSpeedChange: handleSpeedChange,
      onVoiceChange: handleVoiceChange,
      onAutoScrollChange: handleAutoScrollChange,
      onInfiniteScrollChange: handleInfiniteScrollChange,
      onClose: closeBar,
    });
    ns.toolbar.setSpeed(state.speed);
    ns.toolbar.setVoice(state.voiceName);
    ns.toolbar.setAutoScroll(state.autoScroll);
    ns.toolbar.setContinueInfiniteScroll(state.continueInfiniteScroll);
    setStatus('idle');
    updatePillDisplay();
  }

  function closeBar() {
    state.isOpen = false;
    state.activeBatch = null;
    state.status = 'idle';
    ns.highlighter.clear();
    ns.toolbar.unmount();
    sendMsg({ type: MSG.BAR_CLOSED });
  }

  // Click-to-jump (capture phase so Alt+Click reliably suppresses link download!)
  document.addEventListener(
    'click',
    (e) => {
      if (!state.isOpen || e.button !== 0) return;
      if (e.target?.id === ns.toolbar.HOST_ID) return;
      if (e.target?.closest?.(`#${ns.toolbar.HOST_ID}`)) return;

      // Alt+Click works in ANY state (playing jumps & plays; paused/stopped moves cursor without auto-start)
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        const extraction = ensureExtracted();
        const hit = ns.extractor.resolveClickToPosition(e.clientX, e.clientY, extraction);
        if (!hit) return;

        e.preventDefault();
        e.stopPropagation();
        state.extraction = hit.extraction;
        if (hit.didReextract) state.activeBatch = null;

        if (state.status === 'playing' || state.status === 'loading') {
          playFrom(hit.paraIndex, hit.charOffset, true);
        } else {
          moveCursorWithoutAutoStart(hit.paraIndex, hit.charOffset);
        }
        return;
      }

      // Single click jumps while actively playing (ignoring text drags & interactive links/controls)
      if (state.status === 'playing' && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
        const sel = window.getSelection?.()?.toString()?.trim();
        if (sel && sel.length > 0) return;
        if (e.target?.closest?.(INTERACTIVE_SELECTOR)) return;

        const extraction = ensureExtracted();
        const hit = ns.extractor.resolveClickToPosition(e.clientX, e.clientY, extraction);
        if (!hit) return;

        state.extraction = hit.extraction;
        if (hit.didReextract) state.activeBatch = null;
        playFrom(hit.paraIndex, hit.charOffset, true);
      }
    },
    { capture: true }
  );

  // Keyboard shortcuts while toolbar is open
  document.addEventListener('keydown', (e) => {
    if (!state.isOpen) return;
    const tag = e.target?.tagName;
    const isEditable =
      tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable;
    if (isEditable) return;

    if (e.key === 'Escape') {
      ns.toolbar.closeMenus();
      closeBar();
      return;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        prevParagraph();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        nextParagraph();
      } else if (e.key.toLowerCase() === 'r') {
        e.preventDefault();
        restartParagraph();
      }
    }
  });

  // Stop audio cleanly on real document unload (not SPA history.pushState URL changes)
  window.addEventListener('pagehide', () => {
    if (state.isOpen) {
      sendMsg({ type: MSG.BAR_CLOSED });
    }
  });

  // Incoming messages from background service worker
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg?.type) return false;

    switch (msg.type) {
      case MSG.PING:
        sendResponse({ ok: true, isOpen: state.isOpen });
        return false;

      case MSG.TOGGLE_BAR:
        if (state.isOpen) {
          closeBar();
        } else {
          openBar(msg);
        }
        sendResponse({ ok: true, isOpen: state.isOpen });
        return false;

      case MSG.BATCH_STARTED:
        state.activeBatch = {
          batchKey: msg.batchKey,
          sessionId: msg.sessionId,
          startParaIndex: msg.startParaIndex,
          endParaIndex: msg.endParaIndex,
          nextParaIndex: msg.nextParaIndex,
          nextCharOffset: msg.nextCharOffset,
          hasMoreAfter: msg.hasMoreAfter,
          alignment: null,
          durationSec: 0,
          source: null,
        };
        break;

      case MSG.ALIGNMENT_READY:
        if (state.activeBatch && msg.batchKey === state.activeBatch.batchKey) {
          state.activeBatch.alignment = msg.alignment;
          state.activeBatch.durationSec = msg.durationSec;
          state.activeBatch.source = msg.source;
          updatePillDisplay();
        }
        break;

      case MSG.TIME_UPDATE:
        if (state.activeBatch && msg.batchKey === state.activeBatch.batchKey) {
          state.lastTimeSec = msg.currentSec;
          const pos = lookupTime(state.activeBatch.alignment, msg.currentSec);
          if (pos) {
            state.currentParaIndex = pos.paraIndex;
            state.currentCharOffset = pos.charOffsetInPara;
            highlightCurrent(false);

            // Conservative 80% prefetch check (Free Tier only enforced in background)
            if (
              pos.progressRatio >= 0.8 &&
              state.activeBatch.hasMoreAfter &&
              state.prefetchTriggeredForBatch !== state.activeBatch.batchKey &&
              state.extraction?.paragraphs?.length
            ) {
              state.prefetchTriggeredForBatch = state.activeBatch.batchKey;
              sendMsg({
                type: MSG.PREFETCH_FROM,
                paragraphs: ns.extractor.serializeParagraphs(state.extraction.paragraphs),
                startParaIndex: state.activeBatch.nextParaIndex,
                voiceName: state.voiceName,
                progressRatio: pos.progressRatio,
              });
            }
          }
        }
        break;

      case MSG.STATE_CHANGED:
        if (state.isOpen) {
          setStatus(msg.state);
        }
        break;

      case MSG.BATCH_ENDED:
        if (state.isOpen && state.activeBatch && msg.batchKey === state.activeBatch.batchKey) {
          if (state.activeBatch.hasMoreAfter) {
            const nextPara = state.activeBatch.nextParaIndex;
            const nextOffset = state.activeBatch.nextCharOffset || 0;
            requestNewBatch(nextPara, nextOffset, true);
          } else {
            const refreshed = ns.extractor.refreshExtraction(
              state.extraction,
              state.activeBatch.endParaIndex
            );
            if (refreshed.newlyAppendedStartIndex !== null) {
              state.extraction = refreshed.extraction;
              state.activeBatch = null;
              state.currentParaIndex = refreshed.newlyAppendedStartIndex;
              state.currentCharOffset = 0;

              if (state.continueInfiniteScroll) {
                requestNewBatch(refreshed.newlyAppendedStartIndex, 0, true);
              } else {
                setStatus('idle');
                highlightCurrent(false);
                ns.toolbar.setPill(
                  'More loaded • press Play',
                  'default',
                  'New content appeared below — press Play to continue, or enable Auto-continue in the Voice menu.'
                );
              }
            } else {
              setStatus('idle');
              ns.highlighter.clear();
              ns.toolbar.setPill('Finished reading', 'cached', 'Reached end of page');
            }
          }
        }
        break;

      case MSG.QUOTA_UPDATE:
        if (msg.quotaState) state.quotaState = msg.quotaState;
        if (msg.activeTierLabel) state.activeTierLabel = msg.activeTierLabel;
        if (msg.rpmWaitMs) {
          ns.toolbar.setPill(`Rate limit • wait ${Math.ceil(msg.rpmWaitMs / 1000)}s`, 'paid');
        } else {
          updatePillDisplay();
        }
        break;

      case MSG.MEDIA_ACTION:
        if (!state.isOpen) break;
        if (msg.action === 'play') {
          if (state.status !== 'playing' && state.status !== 'loading') togglePlayPause();
        } else if (msg.action === 'pause') {
          if (state.status === 'playing' || state.status === 'loading') togglePlayPause();
        } else if (msg.action === 'stop') {
          stopPlayback();
        } else if (msg.action === 'previoustrack') {
          prevParagraph();
        } else if (msg.action === 'nexttrack') {
          nextParagraph();
        }
        break;

      case MSG.ERROR:
        if (state.isOpen) {
          setStatus('error');
          ns.toolbar.setPill('Error (click for info)', 'error', msg.message || 'TTS error');
        }
        break;

      default:
        break;
    }

    return false;
  });
})();
