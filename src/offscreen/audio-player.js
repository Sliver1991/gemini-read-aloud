/**
 * Dual-mode pitch-preserving HTMLAudioElement player with Media Session API support.
 *
 * 1. Streaming mode: Plays silence-cut WAV segments back-to-back via double-buffered
 *    <audio> elements (audioA / audioB) with native preservesPitch = true.
 * 2. Full-WAV mode: Uses a single <audio> element backed by the complete WAV Blob URL
 *    for instant, gapless seeking across an entire cached chapter.
 */
export class AudioPlayer {
  constructor({ onTimeUpdate, onStateChange, onEnded, onMediaAction }) {
    this.onTimeUpdate = onTimeUpdate || (() => {});
    this.onStateChange = onStateChange || (() => {});
    this.onEnded = onEnded || (() => {});
    this.onMediaAction = onMediaAction || (() => {});

    this.speed = 1.0;
    this.mode = 'idle'; // 'idle' | 'streaming' | 'full'
    this.state = 'idle'; // 'idle' | 'loading' | 'playing' | 'paused'

    // Double-buffered elements for streaming playback
    this.elA = this._createAudioEl('A');
    this.elB = this._createAudioEl('B');
    this.activeEl = this.elA;
    this.nextEl = this.elB;

    // Streaming queue state
    this.segmentQueue = []; // { url, durationSec, startSec }
    this.currentSegment = null;
    this.nextSegment = null;
    this.streamEnded = false;
    this.pendingFullUpgrade = null; // { url, durationSec }
    this.fullUrl = null;
    this.totalDurationSec = 0;
    this.lastKnownTimeSec = 0;
    this.waitingForNextSegment = false;

    this._tickTimer = null;
    this._setupMediaSession();
  }

  _applySpeed(el) {
    el.defaultPlaybackRate = this.speed;
    el.playbackRate = this.speed;
    el.preservesPitch = true;
    el.webkitPreservesPitch = true;
  }

  _createAudioEl(tag) {
    const el = new Audio();
    el.preload = 'auto';
    this._applySpeed(el);
    el.dataset.slot = tag;

    el.addEventListener('loadedmetadata', () => {
      this._applySpeed(el);
    });

    el.addEventListener('play', () => {
      this._applySpeed(el);
    });

    el.addEventListener('ended', () => {
      if (el !== this.activeEl) return;
      this._handleActiveEnded();
    });

    el.addEventListener('error', (e) => {
      if (el !== this.activeEl) return;
      console.warn('[GeminiReadAloud] Audio element error:', e);
    });

    return el;
  }

