import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import { VideoProject, RenderProgress } from '../types';
import {
  computeFrameVisualSignature,
  ephemeralVideoFrameSet,
  renderCanvasFrame,
  RenderableMedia,
  renderStaticPanelBitmapForExport,
} from './canvasRenderer';
import { createLoopAudioBuffer } from './audioGenerator';
import type {
  RenderWorkerRequest,
  RenderWorkerResponse,
  SerializedAudioChunk,
} from './renderWorker';

export interface ExportResult {
  videoBlob: Blob;
  videoUrl: string;
  posterBlob: Blob;
  posterUrl: string;
  mimeType: string;
  durationSec: number;
}

const fetchedAudioCache = new Map<string, ArrayBuffer>();
const fetchedAudioPromiseCache = new Map<string, Promise<ArrayBuffer | null>>();
const renderedAudioCache = new Map<
  string,
  { ch0: Float32Array; ch1: Float32Array }
>();
const encodedAudioCache = new Map<string, SerializedAudioChunk[]>();
const encodedAudioPromiseCache = new Map<string, Promise<SerializedAudioChunk[]>>();
const decodedImgCache = new Map<string, HTMLImageElement>();
const decodedImgPromiseCache = new Map<string, Promise<HTMLImageElement | null>>();
const MAX_CONCURRENT_HW_ENCODERS = 2;
let activeHardwareEncoders = 0;
let nextWorkerJobId = 1;

function setBoundedCache<T>(map: Map<string, T>, key: string, val: T, max = 16) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

async function loadCachedImageElement(url: string): Promise<HTMLImageElement | null> {
  const hit = decodedImgCache.get(url);
  if (hit && hit.complete && hit.naturalWidth > 0) {
    decodedImgCache.delete(url);
    decodedImgCache.set(url, hit);
    return hit;
  }

  const inFlight = decodedImgPromiseCache.get(url);
  if (inFlight) return inFlight;

  const isRemote = url.startsWith('http://') || url.startsWith('https://');
  const loadPromise = new Promise<HTMLImageElement | null>((resolve) => {
    const imgEl = new Image();
    const timer = window.setTimeout(
      () => resolve(imgEl.naturalWidth > 0 ? imgEl : null),
      6000
    );
    if (isRemote) imgEl.crossOrigin = 'anonymous';
    imgEl.onload = async () => {
      window.clearTimeout(timer);
      try {
        if (typeof imgEl.decode === 'function') {
          await imgEl.decode();
        }
      } catch {
        // ignore decode fallback
      }
      resolve(imgEl);
    };
    imgEl.onerror = () => {
      window.clearTimeout(timer);
      resolve(null);
    };
    imgEl.src = url;
  });

  decodedImgPromiseCache.set(url, loadPromise);
  try {
    const loaded = await loadPromise;
    if (loaded && loaded.naturalWidth > 0) {
      setBoundedCache(decodedImgCache, url, loaded, 32);
    }
    return loaded;
  } finally {
    decodedImgPromiseCache.delete(url);
  }
}

function createFastYield(): { yieldNow: () => Promise<void>; dispose: () => void } {
  if (typeof MessageChannel !== 'undefined') {
    const channel = new MessageChannel();
    let resolver: (() => void) | null = null;
    channel.port1.onmessage = () => {
      const fn = resolver;
      resolver = null;
      if (fn) fn();
    };
    return {
      yieldNow: () =>
        new Promise<void>((resolve) => {
          resolver = resolve;
          channel.port2.postMessage(null);
        }),
      dispose: () => {
        resolver = null;
        try {
          channel.port1.close();
          channel.port2.close();
        } catch {
          // ignore
        }
      },
    };
  }
  return {
    yieldNow: () => new Promise<void>((resolve) => window.setTimeout(resolve, 0)),
    dispose: () => {},
  };
}

export class VideoRendererEngine {
  private abortController: AbortController | null = null;

  public cancel() {
    if (this.abortController) {
      this.abortController.abort();
    }
  }

