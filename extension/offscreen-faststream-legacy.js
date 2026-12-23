// FastStream-based offscreen script for HLS processing (Enhanced with fMP4 support)
import './site-config.js';
import './logger.js';
try {
  const map = { none: 'silent', error: 'error', warn: 'warn', log: 'info', info: 'info', debug: 'debug' };
  const sc = globalThis.SiteConfig || {};
  const lvl = map[String(sc.LOG_LEVEL || '').toLowerCase()] || undefined;
  if (lvl && globalThis.sLogger) globalThis.sLogger.setLevel(lvl);
} catch (_) {}
import {
  set as idbSet,
  get as idbGet,
  remove as idbRemove,
} from "./indexed-db.js";

console.log("🚀 FastStream Offscreen script starting...");

// Global variables to hold loaded modules
let SimpleHLS2MP4Converter = null;

// Utility functions
const getBatchSize = (totalSegments) => Math.min(10, totalSegments);

const debugLog = (message, level = "info") => {
  // Only log important messages to reduce spam
  const isImportant = message.includes('❌') || message.includes('✅') || 
                     message.includes('Starting') || message.includes('Failed') || 
                     message.includes('completed') || level === "error";
  
  if (isImportant) {
    console.log(message);
    try {
      chrome.runtime
        .sendMessage({
          type: "DEBUG_MESSAGE",
          message: `📱 FASTSTREAM OFFSCREEN: ${message}`,
          level: level,
        })
        .catch(() => {});
    } catch (error) {}
  }
};

const toUint8Array = (data) => {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data);
};

const containsMP4Box = (data, boxType) => {
  const dataArray = toUint8Array(data);
  const boxBytes = new TextEncoder().encode(boxType);
  for (let i = 0; i <= dataArray.length - boxBytes.length; i++) {
    let match = true;
    for (let j = 0; j < boxBytes.length; j++) {
      if (dataArray[i + j] !== boxBytes[j]) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }
  return false;
};

const isSegmentFMP4 = (segmentData) => {
  try {
    const data = toUint8Array(segmentData);
    if (data.length < 16) return false;

    const hasMP4Boxes = containsMP4Box(data, "ftyp") || 
                       containsMP4Box(data, "moof") || 
                       containsMP4Box(data, "moov");
    
    return hasMP4Boxes;
  } catch (error) {
    return false;
  }
};

const getMP4BoxType = (data) => {
  if (data.length < 8) return "unknown";
  const type = String.fromCharCode(data[4], data[5], data[6], data[7]);
  const knownTypes = [
    "ftyp", "moov", "moof", "mdat", "free", "skip", "wide", "pdin", "meco", "styp",
  ];
  return knownTypes.includes(type) ? type : "unknown";
};

const containsBox = (data, boxType) => containsMP4Box(data, boxType);

const parseMpdData = (mpdData) => {
  try {
    let mpdXml = "";
    if (typeof mpdData === "string") {
      mpdXml = mpdData;
    } else if (mpdData.mpdContent) {
      mpdXml = mpdData.mpdContent;
    } else if (mpdData.manifestContent) {
      mpdXml = mpdData.manifestContent;
    } else {
      debugLog("DASH MPD: Unknown data format, using defaults");
      mpdXml = "";
    }

    debugLog(`DASH MPD: Processing XML length: ${mpdXml.length} chars`);

    let totalDuration = 509.037;
    const durationMatch = mpdXml.match(/mediaPresentationDuration="PT([\d.]+)S"/);
    if (durationMatch) {
      totalDuration = parseFloat(durationMatch[1]);
      debugLog(`DASH MPD: Found duration: ${totalDuration}s`);
    }

    const timescale = 1000000;
    const segmentTimeline = { video: [], audio: [] };

    // Parse audio AdaptationSet
    const audioAdaptationMatch = mpdXml.match(
      /<AdaptationSet[^>]*contentType="audio"[^>]*>.*?<\/AdaptationSet>/s
    );
    if (audioAdaptationMatch) {
      const audioSection = audioAdaptationMatch[0];
      const audioTimelineMatches = [
        ...audioSection.matchAll(/<S t="(\d+)" d="(\d+)"/g),
      ];
      audioTimelineMatches.forEach((match) => {
        const t = parseInt(match[1]);
        const d = parseInt(match[2]);
        segmentTimeline.audio.push({ t, d });
      });
      debugLog(`DASH MPD: Found ${segmentTimeline.audio.length} audio timeline entries`);
    }

    // Parse video AdaptationSet
    const allAdaptationSets = [
      ...mpdXml.matchAll(/<AdaptationSet[^>]*>.*?<\/AdaptationSet>/gs),
    ];
    for (const adaptationSet of allAdaptationSets) {
      const section = adaptationSet[0];
      if (section.includes('contentType="audio"')) continue;

      const representations = [
        ...section.matchAll(/<Representation[^>]*bandwidth="(\d+)"[^>]*>/g),
      ];
      const hasHighBandwidth = representations.some(
        (rep) => parseInt(rep[1]) > 500000
      );

      if (hasHighBandwidth) {
        const videoTimelineMatches = [
          ...section.matchAll(/<S t="(\d+)" d="(\d+)"/g),
        ];
        videoTimelineMatches.forEach((match) => {
          const t = parseInt(match[1]);
          const d = parseInt(match[2]);
          segmentTimeline.video.push({ t, d });
        });
        debugLog(`DASH MPD: Found ${segmentTimeline.video.length} video timeline entries`);
        break;
      }
    }

    return { totalDuration, timescale, segmentTimeline };
  } catch (error) {
    debugLog(`DASH MPD: Parse failed, using defaults: ${error.message}`);
    return {
      totalDuration: 509.037,
      timescale: 1000000,
      segmentTimeline: { video: [], audio: [] },
    };
  }
};

const normalizeMediaDownloadFileName = (fileName, mimeType = '') => {
  const safeName = String(fileName || 'video.mp4').replace(/[\/:*?"<>|]+/g, '_').trim() || 'video.mp4';
  const ext = mimeType.includes('webm') ? 'webm' : 'mp4';
  if (mimeType.includes('video/') || mimeType.includes('audio/')) {
    if (/\.(mp4|m4a|webm|mkv|mov)$/i.test(safeName)) return safeName;
    if (/\.txt$/i.test(safeName)) return safeName.replace(/\.txt$/i, `.${ext}`);
    return `${safeName}.${ext}`;
  }
  return safeName;
};

const downloadBlob = async (blob, fileName, notificationName = fileName) => {
  fileName = normalizeMediaDownloadFileName(fileName, blob?.type || '');
  notificationName = normalizeMediaDownloadFileName(notificationName, blob?.type || '');
  const expectedType = /\.webm$/i.test(fileName) ? 'video/webm' : (/\.(mp4|m4a|mov)$/i.test(fileName) ? 'video/mp4' : (blob?.type || ''));
  if (expectedType && blob?.type !== expectedType) {
    debugLog(`[YT-FILENAME-FIX-20260523] Retyping output blob for ${fileName}: ${blob?.type || 'empty'} -> ${expectedType}`);
    blob = new Blob([blob], { type: expectedType });
  }
  debugLog(`[YT-FILENAME-FIX-20260523] Requesting browser download: ${fileName} (${blob?.type || 'empty'}, ${blob?.size || 0} bytes)`);
  const blobUrl = URL.createObjectURL(blob);
  const notifyComplete = (extra = {}) => {
    try {
      chrome.runtime
        .sendMessage({
          type: "DOWNLOAD_COMPLETE_NOTIFICATION",
          fileName: notificationName,
          ...extra,
        })
        .catch(() => {});
    } catch (error) {}
  };
  const revokeLater = (delayMs = 60000) => {
    setTimeout(() => {
      try { URL.revokeObjectURL(blobUrl); } catch {}
    }, delayMs);
  };

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'DOWNLOAD_BLOB_URL',
      blobUrl,
      fileName,
      notificationName,
      mimeType: blob?.type || '',
    });
    if (response?.success) {
      revokeLater();
      return response;
    }
    throw new Error(response?.error || 'background blob download failed');
  } catch (error) {
    debugLog(`⚠️ background blob download unavailable, using anchor: ${error?.message || error}`);
  }

  const a = document.createElement("a");
  a.href = blobUrl;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  notifyComplete({ downloadInitiated: true, fallback: 'anchor' });
  revokeLater();
};

