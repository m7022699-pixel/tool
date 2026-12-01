import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AudioSettings,
  BulkMediaPlacement,
  BulkQueueItem,
  BulkQueueItemLayoutOverrides,
  VideoProject,
} from '../types';
import {
  buildBulkProjectFromItem,
  BuildBulkProjectOptions,
} from '../utils/bulkHelpers';
import {
  computeFullCanvasImageRect,
  computeTemplate2LayoutBounds,
  computeTemplate2SlotRect,
  getCanvasLayerBounds,
  RectBox,
  renderCanvasFrame,
  RenderLayoutInfo,
} from '../utils/canvasRenderer';
import {
  clampTrackScale,
  clampZoom,
  getActiveSequenceSlotsAtTime,
} from '../utils/keyframeAnimation';
import { createLoopAudioBuffer } from '../utils/audioGenerator';
import {
  X,
  Play,
  Pause,
  RotateCcw,
  ChevronLeft,
  ChevronRight,
  CheckCircle2,
  AlertTriangle,
  Volume2,
  VolumeX,
  Clock,
  Sliders,
  Move,
  Copy,
  Music,
  Upload,
} from 'lucide-react';

interface BulkPreviewModalProps {
  isOpen: boolean;
  queue: BulkQueueItem[];
  initialIndex: number;
  baseProject: VideoProject;
  activeLogo: HTMLImageElement | null;
  placementMode: BulkMediaPlacement;
  buildOptions: BuildBulkProjectOptions;
  useStudioBgFallback: boolean;
  onClose: () => void;
  onUpdateItem: (itemId: string, patch: Partial<BulkQueueItem>) => void;
  onUpdateProject: React.Dispatch<React.SetStateAction<VideoProject>>;
  onRestoreDefaults: () => void;
  onLoadInStudio: (proj: VideoProject) => void;
}

type InteractiveLayer = 'slot' | 'panel' | 'branding' | 'bg';
type HandleId = 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'w' | 'e';

const CANVAS_W = 540;
const CANVAS_H = 960;

function isPointInBox(x: number, y: number, b?: RectBox | null): boolean {
  if (!b) return false;
  return x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height;
}

