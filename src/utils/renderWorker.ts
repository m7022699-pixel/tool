/// <reference lib="webworker" />
import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import { VideoProject } from '../types';
import {
  computeFrameVisualSignature,
  renderCanvasFrame,
  RenderableMedia,
} from './canvasRenderer';

export interface SerializedAudioChunk {
  data: ArrayBuffer;
  type: 'key' | 'delta';
  timestamp: number;
  duration: number;
  meta?: EncodedAudioChunkMetadata;
}

export interface RenderWorkerRequest {
  type: 'render';
  jobId: number;
  project: VideoProject;
  width: number;
  height: number;
  fps: number;
  duration: number;
  bitrate: number;
  bgBitmap: ImageBitmap | null;
  overlayBitmaps: Record<string, ImageBitmap>;
  preRenderedPanelBitmap: ImageBitmap | null;
  logoBitmap: ImageBitmap | null;
  useAudioTrack: boolean;
  audioSampleRate: number;
  audioChunks: SerializedAudioChunk[];
  preferSoftware?: boolean;
}

export type RenderWorkerResponse =
  | {
      type: 'progress';
      jobId: number;
      currentFrame: number;
      totalFrames: number;
      progressPercent: number;
      timeRemainingSec: number;
    }
  | {
      type: 'done';
      jobId: number;
      mp4Buffer: ArrayBuffer;
      posterBlob: Blob;
      durationSec: number;
    }
  | {
      type: 'error';
      jobId: number;
      message: string;
    };

async function selectSupportedVideoConfig(
  width: number,
  height: number,
  fps: number,
  bitrate: number,
  preferSoftware: boolean
): Promise<VideoEncoderConfig> {
  const hwModes: HardwareAcceleration[] = preferSoftware
    ? ['prefer-software', 'no-preference']
    : ['prefer-hardware', 'no-preference'];

  for (const hw of hwModes) {
    // Hardware GPUs natively accelerate Main/High/Baseline; CPU OpenH264 encodes Baseline ~40% faster
    const codecsForHw =
      hw === 'prefer-hardware'
        ? ['avc1.4d002a', 'avc1.64002a', 'avc1.42001f', 'avc1.42002a']
        : ['avc1.42001f', 'avc1.42002a', 'avc1.4d002a', 'avc1.64002a'];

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
              return cfg;
            }
          } catch {
            // try next profile
          }
        }
      }
    }
  }

  throw new Error('No supported H.264 VideoEncoder config found in worker');
}