// Load modules dynamically
async function loadModules() {
  try {
    debugLog("🔄 Loading modules...");
    debugLog("✅ IndexedDB module imported");

    const { HLS2MP4 } = await import("./modules/hls2mp4/hls2mp4.mjs");

    SimpleHLS2MP4Converter = class FastStreamHLS2MP4Wrapper {
      constructor(options = {}) {
        this.cancelled = false;
        this.progressCallback = options.onProgress;
        this.hls2mp4 = null;
      }

      cancel() {
        this.cancelled = true;
        if (this.hls2mp4) {
          this.hls2mp4.cancel();
        }
      }

      async convertSegments(segments, options = {}) {
        debugLog(`🔧 FastStream converter processing ${segments.length} segments`);
        debugLog(`🔧 Stream format detected: ${options.streamFormat || "unknown"}`);

        try {
          if (await this.isFMP4Stream(segments, options)) {
            debugLog("🔧 Detected fMP4 HLS stream with init segments");
            return await this.convertFMP4Segments(segments, options);
          }

          if (options.isDASH || options.segmentType === "DASH") {
            debugLog("🔧 Detected DASH segments, processing...");
            return await this.convertDashSegments(segments, options);
          }

          debugLog("🔧 Processing traditional TS segments");
          return await this.convertTSSegments(segments, options);
        } catch (error) {
          debugLog(`🔧 FastStream conversion failed: ${error.message}`);
          throw error;
        }
      }

      // fMP4 vs TS comes from real evidence only: the caller's streamFormat, an #EXT-X-MAP tag in the playlist, or the
      // first segment's own bytes. #EXT-X-VERSION is not evidence: version 6+ playlists often carry plain TS segments.
      async isFMP4Stream(segments, options) {
        if (
          options.streamFormat === "fmp4" ||
          options.sourceUrl?.includes("sf=fmp4") ||
          options.sourceUrl?.includes("format=fmp4")
        ) {
          debugLog("🔧 fMP4 detected via URL parameters");
          return true;
        }

        if (options.manifestContent && options.manifestContent.includes("#EXT-X-MAP:")) {
          debugLog("🔧 fMP4 indicator: EXT-X-MAP");
          return true;
        }

        if (segments.length > 0) {
          const firstSegment = segments[0];
          const outer = firstSegment && typeof firstSegment === 'object' && 'data' in firstSegment ? firstSegment.data : firstSegment;
          const bytes = outer && typeof outer === 'object' && 'data' in outer ? outer.data : outer;

          const container = this.sniffHlsSegmentContainer(await this.readHlsSegmentHead(bytes));
          if (container !== "unknown") {
            debugLog(`🔧 First segment bytes look like ${container}`);
            return container === "fmp4";
          }

          if (
            this.containsMP4Box(bytes, "ftyp") ||
            this.containsMP4Box(bytes, "moof")
          ) {
            debugLog("🔧 Found MP4 box structure in segments");
            return true;
          }
        }

        return false;
      }

      // First bytes of a stored segment without consuming it (Blob.slice copies nothing). Other shapes read as empty.
      async readHlsSegmentHead(data, length = 512) {
        try {
          if (typeof Blob !== "undefined" && data instanceof Blob) {
            return new Uint8Array(await data.slice(0, length).arrayBuffer());
          }
          if (data instanceof ArrayBuffer) {
            return new Uint8Array(data, 0, Math.min(data.byteLength, length));
          }
          if (ArrayBuffer.isView(data)) {
            return new Uint8Array(data.buffer, data.byteOffset, Math.min(data.byteLength, length));
          }
        } catch (_) {}
        return new Uint8Array(0);
      }

      // "ts": MPEG-TS sync byte 0x47 at offset 0 and at the next 188-byte packet. "fmp4": an ISO-BMFF box header
      // that starts a fragmented-MP4 segment. Anything else is "unknown" and falls back to the box scan.
      sniffHlsSegmentContainer(head) {
        if (!head || head.length < 8) return "unknown";
        if (head[0] === 0x47 && (head.length <= 188 || head[188] === 0x47)) return "ts";
        const type = String.fromCharCode(head[4], head[5], head[6], head[7]);
        return ["ftyp", "styp", "moof", "moov", "sidx", "emsg", "prft"].includes(type) ? "fmp4" : "unknown";
      }

      async convertFMP4Segments(segments, options = {}) {
        debugLog(`🔧 Processing ${segments.length} fMP4 HLS segments`);

        try {
          const { initSegments, mediaSegments } = this.separateFMP4Segments(segments);

          debugLog(`🔧 Found ${initSegments.length} init segments and ${mediaSegments.length} media segments`);

          if (initSegments.length === 0) {
            debugLog("🔧 No init segments found, trying fallback concatenation");
            return await this.fallbackConcatenateFMP4(segments, options);
          }

          const completeStream = await this.buildFMP4Stream(
            initSegments,
            mediaSegments,
            options
          );

          const result = await this.processWithMediaBunny(completeStream, options);
          return result;
        } catch (error) {
          debugLog(`🔧 fMP4 processing failed: ${error.message}`);
          debugLog("🔧 Trying fallback: concatenate all fMP4 segments");
          return await this.fallbackConcatenateFMP4(segments, options);
        }
      }

      separateFMP4Segments(segments) {
        const initSegments = [];
        const mediaSegments = [];

        for (let i = 0; i < segments.length; i++) {
          const segment = segments[i];
          const segmentData = segment.data || segment;
          const dataArray = this.toUint8Array(segmentData);

          const isMarkedInit = segment.isInit === true;
          const isContentInit = this.isInitializationSegment(dataArray);
          const isInitSegment = isMarkedInit || isContentInit;


          if (isInitSegment) {
            initSegments.push(dataArray);
          } else {
            mediaSegments.push(dataArray);
          }
        }

        return { initSegments, mediaSegments };
      }

      isInitializationSegment(data) {
        if (data.length < 16) return false;

        const hasFtyp = this.containsMP4Box(data, "ftyp");
        const hasMoov = this.containsMP4Box(data, "moov");
        const hasMoof = this.containsMP4Box(data, "moof");

        if ((hasFtyp || hasMoov) && !hasMoof) {
          return true;
        }

        if (data.length < 10000 && (hasFtyp || hasMoov)) {
          return true;
        }

        return false;
      }

      async buildFMP4Stream(initSegments, mediaSegments, options) {
        debugLog("🔧 Building complete fMP4 stream");

        const initSegment = initSegments.reduce((largest, current) =>
          current.length > largest.length ? current : largest
        );

        debugLog(`🔧 Using init segment: ${initSegment.length} bytes`);

        const totalSize =
          initSegment.length +
          mediaSegments.reduce((sum, seg) => sum + seg.length, 0);

        const completeStream = new Uint8Array(totalSize);
        let offset = 0;

        completeStream.set(initSegment, offset);
        offset += initSegment.length;

        for (const mediaSegment of mediaSegments) {
          completeStream.set(mediaSegment, offset);
          offset += mediaSegment.length;
        }

        debugLog(`🔧 Complete fMP4 stream built: ${completeStream.length} bytes`);
        return completeStream;
      }

      async processWithMediaBunny(streamData, options) {
        debugLog(`🔧 Processing fMP4 with MediaBunny: ${streamData.length} bytes`);

        try {
          const {
            Input,
            Output,
            Conversion,
            ALL_FORMATS,
            BufferSource,
            BufferTarget,
            Mp4OutputFormat,
          } = await import("./modules/mediabunny/dist/modules/src/index.js");

          const input = new Input({
            source: new BufferSource(streamData.buffer),
            formats: ALL_FORMATS,
          });

          const output = new Output({
            format: new Mp4OutputFormat({
              fastStart: "in-memory",
            }),
            target: new BufferTarget(),
          });

          debugLog("🔧 Starting MediaBunny conversion...");

          const conversion = await Conversion.init({
            input: input,
            output: output,
          });

          await conversion.execute();

          const outputBuffer = output.target.buffer;
          if (!outputBuffer || outputBuffer.byteLength === 0) {
            throw new Error(
              "MediaBunny conversion failed - output buffer is empty"
            );
          }

          const outputBlob = new Blob([outputBuffer], { type: "video/mp4" });

          debugLog(`🔧 MediaBunny conversion successful: ${(
              outputBlob.size /
              1024 /
              1024
            ).toFixed(2)} MB`);

          return outputBlob;
        } catch (error) {
          debugLog(`🔧 MediaBunny processing failed: ${error.message}`);
          throw error;
        }
      }

      async fallbackConcatenateFMP4(segments, options) {
        debugLog(`🔧 Fallback: concatenating ${segments.length} fMP4 segments`);

        try {
          const totalSize = segments.reduce((sum, segment) => {
            const segmentData = segment.data || segment;
            const dataArray = this.toUint8Array(segmentData);
            return sum + dataArray.length;
          }, 0);

          const concatenated = new Uint8Array(totalSize);
          let offset = 0;

          for (const segment of segments) {
            const segmentData = segment.data || segment;
            const dataArray = this.toUint8Array(segmentData);
            concatenated.set(dataArray, offset);
            offset += dataArray.length;
          }

          const resultBlob = new Blob([concatenated], { type: "video/mp4" });

          debugLog(`🔧 Fallback concatenation complete: ${(
              resultBlob.size /
              1024 /
              1024
            ).toFixed(2)} MB`);

          return resultBlob;
        } catch (error) {
          debugLog(`🔧 Fallback concatenation failed: ${error.message}`);
          throw error;
        }
      }

      async convertTSSegments(segments, options = {}) {
        debugLog("🔧 Processing traditional TS segments with FastStream HLS2MP4");

        this.hls2mp4 = new HLS2MP4();

        if (this.progressCallback) {
          this.hls2mp4.on("progress", this.progressCallback);
        }

        const finalDuration =
          options.totalDuration || options.duration || segments.length * 2;

        const level = {
          audioCodec: options.audioCodec || "mp4a.40.2",
          videoCodec: options.videoCodec || "avc1.42E01E",
          details: {
            totalduration: finalDuration,
          },
        };

        const zippedFragments = [];

        for (let i = 0; i < segments.length; i++) {
          if (this.cancelled) {
            throw new Error("Conversion cancelled");
          }

          // Unwrap potential wrappers: segment may be { data: { data: Uint8Array, ... } } or similar
          const seg = segments[i];
          const outer = seg && typeof seg === 'object' && 'data' in seg ? seg.data : seg;
          const inner = outer && typeof outer === 'object' && 'data' in outer ? outer.data : outer;

          let arrayBuffer;
          if (inner instanceof ArrayBuffer) {
            arrayBuffer = inner;
          } else if (inner instanceof Uint8Array) {
            // Slice to a tight buffer to avoid including the full underlying ArrayBuffer
            arrayBuffer = inner.byteOffset === 0 && inner.byteLength === inner.buffer.byteLength
              ? inner.buffer
              : inner.slice().buffer;
          } else if (inner instanceof Blob) {
            arrayBuffer = await inner.arrayBuffer();
          } else if (inner && inner.buffer && inner.byteLength !== undefined) {
            // Typed array-like
            try {
              arrayBuffer = new Uint8Array(inner.buffer, inner.byteOffset || 0, inner.byteLength).slice().buffer;
            } catch {
              const blob = new Blob([inner]);
              arrayBuffer = await blob.arrayBuffer();
            }
          } else {
            // Last resort: try to coerce into a Blob then ArrayBuffer
            const blob = new Blob([inner]);
            arrayBuffer = await blob.arrayBuffer();
          }

          const fragment = {
            track: 0,
            fragment: {
              sn: i,
              cc: 0,
            },
            async getEntry() {
              return {
                async getDataFromBlob() {
                  return arrayBuffer;
                },
              };
            },
          };

          zippedFragments.push(fragment);
        }

        debugLog(`🔧 Starting FastStream TS conversion with ${zippedFragments.length} fragments`);

        const resultBlob = await this.hls2mp4.convert(
          level,
          null,
          null,
          null,
          zippedFragments
        );

        debugLog(`🔧 FastStream TS conversion complete: ${(
            resultBlob.size /
            1024 /
            1024
          ).toFixed(2)} MB`);

        return resultBlob;
      }

      toUint8Array = toUint8Array;

      containsMP4Box = containsMP4Box;

      async convertDashSegments(segments, options = {}) {
        debugLog(`🔧 DASH: Processing ${segments.length} DASH segments with proper muxing`);

        try {
          const result = await processDashSegments(
            segments,
            options.mpdData || {}
          );

          if (result.videoBlob && result.audioBlob) {
            debugLog(`🔧 DASH: Successfully created separate files - Video: ${(
                result.videoBlob.size /
                1024 /
                1024
              ).toFixed(2)} MB, Audio: ${(
                result.audioBlob.size /
                1024 /
                1024
              ).toFixed(2)} MB`);
            return result;
          } else if (result.videoBlob) {
            debugLog(`🔧 DASH: Successfully created video file: ${(
                result.videoBlob.size /
                1024 /
                1024
              ).toFixed(2)} MB (no audio)`);
            return result;
          } else {
            debugLog(`🔧 DASH: Successfully created ${(
                result.size /
                1024 /
                1024
              ).toFixed(2)} MB file`);
            return result;
          }
        } catch (error) {
          debugLog(`🔧 DASH: Processing failed: ${error.message}`);
          throw error;
        }
      }

      destroy() {
        if (this.hls2mp4) {
          this.hls2mp4.destroy();
          this.hls2mp4 = null;
        }
      }
    };

    debugLog("✅ All modules loaded successfully");
    return true;
  } catch (error) {
    debugLog(`❌ Failed to load modules: ${error.message}`);
    console.error("Failed to load modules:", error);
    return false;
  }
}

