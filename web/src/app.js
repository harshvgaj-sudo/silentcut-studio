/**
 * SilentCut Studio — Main Renderer / Web Studio Application
 * Dual-Mode Architecture:
 *   - Electron Desktop Pro (Zero-OOM FFmpeg streaming + NVENC/libx264 chunked export, NO ads)
 *   - Public Web Studio (100% client-side WebAudio DSP + continuous MediaRecorder/WAV export)
 */

import {
  DEFAULT_PARAMS,
  PRESETS,
  VISUAL_PEAKS_PER_SEC,
  DETECT_FRAMES_PER_SEC,
  formatThresholdDb,
  extractPeaksFromAudioBuffer,
  detectSegments,
  analyzeAudioThreshold,
  getKeptDuration,
  previewTimeToPlayTime,
  playTimeToPreviewTime,
} from './dsp/audio-engine.js';
import {
  formatSmpte,
  exportEdl,
  exportFcpxml,
  exportInBrowser,
} from './export/exporters.js';
import { TimelineView } from './timeline/timeline-view.js';
import { initAds } from './ads/ads-loader.js';

const isElectron = typeof window.api !== 'undefined';

if (isElectron) {
  document.documentElement.classList.add('is-desktop');
}

const state = {
  loadToken: 0,
  file: null,
  filePath: null,
  fileName: '',
  srcUrl: '',
  objectUrl: null,
  duration: 0,
  width: 0,
  height: 0,
  fps: 30,
  bitrate: 0,
  hasVideo: true,
  hasAudio: true,
  videoCodec: '',
  audioCodec: '',
  sampleRate: 48000,
  channels: 2,
  decodedAudioBuffer: null, // Browser mode AudioBuffer (for instant audio-only WAV export)

  // Perceptual sqrt peak arrays (both HPF-filtered and raw)
  visualPeaksFiltered: null,
  detectPeaksFiltered: null,
  visualPeaksRaw: null,
  detectPeaksRaw: null,
  visualPeaks: null,        // Active pointer (filtered or raw)
  detectPeaks: null,        // Active pointer (filtered or raw)
  visualRate: VISUAL_PEAKS_PER_SEC,
  detectRate: DETECT_FRAMES_PER_SEC,

  // Exact Filmora 15 Parameters
  volumeThreshold: DEFAULT_PARAMS.volumeThreshold,
  minimumDuration: DEFAULT_PARAMS.minimumDuration,
  softeningBuffer: DEFAULT_PARAMS.softeningBuffer,
  speechFilterEnabled: DEFAULT_PARAMS.speechFilterEnabled,
  activePreset: null,
  hasAnalyzed: false,
  paramsDirty: false,

  // Timeline state
  thumbs: [],
  segments: [],
  selectedSegmentIndex: -1,
  undoStack: [],
  redoStack: [],
  compactView: false,
  zoom: 1,
  currentTime: 0,
  playbackRate: 1,
  meterDisplayPct: 0,

  // Capabilities & Export
  capabilities: { ffmpegAvailable: true, nvencAvailable: true },
  lastOutputPath: null,
  browserExportAbort: false,
  dragCounter: 0,
  skipRampTimer: null,
};

// WebAudio preview GainNode (browser blob: URLs only to avoid Electron file:// CORS tainting)
let previewAudioCtx = null;
let previewGainNode = null;
let previewMediaAttached = false;

const el = {
  runtimeBadge: document.getElementById('runtime-badge'),
  fileInputWeb: document.getElementById('file-input-web'),
  btnOpen: document.getElementById('btn-open'),
  btnDropOpen: document.getElementById('btn-drop-open'),
  btnDetect: document.getElementById('btn-detect'),
  btnReset: document.getElementById('btn-reset'),
  btnExportEdl: document.getElementById('btn-export-edl'),
  btnExportFcpxml: document.getElementById('btn-export-fcpxml'),
  btnExport: document.getElementById('btn-export'),
  presetBtns: Array.from(document.querySelectorAll('[data-preset]')),
  btnAutoCalibrate: document.getElementById('btn-auto-calibrate'),
  thresholdRange: document.getElementById('threshold-range'),
  thresholdNum: document.getElementById('threshold-num'),
  thresholdDbHint: document.getElementById('threshold-db-hint'),
  durationRange: document.getElementById('duration-range'),
  durationNum: document.getElementById('duration-num'),
  bufferRange: document.getElementById('buffer-range'),
  bufferNum: document.getElementById('buffer-num'),
  chkSpeechFilter: document.getElementById('chk-speech-filter'),
  chkSkipSilence: document.getElementById('chk-skip-silence'),
  chkNvenc: document.getElementById('chk-nvenc'),
  nvencRow: document.getElementById('nvenc-row'),
  nvencHint: document.getElementById('nvenc-hint'),
  statOrig: document.getElementById('stat-orig'),
  statNew: document.getElementById('stat-new'),
  statSaved: document.getElementById('stat-saved'),
  dropZone: document.getElementById('drop-zone'),
  globalDropOverlay: document.getElementById('global-drop-overlay'),
  playerContainer: document.getElementById('player-container'),
  video: document.getElementById('video-player'),
  audioHero: document.getElementById('audio-hero'),
  audioHeroTitle: document.getElementById('audio-hero-title'),
  audioHeroMeta: document.getElementById('audio-hero-meta'),
  audioHeroState: document.getElementById('audio-hero-state'),
  audioHeroBars: document.getElementById('audio-hero-bars'),
  skipIndicator: document.getElementById('skip-indicator'),
  levelMeterFill: document.getElementById('level-meter-fill'),
  levelMeterThresh: document.getElementById('level-meter-thresh'),
  levelMeterDb: document.getElementById('level-meter-db'),
  btnPlay: document.getElementById('btn-play'),
  iconPlay: document.getElementById('icon-play'),
  iconPause: document.getElementById('icon-pause'),
  btnStop: document.getElementById('btn-stop'),
  btnPrevFrame: document.getElementById('btn-prev-frame'),
  btnNextFrame: document.getElementById('btn-next-frame'),
  playerSeek: document.getElementById('player-seek'),
  playbackRate: document.getElementById('playback-rate'),
  timeCurrent: document.getElementById('time-current'),
  timeTotal: document.getElementById('time-total'),
  btnUndo: document.getElementById('btn-undo'),
  btnRedo: document.getElementById('btn-redo'),
  btnSplit: document.getElementById('btn-split'),
  btnVisible: document.getElementById('btn-visible'),
  btnInvisible: document.getElementById('btn-invisible'),
  btnCompactView: document.getElementById('btn-compact-view'),
  timelineStatus: document.getElementById('timeline-status'),
  zoomRange: document.getElementById('zoom-range'),
  zoomLabel: document.getElementById('zoom-label'),
  btnZoomFit: document.getElementById('btn-zoom-fit'),
  timelineScroll: document.getElementById('timeline-scroll'),
  timelineSpacer: document.getElementById('timeline-spacer'),
  timelineSticky: document.getElementById('timeline-sticky'),
  rulerCanvas: document.getElementById('ruler-canvas'),
  waveformCanvas: document.getElementById('waveform-canvas'),
  timelineTooltip: document.getElementById('timeline-tooltip'),
  exportModal: document.getElementById('export-modal'),
  exportTitle: document.getElementById('export-title'),
  exportBar: document.getElementById('export-bar'),
  exportStatus: document.getElementById('export-status'),
  btnCancelExport: document.getElementById('btn-cancel-export'),
  btnShowFolder: document.getElementById('btn-show-folder'),
  btnCloseModal: document.getElementById('btn-close-modal'),
};

