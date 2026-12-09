/**
 * SilentCut Studio — Browser & NLE Exporters
 *
 * - CMX 3600 EDL export (true FPS, * FROM CLIP NAME, revoked Blob URL)
 * - FCPXML v1.10 export (Premiere Pro, DaVinci Resolve, Final Cut Pro)
 * - Instant lossless 16-bit WAV export for audio-only files with 8ms cosine qsin fades
 * - Continuous MediaRecorder browser video export (NO pause/resume A/V desync!)
 *   with GainNode 8ms micro-fades and clean Abort support
 */

function sanitizeBaseName(name) {
  const base = String(name || 'silentcut_media')
    .replace(/^.*[\\/]/, '')
    .replace(/\.[^.]+$/, '')
    .replace(/[^\w\- ]+/g, '_')
    .trim();
  return base || 'silentcut_media';
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/**
 * Format seconds as SMPTE non-drop-frame timecode HH:MM:SS:FF using true fps.
 */
export function formatSmpte(sec, fps = 30) {
  const safeFps = Math.max(1, Math.min(240, Math.round(fps || 30)));
  const totalFrames = Math.max(0, Math.round((Number(sec) || 0) * safeFps));
  const ff = totalFrames % safeFps;
  const totalSec = Math.floor(totalFrames / safeFps);
  const ss = totalSec % 60;
  const mm = Math.floor(totalSec / 60) % 60;
  const hh = Math.floor(totalSec / 3600);
  return (
    `${String(hh).padStart(2, '0')}:` +
    `${String(mm).padStart(2, '0')}:` +
    `${String(ss).padStart(2, '0')}:` +
    `${String(ff).padStart(2, '0')}`
  );
}

/**
 * Export CMX 3600 EDL for DaVinci Resolve / Premiere Pro.
 */
export function exportEdl(segments, fps = 30, mediaName = 'media.mp4', hasVideo = true) {
  const keeps = (segments || []).filter((s) => s.keep && s.end - s.start > 0.005);
  if (!keeps.length) return false;

  const cleanFileName = String(mediaName || 'media.mp4').replace(/^.*[\\/]/, '');
  const baseName = sanitizeBaseName(cleanFileName);
  const trackMode = hasVideo ? 'AA/V' : 'AA  ';
  const safeFps = Math.max(1, Math.min(240, Number(fps) || 30));

  const lines = [
    `TITLE: ${baseName.toUpperCase()}`,
    'FCM: NON-DROP FRAME',
    '',
  ];

  let recCursor = 0;
  keeps.forEach((seg, i) => {
    const dur = seg.end - seg.start;
    const eventNum = String(i + 1).padStart(3, '0');
    lines.push(
      `${eventNum}  AX       ${trackMode}  C        ` +
      `${formatSmpte(seg.start, safeFps)} ${formatSmpte(seg.end, safeFps)} ` +
      `${formatSmpte(recCursor, safeFps)} ${formatSmpte(recCursor + dur, safeFps)}`
    );
    lines.push(`* FROM CLIP NAME: ${cleanFileName}`);
    lines.push('');
    recCursor += dur;
  });

  const blob = new Blob([lines.join('\r\n')], { type: 'text/plain;charset=utf-8' });
  triggerBlobDownload(blob, `${baseName}_autocut.edl`);
  return true;
}

/**
 * Rational timebase representation for FCPXML.
 */
function getRationalFrameSpec(fps) {
  const f = Number(fps) || 30;
  if (Math.abs(f - 23.976) < 0.05) return { frameNum: 1001, timeScale: 24000, label: '2398p' };
  if (Math.abs(f - 29.97) < 0.05) return { frameNum: 1001, timeScale: 30000, label: '2997p' };
  if (Math.abs(f - 59.94) < 0.05) return { frameNum: 1001, timeScale: 60000, label: '5994p' };
  const intFps = Math.max(1, Math.min(240, Math.round(f)));
  return { frameNum: 1, timeScale: intFps, label: `${intFps}p` };
}

function toRationalSec(sec, frameNum, timeScale) {
  const frames = Math.max(0, Math.round((Number(sec) || 0) * (timeScale / frameNum)));
  return `${frames * frameNum}/${timeScale}s`;
}

/**
 * Export FCPXML v1.10 compatible with Final Cut Pro, DaVinci Resolve, and Premiere Pro.
 */
export function exportFcpxml(segments, mediaInfo = {}) {
  const keeps = (segments || []).filter((s) => s.keep && s.end - s.start > 0.005);
  if (!keeps.length) return false;

  const {
    fps = 30,
    duration = 0,
    width = 1920,
    height = 1080,
    hasVideo = true,
    hasAudio = true,
    mediaName = 'media.mp4',
    fileUrl = '',
    sampleRate = 48000,
    channels = 2,
  } = mediaInfo;

  const cleanFileName = String(mediaName || 'media.mp4').replace(/^.*[\\/]/, '');
  const baseName = sanitizeBaseName(cleanFileName);
  const { frameNum, timeScale, label } = getRationalFrameSpec(fps);
  const frameDuration = `${frameNum}/${timeScale}s`;

  const assetSrc = fileUrl || `file:///${encodeURIComponent(cleanFileName)}`;
  const srcDurationRat = toRationalSec(duration || keeps[keeps.length - 1].end, frameNum, timeScale);
  const totalOutSec = keeps.reduce((acc, s) => acc + (s.end - s.start), 0);
  const seqDurationRat = toRationalSec(totalOutSec, frameNum, timeScale);

  const w = width > 0 ? width : 1920;
  const h = height > 0 ? height : 1080;
  const formatName = `FFVideoFormat${h}${label}`;

  let offsetFrames = 0;
  const clipNodes = keeps.map((seg, idx) => {
    const startFrames = Math.max(0, Math.round(seg.start * (timeScale / frameNum)));
    const endFrames = Math.max(startFrames + 1, Math.round(seg.end * (timeScale / frameNum)));
    const durFrames = endFrames - startFrames;

    const offsetStr = `${offsetFrames * frameNum}/${timeScale}s`;
    const startStr = `${startFrames * frameNum}/${timeScale}s`;
    const durStr = `${durFrames * frameNum}/${timeScale}s`;
    offsetFrames += durFrames;

    const clipName = escapeXml(`${baseName}_clip_${String(idx + 1).padStart(3, '0')}`);
    return (
      `            <asset-clip ref="r2" offset="${offsetStr}" name="${clipName}" ` +
      `start="${startStr}" duration="${durStr}" format="r1" tcFormat="NDF" />`
    );
  });

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE fcpxml>',
    '<fcpxml version="1.10">',
    '  <resources>',
    `    <format id="r1" name="${escapeXml(formatName)}" frameDuration="${frameDuration}" width="${w}" height="${h}" />`,
    `    <asset id="r2" name="${escapeXml(cleanFileName)}" start="0s" duration="${srcDurationRat}" ` +
      `hasVideo="${hasVideo ? '1' : '0'}" format="r1" hasAudio="${hasAudio ? '1' : '0'}" ` +
      `audioSources="${hasAudio ? '1' : '0'}" audioChannels="${channels || 2}" audioRate="${sampleRate || 48000}">`,
    `      <media-rep kind="original-media" src="${escapeXml(assetSrc)}" />`,
    '    </asset>',
    '  </resources>',
    '  <library>',
    `    <event name="SilentCut Studio">`,
    `      <project name="${escapeXml(baseName)}_AutoCut">`,
    `        <sequence format="r1" duration="${seqDurationRat}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">`,
    '          <spine>',
    ...clipNodes,
    '          </spine>',
    '        </sequence>',
    '      </project>',
    '    </event>',
    '  </library>',
    '</fcpxml>',
    '',
  ].join('\n');

  const blob = new Blob([xml], { type: 'application/xml;charset=utf-8' });
  triggerBlobDownload(blob, `${baseName}_autocut.fcpxml`);
  return true;
}