// OPFS helpers for large streaming outputs
async function opfsCreateWritableFile(suggestedName) {
  const root = await navigator.storage.getDirectory();
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  const safeName =
    suggestedName && suggestedName.trim()
      ? suggestedName
      : `output-${stamp}.mp4`;
  const unique = `${safeName
    .replace(/\s+/g, "_")
    .replace(/[^\w\-.]/g, "")}-${stamp}-${rand}`;
  const handle = await root.getFileHandle(unique, { create: true });
  const writable = await handle.createWritable({ keepExistingData: false });
  return { root, handle, writable, name: unique };
}

// Load all segments at once
async function loadAllSegments(segmentsKey, totalSegments) {
  debugLog(`🔍 Loading all ${totalSegments} segments...`);

  const segments = [];
  const BATCH_SIZE = getBatchSize(totalSegments);

  for (let i = 0; i < totalSegments; i += BATCH_SIZE) {
    const batchEnd = Math.min(i + BATCH_SIZE, totalSegments);
    const batchPromises = [];

    for (let j = i; j < batchEnd; j++) {
      const segmentKey = `${segmentsKey}_${j}`;
      batchPromises.push(
        idbGet(segmentKey).then(async (segmentData) => {
          if (segmentData) {
            await idbRemove(segmentKey);
            return {
              index: j,
              data: segmentData,
            };
          }
          return null;
        })
      );
    }

    const batchResults = await Promise.all(batchPromises);

    for (const result of batchResults) {
      if (result && result.data) {
        segments.push(result);
      }
    }

    const loadedCount = batchResults.filter((r) => r && r.data).length;
    debugLog(`🔍 Batch ${
        Math.floor(i / BATCH_SIZE) + 1
      }: Loaded ${loadedCount} segments`);
  }

  segments.sort((a, b) => a.index - b.index);
  debugLog(`🔍 ✅ Successfully loaded ${segments.length} segments total`);

  return segments;
}

// Load separate A/V segments
async function loadSeparateAVSegments(
  segmentsKey,
  totalSegments,
  videoCount,
  audioCount
) {
  debugLog(`🔍 Loading ${videoCount} video and ${audioCount} audio segments...`);

  const videoSegments = [];
  const audioSegments = [];
  const BATCH_SIZE = getBatchSize(totalSegments);

  // Load video segments (indices 0 to videoCount-1)
  for (let i = 0; i < videoCount; i += BATCH_SIZE) {
    const batchEnd = Math.min(i + BATCH_SIZE, videoCount);
    const batchPromises = [];

    for (let j = i; j < batchEnd; j++) {
      const segmentKey = `${segmentsKey}_${j}`;
      batchPromises.push(
        idbGet(segmentKey).then(async (segmentData) => {
          if (segmentData) {
            await idbRemove(segmentKey);
            return {
              index: j,
              data: segmentData.data || segmentData,
              isInitSegment: segmentData.isInitSegment || false,
              segmentType: segmentData.segmentType || 'video',
              segmentIndex: segmentData.segmentIndex || j,
              mimeType: segmentData.mimeType || 'video/mp4'
            };
          }
          return null;
        })
      );
    }

    const batchResults = await Promise.all(batchPromises);
    for (const result of batchResults) {
      if (result && result.data) {
        videoSegments.push(result);
      }
    }
  }

  // Load audio segments (indices videoCount to totalSegments-1)
  for (let i = videoCount; i < totalSegments; i += BATCH_SIZE) {
    const batchEnd = Math.min(i + BATCH_SIZE, totalSegments);
    const batchPromises = [];

    for (let j = i; j < batchEnd; j++) {
      const segmentKey = `${segmentsKey}_${j}`;
      batchPromises.push(
        idbGet(segmentKey).then(async (segmentData) => {
          if (segmentData) {
            await idbRemove(segmentKey);
            return {
              index: j - videoCount,
              data: segmentData.data || segmentData,
              isInitSegment: segmentData.isInitSegment || false,
              segmentType: segmentData.segmentType || 'audio',
              segmentIndex: segmentData.segmentIndex || (j - videoCount),
              mimeType: segmentData.mimeType || 'audio/mp4'
            };
          }
          return null;
        })
      );
    }

    const batchResults = await Promise.all(batchPromises);
    for (const result of batchResults) {
      if (result && result.data) {
        audioSegments.push(result);
      }
    }
  }

  videoSegments.sort((a, b) => a.index - b.index);
  audioSegments.sort((a, b) => a.index - b.index);

  debugLog(`🔍 ✅ Loaded ${videoSegments.length} video and ${audioSegments.length} audio segments`);

  return { videoSegments, audioSegments };
}