function fmtShort(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function syncActivePeakBuffers() {
  if (state.speechFilterEnabled) {
    state.visualPeaks = state.visualPeaksFiltered;
    state.detectPeaks = state.detectPeaksFiltered;
  } else {
    state.visualPeaks = state.visualPeaksRaw || state.visualPeaksFiltered;
    state.detectPeaks = state.detectPeaksRaw || state.detectPeaksFiltered;
  }
}

function updateDetectButtonVisual() {
  if (!state.detectPeaks || !state.duration) {
    el.btnDetect.disabled = true;
    el.btnDetect.textContent = 'Analyze';
    el.btnDetect.classList.remove('is-dirty');
    return;
  }
  el.btnDetect.disabled = false;
  el.btnDetect.textContent = state.hasAnalyzed ? 'Restart' : 'Analyze';
  el.btnDetect.classList.toggle('is-dirty', state.paramsDirty || !state.hasAnalyzed);
}

function updateThresholdVisuals() {
  el.thresholdDbHint.textContent = formatThresholdDb(state.volumeThreshold);
  if (el.levelMeterThresh) {
    el.levelMeterThresh.style.bottom = `${Math.max(0, Math.min(100, state.volumeThreshold))}%`;
  }
}

function setPresetHighlight(presetId) {
  state.activePreset = presetId;
  el.presetBtns.forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.preset === presetId);
  });
}

function syncInputsFromState() {
  el.thresholdRange.value = String(state.volumeThreshold);
  el.thresholdNum.value = String(state.volumeThreshold);
  el.durationRange.value = String(state.minimumDuration);
  el.durationNum.value = String(state.minimumDuration);
  el.bufferRange.value = String(state.softeningBuffer);
  el.bufferNum.value = String(state.softeningBuffer);
  el.chkSpeechFilter.checked = !!state.speechFilterEnabled;
  updateThresholdVisuals();
}

// Initialize runtime mode & Electron capabilities probe
async function initRuntime() {
  if (isElectron) {
    el.runtimeBadge.textContent = 'Desktop Pro';
    el.nvencRow.classList.remove('hidden');
    try {
      const caps = await window.api.checkCapabilities();
      state.capabilities = caps || { ffmpegAvailable: false, nvencAvailable: false };
      if (!state.capabilities.ffmpegAvailable) {
        el.runtimeBadge.textContent = 'Desktop (FFmpeg missing)';
        el.chkNvenc.checked = false;
        el.chkNvenc.disabled = true;
        if (el.nvencHint) el.nvencHint.textContent = 'Install FFmpeg on PATH';
      } else if (state.capabilities.nvencAvailable) {
        el.runtimeBadge.textContent = 'Desktop Pro · NVENC';
        el.chkNvenc.checked = true;
        el.chkNvenc.disabled = false;
        if (el.nvencHint) el.nvencHint.textContent = 'GPU ready';
      } else {
        el.runtimeBadge.textContent = 'Desktop Pro · CPU';
        el.chkNvenc.checked = false;
        el.chkNvenc.disabled = true;
        if (el.nvencHint) el.nvencHint.textContent = 'libx264 fallback';
      }
    } catch (_) {
      el.chkNvenc.checked = false;
    }
  } else {
    el.runtimeBadge.textContent = 'Web Studio';
    el.nvencRow.classList.add('hidden');
    initAds();
  }
}

// Initialize Viewport-Virtualized Timeline
let thresholdDragUndoPushed = false;
let seamTrimUndoPushed = false;

const timeline = new TimelineView(
  {
    scrollEl: el.timelineScroll,
    spacerEl: el.timelineSpacer,
    stickyEl: el.timelineSticky,
    rulerCanvas: el.rulerCanvas,
    waveCanvas: el.waveformCanvas,
    tooltipEl: el.timelineTooltip,
  },
  {
    onSeek: (srcTime) => {
      seekTo(srcTime);
    },
    onSelectSegment: (segIdx) => {
      state.selectedSegmentIndex = segIdx;
      updateSegmentActionButtons();
      timeline.render();
    },
    onToggleSegment: (segIdx) => {
      if (segIdx < 0 || segIdx >= state.segments.length) return;
      pushUndo();
      state.segments[segIdx].keep = !state.segments[segIdx].keep;
      state.selectedSegmentIndex = segIdx;
      updateStatsAndButtons();
      timeline.render();
    },
    onThresholdDragStart: () => {
      thresholdDragUndoPushed = false;
    },
    onThresholdDrag: (newPct) => {
      if (newPct === state.volumeThreshold) return;
      if (!thresholdDragUndoPushed && state.segments.length) {
        pushUndo();
        thresholdDragUndoPushed = true;
      }
      state.volumeThreshold = newPct;
      setPresetHighlight(null);
      syncInputsFromState();
      // Live update detection while dragging the horizontal threshold line on canvas!
      runDetection({ pushHistory: false });
    },
    onThresholdDragEnd: () => {
      thresholdDragUndoPushed = false;
    },
    onSeamTrimStart: () => {
      seamTrimUndoPushed = false;
    },
    onSeamTrim: (seamIdx, targetTime) => {
      if (seamIdx <= 0 || seamIdx >= state.segments.length) return;
      const leftSeg = state.segments[seamIdx - 1];
      const rightSeg = state.segments[seamIdx];
      const minLen = 0.04;
      const clamped = Math.max(leftSeg.start + minLen, Math.min(rightSeg.end - minLen, targetTime));
      if (Math.abs(clamped - rightSeg.start) < 0.001) return;

      if (!seamTrimUndoPushed) {
        pushUndo();
        seamTrimUndoPushed = true;
      }

      leftSeg.end = clamped;
      rightSeg.start = clamped;
      leftSeg.bufferRight = Math.min(leftSeg.bufferRight || 0, Math.max(0, leftSeg.end - leftSeg.start));
      rightSeg.bufferLeft = Math.min(rightSeg.bufferLeft || 0, Math.max(0, rightSeg.end - rightSeg.start));
      updateStatsAndButtons();
      timeline.render();
    },
    onSeamTrimEnd: () => {
      seamTrimUndoPushed = false;
    },
    onZoomChanged: (newZoom) => {
      el.zoomRange.value = String(newZoom);
      if (el.zoomLabel) el.zoomLabel.textContent = `${newZoom.toFixed(newZoom >= 10 ? 0 : 1)}x`;
    },
  }
);
timeline.setState(state);

