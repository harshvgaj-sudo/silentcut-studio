const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { spawn } = require('child_process');

let mainWindow = null;
let activeExportProc = null;
let activeWaveformProc = null;
let exportCancelled = false;
let cachedCapabilities = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1020,
    minHeight: 700,
    backgroundColor: '#181C1F',
    titleBarStyle: 'default',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url && /^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  mainWindow.loadFile('index.html');
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

function killChildSafe(proc) {
  if (!proc || proc.killed) return;
  try {
    proc.kill('SIGKILL');
  } catch (_) {}
}

app.on('before-quit', () => {
  exportCancelled = true;
  killChildSafe(activeExportProc);
  killChildSafe(activeWaveformProc);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// Safe local file URL helper (handles #, %, ?, spaces, Unicode cleanly)
ipcMain.on('util:toFileUrl', (event, filePath) => {
  try {
    event.returnValue = filePath ? pathToFileURL(String(filePath)).href : '';
  } catch (_) {
    event.returnValue = '';
  }
});

// Open media file dialog (video + audio)
ipcMain.handle('dialog:openVideo', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Select Video or Audio File',
    properties: ['openFile'],
    filters: [
      {
        name: 'Media Files (Video & Audio)',
        extensions: ['mp4', 'mov', 'mkv', 'avi', 'webm', 'm4v', 'ts', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus'],
      },
      { name: 'Videos', extensions: ['mp4', 'mov', 'mkv', 'avi', 'webm', 'm4v', 'ts'] },
      { name: 'Audio', extensions: ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus'] },
      { name: 'All Files', extensions: ['*'] },
    ],
  });
  if (res.canceled || !res.filePaths.length) return null;
  return res.filePaths[0];
});

// Save media file dialog
ipcMain.handle('dialog:saveVideo', async (_event, opts) => {
  const isObj = opts && typeof opts === 'object';
  const defaultPath = isObj ? opts.defaultPath : opts;
  const isAudioOnly = isObj ? !!opts.isAudioOnly : false;
  const filters = isAudioOnly
    ? [
        { name: 'M4A Audio (AAC)', extensions: ['m4a'] },
        { name: 'WAV Lossless Audio', extensions: ['wav'] },
        { name: 'MP3 Audio', extensions: ['mp3'] },
      ]
    : [{ name: 'MP4 Video', extensions: ['mp4'] }];

  const res = await dialog.showSaveDialog(mainWindow, {
    title: isAudioOnly ? 'Save Auto-Cut Audio' : 'Save Auto-Cut Video',
    defaultPath: defaultPath || (isAudioOnly ? 'output_autocut.m4a' : 'output_autocut.mp4'),
    filters,
  });
  if (res.canceled || !res.filePath) return null;
  return res.filePath;
});

// Reveal file in Explorer
ipcMain.handle('shell:showItemInFolder', (_event, filePath) => {
  if (filePath) shell.showItemInFolder(filePath);
});

// Helper: run short command with error handling and timeout
function runQuickCommand(cmd, args, timeoutMs = 6000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let proc;

    try {
      proc = spawn(cmd, args, { windowsHide: true });
    } catch (err) {
      return resolve({ ok: false, code: -1, stdout: '', stderr: err.message });
    }

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        killChildSafe(proc);
        resolve({ ok: false, code: -1, stdout, stderr: 'Timed out' });
      }
    }, timeoutMs);

    proc.stdout.on('data', (d) => (stdout += d.toString()));
    proc.stderr.on('data', (d) => (stderr += d.toString()));
    proc.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, code: -1, stdout, stderr: err.message });
      }
    });
    proc.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ ok: code === 0, code, stdout, stderr });
      }
    });
  });
}

