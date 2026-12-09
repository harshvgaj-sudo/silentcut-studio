/**
 * SilentCut Studio — Viewport-Virtualized Electric Azure Timeline Renderer
 *
 * Key invariants:
 * - Canvas backing resolution is ALWAYS clientWidth * dpr (NEVER exceeds GPU texture limits even at 40x zoom!)
 * - Electric Azure Blue signature palette (ZERO green on timeline!)
 * - Softening buffer amber edge bands on audible clips
 * - Draggable horizontal dashed #F59E0B threshold line directly on waveform canvas
 * - Draggable cut seams (ew-resize) to trim segment boundaries cleanly
 * - True Compact View collapsing silent gaps via previewTimeToPlayTime / playTimeToPreviewTime
 * - Cover-cropped progressive filmstrip (handles 9:16 Shorts and 16:9 cleanly)
 * - Filmora orange-red #FA6354 playhead shield cap + crisp white stem
 * - Ctrl+Wheel cursor-centered zoom (1x..40x)
 */

import {
  getKeptDuration,
  previewTimeToPlayTime,
  playTimeToPreviewTime,
} from '../dsp/audio-engine.js';

const RULER_H = 26;
const FILMSTRIP_H = 48;
const TRACK_GAP = 4;

// Electric Azure Studio Theme Colors (ZERO green)
const COLORS = {
  rulerBg: '#12161A',
  rulerBorder: '#2A3137',
  rulerTick: '#3D4752',
  rulerText: '#959CA2',
  trackBg: '#0A0D0F',
  filmstripEmpty: '#14191E',
  audibleBacking: '#13344D',
  audibleAccentTop: '#38BDF8',
  audibleWave: '#38BDF8',
  audibleWaveHighlight: '#7DD3FC',
  silentMaskFilmstrip: 'rgba(11, 15, 20, 0.80)',
  silentBacking: '#0B0F14',
  silentWave: '#334155',
  bufferBand: 'rgba(245, 158, 11, 0.28)',
  bufferEdge: 'rgba(245, 158, 11, 0.70)',
  seamLine: 'rgba(250, 99, 84, 0.60)',
  seamHover: '#38BDF8',
  selectedStroke: '#38BDF8',
  selectedFill: 'rgba(56, 189, 248, 0.14)',
  thresholdLine: '#F59E0B',
  thresholdHandleBg: '#F59E0B',
  thresholdHandleText: '#090E14',
  playheadCap: '#FA6354',
  playheadStem: '#F0F8FE',
};

function fmtRulerTime(sec, showTenths) {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const tenths = Math.floor((sec % 1) * 10);
  const base =
    h > 0
      ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return showTenths ? `${base}.${tenths}` : base;
}

function fmtTooltipTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '00:00.00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const cs = Math.floor((sec % 1) * 100);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

export class TimelineView {
  constructor(dom, callbacks) {
    this.scrollEl = dom.scrollEl;
    this.spacerEl = dom.spacerEl;
    this.stickyEl = dom.stickyEl;
    this.rulerCanvas = dom.rulerCanvas;
    this.waveCanvas = dom.waveCanvas;
    this.tooltipEl = dom.tooltipEl;
    this.cb = callbacks;

    this.state = null;
    this.viewportW = 0;
    this.waveH = 150;
    this.totalW = 0;
    this.hoverSeamIndex = -1;
    this.hoverThreshold = false;

    // Active drag state: null | 'scrub' | 'threshold' | 'seam'
    this.dragMode = null;
    this.dragSeamIndex = -1;

    this._bindEvents();
    this._setupResizeObserver();
  }

  _setupResizeObserver() {
    this._ro = new ResizeObserver(() => {
      this._syncLayoutMetrics();
      this.render();
    });
    this._ro.observe(this.scrollEl);
  }

