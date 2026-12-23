// ================================================================================
// TELLA HANDLER
// ================================================================================

import { SkoolHandler } from "./skool-handler.js";

export class TellaHandler extends SkoolHandler {
  constructor(utils) {
    super(utils);
    this.utils = utils;
    this._tellaWarmupRetryByDownloadId = new Set();
  }

  isMeaningfulTitle(value) {
    if (typeof value !== "string") return false;
    const title = value.trim();
    if (!title) return false;
    if (/^tella video$/i.test(title)) return false;
    if (/^video(?:\s+from)?$/i.test(title)) return false;
    return true;
  }

  isTellaManifestUrl(url) {
    return typeof url === "string" &&
      (url.includes("prod-stream.tella.tv/media/manifest.m3u8") ||
        url.includes("prod-stream.tella.tv/media/rendition.m3u8"));
  }

  isVideoOnlyRenditionUrl(urlValue) {
    return (
      typeof urlValue === "string" &&
      urlValue.includes("/rendition.m3u8") &&
      /[?&]media_type=video(?:&|$)/i.test(urlValue)
    );
  }

  rankManifestCandidate(urlValue) {
    if (!this.isTellaManifestUrl(urlValue)) {
      return -1;
    }

    let score = 0;
    if (urlValue.includes("/manifest.m3u8")) score += 50;
    if (urlValue.includes("/rendition.m3u8")) score += 30;
    if (/[?&]media_type=video(?:&|$)/i.test(urlValue)) score += 15;
    if (/[?&]media_type=audio(?:&|$)/i.test(urlValue)) score -= 25;
    if (/[?&](Policy|Signature|Key-Pair-Id|Expires)=/i.test(urlValue)) score += 20;
    if (/[?&]story_id=/i.test(urlValue)) score += 5;

    const expiresAt = this.getManifestExpiryEpoch(urlValue);
    if (expiresAt) {
      const now = Math.floor(Date.now() / 1000);
      const ttlSeconds = expiresAt - now;
      if (ttlSeconds <= 30) {
        // Strongly deprioritize stale/near-expired signed manifests.
        score -= 200;
      } else {
        // Prefer fresher manifests when several candidates exist.
        score += Math.min(40, Math.floor(ttlSeconds / 300));
      }
    }

    return score;
  }

  getManifestExpiryEpoch(urlValue) {
    if (!urlValue || typeof urlValue !== "string") return null;
    try {
      const parsed = new URL(urlValue);
      const raw = parsed.searchParams.get("Expires");
      if (raw) {
        const value = Number.parseInt(raw, 10);
        if (Number.isFinite(value)) return value;
      }
    } catch (_) {
      // Fall through to regex/policy parsing below.
    }

    const expiresMatch = urlValue.match(/[?&]Expires=(\d+)/i);
    if (expiresMatch) {
      const value = Number.parseInt(expiresMatch[1], 10);
      if (Number.isFinite(value)) return value;
    }

    const extractEpochFromPolicy = (policyValue) => {
      if (!policyValue || typeof policyValue !== "string") return null;
      try {
        // URL-safe base64 decode.
        let normalized = policyValue.replace(/-/g, "+").replace(/_/g, "/");
        const remainder = normalized.length % 4;
        if (remainder === 2) normalized += "==";
        if (remainder === 3) normalized += "=";
        if (remainder === 1) return null;
        const decoded = atob(normalized);
        const match = decoded.match(/"AWS:EpochTime"\s*:\s*(\d+)/);
        if (!match) return null;
        const value = Number.parseInt(match[1], 10);
        return Number.isFinite(value) ? value : null;
      } catch (_) {
        return null;
      }
    };

    try {
      const parsed = new URL(urlValue);
      const policyValue = parsed.searchParams.get("Policy");
      const fromPolicy = extractEpochFromPolicy(policyValue);
      if (fromPolicy) return fromPolicy;
    } catch (_) {
      // Ignore and fall back to regex extraction.
    }

    const policyMatch = urlValue.match(/[?&]Policy=([^&]+)/i);
    if (policyMatch) {
      const fromPolicy = extractEpochFromPolicy(decodeURIComponent(policyMatch[1]));
      if (fromPolicy) return fromPolicy;
    }

    return null;
  }

  isManifestLikelyExpired(urlValue, skewSeconds = 30) {
    const expiresAt = this.getManifestExpiryEpoch(urlValue);
    if (!expiresAt) return false;
    const now = Math.floor(Date.now() / 1000);
    return expiresAt <= (now + Math.max(0, skewSeconds));
  }

  extractStoryIdFromUrl(urlValue) {
    if (!urlValue || typeof urlValue !== "string") return null;
    try {
      const parsed = new URL(urlValue);
      return parsed.searchParams.get("story_id");
    } catch (_) {
      const match = urlValue.match(/[?&]story_id=([^&]+)/i);
      return match ? decodeURIComponent(match[1]) : null;
    }
  }