// Probe FFmpeg & NVIDIA NVENC capabilities (cached)
ipcMain.handle('video:checkCapabilities', async () => {
  if (cachedCapabilities) return cachedCapabilities;

  const encRes = await runQuickCommand('ffmpeg', ['-hide_banner', '-encoders'], 6000);
  const ffmpegAvailable = encRes.ok;
  let nvencAvailable = false;

  if (ffmpegAvailable && /\bh264_nvenc\b/.test(encRes.stdout)) {
    // Verify real NVENC hardware driver availability on a tiny 1-frame null encode
    const hwProbe = await runQuickCommand(
      'ffmpeg',
      [
        '-v', 'error',
        '-f', 'lavfi',
        '-i', 'color=c=black:s=256x256:d=0.04',
        '-frames:v', '1',
        '-c:v', 'h264_nvenc',
        '-f', 'null',
        '-',
      ],
      5000
    );
    nvencAvailable = hwProbe.ok;
  }

  cachedCapabilities = { ffmpegAvailable, nvencAvailable };
  return cachedCapabilities;
});

function parseFrameRate(rateStr) {
  if (!rateStr || typeof rateStr !== 'string' || !rateStr.includes('/')) return null;
  const parts = rateStr.split('/');
  const num = Number(parts[0]);
  const den = Number(parts[1]);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0 || num <= 0) return null;
  const val = num / den;
  if (val < 1 || val > 240) return null;
  return Math.round(val * 100) / 100;
}

// Probe media metadata via ffprobe (avg_frame_rate bounded 1..240, fallback r_frame_rate -> 30)
ipcMain.handle('video:probe', (_event, filePath) => {
  return new Promise((resolve, reject) => {
    const args = [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath,
    ];
    let proc;
    try {
      proc = spawn('ffprobe', args, { windowsHide: true });
    } catch (err) {
      return reject(new Error(`Failed to spawn ffprobe: ${err.message}`));
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    proc.stdout.on('data', (d) => (stdout += d.toString()));
    proc.stderr.on('data', (d) => (stderr += d.toString()));
    proc.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(new Error(`ffprobe unavailable: ${err.message}`));
      }
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0) {
        return reject(new Error(`ffprobe failed (code ${code}): ${stderr.slice(-300)}`));
      }
      try {
        const data = JSON.parse(stdout);
        const streams = data.streams || [];
        const vStream = streams.find(
          (s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic === 1)
        );
        const aStream = streams.find((s) => s.codec_type === 'audio');

        const duration = parseFloat(
          data.format?.duration || vStream?.duration || aStream?.duration || 0
        );
        const bitrate = parseInt(vStream?.bit_rate || data.format?.bit_rate || 0, 10) || 0;
        const fps =
          parseFrameRate(vStream?.avg_frame_rate) ||
          parseFrameRate(vStream?.r_frame_rate) ||
          30;

        resolve({
          duration: Number.isFinite(duration) ? duration : 0,
          width: vStream?.width || 0,
          height: vStream?.height || 0,
          fps,
          bitrate,
          videoCodec: vStream?.codec_name || 'none',
          audioCodec: aStream?.codec_name || 'none',
          hasVideo: !!vStream,
          hasAudio: !!aStream,
          sampleRate: parseInt(aStream?.sample_rate || 48000, 10) || 48000,
          channels: parseInt(aStream?.channels || 2, 10) || 2,
        });
      } catch (err) {
        reject(err);
      }
    });
  });
});

// 2nd-order Butterworth 85 Hz High-Pass Filter (matches src/dsp/audio-engine.js)
function createButterworthHPF85(sampleRate = 44100, cutoffHz = 85) {
  const w0 = (2 * Math.PI * cutoffHz) / sampleRate;
  const cosw0 = Math.cos(w0);
  const sinw0 = Math.sin(w0);
  const alpha = sinw0 / Math.SQRT2;
  const a0 = 1 + alpha;
  const b0 = ((1 + cosw0) * 0.5) / a0;
  const b1 = -(1 + cosw0) / a0;
  const b2 = ((1 + cosw0) * 0.5) / a0;
  const a1 = (-2 * cosw0) / a0;
  const a2 = (1 - alpha) / a0;

  let z1 = 0;
  let z2 = 0;
  return (x) => {
    const y = b0 * x + z1;
    z1 = b1 * x - a1 * y + z2;
    z2 = b2 * x - a2 * y;
    return y;
  };
}

