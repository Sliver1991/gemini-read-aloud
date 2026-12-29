(() => {
  const ns = (globalThis.__geminiReadAloud = globalThis.__geminiReadAloud || {});
  if (ns.highlighter) return;

  const STYLE_ID = 'gemini-read-aloud-highlight-style';
  const PARA_HL = 'gemini-ra-para';
  const LINE_HL = 'gemini-ra-line';
  const TOOLBAR_HEIGHT_PX = 52;
  const MANUAL_SCROLL_PAUSE_MS = 6000;

  const supportsHighlights = Boolean(
    globalThis.CSS && globalThis.CSS.highlights && typeof globalThis.Highlight === 'function'
  );

  let autoScrollEnabled = true;
  let manualScrollPauseUntil = 0;
  let cachedLineMap = { paraIndex: -1, width: 0, lines: [] };
  let lastLineKey = '';

  function ensureStyleInjected() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      ::highlight(${PARA_HL}) {
        background-color: rgba(59, 130, 246, 0.14);
      }
      ::highlight(${LINE_HL}) {
        background-color: rgba(250, 204, 21, 0.44);
        color: inherit;
      }
      @media (prefers-color-scheme: dark) {
        ::highlight(${PARA_HL}) {
          background-color: rgba(96, 165, 250, 0.16);
        }
        ::highlight(${LINE_HL}) {
          background-color: rgba(250, 204, 21, 0.34);
          color: inherit;
        }
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function locateCharPoint(segments, charOffset, isEnd = false) {
    if (!segments || segments.length === 0) return null;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (!seg.node?.isConnected) continue;
      if (isEnd ? charOffset <= seg.normEnd : charOffset < seg.normEnd) {
        const clamped = Math.max(seg.normStart, Math.min(seg.normEnd, charOffset));
        const domOffset = Math.min(
          seg.node.nodeValue?.length ?? 0,
          seg.startOffset + (clamped - seg.normStart)
        );
        return { node: seg.node, offset: domOffset };
      }
    }
    // Fallback to last connected segment end
    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = segments[i];
      if (seg.node?.isConnected) {
        return {
          node: seg.node,
          offset: Math.min(seg.node.nodeValue?.length ?? 0, seg.endOffset),
        };
      }
    }
    return null;
  }

  function buildRange(segments, startChar, endChar) {
    const startPt = locateCharPoint(segments, startChar, false);
    const endPt = locateCharPoint(segments, endChar, true);
    if (!startPt || !endPt) return null;
    try {
      const r = document.createRange();
      r.setStart(startPt.node, startPt.offset);
      r.setEnd(endPt.node, endPt.offset);
      return r;
    } catch {
      return null;
    }
  }

  function getVisualLineTop(paragraph, charOffset) {
    const r = buildRange(paragraph.segments, charOffset, Math.min(paragraph.text.length, charOffset + 1));
    if (!r) return null;
    const rects = r.getClientRects();
    for (const rect of rects) {
      if (rect.width > 0 || rect.height > 0) return rect;
    }
    const b = r.getBoundingClientRect();
    return b && b.height > 0 ? b : null;
  }

  /**
   * Computes visual line bands ({ startChar, endChar, top, bottom }) for a paragraph,
   * cached per paragraph index + viewport width so highlighting at 15 Hz is nearly free.
   */
  function getVisualLines(paragraph) {
    const vw = window.innerWidth;
    if (cachedLineMap.paraIndex === paragraph.paraIndex && cachedLineMap.width === vw) {
      return cachedLineMap.lines;
    }

    const lines = [];
    const text = paragraph.text;
    const len = text.length;
    if (len === 0) return lines;

    // Sample word starts so line wrapping detection is accurate and fast
    const wordStarts = [0];
    for (let i = 1; i < len; i++) {
      if (text[i - 1] === ' ' && text[i] !== ' ') {
        wordStarts.push(i);
      }
    }

    let currentLine = null;
    for (let w = 0; w < wordStarts.length; w++) {
      const pos = wordStarts[w];
      const rect = getVisualLineTop(paragraph, pos);
      if (!rect) continue;
      const lineBreakThreshold = Math.max(6, (rect.height || 14) * 0.45);

      if (!currentLine || Math.abs(rect.top - currentLine.top) > lineBreakThreshold) {
        if (currentLine) {
          currentLine.endChar = pos;
          lines.push(currentLine);
        }
        currentLine = {
          top: rect.top,
          bottom: rect.bottom,
          startChar: pos,
          endChar: len,
        };
      } else {
        currentLine.top = Math.min(currentLine.top, rect.top);
        currentLine.bottom = Math.max(currentLine.bottom, rect.bottom);
      }
    }
    if (currentLine) {
      currentLine.endChar = len;
      lines.push(currentLine);
    }

    cachedLineMap = { paraIndex: paragraph.paraIndex, width: vw, lines };
    return lines;
  }

  function findActiveLine(paragraph, charOffset) {
    const lines = getVisualLines(paragraph);
    if (lines.length === 0) return null;
    const clamped = Math.max(0, Math.min(paragraph.text.length, charOffset));
    for (const line of lines) {
      if (clamped >= line.startChar && clamped < line.endChar) {
        return line;
      }
    }
    return lines[lines.length - 1];
  }

  function maybeAutoScroll(activeRect, force = false) {
    if (!autoScrollEnabled && !force) return;
    if (!force && Date.now() < manualScrollPauseUntil) return;
    if (!activeRect) return;

    const vh = window.innerHeight;
    const safeTop = TOOLBAR_HEIGHT_PX + vh * 0.14;
    const safeBottom = vh * 0.78;

    if (activeRect.top < safeTop || activeRect.bottom > safeBottom) {
      const targetOffsetFromTop = Math.max(TOOLBAR_HEIGHT_PX + 28, vh * 0.32);
      const targetY = Math.max(0, window.scrollY + activeRect.top - targetOffsetFromTop);
      window.scrollTo({ top: targetY, behavior: 'smooth' });
    }
  }

  function highlightPosition(paragraph, charOffset = 0, { forceScroll = false } = {}) {
    if (!paragraph || !paragraph.segments || paragraph.segments.length === 0) return;
    ensureStyleInjected();

    const paraRange = buildRange(paragraph.segments, 0, paragraph.text.length);
    const activeLine = findActiveLine(paragraph, charOffset);
    const lineKey = `${paragraph.paraIndex}:${activeLine?.startChar ?? 0}:${activeLine?.endChar ?? paragraph.text.length}`;

    // Skip DOM/CSS Highlight updates if same paragraph & line
    if (lineKey === lastLineKey && !forceScroll) return;
    lastLineKey = lineKey;

    if (supportsHighlights) {
      try {
        if (paraRange) {
          CSS.highlights.set(PARA_HL, new Highlight(paraRange));
        } else {
          CSS.highlights.delete(PARA_HL);
        }

        if (activeLine) {
          const lineRange = buildRange(paragraph.segments, activeLine.startChar, activeLine.endChar);
          if (lineRange) {
            CSS.highlights.set(LINE_HL, new Highlight(lineRange));
          } else {
            CSS.highlights.delete(LINE_HL);
          }
        } else {
          CSS.highlights.delete(LINE_HL);
        }
      } catch {
        // Ignore highlight API errors on rapidly mutating SPAs
      }
    }

    // Re-measure live viewport rect before auto-scroll (cached rect can be stale after previous scroll)
    const liveRect = activeLine
      ? getVisualLineTop(paragraph, activeLine.startChar)
      : paraRange?.getBoundingClientRect();
    maybeAutoScroll(liveRect, forceScroll);
  }

  function setAutoScroll(enabled) {
    autoScrollEnabled = Boolean(enabled);
  }

  function resumeAutoScrollNow() {
    manualScrollPauseUntil = 0;
  }

  function clear() {
    lastLineKey = '';
    cachedLineMap = { paraIndex: -1, width: 0, lines: [] };
    if (supportsHighlights) {
      try {
        CSS.highlights.delete(PARA_HL);
        CSS.highlights.delete(LINE_HL);
      } catch {
        // Ignore
      }
    }
  }

  // Pause auto-scroll briefly when user manually scrolls with mouse wheel or touch
  const onManualScroll = () => {
    manualScrollPauseUntil = Date.now() + MANUAL_SCROLL_PAUSE_MS;
  };
  window.addEventListener('wheel', onManualScroll, { passive: true });
  window.addEventListener('touchmove', onManualScroll, { passive: true });
  window.addEventListener('resize', () => {
    cachedLineMap = { paraIndex: -1, width: 0, lines: [] };
    lastLineKey = '';
  }, { passive: true });

  ns.highlighter = {
    highlightPosition,
    setAutoScroll,
    resumeAutoScrollNow,
    clear,
  };
})();