// Bind exact Filmora parameter controls
function bindSlider(rangeEl, numEl, stateKey, decimals = 0) {
  const applyValue = (rawVal, clampOnly = false) => {
    const min = parseFloat(rangeEl.min);
    const max = parseFloat(rangeEl.max);
    let v = Number(rawVal);
    if (!Number.isFinite(v)) v = state[stateKey];
    v = Math.max(min, Math.min(max, v));
    v = decimals > 0 ? Number(v.toFixed(decimals)) : Math.round(v);
    state[stateKey] = v;
    rangeEl.value = String(v);
    if (!clampOnly) numEl.value = String(v);
    setPresetHighlight(null);
    updateThresholdVisuals();
    if (state.hasAnalyzed) {
      state.paramsDirty = true;
      updateDetectButtonVisual();
      el.timelineStatus.textContent = 'Parameters modified — click Restart to re-analyze cuts';
    }
    timeline.render();
  };

  rangeEl.addEventListener('input', () => applyValue(rangeEl.value));
  numEl.addEventListener('input', () => {
    const val = parseFloat(numEl.value);
    if (Number.isFinite(val)) applyValue(val, true);
  });
  numEl.addEventListener('change', () => applyValue(numEl.value));
  numEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      applyValue(numEl.value);
      if (state.detectPeaks) runDetection({ pushHistory: true });
      numEl.blur();
    }
  });
}

bindSlider(el.thresholdRange, el.thresholdNum, 'volumeThreshold', 0);
bindSlider(el.durationRange, el.durationNum, 'minimumDuration', 2);
bindSlider(el.bufferRange, el.bufferNum, 'softeningBuffer', 2);

el.chkSpeechFilter.addEventListener('change', () => {
  state.speechFilterEnabled = el.chkSpeechFilter.checked;
  syncActivePeakBuffers();
  if (state.hasAnalyzed) {
    state.paramsDirty = true;
    updateDetectButtonVisual();
    el.timelineStatus.textContent = '85 Hz Speech Filter toggled — click Restart to re-analyze';
  }
  timeline.render();
});

// Presets: YouTube Fast, Natural Podcast, Tight Shorts
el.presetBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    const preset = PRESETS[btn.dataset.preset];
    if (!preset) return;
    state.volumeThreshold = preset.volumeThreshold;
    state.minimumDuration = preset.minimumDuration;
    state.softeningBuffer = preset.softeningBuffer;
    setPresetHighlight(preset.id);
    syncInputsFromState();
    if (state.detectPeaks) {
      runDetection({ pushHistory: true });
    } else {
      timeline.render();
    }
  });
});

// One-Click Auto-Calibrate (15th percentile noise floor + 80th percentile speech)
el.btnAutoCalibrate.addEventListener('click', () => {
  if (!state.detectPeaks || !state.detectPeaks.length) return;
  const info = analyzeAudioThreshold(state.detectPeaks);
  state.volumeThreshold = info.threshold;
  setPresetHighlight(null);
  syncInputsFromState();
  runDetection({ pushHistory: true });
  el.timelineStatus.textContent =
    `Auto-calibrated to ${info.threshold}% (${formatThresholdDb(info.threshold)}) · Floor ${info.noiseFloorPct}% / Speech ${info.speechPct}%`;
});

// Reset Parameters to exact Filmora 15 defaults
el.btnReset.addEventListener('click', () => {
  state.volumeThreshold = DEFAULT_PARAMS.volumeThreshold;
  state.minimumDuration = DEFAULT_PARAMS.minimumDuration;
  state.softeningBuffer = DEFAULT_PARAMS.softeningBuffer;
  state.speechFilterEnabled = DEFAULT_PARAMS.speechFilterEnabled;
  syncActivePeakBuffers();
  setPresetHighlight(null);
  syncInputsFromState();
  if (state.detectPeaks) {
    runDetection({ pushHistory: true });
  } else {
    timeline.render();
  }
});

// Analyze / Restart pill button
el.btnDetect.addEventListener('click', () => {
  if (!state.detectPeaks) return;
  runDetection({ pushHistory: true });
});

function runDetection({ pushHistory = true } = {}) {
  if (!state.detectPeaks || !state.duration) return;
  if (pushHistory && state.segments.length) pushUndo();

  state.segments = detectSegments(state.detectPeaks, state.duration, {
    volumeThreshold: state.volumeThreshold,
    minimumDuration: state.minimumDuration,
    softeningBuffer: state.softeningBuffer,
    detectRate: state.detectRate,
  });
  state.selectedSegmentIndex = -1;
  state.hasAnalyzed = true;
  state.paramsDirty = false;
  updateDetectButtonVisual();
  updateStatsAndButtons();
  timeline.render();
}

// Undo / Redo History
function cloneSegments(segs) {
  return segs.map((s) => ({
    start: s.start,
    end: s.end,
    keep: s.keep,
    bufferLeft: s.bufferLeft || 0,
    bufferRight: s.bufferRight || 0,
  }));
}

function pushUndo() {
  state.undoStack.push(cloneSegments(state.segments));
  if (state.undoStack.length > 40) state.undoStack.shift();
  state.redoStack = [];
  updateUndoButtons();
}

function updateUndoButtons() {
  el.btnUndo.disabled = state.undoStack.length === 0;
  el.btnRedo.disabled = state.redoStack.length === 0;
}

el.btnUndo.addEventListener('click', () => {
  if (!state.undoStack.length) return;
  state.redoStack.push(cloneSegments(state.segments));
  state.segments = state.undoStack.pop();
  state.selectedSegmentIndex = -1;
  updateUndoButtons();
  updateStatsAndButtons();
  timeline.render();
});

el.btnRedo.addEventListener('click', () => {
  if (!state.redoStack.length) return;
  state.undoStack.push(cloneSegments(state.segments));
  state.segments = state.redoStack.pop();
  state.selectedSegmentIndex = -1;
  updateUndoButtons();
  updateStatsAndButtons();
  timeline.render();
});