// Zero-OOM Audio Waveform Streaming via FFmpeg PCM pipe
// Computes 150 peaks/sec visual sqrt peaks (0..1) and 25 fps detection sqrt peaks (0..100)
// in BOTH 85 Hz Butterworth HPF-filtered AND unfiltered raw arrays in a single streaming pass!
ipcMain.handle('video:extractWaveform', (event, opts) => {
  const filePath = typeof opts === 'string' ? opts : opts?.filePath;
  const expectedDuration = typeof opts === 'object' ? Number(opts?.duration) || 0 : 0;

  if (!filePath) return Promise.reject(new Error('Missing filePath for waveform extraction.'));

  // Cancel previous waveform job if user switches files rapidly
  if (activeWaveformProc) {
    killChildSafe(activeWaveformProc);
    activeWaveformProc = null;
  }

  return new Promise((resolve, reject) => {
    const SAMPLE_RATE = 44100;
    const VISUAL_RATE = 150;
    const DETECT_RATE = 25;
    const VISUAL_STEP = SAMPLE_RATE / VISUAL_RATE; // Exact integer: 294 frames
    const DETECT_STEP = SAMPLE_RATE / DETECT_RATE; // Exact integer: 1764 frames

    const args = [
      '-v', 'error',
      '-vn',
      '-i', filePath,
      '-ac', '2',
      '-ar', String(SAMPLE_RATE),
      '-f', 's16le',
      'pipe:1',
    ];

    let proc;
    try {
      proc = spawn('ffmpeg', args, { windowsHide: true });
    } catch (err) {
      return reject(new Error(`Failed to spawn ffmpeg for waveform: ${err.message}`));
    }

    activeWaveformProc = proc;
    let settled = false;
    let stderr = '';

    const hpfL = createButterworthHPF85(SAMPLE_RATE, 85);
    const hpfR = createButterworthHPF85(SAMPLE_RATE, 85);

    const visualFiltered = [];
    const detectFiltered = [];
    const visualRaw = [];
    const detectRaw = [];

    let vCount = 0;
    let dCount = 0;
    let vMaxFilt = 0;
    let vMaxRaw = 0;
    let dMaxFilt = 0;
    let dMaxRaw = 0;
    let totalFrames = 0;
    let lastProgressAt = 0;
    let remainder = Buffer.alloc(0);

    const INV_INT16 = 1 / 32768;

    proc.stdout.on('data', (chunk) => {
      const buf = remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk;
      const frameBytes = 4; // 2 channels * 2 bytes (s16le)
      const fullBytes = buf.length - (buf.length % frameBytes);
      remainder = fullBytes < buf.length ? buf.subarray(fullBytes) : Buffer.alloc(0);

      for (let off = 0; off < fullBytes; off += 4) {
        const l = buf.readInt16LE(off) * INV_INT16;
        const r = buf.readInt16LE(off + 2) * INV_INT16;

        // Per-channel max absolute amplitude (NO (L+R)*0.5 phase cancellation)
        const absRawL = l < 0 ? -l : l;
        const absRawR = r < 0 ? -r : r;
        const rawPeak = absRawL > absRawR ? absRawL : absRawR;

        const fL = hpfL(l);
        const fR = hpfR(r);
        const absFL = fL < 0 ? -fL : fL;
        const absFR = fR < 0 ? -fR : fR;
        const filtPeak = absFL > absFR ? absFL : absFR;

        if (filtPeak > vMaxFilt) vMaxFilt = filtPeak;
        if (rawPeak > vMaxRaw) vMaxRaw = rawPeak;
        if (filtPeak > dMaxFilt) dMaxFilt = filtPeak;
        if (rawPeak > dMaxRaw) dMaxRaw = rawPeak;

        vCount += 1;
        if (vCount === VISUAL_STEP) {
          visualFiltered.push(Math.min(1, Math.sqrt(Math.min(1, vMaxFilt))));
          visualRaw.push(Math.min(1, Math.sqrt(Math.min(1, vMaxRaw))));
          vCount = 0;
          vMaxFilt = 0;
          vMaxRaw = 0;
        }

        dCount += 1;
        if (dCount === DETECT_STEP) {
          detectFiltered.push(Math.min(100, Math.sqrt(Math.min(1, dMaxFilt)) * 100));
          detectRaw.push(Math.min(100, Math.sqrt(Math.min(1, dMaxRaw)) * 100));
          dCount = 0;
          dMaxFilt = 0;
          dMaxRaw = 0;
        }

        totalFrames += 1;
      }

      if (expectedDuration > 0) {
        const now = Date.now();
        if (now - lastProgressAt > 120) {
          lastProgressAt = now;
          const pct = Math.min(99, Math.round(((totalFrames / SAMPLE_RATE) / expectedDuration) * 100));
          try {
            event.sender.send('waveform:progress', { percent: pct });
          } catch (_) {}
        }
      }
    });

    proc.stderr.on('data', (d) => {
      if (stderr.length < 4000) stderr += d.toString();
    });

    proc.on('error', (err) => {
      if (activeWaveformProc === proc) activeWaveformProc = null;
      if (!settled) {
        settled = true;
        reject(new Error(`FFmpeg waveform process error: ${err.message}`));
      }
    });

    proc.on('close', (code) => {
      if (activeWaveformProc === proc) activeWaveformProc = null;
      if (settled) return;
      settled = true;

      if (code !== 0 && totalFrames === 0) {
        return reject(new Error(`FFmpeg waveform extraction failed (code ${code}): ${stderr.slice(-300)}`));
      }

      // Flush final partial buckets
      if (vCount > 0) {
        visualFiltered.push(Math.min(1, Math.sqrt(Math.min(1, vMaxFilt))));
        visualRaw.push(Math.min(1, Math.sqrt(Math.min(1, vMaxRaw))));
      }
      if (dCount > 0) {
        detectFiltered.push(Math.min(100, Math.sqrt(Math.min(1, dMaxFilt)) * 100));
        detectRaw.push(Math.min(100, Math.sqrt(Math.min(1, dMaxRaw)) * 100));
      }

      try {
        event.sender.send('waveform:progress', { percent: 100 });
      } catch (_) {}

      resolve({
        duration: totalFrames / SAMPLE_RATE,
        visualPeaks: Float32Array.from(visualFiltered),
        detectPeaks: Float32Array.from(detectFiltered),
        visualPeaksRaw: Float32Array.from(visualRaw),
        detectPeaksRaw: Float32Array.from(detectRaw),
        visualRate: VISUAL_RATE,
        detectRate: DETECT_RATE,
      });
    });
  });
});