async function muxDashStreamsWithMediaBunny(videoBlob, audioBlob) {
  debugLog("MUXING: Using EncodedVideoPacketSource with proper metadata...");

  try {
    const {
      Input,
      Output,
      ALL_FORMATS,
      BlobSource,
      Mp4OutputFormat,
      EncodedVideoPacketSource,
      EncodedAudioPacketSource,
      EncodedPacketSink,
      StreamTarget,
    } = await import("./modules/mediabunny/dist/modules/src/index.js");

    const videoInput = new Input({ source: new BlobSource(videoBlob), formats: ALL_FORMATS });
    const audioInput = new Input({ source: new BlobSource(audioBlob), formats: ALL_FORMATS });

    const videoTrack = await videoInput.getPrimaryVideoTrack();
    const audioTrack = await audioInput.getPrimaryAudioTrack();

    if (!videoTrack) throw new Error("No video track found");

    const videoWidth = videoTrack.codedWidth || videoTrack.displayWidth || 1920;
    const videoHeight =
      videoTrack.codedHeight || videoTrack.displayHeight || 1080;
    const audioChannels = audioTrack ? audioTrack.numberOfChannels || 2 : 2;
    const audioSampleRate = audioTrack ? audioTrack.sampleRate || 48000 : 48000;

    const videoDecoderConfig = await videoTrack.getDecoderConfig();
    const audioDecoderConfig = audioTrack
      ? await audioTrack.getDecoderConfig()
      : null;

    debugLog(`MUXING: Video: ${videoWidth}x${videoHeight}, Audio: ${audioChannels}ch @ ${audioSampleRate}Hz`);

    const of = await opfsCreateWritableFile(
      `circle-mux-${Date.now().toString(36)}.mp4`
    );
    const bridge = new WritableStream({
      async write(chunk) {
        await of.writable.write({
          type: "write",
          position: chunk.position >>> 0,
          data: chunk.data,
        });
      },
      async close() {
        try {
          await of.writable.close();
        } catch (_) {}
      },
      async abort() {
        try {
          await of.writable.abort();
        } catch (_) {}
      },
    });
    const output = new Output({
      format: new Mp4OutputFormat({
        fastStart: "fragmented",
        minimumFragmentDuration: 2,
      }),
      target: new StreamTarget(bridge, { chunked: true, chunkSize: 2 ** 24 }),
    });

    const videoSource = new EncodedVideoPacketSource(videoTrack.codec);

    let audioSource = null;
    if (audioTrack) {
      audioSource = new EncodedAudioPacketSource(audioTrack.codec);
    }

    output.addVideoTrack(videoSource);
    if (audioSource) {
      output.addAudioTrack(audioSource);
    }

    await output.start();

    const videoSink = new EncodedPacketSink(videoTrack);
    const firstVideoPacket = await videoSink.getFirstPacket();
    const videoTimestampShift =
      firstVideoPacket && firstVideoPacket.timestamp < 0
        ? -firstVideoPacket.timestamp
        : 0;
    if (videoTimestampShift > 0) {
      debugLog(
        `MUXING: Applying video timestamp shift of ${videoTimestampShift.toFixed(6)}s`
      );
    }
    let videoCount = 0;
    let isFirstVideoPacket = true;

    debugLog("MUXING: Processing video packets...");

    for await (const packet of videoSink.packets()) {
      videoCount++;
      const normalizedVideoPacket =
        videoTimestampShift > 0
          ? packet.clone({
              timestamp: Math.max(0, packet.timestamp + videoTimestampShift),
            })
          : packet;

      try {
        if (isFirstVideoPacket) {
          await videoSource.add(normalizedVideoPacket, {
            decoderConfig: videoDecoderConfig,
          });
          isFirstVideoPacket = false;
          debugLog("MUXING: Added first video packet with decoder config");
        } else {
          await videoSource.add(normalizedVideoPacket);
        }
      } catch (methodError) {
        debugLog(`MUXING: Error with video packet ${videoCount}: ${methodError.message}`);
        if (videoCount === 1) {
          throw methodError;
        }
      }

      if (videoCount % 100 === 0) {
        debugLog(`MUXING: Processed ${videoCount} video packets...`);
      }
    }

    debugLog(`MUXING: Processed ${videoCount} video packets total`);

    if (audioTrack && audioSource) {
      debugLog("MUXING: Processing audio packets...");

      const audioSink = new EncodedPacketSink(audioTrack);
      const firstAudioPacket = await audioSink.getFirstPacket();
      const audioTimestampShift =
        firstAudioPacket && firstAudioPacket.timestamp < 0
          ? -firstAudioPacket.timestamp
          : 0;
      if (audioTimestampShift > 0) {
        debugLog(
          `MUXING: Applying audio timestamp shift of ${audioTimestampShift.toFixed(6)}s`
        );
      }
      let audioCount = 0;
      let isFirstAudioPacket = true;

      for await (const packet of audioSink.packets()) {
        audioCount++;
        const normalizedAudioPacket =
          audioTimestampShift > 0
            ? packet.clone({
                timestamp: Math.max(0, packet.timestamp + audioTimestampShift),
              })
            : packet;

        try {
          if (isFirstAudioPacket) {
            await audioSource.add(normalizedAudioPacket, {
              decoderConfig: audioDecoderConfig,
            });
            isFirstAudioPacket = false;
            debugLog("MUXING: Added first audio packet with decoder config");
          } else {
            await audioSource.add(normalizedAudioPacket);
          }
        } catch (methodError) {
          debugLog(`MUXING: Error with audio packet ${audioCount}: ${methodError.message}`);
          if (audioCount === 1) {
            throw methodError;
          }
        }

        if (audioCount % 100 === 0) {
          debugLog(`MUXING: Processed ${audioCount} audio packets...`);
        }
      }

      debugLog(`MUXING: Processed ${audioCount} audio packets total`);
    }

    await output.finalize();
    const muxedBlob = await of.handle.getFile();
    debugLog(`MUXING: Success! Created ${(muxedBlob.size / 1024 / 1024).toFixed(
        2
      )} MB MP4`);

    return muxedBlob;
  } catch (error) {
    debugLog(`MUXING: Failed: ${error.message}`);
    throw error;
  }
}
async function processDashSegments(segments, mpdData) {
  debugLog(`🔧 MEDIABUNNY: Processing ${segments.length} DASH segments using Conversion API`);

  let videoBlob = null;
  let audioBlob = null;

  try {
    const { totalDuration, timescale, segmentTimeline } = parseMpdData(mpdData);

    debugLog(`🔧 MEDIABUNNY: Total duration: ${totalDuration}s, Timescale: ${timescale}`);

    const {
      Input,
      Output,
      Conversion,
      ALL_FORMATS,
      BufferSource,
      WebMOutputFormat,
      BufferTarget,
      Mp4OutputFormat,
    } = await import("./modules/mediabunny/dist/modules/src/index.js");

    debugLog("🔧 MEDIABUNNY: Analyzing segment structure...");

    let videoInit = null;
    let audioInit = null;
    const videoMediaSegments = [];
    const audioMediaSegments = [];

    segments.forEach((segment, index) => {
      const segmentData = segment.data || segment;

      let dataArray;
      if (segmentData instanceof Uint8Array) {
        dataArray = segmentData;
      } else if (segmentData instanceof ArrayBuffer) {
        dataArray = new Uint8Array(segmentData);
      } else {
        dataArray = new Uint8Array(segmentData);
      }

      const boxType = getMP4BoxType(dataArray);
      const containsFtyp = boxType === "ftyp" || containsBox(dataArray, "ftyp");
      const containsMoov = containsBox(dataArray, "moov");
      const isInitSegment =
        containsFtyp ||
        containsMoov ||
        segment.isInitSegment ||
        segment.url?.includes("init") ||
        (segment.range && segment.range.includes("0-")) ||
        dataArray.length < 10000;

      const isVideoSegment =
        segment.segmentType === "video" || segment.mimeType?.includes("video");
      const isAudioSegment =
        segment.segmentType === "audio" || segment.mimeType?.includes("audio");

      const likelyAudioBySize =
        dataArray.length < 100000 && dataArray.length > 1000;
      const likelyVideoBySize = dataArray.length > 200000;

      debugLog(`🔧 MEDIABUNNY: Segment ${index}: ${
          dataArray.length
        } bytes, box: ${boxType}, init: ${isInitSegment}, type: ${
          segment.segmentType || "unknown"
        }, audioSize: ${likelyAudioBySize}, videoSize: ${likelyVideoBySize}`);

      if (isInitSegment) {
        if (isVideoSegment) {
          videoInit = dataArray;
          debugLog(`🔧 MEDIABUNNY: Found VIDEO init segment at index ${index}: ${dataArray.length} bytes (by metadata)`);
        } else if (isAudioSegment) {
          if (!audioInit) {
            audioInit = dataArray;
            debugLog(`🔧 MEDIABUNNY: Found FIRST AUDIO init segment at index ${index}: ${dataArray.length} bytes (by metadata)`);
          } else {
            debugLog(`🔧 MEDIABUNNY: Skipping additional audio init segment at index ${index}: ${dataArray.length} bytes (already have audio init)`);
          }
        } else if (likelyVideoBySize && !videoInit) {
          videoInit = dataArray;
          debugLog(`🔧 MEDIABUNNY: Found VIDEO init segment (size fallback) at index ${index}: ${dataArray.length} bytes`);
        } else if (likelyAudioBySize && !audioInit) {
          audioInit = dataArray;
          debugLog(`🔧 MEDIABUNNY: Found AUDIO init segment (size fallback) at index ${index}: ${dataArray.length} bytes`);
        }
      } else {
        if (isVideoSegment) {
          videoMediaSegments.push(dataArray);
          debugLog(`🔧 MEDIABUNNY: Added video media segment ${index}: ${dataArray.length} bytes (by metadata)`);
        } else if (isAudioSegment) {
          audioMediaSegments.push(dataArray);
          debugLog(`🔧 MEDIABUNNY: Added audio media segment ${index}: ${dataArray.length} bytes (by metadata)`);
        } else if (likelyVideoBySize || dataArray.length > 100000) {
          videoMediaSegments.push(dataArray);
          debugLog(`🔧 MEDIABUNNY: Added video media segment ${index}: ${dataArray.length} bytes (by size fallback)`);
        } else if (likelyAudioBySize || dataArray.length < 100000) {
          audioMediaSegments.push(dataArray);
          debugLog(`🔧 MEDIABUNNY: Added audio media segment ${index}: ${dataArray.length} bytes (by size fallback)`);
        }
      }
    });

    debugLog(`🔧 MEDIABUNNY: Found ${videoMediaSegments.length} video segments and ${audioMediaSegments.length} audio segments`);

    if (!videoInit) {
      debugLog("🔧 MEDIABUNNY: No video init found by structure analysis, trying fallback...");

      for (let i = 0; i < Math.min(5, segments.length); i++) {
        const segment = segments[i];
        const segmentData = segment.data || segment;
        const dataArray =
          segmentData instanceof Uint8Array
            ? segmentData
            : new Uint8Array(segmentData);

        if (dataArray.length < 100000) {
          videoInit = dataArray;
          debugLog(`🔧 MEDIABUNNY: Using segment ${i} as video init (${dataArray.length} bytes)`);

          const index = videoMediaSegments.findIndex(
            (seg) => seg.length === dataArray.length
          );
          if (index >= 0) {
            videoMediaSegments.splice(index, 1);
            debugLog("🔧 MEDIABUNNY: Removed from video media segments");
          }
          break;
        }
      }
    }

    if (!audioInit && audioMediaSegments.length > 0) {
      debugLog("🔧 MEDIABUNNY: No audio init found, looking for FIRST audio init segment...");

      for (let i = 0; i < segments.length; i++) {
        const segment = segments[i];
        const segmentData = segment.data || segment;
        const dataArray =
          segmentData instanceof Uint8Array
            ? segmentData
            : new Uint8Array(segmentData);

        if (dataArray.length < 50000 && dataArray.length > 100) {
          const boxType = getMP4BoxType(dataArray);
          const containsFtyp =
            boxType === "ftyp" || containsBox(dataArray, "ftyp");
          const containsMoov = containsBox(dataArray, "moov");

          if (containsFtyp || containsMoov) {
            audioInit = dataArray;
            debugLog(`🔧 MEDIABUNNY: Found FIRST AUDIO init segment at index ${i}: ${dataArray.length} bytes`);

            const mediaIndex = audioMediaSegments.findIndex(
              (seg) => seg.length === dataArray.length
            );
            if (mediaIndex >= 0) {
              audioMediaSegments.splice(mediaIndex, 1);
              debugLog("🔧 MEDIABUNNY: Removed audio init from media segments");
            }
            break;
          }
        }
      }
    }

    if (!videoInit) {
      throw new Error("No video initialization segment found - unable to process DASH stream");
    }

    if (!audioInit && audioMediaSegments.length > 0) {
      throw new Error("No audio initialization segment found - cannot create playable audio MP4");
    }

    if (videoMediaSegments.length === 0) {
      throw new Error("No video media segments found");
    }

    debugLog("🔧 MEDIABUNNY: Creating complete video MP4...");

    const videoDataSize = videoMediaSegments.reduce(
      (total, seg) => total + seg.length,
      0
    );
    const videoMP4Size = videoInit.length + videoDataSize;
    const videoMP4Data = new Uint8Array(videoMP4Size);

    videoMP4Data.set(videoInit, 0);
    let offset = videoInit.length;

    for (const segment of videoMediaSegments) {
      videoMP4Data.set(segment, offset);
      offset += segment.length;
    }

    debugLog(`🔧 MEDIABUNNY: Complete video MP4: ${videoMP4Data.length} bytes`);

    let audioMP4Data = null;
    if (audioInit && audioMediaSegments.length > 0) {
      debugLog("🔧 MEDIABUNNY: Creating complete audio MP4...");

      const audioDataSize = audioMediaSegments.reduce(
        (total, seg) => total + seg.length,
        0
      );
      const audioMP4Size = audioInit.length + audioDataSize;
      audioMP4Data = new Uint8Array(audioMP4Size);

      audioMP4Data.set(audioInit, 0);
      offset = audioInit.length;

      for (const segment of audioMediaSegments) {
        audioMP4Data.set(segment, offset);
        offset += segment.length;
      }

      debugLog(`🔧 MEDIABUNNY: Complete audio MP4: ${audioMP4Data.length} bytes`);
    }

    debugLog("🔧 MEDIABUNNY: Creating separate video and audio outputs...");

    try {
      const videoInput = new Input({
        source: new BufferSource(videoMP4Data.buffer),
        formats: ALL_FORMATS,
      });

      const videoOutput = new Output({
        format: new Mp4OutputFormat({
          fastStart: "in-memory",
        }),
        target: new BufferTarget(),
      });

      debugLog("🔧 MEDIABUNNY: Converting video MP4...");

      const videoConversion = await Conversion.init({
        input: videoInput,
        output: videoOutput,
      });

    await videoConversion.execute();

    const videoOutputBuffer = videoOutput.target.buffer;
    if (!videoOutputBuffer || videoOutputBuffer.byteLength === 0) {
      throw new Error("MediaBunny video conversion failed - output buffer is empty");
    }

    videoBlob = new Blob([videoOutputBuffer], { type: "video/mp4" });

    debugLog(`🔧 MEDIABUNNY: Video conversion completed! Created ${(
        videoBlob.size /
        1024 /
        1024
      ).toFixed(2)} MB MP4`);

    if (audioMP4Data) {
      debugLog("🔧 MEDIABUNNY: Processing audio with Media Bunny...");

      try {
        const audioInput = new Input({
          source: new BufferSource(audioMP4Data.buffer),
          formats: ALL_FORMATS,
        });

        const audioOutput = new Output({
          format: new Mp4OutputFormat({
            fastStart: "in-memory",
          }),
          target: new BufferTarget(),
        });

        debugLog("🔧 MEDIABUNNY: Converting audio to MP4 format...");

        const audioConversion = await Conversion.init({
          input: audioInput,
          output: audioOutput,
        });

        await audioConversion.execute();

        const audioOutputBuffer = audioOutput.target.buffer;
        if (!audioOutputBuffer || audioOutputBuffer.byteLength === 0) {
          throw new Error("MediaBunny audio conversion failed - output buffer is empty");
        }

        audioBlob = new Blob([audioOutputBuffer], { type: "audio/mp4" });

        debugLog(`🔧 MEDIABUNNY: Audio conversion completed! Created ${(
            audioBlob.size /
            1024 /
            1024
          ).toFixed(2)} MB MP4`);
      } catch (audioError) {
        debugLog(`🔧 MEDIABUNNY: Audio MP4 conversion failed: ${audioError.message}`);
        debugLog("🔧 MEDIABUNNY: Trying alternative MP4 format fallback...");

        try {
          const audioInput = new Input({
            source: new BufferSource(audioMP4Data.buffer),
            formats: ALL_FORMATS,
          });

          const audioOutput = new Output({
            format: new Mp4OutputFormat({
              fastStart: "in-memory",
            }),
            target: new BufferTarget(),
          });

          const audioConversion = await Conversion.init({
            input: audioInput,
            output: audioOutput,
          });

          await audioConversion.execute();

          const audioOutputBuffer = audioOutput.target.buffer;
          if (!audioOutputBuffer || audioOutputBuffer.byteLength === 0) {
            throw new Error("MediaBunny audio MP4 conversion failed - output buffer is empty");
          }

          audioBlob = new Blob([audioOutputBuffer], { type: "audio/mp4" });

          debugLog(`🔧 MEDIABUNNY: Audio MP4 fallback completed! Created ${(
              audioBlob.size /
              1024 /
              1024
            ).toFixed(2)} MB MP4`);
        } catch (mp4Error) {
          debugLog(`🔧 MEDIABUNNY: Audio MP4 fallback also failed: ${mp4Error.message}`);
          throw new Error(`Audio processing failed - Media Bunny cannot process the audio format. WebM error: ${audioError.message}, MP4 error: ${mp4Error.message}`);
        }
      }
    }

    } catch (mediaBunnyError) {
      debugLog(`🔧 MEDIABUNNY: MediaBunny processing failed: ${mediaBunnyError.message}`);
      debugLog("🔧 MEDIABUNNY: Falling back to direct file download approach...");
      
      videoBlob = new Blob([videoMP4Data], { type: "video/mp4" });
      audioBlob = audioMP4Data ? new Blob([audioMP4Data], { type: "audio/mp4" }) : null;
      
      debugLog(`🔧 MEDIABUNNY: Fallback - Video file: ${(videoBlob.size / 1024 / 1024).toFixed(2)} MB`);
      if (audioBlob) {
        debugLog(`🔧 MEDIABUNNY: Fallback - Audio file: ${(audioBlob.size / 1024 / 1024).toFixed(2)} MB`);
      }
      
      return { 
        videoBlob, 
        audioBlob,
        success: true,
        message: "Processed as separate video and audio files (MediaBunny fallback)"
      };
    }

    if (videoBlob && audioBlob) {
      try {
        debugLog("🔧 MEDIABUNNY: Attempting to mux video and audio MP4s using media sources...");
        const muxedBlob = await muxDashStreamsWithMediaBunny(videoBlob, audioBlob);
        if (muxedBlob && muxedBlob.size > 0) {
          debugLog(`🔧 MEDIABUNNY: Successfully muxed! Returning single combined MP4 (${(
              muxedBlob.size /
              1024 /
              1024
            ).toFixed(2)} MB)`);
          return muxedBlob;
        }
      } catch (muxError) {
        debugLog(`🔧 MEDIABUNNY: Muxing failed: ${muxError.message}, falling back to separate files`);
      }
    }

    return { videoBlob, audioBlob };
  } catch (error) {
    debugLog(`🔧 MEDIABUNNY: Conversion failed: ${error.message}`);
    debugLog(`🔧 MEDIABUNNY: Error stack: ${error.stack}`);
    throw error;
  }
}

