/**
 * Tella Video Detector
 *
 * Detects signed Tella HLS manifests on tella.tv story pages.
 */

const TELLA_DOMAIN_PATTERN = /(^|\.)tella\.tv$/i;
const TELLA_MANIFEST_PATTERN = /https:\/\/prod-stream\.tella\.tv\/media\/(?:manifest|rendition)\.m3u8/i;
const TELLA_IFRAME_PATTERN = /https?:\/\/(?:www\.)?tella\.tv\//i;
const TELLA_EMBED_PATTERN = /https:\/\/(?:www\.)?tella\.tv\/video\/[^/?#]+(?:\/embed)?/i;

function normalizeCandidateUrl(rawValue) {
  if (!rawValue || typeof rawValue !== "string") {
    return null;
  }

  let value = rawValue.trim();
  value = value
    .replace(/\\u0026/gi, "&")
    .replace(/&amp;/gi, "&")
    .replace(/\\\//g, "/")
    .replace(/^["']+|["']+$/g, "")
    .replace(/[\\'"]+$/g, "");

  if (!value.startsWith("http")) {
    return null;
  }

  try {
    return new URL(value).href;
  } catch (_) {
    return null;
  }
}

function isTellaManifestUrl(value) {
  return typeof value === "string" && TELLA_MANIFEST_PATTERN.test(value);
}

function getManifestExpiryEpoch(urlValue) {
  if (!urlValue || typeof urlValue !== "string") {
    return null;
  }

  try {
    const parsed = new URL(urlValue);
    const raw = parsed.searchParams.get("Expires");
    if (!raw) return null;
    const value = Number.parseInt(raw, 10);
    return Number.isFinite(value) ? value : null;
  } catch (_) {
    const match = urlValue.match(/[?&]Expires=(\d+)/i);
    if (!match) return null;
    const value = Number.parseInt(match[1], 10);
    return Number.isFinite(value) ? value : null;
  }
}

function isManifestLikelyExpired(urlValue, skewSeconds = 30) {
  const expiresAt = getManifestExpiryEpoch(urlValue);
  if (!expiresAt) return false;
  const now = Math.floor(Date.now() / 1000);
  return expiresAt <= (now + Math.max(0, skewSeconds));
}

function rankManifestCandidate(urlValue) {
  if (!urlValue || typeof urlValue !== "string") {
    return 0;
  }

  let score = 0;

  if (urlValue.includes("/manifest.m3u8")) {
    score += 3;
  }

  if (urlValue.includes("/rendition.m3u8") && /[?&]media_type=video(?:&|$)/i.test(urlValue)) {
    score += 2;
  }

  if (urlValue.includes("/rendition.m3u8")) {
    score += 1;
  }

  const expiresAt = getManifestExpiryEpoch(urlValue);
  if (expiresAt) {
    const now = Math.floor(Date.now() / 1000);
    const ttlSeconds = expiresAt - now;
    if (ttlSeconds <= 30) {
      score -= 100;
    } else {
      score += Math.min(20, Math.floor(ttlSeconds / 600));
    }
  }

  return score;
}

function chooseBestManifest(candidates) {
  const unique = Array.from(new Set((candidates || []).filter(Boolean)));
  if (unique.length === 0) {
    return null;
  }

  const ranked = unique.sort((a, b) => rankManifestCandidate(b) - rankManifestCandidate(a));
  const fresh = ranked.find((urlValue) => !isManifestLikelyExpired(urlValue));
  return fresh || ranked[0] || null;
}

function getManifestUrlFromPerformance() {
  try {
    const resources = performance.getEntriesByType("resource")
      .map((entry) => (entry && entry.name ? entry.name : ""))
      .filter((name) => isTellaManifestUrl(name));
    return chooseBestManifest(resources);
  } catch (_) {}

  return null;
}

function getManifestUrlsFromHtml() {
  const results = [];
  try {
    const html = document.documentElement ? document.documentElement.outerHTML : "";
    const regex = /https:(?:\\\/\\\/|\/\/)prod-stream\.tella\.tv(?:\\\/|\/)media(?:\\\/|\/)(?:manifest|rendition)\.m3u8[^"'<\s]*/gi;
    const matches = html.match(regex) || [];

    for (const match of matches) {
      const normalized = normalizeCandidateUrl(match);
      if (normalized && isTellaManifestUrl(normalized) && !results.includes(normalized)) {
        results.push(normalized);
      }
    }
  } catch (_) {}

  return results;
}

function getTellaIframeUrls() {
  const urls = [];
  const addIfUnique = (value) => {
    if (!value || urls.includes(value)) {
      return;
    }
    urls.push(value);
  };

  try {
    const iframeElements = document.querySelectorAll("iframe[src], iframe[data-src]");
    for (const iframeEl of iframeElements) {
      const rawValue = iframeEl.getAttribute("src") || iframeEl.getAttribute("data-src");
      const normalized = normalizeCandidateUrl(rawValue);
      if (normalized && TELLA_IFRAME_PATTERN.test(normalized)) {
        addIfUnique(normalized);
      }
    }
  } catch (_) {}

  return urls;
}

function hasTellaSignals() {
  if (isTellaDomain()) {
    return true;
  }

  const perfManifest = getManifestUrlFromPerformance();
  if (perfManifest) {
    return true;
  }

  const htmlManifests = getManifestUrlsFromHtml();
  if (htmlManifests.length > 0) {
    return true;
  }

  return getTellaIframeUrls().length > 0;
}

function extractStoryIdFromUrl(urlValue) {
  if (!urlValue) {
    return null;
  }

  try {
    const url = new URL(urlValue);
    const queryStoryId = url.searchParams.get("story_id");
    if (queryStoryId) {
      return queryStoryId;
    }
  } catch (_) {}

  const match = String(urlValue).match(/[?&]story_id=([^&]+)/i);
  return match ? decodeURIComponent(match[1]) : null;
}

function extractStoryIdFromPath(urlValue) {
  try {
    const url = new URL(urlValue);
    const match = url.pathname.match(/\/video\/([^/?#]+)/i);
    return match ? decodeURIComponent(match[1]) : null;
  } catch (_) {
    return null;
  }
}

function getPageTitle() {
  const heading = document.querySelector("h1");
  if (heading && heading.textContent && heading.textContent.trim()) {
    return heading.textContent.trim();
  }

  const ogTitle = document.querySelector('meta[property="og:title"]');
  const ogTitleValue = ogTitle && ogTitle.getAttribute("content");
  if (ogTitleValue) {
    return ogTitleValue.trim();
  }

  return document.title || "Tella Video";
}

function getThumbnailUrl() {
  const ogImage = document.querySelector('meta[property="og:image"]');
  const ogImageValue = ogImage && ogImage.getAttribute("content");
  if (ogImageValue) {
    return ogImageValue;
  }

  const posterVideo = document.querySelector("video[poster]");
  if (posterVideo && posterVideo.poster) {
    return posterVideo.poster;
  }

  return null;
}

function getDurationSeconds() {
  try {
    const durations = Array.from(document.querySelectorAll("video"))
      .map((video) => video.duration)
      .filter((duration) => Number.isFinite(duration) && duration > 0);
    if (durations.length > 0) {
      return Math.max(...durations);
    }
  } catch (_) {}

  return null;
}

function buildTellaVideoInfo(m3u8Url, source) {
  const storyId = extractStoryIdFromUrl(m3u8Url);
  const duration = getDurationSeconds();

  return {
    id: storyId ? `tella_${storyId}` : `tella_${Date.now()}`,
    platform: "Tella",
    type: "hls",
    isHLS: true,
    src: m3u8Url,
    m3u8Url,
    storyId,
    url: window.location.href,
    title: getPageTitle(),
    thumbnail: getThumbnailUrl(),
    duration,
    source,
  };
}

function buildTellaEmbedInfo(embedUrl, source) {
  const storyId = extractStoryIdFromUrl(embedUrl) || extractStoryIdFromPath(embedUrl);
  const duration = getDurationSeconds();

  return {
    id: storyId ? `tella_${storyId}` : `tella_${Date.now()}`,
    platform: "Tella",
    type: "embed",
    isHLS: true,
    src: embedUrl,
    embedUrl,
    storyId,
    url: embedUrl,
    title: getPageTitle(),
    thumbnail: getThumbnailUrl(),
    duration,
    source,
  };
}

function getTellaEmbedUrlFromIframes() {
  try {
    const frames = Array.from(document.querySelectorAll("iframe[src], iframe[data-src]"));
    for (const frame of frames) {
      const rawValue = frame.getAttribute("src") || frame.getAttribute("data-src") || "";
      const normalized = normalizeCandidateUrl(rawValue);
      if (normalized && TELLA_EMBED_PATTERN.test(normalized)) {
        return normalized;
      }
    }
  } catch (_) {}

  return null;
}

function getTellaEmbedUrlFromHtml() {
  try {
    const html = document.documentElement ? document.documentElement.outerHTML : "";
    const match = html.match(
      /https:(?:\\\/\\\/|\/\/)(?:www\.)?tella\.tv(?:\\\/|\/)video(?:\\\/|\/)[^"'<\s]+/i
    );
    if (!match || !match[0]) {
      return null;
    }

    const normalized = normalizeCandidateUrl(match[0]);
    if (normalized && TELLA_EMBED_PATTERN.test(normalized)) {
      return normalized;
    }
  } catch (_) {}

  return null;
}

export function isTellaDomain() {
  try {
    return TELLA_DOMAIN_PATTERN.test(window.location.hostname);
  } catch (_) {
    return false;
  }
}

export function isTellaDetectorAvailable() {
  return hasTellaSignals();
}

export function findTellaNativeVideo() {
  const manifestCandidates = [];

  const performanceManifestUrl = getManifestUrlFromPerformance();
  if (performanceManifestUrl) {
    manifestCandidates.push({
      url: performanceManifestUrl,
      source: "resource-timing",
    });
  }

  const htmlManifestUrls = getManifestUrlsFromHtml();
  for (const manifestUrl of htmlManifestUrls) {
    manifestCandidates.push({
      url: manifestUrl,
      source: "html-scan",
    });
  }

  const iframeUrls = getTellaIframeUrls();
  const iframeManifestUrls = iframeUrls.filter((urlValue) =>
    isTellaManifestUrl(urlValue)
  );
  for (const manifestUrl of iframeManifestUrls) {
    manifestCandidates.push({
      url: manifestUrl,
      source: "iframe-src",
    });
  }

  const bestManifestUrl = chooseBestManifest(
    manifestCandidates.map((entry) => entry.url)
  );
  if (bestManifestUrl) {
    const bestSource =
      manifestCandidates.find((entry) => entry.url === bestManifestUrl)?.source ||
      "manifest";
    return buildTellaVideoInfo(bestManifestUrl, bestSource);
  }

  const iframeEmbedUrl = getTellaEmbedUrlFromIframes();
  if (iframeEmbedUrl) {
    return buildTellaEmbedInfo(iframeEmbedUrl, "iframe-embed");
  }

  const htmlEmbedUrl = getTellaEmbedUrlFromHtml();
  if (htmlEmbedUrl) {
    return buildTellaEmbedInfo(htmlEmbedUrl, "html-embed");
  }

  try {
    const currentUrl = window.location.href;
    if (TELLA_EMBED_PATTERN.test(currentUrl)) {
      return buildTellaEmbedInfo(currentUrl, "self-embed-url");
    }
  } catch (_) {}

  return null;
}

export function findAllTellaVideos() {
  const video = findTellaNativeVideo();
  return video ? [video] : [];
}

function findBestTellaHostElement(info) {
  if (info && info.element instanceof HTMLElement) {
    const preferred = info.element.closest(
      "media-theme, hls-video, [class*='player'], [data-testid*='player']"
    );
    if (preferred && preferred !== info.element) {
      return preferred;
    }
    if (info.element.tagName === "VIDEO") {
      return info.element.parentElement || info.element;
    }
    return info.element;
  }

  const videos = Array.from(document.querySelectorAll("video"))
    .map((videoEl) => {
      const rect = videoEl.getBoundingClientRect();
      const visibleWidth = Math.max(
        0,
        Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0)
      );
      const visibleHeight = Math.max(
        0,
        Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0)
      );
      return {
        el: videoEl,
        area: Math.max(0, rect.width) * Math.max(0, rect.height),
        visibleArea: visibleWidth * visibleHeight,
      };
    })
    .filter((entry) => entry.area > 0 && entry.visibleArea > 0)
    .sort((a, b) => b.visibleArea - a.visibleArea || b.area - a.area);

  if (videos.length === 0) {
    return null;
  }

  const bestVideo = videos[0].el;
  const preferredContainer = bestVideo.closest(
    "media-theme, hls-video, [class*='player'], [data-testid*='player']"
  );
  if (preferredContainer && preferredContainer !== bestVideo) {
    return preferredContainer;
  }

  return bestVideo.parentElement || bestVideo;
}

function __tella_buildDownloadButton(info) {
  const button = document.createElement("button");
  button.textContent = "Download";
  button.title = info.title || "Tella video";
  button.style.setProperty("pointer-events", "auto", "important");
  button.style.setProperty("position", "relative", "important");
  button.style.setProperty("display", "inline-block", "important");
  button.style.setProperty("margin", "0", "important");
  button.style.padding = "6px 10px";
  button.style.border = "none";
  button.style.borderRadius = "6px";
  button.style.background = "#1f55c6";
  button.style.color = "#fff";
  button.style.fontSize = "12px";
  button.style.setProperty("white-space", "nowrap", "important");
  button.style.cursor = "pointer";
  button.style.boxShadow = "0 2px 6px rgba(0,0,0,0.35)";
  button.addEventListener("mouseenter", () => {
    button.style.background = "#2a6ef5";
  });
  button.addEventListener("mouseleave", () => {
    button.style.background = "#1f55c6";
  });
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    try {
      chrome.runtime.sendMessage({
        action: "downloadVideo",
        url: info.m3u8Url || info.src || window.location.href,
        videoInfo: info,
      });
    } catch (error) {
      console.error("Failed to trigger Tella download:", error);
    }
  });

  return button;
}

function __tella_attachButtonToHost(hostEl, info) {
  if (!hostEl || !(hostEl instanceof HTMLElement) || !info) {
    return;
  }

  const resolvedHostEl =
    hostEl.tagName === "VIDEO" ? hostEl.parentElement || hostEl : hostEl;

  const shadowRoot = resolvedHostEl.shadowRoot || null;
  const attachTarget = shadowRoot || resolvedHostEl;
  const buttonId = info.id || "tella";

  if (!resolvedHostEl.id) {
    try {
      resolvedHostEl.id = "tella-el-" + Math.random().toString(36).slice(2, 9);
    } catch (_) {}
  }

  const existing = attachTarget.querySelector?.(
    `div[data-skool-dl-btn="${buttonId}"][data-for-element-id="${resolvedHostEl.id}"]`
  );
  if (existing) {
    return;
  }

  const container = document.createElement("div");
  container.setAttribute("data-skool-dl-btn", buttonId);
  container.setAttribute("data-platform", "tella");
  container.setAttribute("data-for-element-id", resolvedHostEl.id);
  container.style.setProperty("position", "absolute", "important");
  container.style.setProperty("top", "8px", "important");
  container.style.setProperty("right", "8px", "important");
  container.style.setProperty("left", "auto", "important");
  container.style.setProperty("bottom", "auto", "important");
  container.style.setProperty("z-index", "2147483647", "important");
  container.style.setProperty("pointer-events", "none", "important");
  container.style.setProperty("display", "block", "important");
  container.style.setProperty("width", "max-content", "important");
  container.appendChild(__tella_buildDownloadButton(info));

  const computed = window.getComputedStyle(resolvedHostEl);
  if (computed.position === "static") {
    resolvedHostEl.style.position = "relative";
  }

  try {
    attachTarget.appendChild(container);
  } catch (error) {
    console.warn("Failed to append Tella overlay", error);
  }
}

function attachTellaDownloadButtons() {
  try {
    let videos = findAllTellaVideos();

    if (!videos || videos.length === 0) {
      const fallbackEmbed =
        getTellaEmbedUrlFromIframes() ||
        getTellaEmbedUrlFromHtml() ||
        (TELLA_EMBED_PATTERN.test(window.location.href) ? window.location.href : null);

      if (fallbackEmbed) {
        videos = [buildTellaEmbedInfo(fallbackEmbed, "overlay-fallback")];
      } else if (hasTellaSignals()) {
        videos = [
          {
            id: `tella_${Date.now()}`,
            platform: "Tella",
            type: "overlay-fallback",
            src: window.location.href,
            url: window.location.href,
            title: getPageTitle(),
            thumbnail: getThumbnailUrl(),
            duration: getDurationSeconds(),
            source: "overlay-fallback-signals",
          },
        ];
      } else {
        return;
      }
    }

    for (const info of videos) {
      const hostEl = findBestTellaHostElement(info);
      if (!hostEl) {
        continue;
      }
      __tella_attachButtonToHost(hostEl, info);
    }
  } catch (error) {
    console.warn("Failed to attach Tella buttons:", error);
  }
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  try {
    if (!window.__tellaButtonsObserverAttached) {
      window.__tellaButtonsObserverAttached = true;

      const scheduleAttach = () => {
        setTimeout(() => {
          try {
            attachTellaDownloadButtons();
          } catch (_) {}
        }, 200);
      };

      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", scheduleAttach, { once: true });
      } else {
        scheduleAttach();
      }

      document.addEventListener("play", scheduleAttach, true);

      const observer = new MutationObserver((mutations) => {
        let shouldAttach = false;
        for (const mutation of mutations) {
          if (mutation.type !== "childList" || !mutation.addedNodes.length) {
            continue;
          }
          for (const node of mutation.addedNodes) {
            if (node.nodeType !== Node.ELEMENT_NODE) {
              continue;
            }
            const el = node;
            if (
              el.matches?.("video, iframe[src*='tella.tv'], iframe[data-src*='tella.tv']") ||
              el.querySelector?.("video, iframe[src*='tella.tv'], iframe[data-src*='tella.tv']")
            ) {
              shouldAttach = true;
              break;
            }
          }
          if (shouldAttach) {
            break;
          }
        }

        if (shouldAttach) {
          scheduleAttach();
        }
      });

      try {
        observer.observe(document.body, { childList: true, subtree: true });
      } catch (_) {
        document.addEventListener(
          "DOMContentLoaded",
          () => {
            try {
              observer.observe(document.body, { childList: true, subtree: true });
            } catch (_) {}
          },
          { once: true }
        );
      }
    }
  } catch (_) {}
}