// Parse the LATEST FFmpeg time=HH:MM:SS.ms occurrence in a stderr chunk
function parseLatestFfmpegTime(str) {
  const re = /time=(\d+):(\d+):([\d.]+)/g;
  let match;
  let lastSec = null;
  while ((match = re.exec(str)) !== null) {
    lastSec =
      parseInt(match[1], 10) * 3600 +
      parseInt(match[2], 10) * 60 +
      parseFloat(match[3]);
  }
  return lastSec;
}

// Build filter_complex graph for a batch of kept segments with 8ms qsin micro-fades
function buildSegmentFilterGraph(segs, { hasVideo, hasAudio, offsetSec = 0 }) {
  const parts = [];
  const concatInputs = [];

  segs.forEach((seg, i) => {
    const start = Math.max(0, seg.start - offsetSec);
    const end = Math.max(start + 0.005, seg.end - offsetSec);
    const dur = Math.max(0.005, end - start);
    const sStr = start.toFixed(4);
    const eStr = end.toFixed(4);

    if (hasVideo) {
      parts.push(`[0:v]trim=start=${sStr}:end=${eStr},setpts=PTS-STARTPTS[v${i}]`);
    }
    if (hasAudio) {
      const f = Math.min(0.008, dur / 3);
      const fadeOutStart = Math.max(0, dur - f);
      parts.push(
        `[0:a]atrim=start=${sStr}:end=${eStr},asetpts=PTS-STARTPTS,` +
        `afade=t=in:st=0:d=${f.toFixed(4)}:curve=qsin,` +
        `afade=t=out:st=${fadeOutStart.toFixed(4)}:d=${f.toFixed(4)}:curve=qsin[a${i}]`
      );
    }

    if (hasVideo && hasAudio) {
      concatInputs.push(`[v${i}][a${i}]`);
    } else if (hasVideo) {
      concatInputs.push(`[v${i}]`);
    } else if (hasAudio) {
      concatInputs.push(`[a${i}]`);
    }
  });

  if (hasVideo && hasAudio) {
    parts.push(`${concatInputs.join('')}concat=n=${segs.length}:v=1:a=1[outv][outa]`);
  } else if (hasVideo) {
    parts.push(`${concatInputs.join('')}concat=n=${segs.length}:v=1:a=0[outv]`);
  } else {
    parts.push(`${concatInputs.join('')}concat=n=${segs.length}:v=0:a=1[outa]`);
  }

  return parts.join(';\n');
}