async function runWorkerEncode(req: RenderWorkerRequest): Promise<void> {
  const {
    jobId,
    project,
    width,
    height,
    fps,
    duration,
    bitrate,
    bgBitmap,
    overlayBitmaps,
    preRenderedPanelBitmap,
    logoBitmap,
    useAudioTrack,
    audioSampleRate,
    audioChunks,
    preferSoftware = false,
  } = req;

  const totalFrames = Math.round(duration * fps);
  const renderCanvas = new OffscreenCanvas(width, height);
  renderCanvas.getContext('2d', { alpha: false });

  const overlayMap: Record<string, RenderableMedia> = overlayBitmaps;

  const disposeJobBitmaps = () => {
    try {
      bgBitmap?.close();
    } catch {
      // ignore
    }
    try {
      preRenderedPanelBitmap?.close();
    } catch {
      // ignore
    }
    try {
      logoBitmap?.close();
    } catch {
      // ignore
    }
    for (const bmp of Object.values(overlayBitmaps)) {
      try {
        bmp.close();
      } catch {
        // ignore
      }
    }
    renderCanvas.width = 0;
    renderCanvas.height = 0;
  };

  const encodeAttempt = async (useSoftware: boolean): Promise<ArrayBuffer> => {
    const supportedVideoConfig = await selectSupportedVideoConfig(
      width,
      height,
      fps,
      bitrate,
      useSoftware
    );

    const target = new ArrayBufferTarget();
    const muxer = new Muxer({
      target,
      video: {
        codec: 'avc',
        width,
        height,
      },
      ...(useAudioTrack && audioChunks.length > 0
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
    let attemptCachedFrame: VideoFrame | null = null;
    const attemptEncoder = new VideoEncoder({
      output: (chunk, meta) => {
        muxer.addVideoChunk(chunk, meta);
      },
      error: (err) => {
        encoderFatalErr = err instanceof Error ? err : new Error(String(err));
        if (dequeueResolver) {
          dequeueResolver();
          dequeueResolver = null;
        }
      },
    });
    const maxEncodeQueue = useSoftware ? 18 : 36;
    attemptEncoder.ondequeue = () => {
      if (dequeueResolver && attemptEncoder.encodeQueueSize <= Math.max(8, maxEncodeQueue - 10)) {
        const fn = dequeueResolver;
        dequeueResolver = null;
        fn();
      }
    };

    try {
      attemptEncoder.configure(supportedVideoConfig);

      // Replay pre-encoded AAC audio track in <1ms
      if (useAudioTrack && audioChunks.length > 0) {
        for (let i = 0; i < audioChunks.length; i++) {
          const c = audioChunks[i];
          muxer.addAudioChunkRaw(
            new Uint8Array(c.data),
            c.type,
            c.timestamp,
            c.duration,
            c.meta
          );
        }
      }

      const keyFrameInterval = Math.max(24, fps * 5);
      const renderStartMs = performance.now();
      let lastProgressMs = 0;
      let lastProgressPct = -1;
      let prevVisualSig = '';

      for (let f = 0; f < totalFrames; f++) {
        if (encoderFatalErr) {
          throw encoderFatalErr;
        }

        while (attemptEncoder.encodeQueueSize > maxEncodeQueue) {
          await new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(() => {
              if (dequeueResolver === done) dequeueResolver = null;
              resolve();
            }, 8);
            dequeueResolver = done;
          });
          if (encoderFatalErr) {
            throw encoderFatalErr;
          }
        }

        const timeSec = f / fps;
        const normalizedTime =
          totalFrames > 1 ? Math.min(1.0, f / (totalFrames - 1)) : 0;
        const visualSig = computeFrameVisualSignature(project, timeSec, normalizedTime);

        const timestampUs = Math.round((f * 1_000_000) / fps);
        const nextTimestampUs = Math.round(((f + 1) * 1_000_000) / fps);
        const frameDurUs = Math.max(1, nextTimestampUs - timestampUs);

        if (attemptCachedFrame && f > 0 && visualSig === prevVisualSig) {
          // Zero-copy clone: skips canvas redraw and GPU-to-CPU pixel readback completely!
          const clonedFrame = new VideoFrame(attemptCachedFrame, {
            timestamp: timestampUs,
            duration: frameDurUs,
          });
          attemptEncoder.encode(clonedFrame, {
            keyFrame: f === 0 || f % keyFrameInterval === 0,
          });
          clonedFrame.close();
        } else {
          if (f > 0) {
            renderCanvasFrame(
              renderCanvas,
              project,
              bgBitmap,
              normalizedTime,
              logoBitmap,
              overlayMap,
              false,
              preRenderedPanelBitmap
            );
          }
          prevVisualSig = visualSig;
          if (attemptCachedFrame) {
            attemptCachedFrame.close();
          }
          attemptCachedFrame = new VideoFrame(renderCanvas, {
            timestamp: timestampUs,
            duration: frameDurUs,
          });
          const encodeFrame = new VideoFrame(attemptCachedFrame, {
            timestamp: timestampUs,
            duration: frameDurUs,
          });
          attemptEncoder.encode(encodeFrame, {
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
          const msg: RenderWorkerResponse = {
            type: 'progress',
            jobId,
            currentFrame: f + 1,
            totalFrames,
            progressPercent: pct,
            timeRemainingSec: remainingSec,
          };
          self.postMessage(msg);
        }
      }

      if (attemptCachedFrame) {
        attemptCachedFrame.close();
        attemptCachedFrame = null;
      }

      await attemptEncoder.flush();
      if (encoderFatalErr) {
        throw encoderFatalErr;
      }

      muxer.finalize();
      const mp4Buffer = target.buffer;
      if (mp4Buffer.byteLength < 4096) {
        throw new Error(`Muxed MP4 was unexpectedly small (${mp4Buffer.byteLength} bytes)`);
      }
      return mp4Buffer;
    } finally {
      dequeueResolver = null;
      if (attemptCachedFrame) {
        try {
          attemptCachedFrame.close();
        } catch {
          // ignore
        }
      }
      try {
        if (attemptEncoder.state !== 'closed') attemptEncoder.close();
      } catch {
        // ignore
      }
    }
  };

  try {
    // Draw frame 0 once and extract lightweight JPEG poster
    renderCanvasFrame(
      renderCanvas,
      project,
      bgBitmap,
      0,
      logoBitmap,
      overlayMap,
      false,
      preRenderedPanelBitmap
    );

    const posterBlob = await renderCanvas.convertToBlob({
      type: 'image/jpeg',
      quality: 0.78,
    });

    let mp4Buffer: ArrayBuffer;
    try {
      mp4Buffer = await encodeAttempt(preferSoftware);
    } catch (hwErr) {
      if (preferSoftware) throw hwErr;
      // Seamless fallback to software OpenH264 inside worker when hardware encoder slots are saturated
      mp4Buffer = await encodeAttempt(true);
    }

    const doneMsg: RenderWorkerResponse = {
      type: 'done',
      jobId,
      mp4Buffer,
      posterBlob,
      durationSec: duration,
    };
    self.postMessage(doneMsg, [mp4Buffer]);
  } finally {
    disposeJobBitmaps();
  }
}

self.onmessage = (event: MessageEvent<RenderWorkerRequest>) => {
  const req = event.data;
  if (!req || req.type !== 'render') return;

  void runWorkerEncode(req).catch((err) => {
    const msg: RenderWorkerResponse = {
      type: 'error',
      jobId: req.jobId,
      message: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(msg);
  });
};