function getTargetSegmentIndex() {
  if (
    state.selectedSegmentIndex >= 0 &&
    state.selectedSegmentIndex < state.segments.length
  ) {
    return state.selectedSegmentIndex;
  }
  const t = state.currentTime;
  return state.segments.findIndex((s) => t >= s.start && t <= s.end);
}

// Split segment at playhead (S)
function splitAtPlayhead() {
  if (!state.segments.length) return;
  const t = el.video.currentTime;
  const idx = state.segments.findIndex((s) => t > s.start + 0.04 && t < s.end - 0.04);
  if (idx === -1) return;
  pushUndo();
  const seg = state.segments[idx];
  const left = {
    start: seg.start,
    end: t,
    keep: seg.keep,
    bufferLeft: Math.min(seg.bufferLeft || 0, t - seg.start),
    bufferRight: 0,
  };
  const right = {
    start: t,
    end: seg.end,
    keep: seg.keep,
    bufferLeft: 0,
    bufferRight: Math.min(seg.bufferRight || 0, seg.end - t),
  };
  state.segments.splice(idx, 1, left, right);
  state.selectedSegmentIndex = idx + 1;
  updateStatsAndButtons();
  timeline.render();
}

// Set current / selected segment Visible (Y) or Invisible (N)
function setTargetSegmentKeep(keepVal) {
  const idx = getTargetSegmentIndex();
  if (idx === -1) return;
  if (state.segments[idx].keep === keepVal) return;
  pushUndo();
  state.segments[idx].keep = keepVal;
  state.selectedSegmentIndex = idx;
  updateStatsAndButtons();
  timeline.render();
}

el.btnSplit.addEventListener('click', splitAtPlayhead);
el.btnVisible.addEventListener('click', () => setTargetSegmentKeep(true));
el.btnInvisible.addEventListener('click', () => setTargetSegmentKeep(false));

// True Compact View (H) — collapses silent gaps using PlayTimeline mapping
function toggleCompactView() {
  state.compactView = !state.compactView;
  el.btnCompactView.classList.toggle('active', state.compactView);
  el.btnCompactView.setAttribute('aria-pressed', String(state.compactView));
  timeline.setState(state);
}
el.btnCompactView.addEventListener('click', toggleCompactView);

// Zoom Slider (1x..40x) + Fit Button
el.zoomRange.addEventListener('input', () => {
  const newZoom = parseFloat(el.zoomRange.value) || 1;
  const centerVx = Math.max(0, el.timelineScroll.clientWidth * 0.5);
  timeline.zoomAtViewportX(newZoom, centerVx);
});

el.btnZoomFit.addEventListener('click', () => {
  timeline.fitZoom();
});

function updateSegmentActionButtons() {
  const hasSegs = state.segments.length > 0;
  el.btnSplit.disabled = !hasSegs;
  el.btnVisible.disabled = !hasSegs;
  el.btnInvisible.disabled = !hasSegs;
  el.btnCompactView.disabled = !hasSegs;
}

function updateStatsAndButtons() {
  const kept = getKeptDuration(state.segments);
  let keepCount = 0;
  let silentCount = 0;
  for (const s of state.segments) {
    if (s.keep) keepCount++;
    else silentCount++;
  }
  const savedPct =
    state.duration > 0
      ? Math.max(0, Math.round(((state.duration - kept) / state.duration) * 100))
      : 0;

  el.statOrig.textContent = fmtShort(state.duration);
  el.statNew.textContent = fmtShort(kept);
  el.statSaved.textContent = `${savedPct}%`;

  if (state.segments.length) {
    const savedSec = Math.max(0, state.duration - kept);
    el.timelineStatus.textContent =
      `${keepCount} audible clips · ${silentCount} silent gaps (${fmtShort(savedSec)} cut)`;
  }

  const hasKeep = keepCount > 0;
  el.btnExport.disabled = !hasKeep;
  el.btnExportEdl.disabled = !hasKeep;
  el.btnExportFcpxml.disabled = !hasKeep;
  el.btnAutoCalibrate.disabled = !state.detectPeaks;
  updateSegmentActionButtons();
}

// File Loading (Desktop + Browser) + Reset file input so re-picking same file works
async function triggerOpenFile() {
  if (isElectron) {
    const filePath = await window.api.openVideo();
    if (filePath) loadMedia({ filePath });
  } else {
    el.fileInputWeb.value = '';
    el.fileInputWeb.click();
  }
}

el.btnOpen.addEventListener('click', triggerOpenFile);
el.btnDropOpen.addEventListener('click', triggerOpenFile);

el.fileInputWeb.addEventListener('change', () => {
  const file = el.fileInputWeb.files?.[0];
  el.fileInputWeb.value = '';
  if (file) loadMedia({ file });
});

// Global Window Drag-and-Drop (works even after a video is already loaded!)
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
  e.preventDefault();
  state.dragCounter += 1;
  el.globalDropOverlay.classList.remove('hidden');
});

window.addEventListener('dragover', (e) => {
  if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});

window.addEventListener('dragleave', (e) => {
  if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
  state.dragCounter = Math.max(0, state.dragCounter - 1);
  if (state.dragCounter === 0) {
    el.globalDropOverlay.classList.add('hidden');
  }
});

window.addEventListener('drop', (e) => {
  e.preventDefault();
  state.dragCounter = 0;
  el.globalDropOverlay.classList.add('hidden');
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;

  if (isElectron && typeof window.api.getPathForFile === 'function') {
    const resolvedPath = window.api.getPathForFile(file);
    if (resolvedPath) {
      loadMedia({ filePath: resolvedPath, file });
      return;
    }
  }
  loadMedia({ file });
});

// Audio Studio Hero view helper
function updateViewportMode() {
  if (state.hasVideo) {
    el.video.classList.remove('audio-only-hidden');
    el.audioHero.classList.add('hidden');
  } else {
    el.video.classList.add('audio-only-hidden');
    el.audioHero.classList.remove('hidden');
    el.audioHeroTitle.textContent = state.fileName || 'Audio Track';
    const codecLabel = (state.audioCodec || 'PCM/Audio').toUpperCase();
    const khz = state.sampleRate ? `${(state.sampleRate / 1000).toFixed(1)} kHz` : '';
    const chLabel = state.channels === 1 ? 'Mono' : `${state.channels || 2}ch Stereo`;
    el.audioHeroMeta.textContent = [codecLabel, khz, chLabel, fmtShort(state.duration)]
      .filter(Boolean)
      .join(' · ');
  }
}