  isSameTellaStory(leftInfo, rightInfo) {
    const leftId =
      leftInfo?.storyId ||
      this.extractStoryIdFromUrl(leftInfo?.m3u8Url) ||
      this.extractStoryIdFromUrl(leftInfo?.src) ||
      this.extractStoryIdFromUrl(leftInfo?.manifestUrl) ||
      this.extractStoryIdFromUrl(leftInfo?.url);
    const rightId =
      rightInfo?.storyId ||
      this.extractStoryIdFromUrl(rightInfo?.m3u8Url) ||
      this.extractStoryIdFromUrl(rightInfo?.src) ||
      this.extractStoryIdFromUrl(rightInfo?.manifestUrl) ||
      this.extractStoryIdFromUrl(rightInfo?.url);
    return !!leftId && !!rightId && leftId === rightId;
  }

  async getRecentDetectedTellaInfo() {
    try {
      const data = await chrome.storage.local.get("detectedVideo");
      const videoInfo = data?.detectedVideo;
      if (!videoInfo || typeof videoInfo !== "object") return null;
      if (String(videoInfo.platform || "").toLowerCase() !== "tella") return null;

      const ageMs = Date.now() - Number(videoInfo.timestamp || 0);
      if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > 120000) {
        return null;
      }

      return videoInfo;
    } catch (_) {
      return null;
    }
  }

  async waitForTabComplete(tabId, timeoutMs = 12000) {
    return await new Promise((resolve) => {
      let finished = false;
      let timeout = null;
      const onUpdated = (updatedTabId, changeInfo) => {
        if (updatedTabId !== tabId) return;
        if (changeInfo?.status === "complete") {
          if (finished) return;
          finished = true;
          if (timeout) clearTimeout(timeout);
          chrome.tabs.onUpdated.removeListener(onUpdated);
          resolve(true);
        }
      };

      chrome.tabs.onUpdated.addListener(onUpdated);
      timeout = setTimeout(() => {
        if (finished) return;
        finished = true;
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve(false);
      }, Math.max(1000, timeoutMs));
    });
  }

  async acquireFreshManifestFromStoryView(seedInfo, storyId, downloadId) {
    if (!storyId) return null;

    const viewUrl = `https://www.tella.tv/video/${storyId}/view?serp_refresh=${Date.now()}`;
    let tabId = null;
    try {
      this.utils.sendProgressToPopup(
        4,
        "Refreshing Tella access in background tab...",
        "",
        downloadId
      );
      const created = await chrome.tabs.create({ url: viewUrl, active: false });
      tabId = created?.id ?? null;
      if (typeof tabId !== "number") {
        return null;
      }

      await this.waitForTabComplete(tabId, 12000);

      const seed = this.mergeVideoInfo(seedInfo || {}, {
        platform: "Tella",
        storyId,
        url: viewUrl,
        embedUrl: viewUrl,
      });

      const refreshed = await this.refreshManifestAfterPlayback(tabId, seed, 3);
      const refreshedInfo = this.mergeVideoInfo(seed, refreshed?.videoInfo || {});

      let best = refreshed?.m3u8Url || this.resolveManifestUrl(refreshedInfo);
      if (!best || this.isManifestLikelyExpired(best)) {
        const pageCandidate = await this.resolveManifestFromTellaPages(refreshedInfo);
        if (pageCandidate && !this.isManifestLikelyExpired(pageCandidate)) {
          best = pageCandidate;
        }
      }

      if (best && !this.isManifestLikelyExpired(best)) {
        console.log("Recovered fresh signed Tella manifest from detached view tab");
        return { videoInfo: refreshedInfo, m3u8Url: best };
      }
      return null;
    } catch (error) {
      console.warn("Detached Tella view refresh failed:", error?.message || error);
      return null;
    } finally {
      if (typeof tabId === "number") {
        try {
          await chrome.tabs.remove(tabId);
        } catch (_) {}
      }
    }
  }

  resolveManifestUrl(videoInfo) {
    if (!videoInfo || typeof videoInfo !== "object") {
      return null;
    }

    const candidates = [
      videoInfo.m3u8Url,
      videoInfo.src,
      videoInfo.embedUrl,
      videoInfo.manifestUrl,
      videoInfo.url,
    ].filter(Boolean);

    const ranked = candidates
      .filter((url) => this.isTellaManifestUrl(url))
      .sort((a, b) => this.rankManifestCandidate(b) - this.rankManifestCandidate(a));

    if (ranked.length === 0) {
      return null;
    }

    const fresh = ranked.find((url) => !this.isManifestLikelyExpired(url));
    return fresh || ranked[0] || null;
  }

  mergeVideoInfo(baseInfo, incomingInfo) {
    const base = baseInfo && typeof baseInfo === "object" ? baseInfo : {};
    const incoming = incomingInfo && typeof incomingInfo === "object" ? incomingInfo : {};

    const merged = { ...base, ...incoming };

    const baseManifest = this.resolveManifestUrl(base);
    const incomingManifest = this.resolveManifestUrl(incoming);
    if (baseManifest || incomingManifest) {
      const bestManifest = [baseManifest, incomingManifest]
        .filter(Boolean)
        .sort((a, b) => this.rankManifestCandidate(b) - this.rankManifestCandidate(a))[0];
      merged.m3u8Url = bestManifest;
      merged.src = bestManifest;
    }

    if (!merged.embedUrl && typeof incoming.url === "string" && incoming.url.includes("tella.tv/video/")) {
      merged.embedUrl = incoming.url;
    }
    if (!merged.embedUrl && typeof base.url === "string" && base.url.includes("tella.tv/video/")) {
      merged.embedUrl = base.url;
    }

    if (this.isMeaningfulTitle(base.title) && !this.isMeaningfulTitle(incoming.title)) {
      merged.title = base.title;
    }
    if (!merged.thumbnail && base.thumbnail) {
      merged.thumbnail = base.thumbnail;
    }
    if ((merged.duration == null || !Number.isFinite(merged.duration)) && Number.isFinite(base.duration)) {
      merged.duration = base.duration;
    }

    if (!merged.platform) merged.platform = "Tella";
    if (!this.isMeaningfulTitle(merged.title)) merged.title = "Tella Video";

    return merged;
  }

  async queryTopFrameForTellaInfo(tabId) {
    try {
      const response = await chrome.tabs.sendMessage(
        tabId,
        { action: "findTellaVideo" },
        { frameId: 0 }
      );
      if (response?.success && response.embedInfo) {
        return response.embedInfo;
      }
    } catch (_) {}

    return null;
  }

  async scanAllFramesForTellaInfo(tabId) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => {
          const normalize = (rawValue) => {
            if (!rawValue || typeof rawValue !== "string") return null;
            let value = rawValue.trim();
            value = value
              .replace(/\\u0026/gi, "&")
              .replace(/&amp;/gi, "&")
              .replace(/\\\//g, "/")
              .replace(/^["']+|["']+$/g, "")
              .replace(/[\\'"]+$/g, "");
            if (!value.startsWith("http")) return null;
            try {
              return new URL(value).href;
            } catch (_) {
              return null;
            }
          };

          const manifestRegex = /https:\/\/prod-stream\.tella\.tv\/media\/(?:manifest|rendition)\.m3u8/i;
          const embedRegex = /https:\/\/(?:www\.)?tella\.tv\/video\/[^/?#]+(?:\/embed)?/i;
          const manifests = new Set();
          const embeds = new Set();

          const addManifest = (value) => {
            const normalized = normalize(value);
            if (normalized && manifestRegex.test(normalized)) manifests.add(normalized);
          };
          const addEmbed = (value) => {
            const normalized = normalize(value);
            if (normalized && embedRegex.test(normalized)) embeds.add(normalized);
          };

          try {
            for (const entry of performance.getEntriesByType("resource")) {
              if (entry?.name) addManifest(entry.name);
            }
          } catch (_) {}

          try {
            const html = document.documentElement?.outerHTML || "";
            const manifestMatches = html.match(/https:(?:\\\/\\\/|\/\/)prod-stream\.tella\.tv(?:\\\/|\/)media(?:\\\/|\/)(?:manifest|rendition)\.m3u8[^"'<\s]*/gi) || [];
            for (const match of manifestMatches) addManifest(match);

            const embedMatches = html.match(/https:(?:\\\/\\\/|\/\/)(?:www\.)?tella\.tv(?:\\\/|\/)video(?:\\\/|\/)[^"'<\s]+/gi) || [];
            for (const match of embedMatches) addEmbed(match);
          } catch (_) {}

          try {
            const nodes = document.querySelectorAll("iframe[src], iframe[data-src], video[src], source[src], a[href]");
            for (const node of nodes) {
              const src = node.getAttribute("src") || node.getAttribute("data-src") || node.getAttribute("href");
              addManifest(src);
              addEmbed(src);
            }
          } catch (_) {}

          try {
            addEmbed(window.location.href);
          } catch (_) {}

          let title = "";
          try {
            const getText = (selector) => {
              const value = document.querySelector(selector)?.textContent?.trim() || "";
              return value || "";
            };

            const titleCandidates = [
              getText('[role="dialog"] main h2'),
              getText('dialog main h2'),
              getText('[role="dialog"] h2'),
              getText("main h2"),
              getText("h2"),
              getText("h1"),
              document.querySelector('meta[property="og:title"]')?.getAttribute("content")?.trim() || "",
              document.title || "",
            ].filter(Boolean);

            title = titleCandidates[0] || "";
          } catch (_) {}

          let thumbnail = null;
          try {
            thumbnail =
              document.querySelector('meta[property="og:image"]')?.getAttribute("content") ||
              document.querySelector("video[poster]")?.poster ||
              null;
          } catch (_) {}

          let duration = null;
          try {
            const durations = Array.from(document.querySelectorAll("video"))
              .map((video) => video.duration)
              .filter((value) => Number.isFinite(value) && value > 0);
            if (durations.length > 0) duration = Math.max(...durations);
          } catch (_) {}

          return {
            frameUrl: window.location.href,
            title,
            thumbnail,
            duration,
            manifestCandidates: Array.from(manifests),
            embedCandidates: Array.from(embeds),
          };
        },
      });

      const candidates = [];
      const embedCandidates = [];
      const framePayloads = [];

      for (const result of results || []) {
        const payload = result?.result;
        if (!payload || typeof payload !== "object") continue;

        framePayloads.push({ ...payload, frameId: result.frameId });

        if (Array.isArray(payload.manifestCandidates)) {
          for (const candidate of payload.manifestCandidates) {
            candidates.push(candidate);
          }
        }
        if (Array.isArray(payload.embedCandidates)) {
          for (const embed of payload.embedCandidates) {
            embedCandidates.push(embed);
          }
        }
      }

      const uniqueCandidates = Array.from(new Set(candidates)).filter((url) => this.isTellaManifestUrl(url));
      const rankedCandidates = uniqueCandidates
        .sort((a, b) => this.rankManifestCandidate(b) - this.rankManifestCandidate(a));
      const bestManifest = rankedCandidates.find((url) => !this.isManifestLikelyExpired(url))
        || rankedCandidates[0]
        || null;

      const uniqueEmbeds = Array.from(new Set(embedCandidates));
      const topFramePayload = framePayloads.find((entry) => entry.frameId === 0) || null;
      const manifestOwnerPayload = bestManifest
        ? framePayloads.find((entry) => Array.isArray(entry.manifestCandidates) && entry.manifestCandidates.includes(bestManifest)) || null
        : null;
      const primaryEmbed = uniqueEmbeds[0] || null;
      const embedOwnerPayload = primaryEmbed
        ? framePayloads.find((entry) => Array.isArray(entry.embedCandidates) && entry.embedCandidates.includes(primaryEmbed)) || null
        : null;
      const tellaFramePayload =
        framePayloads.find(
          (entry) =>
            typeof entry?.frameUrl === "string" &&
            entry.frameUrl.includes("tella.tv") &&
            (this.isMeaningfulTitle(entry.title) || entry.thumbnail || entry.duration != null)
        ) || null;
      const anyRichPayload =
        framePayloads.find((entry) => this.isMeaningfulTitle(entry.title) || entry.thumbnail || entry.duration != null) || null;

      const preferredPayload =
        manifestOwnerPayload ||
        embedOwnerPayload ||
        tellaFramePayload ||
        anyRichPayload ||
        topFramePayload ||
        framePayloads[0] ||
        null;

      const preferredTitle =
        [
          manifestOwnerPayload?.title,
          embedOwnerPayload?.title,
          tellaFramePayload?.title,
          anyRichPayload?.title,
          topFramePayload?.title,
        ].find((value) => this.isMeaningfulTitle(value)) || null;

      const preferredThumbnail =
        manifestOwnerPayload?.thumbnail ||
        embedOwnerPayload?.thumbnail ||
        tellaFramePayload?.thumbnail ||
        anyRichPayload?.thumbnail ||
        topFramePayload?.thumbnail ||
        null;

      const preferredDuration =
        [manifestOwnerPayload, embedOwnerPayload, tellaFramePayload, anyRichPayload, topFramePayload]
          .map((entry) => entry?.duration)
          .find((value) => Number.isFinite(value) && value > 0) ?? null;

      if (!bestManifest && uniqueEmbeds.length === 0) {
        return null;
      }

      return {
        platform: "Tella",
        type: bestManifest ? "hls" : "embed",
        isHLS: !!bestManifest,
        m3u8Url: bestManifest || null,
        src: bestManifest || primaryEmbed || preferredPayload?.frameUrl || null,
        embedUrl: primaryEmbed || null,
        url: primaryEmbed || preferredPayload?.frameUrl || null,
        title: preferredTitle,
        thumbnail: preferredThumbnail,
        duration: preferredDuration,
        source: "frame-scan",
      };
    } catch (error) {
      console.warn("Tella frame scan failed:", error?.message || error);
      return null;
    }
  }

  async resolveTellaInfoForTab(tabId, seedInfo = null) {
    let info = seedInfo && typeof seedInfo === "object" ? { ...seedInfo } : {};
    let manifestUrl = this.resolveManifestUrl(info);

    const topFrameInfo = await this.queryTopFrameForTellaInfo(tabId);
    if (topFrameInfo) {
      info = this.mergeVideoInfo(info, topFrameInfo);
      manifestUrl = this.resolveManifestUrl(info);
    }

    const frameScanInfo = await this.scanAllFramesForTellaInfo(tabId);
    if (frameScanInfo) {
      info = this.mergeVideoInfo(info, frameScanInfo);
      manifestUrl = this.resolveManifestUrl(info);
    }

    return {
      videoInfo: info,
      m3u8Url: manifestUrl,
    };
  }

  rankManifestUrl(urlValue) {
    if (!urlValue || typeof urlValue !== "string") {
      return 0;
    }

    if (urlValue.includes("/manifest.m3u8")) {
      return 3;
    }

    if (
      urlValue.includes("/rendition.m3u8") &&
      /[?&]media_type=video(?:&|$)/i.test(urlValue)
    ) {
      return 2;
    }

    if (urlValue.includes("/rendition.m3u8")) {
      return 1;
    }

    return 0;
  }

  extractManifestUrlsFromHtml(rawHtml) {
    if (!rawHtml || typeof rawHtml !== "string") {
      return [];
    }

    const regex =
      /https:(?:\\\/\\\/|\/\/)prod-stream\.tella\.tv(?:\\\/|\/)media(?:\\\/|\/)(?:manifest|rendition)\.m3u8[^"'<\s]*/gi;
    const matches = rawHtml.match(regex) || [];
    const normalized = [];

    for (const match of matches) {
      const candidate = String(match)
        .replace(/\\u0026/gi, "&")
        .replace(/&amp;/gi, "&")
        .replace(/\\\//g, "/")
        .replace(/^["']+|["']+$/g, "")
        .replace(/[\\'"]+$/g, "");

      try {
        const href = new URL(candidate).href;
        if (!normalized.includes(href)) {
          normalized.push(href);
        }
      } catch (_) {}
    }

    return normalized.sort((a, b) => this.rankManifestCandidate(b) - this.rankManifestCandidate(a));
  }

  async warmupTellaPlayback(tabId) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => {
          const isVisible = (el) => {
            if (!el || !(el instanceof Element)) return false;
            const rect = el.getBoundingClientRect();
            if (!rect || rect.width <= 0 || rect.height <= 0) return false;
            const style = window.getComputedStyle(el);
            return style.display !== "none" && style.visibility !== "hidden";
          };

          const clickSelectors = [
            "button[aria-label*='Play' i]",
            "button[title*='Play' i]",
            "button[data-testid*='play' i]",
            "[role='button'][aria-label*='Play' i]",
            ".vjs-big-play-button",
            ".plyr__control--overlaid",
            ".mejs__overlay-button",
            ".play-button",
          ];

          let clicked = 0;
          for (const selector of clickSelectors) {
            const nodes = Array.from(document.querySelectorAll(selector)).slice(0, 3);
            for (const node of nodes) {
              if (!isVisible(node)) continue;
              try {
                node.click();
                clicked += 1;
              } catch (_) {}
            }
          }

          const videos = Array.from(document.querySelectorAll("video"));
          let touched = false;
          for (const video of videos) {
            try {
              video.muted = true;
              const maybePromise = video.play?.();
              if (maybePromise && typeof maybePromise.catch === "function") {
                maybePromise.catch(() => {});
              }
              touched = true;
            } catch (_) {}
          }
          return { frameUrl: window.location.href, touched, clicked, videoCount: videos.length };
        },
      });

      await new Promise((resolve) => setTimeout(resolve, 1600));

      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => {
          const videos = Array.from(document.querySelectorAll("video"));
          for (const video of videos) {
            try {
              video.pause?.();
            } catch (_) {}
          }
        },
      });

      return true;
    } catch (error) {
      console.warn("Tella playback warmup failed:", error?.message || error);
      return false;
    }
  }

  async refreshManifestAfterPlayback(tabId, seedInfo, attempts = 2) {
    let latestInfo = seedInfo && typeof seedInfo === "object" ? { ...seedInfo } : {};
    let latestManifest = this.resolveManifestUrl(latestInfo);

    for (let attempt = 0; attempt < Math.max(1, attempts); attempt += 1) {
      await this.warmupTellaPlayback(tabId);
      const resolved = await this.resolveTellaInfoForTab(tabId, latestInfo);
      latestInfo = this.mergeVideoInfo(latestInfo, resolved?.videoInfo || {});
      latestManifest = resolved?.m3u8Url || latestManifest;
      if (latestManifest && !this.isManifestLikelyExpired(latestManifest)) {
        return { videoInfo: latestInfo, m3u8Url: latestManifest };
      }
    }

    return { videoInfo: latestInfo, m3u8Url: latestManifest };
  }

  async resolveManifestFromTellaPages(videoInfo) {
    const pageCandidates = [];
    const seenPages = new Set();
    const addCandidate = (value) => {
      if (typeof value !== "string" || !value.includes("tella.tv/video/")) return;
      if (seenPages.has(value)) return;
      seenPages.add(value);
      pageCandidates.push(value);
    };
    const addCanonicalVariants = (storyId) => {
      if (!storyId) return;
      const base = `https://www.tella.tv/video/${storyId}`;
      addCandidate(`${base}/view`);
      addCandidate(base);
      addCandidate(`${base}/embed`);
    };
    const addFromUrl = (rawValue) => {
      if (typeof rawValue !== "string" || !rawValue.includes("tella.tv/video/")) return;
      addCandidate(rawValue);
      const storyId = this.extractStoryIdFromUrl(rawValue)
        || rawValue.match(/tella\.tv\/video\/([^/?#]+)/i)?.[1]
        || null;
      addCanonicalVariants(storyId);
    };

    addFromUrl(videoInfo?.embedUrl);
    addFromUrl(videoInfo?.url);
    addFromUrl(videoInfo?.src);

    const fallbackStoryId =
      videoInfo?.storyId ||
      this.extractStoryIdFromUrl(videoInfo?.m3u8Url) ||
      this.extractStoryIdFromUrl(videoInfo?.src) ||
      this.extractStoryIdFromUrl(videoInfo?.manifestUrl) ||
      this.extractStoryIdFromUrl(videoInfo?.url);

    if (fallbackStoryId) {
      addCanonicalVariants(fallbackStoryId);
    }

    let bestStaleCandidate = null;

    for (const pageUrl of pageCandidates) {
      const pageVariants = [pageUrl];
      try {
        const parsed = new URL(pageUrl);
        parsed.searchParams.set("serp_nocache", String(Date.now()));
        pageVariants.push(parsed.href);
      } catch (_) {}

      for (const targetUrl of pageVariants) {
        try {
          const response = await fetch(targetUrl, {
            method: "GET",
            credentials: "include",
            cache: "no-store",
            headers: {
              Pragma: "no-cache",
              "Cache-Control": "no-cache, no-store, max-age=0",
            },
          });
          if (!response.ok) {
            continue;
          }

          const html = await response.text();
          const manifests = this.extractManifestUrlsFromHtml(html);
          if (manifests.length === 0) {
            continue;
          }

          const freshManifest = manifests.find((urlValue) => !this.isManifestLikelyExpired(urlValue));
          if (freshManifest) {
            console.log("Resolved signed Tella manifest from embed/page HTML");
            return freshManifest;
          }

          if (!bestStaleCandidate && manifests[0]) {
            bestStaleCandidate = manifests[0];
          }
        } catch (_) {}
      }
    }

    return bestStaleCandidate;
  }

  async downloadVideo(videoInfo, downloadId = null) {
    const actualDownloadId = downloadId || this.utils.currentDownloadId;
    if (!actualDownloadId) {
      throw new Error("No download ID available - queue system error");
    }

    console.log(`Starting Tella download (id=${actualDownloadId})`);

    const globalState = this.utils.getGlobalState();
    this.utils.setGlobalState({
      activeDownloads: globalState.activeDownloads + 1,
    });

    try {
      const preferredTabId =
        typeof videoInfo?.tabId === "number"
          ? videoInfo.tabId
          : typeof videoInfo?.sourceTabId === "number"
            ? videoInfo.sourceTabId
            : null;
      const tab = preferredTabId != null
        ? await chrome.tabs.get(preferredTabId).catch(() => null)
        : (await chrome.tabs.query({
            active: true,
            currentWindow: true,
          }))?.[0];
      if (!tab || typeof tab.id !== "number") {
        throw new Error("No active tab found to extract Tella video info.");
      }

      this.utils.sendProgressToPopup(
        0,
        "Extracting Tella video information...",
        "",
        actualDownloadId
      );

      let finalVideoInfo = videoInfo && typeof videoInfo === "object" ? { ...videoInfo } : {};
      const recentDetected = await this.getRecentDetectedTellaInfo();
      if (recentDetected && this.isSameTellaStory(finalVideoInfo, recentDetected)) {
        finalVideoInfo = this.mergeVideoInfo(finalVideoInfo, recentDetected);
      }

      const resolved = await this.resolveTellaInfoForTab(tab.id, finalVideoInfo);
      finalVideoInfo = resolved.videoInfo || finalVideoInfo;
      let m3u8Url = resolved.m3u8Url;

      if (!m3u8Url || this.isManifestLikelyExpired(m3u8Url)) {
        if (m3u8Url && this.isManifestLikelyExpired(m3u8Url)) {
          console.warn("Detected stale/expired signed Tella manifest; attempting warmup refresh.");
        }
        this.utils.sendProgressToPopup(
          3,
          "Refreshing Tella video URL...",
          "",
          actualDownloadId
        );
        const refreshed = await this.refreshManifestAfterPlayback(tab.id, finalVideoInfo, 2);
        finalVideoInfo = this.mergeVideoInfo(finalVideoInfo, refreshed.videoInfo || {});
        m3u8Url = refreshed.m3u8Url || m3u8Url;
      }

      const pageManifest = await this.resolveManifestFromTellaPages(finalVideoInfo);
      if (pageManifest) {
        const currentScore = this.rankManifestCandidate(m3u8Url || "");
        const pageScore = this.rankManifestCandidate(pageManifest);
        if ((!m3u8Url || pageScore > currentScore) && !this.isManifestLikelyExpired(pageManifest)) {
          if (m3u8Url && m3u8Url !== pageManifest) {
            console.log("Upgrading Tella manifest URL to higher-quality page-derived candidate.");
          }
          m3u8Url = pageManifest;
        }
      }

      if (!m3u8Url || this.isManifestLikelyExpired(m3u8Url)) {
        const refreshed = await this.refreshManifestAfterPlayback(tab.id, finalVideoInfo, 2);
        finalVideoInfo = this.mergeVideoInfo(finalVideoInfo, refreshed.videoInfo || {});
        m3u8Url = refreshed.m3u8Url || m3u8Url;
      }

      if (!m3u8Url || this.isManifestLikelyExpired(m3u8Url)) {
        const storyId =
          finalVideoInfo?.storyId ||
          this.extractStoryIdFromUrl(m3u8Url) ||
          this.extractStoryIdFromUrl(finalVideoInfo?.m3u8Url) ||
          this.extractStoryIdFromUrl(finalVideoInfo?.src) ||
          this.extractStoryIdFromUrl(finalVideoInfo?.url);

        const detached = await this.acquireFreshManifestFromStoryView(
          finalVideoInfo,
          storyId,
          actualDownloadId
        );
        if (detached?.m3u8Url) {
          finalVideoInfo = this.mergeVideoInfo(finalVideoInfo, detached.videoInfo || {});
          m3u8Url = detached.m3u8Url;
        }
      }

      if (!m3u8Url || this.isManifestLikelyExpired(m3u8Url)) {
        throw new Error("Unable to obtain a fresh signed Tella manifest URL. Press play once and retry.");
      }

      const title = finalVideoInfo.title || videoInfo?.title || "Tella Video";
      const fileName = `${this.utils.sanitizeFileName(title)}.mp4`;

      // Reuse the existing robust HLS/fMP4 pipeline from SkoolHandler.
      try {
        await this.downloadSegmentsDirect(
          m3u8Url,
          fileName,
          null,
          tab.id,
          actualDownloadId
        );
      } catch (error) {
        const message = String(error?.message || "");
        const shouldRetryAfterWarmup =
          !this._tellaWarmupRetryByDownloadId.has(actualDownloadId) &&
          (
            /HTTP\s*403/i.test(message) ||
            /Failed to fetch M3U8 manifest via proxy/i.test(message)
          );

        if (!shouldRetryAfterWarmup) {
          throw error;
        }

        this._tellaWarmupRetryByDownloadId.add(actualDownloadId);
        console.warn("Tella manifest fetch blocked; performing one warmup refresh retry...");
        this.utils.sendProgressToPopup(
          5,
          "Refreshing Tella access token...",
          "",
          actualDownloadId
        );
        const refreshed = await this.refreshManifestAfterPlayback(tab.id, finalVideoInfo, 2);
        const retryManifest =
          refreshed?.m3u8Url ||
          await this.resolveManifestFromTellaPages(finalVideoInfo);

        let finalRetryManifest = retryManifest;
        if (!finalRetryManifest || this.isManifestLikelyExpired(finalRetryManifest)) {
          const storyId =
            finalVideoInfo?.storyId ||
            this.extractStoryIdFromUrl(finalRetryManifest) ||
            this.extractStoryIdFromUrl(finalVideoInfo?.m3u8Url) ||
            this.extractStoryIdFromUrl(finalVideoInfo?.src) ||
            this.extractStoryIdFromUrl(finalVideoInfo?.url);
          const detached = await this.acquireFreshManifestFromStoryView(
            finalVideoInfo,
            storyId,
            actualDownloadId
          );
          if (detached?.m3u8Url) {
            finalVideoInfo = this.mergeVideoInfo(finalVideoInfo, detached.videoInfo || {});
            finalRetryManifest = detached.m3u8Url;
          }
        }

        if (!finalRetryManifest || this.isManifestLikelyExpired(finalRetryManifest)) {
          throw new Error("Unable to refresh Tella access token. Press play once and retry.");
        }

        await this.downloadSegmentsDirect(
          finalRetryManifest,
          fileName,
          null,
          tab.id,
          actualDownloadId
        );
      } finally {
        this._tellaWarmupRetryByDownloadId.delete(actualDownloadId);
      }
    } catch (error) {
      console.error("Tella download failed:", error);
      if (String(error?.message || "").includes("cancelled by user")) {
        this.utils.sendDownloadCancelled("Tella download cancelled");
      } else {
        this.utils.sendDownloadError(`Tella Download Failed: ${error.message}`);
      }

      const state = this.utils.getGlobalState();
      this.utils.setGlobalState({
        activeDownloads: Math.max(0, state.activeDownloads - 1),
      });
      throw error;
    }
  }

  async findEmbed(request, sender, sendResponse) {
    try {
      let targetTabId = null;
      if (request && typeof request.tabId === "number") {
        targetTabId = request.tabId;
      } else if (sender?.tab && typeof sender.tab.id === "number") {
        targetTabId = sender.tab.id;
      } else {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tabs && tabs[0]) targetTabId = tabs[0].id;
      }

      if (typeof targetTabId !== "number") {
        sendResponse?.({ success: false, error: "No tabId available" });
        return null;
      }

      const resolved = await this.resolveTellaInfoForTab(targetTabId, null);
      if (resolved?.videoInfo && Object.keys(resolved.videoInfo).length > 0) {
        sendResponse?.({ success: true, embedInfo: resolved.videoInfo });
        return resolved.videoInfo;
      }

      sendResponse?.({ success: false, error: "No Tella video found" });
      return null;
    } catch (error) {
      console.error("Error finding Tella embed:", error);
      sendResponse?.({ success: false, error: error?.message || String(error) });
      return null;
    }
  }

  async extractVideoInfo(requestOrUrl, sender, sendResponse) {
    try {
      const explicitUrl =
        typeof requestOrUrl === "string" ? requestOrUrl : requestOrUrl?.url;

      const candidateTabIds = [];
      if (sender?.tab && typeof sender.tab.id === "number") {
        candidateTabIds.push(sender.tab.id);
      }

      const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
      if (activeTabs?.[0]?.id && !candidateTabIds.includes(activeTabs[0].id)) {
        candidateTabIds.push(activeTabs[0].id);
      }

      if (candidateTabIds.length === 0 || explicitUrl) {
        const allTabs = await chrome.tabs.query({});
        for (const tab of allTabs) {
          if (!tab?.id || !tab?.url) continue;
          if (tab.url.includes("tella.tv/video/")) {
            if (!candidateTabIds.includes(tab.id)) {
              candidateTabIds.push(tab.id);
            }
          }
        }
      }

      for (const tabId of candidateTabIds) {
        try {
          const resolved = await this.resolveTellaInfoForTab(tabId, explicitUrl ? { url: explicitUrl } : null);
          if (resolved?.videoInfo && Object.keys(resolved.videoInfo).length > 0) {
            if (typeof sendResponse === "function") {
              sendResponse({ success: true, videoInfo: resolved.videoInfo });
            }
            return resolved.videoInfo;
          }
        } catch (_) {}
      }

      if (typeof sendResponse === "function") {
        sendResponse({ success: false, error: "No Tella video found" });
      }
      return null;
    } catch (error) {
      console.error("Error extracting Tella video info:", error);
      if (typeof sendResponse === "function") {
        sendResponse({ success: false, error: error?.message || String(error) });
      }
      return null;
    }
  }

  async getAllVideos(tabIdOrRequest, sender, sendResponse) {
    try {
      let tabId = null;
      if (typeof tabIdOrRequest === "number") {
        tabId = tabIdOrRequest;
      } else if (tabIdOrRequest && typeof tabIdOrRequest.tabId === "number") {
        tabId = tabIdOrRequest.tabId;
      } else if (sender?.tab && typeof sender.tab.id === "number") {
        tabId = sender.tab.id;
      } else {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        tabId = tabs?.[0]?.id || null;
      }

      if (typeof tabId !== "number") {
        sendResponse?.([]);
        return [];
      }

      const resolved = await this.resolveTellaInfoForTab(tabId, null);
      const videos = resolved?.videoInfo && Object.keys(resolved.videoInfo).length > 0
        ? [resolved.videoInfo]
        : [];
      sendResponse?.(videos);
      return videos;

    } catch (error) {
      console.error("Error getting all Tella videos:", error);
      sendResponse?.([]);
      return [];
    }
  }
}