function buildEncoderArgs({ hasVideo, hasAudio, useNvenc, bitrate, outputPath, isIntermediateChunk }) {
  const args = [];
  if (hasVideo) {
    args.push('-map', '[outv]');
    if (useNvenc) {
      args.push('-c:v', 'h264_nvenc', '-pix_fmt', 'yuv420p', '-preset', 'p4', '-rc', 'vbr');
      if (bitrate && bitrate > 0) {
        const targetK = Math.max(500, Math.round(bitrate / 1000));
        args.push(
          '-b:v', `${targetK}k`,
          '-maxrate', `${Math.round(targetK * 1.25)}k`,
          '-bufsize', `${targetK * 2}k`
        );
      } else {
        args.push('-cq', '19', '-b:v', '0');
      }
    } else {
      args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'fast');
      if (bitrate && bitrate > 0) {
        const targetK = Math.max(500, Math.round(bitrate / 1000));
        args.push(
          '-b:v', `${targetK}k`,
          '-maxrate', `${Math.round(targetK * 1.25)}k`,
          '-bufsize', `${targetK * 2}k`
        );
      } else {
        args.push('-crf', '18');
      }
    }
    if (isIntermediateChunk) {
      args.push('-video_track_timescale', '90000');
    }
  }

  if (hasAudio) {
    args.push('-map', '[outa]');
    const lower = String(outputPath || '').toLowerCase();
    if (!hasVideo && lower.endsWith('.wav')) {
      args.push('-c:a', 'pcm_s16le');
    } else if (!hasVideo && lower.endsWith('.mp3')) {
      args.push('-c:a', 'libmp3lame', '-b:a', '256k');
    } else {
      args.push('-c:a', 'aac', '-b:a', '192k');
      if (isIntermediateChunk) {
        args.push('-ar', '48000', '-ac', '2');
      }
    }
  }

  const lowerOut = String(outputPath || '').toLowerCase();
  if (!isIntermediateChunk && (lowerOut.endsWith('.mp4') || lowerOut.endsWith('.m4a') || lowerOut.endsWith('.mov'))) {
    args.push('-movflags', '+faststart');
  }

  return args;
}