  _syncLayoutMetrics() {
    const clientW = Math.max(100, this.scrollEl.clientWidth);
    const clientH = Math.max(130, this.scrollEl.clientHeight);
    const zoom = this.state ? this.state.zoom : 1;

    this.viewportW = clientW;
    this.waveH = Math.max(96, clientH - RULER_H);
    this.totalW = Math.max(clientW, Math.round(clientW * zoom));

    this.spacerEl.style.width = `${this.totalW}px`;
    this.stickyEl.style.width = `${this.viewportW}px`;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetRulerW = Math.round(this.viewportW * dpr);
    const targetRulerH = Math.round(RULER_H * dpr);
    if (this.rulerCanvas.width !== targetRulerW || this.rulerCanvas.height !== targetRulerH) {
      this.rulerCanvas.width = targetRulerW;
      this.rulerCanvas.height = targetRulerH;
      this.rulerCanvas.style.width = `${this.viewportW}px`;
      this.rulerCanvas.style.height = `${RULER_H}px`;
    }

    const targetWaveW = Math.round(this.viewportW * dpr);
    const targetWaveH = Math.round(this.waveH * dpr);
    if (this.waveCanvas.width !== targetWaveW || this.waveCanvas.height !== targetWaveH) {
      this.waveCanvas.width = targetWaveW;
      this.waveCanvas.height = targetWaveH;
      this.waveCanvas.style.width = `${this.viewportW}px`;
      this.waveCanvas.style.height = `${this.waveH}px`;
    }
  }

  setState(stateRef) {
    this.state = stateRef;
    this._syncLayoutMetrics();
    this.render();
  }

  getTimelineDuration() {
    if (!this.state || !this.state.duration) return 0;
    if (this.state.compactView && this.state.segments.length > 0) {
      const kept = getKeptDuration(this.state.segments);
      return kept > 0.001 ? kept : this.state.duration;
    }
    return this.state.duration;
  }

  // Convert timeline-space time -> global X pixel on full timeline
  timelineTimeToGlobalX(tlTime) {
    const tlDur = this.getTimelineDuration();
    if (!tlDur) return 0;
    return (tlTime / tlDur) * this.totalW;
  }

  // Convert global X pixel -> timeline-space time
  globalXToTimelineTime(gx) {
    const tlDur = this.getTimelineDuration();
    if (!tlDur || !this.totalW) return 0;
    return Math.max(0, Math.min(tlDur, (gx / this.totalW) * tlDur));
  }

  // Convert source video time -> viewport X pixel
  sourceTimeToViewportX(srcTime) {
    if (!this.state || !this.state.duration) return 0;
    const tlTime =
      this.state.compactView && this.state.segments.length
        ? previewTimeToPlayTime(srcTime, this.state.segments)
        : srcTime;
    return this.timelineTimeToGlobalX(tlTime) - this.scrollEl.scrollLeft;
  }

  // Convert viewport X pixel -> source video time
  viewportXToSourceTime(vx) {
    if (!this.state || !this.state.duration) return 0;
    const gx = vx + this.scrollEl.scrollLeft;
    const tlTime = this.globalXToTimelineTime(gx);
    if (this.state.compactView && this.state.segments.length) {
      return playTimeToPreviewTime(tlTime, this.state.segments);
    }
    return Math.max(0, Math.min(this.state.duration, tlTime));
  }

  getAudioTrackBounds() {
    const hasVideo = this.state ? this.state.hasVideo !== false : true;
    const stripH = hasVideo ? FILMSTRIP_H : 0;
    const audioTop = hasVideo ? stripH + TRACK_GAP + 2 : 6;
    const audioH = Math.max(48, this.waveH - audioTop - 6);
    return { stripH, audioTop, audioH, audioBottom: audioTop + audioH };
  }

  getThresholdY() {
    const { audioTop, audioH, audioBottom } = this.getAudioTrackBounds();
    const pct = this.state ? this.state.volumeThreshold : 25;
    const usableH = Math.max(10, audioH - 10);
    return audioBottom - (Math.max(0, Math.min(100, pct)) / 100) * usableH;
  }

  yToThresholdPct(y) {
    const { audioH, audioBottom } = this.getAudioTrackBounds();
    const usableH = Math.max(10, audioH - 10);
    const pct = ((audioBottom - y) / usableH) * 100;
    return Math.round(Math.max(0, Math.min(100, pct)));
  }

