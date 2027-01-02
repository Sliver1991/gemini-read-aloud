# Gemini Read Aloud

A zero-build **Manifest V3 Chrome extension** recreating Microsoft Edge's **Read Aloud** experience using **Google Gemini 3.8 TTS** (`gemini-3.8-flash-lite-tts` & `gemini-3.8-flash-tts`).

Designed specifically to **stretch free daily requests (RPD) as far as possible** and **minimize paid API costs**.

---

## Key Features

- **3-Tier Free-First Cascade**
  1. **Free Tier** → `gemini-3.8-flash-lite-tts` (10 RPD, 3 RPM)
  2. **Free Tier** → `gemini-3.8-flash-tts` (10 RPD, 3 RPM)
  3. **Paid Tier Fallback** → `gemini-3.8-flash-lite-tts` (optional, explicit toggle + amber `Paid` badge)
  - Automatically resets daily counters at **midnight Pacific Time** (`America/Los_Angeles`).
  - Distinguishes transient **RPM/TPM 429s** (waits & retries once) from **RPD exhaustion** (cascades immediately to the next tier).
- **Whole-Chapter Batching & Streaming (~1 RPD per chapter)**
  - Packs up to **~1,150 words / ~7,200 characters** per request—comfortably under Gemini's 8,192 input token and 16,384 output token (~10.9 min) limits.
  - Streams audio via `:streamGenerateContent?alt=sse` (dynamically handling `audio/l16` raw PCM or `audio/wav`), slicing at natural silences into double-buffered `<audio>` elements so playback starts quickly with native pitch preservation.
- **Persistent Model-Agnostic Cache (IndexedDB)**
  - Cache key is `SHA-256(normalizedText + voiceName)` — **omits model name**, so switching between Free Lite, Free Flash, and Paid Lite reuses cached chapters. Configurable LRU size cap (150 MB default) and optional time-based expiration (in hours) in the popup.
  - Pausing, resuming, changing speed, skipping paragraphs, and clicking anywhere inside the loaded chapter cost **0 extra API requests**.
  - Survives Chrome MV3's 30-second offscreen teardown on silence seamlessly.
- **Edge-Style Top Bar (Shadow DOM)**
  - Previous paragraph, Restart paragraph, Play/Pause, Stop, Next paragraph
  - **Speed dropdown** (`0.5x`–`3.0x` presets + fine slider, instant client-side `playbackRate` with `preservesPitch = true`)
  - **Voice selector** (all 30 Gemini prebuilt voices + Auto-scroll toggle)
  - Live tier/quota/cache status pill & light/dark adaptation
- **Click-to-Jump, Highlighting & Auto-Scroll**
  - **Playing:** Single left-click on plain text jumps immediately and keeps playing (links/buttons behave normally).
  - **Paused/Stopped:** `Alt + Click` on any readable text (including inside `<a>` links) moves the highlight & cursor **without auto-starting**.
  - Zero-DOM-mutation highlighting via Chrome's **`CSS.highlights` API** (soft paragraph tint + vivid active visual-line highlight) driven by a local **24 kHz PCM silence-boundary DP aligner**.
  - Polite smooth auto-scroll that pauses for 6 seconds when you manually scroll.
- **Hardware Media Keys (`Media Session API`)**
  - Play, Pause, Stop, Previous Paragraph, and Next Paragraph respond to keyboard media keys.
- **Conservative Prefetching**
  - At 80% progress of a multi-batch page, prefetches the next batch **on Free Tier only** by default (never auto-prefetches on Paid Tier unless opted in).
- **Infinite-Load & SPA Support**
  - Re-scans newly appended DOM content on click / `Alt+Click` misses and at batch end.
  - Defaults to an RPD-safe `"More loaded • press Play"` prompt (with an optional **Auto-continue on infinite scroll** toggle in the Voice menu and popup).
  - Keeps reading uninterrupted across SPA `history.pushState` URL changes, stopping cleanly only on real page unloads/navigations.

---

## Installation (Load Unpacked)

1. Clone or download this repository.
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select the project root folder (`Read Aloud`).
5. Click the extension icon → paste your **Free Tier API key** from [Google AI Studio](https://aistudio.google.com/apikey) (and optionally a **Paid Tier API key** from a billing-enabled project for fallback).

---

## Controls & Shortcuts

| Action | Control |
| --- | --- |
| Toggle Read Aloud bar on current tab | `Ctrl+Shift+U` (`Cmd+Shift+U` on Mac) or popup button |
| Jump & continue playing | Single-click plain text while playing |
| Move cursor without auto-starting | `Alt + Click` any readable text (including links) |
| Previous / Next paragraph | `Alt+←` / `Alt+→` or hardware Media Prev/Next |
| Restart current paragraph | `Alt+R` |
| Play / Pause / Stop | Toolbar buttons or hardware Media keys |
| Close bar | `Esc` or `✕` button |

---

## Architecture

```text
src/
├── shared/          # Pure ES modules (unit-tested in Node)
│   ├── constants.js       # Models, 30 voices, message types, 2026/2027 pricing
│   ├── text-weights.js    # Sentence splitter & spoken-duration weighting
│   ├── chunker.js         # Forward paragraph batcher & SHA-256 hash
│   ├── wav-utils.js       # Dynamic MIME parser, RIFF WAV builder, RMS silence scanner
│   ├── audio-aligner.js   # Monotonic DP (Viterbi) silence-boundary aligner
│   └── quota-manager.js   # 3-tier cascade, PT midnight reset, error classifier, cost math
├── background/
│   └── background.js      # MV3 service worker: injection, storage, offscreen lifecycle
├── offscreen/
│   ├── cache.js           # IndexedDB LRU cache (150 MB default)
│   ├── gemini-tts.js      # v1beta SSE streaming client + unary & 3-tier fallback
│   ├── audio-player.js    # Double-buffered streaming -> full-WAV player + Media Session
│   └── offscreen.js       # Offscreen orchestrator
├── content/
│   ├── extractor.js       # Smart main-content extractor + DOM TextNode offset map
│   ├── highlighter.js     # CSS.highlights paragraph & line tracker + polite auto-scroll
│   ├── toolbar.js         # Edge-style Shadow DOM fixed top bar
│   └── content.js         # Click / Alt+Click jumping, shortcuts, state sync
└── popup/
    ├── popup.html / .css / .js
```

---

## Running Unit Tests

Requires Node.js 20+ (uses built-in `node --test`, zero npm dependencies):

```bash
npm test
```

Tests cover sentence splitting & batch chunking, dynamic MIME/WAV header round-tripping, RMS silence detection, DP drift alignment accuracy, Pacific Time midnight resets, 3-tier fallback cascading, RPM/RPD error classification, 2026/2027 paid cost math, and free-only prefetch guards.

---

## Cost Reference (`gemini-3.8-flash-lite-tts` Paid Fallback)

Audio output is billed at **25 tokens/second**. Client-side speed (`playbackRate`) does not increase API cost.

| ~1,200-word chapter (~8 min audio) | Through Dec 31, 2026 | Starting Jan 1, 2027 |
| --- | --- | --- |
| Text input (~1,600 tokens) | ~$0.0008 | ~$0.0016 |
| Audio output (~12,000 tokens) | ~$0.0720 | ~$0.1440 |
| **Total (only after 20 free RPD used)** | **~$0.073** | **~$0.146** |

> **Privacy note:** On the Gemini API Free Tier, prompts/text may be used by Google to improve products (outside EEA/CH/UK). Use Paid Tier or avoid reading sensitive private documents on the free key.

## License

MIT © 2026 Sliver1991