// Load Media in Desktop Pro or Browser Studio
async function loadMedia({ file, filePath }) {
  const token = ++state.loadToken;

  el.video.pause();
  if (state.objectUrl) {
    URL.revokeObjectURL(state.objectUrl);
    state.objectUrl = null;
  }

  state.file = file || null;
  state.filePath = filePath || null;
  state.fileName = file?.name || (filePath ? filePath.replace(/^.*[\\/]/, '') : 'media');
  state.duration = 0;
  state.width = 0;
  state.height = 0;
  state.fps = 30;
  state.bitrate = 0;
  state.hasVideo = true;
  state.hasAudio = true;
  state.decodedAudioBuffer = null;
  state.visualPeaksFiltered = null;
  state.detectPeaksFiltered = null;
  state.visualPeaksRaw = null;
  state.detectPeaksRaw = null;
  state.visualPeaks = null;
  state.detectPeaks = null;
  state.thumbs = [];
  state.segments = [];
  state.selectedSegmentIndex = -1;
  state.undoStack = [];
  state.redoStack = [];
  state.hasAnalyzed = false;
  state.paramsDirty = false;
  state.currentTime = 0;
  state.compactView = false;
  el.btnCompactView.classList.remove('active');
  updateUndoButtons();
  updateDetectButtonVisual();
  updateStatsAndButtons();

  el.dropZone.classList.add('hidden');
  el.playerContainer.classList.remove('hidden');
  el.timelineStatus.textContent = `Loading ${state.fileName}...`;

  let srcUrl = '';
  if (isElectron && filePath) {
    srcUrl = window.api.toFileUrl(filePath);
  } else if (file) {
    state.objectUrl = URL.createObjectURL(file);
    srcUrl = state.objectUrl;
  }
  state.srcUrl = srcUrl;

  // Probe metadata first in Electron so we know audio-only, fps, bitrate, codecs immediately
  if (isElectron && filePath) {
    try {
      const meta = await window.api.probeVideo(filePath);
      if (token !== state.loadToken) return;
      state.duration = meta.duration || 0;
      state.width = meta.width || 0;
      state.height = meta.height || 0;
      state.fps = meta.fps || 30;
      state.bitrate = meta.bitrate || 0;
      state.hasVideo = meta.hasVideo !== false;
      state.hasAudio = meta.hasAudio !== false;
      state.videoCodec = meta.videoCodec || '';
      state.audioCodec = meta.audioCodec || '';
      state.sampleRate = meta.sampleRate || 48000;
      state.channels = meta.channels || 2;
    } catch (err) {
      console.warn('ffprobe warning:', err);
    }
  } else if (file) {
    state.hasVideo = !file.type.startsWith('audio/');
  }

  el.video.src = srcUrl;
  el.video.playbackRate = state.playbackRate;

  await new Promise((resolve) => {
    const onDone = () => {
      el.video.removeEventListener('loadedmetadata', onDone);
      el.video.removeEventListener('error', onDone);
      resolve();
    };
    el.video.addEventListener('loadedmetadata', onDone, { once: true });
    el.video.addEventListener('error', onDone, { once: true });
  });
  if (token !== state.loadToken) return;

  if (!state.duration || !Number.isFinite(state.duration)) {
    state.duration = Number.isFinite(el.video.duration) ? el.video.duration : 0;
  }
  if (el.video.videoWidth > 0 && el.video.videoHeight > 0) {
    state.width = el.video.videoWidth;
    state.height = el.video.videoHeight;
    state.hasVideo = true;
  } else if (!isElectron) {
    state.hasVideo = false;
  }

  updateViewportMode();
  el.timeTotal.textContent = formatSmpte(state.duration, state.fps);
  el.timeCurrent.textContent = formatSmpte(0, state.fps);
  el.statOrig.textContent = fmtShort(state.duration);
  timeline.fitZoom();

  // Extract Audio Waveform Peaks (Zero-OOM Node FFmpeg Stream in Electron / WebAudio in Browser)
  if (!state.hasAudio) {
    el.timelineStatus.textContent = 'Mute video detected (no audio track) — manual Split & Cut available';
    state.segments = [{ start: 0, end: state.duration, keep: true, bufferLeft: 0, bufferRight: 0 }];
    state.hasAnalyzed = true;
    updateStatsAndButtons();
    timeline.render();
  } else if (isElectron && filePath) {
    el.timelineStatus.textContent = 'Streaming audio waveform (Zero-OOM FFmpeg)...';
    const unsubWave = window.api.onWaveformProgress(({ percent }) => {
      if (token === state.loadToken && percent < 100) {
        el.timelineStatus.textContent = `Analyzing audio waveform... ${percent}%`;
      }
    });
    try {
      const wave = await window.api.extractWaveform({
        filePath,
        duration: state.duration,
      });
      if (token !== state.loadToken) return;
      if (wave.duration && !state.duration) state.duration = wave.duration;
      state.visualPeaksFiltered =
        wave.visualPeaks instanceof Float32Array
          ? wave.visualPeaks
          : Float32Array.from(wave.visualPeaks || []);
      state.detectPeaksFiltered =
        wave.detectPeaks instanceof Float32Array
          ? wave.detectPeaks
          : Float32Array.from(wave.detectPeaks || []);
      state.visualPeaksRaw =
        wave.visualPeaksRaw instanceof Float32Array
          ? wave.visualPeaksRaw
          : Float32Array.from(wave.visualPeaksRaw || []);
      state.detectPeaksRaw =
        wave.detectPeaksRaw instanceof Float32Array
          ? wave.detectPeaksRaw
          : Float32Array.from(wave.detectPeaksRaw || []);
      state.visualRate = wave.visualRate || VISUAL_PEAKS_PER_SEC;
      state.detectRate = wave.detectRate || DETECT_FRAMES_PER_SEC;
      syncActivePeakBuffers();
    } catch (err) {
      if (token !== state.loadToken) return;
      console.error('Electron waveform extraction error:', err);
      el.timelineStatus.textContent = `Audio analysis error: ${err.message}`;
    } finally {
      unsubWave();
    }
  } else if (file) {
    el.timelineStatus.textContent = 'Decoding audio waveform locally...';
    let decodeCtx = null;
    try {
      const arrayBuf = await file.arrayBuffer();
      if (token !== state.loadToken) return;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      decodeCtx = new AudioCtx();
      const audioBuf = await decodeCtx.decodeAudioData(arrayBuf);
      if (token !== state.loadToken) return;

      state.sampleRate = audioBuf.sampleRate;
      state.channels = audioBuf.numberOfChannels;
      if (!state.duration) state.duration = audioBuf.duration;
      if (!state.hasVideo) {
        // Keep AudioBuffer only for audio-only files so browser WAV export is <1s lossless
        state.decodedAudioBuffer = audioBuf;
        updateViewportMode();
      }

      const extracted = extractPeaksFromAudioBuffer(audioBuf, {
        visualRate: VISUAL_PEAKS_PER_SEC,
        detectRate: DETECT_FRAMES_PER_SEC,
      });
      state.visualPeaksFiltered = extracted.visualPeaks;
      state.detectPeaksFiltered = extracted.detectPeaks;
      state.visualPeaksRaw = extracted.visualPeaksRaw;
      state.detectPeaksRaw = extracted.detectPeaksRaw;
      state.visualRate = extracted.visualRate;
      state.detectRate = extracted.detectRate;
      syncActivePeakBuffers();
    } catch (err) {
      if (token !== state.loadToken) return;
      console.warn('Browser audio decode error:', err);
      el.timelineStatus.textContent = 'Could not decode audio track in this browser format.';
    } finally {
      if (decodeCtx && decodeCtx.state !== 'closed') {
        await decodeCtx.close().catch(() => {});
      }
    }
  }

  if (token !== state.loadToken) return;

  if (state.detectPeaks && state.detectPeaks.length > 0) {
    runDetection({ pushHistory: false });
  } else {
    updateDetectButtonVisual();
    timeline.render();
  }

  // Extract progressive filmstrip thumbnails in the background (with cancellation token!)
  if (state.hasVideo && state.duration > 0) {
    extractFilmstrip(srcUrl, token);
  }
}

