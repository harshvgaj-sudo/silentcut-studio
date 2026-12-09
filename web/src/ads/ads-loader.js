/**
 * SilentCut Studio — Compliant Google AdSense Loader
 *
 * Guarantees:
 *   1. ZERO network calls in Electron Desktop mode (window.api defined).
 *   2. ZERO network calls on file:// or non-HTTP(S) contexts.
 *   3. Loads official adsbygoogle.js once on public web pages with ca-pub-9236563851006355.
 *   4. Only renders manual <ins class="adsbygoogle"> slots when a real numeric slot ID
 *      is configured in ads-config.js — otherwise collapses slot containers gracefully.
 *   5. Collapses cleanly if ads are blocked, unfilled, or offline.
 */

import { ADS_CONFIG } from './ads-config.js';

function collapseContainer(container) {
  if (!container) return;
  container.classList.add('ad-slot-collapsed');
  container.setAttribute('aria-hidden', 'true');
}

function isValidPublisherId(id) {
  return typeof id === 'string' && /^ca-pub-\d{10,20}$/.test(id.trim());
}

function isValidSlotId(id) {
  return typeof id === 'string' && /^\d{6,20}$/.test(id.trim());
}

function isPublicWebContext() {
  if (typeof window === 'undefined') return false;
  if (typeof window.api !== 'undefined') return false; // Electron Desktop Pro
  const proto = window.location.protocol;
  if (proto !== 'https:' && proto !== 'http:') return false;
  const host = window.location.hostname;
  if (host === 'localhost' || host === '127.0.0.1' || host === '' || host.endsWith('.local')) {
    return false;
  }
  return true;
}

export function initAds() {
  const containers = Array.from(document.querySelectorAll('[data-ad-slot]'));
  const status = {
    mode: typeof window.api !== 'undefined' ? 'electron' : 'web',
    publicHost: isPublicWebContext(),
    publisherConfigured: isValidPublisherId(ADS_CONFIG.publisherId),
    scriptRequested: false,
    slotsInitialized: 0,
    reason: '',
  };

  if (status.mode === 'electron') {
    containers.forEach(collapseContainer);
    status.reason = 'desktop-app-no-ads';
    window.__SILENTCUT_ADS__ = status;
    return status;
  }

  if (!status.publicHost) {
    containers.forEach(collapseContainer);
    status.reason = 'local-or-offline-context';
    window.__SILENTCUT_ADS__ = status;
    return status;
  }

  if (!status.publisherConfigured) {
    containers.forEach(collapseContainer);
    status.reason = 'missing-publisher-id';
    window.__SILENTCUT_ADS__ = status;
    return status;
  }

  // Inject official Google AdSense script once
  const pubId = ADS_CONFIG.publisherId.trim();
  const scriptSelector = 'script[data-silentcut-adsense="true"]';
  let scriptEl = document.querySelector(scriptSelector);

  if (!scriptEl && ADS_CONFIG.autoAdsEnabled) {
    scriptEl = document.createElement('script');
    scriptEl.async = true;
    scriptEl.src = `https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${encodeURIComponent(pubId)}`;
    scriptEl.crossOrigin = 'anonymous';
    scriptEl.setAttribute('data-silentcut-adsense', 'true');
    scriptEl.addEventListener('error', () => {
      containers.forEach(collapseContainer);
      status.reason = 'loader-blocked-or-offline';
    });
    document.head.appendChild(scriptEl);
    status.scriptRequested = true;
  }

  // Initialize any manually configured slots; collapse unconfigured slots cleanly
  containers.forEach((container) => {
    const slotKey = container.getAttribute('data-ad-slot');
    const slotId = slotKey && ADS_CONFIG.slots ? ADS_CONFIG.slots[slotKey] : '';
    if (!isValidSlotId(slotId)) {
      collapseContainer(container);
      return;
    }

    const host = container.querySelector('.ad-slot-body') || container;
    const ins = document.createElement('ins');
    ins.className = 'adsbygoogle';
    ins.style.display = 'block';
    ins.setAttribute('data-ad-client', pubId);
    ins.setAttribute('data-ad-slot', slotId.trim());
    ins.setAttribute('data-ad-format', 'auto');
    ins.setAttribute('data-full-width-responsive', 'true');
    host.appendChild(ins);

    // Watch for unfilled status so empty gaps collapse gracefully
    const observer = new MutationObserver(() => {
      if (ins.getAttribute('data-ad-status') === 'unfilled') {
        collapseContainer(container);
        observer.disconnect();
      }
    });
    observer.observe(ins, { attributes: true, attributeFilter: ['data-ad-status'] });

    try {
      window.adsbygoogle = window.adsbygoogle || [];
      window.adsbygoogle.push({});
      status.slotsInitialized += 1;
    } catch (_) {
      collapseContainer(container);
    }
  });

  status.reason = status.slotsInitialized > 0 ? 'auto-and-slots-active' : 'auto-ads-active';
  window.__SILENTCUT_ADS__ = status;
  return status;
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => initAds(), { once: true });
} else {
  initAds();
}