  // Find segment seam index (boundary between segments[i-1] and segments[i]) near vx
  findHitSeam(vx) {
    if (!this.state || this.state.compactView || this.state.segments.length < 2) return -1;
    const thresholdPx = 6;
    let bestIdx = -1;
    let bestDist = thresholdPx + 1;
    for (let i = 1; i < this.state.segments.length; i++) {
      const seamX = this.sourceTimeToViewportX(this.state.segments[i].start);
      const dist = Math.abs(vx - seamX);
      if (dist <= thresholdPx && dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  // Keep playhead scrolled into view when playing
  ensurePlayheadVisible(srcTime) {
    if (!this.state || !this.state.duration || this.state.zoom <= 1.01) return;
    const vx = this.sourceTimeToViewportX(srcTime);
    const margin = Math.min(80, this.viewportW * 0.15);
    if (vx > this.viewportW - margin) {
      const targetGx = vx + this.scrollEl.scrollLeft;
      this.scrollEl.scrollLeft = Math.max(0, targetGx - this.viewportW * 0.25);
    } else if (vx < 0) {
      const targetGx = vx + this.scrollEl.scrollLeft;
      this.scrollEl.scrollLeft = Math.max(0, targetGx - margin);
    }
  }

  // Cursor-centered zoom (1x..40x)
  zoomAtViewportX(newZoom, anchorVx) {
    if (!this.state) return;
    const clampedZoom = Math.max(1, Math.min(40, Math.round(newZoom * 100) / 100));
    const oldTotalW = this.totalW || this.viewportW;
    const anchorGlobalRatio = (this.scrollEl.scrollLeft + anchorVx) / Math.max(1, oldTotalW);

    this.state.zoom = clampedZoom;
    this._syncLayoutMetrics();

    const newScrollLeft = anchorGlobalRatio * this.totalW - anchorVx;
    this.scrollEl.scrollLeft = Math.max(0, Math.min(this.totalW - this.viewportW, newScrollLeft));
    if (this.cb.onZoomChanged) this.cb.onZoomChanged(clampedZoom);
    this.render();
  }

  fitZoom() {
    if (!this.state) return;
    this.state.zoom = 1;
    this._syncLayoutMetrics();
    this.scrollEl.scrollLeft = 0;
    if (this.cb.onZoomChanged) this.cb.onZoomChanged(1);
    this.render();
  }

  _bindEvents() {
    // Re-render smoothly on horizontal scroll (virtualized viewport!)
    this.scrollEl.addEventListener('scroll', () => {
      this.render();
    }, { passive: true });

    // Ctrl+Wheel cursor-centered zoom
    this.scrollEl.addEventListener('wheel', (e) => {
      if (!this.state || !this.state.duration) return;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const rect = this.scrollEl.getBoundingClientRect();
        const anchorVx = e.clientX - rect.left;
        const factor = e.deltaY < 0 ? 1.22 : 1 / 1.22;
        this.zoomAtViewportX(this.state.zoom * factor, anchorVx);
      } else if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && this.state.zoom > 1.01) {
        // Vertical wheel scrolls zoomed timeline horizontally when not holding Ctrl
        e.preventDefault();
        this.scrollEl.scrollLeft += e.deltaY;
      }
    }, { passive: false });

    // Ruler scrub (click and drag)
    const startRulerScrub = (e) => {
      if (!this.state || !this.state.duration) return;
      const rect = this.rulerCanvas.getBoundingClientRect();
      const vx = e.clientX - rect.left;
      this.dragMode = 'scrub';
      this.rulerCanvas.setPointerCapture?.(e.pointerId);
      this.cb.onSeek(this.viewportXToSourceTime(vx));
    };

    this.rulerCanvas.addEventListener('pointerdown', startRulerScrub);
    this.rulerCanvas.addEventListener('pointermove', (e) => {
      if (this.dragMode !== 'scrub') return;
      const rect = this.rulerCanvas.getBoundingClientRect();
      this.cb.onSeek(this.viewportXToSourceTime(e.clientX - rect.left));
    });
    this.rulerCanvas.addEventListener('pointerup', () => {
      this.dragMode = null;
    });

    // Waveform canvas interactions: threshold drag, seam trim, segment select, seek, tooltip
    this.waveCanvas.addEventListener('pointerdown', (e) => {
      if (!this.state || !this.state.duration || e.button !== 0) return;
      const rect = this.waveCanvas.getBoundingClientRect();
      const vx = e.clientX - rect.left;
      const vy = e.clientY - rect.top;

      // 1. Check horizontal threshold line hit (highest priority near the amber line or handle)
      const threshY = this.getThresholdY();
      const { audioTop, audioBottom } = this.getAudioTrackBounds();
      if (
        this.state.visualPeaks &&
        vy >= audioTop - 4 &&
        vy <= audioBottom + 4 &&
        Math.abs(vy - threshY) <= 7
      ) {
        this.dragMode = 'threshold';
        this.waveCanvas.setPointerCapture?.(e.pointerId);
        if (this.cb.onThresholdDragStart) this.cb.onThresholdDragStart();
        const newPct = this.yToThresholdPct(vy);
        this.cb.onThresholdDrag(newPct);
        return;
      }

      // 2. Check cut seam hit for boundary trimming
      const seamIdx = this.findHitSeam(vx);
      if (seamIdx !== -1) {
        this.dragMode = 'seam';
        this.dragSeamIndex = seamIdx;
        this.waveCanvas.setPointerCapture?.(e.pointerId);
        if (this.cb.onSeamTrimStart) this.cb.onSeamTrimStart();
        return;
      }

      // 3. Otherwise select segment + scrub playhead
      const srcTime = this.viewportXToSourceTime(vx);
      const segIdx = this.state.segments.findIndex((s) => srcTime >= s.start && srcTime <= s.end);
      if (segIdx !== -1 && this.cb.onSelectSegment) {
        this.cb.onSelectSegment(segIdx);
      }
      this.dragMode = 'scrub';
      this.waveCanvas.setPointerCapture?.(e.pointerId);
      this.cb.onSeek(srcTime);
    });

    this.waveCanvas.addEventListener('pointermove', (e) => {
      if (!this.state || !this.state.duration) return;
      const rect = this.waveCanvas.getBoundingClientRect();
      const vx = e.clientX - rect.left;
      const vy = e.clientY - rect.top;

      if (this.dragMode === 'threshold') {
        const newPct = this.yToThresholdPct(vy);
        this.cb.onThresholdDrag(newPct);
        this._hideTooltip();
        return;
      }

      if (this.dragMode === 'seam' && this.dragSeamIndex > 0) {
        const newTime = this.viewportXToSourceTime(vx);
        this.cb.onSeamTrim(this.dragSeamIndex, newTime);
        this._hideTooltip();
        return;
      }

      if (this.dragMode === 'scrub') {
        this.cb.onSeek(this.viewportXToSourceTime(vx));
        this._hideTooltip();
        return;
      }

      // Idle hover cursor & tooltip
      const threshY = this.getThresholdY();
      const { audioTop, audioBottom } = this.getAudioTrackBounds();
      const hitThresh =
        !!this.state.visualPeaks &&
        vy >= audioTop - 4 &&
        vy <= audioBottom + 4 &&
        Math.abs(vy - threshY) <= 7;

      const hitSeam = hitThresh ? -1 : this.findHitSeam(vx);

      const needRedraw = hitThresh !== this.hoverThreshold || hitSeam !== this.hoverSeamIndex;
      this.hoverThreshold = hitThresh;
      this.hoverSeamIndex = hitSeam;

      if (hitThresh) {
        this.waveCanvas.style.cursor = 'ns-resize';
      } else if (hitSeam !== -1) {
        this.waveCanvas.style.cursor = 'ew-resize';
      } else {
        this.waveCanvas.style.cursor = 'pointer';
      }

      this._updateTooltip(vx, vy, hitThresh, hitSeam);
      if (needRedraw) this.render();
    });

    const endDrag = () => {
      if (this.dragMode === 'threshold' && this.cb.onThresholdDragEnd) {
        this.cb.onThresholdDragEnd();
      }
      if (this.dragMode === 'seam' && this.cb.onSeamTrimEnd) {
        this.cb.onSeamTrimEnd();
      }
      this.dragMode = null;
      this.dragSeamIndex = -1;
    };

    this.waveCanvas.addEventListener('pointerup', endDrag);
    this.waveCanvas.addEventListener('pointercancel', endDrag);
    this.waveCanvas.addEventListener('pointerleave', () => {
      this._hideTooltip();
      if (this.hoverSeamIndex !== -1 || this.hoverThreshold) {
        this.hoverSeamIndex = -1;
        this.hoverThreshold = false;
        this.render();
      }
    });

    // Double-click toggles Visible / Invisible on clicked segment
    this.waveCanvas.addEventListener('dblclick', (e) => {
      if (!this.state || !this.state.duration || !this.state.segments.length) return;
      const rect = this.waveCanvas.getBoundingClientRect();
      const vx = e.clientX - rect.left;
      const srcTime = this.viewportXToSourceTime(vx);
      const segIdx = this.state.segments.findIndex((s) => srcTime >= s.start && srcTime <= s.end);
      if (segIdx !== -1 && this.cb.onToggleSegment) {
        this.cb.onToggleSegment(segIdx);
      }
    });
  }

  _hideTooltip() {
    if (this.tooltipEl) this.tooltipEl.classList.add('hidden');
  }

  _updateTooltip(vx, vy, hitThresh, hitSeam) {
    if (!this.tooltipEl || !this.state || !this.state.duration) return;

    let html = '';
    if (hitThresh) {
      html = `<span class="tt-badge tt-amber">Threshold</span> <strong>${this.state.volumeThreshold}%</strong> <span class="tt-muted">Drag vertically</span>`;
    } else if (hitSeam !== -1) {
      const t = this.state.segments[hitSeam].start;
      html = `<span class="tt-badge tt-azure">Cut Seam</span> <strong>${fmtTooltipTime(t)}</strong> <span class="tt-muted">Drag to trim</span>`;
    } else {
      const srcTime = this.viewportXToSourceTime(vx);
      const seg = this.state.segments.find((s) => srcTime >= s.start && srcTime <= s.end);
      if (seg) {
        const dur = Math.max(0, seg.end - seg.start).toFixed(2);
        const badge = seg.keep
          ? '<span class="tt-badge tt-azure">Audible</span>'
          : '<span class="tt-badge tt-muted-pill">Silent</span>';
        html = `${badge} <strong>${fmtTooltipTime(srcTime)}</strong> <span class="tt-muted">(${dur}s)</span>`;
      } else {
        html = `<strong>${fmtTooltipTime(srcTime)}</strong>`;
      }
    }

    this.tooltipEl.innerHTML = html;
    this.tooltipEl.classList.remove('hidden');
    const tipW = this.tooltipEl.offsetWidth || 160;
    const clampedX = Math.max(8, Math.min(this.viewportW - tipW - 8, vx + 12));
    const clampedY = Math.max(4, Math.min(this.waveH - 30, vy - 28));
    this.tooltipEl.style.transform = `translate(${Math.round(clampedX)}px, ${Math.round(clampedY)}px)`;
  }

  render() {
    if (!this.state) return;
    if (this.viewportW <= 0) this._syncLayoutMetrics();

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const viewW = this.viewportW;
    const scrollLeft = this.scrollEl.scrollLeft;

    this._renderRuler(dpr, viewW, scrollLeft);
    this._renderTrack(dpr, viewW, scrollLeft);
  }

  _renderRuler(dpr, viewW, scrollLeft) {
    const ctx = this.rulerCanvas.getContext('2d');
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = COLORS.rulerBg;
    ctx.fillRect(0, 0, viewW, RULER_H);
    ctx.fillStyle = COLORS.rulerBorder;
    ctx.fillRect(0, RULER_H - 1, viewW, 1);

    const tlDur = this.getTimelineDuration();
    if (!tlDur) {
      ctx.restore();
      return;
    }

    const pxPerSec = this.totalW / tlDur;
    const minMajorPx = 88;
    const rawStep = minMajorPx / Math.max(0.001, pxPerSec);
    const niceSteps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    const majorStep = niceSteps.find((s) => s >= rawStep) || 600;
    const subDiv = majorStep >= 10 ? 5 : 4;
    const minorStep = majorStep / subDiv;
    const showTenths = majorStep < 1;

    const visStart = this.globalXToTimelineTime(scrollLeft);
    const visEnd = this.globalXToTimelineTime(scrollLeft + viewW);
    const firstTick = Math.floor(visStart / minorStep) * minorStep;

    ctx.font = '10px "Segoe UI", Consolas, monospace';
    ctx.textBaseline = 'top';
    ctx.strokeStyle = COLORS.rulerTick;
    ctx.lineWidth = 1;

    for (let t = firstTick; t <= visEnd + minorStep; t += minorStep) {
      if (t < -1e-6 || t > tlDur + 1e-6) continue;
      const vx = Math.round(this.timelineTimeToGlobalX(t) - scrollLeft) + 0.5;
      if (vx < -20 || vx > viewW + 20) continue;

      const nearestMajor = Math.round(t / majorStep) * majorStep;
      const isMajor = Math.abs(t - nearestMajor) < minorStep * 0.15;

      ctx.beginPath();
      ctx.moveTo(vx, isMajor ? 12 : 19);
      ctx.lineTo(vx, RULER_H - 1);
      ctx.stroke();

      if (isMajor) {
        ctx.fillStyle = COLORS.rulerText;
        ctx.fillText(fmtRulerTime(Math.max(0, t), showTenths), vx + 4, 3);
      }
    }

    // Playhead Shield Cap on Ruler (#FA6354)
    const phX = this.sourceTimeToViewportX(this.state.currentTime || 0);
    if (phX >= -12 && phX <= viewW + 12) {
      ctx.fillStyle = COLORS.playheadCap;
      ctx.beginPath();
      ctx.moveTo(phX - 6, 2);
      ctx.lineTo(phX + 6, 2);
      ctx.lineTo(phX + 6, 13);
      ctx.lineTo(phX, 20);
      ctx.lineTo(phX - 6, 13);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = COLORS.playheadStem;
      ctx.fillRect(Math.round(phX) - 0.5, 19, 1.5, RULER_H - 19);
    }

    ctx.restore();
  }

  _renderTrack(dpr, viewW, scrollLeft) {
    const ctx = this.waveCanvas.getContext('2d');
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = COLORS.trackBg;
    ctx.fillRect(0, 0, viewW, this.waveH);

    const tlDur = this.getTimelineDuration();
    if (!tlDur) {
      ctx.restore();
      return;
    }

    const { stripH, audioTop, audioH, audioBottom } = this.getAudioTrackBounds();
    const hasVideo = this.state.hasVideo !== false;
    const segs = this.state.segments || [];
    const compact = !!this.state.compactView && segs.length > 0;

    // Build visual display blocks (either all segments in normal view, or stitched kept clips in Compact View)
    const blocks = [];
    if (compact) {
      let playCursor = 0;
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        if (!s.keep) continue;
        const dur = Math.max(0, s.end - s.start);
        blocks.push({
          segIndex: i,
          seg: s,
          tlStart: playCursor,
          tlEnd: playCursor + dur,
        });
        playCursor += dur;
      }
    } else {
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        blocks.push({
          segIndex: i,
          seg: s,
          tlStart: s.start,
          tlEnd: s.end,
        });
      }
    }

