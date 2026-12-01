import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import { VideoProject, RenderProgress } from '../types';
import { renderCanvasFrame, RenderableMedia } from './canvasRenderer';
import { createLoopAudioBuffer } from './audioGenerator';

export interface ExportResult {
  videoBlob: Blob;
  videoUrl: string;
  posterBlob: Blob;
  posterUrl: string;
  mimeType: string;
  durationSec: number;
}

const fetchedAudioCache = new Map<string, ArrayBuffer>();
const renderedAudioCache = new Map<
  string,
  { ch0: Float32Array; ch1: Float32Array }
>();

function setBoundedCache<T>(map: Map<string, T>, key: string, val: T, max = 4) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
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

    const prepareVideoForExport = async (v: HTMLVideoElement) => {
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
      try {
        await v.play();
      } catch {
        // ignore autoplay restrictions
      }
    };

    const seekVideoFrame = async (v: HTMLVideoElement, timeSec: number) => {
      if (!Number.isFinite(v.duration) || v.duration <= 0) return;
      v.pause();
      const target = Math.max(0, Math.min(v.duration - 0.02, timeSec % v.duration));
      if (Math.abs(v.currentTime - target) < 0.015 && v.readyState >= 2) return;
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(() => {
          v.removeEventListener('seeked', onSeeked);
          resolve();
        }, 350);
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
      // 1. Load background media
      let resolvedBgMedia = img;
      if (!resolvedBgMedia && project.mediaUrl) {
        const isRemoteBg =
          project.mediaUrl.startsWith('http://') ||
          project.mediaUrl.startsWith('https://');
        if (project.mediaType === 'video') {
          resolvedBgMedia = await new Promise<HTMLVideoElement | null>((resolve) => {
            const v = document.createElement('video');
            const timer = window.setTimeout(
              () => resolve(v.readyState >= 2 ? v : null),
              6000
            );
            if (isRemoteBg) v.crossOrigin = 'anonymous';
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
            v.src = project.mediaUrl;
            v.load();
          });
          if (resolvedBgMedia instanceof HTMLVideoElement) {
            ownedVideos.push(resolvedBgMedia);
          }
        } else {
          resolvedBgMedia = await new Promise<HTMLImageElement | null>((resolve) => {
            const bImg = new Image();
            const timer = window.setTimeout(
              () => resolve(bImg.naturalWidth > 0 ? bImg : null),
              6000
            );
            if (isRemoteBg) bImg.crossOrigin = 'anonymous';
            bImg.onload = () => {
              window.clearTimeout(timer);
              resolve(bImg);
            };
            bImg.onerror = () => {
              window.clearTimeout(timer);
              resolve(null);
            };
            bImg.src = project.mediaUrl;
          });
        }
      }

      if (resolvedBgMedia instanceof HTMLVideoElement) {
        await prepareVideoForExport(resolvedBgMedia);
      } else if (
        resolvedBgMedia instanceof HTMLImageElement &&
        !resolvedBgMedia.complete
      ) {
        const bgImgEl = resolvedBgMedia;
        await new Promise<void>((resolve) => {
          const timer = window.setTimeout(resolve, 4000);
          bgImgEl.onload = () => {
            window.clearTimeout(timer);
            resolve();
          };
          bgImgEl.onerror = () => {
            window.clearTimeout(timer);
            resolve();
          };
        });
      }

      // 2. Load sequence slot media
      const resolvedOverlays: Record<string, HTMLImageElement | HTMLVideoElement> = {};
      for (const slot of project.imageSequence || []) {
        if (!slot.url || !slot.visible) continue;

        let el: HTMLImageElement | HTMLVideoElement | null =
          overlayElements[slot.id] || null;

        if (!el) {
          const isRemoteSlot =
            slot.url.startsWith('http://') || slot.url.startsWith('https://');
          if (slot.type === 'video') {
            el = await new Promise<HTMLVideoElement | null>((resolve) => {
              const v = document.createElement('video');
              const timer = window.setTimeout(
                () => resolve(v.readyState >= 2 ? v : null),
                6000
              );
              if (isRemoteSlot) v.crossOrigin = 'anonymous';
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
              v.src = slot.url;
              v.load();
            });
            if (el instanceof HTMLVideoElement) {
              ownedVideos.push(el);
            }
          } else {
            el = await new Promise<HTMLImageElement | null>((resolve) => {
              const oImg = new Image();
              const timer = window.setTimeout(
                () => resolve(oImg.naturalWidth > 0 ? oImg : null),
                6000
              );
              if (isRemoteSlot) oImg.crossOrigin = 'anonymous';
              oImg.onload = async () => {
                window.clearTimeout(timer);
                try {
                  if (typeof oImg.decode === 'function') {
                    await oImg.decode();
                  }
                } catch {
                  // ignore decode fallback
                }
                resolve(oImg);
              };
              oImg.onerror = () => {
                window.clearTimeout(timer);
                resolve(null);
              };
              oImg.src = slot.url;
            });
          }
        } else if (el instanceof HTMLImageElement && !el.complete) {
          const imgEl = el;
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
        }

        if (el instanceof HTMLVideoElement) {
          await prepareVideoForExport(el);
        }

        if (el) {
          resolvedOverlays[slot.id] = el;
        }
      }

      const width = project.resolution === '1080p' ? 1080 : 720;
      const height = project.resolution === '1080p' ? 1920 : 1280;
      const fps = project.fps || 24;
      const duration = Math.max(2, Math.min(60, project.durationSeconds || 8.0));
      const totalFrames = Math.round(duration * fps);
      const bitrate = project.resolution === '1080p' ? 4_500_000 : 2_400_000;
      const maxImageDim = project.resolution === '1080p' ? 1620 : 1080;

      // Pre-decode & target-size static photos once into GPU-ready ImageBitmaps
      const optimizedBgMedia: RenderableMedia | null =
        resolvedBgMedia instanceof HTMLImageElement
          ? await optimizeStaticImage(resolvedBgMedia, maxImageDim)
          : resolvedBgMedia;

      const optimizedOverlays: Record<string, RenderableMedia> = {};
      for (const [slotId, el] of Object.entries(resolvedOverlays)) {
        optimizedOverlays[slotId] =
          el instanceof HTMLImageElement
            ? await optimizeStaticImage(el, maxImageDim)
            : el;
      }

      if (signal.aborted) {
        throw new Error('Rendering cancelled by user');
      }

      // Pre-fetch custom audio bytes once (cached across Bulk Maker batch renders)
      let cachedAudioArrayBuffer: ArrayBuffer | null = null;
      if (project.audio.enabled && project.audio.customAudioUrl) {
        const cachedBytes = fetchedAudioCache.get(project.audio.customAudioUrl);
        if (cachedBytes) {
          cachedAudioArrayBuffer = cachedBytes;
        } else {
          try {
            const resp = await fetch(project.audio.customAudioUrl);
            const buf = await resp.arrayBuffer();
            setBoundedCache(fetchedAudioCache, project.audio.customAudioUrl, buf);
            cachedAudioArrayBuffer = buf;
          } catch (err) {
            console.warn('Could not fetch custom audio:', err);
          }
        }
      }

      // Detect whether any visual layer animates frame-by-frame so completely static scenes reuse frame 0 canvas
      const visibleSeqSlots = (project.imageSequence || []).filter(
        (s) => s.visible && !!s.url
      );
      const hasVideoElement =
        optimizedBgMedia instanceof HTMLVideoElement ||
        Object.values(optimizedOverlays).some((el) => el instanceof HTMLVideoElement);
      const isTemplate2 = project.activeTemplate === 'template-2';
      const hasDynamicScene =
        hasVideoElement ||
        visibleSeqSlots.length > 1 ||
        visibleSeqSlots.some((s) => (s.keyframes?.length || 0) > 1) ||
        (isTemplate2
          ? (project.template2.lowerMedia.bgMotionType &&
              project.template2.lowerMedia.bgMotionType !== 'static') ||
            (project.template2.lowerMedia.bgTrack?.keyframes?.length || 0) > 1 ||
            (project.template2.panelTransform?.keyframes?.length || 0) > 1 ||
            (project.template2.brandingTransform?.keyframes?.length || 0) > 1 ||
            (project.template2.textTransform?.keyframes?.length || 0) > 1
          : (project.adjust.motionType && project.adjust.motionType !== 'static') ||
            (project.adjust.bgTrack?.keyframes?.length || 0) > 1 ||
            (project.panelTransform?.keyframes?.length || 0) > 1 ||
            (project.brandingTransform?.keyframes?.length || 0) > 1 ||
            (project.textTransform?.keyframes?.length || 0) > 1);

      // =========================================================================
      // PRIMARY PATH: WebCodecs (VideoEncoder + AudioEncoder) + mp4-muxer
      // Guarantees exact frame-accurate duration (e.g. 16.000s), zero drops,
      // background-tab safety, and fast YouTube-ready MP4.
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
          ? ['prefer-software']
          : ['prefer-hardware', 'no-preference'];

        let supportedVideoConfig: VideoEncoderConfig | null = null;

        outer: for (const hw of hwModes) {
          // Baseline (avc1.42002a) is ~40% faster in CPU OpenH264; Main (4d002a) / High (64002a) run fast on HW
          const codecsForHw =
            hw === 'prefer-hardware'
              ? ['avc1.4d002a', 'avc1.42002a', 'avc1.64002a', 'avc1.42001f']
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

        // Check AAC AudioEncoder support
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

        const renderCanvas = document.createElement('canvas');
        renderCanvas.width = width;
        renderCanvas.height = height;
        // Initialize opaque 2D context once to avoid alpha-channel readback overhead per VideoFrame
        renderCanvas.getContext('2d', { alpha: false });

        // Render frame 0 for poster image
        if (optimizedBgMedia instanceof HTMLVideoElement) {
          await seekVideoFrame(optimizedBgMedia, 0);
        }
        for (const el of Object.values(optimizedOverlays)) {
          if (el instanceof HTMLVideoElement) {
            await seekVideoFrame(el, 0);
          }
        }
        renderCanvasFrame(
          renderCanvas,
          project,
          optimizedBgMedia,
          0,
          logoImg,
          optimizedOverlays,
          false
        );

        const posterBlob = await new Promise<Blob>((resolve) => {
          renderCanvas.toBlob((b) => resolve(b || new Blob()), 'image/jpeg', 0.82);
        });
        const posterUrl = URL.createObjectURL(posterBlob);

        const target = new ArrayBufferTarget();
        const muxer = new Muxer({
          target,
          video: {
            codec: 'avc',
            width,
            height,
          },
          ...(useAudioTrack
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
          if (dequeueResolver && videoEncoder.encodeQueueSize <= 10) {
            const fn = dequeueResolver;
            dequeueResolver = null;
            fn();
          }
        };
        videoEncoder.configure(supportedVideoConfig);

        let audioEncoder: AudioEncoder | null = null;
        if (useAudioTrack) {
          audioEncoder = new AudioEncoder({
            output: (chunk, meta) => {
              muxer.addAudioChunk(chunk, meta);
            },
            error: (err) => {
              console.warn('AudioEncoder warning:', err);
            },
          });
          audioEncoder.configure(audioConfig);
        }

        const cleanupWebCodecs = () => {
          dequeueResolver = null;
          try {
            if (videoEncoder.state !== 'closed') videoEncoder.close();
          } catch {
            // ignore
          }
          if (audioEncoder) {
            try {
              if (audioEncoder.state !== 'closed') audioEncoder.close();
            } catch {
              // ignore
            }
          }
          renderCanvas.width = 0;
          renderCanvas.height = 0;
        };

        try {
          // Encode exact duration-matched audio track (music or silent track) first in fast 8192-sample batches
          if (audioEncoder) {
            try {
              const totalAudioSamples = Math.round(duration * audioSampleRate);
              const wantsAudio =
                project.audio.enabled &&
                (!!cachedAudioArrayBuffer ||
                  (!!project.audio.ambientTrack &&
                    project.audio.ambientTrack !== 'none'));

              let ch0: Float32Array | null = null;
              let ch1: Float32Array | null = null;

              if (wantsAudio) {
                const audioCacheKey = `${project.audio.customAudioUrl || project.audio.ambientTrack}_${duration}_${project.audio.volume ?? 0.7}_${project.audio.loop ?? true}`;
                const cachedRendered = renderedAudioCache.get(audioCacheKey);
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
                      setBoundedCache(renderedAudioCache, audioCacheKey, {
                        ch0,
                        ch1,
                      });
                    }
                  } catch (decodeErr) {
                    console.warn('Could not decode audio track, rendering silent audio:', decodeErr);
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
                audioEncoder.encode(audioData);
                audioData.close();

                if (audioEncoder.encodeQueueSize > 32) {
                  await new Promise((r) => window.setTimeout(r, 2));
                }
              }
              await audioEncoder.flush();
            } catch (audioErr) {
              if (signal.aborted) throw audioErr;
              console.warn('Offline audio encode error:', audioErr);
            }
          }

          // Encode EVERY single frame f = 0 .. totalFrames - 1 deterministically at max throughput!
          const MAX_ENCODE_QUEUE = 24;
          const keyFrameInterval = Math.max(24, fps * 5);
          const renderStartMs = performance.now();
          let lastYieldMs = renderStartMs;
          let lastProgressMs = 0;
          let lastProgressPct = -1;

          // For completely static slides, grab ONE VideoFrame from canvas and clone timestamps zero-copy
          const staticTemplateFrame = !hasDynamicScene
            ? new VideoFrame(renderCanvas, { timestamp: 0 })
            : null;

          try {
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
                  }, 10);
                  dequeueResolver = done;
                });
                if (signal.aborted) {
                  throw new Error('Rendering cancelled by user');
                }
                if (encoderFatalErr) {
                  throw encoderFatalErr;
                }
              }

              if (f > 0 && hasDynamicScene) {
                const timeSec = f / fps;
                const normalizedTime =
                  totalFrames > 1 ? Math.min(1.0, f / (totalFrames - 1)) : 0;

                if (optimizedBgMedia instanceof HTMLVideoElement) {
                  await seekVideoFrame(optimizedBgMedia, timeSec);
                }
                for (const el of Object.values(optimizedOverlays)) {
                  if (el instanceof HTMLVideoElement) {
                    await seekVideoFrame(el, timeSec);
                  }
                }

                renderCanvasFrame(
                  renderCanvas,
                  project,
                  optimizedBgMedia,
                  normalizedTime,
                  logoImg,
                  optimizedOverlays,
                  false
                );
              }

              const timestampUs = Math.round((f * 1_000_000) / fps);
              const nextTimestampUs = Math.round(((f + 1) * 1_000_000) / fps);
              const frameDurUs = Math.max(1, nextTimestampUs - timestampUs);
              const frame = staticTemplateFrame
                ? new VideoFrame(staticTemplateFrame, {
                    timestamp: timestampUs,
                    duration: frameDurUs,
                  })
                : new VideoFrame(renderCanvas, {
                    timestamp: timestampUs,
                    duration: frameDurUs,
                  });

              videoEncoder.encode(frame, {
                keyFrame: f === 0 || f % keyFrameInterval === 0,
              });
              frame.close();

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

              // Wall-clock gated yield (~20Hz) avoids Chrome's 4ms/frame setTimeout clamping overhead
              if (now - lastYieldMs >= 50) {
                await new Promise((r) => window.setTimeout(r, 0));
                lastYieldMs = performance.now();
              }
            }
          } finally {
            if (staticTemplateFrame) {
              try {
                staticTemplateFrame.close();
              } catch {
                // ignore
              }
            }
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

      // Try WebCodecs MP4 (hardware/default first, then prefer-software fallback if hardware slots are busy)
      try {
        return await renderWithWebCodecsMp4(false);
      } catch (errDefault) {
        if (signal.aborted) throw errDefault;
        const msg = errDefault instanceof Error ? errDefault.message : String(errDefault);
        if (msg.toLowerCase().includes('cancelled')) throw errDefault;

        console.warn('WebCodecs default attempt failed, trying software mode:', msg);
        try {
          await new Promise((r) => window.setTimeout(r, 150));
          return await renderWithWebCodecsMp4(true);
        } catch (errSoft) {
          if (signal.aborted) throw errSoft;
          const softMsg = errSoft instanceof Error ? errSoft.message : String(errSoft);
          if (softMsg.toLowerCase().includes('cancelled')) throw errSoft;
          console.warn('WebCodecs unavailable, falling back to MediaRecorder WebM:', softMsg);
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
        logoImg,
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
        await prepareVideoForExport(resolvedBgMedia);
      }
      for (const el of Object.values(resolvedOverlays)) {
        if (el instanceof HTMLVideoElement) {
          await prepareVideoForExport(el);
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
              logoImg,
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
            logoImg,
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