async function extractFilmstrip(srcUrl, token) {
  const v = document.createElement('video');
  v.src = srcUrl;
  v.muted = true;
  v.playsInline = true;
  v.preload = 'auto';

  try {
    await new Promise((resolve, reject) => {
      const done = () => {
        v.removeEventListener('loadedmetadata', done);
        v.removeEventListener('error', fail);
        resolve();
      };
      const fail = () => reject(new Error('Filmstrip metadata failed'));
      v.addEventListener('loadedmetadata', done, { once: true });
      v.addEventListener('error', fail, { once: true });
    });
    if (token !== state.loadToken) return;

    const dur = v.duration || state.duration;
    if (!dur || !v.videoWidth || !v.videoHeight) return;

    const count = Math.max(12, Math.min(32, Math.round(dur / 3) + 12));
    const thumbW = 160;
    const thumbH = 90;
    const thumbs = [];

    for (let i = 0; i < count; i++) {
      if (token !== state.loadToken) return;
      const targetT = Math.min(Math.max(0, dur - 0.05), ((i + 0.5) / count) * dur);
      await new Promise((resolve) => {
        let settled = false;
        const onSeeked = () => {
          if (settled) return;
          settled = true;
          v.removeEventListener('seeked', onSeeked);
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(onSeeked, 800);
        v.addEventListener('seeked', onSeeked, { once: true });
        v.currentTime = targetT;
      });
      if (token !== state.loadToken) return;

      const c = document.createElement('canvas');
      c.width = thumbW;
      c.height = thumbH;
      const ctx = c.getContext('2d');
      // Cover-crop onto clean 16:9 tile so even 9:16 Shorts look razor-sharp
      const srcRatio = v.videoWidth / v.videoHeight;
      const dstRatio = thumbW / thumbH;
      let sx = 0, sy = 0, sw = v.videoWidth, sh = v.videoHeight;
      if (srcRatio > dstRatio) {
        sw = v.videoHeight * dstRatio;
        sx = (v.videoWidth - sw) * 0.5;
      } else {
        sh = v.videoWidth / dstRatio;
        sy = (v.videoHeight - sh) * 0.5;
      }
      ctx.drawImage(v, sx, sy, sw, sh, 0, 0, thumbW, thumbH);
      thumbs.push(c);
      state.thumbs = thumbs;
      timeline.render();
    }
  } catch (_) {
    // Filmstrip is progressive enhancement — never crash playback
  } finally {
    v.pause();
    v.src = '';
    v.load();
  }
}

// Attach smooth WebAudio GainNode ramp for browser blob playback (avoids clicks on skip!)
function ensurePreviewAudioGraph() {
  if (isElectron || previewMediaAttached) return;
  if (!state.srcUrl || !state.srcUrl.startsWith('blob:')) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    previewAudioCtx = new AudioCtx();
    const src = previewAudioCtx.createMediaElementSource(el.video);
    previewGainNode = previewAudioCtx.createGain();
    previewGainNode.gain.value = 1;
    src.connect(previewGainNode);
    previewGainNode.connect(previewAudioCtx.destination);
    previewMediaAttached = true;
  } catch (_) {
    previewAudioCtx = null;
    previewGainNode = null;
  }
}

function triggerSkipMuteRamp() {
  if (previewGainNode && previewAudioCtx) {
    const now = previewAudioCtx.currentTime;
    previewGainNode.gain.cancelScheduledValues(now);
    previewGainNode.gain.setValueAtTime(0.001, now);
    previewGainNode.gain.linearRampToValueAtTime(1, now + 0.014);
  } else {
    el.video.muted = true;
    clearTimeout(state.skipRampTimer);
    state.skipRampTimer = setTimeout(() => {
      el.video.muted = false;
    }, 18);
  }
}

function seekTo(srcTime) {
  if (!state.duration) return;
  const clamped = Math.max(0, Math.min(state.duration, srcTime));
  el.video.currentTime = clamped;
  state.currentTime = clamped;
  updatePlaybackReadout(clamped);
  timeline.render();
}

function findNextAudibleStart(fromTime) {
  for (let i = 0; i < state.segments.length; i++) {
    const s = state.segments[i];
    if (s.keep && s.end > fromTime + 0.015) {
      return Math.max(s.start, fromTime);
    }
  }
  return null;
}

function togglePlay() {
  if (!state.duration) return;
  if (el.video.paused) {
    ensurePreviewAudioGraph();
    if (previewAudioCtx && previewAudioCtx.state === 'suspended') {
      previewAudioCtx.resume().catch(() => {});
    }
    // Immediately jump out of silence on Play if Skip Silence is enabled!
    if (el.chkSkipSilence.checked && state.segments.length) {
      const t = el.video.currentTime;
      const cur = state.segments.find((s) => t >= s.start - 0.005 && t < s.end - 0.01);
      if (cur && !cur.keep) {
        const nextKeep = state.segments.find((s) => s.keep && s.start >= cur.end - 0.015);
        if (nextKeep) {
          el.video.currentTime = nextKeep.start;
          state.currentTime = nextKeep.start;
        } else {
          const firstKeep = state.segments.find((s) => s.keep);
          if (firstKeep) {
            el.video.currentTime = firstKeep.start;
            state.currentTime = firstKeep.start;
          }
        }
      }
    }
    el.video.playbackRate = state.playbackRate;
    el.video.play().catch(() => {});
  } else {
    el.video.pause();
  }
}