    // 1. Progressive Filmstrip (with aspect-ratio cover crop)
    if (hasVideo) {
      ctx.fillStyle = COLORS.filmstripEmpty;
      ctx.fillRect(0, 2, viewW, stripH);

      const thumbs = this.state.thumbs || [];
      if (thumbs.length > 0) {
        const tileW = Math.max(64, Math.round(stripH * (16 / 9)));
        const firstTile = Math.floor(scrollLeft / tileW);
        const lastTile = Math.ceil((scrollLeft + viewW) / tileW);

        for (let tileIdx = firstTile; tileIdx <= lastTile; tileIdx++) {
          const tileGlobalX = tileIdx * tileW;
          const drawX = tileGlobalX - scrollLeft;
          const drawW = Math.min(tileW + 1, this.totalW - tileGlobalX);
          if (drawW <= 0) continue;

          const midTlTime = this.globalXToTimelineTime(tileGlobalX + tileW * 0.5);
          const srcTime = compact
            ? playTimeToPreviewTime(midTlTime, segs)
            : midTlTime;
          const tIdx = Math.max(
            0,
            Math.min(thumbs.length - 1, Math.floor((srcTime / Math.max(0.01, this.state.duration)) * thumbs.length))
          );
          const thumbCanvas = thumbs[tIdx];
          if (thumbCanvas) {
            this._drawCover(ctx, thumbCanvas, drawX, 2, drawW, stripH);
          }
        }
      }
    }