// Enhanced segment processing function that detects stream format
async function processSegmentsWithFastStream(
  segments,
  fileName,
  totalDuration = null,
  options = {}
) {
  debugLog(`🔍 Processing ${segments.length} segments with Enhanced FastStream`);

  const baseFileName = fileName.replace(/\.(webm|mkv|avi|ts|mp4)$/i, "");
  const outputFileName = `${baseFileName}.mp4`;

  try {
    const converter = new SimpleHLS2MP4Converter({
      onProgress: (progress) => {
        const progressPercent = (progress * 100).toFixed(1);
        if (progressPercent % 10 === 0 || progressPercent == 100) {
          debugLog(`🔍 Conversion progress: ${progressPercent}%`);
        }
      },
    });

    // Normalize to raw byte-like payloads if possible
    const segmentBuffers = segments.map((segment) => {
      const outer = segment && typeof segment === 'object' && 'data' in segment ? segment.data : segment;
      const inner = outer && typeof outer === 'object' && 'data' in outer ? outer.data : outer;
      return inner ?? outer ?? segment;
    });

    if (segmentBuffers.length > 0) {
      const firstSegment = segmentBuffers[0];
      debugLog("🔍 📊 SEGMENT FORMAT ANALYSIS:");
      debugLog(`🔍 📊 - Total segments: ${segmentBuffers.length}`);
      debugLog(`🔍 📊 - First segment type: ${firstSegment?.constructor?.name || typeof firstSegment}`);
      debugLog(`🔍 📊 - First segment size: ${firstSegment?.byteLength || firstSegment?.length || 'unknown'} bytes`);
      
      let headerBytes = null;
      if (firstSegment instanceof ArrayBuffer) {
        headerBytes = new Uint8Array(firstSegment.slice(0, 32));
      } else if (firstSegment instanceof Uint8Array) {
        headerBytes = firstSegment.slice(0, 32);
      } else if (firstSegment?.buffer) {
        headerBytes = new Uint8Array(firstSegment.buffer.slice(0, 32));
      }
      
      if (headerBytes) {
        const hexString = Array.from(headerBytes).map(b => b.toString(16).padStart(2, '0')).join(' ');
        const asciiString = Array.from(headerBytes).map(b => (b >= 32 && b <= 126) ? String.fromCharCode(b) : '.').join('');
        debugLog(`🔍 📊 - First 32 bytes (hex): ${hexString}`);
        debugLog(`🔍 📊 - First 32 bytes (ascii): ${asciiString}`);
        
        const header = headerBytes.slice(0, 16);
        if (header[0] === 0x47) {
          debugLog("🔍 📊 - Format detected: MPEG-TS (Transport Stream) - starts with sync byte 0x47");
        } else if (header[4] === 0x66 && header[5] === 0x74 && header[6] === 0x79 && header[7] === 0x70) {
          debugLog("🔍 📊 - Format detected: MP4/fMP4 - contains 'ftyp' box");
        } else if (header[4] === 0x6D && header[5] === 0x6F && header[6] === 0x6F && header[7] === 0x66) {
          debugLog("🔍 📊 - Format detected: fMP4 - contains 'moof' box");
        } else if (header[0] === 0x00 && header[1] === 0x00 && header[2] === 0x00) {
          debugLog("🔍 📊 - Format detected: Possible MP4 box structure");
        } else {
          debugLog("🔍 📊 - Format detected: UNKNOWN - header doesn't match common patterns");
        }
      }
    }

    const startTime = performance.now();

    const outputBlob = await converter.convertSegments(segmentBuffers, {
      videoCodec: "avc1.42E01E",
      audioCodec: "mp4a.40.2",
      totalDuration: totalDuration,
      duration: totalDuration || segmentBuffers.length * 2,
      isDASH: options.isDASH,
      segmentType: options.segmentType,
      streamFormat: options.streamFormat,
      sourceUrl: options.sourceUrl,
      manifestContent: options.manifestContent,
      videoMimeType: options.videoMimeType,
      audioMimeType: options.audioMimeType,
      videoInitSegment: options.videoInitSegment,
      audioInitSegment: options.audioInitSegment,
    });

    const endTime = performance.now();
    debugLog(`🔍 ✅ Enhanced FastStream conversion completed in ${(
        endTime - startTime
      ).toFixed(2)}ms`);
    debugLog(`🔍 Output file size: ${(outputBlob.size / 1024 / 1024).toFixed(2)} MB`);

    // Handle different result types
    if (outputBlob.videoBlob || outputBlob.audioBlob) {
      const baseFileName = fileName.replace(/\.(webm|mkv|avi|ts|mp4)$/i, "");
      let totalSize = 0;

      if (outputBlob.videoBlob && outputBlob.audioBlob) {
        try {
          debugLog("🔍 Attempting single-file mux for converter A/V output");
          const muxedBlob = await muxDashStreamsWithMediaBunny(
            outputBlob.videoBlob,
            outputBlob.audioBlob
          );
          if (muxedBlob && muxedBlob.size > 0) {
            const mergedFileName = `${baseFileName}.mp4`;
            downloadBlob(muxedBlob, mergedFileName);
            debugLog(`🔍 ✅ Downloaded merged file: ${mergedFileName}`);
            return {
              fileName: mergedFileName,
              size: muxedBlob.size,
              success: true,
            };
          }
        } catch (muxError) {
          debugLog(`❌ Single-file mux failed, falling back to separate files: ${muxError.message}`);
        }
      }

      if (outputBlob.videoBlob && outputBlob.videoBlob instanceof Blob) {
        const videoFileName = `${baseFileName}_video.mp4`;
        await downloadBlob(outputBlob.videoBlob, videoFileName);
        totalSize += outputBlob.videoBlob.size;
        debugLog(`🔍 Downloaded video file: ${videoFileName}`);
      }

      if (outputBlob.audioBlob && outputBlob.audioBlob instanceof Blob) {
        const audioExtension = outputBlob.audioBlob.type.includes("webm")
          ? "webm"
          : "mp4";
        const audioFileName = `${baseFileName}_audio.${audioExtension}`;
        await downloadBlob(outputBlob.audioBlob, audioFileName);
        totalSize += outputBlob.audioBlob.size;
        debugLog(`🔍 Downloaded audio file: ${audioFileName}`);
      }

      return {
        fileName: `${baseFileName}_video.mp4 + ${baseFileName}_audio.mp4`,
        size: totalSize,
        success: true,
      };
    } else {
      await downloadBlob(outputBlob, outputFileName);
      debugLog(`🔍 ✅ Download initiated for ${outputFileName}`);

      converter.destroy();

      return {
        fileName: outputFileName,
        size: outputBlob.size,
        success: true,
      };
    }
  } catch (error) {
    debugLog(`🔍 ❌ Enhanced FastStream processing failed: ${error.message}`);
    throw error;
  }
}

