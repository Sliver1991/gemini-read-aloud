(() => {
  const ns = (globalThis.__geminiReadAloud = globalThis.__geminiReadAloud || {});
  if (ns.toolbar) return;

  const HOST_ID = 'gemini-read-aloud-host';
  const SPEED_PRESETS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0];
  const VOICES = [
    { name: 'Zephyr', style: 'Bright' },
    { name: 'Puck', style: 'Upbeat' },
    { name: 'Charon', style: 'Informative' },
    { name: 'Kore', style: 'Firm' },
    { name: 'Fenrir', style: 'Excitable' },
    { name: 'Leda', style: 'Youthful' },
    { name: 'Orus', style: 'Firm' },
    { name: 'Aoede', style: 'Breezy' },
    { name: 'Callirrhoe', style: 'Easy-going' },
    { name: 'Autonoe', style: 'Bright' },
    { name: 'Enceladus', style: 'Breathy' },
    { name: 'Iapetus', style: 'Clear' },
    { name: 'Umbriel', style: 'Easy-going' },
    { name: 'Algieba', style: 'Smooth' },
    { name: 'Despina', style: 'Smooth' },
    { name: 'Erinome', style: 'Clear' },
    { name: 'Algenib', style: 'Gravelly' },
    { name: 'Rasalgethi', style: 'Informative' },
    { name: 'Laomedeia', style: 'Upbeat' },
    { name: 'Achernar', style: 'Soft' },
    { name: 'Alnilam', style: 'Firm' },
    { name: 'Schedar', style: 'Even' },
    { name: 'Gacrux', style: 'Mature' },
    { name: 'Pulcherrima', style: 'Forward' },
    { name: 'Achird', style: 'Friendly' },
    { name: 'Zubenelgenubi', style: 'Casual' },
    { name: 'Vindemiatrix', style: 'Gentle' },
    { name: 'Sadachbia', style: 'Lively' },
    { name: 'Sadaltager', style: 'Knowledgeable' },
    { name: 'Sulafat', style: 'Warm' },
  ];

  const ICONS = {
    prev: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M6 6h2v12H6zm3.5 6 8.5 6V6z"/></svg>',
    restart: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
    play: '<svg viewBox="0 0 24 24" width="19" height="19" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>',
    pause: '<svg viewBox="0 0 24 24" width="19" height="19" fill="currentColor"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>',
    stop: '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>',
    next: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M16 6h2v12h-2zM6 18l8.5-6L6 6z"/></svg>',
    close: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
    chevron: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
    wave: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4"/></svg>',
  };

  let host = null;
  let shadow = null;
  let els = {};
  let callbacks = {};
  let openMenu = null; // 'speed' | 'voice' | null
  let currentSpeed = 1.0;
  let currentVoice = 'Kore';
  let currentAutoScroll = true;
  let currentInfiniteScroll = false;

  function formatSpeed(s) {
    const num = Number(s) || 1.0;
    return Number.isInteger(num) ? `${num}.0x` : `${Number(num.toFixed(2))}x`;
  }

  function closeMenus() {
    openMenu = null;
    if (els.speedMenu) els.speedMenu.hidden = true;
    if (els.voiceMenu) els.voiceMenu.hidden = true;
    if (els.speedBtn) els.speedBtn.setAttribute('aria-expanded', 'false');
    if (els.voiceBtn) els.voiceBtn.setAttribute('aria-expanded', 'false');
  }

  function toggleMenu(name) {
    const wasOpen = openMenu === name;
    closeMenus();
    if (wasOpen) return;
    openMenu = name;
    if (name === 'speed') {
      els.speedMenu.hidden = false;
      els.speedBtn.setAttribute('aria-expanded', 'true');
    } else if (name === 'voice') {
      els.voiceMenu.hidden = false;
      els.voiceBtn.setAttribute('aria-expanded', 'true');
    }
  }

  function mount(cbs) {
    callbacks = cbs || {};
    if (host?.isConnected) return host;

    host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('aria-label', 'Gemini Read Aloud Toolbar');
    shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
        position: fixed;
        top: 0;
        left: 0;
        right: 0;
        z-index: 2147483647;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
        color-scheme: light dark;
      }
      * {
        box-sizing: border-box;
      }
      .bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        height: 48px;
        padding: 0 14px;
        background: rgba(248, 250, 252, 0.94);
        backdrop-filter: blur(14px);
        -webkit-backdrop-filter: blur(14px);
        border-bottom: 1px solid rgba(15, 23, 42, 0.12);
        box-shadow: 0 2px 12px rgba(15, 23, 42, 0.08);
        color: #0f172a;
        font-size: 13px;
        gap: 10px;
      }
      @media (prefers-color-scheme: dark) {
        .bar {
          background: rgba(24, 24, 27, 0.94);
          border-bottom-color: rgba(255, 255, 255, 0.12);
          box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45);
          color: #f4f4f5;
        }
      }
      .group {
        display: flex;
        align-items: center;
        gap: 4px;
        min-width: 0;
      }
      .brand {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        color: #4f46e5;
        font-weight: 600;
        white-space: nowrap;
        margin-right: 4px;
      }
      @media (prefers-color-scheme: dark) {
        .brand { color: #818cf8; }
      }
      .pill {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 3px 9px;
        border-radius: 999px;
        font-size: 11.5px;
        font-weight: 500;
        background: rgba(79, 70, 229, 0.1);
        color: #3730a3;
        white-space: nowrap;
        max-width: 240px;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      @media (prefers-color-scheme: dark) {
        .pill {
          background: rgba(129, 140, 248, 0.18);
          color: #c7d2fe;
        }
      }
      .pill.cached {
        background: rgba(16, 185, 129, 0.14);
        color: #065f46;
      }
      @media (prefers-color-scheme: dark) {
        .pill.cached { color: #6ee7b7; }
      }
      .pill.paid {
        background: rgba(245, 158, 11, 0.18);
        color: #92400e;
      }
      @media (prefers-color-scheme: dark) {
        .pill.paid { color: #fcd34d; }
      }
      .pill.error {
        background: rgba(239, 68, 68, 0.16);
        color: #991b1b;
        cursor: pointer;
      }
      @media (prefers-color-scheme: dark) {
        .pill.error { color: #fca5a5; }
      }
      button {
        all: unset;
        box-sizing: border-box;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        height: 32px;
        min-width: 32px;
        padding: 0 7px;
        border-radius: 7px;
        cursor: pointer;
        color: inherit;
        transition: background 0.12s ease, transform 0.08s ease;
        user-select: none;
        white-space: nowrap;
      }
      button:hover {
        background: rgba(15, 23, 42, 0.08);
      }
      @media (prefers-color-scheme: dark) {
        button:hover {
          background: rgba(255, 255, 255, 0.11);
        }
      }
      button:active {
        transform: scale(0.95);
      }
      button.primary {
        background: #4f46e5;
        color: #fff;
        min-width: 36px;
        height: 34px;
        border-radius: 999px;
        padding: 0 10px;
      }
      button.primary:hover {
        background: #4338ca;
      }
      button.dropdown-btn {
        border: 1px solid rgba(15, 23, 42, 0.14);
        padding: 0 9px;
        font-size: 12.5px;
        font-weight: 500;
        height: 30px;
      }
      @media (prefers-color-scheme: dark) {
        button.dropdown-btn {
          border-color: rgba(255, 255, 255, 0.16);
        }
      }
      .spinner {
        width: 15px;
        height: 15px;
        border: 2px solid rgba(255, 255, 255, 0.35);
        border-top-color: #fff;
        border-radius: 50%;
        animation: spin 0.7s linear infinite;
      }
      @keyframes spin {
        to { transform: rotate(360deg); }
      }
      .menu-anchor {
        position: relative;
      }
      .menu {
        position: absolute;
        top: 38px;
        right: 0;
        min-width: 210px;
        padding: 10px;
        border-radius: 10px;
        background: #ffffff;
        color: #0f172a;
        border: 1px solid rgba(15, 23, 42, 0.14);
        box-shadow: 0 12px 30px rgba(15, 23, 42, 0.18);
        z-index: 2147483647;
      }
      @media (prefers-color-scheme: dark) {
        .menu {
          background: #1f2024;
          color: #f4f4f5;
          border-color: rgba(255, 255, 255, 0.15);
          box-shadow: 0 14px 36px rgba(0, 0, 0, 0.6);
        }
      }
      .menu[hidden] {
        display: none;
      }
      .menu-title {
        font-size: 11px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        opacity: 0.65;
        margin-bottom: 8px;
        display: flex;
        justify-content: space-between;
      }
      .speed-slider {
        width: 100%;
        accent-color: #4f46e5;
        margin: 2px 0 10px;
        cursor: pointer;
      }
      .preset-grid {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 4px;
      }
      .preset-btn {
        height: 27px;
        font-size: 12px;
        border-radius: 6px;
        border: 1px solid rgba(15, 23, 42, 0.1);
      }
      @media (prefers-color-scheme: dark) {
        .preset-btn { border-color: rgba(255, 255, 255, 0.12); }
      }
      .preset-btn.active {
        background: #4f46e5;
        color: #fff;
        border-color: transparent;
      }
      .voice-list {
        max-height: 240px;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        gap: 2px;
        margin-bottom: 8px;
        padding-right: 2px;
      }
      .voice-item {
        justify-content: space-between;
        height: 28px;
        padding: 0 8px;
        font-size: 12.5px;
        border-radius: 6px;
        width: 100%;
      }
      .voice-item.active {
        background: rgba(79, 70, 229, 0.15);
        color: #3730a3;
        font-weight: 600;
      }
      @media (prefers-color-scheme: dark) {
        .voice-item.active {
          background: rgba(129, 140, 248, 0.22);
          color: #e0e7ff;
        }
      }
      .voice-style {
        font-size: 11px;
        opacity: 0.65;
        font-weight: 400;
      }
      .option-row {
        display: flex;
        align-items: center;
        gap: 8px;
        padding-top: 8px;
        border-top: 1px solid rgba(15, 23, 42, 0.1);
        font-size: 12.5px;
        cursor: pointer;
        user-select: none;
      }
      @media (prefers-color-scheme: dark) {
        .option-row { border-top-color: rgba(255, 255, 255, 0.12); }
      }
      .option-row input {
        accent-color: #4f46e5;
        cursor: pointer;
      }
      .divider {
        width: 1px;
        height: 20px;
        background: rgba(15, 23, 42, 0.12);
        margin: 0 4px;
      }
      @media (prefers-color-scheme: dark) {
        .divider { background: rgba(255, 255, 255, 0.14); }
      }
      @media (max-width: 680px) {
        .brand-text { display: none; }
        .pill { max-width: 130px; }
      }
    `;

    const bar = document.createElement('div');
    bar.className = 'bar';
    bar.innerHTML = `
      <div class="group">
        <span class="brand" title="Gemini Read Aloud">${ICONS.wave}<span class="brand-text">Read Aloud</span></span>
        <span class="pill" data-el="statusPill">Ready</span>
      </div>
      <div class="group">
        <button data-el="prevBtn" title="Previous paragraph (Alt+Left)" aria-label="Previous paragraph">${ICONS.prev}</button>
        <button data-el="restartBtn" title="Restart paragraph (Alt+R)" aria-label="Restart paragraph">${ICONS.restart}</button>
        <button class="primary" data-el="playPauseBtn" title="Play / Pause" aria-label="Play">${ICONS.play}</button>
        <button data-el="stopBtn" title="Stop" aria-label="Stop">${ICONS.stop}</button>
        <button data-el="nextBtn" title="Next paragraph (Alt+Right)" aria-label="Next paragraph">${ICONS.next}</button>
      </div>
      <div class="group">
        <div class="menu-anchor">
          <button class="dropdown-btn" data-el="speedBtn" aria-expanded="false" title="Playback speed">
            <span data-el="speedLabel">1.0x</span>${ICONS.chevron}
          </button>
          <div class="menu" data-el="speedMenu" hidden>
            <div class="menu-title"><span>Speed</span><span data-el="speedMenuVal">1.0x</span></div>
            <input class="speed-slider" data-el="speedSlider" type="range" min="0.5" max="3.0" step="0.05" value="1.0" />
            <div class="preset-grid" data-el="speedPresets"></div>
          </div>
        </div>
        <div class="menu-anchor">
          <button class="dropdown-btn" data-el="voiceBtn" aria-expanded="false" title="Voice & Options">
            <span data-el="voiceLabel">Kore</span>${ICONS.chevron}
          </button>
          <div class="menu" data-el="voiceMenu" hidden style="min-width: 230px;">
            <div class="menu-title"><span>Gemini Voice</span><span>30 voices</span></div>
            <div class="voice-list" data-el="voiceList"></div>
            <label class="option-row">
              <input type="checkbox" data-el="autoScrollToggle" checked />
              <span>Auto-scroll with reading</span>
            </label>
            <label class="option-row">
              <input type="checkbox" data-el="infiniteScrollToggle" />
              <span>Auto-continue on infinite scroll</span>
            </label>
          </div>
        </div>
        <span class="divider"></span>
        <button data-el="closeBtn" title="Close Read Aloud (Esc)" aria-label="Close">${ICONS.close}</button>
      </div>
    `;

    shadow.appendChild(style);
    shadow.appendChild(bar);
    document.documentElement.appendChild(host);

    for (const node of shadow.querySelectorAll('[data-el]')) {
      els[node.dataset.el] = node;
    }

    // Build speed preset buttons
    for (const preset of SPEED_PRESETS) {
      const btn = document.createElement('button');
      btn.className = 'preset-btn';
      btn.textContent = formatSpeed(preset);
      btn.dataset.speed = String(preset);
      btn.addEventListener('click', () => {
        setSpeed(preset);
        callbacks.onSpeedChange?.(preset);
      });
      els.speedPresets.appendChild(btn);
    }

    // Build voice list items
    for (const v of VOICES) {
      const btn = document.createElement('button');
      btn.className = 'voice-item';
      btn.dataset.voice = v.name;
      btn.innerHTML = `<span>${v.name}</span><span class="voice-style">${v.style}</span>`;
      btn.addEventListener('click', () => {
        setVoice(v.name);
        closeMenus();
        callbacks.onVoiceChange?.(v.name);
      });
      els.voiceList.appendChild(btn);
    }

    // Wire events
    els.prevBtn.addEventListener('click', () => callbacks.onPrev?.());
    els.restartBtn.addEventListener('click', () => callbacks.onRestart?.());
    els.playPauseBtn.addEventListener('click', () => callbacks.onPlayPause?.());
    els.stopBtn.addEventListener('click', () => callbacks.onStop?.());
    els.nextBtn.addEventListener('click', () => callbacks.onNext?.());
    els.closeBtn.addEventListener('click', () => callbacks.onClose?.());
    els.speedBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleMenu('speed');
    });
    els.voiceBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleMenu('voice');
    });
    els.speedSlider.addEventListener('input', () => {
      const val = Number(els.speedSlider.value);
      setSpeed(val);
      callbacks.onSpeedChange?.(val);
    });
    els.autoScrollToggle.addEventListener('change', () => {
      currentAutoScroll = els.autoScrollToggle.checked;
      callbacks.onAutoScrollChange?.(currentAutoScroll);
    });
    els.infiniteScrollToggle.addEventListener('change', () => {
      currentInfiniteScroll = els.infiniteScrollToggle.checked;
      callbacks.onInfiniteScrollChange?.(currentInfiniteScroll);
    });
    els.statusPill.addEventListener('click', () => {
      if (els.statusPill.classList.contains('error')) {
        alert(`Gemini Read Aloud:\n\n${els.statusPill.title || els.statusPill.textContent}`);
      }
    });

    // Close menus when clicking outside shadow host
    document.addEventListener('click', onDocumentClick, { passive: true });
    shadow.addEventListener('click', (e) => {
      if (!e.target.closest('.menu-anchor')) closeMenus();
    });

    return host;
  }

  function onDocumentClick(e) {
    if (!host || !openMenu) return;
    if (e.target === host) return;
    closeMenus();
  }

  function unmount() {
    closeMenus();
    document.removeEventListener('click', onDocumentClick);
    if (host) {
      host.remove();
      host = null;
      shadow = null;
      els = {};
    }
  }

  function setStatus(status) {
    if (!els.playPauseBtn) return;
    if (status === 'loading') {
      els.playPauseBtn.innerHTML = '<span class="spinner"></span>';
      els.playPauseBtn.setAttribute('aria-label', 'Loading');
      els.playPauseBtn.title = 'Buffering audio…';
    } else if (status === 'playing') {
      els.playPauseBtn.innerHTML = ICONS.pause;
      els.playPauseBtn.setAttribute('aria-label', 'Pause');
      els.playPauseBtn.title = 'Pause';
    } else {
      els.playPauseBtn.innerHTML = ICONS.play;
      els.playPauseBtn.setAttribute('aria-label', 'Play');
      els.playPauseBtn.title = 'Play';
    }
  }

  function setPill(text, kind = 'default', title = '') {
    if (!els.statusPill) return;
    els.statusPill.textContent = text;
    els.statusPill.className = `pill${kind !== 'default' ? ` ${kind}` : ''}`;
    els.statusPill.title = title || text;
  }

  function setSpeed(speed) {
    currentSpeed = Math.max(0.5, Math.min(3.0, Number(speed) || 1.0));
    if (!els.speedLabel) return;
    const label = formatSpeed(currentSpeed);
    els.speedLabel.textContent = label;
    els.speedMenuVal.textContent = label;
    els.speedSlider.value = String(currentSpeed);
    for (const btn of els.speedPresets.querySelectorAll('.preset-btn')) {
      btn.classList.toggle('active', Math.abs(Number(btn.dataset.speed) - currentSpeed) < 0.01);
    }
  }

  function setVoice(voiceName) {
    currentVoice = voiceName || 'Kore';
    if (!els.voiceLabel) return;
    els.voiceLabel.textContent = currentVoice;
    for (const btn of els.voiceList.querySelectorAll('.voice-item')) {
      btn.classList.toggle('active', btn.dataset.voice === currentVoice);
    }
  }

  function setAutoScroll(enabled) {
    currentAutoScroll = Boolean(enabled);
    if (els.autoScrollToggle) els.autoScrollToggle.checked = currentAutoScroll;
  }

  function setContinueInfiniteScroll(enabled) {
    currentInfiniteScroll = Boolean(enabled);
    if (els.infiniteScrollToggle) els.infiniteScrollToggle.checked = currentInfiniteScroll;
  }

  ns.toolbar = {
    HOST_ID,
    mount,
    unmount,
    isMounted: () => Boolean(host?.isConnected),
    setStatus,
    setPill,
    setSpeed,
    setVoice,
    setAutoScroll,
    setContinueInfiniteScroll,
    closeMenus,
  };
})();
