/**
 * SilentCut Studio — Exact Filmora 15 Silence Detection DSP Engine
 *
 * Implements the reverse-engineered Filmora 15 algorithm:
 *   - 85 Hz 2nd-order Butterworth High-Pass Filter (blocks AC fan / desk rumble)
 *   - Per-channel max absolute amplitude (fixes stereo phase cancellation)
 *   - Perceptual sqrt peak curve:
 *       visualPeaks: 150 peaks/sec (Float32Array, 0.0..1.0)
 *       detectPeaks:  25 frames/sec (40ms buckets, Float32Array, 0..100)
 *   - Exact Filmora interval inversion + softening buffer expansion + merge
 *   - Bidirectional PreviewTimeline <-> PlayTimeline mapping (Compact View)
 */

export const VISUAL_PEAKS_PER_SEC = 150;
export const DETECT_FRAMES_PER_SEC = 25;
export const DEFAULT_HPF_HZ = 85;

export const DEFAULT_PARAMS = Object.freeze({
  volumeThreshold: 25,   // 0..100 (%), 25% on sqrt scale = 0.0625 linear = -24.1 dBFS
  minimumDuration: 0.5,  // 0.0..5.0 (s)
  softeningBuffer: 0.1,  // 0.0..5.0 (s)
  speechFilterEnabled: true,
});

export const PRESETS = Object.freeze({
  youtube: Object.freeze({
    id: 'youtube',
    label: 'YouTube',
    fullLabel: 'YouTube Fast',
    volumeThreshold: 25,
    minimumDuration: 0.4,
    softeningBuffer: 0.1,
  }),
  podcast: Object.freeze({
    id: 'podcast',
    label: 'Podcast',
    fullLabel: 'Natural Podcast',
    volumeThreshold: 20,
    minimumDuration: 0.7,
    softeningBuffer: 0.18,
  }),
  shorts: Object.freeze({
    id: 'shorts',
    label: 'Shorts',
    fullLabel: 'Tight Shorts',
    volumeThreshold: 30,
    minimumDuration: 0.25,
    softeningBuffer: 0.08,
  }),
});

/**
 * Convert perceptual sqrt threshold percentage (0..100) to linear amplitude (0..1).
 * Because framePeakPct = sqrt(maxAbs) * 100, linear = (pct / 100)^2.
 * At 25%: linear = 0.0625.
 */
export function thresholdPctToLinear(pct) {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const norm = clamped / 100;
  return norm * norm;
}

/**
 * Convert perceptual sqrt threshold percentage (0..100) to dBFS.
 * At 25%: 20 * log10(0.0625) = -24.08 dBFS (-24.1 dBFS).
 */
export function thresholdPctToDb(pct) {
  const lin = thresholdPctToLinear(pct);
  if (lin <= 0) return -Infinity;
  return 20 * Math.log10(lin);
}

/**
 * Format threshold percentage as dBFS label (e.g., "-24.1 dB").
 */
export function formatThresholdDb(pct) {
  const db = thresholdPctToDb(pct);
  if (!Number.isFinite(db)) return '-inf dB';
  return `${db.toFixed(1)} dB`;
}

/**
 * 2nd-order Butterworth High-Pass Filter (Direct Form II Transposed).
 * Q = 1 / sqrt(2) (~0.7071) gives maximally flat passband and -3.01 dB at cutoffHz.
 */
export function createButterworthHighPass(sampleRate, cutoffHz = DEFAULT_HPF_HZ) {
  const sr = Math.max(8000, Number(sampleRate) || 44100);
  const fc = Math.max(10, Math.min(sr * 0.45, Number(cutoffHz) || DEFAULT_HPF_HZ));
  const w0 = (2 * Math.PI * fc) / sr;
  const cosw0 = Math.cos(w0);
  const sinw0 = Math.sin(w0);
  const alpha = sinw0 / Math.SQRT2; // sin(w0) / (2 * Q) with Q = 1/sqrt(2)
  const a0 = 1 + alpha;

  const b0 = ((1 + cosw0) * 0.5) / a0;
  const b1 = -(1 + cosw0) / a0;
  const b2 = ((1 + cosw0) * 0.5) / a0;
  const a1 = (-2 * cosw0) / a0;
  const a2 = (1 - alpha) / a0;

  let z1 = 0;
  let z2 = 0;

  return {
    process(x) {
      const y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2;
      z2 = b2 * x - a2 * y;
      return y;
    },
    reset() {
      z1 = 0;
      z2 = 0;
    },
  };
}

