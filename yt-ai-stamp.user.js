// ==UserScript==
// @name         YouTube AI Thumbnail Stamp
// @namespace    yt-ai-filter
// @version      1.0.1
// @description  Stamps a big red AI on YouTube list thumbnails when YouTube labels that video as made with AI.
// @author       shuriken48
// @match        https://www.youtube.com/*
// @match        https://youtube.com/*
// @icon         https://www.youtube.com/favicon.ico
// @exclude      https://www.youtube.com/embed/*
// @noframes
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_addStyle
// @connect      www.youtube.com
// @connect      youtube.com
// @license      MIT
// @supportURL  https://github.com/shuriken48/yt-ai-filter/issues
// @homepageURL https://github.com/shuriken48/yt-ai-filter
// @downloadURL  https://raw.githubusercontent.com/shuriken48/yt-ai-filter/refs/heads/main/yt-ai-stamp.user.js
// @updateURL    https://raw.githubusercontent.com/shuriken48/yt-ai-filter/refs/heads/main/yt-ai-stamp.user.js
// ==/UserScript==

/*
 * YouTube shows an "AI" badge under the title (accessibility label
 * "AI: Content was made with AI") and a "How this was made → Made with AI"
 * row in the description. Those marks are not drawn on Home, Search,
 * Subscriptions, channel grids, or the watch-page sidebar.
 *
 * This script reads the video id off each thumbnail, asks YouTube's public
 * watch-next endpoint for just those two fields, and stamps a match.
 * Lookups are sent without cookies and cached locally.
 */