function spawnFfmpegStep(args, onTime) {
  return new Promise((resolve, reject) => {
    if (exportCancelled) return reject(new Error('Export cancelled by user.'));

    let proc;
    try {
      proc = spawn('ffmpeg', args, { windowsHide: true });
    } catch (err) {
      return reject(new Error(`Failed to spawn ffmpeg: ${err.message}`));
    }

    activeExportProc = proc;
    let stderr = '';
    let settled = false;

    proc.stderr.on('data', (d) => {
      const chunk = d.toString();
      stderr += chunk;
      if (stderr.length > 16000) stderr = stderr.slice(-8000);
      if (onTime) {
        const t = parseLatestFfmpegTime(chunk);
        if (t !== null) onTime(t);
      }
    });

    proc.on('error', (err) => {
      if (activeExportProc === proc) activeExportProc = null;
      if (!settled) {
        settled = true;
        reject(new Error(`FFmpeg process error: ${err.message}`));
      }
    });

    proc.on('close', (code) => {
      if (activeExportProc === proc) activeExportProc = null;
      if (settled) return;
      settled = true;
      if (exportCancelled) {
        return reject(new Error('Export cancelled by user.'));
      }
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`FFmpeg failed (code ${code}): ${stderr.slice(-500)}`));
      }
    });
  });
}