/**
 * Extract perceptual sqrt visual peaks (150/sec, 0..1) and detection buckets (25/sec, 0..100)
 * from a Web Audio API AudioBuffer in a single pass.
 * Computes BOTH 85 Hz HPF-filtered and raw (unfiltered) arrays so toggling
 * speechFilterEnabled is instantaneous with zero re-decoding.
 */
export function extractPeaksFromAudioBuffer(audioBuffer, options = {}) {
  const visualRate = options.visualRate || VISUAL_PEAKS_PER_SEC;
  const detectRate = options.detectRate || DETECT_FRAMES_PER_SEC;
  const hpfCutoff = options.hpfCutoff || DEFAULT_HPF_HZ;

  const sr = audioBuffer.sampleRate;
  const numChannels = audioBuffer.numberOfChannels;
  const totalSamples = audioBuffer.length;
  const duration = totalSamples / sr;

  const channels = [];
  const filters = [];
  for (let c = 0; c < numChannels; c++) {
    channels.push(audioBuffer.getChannelData(c));
    filters.push(createButterworthHighPass(sr, hpfCutoff));
  }

  const visualCount = Math.max(1, Math.ceil((totalSamples * visualRate) / sr));
  const detectCount = Math.max(1, Math.ceil((totalSamples * detectRate) / sr));

  const visualPeaks = new Float32Array(visualCount);
  const detectPeaks = new Float32Array(detectCount);
  const visualPeaksRaw = new Float32Array(visualCount);
  const detectPeaksRaw = new Float32Array(detectCount);

  const visualInvStep = visualRate / sr;
  const detectInvStep = detectRate / sr;

  for (let i = 0; i < totalSamples; i++) {
    let maxRaw = 0;
    let maxFilt = 0;
    for (let c = 0; c < numChannels; c++) {
      const sample = channels[c][i];
      const absRaw = sample < 0 ? -sample : sample;
      if (absRaw > maxRaw) maxRaw = absRaw;

      const filtered = filters[c].process(sample);
      const absFilt = filtered < 0 ? -filtered : filtered;
      if (absFilt > maxFilt) maxFilt = absFilt;
    }

    const vIdx = Math.min(visualCount - 1, Math.floor(i * visualInvStep));
    const dIdx = Math.min(detectCount - 1, Math.floor(i * detectInvStep));

    if (maxFilt > visualPeaks[vIdx]) visualPeaks[vIdx] = maxFilt;
    if (maxFilt > detectPeaks[dIdx]) detectPeaks[dIdx] = maxFilt;
    if (maxRaw > visualPeaksRaw[vIdx]) visualPeaksRaw[vIdx] = maxRaw;
    if (maxRaw > detectPeaksRaw[dIdx]) detectPeaksRaw[dIdx] = maxRaw;
  }

  // Apply perceptual sqrt curve
  for (let i = 0; i < visualCount; i++) {
    visualPeaks[i] = Math.min(1, Math.sqrt(Math.min(1, visualPeaks[i])));
    visualPeaksRaw[i] = Math.min(1, Math.sqrt(Math.min(1, visualPeaksRaw[i])));
  }
  for (let i = 0; i < detectCount; i++) {
    detectPeaks[i] = Math.min(100, Math.sqrt(Math.min(1, detectPeaks[i])) * 100);
    detectPeaksRaw[i] = Math.min(100, Math.sqrt(Math.min(1, detectPeaksRaw[i])) * 100);
  }

  return {
    duration,
    visualPeaks,
    detectPeaks,
    visualPeaksRaw,
    detectPeaksRaw,
    visualRate,
    detectRate,
  };
}

/**
 * Exact Filmora 15 Silence Detection Interval Engine.
 *
 * 1. Mark each 40ms frame silent if framePeakPct <= volumeThreshold.
 * 2. Identify silent runs of length >= Math.max(1, Math.floor(detectRate * minimumDuration)) frames.
 * 3. Invert to raw audible speech intervals [startSec, endSec].
 * 4. Expand each audible interval by [-softeningBuffer, +softeningBuffer] clamped to [0, duration].
 * 5. Merge overlapping or touching audible intervals (next.start <= prev.end + 0.01).
 * 6. Emit contiguous segments covering [0, duration]:
 *    { start, end, keep, bufferLeft, bufferRight }
 */