// Process A/V segments with FastStream
async function processAVSegmentsWithFastStream(
  videoSegments,
  audioSegments,
  fileName,
  totalDuration = null,
  options = {}
) {
  debugLog(`🔍 Processing ${videoSegments.length} video and ${audioSegments.length} audio segments with FastStream`);

  const baseFileName = fileName.replace(/\.(webm|mkv|avi|ts|mp4)$/i, "");
  const outputFileName = `${baseFileName}.mp4`;

  try {
    if (options.isDASH) {
      debugLog("🔍 Detected DASH A/V segments, using proper DASH processing");
      const analyzedSegments = [
        ...videoSegments.map((segment) => ({
          data: segment.data,
          segmentType: segment.segmentType || 'video',
          mimeType: segment.mimeType || 'video/mp4',
          isInitSegment: segment.isInitSegment || false,
          segmentIndex: segment.segmentIndex || 0
        })),
        ...audioSegments.map((segment) => ({
          data: segment.data,
          segmentType: segment.segmentType || 'audio',
          mimeType: segment.mimeType || 'audio/mp4',
          isInitSegment: segment.isInitSegment || false,
          segmentIndex: segment.segmentIndex || 0
        }))
      ];
      debugLog(`🔍 Analyzed ${analyzedSegments.length} segments with proper metadata`);
      const result = await processDashSegments(
        analyzedSegments,
        options.mpdData || {}
      );

      const baseFileName = fileName.replace(/\.(webm|mkv|avi|ts|mp4)$/i, "");
      let totalSize = 0;

      if (result.videoBlob || result.audioBlob) {
        if (result.videoBlob && result.audioBlob) {
          try {
            debugLog("🔍 DASH A/V: Attempting single-file mux before fallback");
            const muxedBlob = await muxDashStreamsWithMediaBunny(
              result.videoBlob,
              result.audioBlob
            );
            if (muxedBlob && muxedBlob.size > 0) {
              const mergedFileName = `${baseFileName}.mp4`;
              downloadBlob(muxedBlob, mergedFileName);
              debugLog(`🔍 DASH A/V: Downloaded merged file: ${mergedFileName}`);
              return {
                fileName: mergedFileName,
                size: muxedBlob.size,
                success: true,
              };
            }
          } catch (muxError) {
            debugLog(`❌ DASH A/V mux failed, falling back to separate files: ${muxError.message}`);
          }
        }

        debugLog("🔍 DASH A/V: Downloading separate video and audio files");

        if (result.videoBlob && result.videoBlob instanceof Blob) {
          const videoFileName = `${baseFileName}_video.mp4`;
          debugLog(`🔍 DASH A/V: Creating video download URL for ${result.videoBlob.size} bytes...`);
          await downloadBlob(result.videoBlob, videoFileName);
          totalSize += result.videoBlob.size;
          debugLog(`🔍 DASH A/V: Downloaded video file: ${videoFileName}`);
        }

        if (result.audioBlob && result.audioBlob instanceof Blob) {
          const audioExtension = result.audioBlob.type.includes("webm") ? "webm" : "mp4";
          const audioFileName = `${baseFileName}_audio.${audioExtension}`;
          debugLog(`🔍 DASH A/V: Creating audio download URL for ${result.audioBlob.size} bytes (${result.audioBlob.type})...`);
          await downloadBlob(result.audioBlob, audioFileName);
          totalSize += result.audioBlob.size;
          debugLog(`🔍 DASH A/V: Downloaded audio file: ${audioFileName}`);
        }

        return {
          fileName: `${baseFileName}_video.mp4 + ${baseFileName}_audio.mp4`,
          size: totalSize,
          success: true,
        };
      } else {
        const ext = result?.type?.includes('mp4') ? 'mp4' : (result?.type?.includes('webm') ? 'webm' : 'mp4');
        const outputFileName = `${baseFileName}.${ext}`;
        await downloadBlob(result, outputFileName);

        return {
          fileName: outputFileName,
          size: result.size,
          success: true,
        };
      }
    }

    const isFMP4Stream = 
      options.streamFormat === "fmp4" ||
      options.sourceUrl?.includes("sf=fmp4") ||
      options.sourceUrl?.includes("format=fmp4") ||
      (videoSegments.length > 0 && isSegmentFMP4(videoSegments[0].data));

    if (isFMP4Stream) {
      debugLog(
        "Detected FMP4 A/V segments, building init-first Blobs and muxing via OPFS"
      );

      try {
        const videoParts = videoSegments.map((s) => s.data);
        const audioParts = audioSegments.map((s) => s.data);

        const videoBlob = new Blob(videoParts, { type: "video/mp4" });
        debugLog(
          `Built video blob: ${(videoBlob.size / 1024 / 1024).toFixed(2)} MB`
        );

        let audioBlob = null;
        if (audioParts.length > 0) {
          audioBlob = new Blob(audioParts, { type: "audio/mp4" });
          debugLog(
            `Built audio blob: ${(audioBlob.size / 1024 / 1024).toFixed(2)} MB`
          );
        }

        if (audioBlob) {
          try {
            const muxed = await muxDashStreamsWithMediaBunny(videoBlob, audioBlob);
            if (muxed && muxed.size > 0) {
              await downloadBlob(muxed, outputFileName);
              debugLog(
                `MediaBunny OPFS mux download initiated for ${outputFileName}`
              );
              return { fileName: outputFileName, size: muxed.size, success: true };
            }
            debugLog("Mux returned empty output, will retry after audio rewrap");
          } catch (e) {
            debugLog(`MUXING failed: ${e.message}`);
          }

          try {
            const {
              Input,
              Output,
              Conversion,
              ALL_FORMATS,
              BlobSource,
              Mp4OutputFormat,
              StreamTarget,
            } = await import("./modules/mediabunny/dist/modules/src/index.js");
            const ofAudio = await opfsCreateWritableFile(
              `${baseFileName}-audio-rewrap.mp4`
            );
            const bridge = new WritableStream({
              async write(chunk) {
                await ofAudio.writable.write({
                  type: "write",
                  position: chunk.position >>> 0,
                  data: chunk.data,
                });
              },
              async close() {
                try {
                  await ofAudio.writable.close();
                } catch (_) {}
              },
              async abort() {
                try {
                  await ofAudio.writable.abort();
                } catch (_) {}
              },
            });
            const audioInput = new Input({
              formats: ALL_FORMATS,
              source: new BlobSource(audioBlob),
            });
            const audioOutput = new Output({
              format: new Mp4OutputFormat({
                fastStart: "fragmented",
                minimumFragmentDuration: 2,
              }),
              target: new StreamTarget(bridge, { chunked: true, chunkSize: 2 ** 24 }),
            });
            const conv = await Conversion.init({
              input: audioInput,
              output: audioOutput,
            });
            await conv.execute();
            const convertedAudioBlob = await ofAudio.handle.getFile();
            debugLog(
              `Audio converted to MP4 (OPFS): ${(
                convertedAudioBlob.size /
                1024 /
                1024
              ).toFixed(2)} MB`
            );

            try {
              const remux = await muxDashStreamsWithMediaBunny(
                videoBlob,
                convertedAudioBlob
              );
              if (remux && remux.size > 0) {
                downloadBlob(remux, outputFileName);
                debugLog(
                  `Re-mux after audio convert initiated for ${outputFileName}`
                );
                return {
                  fileName: outputFileName,
                  size: remux.size,
                  success: true,
                };
              }
              debugLog("Re-mux produced no output; falling back to separate A/V");
            } catch (remuxErr) {
              debugLog(`Audio convert + re-mux failed: ${remuxErr.message}`);
            }
          } catch (retryErr) {
            debugLog(`Audio convert path failed: ${retryErr.message}`);
          }

          const videoOnlyName = `${baseFileName}_video.mp4`;
          downloadBlob(videoBlob, videoOnlyName);
          const audioOnlyName = `${baseFileName}_audio.mp4`;
          downloadBlob(audioBlob, audioOnlyName);
          return {
            fileName: `${baseFileName}_video.mp4 + ${baseFileName}_audio.mp4`,
            size: videoBlob.size + audioBlob.size,
            success: true,
          };
        } else {
          downloadBlob(videoBlob, outputFileName);
          debugLog(
            `Video-only fMP4 download initiated for ${outputFileName}`
          );
          return { fileName: outputFileName, size: videoBlob.size, success: true };
        }
      } catch (error) {
        debugLog(`fMP4 A/V path failed: ${error.message}`);
        throw error;
      }
    }
    // Create converter with progress tracking
    const converter = new SimpleHLS2MP4Converter({
      onProgress: (progress) => {
        const progressPercent = (progress * 100).toFixed(1);
        if (progressPercent % 10 === 0 || progressPercent == 100) {
          debugLog(`🔍 A/V Conversion progress: ${progressPercent}%`);
        }
      },
    });

    debugLog("🔍 Setting up separate A/V conversion");

    const { HLS2MP4 } = await import("./modules/hls2mp4/hls2mp4.mjs");
    const hls2mp4 = new HLS2MP4();

    hls2mp4.on("progress", (progress) => {
      const progressPercent = (progress * 100).toFixed(1);
      if (progressPercent % 10 === 0 || progressPercent == 100) {
        debugLog(`🔍 A/V FastStream progress: ${progressPercent}%`);
      }
    });

    const calculatedDuration =
      totalDuration || Math.max(videoSegments.length, audioSegments.length) * 2;

    const videoLevel = {
      audioCodec: "mp4a.40.2",
      videoCodec: "avc1.42E01E",
      details: {
        totalduration: calculatedDuration,
      },
    };

    const audioLevel = {
      audioCodec: "mp4a.40.2",
      videoCodec: "",
      details: {
        totalduration: calculatedDuration,
      },
    };

    hls2mp4.setup(videoLevel, null, audioLevel, null);

    // Process video segments in batches of 20
    const BATCH_SIZE = 20;
    for (
      let batchStart = 0;
      batchStart < videoSegments.length;
      batchStart += BATCH_SIZE
    ) {
      const batchEnd = Math.min(batchStart + BATCH_SIZE, videoSegments.length);
      const batch = videoSegments.slice(batchStart, batchEnd);

      await Promise.all(
        batch.map(async (segment, batchIndex) => {
          const i = batchStart + batchIndex;
          const segmentData = segment.data;
          let arrayBuffer;

          if (segmentData instanceof ArrayBuffer) {
            arrayBuffer = segmentData;
          } else if (segmentData instanceof Uint8Array) {
            arrayBuffer = segmentData.buffer;
          } else if (segmentData instanceof Blob) {
            arrayBuffer = await segmentData.arrayBuffer();
          } else {
            const blob = new Blob([segmentData]);
            arrayBuffer = await blob.arrayBuffer();
          }

          const fragment = {
            fragment: {
              sn: i,
              cc: 0,
            },
            async getEntry() {
              return {
                async getDataFromBlob() {
                  return arrayBuffer;
                },
              };
            },
          };

          await hls2mp4.pushFragment(fragment);
        })
      );
    }

    // Process audio segments in batches of 20
    for (
      let batchStart = 0;
      batchStart < audioSegments.length;
      batchStart += BATCH_SIZE
    ) {
      const batchEnd = Math.min(batchStart + BATCH_SIZE, audioSegments.length);
      const batch = audioSegments.slice(batchStart, batchEnd);

      await Promise.all(
        batch.map(async (segment, batchIndex) => {
          const i = batchStart + batchIndex;
          const segmentData = segment.data;
          let arrayBuffer;

          if (segmentData instanceof ArrayBuffer) {
            arrayBuffer = segmentData;
          } else if (segmentData instanceof Uint8Array) {
            arrayBuffer = segmentData.buffer;
          } else if (segmentData instanceof Blob) {
            arrayBuffer = await segmentData.arrayBuffer();
          } else {
            const blob = new Blob([segmentData]);
            arrayBuffer = await blob.arrayBuffer();
          }

          const fragment = {
            fragment: {
              sn: i,
              cc: 0,
            },
            async getEntry() {
              return {
                async getDataFromBlob() {
                  return arrayBuffer;
                },
              };
            },
          };

          await hls2mp4.pushFragmentAudio(fragment);
        })
      );
    }

    const outputBlob = await hls2mp4.finalize();

    debugLog("🔍 ✅ A/V FastStream conversion completed");
    debugLog(`🔍 Output file size: ${(outputBlob.size / 1024 / 1024).toFixed(2)} MB`);

    await downloadBlob(outputBlob, outputFileName);
    debugLog(`🔍 ✅ Download initiated for ${outputFileName}`);

    hls2mp4.destroy();

    return {
      fileName: outputFileName,
      size: outputBlob.size,
      success: true,
    };
  } catch (error) {
    debugLog(`🔍 A/V Processing failed: ${error.message}`);
    throw error;
  }
}