// Bulletproof FFmpeg Export:
// - ALWAYS uses -filter_complex_script in os.tmpdir() (fixes Windows 8191-char limit!)
// - Sequential 20-segment chunking + lossless concat when enabled.length > 24 (zero OOM!)
// - 8ms qsin micro-fades on every kept audio segment (zero audio pops!)
// - Handles video+audio, video-only (mute), and audio-only cleanly!
// - Cleans up temp files in finally & deletes partial output on cancel/error!
ipcMain.handle('video:export', async (event, opts) => {
  const {
    filePath,
    outputPath,
    segments,
    bitrate = 0,
    useNvenc = false,
    hasVideo = true,
    hasAudio = true,
  } = opts || {};

  const enabled = (segments || []).filter(
    (s) => s.enabled !== false && s.keep !== false && (s.end - s.start) > 0.005
  );
  if (enabled.length === 0) {
    throw new Error('No audible segments selected to export.');
  }
  if (!hasVideo && !hasAudio) {
    throw new Error('Source media contains neither video nor audio streams.');
  }

  // Respect real NVENC capability so non-NVIDIA PCs cleanly fall back to libx264
  let effectiveNvenc = !!useNvenc && hasVideo;
  if (effectiveNvenc && cachedCapabilities && !cachedCapabilities.nvencAvailable) {
    effectiveNvenc = false;
  }

  exportCancelled = false;
  const totalOutDuration = enabled.reduce((acc, s) => acc + (s.end - s.start), 0);
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'silentcut-exp-'));

  const emitProgress = (percent, stage) => {
    try {
      event.sender.send('export:progress', {
        percent: Math.max(0, Math.min(100, Math.round(percent))),
        stage,
      });
    } catch (_) {}
  };

  try {
    if (enabled.length <= 24) {
      // Single-pass export using -filter_complex_script
      const scriptPath = path.join(tmpDir, 'filter.txt');
      const filterGraph = buildSegmentFilterGraph(enabled, { hasVideo, hasAudio, offsetSec: 0 });
      await fs.promises.writeFile(scriptPath, filterGraph, 'utf8');

      const args = [
        '-y',
        '-i', filePath,
        '-filter_complex_script', scriptPath,
        ...buildEncoderArgs({
          hasVideo,
          hasAudio,
          useNvenc: effectiveNvenc,
          bitrate,
          outputPath,
          isIntermediateChunk: false,
        }),
        outputPath,
      ];

      emitProgress(1, `Encoding ${enabled.length} clips (${effectiveNvenc ? 'NVENC' : hasVideo ? 'libx264' : 'Audio'})...`);
      await spawnFfmpegStep(args, (t) => {
        if (totalOutDuration > 0) {
          emitProgress(Math.min(99, (t / totalOutDuration) * 100), 'Rendering...');
        }
      });
    } else {
      // Chunked sequential export (20 segments per batch) + lossless concat stitch
      const CHUNK_SIZE = 20;
      const chunkFiles = [];
      const lowerOut = String(outputPath || '').toLowerCase();
      const chunkExt = hasVideo
        ? '.mp4'
        : lowerOut.endsWith('.wav')
          ? '.wav'
          : lowerOut.endsWith('.mp3')
            ? '.mp3'
            : '.m4a';

      const totalChunks = Math.ceil(enabled.length / CHUNK_SIZE);
      let completedDur = 0;

      for (let c = 0; c < totalChunks; c++) {
        if (exportCancelled) throw new Error('Export cancelled by user.');

        const chunkSegs = enabled.slice(c * CHUNK_SIZE, (c + 1) * CHUNK_SIZE);
        const chunkDur = chunkSegs.reduce((acc, s) => acc + (s.end - s.start), 0);
        const chunkOut = path.join(tmpDir, `chunk_${String(c).padStart(4, '0')}${chunkExt}`);
        const scriptPath = path.join(tmpDir, `filter_${c}.txt`);

        // Fast input windowing with 2s pre-roll so FFmpeg skips untouched parts of long videos
        const rawWinStart = Math.max(0, chunkSegs[0].start - 2.0);
        const effectiveWinStart = rawWinStart > 0.5 ? rawWinStart : 0;
        const winEnd = chunkSegs[chunkSegs.length - 1].end + 0.5;
        const winDur = Math.max(0.1, winEnd - effectiveWinStart);

        const filterGraph = buildSegmentFilterGraph(chunkSegs, {
          hasVideo,
          hasAudio,
          offsetSec: effectiveWinStart,
        });
        await fs.promises.writeFile(scriptPath, filterGraph, 'utf8');

        const inputArgs =
          effectiveWinStart > 0
            ? ['-ss', effectiveWinStart.toFixed(4), '-t', winDur.toFixed(4), '-i', filePath]
            : ['-t', winEnd.toFixed(4), '-i', filePath];

        const args = [
          '-y',
          ...inputArgs,
          '-filter_complex_script', scriptPath,
          ...buildEncoderArgs({
            hasVideo,
            hasAudio,
            useNvenc: effectiveNvenc,
            bitrate,
            outputPath: chunkOut,
            isIntermediateChunk: true,
          }),
          chunkOut,
        ];

        const basePct = (completedDur / Math.max(0.01, totalOutDuration)) * 96;
        emitProgress(basePct, `Rendering batch ${c + 1}/${totalChunks}...`);

        await spawnFfmpegStep(args, (t) => {
          const overall = Math.min(totalOutDuration, completedDur + Math.min(chunkDur, t));
          const pct = Math.min(96, (overall / Math.max(0.01, totalOutDuration)) * 96);
          emitProgress(pct, `Rendering batch ${c + 1}/${totalChunks}...`);
        });

        chunkFiles.push(chunkOut);
        completedDur += chunkDur;
      }

      if (exportCancelled) throw new Error('Export cancelled by user.');

      // Lossless stitch via concat demuxer
      emitProgress(97, 'Stitching batches losslessly...');
      const listPath = path.join(tmpDir, 'concat_list.txt');
      const listContent = chunkFiles
        .map((f) => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
        .join('\n');
      await fs.promises.writeFile(listPath, listContent, 'utf8');

      const stitchArgs = ['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy'];
      if (lowerOut.endsWith('.mp4') || lowerOut.endsWith('.m4a') || lowerOut.endsWith('.mov')) {
        stitchArgs.push('-movflags', '+faststart');
      }
      stitchArgs.push(outputPath);

      await spawnFfmpegStep(stitchArgs, null);
    }

    emitProgress(100, 'Complete');
    return { outputPath };
  } catch (err) {
    // Clean up incomplete output file created by cancelled/failed export
    if (outputPath) {
      await fs.promises.unlink(outputPath).catch(() => {});
    }
    throw err;
  } finally {
    activeExportProc = null;
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

ipcMain.handle('video:cancelExport', () => {
  exportCancelled = true;
  if (activeExportProc) {
    killChildSafe(activeExportProc);
    activeExportProc = null;
    return true;
  }
  return false;
});