    // 2. Draw Segment Backings, Softening Buffer Amber Edge Bands, Filmstrip Masks & Cut Seams
    const visStartTl = this.globalXToTimelineTime(scrollLeft);
    const visEndTl = this.globalXToTimelineTime(scrollLeft + viewW);

    for (let b = 0; b < blocks.length; b++) {
      const blk = blocks[b];
      if (blk.tlEnd < visStartTl || blk.tlStart > visEndTl) continue;

      const x1 = this.timelineTimeToGlobalX(blk.tlStart) - scrollLeft;
      const x2 = this.timelineTimeToGlobalX(blk.tlEnd) - scrollLeft;
      const drawX1 = Math.max(0, x1);
      const drawX2 = Math.min(viewW, x2);
      const w = drawX2 - drawX1;
      if (w <= 0) continue;

      const seg = blk.seg;

      if (seg.keep) {
        // Electric Azure Audible Backing
        ctx.fillStyle = COLORS.audibleBacking;
        ctx.fillRect(drawX1, audioTop, w, audioH);

        // 2px crisp #38BDF8 top accent bar
        ctx.fillStyle = COLORS.audibleAccentTop;
        ctx.fillRect(drawX1, 0, w, 2);

        // Subtle warm amber softening buffer bands at left & right edges
        const bufL = seg.bufferLeft || 0;
        const bufR = seg.bufferRight || 0;
        const pxPerSec = this.totalW / tlDur;

        if (bufL > 0.002) {
          const bw = Math.min(x2 - x1, bufL * pxPerSec);
          const bx1 = Math.max(0, x1);
          const bx2 = Math.min(viewW, x1 + bw);
          if (bx2 > bx1) {
            ctx.fillStyle = COLORS.bufferBand;
            ctx.fillRect(bx1, audioTop, bx2 - bx1, audioH);
            ctx.fillStyle = COLORS.bufferEdge;
            ctx.fillRect(bx1, audioTop, bx2 - bx1, 2);
          }
        }
        if (bufR > 0.002) {
          const bw = Math.min(x2 - x1, bufR * pxPerSec);
          const bx1 = Math.max(0, x2 - bw);
          const bx2 = Math.min(viewW, x2);
          if (bx2 > bx1) {
            ctx.fillStyle = COLORS.bufferBand;
            ctx.fillRect(bx1, audioTop, bx2 - bx1, audioH);
            ctx.fillStyle = COLORS.bufferEdge;
            ctx.fillRect(bx1, audioTop, bx2 - bx1, 2);
          }
        }
      } else {
        // Heavily dimmed mask over BOTH filmstrip and audio waveform
        if (hasVideo) {
          ctx.fillStyle = COLORS.silentMaskFilmstrip;
          ctx.fillRect(drawX1, 2, w, stripH);
        }
        ctx.fillStyle = COLORS.silentBacking;
        ctx.fillRect(drawX1, audioTop, w, audioH);
      }

      // Selected segment crisp #38BDF8 highlight
      if (blk.segIndex === this.state.selectedSegmentIndex) {
        ctx.fillStyle = COLORS.selectedFill;
        ctx.fillRect(drawX1, 2, w, this.waveH - 4);
        ctx.strokeStyle = COLORS.selectedStroke;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(drawX1 + 0.75, 2.75, Math.max(1, w - 1.5), this.waveH - 5.5);
      }

      // Vertical cut seam divider line
      if (x1 > 0 && x1 < viewW && b > 0) {
        const isHoveredSeam = !compact && blk.segIndex === this.hoverSeamIndex;
        ctx.fillStyle = isHoveredSeam ? COLORS.seamHover : COLORS.seamLine;
        ctx.fillRect(Math.round(x1) - (isHoveredSeam ? 1 : 0), 0, isHoveredSeam ? 3 : 1, this.waveH);
      }
    }