// HLS segments merge using FastStream
async function mergeSegmentsWithFastStream(request) {
  debugLog("🔄 Starting FastStream segments merge...");

  const {
    requestId,
    segmentsKey,
    fileName,
    totalSegments,
    totalDuration,
    isDashStream,
    streamFormat,
    sourceUrl,
    manifestContent,
  } = request;

  console.log("🕐 FastStream received totalDuration:", totalDuration);

  try {
    chrome.runtime
      .sendMessage({
        type: "DEBUG_MESSAGE",
        message: `🔄 FASTSTREAM OFFSCREEN: Starting HLS merge for ${totalSegments} segments`,
      })
      .catch(() => {});
  } catch (error) {}

  try {
    const segments = await loadAllSegments(segmentsKey, totalSegments);

    if (segments.length === 0) {
      throw new Error("No segments found");
    }

    const result = await processSegmentsWithFastStream(
      segments,
      fileName,
      totalDuration,
      {
        isDASH: isDashStream,
        streamFormat: streamFormat,
        sourceUrl: sourceUrl,
        manifestContent: manifestContent,
      }
    );

    debugLog("🔍 ✅ FastStream merge completed successfully");

    try {
      chrome.runtime
        .sendMessage({
          type: "MERGE_SEGMENTS_RESPONSE",
          success: true,
          requestId: requestId,
          downloadInitiated: true,
          splitIntoMultipleParts: false,
          totalParts: 1,
          successfulParts: 1,
          failedParts: 0,
          results: [result],
        })
        .catch(() => {});
    } catch (error) {}
  } catch (error) {
    debugLog(`🔍 ❌ FastStream merge failed: ${error.message}`);
    console.error("❌ FastStream segments merge failed:", error);

    try {
      chrome.runtime
        .sendMessage({
          type: "MERGE_SEGMENTS_RESPONSE",
          success: false,
          requestId: requestId,
          error: {
            message: error.message,
            stack: error.stack,
            name: error.name,
          },
        })
        .catch(() => {});
    } catch (error) {}
  }
}