  _setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const safeSet = (action, handler) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // Unsupported action in this Chromium build
      }
    };
    safeSet('play', () => this.onMediaAction('play'));
    safeSet('pause', () => this.onMediaAction('pause'));
    safeSet('stop', () => this.onMediaAction('stop'));
    safeSet('previoustrack', () => this.onMediaAction('previoustrack'));
    safeSet('nexttrack', () => this.onMediaAction('nexttrack'));
  }

  setMetadata({ title, artist, album } = {}) {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    try {
      const iconUrl = chrome?.runtime?.getURL ? chrome.runtime.getURL('icons/icon128.png') : '';
      navigator.mediaSession.metadata = new MediaMetadata({
        title: title || 'Gemini Read Aloud',
        artist: artist || 'Gemini 3.8 TTS',
        album: album || 'Webpage',
        artwork: iconUrl ? [{ src: iconUrl, sizes: '128x128', type: 'image/png' }] : [],
      });
    } catch {
      // Ignore metadata failures in restricted contexts
    }
  }

  _setPlaybackState(newState) {
    this.state = newState;
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState =
        newState === 'playing' ? 'playing' : newState === 'paused' ? 'paused' : 'none';
    }
    this.onStateChange(newState);

    if (newState === 'playing') {
      this._startTicker();
    } else {
      this._stopTicker();
    }
  }

  _startTicker() {
    this._stopTicker();
    this._tickTimer = setInterval(() => {
      if (this.state === 'playing') {
        const t = this.getCurrentTime();
        this.lastKnownTimeSec = t;
        this.onTimeUpdate(t);
      }
    }, 66); // ~15 Hz
  }

  _stopTicker() {
    if (this._tickTimer) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
  }

  setSpeed(speed) {
    const clamped = Math.max(0.5, Math.min(3.0, Number(speed) || 1.0));
    this.speed = clamped;
    this._applySpeed(this.elA);
    this._applySpeed(this.elB);
  }

  getCurrentTime() {
    if (this.mode === 'full') {
      return this.activeEl.currentTime || this.lastKnownTimeSec || 0;
    }
    if (this.mode === 'streaming' && this.currentSegment) {
      return this.currentSegment.startSec + (this.activeEl.currentTime || 0);
    }
    return this.lastKnownTimeSec || 0;
  }

  _revokeAllUrls() {
    if (this.currentSegment?.url) URL.revokeObjectURL(this.currentSegment.url);
    if (this.nextSegment?.url) URL.revokeObjectURL(this.nextSegment.url);
    for (const seg of this.segmentQueue) {
      if (seg.url) URL.revokeObjectURL(seg.url);
    }
    if (this.pendingFullUpgrade?.url && this.pendingFullUpgrade.url !== this.fullUrl) {
      URL.revokeObjectURL(this.pendingFullUpgrade.url);
    }
    if (this.fullUrl) URL.revokeObjectURL(this.fullUrl);
    this.currentSegment = null;
    this.nextSegment = null;
    this.segmentQueue = [];
    this.pendingFullUpgrade = null;
    this.fullUrl = null;
  }

  stop({ silent = false } = {}) {
    this._stopTicker();
    this.elA.pause();
    this.elB.pause();
    this.elA.removeAttribute('src');
    this.elB.removeAttribute('src');
    this.elA.load();
    this.elB.load();
    this._revokeAllUrls();
    this.mode = 'idle';
    this.streamEnded = false;
    this.waitingForNextSegment = false;
    this.totalDurationSec = 0;
    this.lastKnownTimeSec = 0;
    if (!silent) {
      this._setPlaybackState('idle');
    } else {
      this.state = 'idle';
    }
  }

  /**
   * Starts playback from a complete WAV Blob (cache hit or reloaded session).
   */
  async loadFullWav(wavBlob, { startSec = 0, durationSec = 0, autoStart = true } = {}) {
    this.stop({ silent: true });
    this.mode = 'full';
    this.fullUrl = URL.createObjectURL(wavBlob);
    this.totalDurationSec = durationSec;
    this.lastKnownTimeSec = Math.max(0, startSec);

    const el = this.activeEl;
    this._applySpeed(el);

    const safeSeek = await this._loadAndSeek(el, this.fullUrl, startSec);
    if (durationSec <= 0 && Number.isFinite(el.duration)) {
      this.totalDurationSec = el.duration;
    }
    this.lastKnownTimeSec = safeSeek;

    if (autoStart) {
      this._applySpeed(el);
      await el.play();
      this._setPlaybackState('playing');
    } else {
      this._setPlaybackState('paused');
    }
    this.onTimeUpdate(safeSeek);
  }

  /**
   * Initializes a new streaming playback session.
   */
  beginStreaming() {
    this.stop({ silent: true });
    this.mode = 'streaming';
    this.streamEnded = false;
    this.waitingForNextSegment = true;
    this._setPlaybackState('loading');
  }

  /**
   * Seeks directly inside already-downloaded PCM during live SSE streaming without aborting
   * the stream or spending an extra API request.
   */
  async seekStreamingToSlice(wavBlob, sliceStartSec, sliceDurSec, { autoStart = true } = {}) {
    // Tear down old streaming segments only (keep mode='streaming' and streamEnded untouched!)
    if (this.currentSegment?.url) URL.revokeObjectURL(this.currentSegment.url);
    if (this.nextSegment?.url) URL.revokeObjectURL(this.nextSegment.url);
    for (const seg of this.segmentQueue) {
      if (seg.url) URL.revokeObjectURL(seg.url);
    }
    this.currentSegment = null;
    this.nextSegment = null;
    this.segmentQueue = [];
    this.waitingForNextSegment = false;

    this.elA.pause();
    this.elB.pause();
    this.nextEl.removeAttribute('src');

    const url = URL.createObjectURL(wavBlob);
    this.currentSegment = { url, startSec: sliceStartSec, durationSec: sliceDurSec };
    this.lastKnownTimeSec = sliceStartSec;
    this.totalDurationSec = Math.max(this.totalDurationSec, sliceStartSec + sliceDurSec);

    const el = this.activeEl;
    this._applySpeed(el);
    await this._loadAndSeek(el, url, 0);

    if (autoStart) {
      this._applySpeed(el);
      await el.play();
      this._setPlaybackState('playing');
    } else {
      this._setPlaybackState('paused');
    }
    this.onTimeUpdate(sliceStartSec);
  }

  /**
   * Enqueues a silence-cut WAV segment Blob during live streaming.
   */
  enqueueSegment(wavBlob, durationSec, startSec) {
    if (this.mode !== 'streaming') return;
    // Drop stale segments that end before our current slice position after a mid-stream seek
    if (this.currentSegment && startSec + durationSec <= this.currentSegment.startSec + 0.05) {
      return;
    }
    const url = URL.createObjectURL(wavBlob);
    this.segmentQueue.push({ url, durationSec, startSec });
    this.totalDurationSec = Math.max(this.totalDurationSec, startSec + durationSec);

    if (this.waitingForNextSegment && (this.state === 'loading' || this.state === 'playing')) {
      this._playNextSegment();
    } else if (!this.nextSegment && this.currentSegment) {
      this._preloadNextSegment();
    }
  }

  /**
   * Called once SSE finishes and full WAV Blob is built + saved to IndexedDB.
   * Schedules a seamless upgrade to full-WAV mode on the next boundary (or immediately if paused/idle).
   */
  finishStreamingWithFullWav(wavBlob, durationSec) {
    this.streamEnded = true;
    this.totalDurationSec = durationSec;
    if (this.mode !== 'streaming') return;

    const url = URL.createObjectURL(wavBlob);
    this.pendingFullUpgrade = { url, durationSec };

    if (this.state === 'paused' || this.waitingForNextSegment) {
      this._performFullUpgrade(this.lastKnownTimeSec, this.state === 'playing' || this.waitingForNextSegment);
    }
  }

  /**
   * Called if stream ended with no pending full WAV upgrade.
   */
  markStreamEnded() {
    this.streamEnded = true;
    if (this.mode === 'streaming' && this.waitingForNextSegment && this.segmentQueue.length === 0) {
      this._setPlaybackState('idle');
      this.onEnded();
    }
  }

  _preloadNextSegment() {
    if (this.segmentQueue.length === 0 || this.nextSegment) return;
    const seg = this.segmentQueue.shift();
    this.nextSegment = seg;
    this._applySpeed(this.nextEl);
    this.nextEl.src = seg.url;
    this.nextEl.load();
    this._applySpeed(this.nextEl);
  }

  _playNextSegment() {
    if (!this.nextSegment && this.segmentQueue.length > 0) {
      this._preloadNextSegment();
    }
    if (!this.nextSegment) {
      if (this.pendingFullUpgrade) {
        this._performFullUpgrade(this.lastKnownTimeSec, true);
        return;
      }
      if (this.streamEnded) {
        this._setPlaybackState('idle');
        this.onEnded();
      } else {
        this.waitingForNextSegment = true;
        if (this.state !== 'paused') {
          this._setPlaybackState('loading');
        }
      }
      return;
    }

    // Swap active and next buffers
    const oldEl = this.activeEl;
    const oldSeg = this.currentSegment;
    this.activeEl = this.nextEl;
    this.nextEl = oldEl;
    this.currentSegment = this.nextSegment;
    this.nextSegment = null;
    this.waitingForNextSegment = false;

    if (oldSeg?.url) {
      URL.revokeObjectURL(oldSeg.url);
    }
    oldEl.pause();
    oldEl.removeAttribute('src');

    this._applySpeed(this.activeEl);
    this.activeEl.play().then(() => {
      if (this.state !== 'paused') {
        this._setPlaybackState('playing');
      }
    }).catch((err) => {
      console.warn('[GeminiReadAloud] Segment play rejected:', err);
    });

    // Begin preloading the following segment if already queued
    if (!this.pendingFullUpgrade) {
      this._preloadNextSegment();
    }
  }

  _handleActiveEnded() {
    if (this.mode === 'full') {
      this.lastKnownTimeSec = this.totalDurationSec;
      this._setPlaybackState('idle');
      this.onEnded();
      return;
    }

    if (this.mode === 'streaming') {
      const endedAt = this.currentSegment
        ? this.currentSegment.startSec + this.currentSegment.durationSec
        : this.lastKnownTimeSec;
      this.lastKnownTimeSec = endedAt;

      // Upgrade seamlessly to full WAV at segment boundary if ready!
      if (this.pendingFullUpgrade) {
        this._performFullUpgrade(endedAt, true);
        return;
      }

      this._playNextSegment();
    }
  }

  async _performFullUpgrade(resumeAtSec, autoPlay) {
    if (!this.pendingFullUpgrade) return;
    const { url, durationSec } = this.pendingFullUpgrade;
    this.pendingFullUpgrade = null;

    // Clean up streaming segment URLs
    if (this.currentSegment?.url) URL.revokeObjectURL(this.currentSegment.url);
    if (this.nextSegment?.url) URL.revokeObjectURL(this.nextSegment.url);
    for (const seg of this.segmentQueue) {
      if (seg.url) URL.revokeObjectURL(seg.url);
    }
    this.currentSegment = null;
    this.nextSegment = null;
    this.segmentQueue = [];
    this.waitingForNextSegment = false;

    this.elA.pause();
    this.elB.pause();
    if (this.fullUrl) URL.revokeObjectURL(this.fullUrl);
    this.fullUrl = url;
    this.mode = 'full';
    this.totalDurationSec = durationSec;

    const el = this.activeEl;
    this._applySpeed(el);
    const safeSeek = await this._loadAndSeek(el, url, resumeAtSec);
    this.lastKnownTimeSec = safeSeek;

    if (autoPlay && safeSeek < Math.max(0, durationSec - 0.08)) {
      this._applySpeed(el);
      await el.play().catch(() => {});
      this._setPlaybackState('playing');
    } else if (safeSeek >= Math.max(0, durationSec - 0.08)) {
      this._setPlaybackState('idle');
      this.onEnded();
    }
  }

  async pause() {
    if (this.mode === 'idle') return;
    this.lastKnownTimeSec = this.getCurrentTime();
    this.activeEl.pause();
    this._setPlaybackState('paused');
    if (this.mode === 'streaming' && this.pendingFullUpgrade) {
      await this._performFullUpgrade(this.lastKnownTimeSec, false);
    }
  }

  async resume() {
    if (this.mode === 'idle') return false;
    if (this.mode === 'streaming' && this.pendingFullUpgrade) {
      await this._performFullUpgrade(this.lastKnownTimeSec, true);
      return true;
    }
    if (this.mode === 'streaming' && this.waitingForNextSegment) {
      this._setPlaybackState('loading');
      return true;
    }
    this._applySpeed(this.activeEl);
    await this.activeEl.play();
    this._setPlaybackState('playing');
    return true;
  }

  async seek(targetSec, { autoStart = null } = {}) {
    const shouldPlay = autoStart === null ? this.state === 'playing' : autoStart;

    if (this.mode === 'streaming' && this.pendingFullUpgrade) {
      await this._performFullUpgrade(targetSec, shouldPlay);
      this.onTimeUpdate(targetSec);
      return true;
    }

    if (this.mode === 'full') {
      const dur = Number.isFinite(this.activeEl.duration) && this.activeEl.duration > 0
        ? this.activeEl.duration
        : this.totalDurationSec;
      const safeSeek = Math.max(0, Math.min(targetSec, Math.max(0, dur - 0.05)));
      await this._seekElement(this.activeEl, safeSeek);
      this.lastKnownTimeSec = safeSeek;
      if (shouldPlay) {
        this._applySpeed(this.activeEl);
        await this.activeEl.play();
        this._setPlaybackState('playing');
      } else {
        this.activeEl.pause();
        this._setPlaybackState('paused');
      }
      this.onTimeUpdate(safeSeek);
      return true;
    }

    // Cannot freely seek before full WAV finishes while streaming
    return false;
  }

  _seekElement(el, targetSec) {
    if (Math.abs((el.currentTime || 0) - targetSec) < 0.02) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        el.removeEventListener('seeked', finish);
        el.removeEventListener('error', finish);
        resolve();
      };
      const timer = setTimeout(finish, 400);
      el.addEventListener('seeked', finish, { once: true });
      el.addEventListener('error', finish, { once: true });
      try {
        el.currentTime = targetSec;
      } catch {
        finish();
      }
    });
  }

  /**
   * Always attaches listeners BEFORE assigning `el.src` so stale `readyState` from a prior
   * clip never causes Chrome to drop `currentTime = targetSec` and restart from 0:00.
   */
  async _loadAndSeek(el, url, targetSec = 0) {
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        el.removeEventListener('loadedmetadata', finish);
        el.removeEventListener('canplay', finish);
        el.removeEventListener('error', finish);
        resolve();
      };
      const timer = setTimeout(finish, 3000);
      el.addEventListener('loadedmetadata', finish, { once: true });
      el.addEventListener('canplay', finish, { once: true });
      el.addEventListener('error', finish, { once: true });
      el.src = url;
      el.load();
      this._applySpeed(el);
    });

    this._applySpeed(el);
    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : this.totalDurationSec;
    if (dur > 0 && this.totalDurationSec <= 0) {
      this.totalDurationSec = dur;
    }
    const safeSeek = Math.max(0, Math.min(targetSec, Math.max(0, dur - 0.05)));
    if (safeSeek > 0.01) {
      await this._seekElement(el, safeSeek);
    }
    return safeSeek;
  }
}