    // 3. Perceptual sqrt Waveform Bars — O(viewport) two-pointer coloring + max-pooling downsampling
    const peaks = this.state.visualPeaks;
    if (peaks && peaks.length > 0) {
      const visualRate = this.state.visualRate || 150;
      const usableH = Math.max(10, audioH - 10);
      const pixelStep = 2; // Crisp 2px bar pitch (1.5px bar + 0.5px micro gap)

      let blkPtr = 0;
      for (let vx = 0; vx < viewW; vx += pixelStep) {
        const tl0 = this.globalXToTimelineTime(scrollLeft + vx);
        const tl1 = this.globalXToTimelineTime(scrollLeft + vx + pixelStep);

        while (blkPtr < blocks.length - 1 && blocks[blkPtr].tlEnd < tl0) {
          blkPtr++;
        }
        const curBlk = blocks[blkPtr];
        const isKeep = !curBlk || curBlk.seg.keep;

        // Map [tl0, tl1] into source audio peak indices
        let src0 = tl0;
        let src1 = tl1;
        if (compact && curBlk) {
          const offset0 = Math.max(0, tl0 - curBlk.tlStart);
          const offset1 = Math.max(offset0, Math.min(curBlk.tlEnd - curBlk.tlStart, tl1 - curBlk.tlStart));
          src0 = curBlk.seg.start + offset0;
          src1 = curBlk.seg.start + offset1;
        }

        const pStart = Math.max(0, Math.min(peaks.length - 1, Math.floor(src0 * visualRate)));
        const pEnd = Math.max(pStart + 1, Math.min(peaks.length, Math.ceil(src1 * visualRate)));

        // Max-pooling across bucket so speech spikes are never missed when zoomed out
        let peakVal = 0;
        for (let p = pStart; p < pEnd; p++) {
          if (peaks[p] > peakVal) peakVal = peaks[p];
        }

        const barH = Math.max(2, peakVal * usableH);
        const barY = audioBottom - barH;

        ctx.fillStyle = isKeep ? COLORS.audibleWave : COLORS.silentWave;
        ctx.fillRect(vx, barY, 1.5, barH);
      }

      // 4. Draggable Horizontal Amber Threshold Guide Line (#F59E0B)
      const threshY = Math.round(this.getThresholdY()) + 0.5;
      ctx.save();
      ctx.strokeStyle = COLORS.thresholdLine;
      ctx.lineWidth = this.hoverThreshold || this.dragMode === 'threshold' ? 2 : 1.25;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(0, threshY);
      ctx.lineTo(viewW, threshY);
      ctx.stroke();
      ctx.setLineDash([]);

      // Left draggable grab pill showing threshold %
      const label = `${this.state.volumeThreshold}%`;
      ctx.font = 'bold 10px "Segoe UI", sans-serif';
      const pillW = 42;
      const pillH = 16;
      const pillY = Math.max(audioTop + 2, Math.min(audioBottom - pillH - 2, threshY - pillH * 0.5));
      ctx.fillStyle = COLORS.thresholdHandleBg;
      ctx.beginPath();
      ctx.roundRect(6, pillY, pillW, pillH, 4);
      ctx.fill();
      ctx.fillStyle = COLORS.thresholdHandleText;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, 6 + pillW * 0.5, pillY + pillH * 0.5 + 0.5);
      ctx.restore();
    }

    // 5. Crisp White Playhead Stem
    const phX = this.sourceTimeToViewportX(this.state.currentTime || 0);
    if (phX >= -2 && phX <= viewW + 2) {
      ctx.fillStyle = COLORS.playheadStem;
      ctx.shadowColor = 'rgba(250, 99, 84, 0.55)';
      ctx.shadowBlur = 4;
      ctx.fillRect(Math.round(phX) - 0.5, 0, 1.5, this.waveH);
      ctx.shadowBlur = 0;
    }

    ctx.restore();
  }

  _drawCover(ctx, img, dx, dy, dw, dh) {
    const sw = img.width;
    const sh = img.height;
    if (!sw || !sh) return;
    const srcRatio = sw / sh;
    const dstRatio = dw / dh;

    let sx = 0;
    let sy = 0;
    let cropW = sw;
    let cropH = sh;

    if (srcRatio > dstRatio) {
      // Source wider than target: crop left/right
      cropW = sh * dstRatio;
      sx = (sw - cropW) * 0.5;
    } else {
      // Source taller than target (e.g. 9:16 Shorts): crop top/bottom centered
      cropH = sw / dstRatio;
      sy = (sh - cropH) * 0.5;
    }

    ctx.drawImage(img, sx, sy, cropW, cropH, dx, dy, dw, dh);
  }
}