/**
 * Instant lossless 16-bit PCM WAV export for audio-only files in browser
 * with exact 8ms quarter-sine (qsin) micro-fades on every kept segment.
 */
export function encodeWavWithFades(audioBuffer, keeps) {
  const sampleRate = audioBuffer.sampleRate;
  const numChannels = Math.min(2, audioBuffer.numberOfChannels);
  const srcChannels = [];
  for (let c = 0; c < numChannels; c++) {
    srcChannels.push(audioBuffer.getChannelData(c));
  }

  const ranges = [];
  let totalOutFrames = 0;
  for (const seg of keeps) {
    const startIdx = Math.max(0, Math.min(audioBuffer.length, Math.floor(seg.start * sampleRate)));
    const endIdx = Math.max(startIdx, Math.min(audioBuffer.length, Math.ceil(seg.end * sampleRate)));
    const len = endIdx - startIdx;
    if (len > 0) {
      ranges.push({ startIdx, len });
      totalOutFrames += len;
    }
  }

  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataBytes = totalOutFrames * blockAlign;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  let writeOffset = 44;
  const halfPi = Math.PI * 0.5;

  for (const r of ranges) {
    const fadeSamples = Math.min(Math.floor(0.008 * sampleRate), Math.floor(r.len / 3));
    for (let i = 0; i < r.len; i++) {
      let gain = 1;
      if (fadeSamples > 0) {
        if (i < fadeSamples) {
          gain = Math.sin((i / fadeSamples) * halfPi); // qsin fade-in
        } else if (i >= r.len - fadeSamples) {
          const rem = r.len - 1 - i;
          gain = Math.sin((rem / fadeSamples) * halfPi); // qsin fade-out
        }
      }

      const srcPos = r.startIdx + i;
      for (let c = 0; c < numChannels; c++) {
        const clamped = Math.max(-1, Math.min(1, srcChannels[c][srcPos] * gain));
        const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
        view.setInt16(writeOffset, int16, true);
        writeOffset += 2;
      }
    }
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * Pick best browser MediaRecorder MIME type & matching extension.
 */
function pickRecorderMime(hasAudio) {
  const candidates = hasAudio
    ? [
        { mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', ext: 'mp4' },
        { mimeType: 'video/webm;codecs=vp9,opus', ext: 'webm' },
        { mimeType: 'video/webm;codecs=vp8,opus', ext: 'webm' },
        { mimeType: 'video/webm', ext: 'webm' },
      ]
    : [
        { mimeType: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' },
        { mimeType: 'video/webm;codecs=vp9', ext: 'webm' },
        { mimeType: 'video/webm;codecs=vp8', ext: 'webm' },
        { mimeType: 'video/webm', ext: 'webm' },
      ];

  for (const c of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(c.mimeType)) {
      return c;
    }
  }
  return { mimeType: 'video/webm', ext: 'webm' };
}

/**
 * Browser client-side export:
 * - Audio-only: instant lossless .wav with 8ms qsin fades (<1s!)
 * - Video: continuous MediaRecorder stream (NEVER recorder.pause()/resume()!)
 *   drawing active kept frames + GainNode 8ms micro-fades on clip transitions,
 *   matching source resolution and clean cancellation.
 */
export async function exportInBrowser({
  videoSrc,
  keeps,
  fps = 30,
  mediaName = 'video.mp4',
  hasVideo = true,
  hasAudio = true,
  audioBuffer = null,
  onProgress = () => {},
  shouldAbort = () => false,
}) {
  const baseName = sanitizeBaseName(mediaName);

  // Fast-path: Audio-only instant lossless WAV export
  if (!hasVideo && audioBuffer) {
    onProgress(15, 'Rendering lossless WAV with 8ms micro-fades...');
    await new Promise((r) => setTimeout(r, 20));
    if (shouldAbort()) return { aborted: true };
    const wavBlob = encodeWavWithFades(audioBuffer, keeps);
    if (shouldAbort()) return { aborted: true };
    const filename = `${baseName}_autocut.wav`;
    triggerBlobDownload(wavBlob, filename);
    onProgress(100, `Downloaded ${filename}`);
    return { aborted: false, filename };
  }

  onProgress(2, 'Initializing local video + audio stream...');

  const v = document.createElement('video');
  v.src = videoSrc;
  v.crossOrigin = 'anonymous';
  v.playsInline = true;
  v.preload = 'auto';

  await new Promise((resolve, reject) => {
    v.onloadedmetadata = resolve;
    v.onerror = () => reject(new Error('Failed to load source media for browser export.'));
  });

  if (shouldAbort()) {
    v.src = '';
    return { aborted: true };
  }

  const width = v.videoWidth || 1280;
  const height = v.videoHeight || 720;
  const targetFps = Math.max(24, Math.min(60, Math.round(fps || 30)));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, width, height);

  let audioCtx = null;
  let gainNode = null;
  let silentKeepAlive = null;
  const tracks = [];

  const canvasStream = canvas.captureStream(targetFps);
  tracks.push(...canvasStream.getVideoTracks());

  if (hasAudio) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AudioCtx();
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }
    const source = audioCtx.createMediaElementSource(v);
    gainNode = audioCtx.createGain();
    gainNode.gain.setValueAtTime(0, audioCtx.currentTime);
    const dest = audioCtx.createMediaStreamDestination();

    // Keep-alive zero signal prevents audio track stalls during brief seeks
    silentKeepAlive = audioCtx.createConstantSource();
    const zeroGain = audioCtx.createGain();
    zeroGain.gain.value = 0;
    silentKeepAlive.connect(zeroGain);
    zeroGain.connect(dest);
    silentKeepAlive.start();

    source.connect(gainNode);
    gainNode.connect(dest);
    tracks.push(...dest.stream.getAudioTracks());
  } else {
    v.muted = true;
  }

  const combined = new MediaStream(tracks);
  const { mimeType, ext } = pickRecorderMime(hasAudio);
  const pixelCount = width * height;
  const videoBitsPerSecond = pixelCount >= 1920 * 1080 ? 8_000_000 : 5_000_000;

  const recorder = new MediaRecorder(combined, { mimeType, videoBitsPerSecond });
  const chunks = [];
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  const totalKeepDur = keeps.reduce((acc, s) => acc + Math.max(0, s.end - s.start), 0);
  let completedDur = 0;
  let rafId = 0;
  let active = true;

  // Helper to seek reliably with abort polling
  const seekVideoTo = (targetSec) =>
    new Promise((resolve) => {
      if (Math.abs(v.currentTime - targetSec) < 0.015) {
        resolve();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        v.removeEventListener('seeked', done);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, 1200);
      v.addEventListener('seeked', done, { once: true });
      v.currentTime = targetSec;
    });

  try {
    // Seek to first clip before starting continuous MediaRecorder
    await seekVideoTo(keeps[0].start);
    if (shouldAbort()) return { aborted: true };
    ctx.drawImage(v, 0, 0, width, height);

    // Continuous draw loop keeps frames smoothly refreshed while active
    const keepDrawing = () => {
      if (!active) return;
      if (!v.paused && v.readyState >= 2) {
        ctx.drawImage(v, 0, 0, width, height);
      }
      rafId = requestAnimationFrame(keepDrawing);
    };

    // Start MediaRecorder ONCE — never call pause()/resume()!
    recorder.start(250);
    rafId = requestAnimationFrame(keepDrawing);

    for (let i = 0; i < keeps.length; i++) {
      if (shouldAbort()) break;
      const seg = keeps[i];
      const segDur = Math.max(0.01, seg.end - seg.start);
      const fadeSec = Math.min(0.008, segDur / 3);

      if (i > 0) {
        await seekVideoTo(seg.start);
        if (shouldAbort()) break;
        if (v.readyState >= 2) {
          ctx.drawImage(v, 0, 0, width, height);
        }
      }

      if (gainNode && audioCtx) {
        const now = audioCtx.currentTime;
        gainNode.gain.cancelScheduledValues(now);
        gainNode.gain.setValueAtTime(0, now);
        gainNode.gain.linearRampToValueAtTime(1, now + fadeSec);
      }

      await v.play();

      await new Promise((resolve) => {
        let fadedOut = false;
        const monitor = () => {
          if (shouldAbort() || v.ended || v.currentTime >= seg.end - 0.004) {
            if (gainNode && audioCtx && !fadedOut) {
              const now = audioCtx.currentTime;
              gainNode.gain.cancelScheduledValues(now);
              gainNode.gain.setValueAtTime(0, now);
            }
            v.pause();
            if (v.readyState >= 2) {
              ctx.drawImage(v, 0, 0, width, height);
            }
            resolve();
            return;
          }

          const remaining = seg.end - v.currentTime;
          if (!fadedOut && gainNode && audioCtx && remaining <= fadeSec + 0.012) {
            fadedOut = true;
            const now = audioCtx.currentTime;
            gainNode.gain.cancelScheduledValues(now);
            gainNode.gain.setValueAtTime(gainNode.gain.value, now);
            gainNode.gain.linearRampToValueAtTime(0, now + Math.max(0.002, Math.min(fadeSec, remaining)));
          }

          const elapsed = Math.max(0, Math.min(segDur, v.currentTime - seg.start));
          const pct = Math.min(99, Math.round(((completedDur + elapsed) / Math.max(0.01, totalKeepDur)) * 100));
          onProgress(pct, `Recording clip ${i + 1} / ${keeps.length} (${pct}%)`);
          requestAnimationFrame(monitor);
        };
        requestAnimationFrame(monitor);
      });

      completedDur += segDur;
    }

    active = false;
    cancelAnimationFrame(rafId);
    v.pause();

    if (recorder.state !== 'inactive') {
      await new Promise((resolve) => {
        recorder.onstop = resolve;
        recorder.stop();
      });
    }
  } finally {
    active = false;
    cancelAnimationFrame(rafId);
    v.pause();
    v.src = '';
    tracks.forEach((t) => t.stop());
    if (silentKeepAlive) {
      try {
        silentKeepAlive.stop();
      } catch (_) {}
    }
    if (audioCtx && audioCtx.state !== 'closed') {
      await audioCtx.close().catch(() => {});
    }
  }

  if (shouldAbort()) {
    return { aborted: true };
  }

  const blob = new Blob(chunks, { type: mimeType });
  const filename = `${baseName}_autocut.${ext}`;
  triggerBlobDownload(blob, filename);
  onProgress(100, `Downloaded ${filename}`);
  return { aborted: false, filename };
}
