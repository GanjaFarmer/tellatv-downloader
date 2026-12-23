/**
 * Video Detector Coordinator (Tella-only)
 */

import {
  findTellaNativeVideo,
  findAllTellaVideos,
  isTellaDomain,
} from "./tella-detector.js";

/**
 * Detect a single downloadable video on the current page.
 * @returns {Object|null}
 */
export function detectVideo() {
  if (!isTellaDomain()) {
    return null;
  }

  return findTellaNativeVideo();
}

/**
 * Detect all downloadable videos on the current page.
 * @returns {Array}
 */
export function detectAllVideos() {
  if (!isTellaDomain()) {
    return [];
  }

  return findAllTellaVideos().map((video) => ({
    ...video,
    platform: "Tella",
  }));
}

/**
 * Platform-specific enhanced detection.
 * @param {string} platform
 * @returns {Promise<Object|null>}
 */
export async function detectVideoWithEnhancements(platform) {
  if (!platform || typeof platform !== "string") {
    return detectVideo();
  }

  if (platform.toLowerCase() === "tella") {
    return findTellaNativeVideo();
  }

  return null;
}

/**
 * Platform availability map.
 * @returns {{ tella: boolean }}
 */
export function getPlatformAvailability() {
  return {
    tella: isTellaDomain() || !!findTellaNativeVideo(),
  };
}

/**
 * Current domain type.
 * @returns {"tella"|"third-party"}
 */
export function getCurrentDomainType() {
  if (isTellaDomain()) return "tella";
  return "third-party";
}