export function detectSegments(detectPeaks, duration, params = {}) {
  if (!detectPeaks || detectPeaks.length === 0 || !Number.isFinite(duration) || duration <= 0) {
    return [];
  }

  const volumeThreshold = Math.max(
    0,
    Math.min(100, params.volumeThreshold ?? DEFAULT_PARAMS.volumeThreshold)
  );
  const minimumDuration = Math.max(
    0,
    Math.min(5, params.minimumDuration ?? DEFAULT_PARAMS.minimumDuration)
  );
  const softeningBuffer = Math.max(
    0,
    Math.min(5, params.softeningBuffer ?? DEFAULT_PARAMS.softeningBuffer)
  );
  const detectRate = params.detectRate || DETECT_FRAMES_PER_SEC;

  const frameCount = detectPeaks.length;
  const minSilentFrames = Math.max(1, Math.floor(detectRate * minimumDuration));

  // Step 1 & 2: Identify qualifying silent runs in frames
  const silentRuns = [];
  let runStart = -1;

  for (let i = 0; i < frameCount; i++) {
    const isSilent = detectPeaks[i] <= volumeThreshold;
    if (isSilent) {
      if (runStart === -1) runStart = i;
    } else if (runStart !== -1) {
      if (i - runStart >= minSilentFrames) {
        silentRuns.push({
          start: runStart / detectRate,
          end: Math.min(duration, i / detectRate),
        });
      }
      runStart = -1;
    }
  }
  if (runStart !== -1 && frameCount - runStart >= minSilentFrames) {
    silentRuns.push({
      start: runStart / detectRate,
      end: duration,
    });
  }

  // Step 3: Invert qualifying silent runs to raw audible speech intervals
  const rawAudible = [];
  let cursor = 0;
  for (const sil of silentRuns) {
    const sStart = Math.max(cursor, Math.min(duration, sil.start));
    const sEnd = Math.max(sStart, Math.min(duration, sil.end));
    if (sStart - cursor > 0.0005) {
      rawAudible.push({ rawStart: cursor, rawEnd: sStart });
    }
    cursor = sEnd;
  }
  if (duration - cursor > 0.0005) {
    rawAudible.push({ rawStart: cursor, rawEnd: duration });
  }

  // Entire clip is silent
  if (rawAudible.length === 0) {
    return [
      {
        start: 0,
        end: duration,
        keep: false,
        bufferLeft: 0,
        bufferRight: 0,
      },
    ];
  }

  // Step 4: Expand each raw audible interval by [-softeningBuffer, +softeningBuffer]
  const expanded = rawAudible.map((iv) => {
    const start = Math.max(0, iv.rawStart - softeningBuffer);
    const end = Math.min(duration, iv.rawEnd + softeningBuffer);
    return {
      start,
      end,
      rawStart: iv.rawStart,
      rawEnd: iv.rawEnd,
      bufferLeft: Math.max(0, iv.rawStart - start),
      bufferRight: Math.max(0, end - iv.rawEnd),
    };
  });

  // Step 5: Merge overlapping or touching audible intervals (next.start <= prev.end + 0.01)
  const merged = [];
  for (const iv of expanded) {
    if (merged.length === 0) {
      merged.push({ ...iv });
    } else {
      const prev = merged[merged.length - 1];
      if (iv.start <= prev.end + 0.01) {
        prev.end = Math.max(prev.end, iv.end);
        prev.rawEnd = Math.max(prev.rawEnd, iv.rawEnd);
        prev.bufferLeft = Math.max(0, prev.rawStart - prev.start);
        prev.bufferRight = Math.max(0, prev.end - prev.rawEnd);
      } else {
        merged.push({ ...iv });
      }
    }
  }

  // Step 6: Emit contiguous segments covering [0, duration]
  const segments = [];
  let pos = 0;
  for (const iv of merged) {
    if (iv.start - pos > 0.0005) {
      segments.push({
        start: pos,
        end: iv.start,
        keep: false,
        bufferLeft: 0,
        bufferRight: 0,
      });
    } else if (segments.length === 0) {
      // Snap first audible clip to exact 0 if gap is negligible
      iv.start = 0;
      iv.bufferLeft = Math.max(0, iv.rawStart);
    }

    segments.push({
      start: iv.start,
      end: iv.end,
      keep: true,
      bufferLeft: Math.min(iv.end - iv.start, iv.bufferLeft),
      bufferRight: Math.min(iv.end - iv.start, iv.bufferRight),
    });
    pos = iv.end;
  }

  if (duration - pos > 0.0005) {
    segments.push({
      start: pos,
      end: duration,
      keep: false,
      bufferLeft: 0,
      bufferRight: 0,
    });
  } else if (segments.length > 0) {
    const last = segments[segments.length - 1];
    last.end = duration;
  }

  // Guarantee exact boundary coverage [0, duration]
  if (segments.length > 0) {
    segments[0].start = 0;
    segments[segments.length - 1].end = duration;
  }

  return segments;
}