el.btnPlay.addEventListener('click', togglePlay);
el.btnStop.addEventListener('click', () => {
  el.video.pause();
  seekTo(0);
});
el.btnPrevFrame.addEventListener('click', () => {
  el.video.pause();
  seekTo(el.video.currentTime - 1 / Math.max(1, state.fps));
});
el.btnNextFrame.addEventListener('click', () => {
  el.video.pause();
  seekTo(el.video.currentTime + 1 / Math.max(1, state.fps));
});

el.playbackRate.addEventListener('change', () => {
  state.playbackRate = parseFloat(el.playbackRate.value) || 1;
  el.video.playbackRate = state.playbackRate;
  el.playbackRate.blur();
});

el.playerSeek.addEventListener('input', () => {
  if (!state.duration) return;
  const frac = parseFloat(el.playerSeek.value) / 1000;
  if (state.compactView && state.segments.length) {
    const keptDur = getKeptDuration(state.segments);
    seekTo(playTimeToPreviewTime(frac * keptDur, state.segments));
  } else {
    seekTo(frac * state.duration);
  }
});

let skipHideTimeout = null;
function showSkipBadge() {
  el.skipIndicator.classList.remove('hidden');
  clearTimeout(skipHideTimeout);
  skipHideTimeout = setTimeout(() => {
    el.skipIndicator.classList.add('hidden');
  }, 420);
}

function updatePlaybackReadout(srcTime) {
  const displayTime =
    state.compactView && state.segments.length
      ? previewTimeToPlayTime(srcTime, state.segments)
      : srcTime;
  const displayTotal =
    state.compactView && state.segments.length
      ? getKeptDuration(state.segments)
      : state.duration;

  el.timeCurrent.textContent = formatSmpte(displayTime, state.fps);
  el.timeTotal.textContent = formatSmpte(displayTotal, state.fps);
  if (displayTotal > 0) {
    el.playerSeek.value = String(Math.round((displayTime / displayTotal) * 1000));
  }

  // Update live dB / Perceptual Level Meter strip
  let peakPct = 0;
  if (state.visualPeaks && state.visualPeaks.length > 0) {
    const idx = Math.max(
      0,
      Math.min(state.visualPeaks.length - 1, Math.floor(srcTime * state.visualRate))
    );
    peakPct = state.visualPeaks[idx] * 100;
  }

  // Smooth ballistic decay for natural VU meter feel
  if (peakPct >= state.meterDisplayPct) {
    state.meterDisplayPct = peakPct;
  } else {
    state.meterDisplayPct = state.meterDisplayPct * 0.84 + peakPct * 0.16;
  }

  if (el.levelMeterFill) {
    const clamped = Math.max(0, Math.min(100, state.meterDisplayPct));
    el.levelMeterFill.style.height = `${clamped.toFixed(1)}%`;
    el.levelMeterFill.classList.toggle('hot', clamped > 92);
    el.levelMeterFill.classList.toggle('below-thresh', clamped <= state.volumeThreshold);
  }
  if (el.levelMeterDb) {
    el.levelMeterDb.textContent =
      state.meterDisplayPct < 0.5 ? '-inf' : formatThresholdDb(state.meterDisplayPct).replace(' dB', '');
  }

  // Update Audio Studio Hero animated bars if audio-only
  if (!state.hasVideo && el.audioHeroBars) {
    const bars = el.audioHeroBars.children;
    const baseIdx = Math.floor(srcTime * state.visualRate);
    for (let i = 0; i < bars.length; i++) {
      const offset = i - Math.floor(bars.length / 2);
      const pIdx = Math.max(0, Math.min((state.visualPeaks?.length || 1) - 1, baseIdx + offset * 2));
      const val = state.visualPeaks ? state.visualPeaks[pIdx] : 0.1;
      const pct = Math.max(8, Math.min(100, Math.round(val * 100)));
      bars[i].style.height = `${pct}%`;
      bars[i].classList.toggle('above', val * 100 > state.volumeThreshold);
    }
    const curSeg = state.segments.find((s) => srcTime >= s.start && srcTime <= s.end);
    if (el.audioHeroState) {
      if (!curSeg) {
        el.audioHeroState.textContent = 'Ready';
        el.audioHeroState.className = 'audio-hero-pill';
      } else if (curSeg.keep) {
        el.audioHeroState.textContent = 'Audible Speech';
        el.audioHeroState.className = 'audio-hero-pill is-audible';
      } else {
        el.audioHeroState.textContent = 'Silent Pause (Marked Cut)';
        el.audioHeroState.className = 'audio-hero-pill is-silent';
      }
    }
  }
}

// 60fps requestAnimationFrame Playhead & <16ms Skip-Silence Engine
let playbackRafId = 0;
function playbackLoop() {
  if (el.video.paused) {
    playbackRafId = 0;
    return;
  }

  const t = el.video.currentTime;
  state.currentTime = t;

  if (el.chkSkipSilence.checked && state.segments.length) {
    const curSeg = state.segments.find((s) => t >= s.start - 0.004 && t < s.end - 0.012);
    if (curSeg && !curSeg.keep) {
      const nextKeep = state.segments.find((s) => s.keep && s.start >= curSeg.end - 0.015);
      if (nextKeep) {
        triggerSkipMuteRamp();
        showSkipBadge();
        el.video.currentTime = nextKeep.start;
        state.currentTime = nextKeep.start;
      } else {
        el.video.pause();
        const lastKeep = [...state.segments].reverse().find((s) => s.keep);
        if (lastKeep) {
          el.video.currentTime = lastKeep.end;
          state.currentTime = lastKeep.end;
        }
      }
    }
  }

  updatePlaybackReadout(state.currentTime);
  timeline.ensurePlayheadVisible(state.currentTime);
  timeline.render();

  playbackRafId = requestAnimationFrame(playbackLoop);
}

el.video.addEventListener('play', () => {
  el.iconPlay.classList.add('hidden');
  el.iconPause.classList.remove('hidden');
  if (!playbackRafId) playbackRafId = requestAnimationFrame(playbackLoop);
});

el.video.addEventListener('pause', () => {
  el.iconPlay.classList.remove('hidden');
  el.iconPause.classList.add('hidden');
  el.skipIndicator.classList.add('hidden');
  if (playbackRafId) {
    cancelAnimationFrame(playbackRafId);
    playbackRafId = 0;
  }
  state.currentTime = el.video.currentTime;
  updatePlaybackReadout(state.currentTime);
  timeline.render();
});

el.video.addEventListener('seeked', () => {
  state.currentTime = el.video.currentTime;
  updatePlaybackReadout(state.currentTime);
  timeline.render();
});

