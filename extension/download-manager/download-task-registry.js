/**
 * Download Task Registry
 *
 * Provides a single source of truth for download queue state, active tasks,
 * progress tracking, and chrome.downloads bookkeeping inside the background
 * service worker.
 */

function normalizeTrialAssetKey(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function deriveTrialAssetKey(videoInfo = {}) {
  if (!videoInfo || typeof videoInfo !== 'object') return '';
  const direct = normalizeTrialAssetKey(videoInfo.assetKey || videoInfo.downloadIntentId);
  if (direct) return direct;
  const keys = [
    'videoId', 'id', 'postId', 'mediaId', 'itemId', 'playbackId',
    'url', 'downloadUrl', 'videoUrl', 'src', 'permalink', 'pageUrl', 'm3u8Url', 'manifestUrl',
  ];
  const parts = [];
  for (const key of keys) {
    const value = normalizeTrialAssetKey(videoInfo[key]);
    if (value) parts.push(value);
    if (parts.length >= 4) break;
  }
  if (!parts.length) {
    const title = normalizeTrialAssetKey(videoInfo.title || videoInfo.filename || videoInfo.fileName);
    if (title && !/^video from /i.test(title)) parts.push(title);
  }
  return parts.length ? 'asset:' + parts.join('|') : '';
}

// Same-asset admission (TXXX active-download ADR): at most one execution per asset key, from a
// synchronous pre-Auth reservation until that execution's own confirmed terminal cleanup.
export const ACTIVE_DOWNLOAD_ERROR = 'This video is already downloading.';
// No derivable asset key: admission cannot be enforced, so the start is refused (never mapped to "active").
export const MISSING_ASSET_KEY_ERROR = 'Could not identify this video. Please reload the page and try again.';

export class ActiveDownloadError extends Error {
  constructor(message = ACTIVE_DOWNLOAD_ERROR) {
    super(message);
    this.name = 'ActiveDownloadError';
  }
}

export class DownloadTaskRegistry {
  constructor(options = {}) {
    this.maxConcurrent = options.maxConcurrent ?? null;
    this.items = new Map(); // downloadId -> state object
    this.queueOrder = []; // ordered list of queued download IDs
    this.chromeToDownloadId = new Map(); // chrome download id -> downloadId
    this.assetKeyToDownloadId = new Map(); // stable asset key -> owning downloadId
    this.reservations = new Map(); // asset key -> { token, downloadId|null } until owner terminal
    this.reservationCounter = 0;
    this.downloadIdCounter = 0;
  }

  /**
   * Synchronously claim an asset key before any await (no await between check and set).
   * Refused while any reservation or registered execution holds the key, including an entry
   * that is cancelled but not yet confirmed terminal (still present in `items`).
   */
  reserveAssetKey(assetKey) {
    const key = normalizeTrialAssetKey(assetKey);
    if (!key) return { ok: false, reason: 'missing-asset-key', error: MISSING_ASSET_KEY_ERROR };
    if (this.reservations.has(key) || this.assetKeyToDownloadId.has(key)) {
      return { ok: false, reason: 'active', error: ACTIVE_DOWNLOAD_ERROR };
    }
    const token = `reservation_${++this.reservationCounter}`;
    this.reservations.set(key, { token, downloadId: null });
    return { ok: true, token, assetKey: key };
  }

  /**
   * Release a reservation that never became a registered execution (Auth refusal, startup or
   * queueing failure). Owner-checked by token; once bound to a live entry only that entry's
   * removal releases the key.
   */
  releaseReservation(reservation) {
    const key = normalizeTrialAssetKey(reservation?.assetKey);
    const held = key ? this.reservations.get(key) : null;
    if (!held || held.token !== reservation.token) return false;
    if (held.downloadId && this.items.has(held.downloadId)) return false;
    this.reservations.delete(key);
    return true;
  }

  /**
   * Generate a consistent extension-scoped download id.
   */
  generateId() {
    const counter = ++this.downloadIdCounter;
    return `download_${counter}_${Date.now()}`;
  }

  /**
   * Create or upsert a queued download entry.
   */
  registerDownload({ id = null, videoInfo = {}, handler = null, handlerMethod = 'downloadVideo', utils = null, reservation = null } = {}) {
    const downloadId = id || this.generateId();
    const existing = this.items.get(downloadId);
    const timestamp = Date.now();

    // Never return another execution's entry: a held key is refused, not joined.
    const assetKey = reservation ? normalizeTrialAssetKey(reservation.assetKey) : deriveTrialAssetKey(videoInfo);
    if (reservation) {
      const held = this.reservations.get(assetKey);
      if (existing || !held || held.token !== reservation.token || held.downloadId) throw new ActiveDownloadError();
      held.downloadId = downloadId;
    } else if (assetKey && !existing) {
      if (this.reservations.has(assetKey) || this.assetKeyToDownloadId.has(assetKey)) throw new ActiveDownloadError();
      this.reservations.set(assetKey, { token: `implicit_${++this.reservationCounter}`, downloadId });
    }

    if (existing) {
      // Update mutable bits but keep existing phase so we do not reset active items accidentally.
      Object.assign(existing, {
        videoInfo: videoInfo || existing.videoInfo,
        handler: handler || existing.handler,
        handlerMethod: handlerMethod || existing.handlerMethod,
        utils: utils ?? existing.utils,
        lastUpdate: timestamp,
      });
      return existing;
    }

    const entry = {
      id: downloadId,
      assetKey,
      status: 'queued',
      videoInfo: videoInfo || {},
      handler,
      handlerMethod,
      utils,
      queueTimestamp: timestamp,
      startTime: null,
      endTime: null,
      progress: {
        percentage: 0,
        status: 'Queued',
        speed: '',
        timestamp,
      },
      abortController: null,
      promise: null,
      error: null,
      cancelled: false,
      chromeDownloadIds: new Set(),
      lastUpdate: timestamp,
    };

    this.items.set(downloadId, entry);
    if (assetKey) this.assetKeyToDownloadId.set(assetKey, downloadId);
    if (!this.queueOrder.includes(downloadId)) {
      this.queueOrder.push(downloadId);
    }
    return entry;
  }

  /**
   * Return true if registry holds this download id.
   */
  has(downloadId) {
    return this.items.has(downloadId);
  }

  /**
   * Fetch a download entry (mutable).
   */
  get(downloadId) {
    return this.items.get(downloadId) || null;
  }

  /**
   * Remove an entry entirely (used after completion/cancellation cleanup).
   */
  remove(downloadId) {
    const entry = this.items.get(downloadId);
    if (!entry) {
      return null;
    }
    this.items.delete(downloadId);
    // Owner-checked: a stale removal can never release a newer execution's key.
    if (entry.assetKey && this.assetKeyToDownloadId.get(entry.assetKey) === downloadId) this.assetKeyToDownloadId.delete(entry.assetKey);
    if (entry.assetKey && this.reservations.get(entry.assetKey)?.downloadId === downloadId) this.reservations.delete(entry.assetKey);
    this.queueOrder = this.queueOrder.filter((id) => id !== downloadId);
    // Remove chrome download mappings for this entry
    for (const [chromeId, mappedId] of Array.from(this.chromeToDownloadId.entries())) {
      if (mappedId === downloadId) {
        this.chromeToDownloadId.delete(chromeId);
      }
    }
    return entry;
  }

  /**
   * Mark an entry as actively downloading and attach async handles.
   */
  markActive(downloadId, { abortController = null, promise = null } = {}) {
    const entry = this.items.get(downloadId);
    if (!entry) {
      return null;
    }
    entry.status = 'downloading';
    entry.startTime = entry.startTime || Date.now();
    entry.abortController = abortController;
    entry.promise = promise;
    entry.lastUpdate = Date.now();
    this.queueOrder = this.queueOrder.filter((id) => id !== downloadId);
    return entry;
  }

  /**
   * Update progress metadata for an entry.
   */
  updateProgress(downloadId, { percentage = null, status = null, speed = null } = {}) {
    const entry = this.items.get(downloadId);
    if (!entry) {
      return null;
    }
    const ts = Date.now();
    const progress = entry.progress || { percentage: 0, status: '', speed: '', timestamp: ts };
    if (typeof percentage === 'number' && Number.isFinite(percentage)) {
      // Use the provided percentage directly (clamped to [0, 100]) instead of
      // forcing monotonic increases. Some handlers emit early "phase" updates
      // (e.g. 10%, 25%) before real byte-based progress from chrome.downloads
      // which can legitimately report a smaller percentage (e.g. 2%). The
      // previous Math.max(...) logic caused the visible progress bar to get
      // stuck until real progress exceeded the early phase value.
      const clamped = Math.min(100, Math.max(0, percentage));
      progress.percentage = clamped;
    }
    if (typeof status === 'string') {
      progress.status = status;
    }
    if (typeof speed === 'string') {
      progress.speed = speed;
    }
    progress.timestamp = ts;
    entry.progress = progress;
    entry.lastUpdate = ts;
    return entry;
  }

  /**
   * Mark entry as completed and optionally clean up controllers.
   */
  markCompleted(downloadId, { keepForHistory = false } = {}) {
    const entry = this.items.get(downloadId);
    if (!entry) {
      return null;
    }
    entry.status = 'completed';
    entry.endTime = Date.now();
    entry.cancelled = false;
    entry.error = null;
    entry.abortController = null;
    entry.promise = null;
    entry.lastUpdate = entry.endTime;
    if (!keepForHistory) {
      if (!entry.progress) {
        entry.progress = { percentage: 100, status: 'Completed', speed: '', timestamp: entry.endTime };
      } else {
        entry.progress.percentage = 100;
        entry.progress.status = entry.progress.status || 'Completed';
        entry.progress.timestamp = entry.endTime;
      }
    }
    return entry;
  }

  markFailed(downloadId, error = null) {
    const entry = this.items.get(downloadId);
    if (!entry) {
      return null;
    }
    entry.status = 'failed';
    entry.error = error;
    entry.endTime = Date.now();
    entry.abortController = null;
    entry.promise = null;
    entry.lastUpdate = entry.endTime;
    return entry;
  }

  markCancelled(downloadId, reason = null) {
    const entry = this.items.get(downloadId);
    if (!entry) {
      return null;
    }
    entry.status = 'cancelled';
    entry.cancelled = true;
    entry.error = reason;
    entry.endTime = Date.now();
    entry.abortController = null;
    entry.promise = null;
    entry.lastUpdate = entry.endTime;
    this.queueOrder = this.queueOrder.filter((id) => id !== downloadId);
    return entry;
  }

  /**
   * Register a chrome.downloads download id for bookkeeping.
   */
  attachChromeDownload(downloadId, chromeDownloadId) {
    if (!downloadId || !chromeDownloadId) {
      return;
    }
    const entry = this.items.get(downloadId);
    if (!entry) {
      return;
    }
    entry.chromeDownloadIds ??= new Set();
    entry.chromeDownloadIds.add(chromeDownloadId);
    this.chromeToDownloadId.set(chromeDownloadId, downloadId);
  }

  detachChromeDownload(chromeDownloadId) {
    const downloadId = this.chromeToDownloadId.get(chromeDownloadId);
    if (!downloadId) {
      return null;
    }
    const entry = this.items.get(downloadId);
    if (entry && entry.chromeDownloadIds) {
      entry.chromeDownloadIds.delete(chromeDownloadId);
    }
    this.chromeToDownloadId.delete(chromeDownloadId);
    return downloadId;
  }

  getDownloadIdForChromeId(chromeDownloadId) {
    return this.chromeToDownloadId.get(chromeDownloadId) || null;
  }

  getTrackedChromeDownloadIds() {
    return Array.from(this.chromeToDownloadId.keys());
  }

  /**
   * Return IDs currently considered active (downloading) or held by chrome downloads.
   */
  getActiveDownloadIds() {
    const activeFromStatus = Array.from(this.items.values())
      .filter((entry) => entry.status === 'downloading')
      .map((entry) => entry.id);
    const activeFromChrome = Array.from(this.chromeToDownloadId.values());
    return Array.from(new Set([...activeFromStatus, ...activeFromChrome]));
  }

  /**
   * Active entries in downloading state.
   */
  getActiveEntries() {
    return Array.from(this.items.values()).filter((entry) => entry.status === 'downloading');
  }

  /**
   * Queued entries in insertion order.
   */
  getQueuedEntries() {
    const queued = [];
    for (const id of this.queueOrder) {
      const entry = this.items.get(id);
      if (entry && entry.status === 'queued') {
        queued.push(entry);
      }
    }
    // Include any queued entries that were not in queueOrder (defensive)
    for (const entry of this.items.values()) {
      if (entry.status === 'queued' && !this.queueOrder.includes(entry.id)) {
        queued.push(entry);
      }
    }
    return queued;
  }

  getCancelledEntries() {
    return Array.from(this.items.values()).filter((entry) => entry.status === 'cancelled');
  }

  getFailedEntries() {
    return Array.from(this.items.values()).filter((entry) => entry.status === 'failed');
  }

  /**
   * Count of current active downloads.
   */
  getActiveCount() {
    return this.getActiveEntries().length;
  }

  /**
   * Aggregate information for UI/queue snapshot.
   */
  getQueueSnapshot() {
    const activeCount = this.getActiveCount();
    const queuedCount = this.getQueuedEntries().length;
    const cancelledCount = this.getCancelledEntries().length;
    return {
      queued: queuedCount,
      downloading: activeCount,
      cancelled: cancelledCount,
      total: this.items.size,
      maxConcurrent: this.maxConcurrent,
    };
  }

  /**
   * Build a serialisable representation of active progress for UI syncing.
   */
  getProgressSnapshot() {
    return this.getActiveEntries().map((entry) => ({
      id: entry.id,
      title: entry.videoInfo?.title || 'Active Download',
      percentage: entry.progress?.percentage ?? 0,
      status: entry.progress?.status ?? '',
      speed: entry.progress?.speed ?? '',
      timestamp: entry.progress?.timestamp ?? Date.now(),
    }));
  }

  /**
   * Average percentage across active downloads (fallback to last update otherwise).
   */
  getAverageProgress(defaultPercentage = 0) {
    const active = this.getActiveEntries();
    if (active.length === 0) {
      return defaultPercentage;
    }
    const total = active.reduce((sum, entry) => sum + (entry.progress?.percentage ?? 0), 0);
    return total / active.length;
  }

  /**
   * Convenience accessor for the current status string of a download.
   */
  getStatus(downloadId) {
    const entry = this.items.get(downloadId);
    return entry?.progress?.status || null;
  }

  /**
   * Returns human friendly title for a download.
   */
  getTitle(downloadId) {
    const entry = this.items.get(downloadId);
    return entry?.videoInfo?.title || null;
  }

  /**
   * Iterate over entries.
   */
  entries() {
    return this.items.entries();
  }

  /**
   * Reset everything (used during extension shutdown / tests).
   */
  reset() {
    this.items.clear();
    this.queueOrder = [];
    this.chromeToDownloadId.clear(); this.assetKeyToDownloadId.clear(); this.reservations.clear();
    this.downloadIdCounter = 0;
  }
}