/**
 * Analyze frame peak percentiles (15th = noise floor, 80th = active speech)
 * and compute an optimal Volume Threshold (10..65%).
 */
export function analyzeAudioThreshold(framePeaks) {
  if (!framePeaks || framePeaks.length === 0) {
    return {
      threshold: DEFAULT_PARAMS.volumeThreshold,
      noiseFloorPct: 0,
      speechPct: 0,
    };
  }

  const sorted = Float32Array.from(framePeaks).sort();
  const n = sorted.length;
  const p15 = sorted[Math.min(n - 1, Math.floor((n - 1) * 0.15))];
  const p80 = sorted[Math.min(n - 1, Math.floor((n - 1) * 0.80))];

  let raw;
  const dynamicRange = p80 - p15;
  if (dynamicRange < 4) {
    raw = p15 + 6;
  } else {
    raw = p15 + dynamicRange * 0.30;
  }

  const threshold = Math.round(Math.max(10, Math.min(65, raw)));
  return {
    threshold,
    noiseFloorPct: Math.round(p15 * 10) / 10,
    speechPct: Math.round(p80 * 10) / 10,
  };
}

/**
 * Smart one-click Auto-Calibrate: returns optimal Volume Threshold (10..65%).
 */
export function autoCalibrateThreshold(framePeaks) {
  return analyzeAudioThreshold(framePeaks).threshold;
}

/**
 * Total kept (audible) duration in seconds.
 */
export function getKeptDuration(segments) {
  if (!segments || segments.length === 0) return 0;
  let total = 0;
  for (let i = 0; i < segments.length; i++) {
    if (segments[i].keep) {
      total += Math.max(0, segments[i].end - segments[i].start);
    }
  }
  return total;
}

/**
 * Bidirectional Dual-Timeline Mapping (Filmora FFSilenceDetectionPlayheadConnector):
 * Maps PreviewTimeline (source video time `t`) -> PlayTimeline (compacted time `pt`).
 */
export function previewTimeToPlayTime(t, segments) {
  if (!Number.isFinite(t) || t <= 0 || !segments || segments.length === 0) {
    return 0;
  }
  let playAcc = 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.keep) {
      if (t <= seg.start) return playAcc;
      if (t < seg.end) return playAcc + (t - seg.start);
      playAcc += Math.max(0, seg.end - seg.start);
    } else if (t < seg.end) {
      return playAcc;
    }
  }
  return playAcc;
}

/**
 * Bidirectional Dual-Timeline Mapping (Filmora FFSilenceDetectionPlayheadConnector):
 * Maps PlayTimeline (compacted time `pt`) -> PreviewTimeline (source video time `t`).
 */
export function playTimeToPreviewTime(pt, segments) {
  if (!segments || segments.length === 0) return 0;
  const target = Math.max(0, Number(pt) || 0);
  let playAcc = 0;
  let lastKeepEnd = 0;
  let foundAnyKeep = false;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg.keep) continue;
    foundAnyKeep = true;
    const dur = Math.max(0, seg.end - seg.start);
    if (target <= playAcc + dur + 1e-9) {
      return Math.min(seg.end, seg.start + Math.max(0, target - playAcc));
    }
    playAcc += dur;
    lastKeepEnd = seg.end;
  }

  return foundAnyKeep ? lastKeepEnd : 0;
}