// Keyboard Shortcuts — Spacebar ALWAYS toggles Play/Pause even after clicking sliders/checkboxes/buttons!
function isTextEntryTarget(target) {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = (target.type || '').toLowerCase();
    return ['text', 'number', 'search', 'email', 'password', 'url', 'tel'].includes(type);
  }
  return false;
}

window.addEventListener('keydown', (e) => {
  if (isTextEntryTarget(e.target)) return;

  if (e.code === 'Space') {
    e.preventDefault();
    if (document.activeElement && document.activeElement !== document.body) {
      document.activeElement.blur();
    }
    togglePlay();
    return;
  }

  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && key === 'z') {
    e.preventDefault();
    if (e.shiftKey) el.btnRedo.click();
    else el.btnUndo.click();
  } else if ((e.ctrlKey || e.metaKey) && key === 'y') {
    e.preventDefault();
    el.btnRedo.click();
  } else if (!e.ctrlKey && !e.metaKey && !e.altKey) {
    if (key === 's') {
      e.preventDefault();
      splitAtPlayhead();
    } else if (key === 'y') {
      e.preventDefault();
      setTargetSegmentKeep(true);
    } else if (key === 'n') {
      e.preventDefault();
      setTargetSegmentKeep(false);
    } else if (key === 'h') {
      e.preventDefault();
      if (!el.btnCompactView.disabled) toggleCompactView();
    } else if (e.code === 'ArrowLeft') {
      e.preventDefault();
      el.btnPrevFrame.click();
    } else if (e.code === 'ArrowRight') {
      e.preventDefault();
      el.btnNextFrame.click();
    }
  }
});

// Export EDL (CMX 3600)
el.btnExportEdl.addEventListener('click', () => {
  const ok = exportEdl(state.segments, state.fps, state.fileName, state.hasVideo);
  if (ok) {
    el.timelineStatus.textContent = `Exported CMX 3600 EDL (${state.fps} fps) for Premiere / DaVinci Resolve`;
  }
});

// Export FCPXML v1.10
el.btnExportFcpxml.addEventListener('click', () => {
  const ok = exportFcpxml(state.segments, {
    fps: state.fps,
    duration: state.duration,
    width: state.width,
    height: state.height,
    hasVideo: state.hasVideo,
    hasAudio: state.hasAudio,
    mediaName: state.fileName,
    fileUrl: isElectron && state.filePath ? window.api.toFileUrl(state.filePath) : '',
    sampleRate: state.sampleRate,
    channels: state.channels,
  });
  if (ok) {
    el.timelineStatus.textContent = 'Exported FCPXML v1.10 timeline for Final Cut / DaVinci / Premiere';
  }
});

// Export Media (Native FFmpeg in Electron OR Browser continuous MediaRecorder / instant WAV)
el.btnExport.addEventListener('click', async () => {
  const keeps = state.segments
    .filter((s) => s.keep && s.end - s.start > 0.005)
    .map((s) => ({ start: s.start, end: s.end, keep: true, enabled: true }));
  if (!keeps.length) return;

  el.video.pause();

  if (isElectron && state.filePath) {
    const isAudioOnly = !state.hasVideo;
    const defaultExt = isAudioOnly ? '_autocut.m4a' : '_autocut.mp4';
    const defaultOut = state.filePath.replace(/\.[^.]+$/, defaultExt);
    const outputPath = await window.api.saveVideo({ defaultPath: defaultOut, isAudioOnly });
    if (!outputPath) return;

    state.lastOutputPath = outputPath;
    showModal(
      isAudioOnly ? 'Exporting Auto-Cut Audio (FFmpeg)...' : 'Exporting Auto-Cut Video (FFmpeg)...',
      'Preparing filtergraph...'
    );

    const unsub = window.api.onExportProgress(({ percent, stage }) => {
      el.exportBar.style.width = `${percent}%`;
      el.exportStatus.textContent = `${stage || 'Rendering...'} ${percent}%`;
    });

    try {
      await window.api.exportVideo({
        filePath: state.filePath,
        outputPath,
        segments: keeps,
        bitrate: state.bitrate,
        useNvenc: el.chkNvenc.checked && state.capabilities.nvencAvailable,
        hasVideo: state.hasVideo,
        hasAudio: state.hasAudio,
      });
      finishModal(`Saved cleanly to ${outputPath}`, true);
    } catch (err) {
      if (String(err.message || '').toLowerCase().includes('cancel')) {
        el.exportModal.classList.add('hidden');
      } else {
        finishModal(`Export failed: ${err.message}`, false);
      }
    } finally {
      unsub();
    }
  } else {
    state.browserExportAbort = false;
    showModal(
      state.hasVideo ? 'Exporting Auto-Cut Video (Local Browser)...' : 'Exporting Lossless WAV Audio...',
      'Initializing...'
    );
    try {
      const res = await exportInBrowser({
        videoSrc: state.srcUrl,
        keeps,
        fps: state.fps,
        mediaName: state.fileName,
        hasVideo: state.hasVideo,
        hasAudio: state.hasAudio,
        audioBuffer: state.decodedAudioBuffer,
        onProgress: (pct, msg) => {
          el.exportBar.style.width = `${pct}%`;
          el.exportStatus.textContent = msg;
        },
        shouldAbort: () => state.browserExportAbort,
      });
      if (res.aborted) {
        el.exportModal.classList.add('hidden');
      } else {
        finishModal(`Downloaded ${res.filename}`, false);
      }
    } catch (err) {
      finishModal(`Browser export error: ${err.message}`, false);
    }
  }
});

function showModal(title, status) {
  el.exportModal.classList.remove('hidden');
  el.exportTitle.textContent = title;
  el.exportBar.style.width = '0%';
  el.exportStatus.textContent = status;
  el.btnCancelExport.classList.remove('hidden');
  el.btnShowFolder.classList.add('hidden');
  el.btnCloseModal.classList.add('hidden');
}

function finishModal(msg, showFolder) {
  el.exportTitle.textContent = 'Export Complete';
  el.exportBar.style.width = '100%';
  el.exportStatus.textContent = msg;
  el.btnCancelExport.classList.add('hidden');
  el.btnCloseModal.classList.remove('hidden');
  el.btnShowFolder.classList.toggle('hidden', !showFolder);
}

el.btnCancelExport.addEventListener('click', async () => {
  state.browserExportAbort = true;
  if (isElectron) await window.api.cancelExport();
  el.exportModal.classList.add('hidden');
});

el.btnShowFolder.addEventListener('click', () => {
  if (state.lastOutputPath) window.api.showItemInFolder(state.lastOutputPath);
});

el.btnCloseModal.addEventListener('click', () => {
  el.exportModal.classList.add('hidden');
});

// Boot
syncInputsFromState();
initRuntime();