export const BulkPreviewModal: React.FC<BulkPreviewModalProps> = ({
  isOpen,
  queue,
  initialIndex,
  baseProject,
  activeLogo,
  placementMode,
  buildOptions,
  useStudioBgFallback,
  onClose,
  onUpdateItem,
  onUpdateProject,
  onRestoreDefaults: _onRestoreDefaults,
  onLoadInStudio,
}) => {
  void _onRestoreDefaults;
  const [currentIndex, setCurrentIndex] = useState<number>(initialIndex);
  const [isPlaying, setIsPlaying] = useState<boolean>(true);
  const [playheadTime, setPlayheadTime] = useState<number>(0);
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [copiedNotice, setCopiedNotice] = useState<boolean>(false);
  const [selectedLayer, setSelectedLayer] = useState<InteractiveLayer>(
    placementMode === 'background' ? 'bg' : 'slot'
  );
  const [hoveredLayer, setHoveredLayer] = useState<InteractiveLayer | null>(null);
  const [activeDrag, setActiveDrag] = useState<{
    layer: InteractiveLayer;
    mode: 'move' | 'resize';
    handle?: HandleId;
  } | null>(null);

  const [layoutInfo, setLayoutInfo] = useState<{
    usedFontSize: number;
    requestedFontSize: number;
    wasAutoFitted: boolean;
    overflowWarning: boolean;
  } | null>(null);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const liveLayoutRef = useRef<RenderLayoutInfo | null>(null);
  const playheadRef = useRef<number>(0);
  const lastTimeRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastUiSyncRef = useRef<number>(0);
  const lastSigRef = useRef<string>('');
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const perVideoAudioInputRef = useRef<HTMLInputElement | null>(null);
  const synthCtxRef = useRef<AudioContext | null>(null);
  const synthSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const synthGainRef = useRef<GainNode | null>(null);

  const dragStartRef = useRef<{
    clientX: number;
    clientY: number;
    initPosX: number;
    initPosY: number;
    initZoom: number;
    initWidthPct: number;
    initHeightPct: number;
    initLogoSize: number;
    centerPxX: number;
    centerPxY: number;
    initDist: number;
  } | null>(null);

  const [bgElement, setBgElement] = useState<
    HTMLImageElement | HTMLVideoElement | null
  >(null);
  const [overlayMap, setOverlayMap] = useState<
    Record<string, HTMLImageElement | HTMLVideoElement>
  >({});

  useEffect(() => {
    if (isOpen) {
      const safeIdx = Math.max(0, Math.min(queue.length - 1, initialIndex));
      setCurrentIndex(safeIdx);
      setPlayheadTime(0);
      playheadRef.current = 0;
      setIsPlaying(true);
      setCopiedNotice(false);
      setSelectedLayer(placementMode === 'background' ? 'bg' : 'slot');
    }
  }, [isOpen, initialIndex, queue.length, placementMode]);

  const safeIndex = Math.max(0, Math.min(queue.length - 1, currentIndex));
  const currentItem = queue[safeIndex] || null;
  const isT2 = baseProject.activeTemplate === 'template-2';

  // Automatically mark video as reviewed when inspected in modal
  useEffect(() => {
    if (isOpen && currentItem && !currentItem.reviewed) {
      onUpdateItem(currentItem.id, { reviewed: true });
    }
  }, [isOpen, currentItem, onUpdateItem]);

  const previewProject = useMemo(() => {
    if (!currentItem) return null;
    return buildBulkProjectFromItem(baseProject, currentItem, buildOptions);
  }, [baseProject, currentItem, buildOptions]);

  const durationSec = previewProject?.durationSeconds || 8;

  // Determine the currently visible slot at playheadTime so multi-image videos edit their active slot cleanly
  const activeSlot = useMemo(() => {
    if (!previewProject) return baseProject.imageSequence[0];
    const activeAtTime = getActiveSequenceSlotsAtTime(
      previewProject.imageSequence,
      previewProject.sequenceTransition,
      playheadTime
    ).filter((e) => !!e.slot.url);

    return (
      activeAtTime[activeAtTime.length - 1]?.slot ||
      previewProject.imageSequence.find((s) => !!s.url) ||
      previewProject.imageSequence[0] ||
      baseProject.imageSequence[0]
    );
  }, [previewProject, playheadTime, baseProject.imageSequence]);

  const activeSlotIdx = ((activeSlot?.slotNumber ?? 1) - 1) as 0 | 1 | 2;

  useEffect(() => {
    if (playheadRef.current > durationSec) {
      playheadRef.current = 0;
      setPlayheadTime(0);
    }
  }, [durationSec]);

  // Load background media element
  const targetBgUrl = previewProject?.mediaUrl || '';
  const targetBgType = previewProject?.mediaType || 'image';

  useEffect(() => {
    if (!isOpen || !targetBgUrl) {
      setBgElement(null);
      return;
    }
    let cancelled = false;
    let createdVideo: HTMLVideoElement | null = null;

    if (targetBgType === 'video') {
      const v = document.createElement('video');
      createdVideo = v;
      v.muted = true;
      v.loop = true;
      v.playsInline = true;
      v.preload = 'auto';
      v.onloadeddata = () => {
        if (!cancelled) setBgElement(v);
      };
      v.onerror = () => {
        if (!cancelled) setBgElement(null);
      };
      v.src = targetBgUrl;
      v.load();
    } else {
      const img = new Image();
      img.onload = () => {
        if (!cancelled) setBgElement(img);
      };
      img.onerror = () => {
        if (!cancelled) setBgElement(null);
      };
      img.src = targetBgUrl;
    }

    return () => {
      cancelled = true;
      if (createdVideo) {
        createdVideo.pause();
        createdVideo.removeAttribute('src');
        createdVideo.load();
      }
    };
  }, [isOpen, targetBgUrl, targetBgType]);

  // Load all populated sequence slot elements
  const slotSig = (previewProject?.imageSequence || [])
    .map((s) => `${s.id}:${s.url}:${s.type}`)
    .join('|');

  useEffect(() => {
    if (!isOpen || !previewProject) {
      setOverlayMap({});
      return;
    }
    let cancelled = false;
    const createdVideos: HTMLVideoElement[] = [];
    const nextMap: Record<string, HTMLImageElement | HTMLVideoElement> = {};
    const activeSlots = previewProject.imageSequence.filter((s) => !!s.url);

    if (activeSlots.length === 0) {
      setOverlayMap({});
      return;
    }

    const commit = () => {
      if (!cancelled) {
        setOverlayMap({ ...nextMap });
      }
    };

    for (const slot of activeSlots) {
      if (slot.type === 'video') {
        const v = document.createElement('video');
        createdVideos.push(v);
        v.muted = true;
        v.loop = true;
        v.playsInline = true;
        v.preload = 'auto';
        v.onloadeddata = () => {
          nextMap[slot.id] = v;
          commit();
        };
        v.src = slot.url;
        v.load();
      } else {
        const img = new Image();
        img.onload = () => {
          nextMap[slot.id] = img;
          commit();
        };
        img.src = slot.url;
      }
    }

    return () => {
      cancelled = true;
      for (const v of createdVideos) {
        v.pause();
        v.removeAttribute('src');
        v.load();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, slotSig]);

  // Sync audio playback (both custom uploaded audio AND built-in ambient presets)
  const audioEnabled = !!previewProject?.audio.enabled;
  const audioCustomUrl = previewProject?.audio.customAudioUrl || '';
  const audioAmbientTrack = previewProject?.audio.ambientTrack || 'none';
  const audioLoop = previewProject?.audio.loop ?? true;
  const audioVolume = Math.max(0, Math.min(1, previewProject?.audio.volume ?? 0.7));

  useEffect(() => {
    const stopSynth = () => {
      if (synthSourceRef.current) {
        try {
          synthSourceRef.current.stop();
        } catch {
          // ignore
        }
        synthSourceRef.current = null;
      }
      synthGainRef.current = null;
      if (synthCtxRef.current) {
        try {
          synthCtxRef.current.close();
        } catch {
          // ignore
        }
        synthCtxRef.current = null;
      }
    };

    const stopCustom = () => {
      if (audioRef.current) {
        audioRef.current.pause();
      }
    };

    if (!isOpen || !isPlaying || isMuted || !audioEnabled) {
      stopCustom();
      stopSynth();
      return;
    }

    if (audioCustomUrl) {
      stopSynth();
      if (!audioRef.current) {
        audioRef.current = new Audio(audioCustomUrl);
      } else if (audioRef.current.src !== audioCustomUrl) {
        audioRef.current.src = audioCustomUrl;
      }
      audioRef.current.volume = audioVolume;
      audioRef.current.loop = audioLoop;
      audioRef.current.play().catch(() => {});

      return () => {
        stopCustom();
      };
    }

    stopCustom();
    if (audioAmbientTrack === 'none') {
      stopSynth();
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const AudioContextClass =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext })
            .webkitAudioContext;
        const ctx = new AudioContextClass();
        if (cancelled) {
          ctx.close().catch(() => {});
          return;
        }
        synthCtxRef.current = ctx;
        if (ctx.state === 'suspended') {
          await ctx.resume();
        }
        const buffer = await createLoopAudioBuffer(
          ctx,
          audioAmbientTrack,
          Math.max(2, durationSec)
        );
        if (cancelled) {
          ctx.close().catch(() => {});
          return;
        }
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.loop = audioLoop;
        const gain = ctx.createGain();
        gain.gain.value = audioVolume;
        source.connect(gain);
        gain.connect(ctx.destination);
        source.start(0);
        synthSourceRef.current = source;
        synthGainRef.current = gain;
      } catch {
        // ignore Web Audio restriction
      }
    })();

    return () => {
      cancelled = true;
      stopSynth();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    isOpen,
    isPlaying,
    isMuted,
    audioEnabled,
    audioCustomUrl,
    audioAmbientTrack,
    audioLoop,
    durationSec,
  ]);

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.volume = audioVolume;
    }
    if (synthGainRef.current) {
      synthGainRef.current.gain.value = audioVolume;
    }
  }, [audioVolume]);

  // Sync HTMLVideoElement play/pause & scrub seeking
  useEffect(() => {
    if (!isOpen) return;
    const syncVideo = (v: HTMLVideoElement) => {
      if (isPlaying) {
        v.play().catch(() => {});
      } else {
        v.pause();
        if (Number.isFinite(v.duration) && v.duration > 0 && !v.seeking) {
          const target = Math.max(
            0,
            Math.min(v.duration - 0.02, playheadTime % v.duration)
          );
          if (Math.abs(v.currentTime - target) > 0.04) {
            try {
              v.currentTime = target;
            } catch {
              // ignore
            }
          }
        }
      }
    };

    if (bgElement instanceof HTMLVideoElement) syncVideo(bgElement);
    for (const el of Object.values(overlayMap)) {
      if (el instanceof HTMLVideoElement) syncVideo(el);
    }
  }, [isOpen, isPlaying, playheadTime, bgElement, overlayMap]);

  const interactiveEdit = !isPlaying;

  // Animation loop
  useEffect(() => {
    if (!isOpen || !previewProject) return;

    const tick = (now: number) => {
      if (lastTimeRef.current !== null && isPlaying) {
        const dt = (now - lastTimeRef.current) / 1000;
        playheadRef.current = (playheadRef.current + dt) % durationSec;
        if (now - lastUiSyncRef.current >= 40) {
          lastUiSyncRef.current = now;
          setPlayheadTime(playheadRef.current);
        }
      }
      lastTimeRef.current = now;

      if (canvasRef.current) {
        const norm = durationSec > 0 ? playheadRef.current / durationSec : 0;
        const info: RenderLayoutInfo = renderCanvasFrame(
          canvasRef.current,
          previewProject,
          bgElement,
          norm,
          activeLogo,
          overlayMap,
          interactiveEdit
        );
        liveLayoutRef.current = info;

        const sig = `${info.usedBulletFontSize1080}_${info.requestedBulletFontSize1080}_${info.wasAutoFitted}_${info.overflowWarning}`;
        if (sig !== lastSigRef.current) {
          lastSigRef.current = sig;
          setLayoutInfo({
            usedFontSize: info.usedBulletFontSize1080,
            requestedFontSize: info.requestedBulletFontSize1080,
            wasAutoFitted: info.wasAutoFitted,
            overflowWarning: info.overflowWarning,
          });
        }
      }

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      lastTimeRef.current = null;
    };
  }, [
    isOpen,
    isPlaying,
    previewProject,
    bgElement,
    activeLogo,
    overlayMap,
    durationSec,
    interactiveEdit,
  ]);

  const bgNatW =
    bgElement instanceof HTMLVideoElement
      ? bgElement.videoWidth || 1080
      : bgElement instanceof HTMLImageElement
      ? bgElement.naturalWidth || 1080
      : 1080;
  const bgNatH =
    bgElement instanceof HTMLVideoElement
      ? bgElement.videoHeight || 1920
      : bgElement instanceof HTMLImageElement
      ? bgElement.naturalHeight || 1920
      : 1920;

  const overlayNatSizes = useMemo(() => {
    const map: Record<string, { width: number; height: number }> = {};
    for (const slot of previewProject?.imageSequence || []) {
      const el = overlayMap[slot.id];
      if (el instanceof HTMLVideoElement) {
        map[slot.id] = {
          width: el.videoWidth || 1080,
          height: el.videoHeight || 720,
        };
      } else if (el instanceof HTMLImageElement) {
        map[slot.id] = {
          width: el.naturalWidth || 1080,
          height: el.naturalHeight || 720,
        };
      } else {
        map[slot.id] = { width: 1080, height: 720 };
      }
    }
    return map;
  }, [previewProject?.imageSequence, overlayMap]);

  const layerBoxes = useMemo(() => {
    if (!previewProject) {
      return { slot: null, panel: null, branding: null, bg: null };
    }
    const bounds = getCanvasLayerBounds(
      CANVAS_W,
      CANVAS_H,
      previewProject,
      bgNatW,
      bgNatH,
      overlayNatSizes,
      playheadTime,
      interactiveEdit
    );

    let slotBox: RectBox | null =
      (activeSlot && bounds.overlayMap[activeSlot.id]) || null;

    if (!slotBox && placementMode !== 'background') {
      if (isT2) {
        const t2B = computeTemplate2LayoutBounds(
          CANVAS_W,
          CANVAS_H,
          previewProject,
          playheadTime,
          interactiveEdit
        );
        slotBox = computeTemplate2SlotRect(
          t2B.lowerBounds,
          activeSlot,
          1080,
          720,
          activeSlot.zoom,
          activeSlot.posX,
          activeSlot.posY,
          previewProject.template2.lowerMedia.slotBaseFill || 'cover',
          CANVAS_W
        );
      } else {
        slotBox = computeFullCanvasImageRect(
          CANVAS_W,
          CANVAS_H,
          activeSlot,
          1080,
          720
        );
      }
    }

    const brandingEnabled = isT2
      ? previewProject.template2.branding.showBranding
      : previewProject.branding.showBranding;

    const brandingBox: RectBox | null = brandingEnabled
      ? liveLayoutRef.current?.headerBounds || {
          x: bounds.text.x + 20,
          y: bounds.text.y + 18,
          width: bounds.text.width - 40,
          height: 54,
        }
      : null;

    return {
      slot: slotBox,
      panel: bounds.text,
      branding: brandingBox,
      bg: bounds.image,
    };
  }, [
    previewProject,
    bgNatW,
    bgNatH,
    overlayNatSizes,
    playheadTime,
    interactiveEdit,
    placementMode,
    isT2,
    activeSlot,
  ]);

  // ALL per-video layout edits save ONLY to currentItem.customLayout!
  const patchCurrentCustomLayout = useCallback(
    (updater: (prevLayout: BulkQueueItemLayoutOverrides) => BulkQueueItemLayoutOverrides) => {
      if (!currentItem) return;
      const nextLayout = updater(currentItem.customLayout || {});
      onUpdateItem(currentItem.id, {
        customLayout: nextLayout,
        ...(currentItem.status === 'completed'
          ? { status: 'pending', progressPercent: 0 }
          : {}),
      });
    },
    [currentItem, onUpdateItem]
  );

  const updateSlotTransform = useCallback(
    (patch: { posX?: number; posY?: number; zoom?: number }) => {
      patchCurrentCustomLayout((prevLayout) => ({
        ...prevLayout,
        slotTransforms: {
          ...(prevLayout.slotTransforms || {}),
          [activeSlotIdx]: {
            ...(prevLayout.slotTransforms?.[activeSlotIdx] || {}),
            ...patch,
          },
        },
      }));
    },
    [patchCurrentCustomLayout, activeSlotIdx]
  );

  const updatePanelFields = useCallback(
    (patch: {
      posX?: number;
      posY?: number;
      widthPercent?: number;
      heightPercent?: number;
      panelScale?: number;
    }) => {
      patchCurrentCustomLayout((prevLayout) => ({
        ...prevLayout,
        panel: {
          ...(prevLayout.panel || {}),
          ...patch,
        },
      }));
    },
    [patchCurrentCustomLayout]
  );

  const updateBrandingFields = useCallback(
    (patch: {
      logoOffsetX?: number;
      logoOffsetY?: number;
      logoSize?: number;
    }) => {
      patchCurrentCustomLayout((prevLayout) => ({
        ...prevLayout,
        branding: {
          ...(prevLayout.branding || {}),
          ...patch,
        },
      }));
    },
    [patchCurrentCustomLayout]
  );

  const updateBgFields = useCallback(
    (patch: { moveX?: number; moveY?: number; scale?: number }) => {
      patchCurrentCustomLayout((prevLayout) => ({
        ...prevLayout,
        bg: {
          ...(prevLayout.bg || {}),
          ...patch,
        },
      }));
    },
    [patchCurrentCustomLayout]
  );

  const patchCurrentCustomAudio = useCallback(
    (patch: Partial<AudioSettings>) => {
      if (!currentItem) return;
      onUpdateItem(currentItem.id, {
        customAudio: {
          ...(currentItem.customAudio || {}),
          ...patch,
        },
        ...(currentItem.status === 'completed'
          ? { status: 'pending', progressPercent: 0 }
          : {}),
      });
    },
    [currentItem, onUpdateItem]
  );

  const hitTestCanvas = (cx: number, cy: number): InteractiveLayer => {
    if (
      placementMode !== 'background' &&
      activeSlot.zOrder === 'above-panel' &&
      isPointInBox(cx, cy, layerBoxes.slot)
    ) {
      return 'slot';
    }
    if (selectedLayer === 'branding' && isPointInBox(cx, cy, layerBoxes.branding)) {
      return 'branding';
    }
    if (isPointInBox(cx, cy, layerBoxes.panel)) {
      return 'panel';
    }
    if (placementMode !== 'background' && isPointInBox(cx, cy, layerBoxes.slot)) {
      return 'slot';
    }
    return placementMode === 'background' || bgElement ? 'bg' : 'slot';
  };

  const beginDrag = (
    e: React.PointerEvent,
    layer: InteractiveLayer,
    mode: 'move' | 'resize',
    handle?: HandleId
  ) => {
    e.preventDefault();
    if (!previewProject) return;
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return;

    if (isPlaying) setIsPlaying(false);
    setSelectedLayer(layer);
    setActiveDrag({ layer, mode, handle });

    const box = layerBoxes[layer];
    const centerPxX = box
      ? rect.left + ((box.x + box.width / 2) / CANVAS_W) * rect.width
      : rect.left + rect.width / 2;
    const centerPxY = box
      ? rect.top + ((box.y + box.height / 2) / CANVAS_H) * rect.height
      : rect.top + rect.height / 2;
    const initDist = Math.max(
      12,
      Math.hypot(e.clientX - centerPxX, e.clientY - centerPxY)
    );

    const pObj = isT2 ? previewProject.template2.panel : previewProject.panel;
    const bObj = isT2 ? previewProject.template2.branding : previewProject.branding;

    const initPosX =
      layer === 'slot'
        ? activeSlot.posX
        : layer === 'panel'
        ? pObj.posX
        : layer === 'branding'
        ? bObj.logoOffsetX
        : isT2
        ? previewProject.template2.lowerMedia.bgMoveX
        : previewProject.adjust.moveX;

    const initPosY =
      layer === 'slot'
        ? activeSlot.posY
        : layer === 'panel'
        ? pObj.posY
        : layer === 'branding'
        ? bObj.logoOffsetY
        : isT2
        ? previewProject.template2.lowerMedia.bgMoveY
        : previewProject.adjust.moveY;

    const initZoom =
      layer === 'slot'
        ? activeSlot.zoom
        : layer === 'panel'
        ? pObj.panelScale ?? 1
        : layer === 'bg'
        ? isT2
          ? previewProject.template2.lowerMedia.bgScale
          : previewProject.adjust.scale
        : 1;

    dragStartRef.current = {
      clientX: e.clientX,
      clientY: e.clientY,
      initPosX,
      initPosY,
      initZoom,
      initWidthPct: pObj.widthPercent,
      initHeightPct: pObj.heightPercent,
      initLogoSize: bObj.logoSize,
      centerPxX,
      centerPxY,
      initDist,
    };

    try {
      viewportRef.current?.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const handleViewportPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return;
    const cx = ((e.clientX - rect.left) / rect.width) * CANVAS_W;
    const cy = ((e.clientY - rect.top) / rect.height) * CANVAS_H;
    const hit = hitTestCanvas(cx, cy);
    beginDrag(e, hit, 'move');
  };

  const handleViewportPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return;

    if (!activeDrag || !dragStartRef.current) {
      const cx = ((e.clientX - rect.left) / rect.width) * CANVAS_W;
      const cy = ((e.clientY - rect.top) / rect.height) * CANVAS_H;
      setHoveredLayer(hitTestCanvas(cx, cy));
      return;
    }

    const start = dragStartRef.current;
    const dx = e.clientX - start.clientX;
    const dy = e.clientY - start.clientY;

    if (activeDrag.mode === 'resize') {
      if (activeDrag.layer === 'panel' && activeDrag.handle) {
        const h = activeDrag.handle;
        let nextW = start.initWidthPct;
        let nextH = start.initHeightPct;

        if (h.includes('e')) {
          nextW = Math.max(
            45,
            Math.min(100, Math.round(start.initWidthPct + (dx / rect.width) * 200))
          );
        } else if (h.includes('w')) {
          nextW = Math.max(
            45,
            Math.min(100, Math.round(start.initWidthPct - (dx / rect.width) * 200))
          );
        }

        if (h.includes('s')) {
          nextH = Math.max(
            20,
            Math.min(75, Math.round(start.initHeightPct + (dy / rect.height) * 200))
          );
        } else if (h.includes('n')) {
          nextH = Math.max(
            20,
            Math.min(75, Math.round(start.initHeightPct - (dy / rect.height) * 200))
          );
        }

        updatePanelFields({ widthPercent: nextW, heightPercent: nextH });
        return;
      }

      const curDist = Math.max(
        8,
        Math.hypot(e.clientX - start.centerPxX, e.clientY - start.centerPxY)
      );
      const ratio = curDist / Math.max(12, start.initDist);

      if (activeDrag.layer === 'slot') {
        const nextZoom = clampZoom(
          Number((start.initZoom * ratio).toFixed(2)),
          0.15,
          4.5
        );
        updateSlotTransform({ zoom: nextZoom });
      } else if (activeDrag.layer === 'branding') {
        const nextLogo = Math.max(
          28,
          Math.min(140, Math.round(start.initLogoSize * ratio))
        );
        updateBrandingFields({ logoSize: nextLogo });
      } else if (activeDrag.layer === 'bg') {
        const nextScale = clampTrackScale(
          Number((start.initZoom * ratio).toFixed(2)),
          0.35,
          3.5
        );
        updateBgFields({ scale: nextScale });
      }
      return;
    }

    // MOVE mode (strictly per current video)
    if (activeDrag.layer === 'slot') {
      const nextX = Math.round(start.initPosX + (dx / rect.width) * 1080);
      const nextY = Math.round(start.initPosY + (dy / rect.height) * 1920);
      updateSlotTransform({
        posX: Math.max(-600, Math.min(600, nextX)),
        posY: Math.max(-1200, Math.min(800, nextY)),
      });
    } else if (activeDrag.layer === 'panel') {
      const nextX = Math.max(
        -50,
        Math.min(50, Math.round(start.initPosX + (dx / rect.width) * 200))
      );
      const nextY = Math.max(
        -50,
        Math.min(50, Math.round(start.initPosY + (dy / rect.height) * 200))
      );
      updatePanelFields({ posX: nextX, posY: nextY });
    } else if (activeDrag.layer === 'branding') {
      const nextX = Math.max(
        -250,
        Math.min(250, Math.round(start.initPosX + (dx / rect.width) * 1080))
      );
      const nextY = Math.max(
        -150,
        Math.min(150, Math.round(start.initPosY + (dy / rect.height) * 1920))
      );
      updateBrandingFields({ logoOffsetX: nextX, logoOffsetY: nextY });
    } else if (activeDrag.layer === 'bg') {
      const pctX = (dx / rect.width) * 150;
      const pctY = (dy / rect.height) * 150;
      const nextX = Math.max(-80, Math.min(80, Math.round(start.initPosX + pctX)));
      const nextY = Math.max(-80, Math.min(80, Math.round(start.initPosY + pctY)));
      updateBgFields({ moveX: nextX, moveY: nextY });
    }
  };

  const handleViewportPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activeDrag) {
      try {
        viewportRef.current?.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      setActiveDrag(null);
      dragStartRef.current = null;
    }
  };

  // Mouse wheel smooth scaling strictly for current video
  useEffect(() => {
    const vp = viewportRef.current;
    if (!isOpen || !vp || !previewProject) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (isPlaying) setIsPlaying(false);
      const factor = e.deltaY < 0 ? 1.07 : 1 / 1.07;

      if (selectedLayer === 'slot') {
        const nextZoom = clampZoom(
          Number((activeSlot.zoom * factor).toFixed(2)),
          0.15,
          4.5
        );
        updateSlotTransform({ zoom: nextZoom });
      } else if (selectedLayer === 'panel') {
        const p = isT2 ? previewProject.template2.panel : previewProject.panel;
        const delta = e.deltaY < 0 ? 2 : -2;
        updatePanelFields({
          widthPercent: Math.max(45, Math.min(100, p.widthPercent + delta)),
          heightPercent: Math.max(20, Math.min(75, p.heightPercent + delta)),
        });
      } else if (selectedLayer === 'branding') {
        const curSize = isT2
          ? previewProject.template2.branding.logoSize
          : previewProject.branding.logoSize;
        const nextSize = Math.max(
          28,
          Math.min(140, Math.round(curSize * factor))
        );
        updateBrandingFields({ logoSize: nextSize });
      } else if (selectedLayer === 'bg') {
        const curScale = isT2
          ? previewProject.template2.lowerMedia.bgScale
          : previewProject.adjust.scale;
        const nextScale = clampTrackScale(
          Number((curScale * factor).toFixed(2)),
          0.35,
          3.5
        );
        updateBgFields({ scale: nextScale });
      }
    };

    vp.addEventListener('wheel', onWheel, { passive: false });
    return () => vp.removeEventListener('wheel', onWheel);
  }, [
    isOpen,
    isPlaying,
    selectedLayer,
    activeSlot.zoom,
    isT2,
    previewProject,
    updateSlotTransform,
    updatePanelFields,
    updateBrandingFields,
    updateBgFields,
  ]);

  if (!isOpen || !currentItem || !previewProject) return null;

  const hasMedia =
    !!currentItem.backgroundMedia?.url ||
    (useStudioBgFallback && !!baseProject.mediaUrl) ||
    currentItem.sequenceMedia.some((s) => !!s?.url);
  const hasScript = currentItem.scriptRaw.trim().length > 0;
  const wordCount = currentItem.scriptRaw
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;

  const goPrev = () => {
    if (safeIndex > 0) {
      setCurrentIndex(safeIndex - 1);
      playheadRef.current = 0;
      setPlayheadTime(0);
      setCopiedNotice(false);
    }
  };

  const goNext = () => {
    if (safeIndex < queue.length - 1) {
      setCurrentIndex(safeIndex + 1);
      playheadRef.current = 0;
      setPlayheadTime(0);
      setCopiedNotice(false);
    }
  };

  const handleCopyCurrentLayoutToAll = () => {
    const pObj = isT2 ? previewProject.template2.panel : previewProject.panel;
    const bObj = isT2
      ? previewProject.template2.branding
      : previewProject.branding;
    const bgScale = isT2
      ? previewProject.template2.lowerMedia.bgScale
      : previewProject.adjust.scale;
    const bgX = isT2
      ? previewProject.template2.lowerMedia.bgMoveX
      : previewProject.adjust.moveX;
    const bgY = isT2
      ? previewProject.template2.lowerMedia.bgMoveY
      : previewProject.adjust.moveY;

    onUpdateProject((prev) => ({
      ...prev,
      imageSequence: prev.imageSequence.map((s) => ({
        ...s,
        posX: activeSlot.posX,
        posY: activeSlot.posY,
        zoom: activeSlot.zoom,
      })),
      panel: isT2
        ? prev.panel
        : {
            ...prev.panel,
            posX: pObj.posX,
            posY: pObj.posY,
            widthPercent: pObj.widthPercent,
            heightPercent: pObj.heightPercent,
          },
      branding: isT2
        ? prev.branding
        : {
            ...prev.branding,
            logoOffsetX: bObj.logoOffsetX,
            logoOffsetY: bObj.logoOffsetY,
            logoSize: bObj.logoSize,
          },
      adjust: isT2
        ? prev.adjust
        : { ...prev.adjust, moveX: bgX, moveY: bgY, scale: bgScale },
      template2: isT2
        ? {
            ...prev.template2,
            panel: {
              ...prev.template2.panel,
              posX: pObj.posX,
              posY: pObj.posY,
              widthPercent: pObj.widthPercent,
              heightPercent: pObj.heightPercent,
            },
            branding: {
              ...prev.template2.branding,
              logoOffsetX: bObj.logoOffsetX,
              logoOffsetY: bObj.logoOffsetY,
              logoSize: bObj.logoSize,
            },
            lowerMedia: {
              ...prev.template2.lowerMedia,
              bgMoveX: bgX,
              bgMoveY: bgY,
              bgScale: bgScale,
            },
          }
        : prev.template2,
    }));

    setCopiedNotice(true);
    window.setTimeout(() => setCopiedNotice(false), 2000);
  };

  const activeSelectionBox = layerBoxes[selectedLayer];
  const layerStyle =
    selectedLayer === 'slot'
      ? { border: 'border-amber-400', bg: 'bg-amber-400', label: `Media S${activeSlotIdx + 1}` }
      : selectedLayer === 'panel'
      ? { border: 'border-rose-500', bg: 'bg-rose-500', label: 'Panel' }
      : selectedLayer === 'branding'
      ? { border: 'border-sky-400', bg: 'bg-sky-400', label: 'Logo' }
      : { border: 'border-emerald-400', bg: 'bg-emerald-400', label: 'Bg' };

  const activePanel = isT2 ? previewProject.template2.panel : previewProject.panel;
  const activeBranding = isT2
    ? previewProject.template2.branding
    : previewProject.branding;
  const activeBgScale = isT2
    ? previewProject.template2.lowerMedia.bgScale
    : previewProject.adjust.scale;

  const activeReadout =
    selectedLayer === 'slot'
      ? `${Math.round(activeSlot.zoom * 100)}% (${Math.round(activeSlot.posX)}, ${Math.round(activeSlot.posY)})`
      : selectedLayer === 'panel'
      ? `${activePanel.widthPercent}% × ${activePanel.heightPercent}%`
      : selectedLayer === 'branding'
      ? `Logo ${activeBranding.logoSize}px`
      : `Bg ${Math.round(activeBgScale * 100)}%`;

  return (
    <div className="fixed inset-0 z-50 bg-black/85 backdrop-blur-sm flex items-center justify-center p-3 md:p-6">
      <div className="w-full max-w-5xl bg-neutral-900 border border-neutral-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[94vh]">
        {/* Top Modal Header */}
        <div className="px-5 py-3.5 border-b border-neutral-800 flex flex-wrap items-center justify-between gap-3 bg-neutral-950/60">
          <div className="flex items-center gap-3">
            <span className="text-xs font-bold font-mono tabular-nums px-2.5 py-1 rounded bg-amber-400/15 text-amber-300 border border-amber-400/40">
              Video {safeIndex + 1} of {queue.length}
            </span>
            <h3 className="text-sm font-bold text-neutral-100 truncate max-w-[260px] md:max-w-md">
              {currentItem.title || `Short Video ${safeIndex + 1}`}
            </h3>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={safeIndex <= 0}
              onClick={goPrev}
              className="px-3 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 disabled:opacity-35 disabled:cursor-not-allowed text-xs font-semibold text-neutral-100 flex items-center gap-1 cursor-pointer"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
              <span>Prev</span>
            </button>
            <button
              type="button"
              disabled={safeIndex >= queue.length - 1}
              onClick={goNext}
              className="px-3 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 disabled:opacity-35 disabled:cursor-not-allowed text-xs font-semibold text-neutral-100 flex items-center gap-1 cursor-pointer"
            >
              <span>Next</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg bg-neutral-800 hover:bg-rose-600 text-neutral-200 hover:text-white cursor-pointer transition-colors"
              aria-label="Close preview"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-5 grid grid-cols-1 lg:grid-cols-12 gap-6 overflow-y-auto items-start">
          {/* Left 5 cols: Strictly Independent Mouse-Interactive 9:16 Live Player */}
          <div className="lg:col-span-5 flex flex-col items-center space-y-2.5">
            {/* Independent Video Scope Banner */}
            <div className="w-full max-w-[290px] flex items-center justify-between gap-2 bg-neutral-950 border border-neutral-800 rounded-lg px-2.5 py-1.5 text-[11px]">
              <span className="text-emerald-400 font-semibold">
                Independent: Video #{safeIndex + 1} Only
              </span>
              {currentItem.customLayout && (
                <button
                  type="button"
                  onClick={() =>
                    onUpdateItem(currentItem.id, {
                      customLayout: undefined,
                      ...(currentItem.status === 'completed'
                        ? { status: 'pending', progressPercent: 0 }
                        : {}),
                    })
                  }
                  className="text-amber-300 hover:text-amber-200 flex items-center gap-1 cursor-pointer"
                  title="Reset only this video back to the global template"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset #{safeIndex + 1}</span>
                </button>
              )}
            </div>

            {/* Layer Switcher */}
            <div className="w-full max-w-[290px] flex items-center justify-between gap-1 bg-neutral-950 p-1 rounded-lg border border-neutral-800 text-[11px]">
              {placementMode !== 'background' && (
                <button
                  type="button"
                  onClick={() => setSelectedLayer('slot')}
                  className={`flex-1 py-1 rounded font-semibold cursor-pointer ${
                    selectedLayer === 'slot'
                      ? 'bg-amber-400 text-black'
                      : 'text-neutral-400 hover:text-white'
                  }`}
                >
                  Media
                </button>
              )}
              <button
                type="button"
                onClick={() => setSelectedLayer('panel')}
                className={`flex-1 py-1 rounded font-semibold cursor-pointer ${
                  selectedLayer === 'panel'
                    ? 'bg-rose-600 text-white'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                Panel
              </button>
              <button
                type="button"
                onClick={() => setSelectedLayer('branding')}
                className={`flex-1 py-1 rounded font-semibold cursor-pointer ${
                  selectedLayer === 'branding'
                    ? 'bg-sky-500 text-black'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                Logo
              </button>
              <button
                type="button"
                onClick={() => setSelectedLayer('bg')}
                className={`flex-1 py-1 rounded font-semibold cursor-pointer ${
                  selectedLayer === 'bg'
                    ? 'bg-emerald-500 text-black'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                Bg
              </button>
            </div>

            {/* Mouse-Interactive 9:16 Canvas Container */}
            <div
              ref={viewportRef}
              onPointerDown={handleViewportPointerDown}
              onPointerMove={handleViewportPointerMove}
              onPointerUp={handleViewportPointerUp}
              onPointerCancel={handleViewportPointerUp}
              style={{
                cursor: activeDrag
                  ? activeDrag.mode === 'resize'
                    ? 'nwse-resize'
                    : 'grabbing'
                  : hoveredLayer
                  ? 'grab'
                  : 'default',
                touchAction: 'none',
              }}
              className="relative w-full max-w-[290px] aspect-9/16 rounded-2xl overflow-hidden border-2 border-neutral-700 bg-black shadow-2xl select-none"
            >
              <canvas
                ref={canvasRef}
                width={CANVAS_W}
                height={CANVAS_H}
                className="w-full h-full block pointer-events-none"
              />

              {activeSelectionBox && (!isPlaying || activeDrag) && (
                <div
                  style={{
                    left: `${(activeSelectionBox.x / CANVAS_W) * 100}%`,
                    top: `${(activeSelectionBox.y / CANVAS_H) * 100}%`,
                    width: `${(activeSelectionBox.width / CANVAS_W) * 100}%`,
                    height: `${(activeSelectionBox.height / CANVAS_H) * 100}%`,
                  }}
                  className={`absolute pointer-events-none border-2 ${layerStyle.border} z-20`}
                >
                  {activeDrag && (
                    <div className="absolute -top-6 left-1/2 -translate-x-1/2 bg-neutral-950/95 border border-neutral-700 text-white text-[10px] font-mono font-semibold px-2 py-0.5 rounded shadow-lg flex items-center gap-1 whitespace-nowrap">
                      <Move className="w-2.5 h-2.5 text-amber-400" />
                      <span>{activeReadout}</span>
                    </div>
                  )}

                  {(
                    [
                      { id: 'nw', cls: '-top-1.5 -left-1.5', cur: 'nwse-resize' },
                      { id: 'ne', cls: '-top-1.5 -right-1.5', cur: 'nesw-resize' },
                      { id: 'sw', cls: '-bottom-1.5 -left-1.5', cur: 'nesw-resize' },
                      { id: 'se', cls: '-bottom-1.5 -right-1.5', cur: 'nwse-resize' },
                    ] as const
                  ).map((c) => (
                    <div
                      key={c.id}
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        beginDrag(e, selectedLayer, 'resize', c.id);
                      }}
                      style={{ cursor: c.cur, touchAction: 'none' }}
                      title={`Drag corner to resize ${layerStyle.label} for Video #${safeIndex + 1}`}
                      className={`absolute ${c.cls} w-3.5 h-3.5 rounded-sm ${layerStyle.bg} border-2 border-neutral-950 shadow pointer-events-auto hover:scale-125 transition-transform z-30`}
                    />
                  ))}

                  {selectedLayer === 'panel' && (
                    <>
                      <div
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          beginDrag(e, 'panel', 'resize', 'n');
                        }}
                        style={{ cursor: 'ns-resize', touchAction: 'none' }}
                        className="absolute -top-1 left-1/2 -translate-x-1/2 w-7 h-2 rounded-sm bg-rose-500 border border-neutral-950 pointer-events-auto z-30"
                      />
                      <div
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          beginDrag(e, 'panel', 'resize', 's');
                        }}
                        style={{ cursor: 'ns-resize', touchAction: 'none' }}
                        className="absolute -bottom-1 left-1/2 -translate-x-1/2 w-7 h-2 rounded-sm bg-rose-500 border border-neutral-950 pointer-events-auto z-30"
                      />
                      <div
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          beginDrag(e, 'panel', 'resize', 'w');
                        }}
                        style={{ cursor: 'ew-resize', touchAction: 'none' }}
                        className="absolute top-1/2 -left-1 -translate-y-1/2 w-2 h-7 rounded-sm bg-rose-500 border border-neutral-950 pointer-events-auto z-30"
                      />
                      <div
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          beginDrag(e, 'panel', 'resize', 'e');
                        }}
                        style={{ cursor: 'ew-resize', touchAction: 'none' }}
                        className="absolute top-1/2 -right-1 -translate-y-1/2 w-2 h-7 rounded-sm bg-rose-500 border border-neutral-950 pointer-events-auto z-30"
                      />
                    </>
                  )}
                </div>
              )}

              <div className="absolute top-2.5 left-2.5 bg-black/75 border border-white/10 rounded px-2 py-0.5 text-[10px] font-mono text-neutral-200 pointer-events-none">
                {layerStyle.label}: {activeReadout}
              </div>
            </div>

            <p className="text-[11px] text-neutral-400 text-center max-w-[290px]">
              Changes here save only to Video #{safeIndex + 1} · Other videos stay untouched
            </p>

            {/* Playback & Timeline Scrubber */}
            <div className="w-full max-w-[290px] bg-neutral-950 border border-neutral-800 rounded-xl p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setIsPlaying((p) => !p)}
                    className="w-7 h-7 rounded-full bg-rose-600 hover:bg-rose-500 text-white flex items-center justify-center cursor-pointer"
                  >
                    {isPlaying ? (
                      <Pause className="w-3.5 h-3.5 fill-current" />
                    ) : (
                      <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      playheadRef.current = 0;
                      setPlayheadTime(0);
                    }}
                    title="Restart from 0.0s"
                    className="p-1 text-neutral-400 hover:text-white cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                  </button>
                  <span className="text-xs font-mono tabular-nums text-neutral-200">
                    {playheadTime.toFixed(1)}s / {durationSec.toFixed(1)}s
                  </span>
                </div>

                {previewProject.audio.enabled && (
                  <button
                    type="button"
                    onClick={() => setIsMuted((m) => !m)}
                    className="p-1 text-neutral-400 hover:text-white cursor-pointer"
                    title={isMuted ? 'Unmute audio' : 'Mute audio'}
                  >
                    {isMuted ? (
                      <VolumeX className="w-4 h-4" />
                    ) : (
                      <Volume2 className="w-4 h-4 text-rose-400" />
                    )}
                  </button>
                )}
              </div>

              <input
                type="range"
                min={0}
                max={durationSec}
                step={0.05}
                value={Math.min(durationSec, playheadTime)}
                onChange={(e) => {
                  const t = Number(e.target.value);
                  setIsPlaying(false);
                  playheadRef.current = t;
                  setPlayheadTime(t);
                }}
                className="w-full accent-rose-600 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
              />
            </div>
          </div>

          {/* Right 7 cols: Pre-Render Mistake Check & Live Editor */}
          <div className="lg:col-span-7 space-y-4">
            {/* Quality / Mistake Diagnostic Banner */}
            <div className="space-y-2">
              {(!hasMedia || !hasScript) && (
                <div className="p-3 rounded-xl bg-rose-950/50 border border-rose-700/60 text-xs text-rose-200 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  <span>
                    {!hasMedia
                      ? 'Missing media: assign an image/video for this row before rendering.'
                      : 'Missing script: enter text for this video before rendering.'}
                  </span>
                </div>
              )}

              {layoutInfo?.overflowWarning ? (
                <div className="p-3 rounded-xl bg-amber-950/50 border border-amber-700/60 text-xs text-amber-200 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <span>
                    Text overflows the panel slightly — drag the panel edges taller on the left preview or shorten the script below.
                  </span>
                </div>
              ) : (
                hasMedia &&
                hasScript && (
                  <div className="p-3 rounded-xl bg-emerald-950/40 border border-emerald-800/60 text-xs text-emerald-200 flex items-center justify-between gap-2">
                    <span className="flex items-center gap-2">
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                      <span>
                        Ready to render — no text overflow detected
                        {layoutInfo?.wasAutoFitted
                          ? ` (Auto-fitted to ${layoutInfo.usedFontSize}px)`
                          : ''}
                        .
                      </span>
                    </span>
                    <span className="font-mono text-[11px] text-emerald-300 tabular-nums">
                      {wordCount} words
                    </span>
                  </div>
                )
              )}
            </div>

            {/* Quick Title & Script Edit */}
            <div className="bg-neutral-950/70 border border-neutral-800 rounded-xl p-4 space-y-3">
              <div>
                <label className="text-xs font-semibold text-neutral-300 block mb-1.5">
                  Video Title (Saved in .txt & Output Filename)
                </label>
                <input
                  type="text"
                  value={currentItem.title}
                  onChange={(e) =>
                    onUpdateItem(currentItem.id, { title: e.target.value })
                  }
                  placeholder="Enter video title..."
                  className="w-full bg-neutral-900 border border-neutral-800 rounded-lg px-3 py-2 text-xs font-semibold text-neutral-100 focus:outline-none focus:border-amber-400"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="text-xs font-semibold text-neutral-300">
                    Script Text (Edit Live to Fix Mistakes)
                  </label>
                  <span className="text-[11px] font-mono tabular-nums text-neutral-400">
                    {wordCount} words
                  </span>
                </div>
                <textarea
                  rows={6}
                  value={currentItem.scriptRaw}
                  onChange={(e) =>
                    onUpdateItem(currentItem.id, {
                      scriptRaw: e.target.value,
                      status: 'pending',
                      progressPercent: 0,
                    })
                  }
                  placeholder="Script text..."
                  className="w-full bg-neutral-900 border border-neutral-800 rounded-lg p-3 text-xs text-neutral-100 focus:outline-none focus:border-amber-400 resize-y leading-relaxed"
                />
              </div>
            </div>

            {/* Per-Video Custom Length (2s - 60s Max 1 Min) */}
            <div className="bg-neutral-950/70 border border-neutral-800 rounded-xl p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-neutral-200">
                  <Clock className="w-3.5 h-3.5 text-rose-400" />
                  <span>Video Length (This Video · Max 60s)</span>
                </div>

                <div className="flex items-center gap-2">
                  {currentItem.customDurationSeconds !== undefined && (
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateItem(currentItem.id, {
                          customDurationSeconds: undefined,
                        })
                      }
                      className="text-[11px] text-amber-400 hover:text-amber-300 cursor-pointer"
                    >
                      Use Batch ({baseProject.durationSeconds}s)
                    </button>
                  )}
                  <div className="flex items-center gap-1 bg-neutral-900 border border-neutral-800 rounded-lg px-2 py-1">
                    <input
                      type="number"
                      min={2}
                      max={60}
                      value={durationSec}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        if (Number.isFinite(val)) {
                          onUpdateItem(currentItem.id, {
                            customDurationSeconds: Math.max(
                              2,
                              Math.min(60, Math.round(val))
                            ),
                          });
                        }
                      }}
                      className="w-10 bg-transparent text-xs font-mono font-bold text-rose-400 text-right focus:outline-none tabular-nums"
                    />
                    <span className="text-xs font-mono text-neutral-400">s</span>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-7 gap-1.5">
                {[5, 7, 10, 15, 17, 30, 60].map((sec) => (
                  <button
                    key={sec}
                    type="button"
                    onClick={() =>
                      onUpdateItem(currentItem.id, {
                        customDurationSeconds: sec,
                      })
                    }
                    className={`py-1 rounded text-[11px] font-mono font-semibold cursor-pointer ${
                      durationSec === sec
                        ? 'bg-rose-600 text-white'
                        : 'bg-neutral-900 hover:bg-neutral-800 border border-neutral-800 text-neutral-300'
                    }`}
                  >
                    {sec}s
                  </button>
                ))}
              </div>

              <input
                type="range"
                min={2}
                max={60}
                step={1}
                value={durationSec}
                onChange={(e) =>
                  onUpdateItem(currentItem.id, {
                    customDurationSeconds: Number(e.target.value),
                  })
                }
                className="w-full accent-rose-600 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
              />
            </div>

            {/* Per-Video Background Music Override (Video #X Only) */}
            <div className="bg-neutral-950/70 border border-neutral-800 rounded-xl p-4 space-y-3">
              <input
                ref={perVideoAudioInputRef}
                type="file"
                accept="audio/*,.mp3,.wav,.m4a,.ogg,.aac"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  const url = URL.createObjectURL(file);
                  patchCurrentCustomAudio({
                    enabled: true,
                    customAudioUrl: url,
                    customAudioName: file.name,
                    customAudioSize: file.size,
                    ambientTrack: 'none',
                  });
                  e.target.value = '';
                }}
                className="hidden"
              />

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-neutral-200">
                  <Music className="w-3.5 h-3.5 text-rose-400" />
                  <span>Background Music (Video #{safeIndex + 1} Only)</span>
                </div>

                <div className="flex items-center gap-2">
                  {currentItem.customAudio && (
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateItem(currentItem.id, {
                          customAudio: undefined,
                          ...(currentItem.status === 'completed'
                            ? { status: 'pending', progressPercent: 0 }
                            : {}),
                        })
                      }
                      className="text-[11px] text-amber-400 hover:text-amber-300 cursor-pointer"
                    >
                      Use Batch Music
                    </button>
                  )}
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input
                      type="checkbox"
                      checked={audioEnabled}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        const needsTrack =
                          checked &&
                          !audioCustomUrl &&
                          audioAmbientTrack === 'none';
                        patchCurrentCustomAudio({
                          enabled: checked,
                          ...(needsTrack
                            ? { ambientTrack: 'cinematic-pulse' }
                            : {}),
                        });
                      }}
                      className="sr-only peer"
                      aria-label="Enable background music for this video"
                    />
                    <div className="w-9 h-5 bg-neutral-800 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-rose-600" />
                  </label>
                </div>
              </div>

              {audioEnabled && (
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={audioCustomUrl ? '__custom__' : audioAmbientTrack}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (val === '__custom__') {
                          perVideoAudioInputRef.current?.click();
                          return;
                        }
                        patchCurrentCustomAudio({
                          enabled: true,
                          ambientTrack: val as AudioSettings['ambientTrack'],
                          customAudioUrl: undefined,
                          customAudioName: undefined,
                          customAudioSize: undefined,
                        });
                      }}
                      className="flex-1 min-w-[160px] bg-neutral-900 border border-neutral-800 rounded-lg px-2.5 py-1.5 text-xs text-neutral-200"
                    >
                      {audioCustomUrl && (
                        <option value="__custom__">
                          Custom: {previewProject.audio.customAudioName || 'Uploaded Audio'}
                        </option>
                      )}
                      <option value="cinematic-pulse">Ambient: Cinematic Pulse</option>
                      <option value="subtle-mystery">Ambient: Subtle Mystery</option>
                      <option value="vintage-warmth">Ambient: Vintage Warmth</option>
                      <option value="none">No Ambient Track</option>
                    </select>

                    <button
                      type="button"
                      onClick={() => perVideoAudioInputRef.current?.click()}
                      className="px-2.5 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-xs font-medium text-neutral-200 flex items-center gap-1 cursor-pointer"
                    >
                      <Upload className="w-3.5 h-3.5 text-rose-400" />
                      <span>Upload MP3</span>
                    </button>
                  </div>

                  <div className="flex items-center gap-2">
                    <Volume2 className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={audioVolume}
                      onChange={(e) =>
                        patchCurrentCustomAudio({
                          volume: Number(e.target.value),
                        })
                      }
                      className="flex-1 accent-rose-600 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                    />
                    <span className="text-[11px] font-mono tabular-nums text-neutral-300 w-9 text-right">
                      {Math.round(audioVolume * 100)}%
                    </span>
                  </div>
                </div>
              )}
            </div>

            {/* Bottom Actions */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    onLoadInStudio(previewProject);
                    onClose();
                  }}
                  className="px-3 py-2 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-xs font-semibold text-neutral-200 flex items-center gap-1.5 cursor-pointer"
                >
                  <Sliders className="w-3.5 h-3.5 text-amber-400" />
                  <span>Open in Studio</span>
                </button>

                {currentItem.customLayout && (
                  <button
                    type="button"
                    onClick={handleCopyCurrentLayoutToAll}
                    className="px-3 py-2 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-xs font-semibold text-neutral-200 flex items-center gap-1.5 cursor-pointer"
                    title="Optional: Copy this video's layout settings to the global template"
                  >
                    <Copy className="w-3.5 h-3.5 text-sky-400" />
                    <span>
                      {copiedNotice ? 'Copied to Template!' : 'Copy Layout to All'}
                    </span>
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2">
                {safeIndex < queue.length - 1 ? (
                  <button
                    type="button"
                    onClick={goNext}
                    className="px-4 py-2 rounded-lg bg-amber-400 hover:bg-amber-300 text-black text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Looks Good · Next Video</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={onClose}
                    className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>All Checked · Ready to Render</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