  public async renderVideo(
    project: VideoProject,
    img: HTMLImageElement | HTMLVideoElement | null,
    onProgress: (progress: RenderProgress) => void,
    logoImg: HTMLImageElement | null = null,
    overlayElements: Record<string, HTMLImageElement | HTMLVideoElement> = {}
  ): Promise<ExportResult> {
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    // Ensure custom web fonts (Anton, Oswald, Bebas Neue, Montserrat, Inter) are loaded before rendering
    try {
      if (document.fonts && document.fonts.ready) {
        await document.fonts.ready;
      }
    } catch {
      // ignore
    }

    const prepareVideoForExport = async (v: HTMLVideoElement, startPlayback: boolean = false) => {
      v.muted = true;
      v.loop = true;
      v.playsInline = true;
      if (v.readyState < 2) {
        await new Promise<void>((resolve) => {
          const timer = window.setTimeout(() => {
            cleanup();
            resolve();
          }, 5000);
          const cleanup = () => {
            window.clearTimeout(timer);
            v.removeEventListener('loadeddata', onReady);
            v.removeEventListener('canplay', onReady);
            v.removeEventListener('error', onReady);
          };
          const onReady = () => {
            cleanup();
            resolve();
          };
          v.addEventListener('loadeddata', onReady);
          v.addEventListener('canplay', onReady);
          v.addEventListener('error', onReady);
          if (v.readyState === 0) {
            try {
              v.load();
            } catch {
              // ignore
            }
          }
        });
      }
      try {
        v.currentTime = 0;
      } catch {
        // ignore seek error before metadata
      }
      if (startPlayback) {
        try {
          await v.play();
        } catch {
          // ignore autoplay restrictions
        }
      } else {
        try {
          v.pause();
        } catch {
          // ignore
        }
      }
    };

    const seekVideoFrame = async (
      v: HTMLVideoElement,
      timeSec: number,
      fpsHint: number = 24
    ): Promise<number> => {
      if (!Number.isFinite(v.duration) || v.duration <= 0) return 0;
      if (!v.paused) v.pause();
      const target = Math.max(0, Math.min(v.duration - 0.02, timeSec % v.duration));
      // Limit video seek flushes to ~15Hz to cut expensive HTMLVideoElement keyframe seeks dramatically
      const tolerance = fpsHint >= 16 ? 0.064 : Math.max(0.014, 0.48 / Math.max(10, fpsHint));
      if (Math.abs(v.currentTime - target) < tolerance && v.readyState >= 2) {
        return Math.round(v.currentTime * 15);
      }
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(() => {
          v.removeEventListener('seeked', onSeeked);
          resolve();
        }, 300);
        const onSeeked = () => {
          window.clearTimeout(timer);
          v.removeEventListener('seeked', onSeeked);
          resolve();
        };
        v.addEventListener('seeked', onSeeked);
        try {
          v.currentTime = target;
        } catch {
          window.clearTimeout(timer);
          v.removeEventListener('seeked', onSeeked);
          resolve();
        }
      });
      return Math.round(target * 15);
    };

    const ownedVideos: HTMLVideoElement[] = [];
    const ownedTempCanvases: HTMLCanvasElement[] = [];
    const ownedBitmaps: ImageBitmap[] = [];

    const optimizeStaticImage = async (
      source: HTMLImageElement,
      maxDim: number
    ): Promise<RenderableMedia> => {
      const nw = source.naturalWidth || 0;
      const nh = source.naturalHeight || 0;
      if (nw <= 0 || nh <= 0) return source;

      const needsScale = nw > maxDim || nh > maxDim;
      const scale = needsScale ? Math.min(maxDim / nw, maxDim / nh) : 1;
      const tw = Math.max(2, Math.round(nw * scale));
      const th = Math.max(2, Math.round(nh * scale));

      if (typeof createImageBitmap === 'function') {
        try {
          const bmp = needsScale
            ? await createImageBitmap(source, {
                resizeWidth: tw,
                resizeHeight: th,
                resizeQuality: 'medium',
              })
            : await createImageBitmap(source);
          ownedBitmaps.push(bmp);
          return bmp;
        } catch {
          // fallback to canvas or source
        }
      }

      if (!needsScale) return source;
      const c = document.createElement('canvas');
      c.width = tw;
      c.height = th;
      const cCtx = c.getContext('2d');
      if (!cCtx) return source;
      cCtx.drawImage(source, 0, 0, tw, th);
      ownedTempCanvases.push(c);
      return c;
    };

    const cleanupOwnedVideos = () => {
      ownedVideos.forEach((v) => {
        try {
          v.pause();
          v.removeAttribute('src');
          v.load();
        } catch {
          // ignore
        }
      });
      ownedTempCanvases.forEach((c) => {
        c.width = 0;
        c.height = 0;
      });
      ownedBitmaps.forEach((bmp) => {
        try {
          bmp.close();
        } catch {
          // ignore
        }
      });
    };

    try {
      const loadVideoElement = async (url: string): Promise<HTMLVideoElement | null> => {
        const isRemote = url.startsWith('http://') || url.startsWith('https://');
        const el = await new Promise<HTMLVideoElement | null>((resolve) => {
          const v = document.createElement('video');
          const timer = window.setTimeout(
            () => resolve(v.readyState >= 2 ? v : null),
            6000
          );
          if (isRemote) v.crossOrigin = 'anonymous';
          v.preload = 'auto';
          v.muted = true;
          v.loop = true;
          v.playsInline = true;
          v.onloadeddata = () => {
            window.clearTimeout(timer);
            resolve(v);
          };
          v.onerror = () => {
            window.clearTimeout(timer);
            resolve(null);
          };
          v.src = url;
          v.load();
        });
        if (el instanceof HTMLVideoElement) {
          ownedVideos.push(el);
        }
        return el;
      };

      const ensureImageReady = async (imgEl: HTMLImageElement) => {
        if (imgEl.complete) return;
        await new Promise<void>((resolve) => {
          const timer = window.setTimeout(resolve, 4000);
          imgEl.onload = () => {
            window.clearTimeout(timer);
            resolve();
          };
          imgEl.onerror = () => {
            window.clearTimeout(timer);
            resolve();
          };
        });
      };

      // 1 & 2. Load background media + sequence slots in parallel (using decoded image cache)
      const activeSlots = (project.imageSequence || []).filter(
        (s) => s.visible && !!s.url
      );

      const bgPromise = (async (): Promise<HTMLImageElement | HTMLVideoElement | null> => {
        let media = img;
        if (!media && project.mediaUrl) {
          media =
            project.mediaType === 'video'
              ? await loadVideoElement(project.mediaUrl)
              : await loadCachedImageElement(project.mediaUrl);
        }
        if (media instanceof HTMLVideoElement) {
          await prepareVideoForExport(media);
        } else if (media instanceof HTMLImageElement) {
          await ensureImageReady(media);
        }
        return media;
      })();

      const slotPromises = activeSlots.map(async (slot) => {
        let el: HTMLImageElement | HTMLVideoElement | null =
          overlayElements[slot.id] || null;
        if (!el) {
          el =
            slot.type === 'video'
              ? await loadVideoElement(slot.url)
              : await loadCachedImageElement(slot.url);
        } else if (el instanceof HTMLImageElement) {
          await ensureImageReady(el);
        }
        if (el instanceof HTMLVideoElement) {
          await prepareVideoForExport(el);
        }
        return { id: slot.id, el };
      });

      const logoUrl =
        project.activeTemplate === 'template-2'
          ? project.template2.branding.logoDataUrl
          : project.branding.logoDataUrl;
      const logoPromise: Promise<HTMLImageElement | null> = logoImg
        ? ensureImageReady(logoImg).then(() => logoImg)
        : logoUrl
        ? loadCachedImageElement(logoUrl)
        : Promise.resolve(null);

      const [resolvedBgMedia, resolvedSlotEntries, resolvedLogoImg] = await Promise.all([
        bgPromise,
        Promise.all(slotPromises),
        logoPromise,
      ]);

      const resolvedOverlays: Record<string, HTMLImageElement | HTMLVideoElement> = {};
      for (const item of resolvedSlotEntries) {
        if (item.el) resolvedOverlays[item.id] = item.el;
      }

      const width = project.resolution === '1080p' ? 1080 : 720;
      const height = project.resolution === '1080p' ? 1920 : 1280;
      const fps = project.fps || 24;
      const duration = Math.max(2, Math.min(60, project.durationSeconds || 8.0));
      const totalFrames = Math.round(duration * fps);
      const bitrate = project.resolution === '1080p' ? 3_200_000 : 1_600_000;
      const maxBgDim = project.resolution === '1080p' ? 1600 : 1080;
      const maxOverlayDim = project.resolution === '1080p' ? 1200 : 820;

      // Pre-decode & target-size static photos once into GPU-ready ImageBitmaps (in parallel)
      const buildOptimizedMedia = async (): Promise<{
        bg: RenderableMedia | null;
        overlays: Record<string, RenderableMedia>;
      }> => {
        const [optBg, optPairs] = await Promise.all([
          resolvedBgMedia instanceof HTMLImageElement
            ? optimizeStaticImage(resolvedBgMedia, maxBgDim)
            : Promise.resolve(resolvedBgMedia),
          Promise.all(
            Object.entries(resolvedOverlays).map(async ([slotId, el]) => [
              slotId,
              el instanceof HTMLImageElement
                ? await optimizeStaticImage(el, maxOverlayDim)
                : el,
            ] as const)
          ),
        ]);
        const optOverlays: Record<string, RenderableMedia> = {};
        for (const [slotId, mediaEl] of optPairs) {
          optOverlays[slotId] = mediaEl;
        }
        return { bg: optBg, overlays: optOverlays };
      };

      const initialOptimized = await buildOptimizedMedia();
      let optimizedBgMedia: RenderableMedia | null = initialOptimized.bg;
      let optimizedOverlays: Record<string, RenderableMedia> = initialOptimized.overlays;

      if (signal.aborted) {
        throw new Error('Rendering cancelled by user');
      }

      // Pre-fetch custom audio bytes once (deduplicated + cached across parallel Bulk Maker renders)
      let cachedAudioArrayBuffer: ArrayBuffer | null = null;
      if (project.audio.enabled && project.audio.customAudioUrl) {
        const audioUrl = project.audio.customAudioUrl;
        const cachedBytes = fetchedAudioCache.get(audioUrl);
        if (cachedBytes) {
          cachedAudioArrayBuffer = cachedBytes;
        } else {
          let fetchPromise = fetchedAudioPromiseCache.get(audioUrl);
          if (!fetchPromise) {
            fetchPromise = (async () => {
              try {
                const resp = await fetch(audioUrl);
                const buf = await resp.arrayBuffer();
                setBoundedCache(fetchedAudioCache, audioUrl, buf);
                return buf;
              } catch (err) {
                console.warn('Could not fetch custom audio:', err);
                return null;
              } finally {
                fetchedAudioPromiseCache.delete(audioUrl);
              }
            })();
            fetchedAudioPromiseCache.set(audioUrl, fetchPromise);
          }
          cachedAudioArrayBuffer = await fetchPromise;
        }
      }

      // Check AAC AudioEncoder support + shared audio encoding helper
      let useAudioTrack = false;
      const audioSampleRate = 48000;
      const audioConfig: AudioEncoderConfig = {
        codec: 'mp4a.40.2',
        sampleRate: audioSampleRate,
        numberOfChannels: 2,
        bitrate: 128_000,
      };
      if (
        typeof AudioEncoder !== 'undefined' &&
        typeof AudioData !== 'undefined'
      ) {
        try {
          const aSup = await AudioEncoder.isConfigSupported(audioConfig);
          useAudioTrack = !!aSup.supported;
        } catch {
          useAudioTrack = false;
        }
      }

      const ensureEncodedAudioChunks = async (): Promise<SerializedAudioChunk[]> => {
        if (!useAudioTrack) return [];
        const wantsAudio =
          project.audio.enabled &&
          (!!cachedAudioArrayBuffer ||
            (!!project.audio.ambientTrack && project.audio.ambientTrack !== 'none'));
        const audioCacheKey = wantsAudio
          ? `${project.audio.customAudioUrl || project.audio.ambientTrack}_${duration}_${
              project.audio.volume ?? 0.7
            }_${project.audio.loop ?? true}_${audioSampleRate}`
          : `silent_${duration}_${audioSampleRate}`;

        const cached = encodedAudioCache.get(audioCacheKey);
        if (cached && cached.length > 0) return cached;

        const inFlight = encodedAudioPromiseCache.get(audioCacheKey);
        if (inFlight) return inFlight;

        const encodePromise = (async (): Promise<SerializedAudioChunk[]> => {
          const capturedChunks: SerializedAudioChunk[] = [];
          const aEnc = new AudioEncoder({
            output: (chunk, meta) => {
              const raw = new Uint8Array(chunk.byteLength);
              chunk.copyTo(raw);
              capturedChunks.push({
                data: raw.buffer,
                type: chunk.type,
                timestamp: chunk.timestamp,
                duration: chunk.duration ?? 0,
                meta,
              });
            },
            error: (err) => {
              console.warn('AudioEncoder warning:', err);
            },
          });

          try {
            aEnc.configure(audioConfig);
            const totalAudioSamples = Math.round(duration * audioSampleRate);
            let ch0: Float32Array | null = null;
            let ch1: Float32Array | null = null;

            if (wantsAudio) {
              const rawAudioKey = `${project.audio.customAudioUrl || project.audio.ambientTrack}_${duration}_${
                project.audio.volume ?? 0.7
              }_${project.audio.loop ?? true}`;
              const cachedRendered = renderedAudioCache.get(rawAudioKey);
              if (cachedRendered) {
                ch0 = cachedRendered.ch0;
                ch1 = cachedRendered.ch1;
              } else {
                try {
                  const offlineCtx = new OfflineAudioContext(
                    2,
                    totalAudioSamples,
                    audioSampleRate
                  );
                  let sourceBuffer: AudioBuffer | null = null;
                  if (cachedAudioArrayBuffer) {
                    sourceBuffer = await offlineCtx.decodeAudioData(
                      cachedAudioArrayBuffer.slice(0)
                    );
                  } else if (
                    project.audio.ambientTrack &&
                    project.audio.ambientTrack !== 'none'
                  ) {
                    sourceBuffer = await createLoopAudioBuffer(
                      offlineCtx,
                      project.audio.ambientTrack,
                      duration
                    );
                  }

                  if (sourceBuffer) {
                    const src = offlineCtx.createBufferSource();
                    src.buffer = sourceBuffer;
                    src.loop = project.audio.loop ?? true;
                    const gain = offlineCtx.createGain();
                    gain.gain.value = project.audio.volume ?? 0.7;
                    src.connect(gain);
                    gain.connect(offlineCtx.destination);
                    src.start(0);
                    const renderedBuffer = await offlineCtx.startRendering();
                    ch0 = renderedBuffer.getChannelData(0);
                    ch1 =
                      renderedBuffer.numberOfChannels > 1
                        ? renderedBuffer.getChannelData(1)
                        : ch0;
                    setBoundedCache(renderedAudioCache, rawAudioKey, {
                      ch0,
                      ch1,
                    });
                  }
                } catch (decodeErr) {
                  console.warn(
                    'Could not decode audio track, rendering silent audio:',
                    decodeErr
                  );
                }
              }
            }

            const chunkFrames = 8192;
            const reusableSilence = new Float32Array(chunkFrames * 2);

            for (let offset = 0; offset < totalAudioSamples; offset += chunkFrames) {
              if (signal.aborted) {
                throw new Error('Rendering cancelled by user');
              }
              const count = Math.min(chunkFrames, totalAudioSamples - offset);
              let planar: Float32Array<ArrayBuffer>;
              if (ch0 && ch1) {
                planar = new Float32Array(count * 2);
                planar.set(ch0.subarray(offset, offset + count), 0);
                planar.set(ch1.subarray(offset, offset + count), count);
              } else {
                planar =
                  count === chunkFrames
                    ? reusableSilence
                    : new Float32Array(count * 2);
              }

              const audioData = new AudioData({
                format: 'f32-planar',
                sampleRate: audioSampleRate,
                numberOfFrames: count,
                numberOfChannels: 2,
                timestamp: Math.round((offset / audioSampleRate) * 1_000_000),
                data: planar,
              });
              aEnc.encode(audioData);
              audioData.close();
            }
            await aEnc.flush();
            if (capturedChunks.length > 0) {
              setBoundedCache(encodedAudioCache, audioCacheKey, capturedChunks);
            }
            return capturedChunks;
          } finally {
            try {
              if (aEnc.state !== 'closed') aEnc.close();
            } catch {
              // ignore
            }
          }
        })();

        encodedAudioPromiseCache.set(audioCacheKey, encodePromise);
        try {
          return await encodePromise;
        } finally {
          encodedAudioPromiseCache.delete(audioCacheKey);
        }
      };

      // Detect whether any visual layer animates frame-by-frame so completely static scenes reuse frame 0 canvas
      const hasVideoElement =
        optimizedBgMedia instanceof HTMLVideoElement ||
        Object.values(optimizedOverlays).some((el) => el instanceof HTMLVideoElement);
      const isTemplate2 = project.activeTemplate === 'template-2';
      const isPanelStatic = isTemplate2
        ? !(project.template2.panelTransform?.keyframes?.length) &&
          !(project.template2.brandingTransform?.keyframes?.length) &&
          !(project.template2.textTransform?.keyframes?.length)
        : !(project.panelTransform?.keyframes?.length) &&
          !(project.brandingTransform?.keyframes?.length) &&
          !(project.textTransform?.keyframes?.length);

      // =========================================================================
      // FASTEST PATH: Dedicated Off-Main-Thread Web Worker (True Multi-Core)
      // Pre-renders static panel with loaded fonts, transfers ImageBitmaps zero-copy,
      // runs OffscreenCanvas + Frame-Delta Deduplication + VideoEncoder off main thread.
      // =========================================================================
      const canUseWorkerFastPath =
        !hasVideoElement &&
        isPanelStatic &&
        typeof Worker !== 'undefined' &&
        typeof OffscreenCanvas !== 'undefined' &&
        typeof VideoEncoder !== 'undefined' &&
        typeof VideoFrame !== 'undefined' &&
        (optimizedBgMedia === null || optimizedBgMedia instanceof ImageBitmap) &&
        Object.values(optimizedOverlays).every((el) => el instanceof ImageBitmap);

      if (canUseWorkerFastPath) {
        let bitmapsTransferred = false;
        try {
          const [preRenderedPanelBitmap, sharedAudioChunks] = await Promise.all([
            renderStaticPanelBitmapForExport(project, resolvedLogoImg, width, height),
            ensureEncodedAudioChunks().catch(() => [] as SerializedAudioChunk[]),
          ]);

          if (signal.aborted) {
            preRenderedPanelBitmap?.close();
            throw new Error('Rendering cancelled by user');
          }

          if (preRenderedPanelBitmap) {
            const jobId = nextWorkerJobId++;
            const overlayBitmaps: Record<string, ImageBitmap> = {};
            const transferList: Transferable[] = [preRenderedPanelBitmap];

            let bgBmp: ImageBitmap | null = null;
            if (optimizedBgMedia instanceof ImageBitmap) {
              bgBmp = optimizedBgMedia;
              transferList.push(bgBmp);
              const idx = ownedBitmaps.indexOf(bgBmp);
              if (idx !== -1) ownedBitmaps.splice(idx, 1);
            }

            for (const [sid, el] of Object.entries(optimizedOverlays)) {
              if (el instanceof ImageBitmap) {
                overlayBitmaps[sid] = el;
                transferList.push(el);
                const idx = ownedBitmaps.indexOf(el);
                if (idx !== -1) ownedBitmaps.splice(idx, 1);
              }
            }

            // Copy AAC audio ArrayBuffers (~300KB for 30s) so shared encodedAudioCache stays intact
            const workerAudioChunks: SerializedAudioChunk[] = sharedAudioChunks.map((c) => {
              const cloned = c.data.slice(0);
              transferList.push(cloned);
              return {
                data: cloned,
                type: c.type,
                timestamp: c.timestamp,
                duration: c.duration,
                meta: c.meta,
              };
            });

            const claimedHardwareSlot = activeHardwareEncoders < MAX_CONCURRENT_HW_ENCODERS;
            if (claimedHardwareSlot) {
              activeHardwareEncoders++;
            }

            const workerResult = await new Promise<ExportResult>((resolve, reject) => {
              const worker = new Worker(
                new URL('./renderWorker.ts', import.meta.url),
                { type: 'module' }
              );
              let settled = false;
              let slotReleased = false;

              const releaseHwSlot = () => {
                if (claimedHardwareSlot && !slotReleased) {
                  slotReleased = true;
                  activeHardwareEncoders = Math.max(0, activeHardwareEncoders - 1);
                }
              };

              const cleanupWorker = () => {
                releaseHwSlot();
                signal.removeEventListener('abort', onAbort);
                try {
                  worker.terminate();
                } catch {
                  // ignore
                }
              };

              const onAbort = () => {
                if (settled) return;
                settled = true;
                cleanupWorker();
                reject(new Error('Rendering cancelled by user'));
              };

              if (signal.aborted) {
                onAbort();
                return;
              }
              signal.addEventListener('abort', onAbort);

              worker.onmessage = (ev: MessageEvent<RenderWorkerResponse>) => {
                const msg = ev.data;
                if (!msg || msg.jobId !== jobId) return;

                if (msg.type === 'progress') {
                  onProgress({
                    isRendering: true,
                    currentFrame: msg.currentFrame,
                    totalFrames: msg.totalFrames,
                    progressPercent: msg.progressPercent,
                    timeRemainingSec: msg.timeRemainingSec,
                  });
                } else if (msg.type === 'done') {
                  if (settled) return;
                  settled = true;
                  cleanupWorker();

                  const videoBlob = new Blob([msg.mp4Buffer], { type: 'video/mp4' });
                  const videoUrl = URL.createObjectURL(videoBlob);
                  const posterUrl = URL.createObjectURL(msg.posterBlob);

                  onProgress({
                    isRendering: true,
                    currentFrame: totalFrames,
                    totalFrames,
                    progressPercent: 100,
                    timeRemainingSec: 0,
                  });

                  resolve({
                    videoBlob,
                    videoUrl,
                    posterBlob: msg.posterBlob,
                    posterUrl,
                    mimeType: 'video/mp4',
                    durationSec: msg.durationSec,
                  });
                } else if (msg.type === 'error') {
                  if (settled) return;
                  settled = true;
                  cleanupWorker();
                  reject(new Error(msg.message));
                }
              };

              worker.onerror = (err) => {
                if (settled) return;
                settled = true;
                cleanupWorker();
                reject(new Error(err.message || 'Render worker failed'));
              };

              const req: RenderWorkerRequest = {
                type: 'render',
                jobId,
                project,
                width,
                height,
                fps,
                duration,
                bitrate,
                bgBitmap: bgBmp,
                overlayBitmaps,
                preRenderedPanelBitmap,
                logoBitmap: null,
                useAudioTrack: useAudioTrack && workerAudioChunks.length > 0,
                audioSampleRate,
                audioChunks: workerAudioChunks,
                preferSoftware: !claimedHardwareSlot,
              };
              bitmapsTransferred = true;
              worker.postMessage(req, transferList);
            });

            return workerResult;
          }
        } catch (workerErr) {
          if (signal.aborted) throw workerErr;
          const wMsg = workerErr instanceof Error ? workerErr.message : String(workerErr);
          if (wMsg.toLowerCase().includes('cancelled')) throw workerErr;
          console.warn('Worker render fallback to main thread:', wMsg);
          if (bitmapsTransferred) {
            // Re-create ImageBitmaps for main-thread fallback since transferList detached the originals
            const rebuilt = await buildOptimizedMedia();
            optimizedBgMedia = rebuilt.bg;
            optimizedOverlays = rebuilt.overlays;
          }
        }
      }

      // =========================================================================
      // PRIMARY MAIN-THREAD PATH (for <video> clips or animated panel keyframes)
      // WebCodecs + mp4-muxer with video-loop bitmap cache & frame deduplication
      // =========================================================================
      const renderWithWebCodecsMp4 = async (
        preferSoftware: boolean
      ): Promise<ExportResult> => {
        if (
          typeof VideoEncoder === 'undefined' ||
          typeof VideoFrame === 'undefined'
        ) {
          throw new Error('WebCodecs VideoEncoder unavailable');
        }

        const hwModes: HardwareAcceleration[] = preferSoftware
          ? ['prefer-software', 'no-preference']
          : ['prefer-hardware', 'no-preference'];

        let supportedVideoConfig: VideoEncoderConfig | null = null;

        outer: for (const hw of hwModes) {
          // Hardware GPUs natively accelerate Main/High; CPU OpenH264 encodes Baseline ~40% faster
          const codecsForHw =
            hw === 'prefer-hardware'
              ? ['avc1.4d002a', 'avc1.64002a', 'avc1.42002a', 'avc1.42001f']
              : ['avc1.42002a', 'avc1.4d002a', 'avc1.64002a', 'avc1.42001f'];
          for (const latency of ['realtime', undefined] as const) {
            for (const bMode of ['variable', undefined] as const) {
              for (const codec of codecsForHw) {
                const cfg: VideoEncoderConfig = {
                  codec,
                  width,
                  height,
                  bitrate,
                  framerate: fps,
                  hardwareAcceleration: hw,
                  ...(latency ? { latencyMode: latency } : {}),
                  ...(bMode ? { bitrateMode: bMode } : {}),
                };
                try {
                  const support = await VideoEncoder.isConfigSupported(cfg);
                  if (support.supported) {
                    supportedVideoConfig = cfg;
                    break outer;
                  }
                } catch {
                  // try next profile
                }
              }
            }
          }
        }

        if (!supportedVideoConfig) {
          throw new Error('No supported H.264 VideoEncoder config found');
        }

        const useOffscreen = typeof OffscreenCanvas !== 'undefined';
        const renderCanvas: HTMLCanvasElement | OffscreenCanvas = useOffscreen
          ? new OffscreenCanvas(width, height)
          : document.createElement('canvas');
        if (!useOffscreen) {
          renderCanvas.width = width;
          renderCanvas.height = height;
        }
        // Initialize opaque 2D context once to avoid alpha-channel readback overhead per VideoFrame
        renderCanvas.getContext('2d', { alpha: false });

        // Render frame 0 for poster image (seek any video layers in parallel) and prepare AAC audio chunks
        const seekFrame0: Promise<number>[] = [];
        if (optimizedBgMedia instanceof HTMLVideoElement) {
          seekFrame0.push(seekVideoFrame(optimizedBgMedia, 0, fps));
        }
        for (const el of Object.values(optimizedOverlays)) {
          if (el instanceof HTMLVideoElement) {
            seekFrame0.push(seekVideoFrame(el, 0, fps));
          }
        }
        const [, mainAudioChunks] = await Promise.all([
          seekFrame0.length > 0 ? Promise.all(seekFrame0) : Promise.resolve([]),
          useAudioTrack
            ? ensureEncodedAudioChunks().catch((audioErr) => {
                if (signal.aborted) throw audioErr;
                console.warn('Offline audio encode error:', audioErr);
                return [] as SerializedAudioChunk[];
              })
            : Promise.resolve([] as SerializedAudioChunk[]),
        ]);
        if (signal.aborted) {
          renderCanvas.width = 0;
          renderCanvas.height = 0;
          throw new Error('Rendering cancelled by user');
        }
        renderCanvasFrame(
          renderCanvas,
          project,
          optimizedBgMedia,
          0,
          resolvedLogoImg,
          optimizedOverlays,
          false
        );

        const posterBlob = await (async (): Promise<Blob> => {
          if (typeof OffscreenCanvas !== 'undefined' && renderCanvas instanceof OffscreenCanvas) {
            return renderCanvas.convertToBlob({ type: 'image/jpeg', quality: 0.78 });
          }
          return new Promise<Blob>((resolve) => {
            (renderCanvas as HTMLCanvasElement).toBlob(
              (b) => resolve(b || new Blob()),
              'image/jpeg',
              0.78
            );
          });
        })();
        const posterUrl = URL.createObjectURL(posterBlob);

        const hasAudioChunks = useAudioTrack && mainAudioChunks.length > 0;
        const target = new ArrayBufferTarget();
        const muxer = new Muxer({
          target,
          video: {
            codec: 'avc',
            width,
            height,
          },
          ...(hasAudioChunks
            ? {
                audio: {
                  codec: 'aac',
                  numberOfChannels: 2,
                  sampleRate: audioSampleRate,
                },
              }
            : {}),
          fastStart: 'in-memory',
          firstTimestampBehavior: 'offset',
        });

        let encoderFatalErr: Error | null = null;
        let dequeueResolver: (() => void) | null = null;

        const videoEncoder = new VideoEncoder({
          output: (chunk, meta) => {
            muxer.addVideoChunk(chunk, meta);
          },
          error: (err) => {
            encoderFatalErr =
              err instanceof Error ? err : new Error(String(err));
            if (dequeueResolver) {
              dequeueResolver();
              dequeueResolver = null;
            }
          },
        });
        videoEncoder.ondequeue = () => {
          if (dequeueResolver && videoEncoder.encodeQueueSize <= 28) {
            const fn = dequeueResolver;
            dequeueResolver = null;
            fn();
          }
        };
        videoEncoder.configure(supportedVideoConfig);

        const fastYield = createFastYield();
        const videoLoopBitmaps = new Map<string, ImageBitmap>();
        let cachedSourceFrame: VideoFrame | null = null;

        const cleanupWebCodecs = () => {
          dequeueResolver = null;
          fastYield.dispose();
          if (cachedSourceFrame) {
            try {
              cachedSourceFrame.close();
            } catch {
              // ignore
            }
            cachedSourceFrame = null;
          }
          videoLoopBitmaps.forEach((bmp) => {
            try {
              bmp.close();
            } catch {
              // ignore
            }
          });
          videoLoopBitmaps.clear();
          try {
            if (videoEncoder.state !== 'closed') videoEncoder.close();
          } catch {
            // ignore
          }
          renderCanvas.width = 0;
          renderCanvas.height = 0;
        };

        const resolveVideoFrameForTime = async (
          v: HTMLVideoElement,
          keyPrefix: string,
          timeSec: number,
          maxDim: number
        ): Promise<{ media: RenderableMedia; bucket: number }> => {
          const vDur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
          if (vDur <= 0) return { media: v, bucket: 0 };
          const loopedTime = timeSec % vDur;
          const bucket = Math.round(loopedTime * 15);
          const cacheKey = `${keyPrefix}_${bucket}`;
          const cachedBmp = videoLoopBitmaps.get(cacheKey);
          if (cachedBmp) {
            return { media: cachedBmp, bucket };
          }
          await seekVideoFrame(v, timeSec, fps);
          // Cache decoded video loop frames when video repeats across a longer timeline
          if (duration > vDur * 1.15 && videoLoopBitmaps.size < 140 && typeof createImageBitmap === 'function') {
            try {
              const vw = v.videoWidth || 720;
              const vh = v.videoHeight || 1280;
              const sc = vw > maxDim || vh > maxDim ? Math.min(maxDim / vw, maxDim / vh) : 1;
              const bmp = sc < 1
                ? await createImageBitmap(v, {
                    resizeWidth: Math.max(2, Math.round(vw * sc)),
                    resizeHeight: Math.max(2, Math.round(vh * sc)),
                    resizeQuality: 'medium',
                  })
                : await createImageBitmap(v);
              ephemeralVideoFrameSet.add(bmp);
              videoLoopBitmaps.set(cacheKey, bmp);
            } catch {
              // ignore bitmap capture fallback
            }
          }
          return { media: v, bucket };
        };

        try {
          if (hasAudioChunks) {
            for (let ci = 0; ci < mainAudioChunks.length; ci++) {
              const c = mainAudioChunks[ci];
              muxer.addAudioChunkRaw(
                new Uint8Array(c.data),
                c.type,
                c.timestamp,
                c.duration,
                c.meta
              );
            }
          }

          // Encode EVERY single frame f = 0 .. totalFrames - 1 deterministically at max throughput!
          const MAX_ENCODE_QUEUE = 40;
          const keyFrameInterval = Math.max(24, fps * 5);
          const renderStartMs = performance.now();
          let lastYieldMs = renderStartMs;
          let lastProgressMs = 0;
          let lastProgressPct = -1;
          let prevVisualSig = '';

          const videoOverlayEntries = Object.entries(optimizedOverlays).filter(
            (pair): pair is [string, HTMLVideoElement] => pair[1] instanceof HTMLVideoElement
          );
          const bgVideo =
            optimizedBgMedia instanceof HTMLVideoElement ? optimizedBgMedia : null;

          for (let f = 0; f < totalFrames; f++) {
            if (signal.aborted) {
              throw new Error('Rendering cancelled by user');
            }
            if (encoderFatalErr) {
              throw encoderFatalErr;
            }

            while (videoEncoder.encodeQueueSize > MAX_ENCODE_QUEUE) {
              await new Promise<void>((resolve) => {
                const done = () => {
                  window.clearTimeout(timer);
                  resolve();
                };
                const timer = window.setTimeout(() => {
                  if (dequeueResolver === done) dequeueResolver = null;
                  resolve();
                }, 8);
                dequeueResolver = done;
              });
              if (signal.aborted) {
                throw new Error('Rendering cancelled by user');
              }
              if (encoderFatalErr) {
                throw encoderFatalErr;
              }
            }

            const timeSec = f / fps;
            const normalizedTime =
              totalFrames > 1 ? Math.min(1.0, f / (totalFrames - 1)) : 0;

            let frameBgMedia: RenderableMedia | null = optimizedBgMedia;
            let frameOverlays: Record<string, RenderableMedia> = optimizedOverlays;
            let bgBucketSig = '';
            let slotBucketSigs = '';

            if (f > 0 && (bgVideo || videoOverlayEntries.length > 0)) {
              const bgTask = bgVideo
                ? resolveVideoFrameForTime(bgVideo, 'bg', timeSec, maxBgDim)
                : null;
              const slotTasks = videoOverlayEntries.map(([sid, vid]) =>
                resolveVideoFrameForTime(vid, `s_${sid}`, timeSec, maxOverlayDim).then(
                  (res) => [sid, res] as const
                )
              );

              const [bgRes, slotResults] = await Promise.all([
                bgTask,
                Promise.all(slotTasks),
              ]);
              if (bgRes) {
                frameBgMedia = bgRes.media;
                bgBucketSig = String(bgRes.bucket);
              }
              if (slotResults.length > 0) {
                frameOverlays = { ...optimizedOverlays };
                for (const [sid, res] of slotResults) {
                  frameOverlays[sid] = res.media;
                  slotBucketSigs += `${sid}=${res.bucket};`;
                }
              }
            }

            const visualSig = computeFrameVisualSignature(
              project,
              timeSec,
              normalizedTime,
              bgBucketSig,
              slotBucketSigs
            );

            const timestampUs = Math.round((f * 1_000_000) / fps);
            const nextTimestampUs = Math.round(((f + 1) * 1_000_000) / fps);
            const frameDurUs = Math.max(1, nextTimestampUs - timestampUs);

            if (cachedSourceFrame && f > 0 && visualSig === prevVisualSig) {
              // Zero-copy clone: skips canvas redraw and GPU-to-CPU pixel readback!
              const clonedFrame = new VideoFrame(cachedSourceFrame, {
                timestamp: timestampUs,
                duration: frameDurUs,
              });
              videoEncoder.encode(clonedFrame, {
                keyFrame: f === 0 || f % keyFrameInterval === 0,
              });
              clonedFrame.close();
            } else {
              if (f > 0) {
                renderCanvasFrame(
                  renderCanvas,
                  project,
                  frameBgMedia,
                  normalizedTime,
                  resolvedLogoImg,
                  frameOverlays,
                  false
                );
              }
              prevVisualSig = visualSig;
              if (cachedSourceFrame) {
                cachedSourceFrame.close();
              }
              cachedSourceFrame = new VideoFrame(renderCanvas, {
                timestamp: timestampUs,
                duration: frameDurUs,
              });
              const encodeFrame = new VideoFrame(cachedSourceFrame, {
                timestamp: timestampUs,
                duration: frameDurUs,
              });
              videoEncoder.encode(encodeFrame, {
                keyFrame: f === 0 || f % keyFrameInterval === 0,
              });
              encodeFrame.close();
            }

            const now = performance.now();
            const pct = Math.min(99, Math.round(((f + 1) / totalFrames) * 98));
            if (
              (pct !== lastProgressPct && now - lastProgressMs >= 100) ||
              f === 0 ||
              f === totalFrames - 1
            ) {
              lastProgressPct = pct;
              lastProgressMs = now;
              const elapsedSec = Math.max(0.05, (now - renderStartMs) / 1000);
              const rate = (f + 1) / elapsedSec;
              const remainingSec = Math.max(
                0,
                Math.ceil((totalFrames - (f + 1)) / Math.max(1, rate))
              );
              onProgress({
                isRendering: true,
                currentFrame: f + 1,
                totalFrames,
                progressPercent: pct,
                timeRemainingSec: remainingSec,
              });
            }

            // Non-throttled MessageChannel yield (~12Hz) prevents background-tab 1000ms timer clamps
            if (now - lastYieldMs >= 80) {
              await fastYield.yieldNow();
              lastYieldMs = performance.now();
            }
          }

          if (cachedSourceFrame) {
            cachedSourceFrame.close();
            cachedSourceFrame = null;
          }

          await videoEncoder.flush();
          if (encoderFatalErr) {
            throw encoderFatalErr;
          }

          muxer.finalize();
          cleanupWebCodecs();

          const videoBlob = new Blob([target.buffer], { type: 'video/mp4' });
          if (videoBlob.size < 4096) {
            throw new Error(`Muxed MP4 was unexpectedly small (${videoBlob.size} bytes)`);
          }

          onProgress({
            isRendering: true,
            currentFrame: totalFrames,
            totalFrames,
            progressPercent: 100,
            timeRemainingSec: 0,
          });

          const videoUrl = URL.createObjectURL(videoBlob);
          return {
            videoBlob,
            videoUrl,
            posterBlob,
            posterUrl,
            mimeType: 'video/mp4',
            durationSec: duration,
          };
        } catch (err) {
          cleanupWebCodecs();
          try {
            URL.revokeObjectURL(posterUrl);
          } catch {
            // ignore
          }
          throw err;
        }
      };

      // Try WebCodecs MP4 (hardware/default first when slots free, then prefer-software mode)
      const useHardwareMain = activeHardwareEncoders < MAX_CONCURRENT_HW_ENCODERS;
      if (useHardwareMain) {
        activeHardwareEncoders++;
        let hwReleased = false;
        const releaseMainHw = () => {
          if (!hwReleased) {
            hwReleased = true;
            activeHardwareEncoders = Math.max(0, activeHardwareEncoders - 1);
          }
        };
        try {
          return await renderWithWebCodecsMp4(false);
        } catch (errDefault) {
          releaseMainHw();
          if (signal.aborted) throw errDefault;
          const msg = errDefault instanceof Error ? errDefault.message : String(errDefault);
          if (msg.toLowerCase().includes('cancelled')) throw errDefault;

          console.warn('WebCodecs default attempt failed, trying software mode:', msg);
          try {
            await new Promise((r) => window.setTimeout(r, 60));
            return await renderWithWebCodecsMp4(true);
          } catch (errSoft) {
            if (signal.aborted) throw errSoft;
            const softMsg = errSoft instanceof Error ? errSoft.message : String(errSoft);
            if (softMsg.toLowerCase().includes('cancelled')) throw errSoft;
            console.warn('WebCodecs unavailable, falling back to MediaRecorder WebM:', softMsg);
          }
        } finally {
          releaseMainHw();
        }
      } else {
        try {
          return await renderWithWebCodecsMp4(true);
        } catch (errSoft) {
          if (signal.aborted) throw errSoft;
          const softMsg = errSoft instanceof Error ? errSoft.message : String(errSoft);
          if (softMsg.toLowerCase().includes('cancelled')) throw errSoft;
          console.warn('WebCodecs software unavailable, falling back to MediaRecorder WebM:', softMsg);
        }
      }

      // =========================================================================
      // FALLBACK PATH: Hardened MediaRecorder (WebM VP8) with Silent Audio Clock
      // Never uses Chrome's buggy MediaRecorder MP4 muxer; anchors duration with
      // continuous 48kHz audio clock so 16s never collapses to 3s.
      // =========================================================================
      const renderCanvas = document.createElement('canvas');
      renderCanvas.width = width;
      renderCanvas.height = height;

      renderCanvasFrame(
        renderCanvas,
        project,
        resolvedBgMedia,
        0,
        resolvedLogoImg,
        resolvedOverlays,
        false
      );

      const posterBlob = await new Promise<Blob>((resolve) => {
        renderCanvas.toBlob((b) => resolve(b || new Blob()), 'image/png');
      });
      const posterUrl = URL.createObjectURL(posterBlob);

      const stream = renderCanvas.captureStream(fps);
      const targetDurationMs = duration * 1000;
      const totalFramesFallback = Math.round(duration * fps);

      let audioCtx: AudioContext | null = null;
      let audioSourceNode: AudioBufferSourceNode | null = null;
      let silentConstNode: ConstantSourceNode | null = null;
      let gainNode: GainNode | null = null;

      try {
        const AudioContextClass =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext })
            .webkitAudioContext;
        audioCtx = new AudioContextClass();
        if (audioCtx.state === 'suspended') {
          await audioCtx.resume();
        }
        const dest = audioCtx.createMediaStreamDestination();

        const wantsAudio =
          project.audio.enabled &&
          (!!cachedAudioArrayBuffer ||
            (!!project.audio.ambientTrack && project.audio.ambientTrack !== 'none'));

        let audioBuffer: AudioBuffer | null = null;
        if (wantsAudio) {
          if (cachedAudioArrayBuffer) {
            audioBuffer = await new Promise<AudioBuffer>((resolve, reject) => {
              audioCtx!.decodeAudioData(
                cachedAudioArrayBuffer!.slice(0),
                resolve,
                reject
              );
            });
          } else if (
            project.audio.ambientTrack &&
            project.audio.ambientTrack !== 'none'
          ) {
            audioBuffer = await createLoopAudioBuffer(
              audioCtx,
              project.audio.ambientTrack,
              duration
            );
          }
        }

        if (audioBuffer) {
          audioSourceNode = audioCtx.createBufferSource();
          audioSourceNode.buffer = audioBuffer;
          audioSourceNode.loop = project.audio.loop ?? true;
          gainNode = audioCtx.createGain();
          gainNode.gain.value = project.audio.volume ?? 0.7;
          audioSourceNode.connect(gainNode);
          gainNode.connect(dest);
        } else {
          // Continuous silent 48kHz audio anchor prevents MediaRecorder from collapsing video duration
          silentConstNode = audioCtx.createConstantSource();
          silentConstNode.offset.value = 0;
          gainNode = audioCtx.createGain();
          gainNode.gain.value = 0;
          silentConstNode.connect(gainNode);
          gainNode.connect(dest);
        }

        dest.stream.getAudioTracks().forEach((track) => {
          stream.addTrack(track);
        });
      } catch (err) {
        console.warn('Fallback audio setup warning:', err);
      }

      const hasAudioTrack = stream.getAudioTracks().length > 0;
      const webmCandidates = hasAudioTrack
        ? ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm']
        : ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm'];

      let selectedMimeType = '';
      if (
        typeof MediaRecorder !== 'undefined' &&
        typeof MediaRecorder.isTypeSupported === 'function'
      ) {
        for (const mime of webmCandidates) {
          if (MediaRecorder.isTypeSupported(mime)) {
            selectedMimeType = mime;
            break;
          }
        }
      }

      const recordedChunks: Blob[] = [];
      let mediaRecorder: MediaRecorder;
      try {
        mediaRecorder = selectedMimeType
          ? new MediaRecorder(stream, {
              mimeType: selectedMimeType,
              videoBitsPerSecond: bitrate,
            })
          : new MediaRecorder(stream, { videoBitsPerSecond: bitrate });
      } catch {
        mediaRecorder = new MediaRecorder(stream);
      }
      if (!selectedMimeType) {
        selectedMimeType = mediaRecorder.mimeType || 'video/webm';
      }

      mediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          recordedChunks.push(e.data);
        }
      };

      // Unthrottled Web Worker timer so background tabs still tick at 30fps
      let workerUrl: string | null = null;
      let timerWorker: Worker | null = null;
      try {
        const workerBlob = new Blob(
          [
            `let id=null;onmessage=(e)=>{if(e.data==='start'){if(id)clearInterval(id);id=setInterval(()=>postMessage('tick'),${Math.round(
              1000 / fps
            )});}else if(e.data==='stop'){if(id)clearInterval(id);id=null;}};`,
          ],
          { type: 'application/javascript' }
        );
        workerUrl = URL.createObjectURL(workerBlob);
        timerWorker = new Worker(workerUrl);
      } catch {
        // fallback to rAF / setTimeout
      }

      const releaseFallbackResources = async () => {
        if (timerWorker) {
          try {
            timerWorker.postMessage('stop');
            timerWorker.terminate();
          } catch {
            // ignore
          }
          timerWorker = null;
        }
        if (workerUrl) {
          try {
            URL.revokeObjectURL(workerUrl);
          } catch {
            // ignore
          }
          workerUrl = null;
        }
        if (audioSourceNode) {
          try {
            audioSourceNode.stop();
            audioSourceNode.disconnect();
          } catch {
            // ignore
          }
          audioSourceNode = null;
        }
        if (silentConstNode) {
          try {
            silentConstNode.stop();
            silentConstNode.disconnect();
          } catch {
            // ignore
          }
          silentConstNode = null;
        }
        if (gainNode) {
          try {
            gainNode.disconnect();
          } catch {
            // ignore
          }
          gainNode = null;
        }
        if (audioCtx) {
          const ctx = audioCtx;
          audioCtx = null;
          try {
            await Promise.race([
              ctx.close(),
              new Promise<void>((r) => window.setTimeout(r, 300)),
            ]);
          } catch {
            // ignore
          }
        }
        stream.getTracks().forEach((track) => {
          try {
            track.stop();
            stream.removeTrack(track);
          } catch {
            // ignore
          }
        });
        renderCanvas.width = 0;
        renderCanvas.height = 0;
      };

      if (resolvedBgMedia instanceof HTMLVideoElement) {
        await prepareVideoForExport(resolvedBgMedia, true);
      }
      for (const el of Object.values(resolvedOverlays)) {
        if (el instanceof HTMLVideoElement) {
          await prepareVideoForExport(el, true);
        }
      }

      return new Promise<ExportResult>((resolve, reject) => {
        const startTime = performance.now();
        let animId: number | null = null;
        let stopDelayId: number | null = null;
        let onStopWatchdogId: number | null = null;
        let isStopping = false;
        let isSettled = false;

        const clearAllTimers = () => {
          if (animId !== null) cancelAnimationFrame(animId);
          if (stopDelayId !== null) window.clearTimeout(stopDelayId);
          if (onStopWatchdogId !== null) window.clearTimeout(onStopWatchdogId);
          window.clearTimeout(safetyTimeout);
        };

        const finishWithChunks = async () => {
          if (isSettled) return;
          isSettled = true;
          clearAllTimers();
          await releaseFallbackResources();

          const videoBlob = new Blob(recordedChunks, { type: selectedMimeType });
          if (videoBlob.size < 2048) {
            try {
              URL.revokeObjectURL(posterUrl);
            } catch {
              // ignore
            }
            reject(new Error(`Recorded output was empty (${videoBlob.size} bytes).`));
            return;
          }

          const videoUrl = URL.createObjectURL(videoBlob);
          resolve({
            videoBlob,
            videoUrl,
            posterBlob,
            posterUrl,
            mimeType: selectedMimeType,
            durationSec: duration,
          });
        };

        const triggerStop = () => {
          if (isStopping || isSettled) return;
          isStopping = true;
          if (animId !== null) {
            cancelAnimationFrame(animId);
            animId = null;
          }
          if (timerWorker) {
            try {
              timerWorker.postMessage('stop');
            } catch {
              // ignore
            }
          }
          try {
            if (mediaRecorder.state === 'recording') {
              try {
                mediaRecorder.requestData();
              } catch {
                // ignore
              }
              mediaRecorder.stop();
              onStopWatchdogId = window.setTimeout(() => {
                void finishWithChunks();
              }, 3500);
            } else {
              void finishWithChunks();
            }
          } catch {
            void finishWithChunks();
          }
        };

        const safetyTimeout = window.setTimeout(() => {
          triggerStop();
        }, targetDurationMs + 1500);

        mediaRecorder.onstop = () => {
          void finishWithChunks();
        };

        mediaRecorder.onerror = async (e) => {
          if (isSettled) return;
          isSettled = true;
          clearAllTimers();
          await releaseFallbackResources();
          try {
            URL.revokeObjectURL(posterUrl);
          } catch {
            // ignore
          }
          reject(new Error(`Recording failed: ${String(e)}`));
        };

        mediaRecorder.start(250);
        if (audioSourceNode) {
          try {
            audioSourceNode.start(0);
          } catch {
            // ignore
          }
        }
        if (silentConstNode) {
          try {
            silentConstNode.start(0);
          } catch {
            // ignore
          }
        }

        const tick = () => {
          if (signal.aborted) {
            if (!isSettled) {
              isSettled = true;
              clearAllTimers();
              try {
                if (mediaRecorder.state !== 'inactive') mediaRecorder.stop();
              } catch {
                // ignore
              }
              void releaseFallbackResources().finally(() => {
                try {
                  URL.revokeObjectURL(posterUrl);
                } catch {
                  // ignore
                }
                reject(new Error('Rendering cancelled by user'));
              });
            }
            return;
          }

          if (isStopping || isSettled) return;

          const now = performance.now();
          const elapsedMs = now - startTime;

          if (elapsedMs >= targetDurationMs) {
            renderCanvasFrame(
              renderCanvas,
              project,
              resolvedBgMedia,
              1.0,
              resolvedLogoImg,
              resolvedOverlays,
              false
            );
            onProgress({
              isRendering: true,
              currentFrame: totalFramesFallback,
              totalFrames: totalFramesFallback,
              progressPercent: 100,
              timeRemainingSec: 0,
            });
            stopDelayId = window.setTimeout(() => {
              triggerStop();
            }, 55);
            return;
          }

          if (resolvedBgMedia instanceof HTMLVideoElement && resolvedBgMedia.paused) {
            resolvedBgMedia.play().catch(() => {});
          }

          const normalizedTime = Math.min(1.0, elapsedMs / targetDurationMs);
          renderCanvasFrame(
            renderCanvas,
            project,
            resolvedBgMedia,
            normalizedTime,
            resolvedLogoImg,
            resolvedOverlays,
            false
          );

          const currentFrame = Math.min(
            totalFramesFallback,
            Math.round((elapsedMs / targetDurationMs) * totalFramesFallback)
          );
          const progressPercent = Math.min(
            99,
            Math.round((elapsedMs / targetDurationMs) * 100)
          );
          const timeRemainingSec = Math.max(
            0,
            Math.ceil((targetDurationMs - elapsedMs) / 1000)
          );

          onProgress({
            isRendering: true,
            currentFrame,
            totalFrames: totalFramesFallback,
            progressPercent,
            timeRemainingSec,
          });

          if (!timerWorker) {
            animId = requestAnimationFrame(tick);
          }
        };

        if (timerWorker) {
          timerWorker.onmessage = tick;
          timerWorker.postMessage('start');
        } else {
          animId = requestAnimationFrame(tick);
        }
      });
    } finally {
      cleanupOwnedVideos();
    }
  }
}