(function () {
  'use strict';

  if (globalThis.__ytAiStampLoaded) return;
  globalThis.__ytAiStampLoaded = true;

  const DEBUG = false;
  const log = (...args) => DEBUG && console.debug('[yt-ai-stamp]', ...args);

  const MAX_PARALLEL = 4;
  const AI_TTL_MS = 14 * 24 * 60 * 60 * 1000;
  const CLEAN_TTL_MS = 3 * 24 * 60 * 60 * 1000;
  const ERROR_BACKOFF_MS = 60 * 1000;
  const RATE_LIMIT_PAUSE_MS = 30 * 1000;
  const SCAN_WAIT_MS = 200;
  const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;
  const CACHE_PREFIX = 'yt-ai-v1:';
  const FALLBACK_CLIENT_VERSION = '2.20261222.00.00';
  const HOST_ATTR = 'data-ytai-id';

  // Field mask keeps each lookup under 1 KB instead of the full ~400 KB watch payload.
  const FIELD_MASK = [
    'contents.twoColumnWatchNextResults.results.results.contents.videoPrimaryInfoRenderer.badges.metadataBadgeRenderer(label,accessibilityData)',
    'engagementPanels.engagementPanelSectionListRenderer.content.structuredDescriptionContentRenderer.items.howThisWasMadeSectionViewModel(bodyHeader,bodyText.content)',
  ].join(',');

  const THUMB_SELECTOR = [
    'yt-thumbnail-view-model',
    'ytd-thumbnail',
    'a.ytp-videowall-still',
    'a.ytp-modern-videowall-still',
  ].join(', ');

  // Playlist and mix art links to some video, but the tile is not that video.
  const SKIP_SELECTOR = [
    'yt-collection-thumbnail-view-model',
    'ytd-playlist-thumbnail',
    'ytd-playlist-renderer',
    'ytd-compact-playlist-renderer',
    'ytd-grid-playlist-renderer',
    'ytd-radio-renderer',
    'ytd-compact-radio-renderer',
  ].join(', ');

  GM_addStyle(`
    .ytai-rel { position: relative !important; }
    .ytai-stamp {
      position: absolute;
      inset: 0;
      z-index: 20;
      display: grid;
      place-items: center;
      overflow: hidden;
      pointer-events: none;
    }
    .ytai-stamp span {
      display: block;
      transform: rotate(-16deg);
      color: #ff1a1a;
      font-family: Impact, "Arial Black", Haettenschweiler, "Franklin Gothic Bold", sans-serif;
      font-weight: 900;
      font-size: 64px;
      line-height: 0.85;
      letter-spacing: 0.04em;
      padding: 0.04em 0.16em 0.1em;
      border: 0.08em solid #ff1a1a;
      border-radius: 0.08em;
      background: rgba(255, 255, 255, 0.22);
      box-shadow:
        inset 0 0 0 0.045em rgba(255, 255, 255, 0.9),
        0 0.06em 0.12em rgba(0, 0, 0, 0.35);
      -webkit-text-stroke: 0.035em #fff;
      paint-order: stroke fill;
      text-shadow: 0 0.04em 0.06em rgba(0, 0, 0, 0.45);
    }
  `);

  // --- verdict cache -------------------------------------------------------

  /** @type {Map<string, boolean>} */
  const verdicts = new Map();
  /** @type {Map<string, number>} */
  const failures = new Map();
  /** @type {Set<string>} */
  const pending = new Set();

  function cacheKey(id) {
    return CACHE_PREFIX + id;
  }

  function readFresh(id) {
    const entry = GM_getValue(cacheKey(id), null);
    if (!entry || typeof entry.t !== 'number' || typeof entry.ai !== 'boolean') return null;
    const ttl = entry.ai ? AI_TTL_MS : CLEAN_TTL_MS;
    if (Date.now() - entry.t > ttl) return null;
    return entry.ai;
  }

  function writeCache(id, ai) {
    try {
      GM_setValue(cacheKey(id), { ai, t: Date.now() });
    } catch (err) {
      log('cache write failed', err);
    }
  }

  function pruneCache() {
    try {
      const last = GM_getValue('yt-ai-prune-at', 0);
      if (Date.now() - last < PRUNE_EVERY_MS) return;
      const now = Date.now();
      for (const key of GM_listValues()) {
        if (!key.startsWith(CACHE_PREFIX)) continue;
        const entry = GM_getValue(key, null);
        const ttl = entry && entry.ai ? AI_TTL_MS : CLEAN_TTL_MS;
        if (!entry || typeof entry.t !== 'number' || now - entry.t > ttl) {
          GM_deleteValue(key);
        }
      }
      GM_setValue('yt-ai-prune-at', now);
    } catch (err) {
      log('prune failed', err);
    }
  }

  // --- YouTube lookup ------------------------------------------------------

  let clientVersion = '';

  function getClientVersion() {
    if (clientVersion) return clientVersion;
    for (const script of document.scripts) {
      const text = script.textContent || '';
      const match = text.match(/"INNERTUBE_CLIENT_VERSION":"([\d.]+)"/);
      if (match) {
        clientVersion = match[1];
        return clientVersion;
      }
    }
    return FALLBACK_CLIENT_VERSION;
  }

  function isLabeledAi(data) {
    const sections =
      data?.contents?.twoColumnWatchNextResults?.results?.results?.contents || [];
    for (const section of sections) {
      const badges = section?.videoPrimaryInfoRenderer?.badges || [];
      for (const badge of badges) {
        const meta = badge?.metadataBadgeRenderer;
        if (!meta) continue;
        const label = meta.label || '';
        const a11y = meta.accessibilityData?.label || '';
        // Title badge under the video title: label "AI",
        // accessibility "AI: Content was made with AI".
        if (label === 'AI' && (!a11y || /made with ai/i.test(a11y))) return true;
        if (/content was made with ai/i.test(a11y)) return true;
      }
    }

    const panels = data?.engagementPanels || [];
    for (const panel of panels) {
      const items =
        panel?.engagementPanelSectionListRenderer?.content
          ?.structuredDescriptionContentRenderer?.items || [];
      for (const item of items) {
        const header = item?.howThisWasMadeSectionViewModel?.bodyHeader?.content || '';
        // Same section is reused for "Auto-dubbed"; only the AI header counts.
        if (/made with ai/i.test(header)) return true;
      }
    }
    return false;
  }

  class RateLimitError extends Error {}

  function fetchIsAi(videoId) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST',
        url: location.origin + '/youtubei/v1/next?prettyPrint=false',
        anonymous: true,
        timeout: 15000,
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-FieldMask': FIELD_MASK,
        },
        data: JSON.stringify({
          context: {
            client: {
              clientName: 'WEB',
              clientVersion: getClientVersion(),
              hl: 'en',
              gl: 'US',
            },
          },
          videoId,
        }),
        onload(res) {
          if (res.status === 429) {
            reject(new RateLimitError('rate limited'));
            return;
          }
          if (res.status < 200 || res.status >= 300) {
            reject(new Error('HTTP ' + res.status));
            return;
          }
          try {
            resolve(isLabeledAi(JSON.parse(res.responseText)));
          } catch (err) {
            reject(err);
          }
        },
        onerror() {
          reject(new Error('network'));
        },
        ontimeout() {
          reject(new Error('timeout'));
        },
      });
    });
  }

  // --- request queue -------------------------------------------------------

  const queue = [];
  const queued = new Set();
  let active = 0;
  let pausedUntil = 0;
  let pumpTimer = 0;

  function enqueue(videoId) {
    if (verdicts.has(videoId) || pending.has(videoId) || queued.has(videoId)) return;
    const failedAt = failures.get(videoId) || 0;
    if (Date.now() - failedAt < ERROR_BACKOFF_MS) return;
    queued.add(videoId);
    queue.push(videoId);
    pump();
  }

  function pump() {
    const wait = pausedUntil - Date.now();
    if (wait > 0) {
      if (!pumpTimer) {
        pumpTimer = setTimeout(() => {
          pumpTimer = 0;
          pump();
        }, wait);
      }
      return;
    }
    while (active < MAX_PARALLEL && queue.length) {
      const videoId = queue.shift();
      queued.delete(videoId);
      pending.add(videoId);
      active += 1;
      fetchIsAi(videoId)
        .then((ai) => {
          remember(videoId, ai);
        })
        .catch((err) => {
          log('lookup failed', videoId, err);
          pending.delete(videoId);
          failures.set(videoId, Date.now());
          if (err instanceof RateLimitError) pausedUntil = Date.now() + RATE_LIMIT_PAUSE_MS;
        })
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  }

  function remember(videoId, ai) {
    verdicts.set(videoId, ai);
    pending.delete(videoId);
    failures.delete(videoId);
    writeCache(videoId, ai);
    if (ai) log('AI', videoId);
    for (const host of document.querySelectorAll('[' + HOST_ATTR + '="' + cssEscape(videoId) + '"]')) {
      paint(host);
    }
  }

  function cssEscape(value) {
    if (window.CSS && CSS.escape) return CSS.escape(value);
    return value.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function resolveIds(ids) {
    for (const id of ids) {
      if (verdicts.has(id) || pending.has(id) || queued.has(id)) continue;
      const cached = readFresh(id);
      if (cached !== null) remember(id, cached);
      else enqueue(id);
    }
  }

  // --- DOM -----------------------------------------------------------------

  const ID_RE = /^[\w-]{11}$/;

  function videoIdFromHref(href) {
    let url;
    try {
      url = new URL(href, location.origin);
    } catch {
      return null;
    }
    const host = url.hostname;
    if (host !== 'www.youtube.com' && host !== 'youtube.com' && host !== 'm.youtube.com' && host !== location.hostname) {
      return null;
    }
    if (url.pathname === '/watch') {
      const id = url.searchParams.get('v');
      return id && ID_RE.test(id) ? id : null;
    }
    const shorts = url.pathname.match(/^\/shorts\/([\w-]{11})\/?$/);
    return shorts ? shorts[1] : null;
  }

  function videoIdForThumb(thumb) {
    if (thumb.closest(SKIP_SELECTOR)) return null;
    const link = thumb.matches('a[href]')
      ? thumb
      : thumb.closest('a[href]') || thumb.querySelector('a[href]');
    if (!link) return null;
    return videoIdFromHref(link.getAttribute('href') || link.href || '');
  }

  function stampFontSize(width) {
    const size = Math.round(Math.max(28, Math.min(120, width * 0.36)));
    return size + 'px';
  }

  const stampSizes = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const span = entry.target.querySelector(':scope > .ytai-stamp span');
      if (!span) continue;
      span.style.fontSize = stampFontSize(entry.contentRect.width);
    }
  });

  function paint(host) {
    const id = host.getAttribute(HOST_ATTR);
    const ai = !!(id && verdicts.get(id) === true);
    let stamp = host.querySelector(':scope > .ytai-stamp');
    if (!ai) {
      if (stamp) {
        stamp.remove();
        stampSizes.unobserve(host);
      }
      return;
    }
    if (getComputedStyle(host).position === 'static') host.classList.add('ytai-rel');
    if (!stamp) {
      stamp = document.createElement('div');
      stamp.className = 'ytai-stamp';
      stamp.setAttribute('role', 'img');
      stamp.setAttribute('aria-label', 'YouTube labels this video as made with AI');
      const text = document.createElement('span');
      text.textContent = 'AI';
      stamp.append(text);
      host.append(stamp);
      stampSizes.observe(host);
    } else if (stamp !== host.lastElementChild) {
      host.append(stamp);
    }
    const span = stamp.firstElementChild;
    if (span) span.style.fontSize = stampFontSize(host.clientWidth || 160);
  }

  // The open watch page already rendered the badge. Trust that and skip a request.
  function watchMetadataHasAiBadge(root) {
    if (root.querySelector('[aria-label*="made with AI" i]')) return true;
    // The visible badge text stays "AI" across languages. The aria-label does not.
    for (const badge of root.querySelectorAll('badge-shape, yt-badge-shape, ytd-badge-supported-renderer')) {
      if ((badge.textContent || '').trim() === 'AI') return true;
    }
    return false;
  }

  function absorbOpenWatchPage() {
    if (location.pathname !== '/watch') return;
    const id = new URL(location.href).searchParams.get('v');
    if (!id || !ID_RE.test(id) || verdicts.get(id) === true) return;
    const root = document.querySelector('ytd-watch-metadata, ytd-video-primary-info-renderer');
    if (!root || !watchMetadataHasAiBadge(root)) return;
    remember(id, true);
  }

  const observed = new Set();
  const visibility = new IntersectionObserver(
    (entries) => {
      const ids = [];
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const host = entry.target;
        visibility.unobserve(host);
        observed.delete(host);
        const id = host.getAttribute(HOST_ATTR);
        if (id && !verdicts.has(id)) ids.push(id);
      }
      if (ids.length) resolveIds(ids);
    },
    { rootMargin: '800px 0px' }
  );

  function scan() {
    absorbOpenWatchPage();

    for (const host of observed) {
      if (!host.isConnected) {
        visibility.unobserve(host);
        observed.delete(host);
      }
    }

    for (const host of document.querySelectorAll(THUMB_SELECTOR)) {
      if (host.parentElement && host.parentElement.closest(THUMB_SELECTOR)) continue;

      const id = videoIdForThumb(host);
      if (id) host.setAttribute(HOST_ATTR, id);
      else host.removeAttribute(HOST_ATTR);
      paint(host);

      if (id && !verdicts.has(id) && !observed.has(host)) {
        observed.add(host);
        visibility.observe(host);
      }
    }
  }

  let scanTimer = 0;
  let lastScan = 0;

  function scheduleScan() {
    if (scanTimer) return;
    const delay = Math.max(0, SCAN_WAIT_MS - (Date.now() - lastScan));
    scanTimer = setTimeout(() => {
      scanTimer = 0;
      lastScan = Date.now();
      scan();
    }, delay);
  }

  function isOwnMutation(record) {
    if (record.type !== 'childList') return false;
    const nodes = [...record.addedNodes, ...record.removedNodes];
    return nodes.length > 0 && nodes.every((node) => {
      return node.nodeType === 1 && node.classList.contains('ytai-stamp');
    });
  }

  new MutationObserver((records) => {
    if (records.every(isOwnMutation)) return;
    scheduleScan();
  }).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['href'],
  });

  window.addEventListener('yt-navigate-finish', scheduleScan);

  scan();
  pruneCache();
})();