// A/V segments merge using FastStream
async function mergeSeparateAVSegmentsWithFastStream(request) {
  debugLog("🔄 Starting FastStream A/V segments merge...");

  const {
    requestId,
    segmentsKey,
    fileName,
    totalSegments,
    videoCount,
    audioCount,
    totalDuration,
    isDashStream,
    mpdContent,
    streamFormat,
    sourceUrl,
    manifestContent,
  } = request;

  try {
    chrome.runtime
      .sendMessage({
        type: "DEBUG_MESSAGE",
        message: `🔄 FASTSTREAM OFFSCREEN: Starting A/V merge (${videoCount} video, ${audioCount} audio)`,
      })
      .catch(() => {});
  } catch (error) {}

  try {
    const { videoSegments, audioSegments } = await loadSeparateAVSegments(
      segmentsKey,
      totalSegments,
      videoCount,
      audioCount
    );

    if (videoSegments.length === 0) {
      throw new Error("No video segments found");
    }

    const result = await processAVSegmentsWithFastStream(
      videoSegments,
      audioSegments,
      fileName,
      totalDuration,
      {
        isDASH: isDashStream,
        mpdData: mpdContent,
        streamFormat: streamFormat,
        sourceUrl: sourceUrl,
        manifestContent: manifestContent,
      }
    );

    debugLog("🔍 ✅ FastStream A/V merge completed successfully");

    try {
      chrome.runtime
        .sendMessage({
          type: "MERGE_SEGMENTS_RESPONSE",
          success: true,
          requestId: requestId,
          downloadInitiated: true,
          splitIntoMultipleParts: false,
          totalParts: 1,
          successfulParts: 1,
          failedParts: 0,
          results: [result],
        })
        .catch(() => {});
    } catch (error) {}
  } catch (error) {
    console.error("❌ FastStream A/V merge failed:", error);
    try {
      chrome.runtime
        .sendMessage({
          type: "MERGE_SEGMENTS_RESPONSE",
          success: false,
          requestId: requestId,
          error: {
            message: error.message,
            stack: error.stack,
            name: error.name,
          },
        })
        .catch(() => {});
    } catch (error) {}
  }
}

async function saveRawSegmentsFromIndexedDB(request) {
  const { requestId, segmentsKey, fileName, totalSegments, mimeType = 'application/octet-stream' } = request;
  debugLog(`🔄 Saving raw file from ${totalSegments} stored segments...`);

  try {
    const segments = await loadAllSegments(segmentsKey, totalSegments);
    if (!segments.length) {
      throw new Error('No raw segments found');
    }

    const parts = segments.map((segment) => {
      const outer = segment && typeof segment === 'object' && 'data' in segment ? segment.data : segment;
      const inner = outer && typeof outer === 'object' && 'data' in outer ? outer.data : outer;
      if (inner instanceof Uint8Array) return inner;
      if (inner instanceof ArrayBuffer) return inner;
      if (inner instanceof Blob) return inner;
      if (inner?.buffer instanceof ArrayBuffer) return new Uint8Array(inner.buffer, inner.byteOffset || 0, inner.byteLength || inner.buffer.byteLength);
      return inner ?? outer ?? segment;
    });

    const blob = new Blob(parts, { type: mimeType });
    debugLog(`✅ Raw file blob assembled: ${(blob.size / 1024 / 1024).toFixed(2)} MB`);
    await downloadBlob(blob, fileName);

    chrome.runtime.sendMessage({
      type: 'MERGE_SEGMENTS_RESPONSE',
      success: true,
      requestId,
      downloadInitiated: true,
      results: [{ fileName, size: blob.size, success: true }]
    }).catch(() => {});
  } catch (error) {
    debugLog(`❌ Raw segment save failed: ${error.message}`);
    chrome.runtime.sendMessage({
      type: 'MERGE_SEGMENTS_RESPONSE',
      success: false,
      requestId,
      error: { message: error.message, stack: error.stack, name: error.name }
    }).catch(() => {});
  }
}

// Initialize the module
async function initialize() {
  debugLog("🔄 Initializing FastStream offscreen document...");

  const success = await loadModules();
  if (!success) {
    debugLog("❌ Module loading failed");
    return;
  }

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    console.log("🔔 FastStream Offscreen received message:", request);
    debugLog(`🔍 MESSAGE: Received ${request.type} message`);

    switch (request.type) {
      case "SAVE_RAW_SEGMENTS_FASTSTREAM":
        saveRawSegmentsFromIndexedDB(request);
        break;
      case "MERGE_SEGMENTS_FASTSTREAM":
        mergeSegmentsWithFastStream(request);
        break;
      case "MERGE_SEPARATE_AV_FASTSTREAM":
        mergeSeparateAVSegmentsWithFastStream(request);
        break;
      case "PING":
        console.log("Received PING, sending PONG");
        sendResponse({ type: "PONG", testId: request.testId });
        return true;
    }

    return false;
  });

  console.log("✅ FastStream Offscreen document ready");
  try {
    chrome.runtime
      .sendMessage({ type: "FASTSTREAM_OFFSCREEN_READY" })
      .catch(() => {});
  } catch (error) {}
}

initialize();
