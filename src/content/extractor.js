(() => {
  const ns = (globalThis.__geminiReadAloud = globalThis.__geminiReadAloud || {});
  if (ns.extractor) return;

  const IGNORED_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'MATH', 'CANVAS',
    'NAV', 'FOOTER', 'ASIDE', 'FORM', 'BUTTON', 'SELECT', 'OPTION',
    'TEXTAREA', 'INPUT', 'IFRAME', 'OBJECT', 'EMBED', 'AUDIO', 'VIDEO',
  ]);

  const BLOCK_TAGS = new Set([
    'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE', 'DT', 'DD', 'PRE', 'FIGCAPTION',
    'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'HEADER', 'UL', 'OL', 'DL', 'TABLE', 'THEAD', 'TBODY',
    'TFOOT', 'TR', 'TD', 'TH', 'FIGURE', 'DETAILS', 'SUMMARY', 'FIELDSET', 'ADDRESS',
  ]);

  const BLOCK_DISPLAY_VALUES = new Set([
    'block', 'flex', 'grid', 'list-item', 'table', 'table-row', 'table-cell', 'flow-root',
  ]);

  const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

  function isBlockElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (BLOCK_TAGS.has(el.tagName)) return true;
    const style = globalThis.getComputedStyle(el);
    return Boolean(style && BLOCK_DISPLAY_VALUES.has(style.display));
  }

  function hasBlockDescendant(el, strictMode) {
    for (const child of el.children) {
      if (shouldSkipElement(child, strictMode)) continue;
      if (isBlockElement(child)) return true;
      if (hasBlockDescendant(child, strictMode)) return true;
    }
    return false;
  }

  const SKIP_CLASS_ID_RE =
    /\b(nav|navbar|sidebar|footer|cookie|consent|banner|breadcrumb|menu|toc|comment-form|share-buttons|social-share|ad-slot|advert|popup|modal|toolbar|pagination)\b/i;

  function isElementVisible(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el.id === 'gemini-read-aloud-host') return false;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
    const style = globalThis.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function shouldSkipElement(el, strictMode) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return true;
    if (el.id === 'gemini-read-aloud-host') return true;
    if (IGNORED_TAGS.has(el.tagName)) return true;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
    if (strictMode && el.tagName === 'HEADER') return true;
    if (strictMode) {
      const hint = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''}`;
      if (SKIP_CLASS_ID_RE.test(hint) && !['MAIN', 'ARTICLE'].includes(el.tagName)) {
        // Don't skip if element itself contains substantial article text
        if ((el.textContent || '').trim().length < 400) return true;
      }
    }
    const style = globalThis.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return true;
    return false;
  }

  function buildParagraphFromSegments(rawSegments, paraIndex, isHeading) {
    // Normalize whitespace across TextNode segments while preserving exact (node, startOffset, endOffset) mapping
    const segments = [];
    let normalized = '';
    let prevWasSpace = true; // trims leading whitespace

    for (const seg of rawSegments) {
      const val = seg.node.nodeValue || '';
      const sliceStart = seg.start ?? 0;
      const sliceEnd = seg.end ?? val.length;
      if (sliceEnd <= sliceStart) continue;

      let i = sliceStart;
      while (i < sliceEnd) {
        const ch = val[i];
        const isWs = /\s/.test(ch);
        if (isWs) {
          // Collapse contiguous whitespace into a single space (unless leading)
          let j = i;
          while (j < sliceEnd && /\s/.test(val[j])) j++;
          if (!prevWasSpace) {
            segments.push({
              node: seg.node,
              startOffset: i,
              endOffset: j,
              normStart: normalized.length,
              normEnd: normalized.length + 1,
            });
            normalized += ' ';
            prevWasSpace = true;
          }
          i = j;
        } else {
          let j = i;
          while (j < sliceEnd && !/\s/.test(val[j])) j++;
          const word = val.slice(i, j);
          segments.push({
            node: seg.node,
            startOffset: i,
            endOffset: j,
            normStart: normalized.length,
            normEnd: normalized.length + word.length,
          });
          normalized += word;
          prevWasSpace = false;
          i = j;
        }
      }
    }

    // Trim trailing space
    if (normalized.endsWith(' ')) {
      normalized = normalized.slice(0, -1);
      while (segments.length > 0 && segments[segments.length - 1].normEnd > normalized.length) {
        const last = segments[segments.length - 1];
        if (last.normStart >= normalized.length) {
          segments.pop();
        } else {
          last.normEnd = normalized.length;
          break;
        }
      }
    }

    if (!normalized || !/[\p{L}\p{N}]/u.test(normalized)) return null;

    return {
      paraIndex,
      text: normalized,
      isHeading: Boolean(isHeading),
      segments,
    };
  }

  /**
   * Extracts one or more paragraphs from a leaf block element:
   * - Splits on double <br><br>
   * - Splits on single <br> when a block holds substantial multi-line text (>180 chars)
   * - Splits on '\n' inside CSS white-space: pre / pre-wrap / pre-line text nodes
   */
  function extractBlockSegments(blockEl, strictMode) {
    const style = globalThis.getComputedStyle(blockEl);
    const preserveNewlines =
      style && (style.whiteSpace === 'pre' || style.whiteSpace === 'pre-wrap' || style.whiteSpace === 'pre-line');

    // Detect whether block uses <br><br> vs single <br> paragraph breaks
    let hasDoubleBr = false;
    let brCountTotal = 0;
    let prevBr = false;
    const scanBr = (n) => {
      if (n.nodeType === Node.TEXT_NODE) {
        if ((n.nodeValue || '').trim().length > 0) prevBr = false;
      } else if (n.nodeType === Node.ELEMENT_NODE) {
        if (n.tagName === 'BR') {
          brCountTotal += 1;
          if (prevBr) hasDoubleBr = true;
          prevBr = true;
        } else if (!shouldSkipElement(n, strictMode)) {
          for (const c of n.childNodes) scanBr(c);
        }
      }
    };
    scanBr(blockEl);
    const splitSingleBr = !hasDoubleBr && brCountTotal > 0 && (blockEl.textContent || '').trim().length > 180;

    const groups = [[]];
    let consecutiveBr = 0;

    const pushTextNode = (node) => {
      const val = node.nodeValue || '';
      if (!val.length) return;
      if (!preserveNewlines || !val.includes('\n')) {
        if (val.trim().length > 0) consecutiveBr = 0;
        groups[groups.length - 1].push({ node, start: 0, end: val.length });
        return;
      }
      // Split on newlines while keeping exact TextNode character offsets
      let cursor = 0;
      while (cursor < val.length) {
        const nl = val.indexOf('\n', cursor);
        if (nl === -1) {
          const part = val.slice(cursor);
          if (part.trim().length > 0) consecutiveBr = 0;
          groups[groups.length - 1].push({ node, start: cursor, end: val.length });
          break;
        }
        if (nl > cursor) {
          const part = val.slice(cursor, nl);
          if (part.trim().length > 0) consecutiveBr = 0;
          groups[groups.length - 1].push({ node, start: cursor, end: nl });
        }
        if (groups[groups.length - 1].length > 0) {
          groups.push([]);
        }
        cursor = nl + 1;
      }
    };

    const walkInline = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        pushTextNode(node);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (node.tagName === 'BR') {
        consecutiveBr += 1;
        if ((splitSingleBr || consecutiveBr >= 2) && groups[groups.length - 1].length > 0) {
          groups.push([]);
        }
        return;
      }
      if (shouldSkipElement(node, strictMode)) return;
      for (const child of node.childNodes) {
        walkInline(child);
      }
    };

    for (const child of blockEl.childNodes) {
      walkInline(child);
    }

    return groups.filter((g) => g.length > 0);
  }

  function collectParagraphsFromRoot(root, strictMode = true) {
    const paragraphs = [];
    const seenNodes = new WeakSet();

    const visit = (el) => {
      if (shouldSkipElement(el, strictMode)) return;

      const isBlock = isBlockElement(el);
      const hasNestedBlock = hasBlockDescendant(el, strictMode);

      // Leaf block element (including custom elements styled display:block/flex/grid)
      if (isBlock && !hasNestedBlock) {
        if (!isElementVisible(el)) return;
        const isHeading = HEADING_TAGS.has(el.tagName);
        const groups = extractBlockSegments(el, strictMode);
        for (const g of groups) {
          const para = buildParagraphFromSegments(g, paragraphs.length, isHeading);
          if (para && (para.text.length >= 2 || isHeading)) {
            for (const seg of para.segments) seenNodes.add(seg.node);
            paragraphs.push(para);
          }
        }
        return;
      }

      // Mixed or container element: NEVER flatten children that are or contain block elements!
      let inlineBuffer = [];
      let brCount = 0;
      const flushBuffer = () => {
        if (inlineBuffer.length === 0) return;
        const para = buildParagraphFromSegments(inlineBuffer, paragraphs.length, false);
        if (para && para.text.length >= 3) {
          for (const seg of para.segments) seenNodes.add(seg.node);
          paragraphs.push(para);
        }
        inlineBuffer = [];
        brCount = 0;
      };

      const walkInlineOnly = (n) => {
        if (n.nodeType === Node.TEXT_NODE && !seenNodes.has(n)) {
          if ((n.nodeValue || '').trim().length > 0) brCount = 0;
          inlineBuffer.push({ node: n, start: 0, end: n.nodeValue.length });
        } else if (n.nodeType === Node.ELEMENT_NODE && !shouldSkipElement(n, strictMode)) {
          if (n.tagName === 'BR') {
            brCount += 1;
            if (brCount >= 2) flushBuffer();
          } else {
            for (const c of n.childNodes) walkInlineOnly(c);
          }
        }
      };

      for (const child of el.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) {
          if (!seenNodes.has(child) && (child.nodeValue || '').length > 0) {
            if ((child.nodeValue || '').trim().length > 0) brCount = 0;
            inlineBuffer.push({ node: child, start: 0, end: child.nodeValue.length });
          }
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          if (child.tagName === 'BR') {
            brCount += 1;
            if (brCount >= 2) flushBuffer();
          } else if (shouldSkipElement(child, strictMode)) {
            continue;
          } else if (isBlockElement(child) || hasBlockDescendant(child, strictMode)) {
            flushBuffer();
            visit(child);
          } else {
            walkInlineOnly(child);
          }
        }
      }
      flushBuffer();
    };

    visit(root);
    return paragraphs;
  }

  /**
   * Scores candidate main-content containers to pick the primary article/chapter node.
   */
  function findMainContentRoot() {
    const explicit = document.querySelector('article, main, [role="main"]');
    if (explicit) {
      const explicitTextLen = (explicit.innerText || '').trim().length;
      if (explicitTextLen >= 250) {
        // If there are multiple <article> tags (e.g. feed page), pick the longest one
        if (explicit.tagName === 'ARTICLE') {
          const allArticles = Array.from(document.querySelectorAll('article'));
          if (allArticles.length === 1) return explicit;
          let best = explicit;
          let bestLen = explicitTextLen;
          for (const a of allArticles) {
            const len = (a.innerText || '').trim().length;
            if (len > bestLen) {
              best = a;
              bestLen = len;
            }
          }
          // If it's clearly a dominant article, return it; else fallback to main/body
          if (bestLen >= 500) return best;
        } else {
          return explicit;
        }
      }
    }

    // Score parent containers of <p> elements (lightweight Readability heuristic)
    const scores = new Map();
    const paras = document.querySelectorAll('p');
    for (const p of paras) {
      if (shouldSkipElement(p, true)) continue;
      const text = (p.innerText || '').trim();
      if (text.length < 30) continue;
      const linkTextLen = Array.from(p.querySelectorAll('a')).reduce(
        (s, a) => s + (a.innerText || '').length,
        0
      );
      const linkDensity = text.length > 0 ? linkTextLen / text.length : 0;
      const score = text.length * (1 - Math.min(0.8, linkDensity));

      const parent = p.parentElement;
      const grand = parent?.parentElement;
      if (parent) scores.set(parent, (scores.get(parent) || 0) + score);
      if (grand && grand !== document.body && grand !== document.documentElement) {
        scores.set(grand, (scores.get(grand) || 0) + score * 0.5);
      }
    }

    let bestEl = document.body;
    let bestScore = 0;
    for (const [el, sc] of scores.entries()) {
      if (sc > bestScore) {
        bestScore = sc;
        bestEl = el;
      }
    }

    return bestScore >= 250 ? bestEl : document.body;
  }

  function extractPage(forceFullBody = false) {
    const root = forceFullBody ? document.body : findMainContentRoot();
    let paragraphs = collectParagraphsFromRoot(root, !forceFullBody);

    // Fallback to full body if main container produced very little text
    if (!forceFullBody && paragraphs.reduce((s, p) => s + p.text.length, 0) < 120) {
      paragraphs = collectParagraphsFromRoot(document.body, false);
    }

    return {
      root,
      isFullBody: forceFullBody || root === document.body,
      paragraphs,
    };
  }

  function getCaretNodeAndOffset(clientX, clientY) {
    if (document.caretPositionFromPoint) {
      const pos = document.caretPositionFromPoint(clientX, clientY);
      if (pos?.offsetNode) {
        return { node: pos.offsetNode, offset: pos.offset };
      }
    }
    if (document.caretRangeFromPoint) {
      const range = document.caretRangeFromPoint(clientX, clientY);
      if (range?.startContainer) {
        return { node: range.startContainer, offset: range.startOffset };
      }
    }
    return null;
  }

  function mapNodeOffsetToParagraph(paragraphs, targetNode, targetOffset) {
    // 1. Direct TextNode match
    if (targetNode.nodeType === Node.TEXT_NODE) {
      for (const p of paragraphs) {
        for (const seg of p.segments) {
          if (seg.node === targetNode && targetOffset >= seg.startOffset && targetOffset <= seg.endOffset) {
            const delta = Math.max(0, Math.min(seg.normEnd - seg.normStart, targetOffset - seg.startOffset));
            return { paraIndex: p.paraIndex, charOffset: seg.normStart + delta };
          }
        }
        // Fallback: if click is in same text node slightly outside trimmed range, clamp to paragraph
        for (const seg of p.segments) {
          if (seg.node === targetNode) {
            return { paraIndex: p.paraIndex, charOffset: seg.normStart };
          }
        }
      }
    }

    // 2. Element match (e.g. clicking padding/margin inside a <p>)
    const el = targetNode.nodeType === Node.ELEMENT_NODE ? targetNode : targetNode.parentElement;
    if (el) {
      for (const p of paragraphs) {
        const firstNode = p.segments[0]?.node;
        if (firstNode && el.contains(firstNode)) {
          return { paraIndex: p.paraIndex, charOffset: 0 };
        }
      }
    }
    return null;
  }

  function findParagraphMatchIndex(newParagraphs, targetPara, expectedIdx = -1) {
    if (!targetPara) return -1;
    // 1. Prefer live DOM TextNode reference match
    const targetNodes = new Set((targetPara.segments || []).map((s) => s.node).filter((n) => n?.isConnected));
    if (targetNodes.size > 0) {
      for (let i = newParagraphs.length - 1; i >= 0; i--) {
        for (const seg of newParagraphs[i].segments) {
          if (targetNodes.has(seg.node)) return i;
        }
      }
    }
    // 2. Fallback to exact normalized text match closest to expectedIdx
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < newParagraphs.length; i++) {
      if (newParagraphs[i].text === targetPara.text) {
        const dist = expectedIdx >= 0 ? Math.abs(i - expectedIdx) : newParagraphs.length - i;
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
    }
    return bestIdx;
  }

  /**
   * Re-scans the active container (or full body) to detect paragraphs appended
   * dynamically by infinite-scroll loaders without losing the current reading anchor.
   */
  function refreshExtraction(prevExtraction, anchorParaIndex = -1) {
    const prevParas = prevExtraction?.paragraphs || [];
    let nextExtraction;

    if (prevExtraction?.isFullBody) {
      nextExtraction = extractPage(true);
    } else if (prevExtraction?.root?.isConnected) {
      const paragraphs = collectParagraphsFromRoot(prevExtraction.root, true);
      nextExtraction =
        paragraphs.length > 0
          ? { root: prevExtraction.root, isFullBody: false, paragraphs }
          : extractPage(false);
    } else {
      nextExtraction = extractPage(false);
    }

    const newParas = nextExtraction.paragraphs;
    if (prevParas.length === 0) {
      return {
        extraction: nextExtraction,
        newlyAppendedStartIndex: newParas.length > 0 ? 0 : null,
      };
    }

    const prevLast = prevParas[prevParas.length - 1];
    const matchedLastIdx = findParagraphMatchIndex(newParas, prevLast, prevParas.length - 1);
    if (matchedLastIdx !== -1) {
      return {
        extraction: nextExtraction,
        newlyAppendedStartIndex: matchedLastIdx + 1 < newParas.length ? matchedLastIdx + 1 : null,
      };
    }

    // Virtualized feed fallback: top nodes were unmounted, anchor near end of previous batch
    if (newParas.length > prevParas.length && anchorParaIndex >= 0) {
      const anchorPara = prevParas.find((p) => p.paraIndex === anchorParaIndex) || prevParas[anchorParaIndex];
      const matchedAnchorIdx = findParagraphMatchIndex(newParas, anchorPara, anchorParaIndex);
      if (matchedAnchorIdx !== -1 && matchedAnchorIdx + 1 < newParas.length) {
        return {
          extraction: nextExtraction,
          newlyAppendedStartIndex: matchedAnchorIdx + 1,
        };
      }
    }

    return {
      extraction: nextExtraction,
      newlyAppendedStartIndex: null,
    };
  }

  function resolveClickToPosition(clientX, clientY, extraction) {
    const caret = getCaretNodeAndOffset(clientX, clientY);
    if (!caret) return null;

    let hit = mapNodeOffsetToParagraph(extraction.paragraphs, caret.node, caret.offset);
    if (hit) {
      return { ...hit, extraction, didReextract: false };
    }

    // Re-extract current scope first (catches newly appended infinite-scroll nodes)
    const refreshed = refreshExtraction(extraction).extraction;
    hit = mapNodeOffsetToParagraph(refreshed.paragraphs, caret.node, caret.offset);
    if (hit) {
      return { ...hit, extraction: refreshed, didReextract: true };
    }

    // Dynamic fallback: if user clicked readable text outside auto-detected main container, expand to body
    if (!refreshed.isFullBody) {
      const fullExtraction = extractPage(true);
      hit = mapNodeOffsetToParagraph(fullExtraction.paragraphs, caret.node, caret.offset);
      if (hit) {
        return { ...hit, extraction: fullExtraction, didReextract: true };
      }
    }
    return null;
  }

  function serializeParagraphs(paragraphs) {
    return paragraphs.map((p) => ({
      paraIndex: p.paraIndex,
      text: p.text,
      isHeading: p.isHeading,
    }));
  }

  ns.extractor = {
    extractPage,
    refreshExtraction,
    resolveClickToPosition,
    serializeParagraphs,
  };
})();
