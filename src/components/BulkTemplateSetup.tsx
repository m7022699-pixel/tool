import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AutoAnimationPreset,
  BackgroundFitMode,
  BulkMediaAsset,
  BulkMediaPlacement,
  BulkQueueItem,
  ImageSequenceSlot,
  VideoProject,
} from '../types';
import {
  computeFullCanvasImageRect,
  computeTemplate2LayoutBounds,
  computeTemplate2SlotRect,
  getCanvasLayerBounds,
  RectBox,
  renderCanvasFrame,
  RenderLayoutInfo,
} from '../utils/canvasRenderer';
import { buildBulkProjectFromItem } from '../utils/bulkHelpers';
import { clampTrackScale, clampZoom } from '../utils/keyframeAnimation';
import {
  LayoutTemplate,
  Image as ImageIcon,
  Square,
  ShieldAlert,
  ChevronDown,
  ChevronUp,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
  Upload,
  Trash2,
  AlignLeft,
  AlignCenter,
  AlignRight,
  Play,
  Pause,
  Move,
} from 'lucide-react';

interface BulkTemplateSetupProps {
  baseProject: VideoProject;
  activeLogo: HTMLImageElement | null;
  placementMode: BulkMediaPlacement;
  sequencePreset: 'studio' | AutoAnimationPreset;
  useStudioBgFallback: boolean;
  autoHighlightNumbers: boolean;
  autoHighlightKeywords: boolean;
  mediaPool: BulkMediaAsset[];
  queue: BulkQueueItem[];
  isBatchRendering?: boolean;
  onUpdateProject: React.Dispatch<React.SetStateAction<VideoProject>>;
  onRestoreDefaults: () => void;
}

type SetupSubTab = 'media' | 'panel' | 'branding';
type InteractiveLayer = 'slot' | 'panel' | 'branding' | 'bg';
type HandleId = 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'w' | 'e';

const CANVAS_W = 540;
const CANVAS_H = 960;

const PANEL_FONT_OPTIONS = [
  { value: 'Inter', label: 'Inter' },
  { value: 'Montserrat', label: 'Montserrat' },
  { value: 'Roboto', label: 'Roboto' },
  { value: 'Oswald', label: 'Oswald' },
  { value: 'Georgia', label: 'Georgia' },
  { value: 'monospace', label: 'Monospace' },
];

const HEADING_FONT_OPTIONS = [
  { value: 'Anton', label: 'Anton' },
  { value: 'Bebas Neue', label: 'Bebas Neue' },
  { value: 'Oswald', label: 'Oswald' },
  { value: 'Montserrat', label: 'Montserrat' },
  { value: 'Inter', label: 'Inter' },
];

function isPointInBox(x: number, y: number, b?: RectBox | null): boolean {
  if (!b) return false;
  return x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height;
}

export const BulkTemplateSetup: React.FC<BulkTemplateSetupProps> = ({
  baseProject,
  activeLogo,
  placementMode,
  sequencePreset,
  useStudioBgFallback,
  autoHighlightNumbers,
  autoHighlightKeywords,
  mediaPool,
  queue,
  isBatchRendering = false,
  onUpdateProject,
  onRestoreDefaults,
}) => {
  const [isOpen, setIsOpen] = useState<boolean>(true);
  const [subTab, setSubTab] = useState<SetupSubTab>('media');
  const [syncAllSlots, setSyncAllSlots] = useState<boolean>(true);
  const [editingSlotIdx, setEditingSlotIdx] = useState<0 | 1 | 2>(0);
  const [sampleIndex, setSampleIndex] = useState<number>(0);

  const [isPlayingPreview, setIsPlayingPreview] = useState<boolean>(false);
  const [previewTimeNorm, setPreviewTimeNorm] = useState<number>(0);
  const [selectedLayer, setSelectedLayer] = useState<InteractiveLayer>(
    placementMode === 'background' ? 'bg' : 'slot'
  );
  const [hoveredLayer, setHoveredLayer] = useState<InteractiveLayer | null>(null);
  const [activeDrag, setActiveDrag] = useState<{
    layer: InteractiveLayer;
    mode: 'move' | 'resize';
    handle?: HandleId;
  } | null>(null);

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

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const logoInputRef = useRef<HTMLInputElement>(null);
  const liveLayoutRef = useRef<RenderLayoutInfo | null>(null);
  const playNormRef = useRef<number>(0);
  const lastFrameTimeRef = useRef<number | null>(null);

  const [previewBgEl, setPreviewBgEl] = useState<
    HTMLImageElement | HTMLVideoElement | null
  >(null);
  const [previewOverlayMap, setPreviewOverlayMap] = useState<
    Record<string, HTMLImageElement | HTMLVideoElement>
  >({});

  const isT2 = baseProject.activeTemplate === 'template-2';
  const activeSlot =
    baseProject.imageSequence[editingSlotIdx] || baseProject.imageSequence[0];

  useEffect(() => {
    if (placementMode === 'background' && selectedLayer === 'slot') {
      setSelectedLayer('bg');
    }
  }, [placementMode, selectedLayer]);

  useEffect(() => {
    if (isBatchRendering && isPlayingPreview) {
      setIsPlayingPreview(false);
    }
  }, [isBatchRendering, isPlayingPreview]);

  // Keep sampleIndex valid when queue shrinks
  useEffect(() => {
    if (queue.length > 0 && sampleIndex >= queue.length) {
      setSampleIndex(queue.length - 1);
    }
  }, [queue.length, sampleIndex]);

  const safeSampleIdx =
    queue.length > 0 ? Math.max(0, Math.min(queue.length - 1, sampleIndex)) : 0;

  const sampleQueueItem: BulkQueueItem = useMemo(() => {
    if (queue[safeSampleIdx]) return queue[safeSampleIdx];
    return {
      id: 'preview-sample',
      title: 'Sample Video Title',
      scriptRaw: isT2
        ? baseProject.template2.text.content
        : baseProject.script.text,
      backgroundMedia:
        placementMode === 'background' && mediaPool[0] ? mediaPool[0] : null,
      sequenceMedia:
        placementMode === 'background'
          ? [null, null, null]
          : mediaPool.length > 0
          ? mediaPool.slice(0, Math.max(3, Math.min(8, mediaPool.length)))
          : [null, null, null],
      status: 'pending',
      progressPercent: 0,
    };
  }, [
    queue,
    safeSampleIdx,
    isT2,
    baseProject.template2.text.content,
    baseProject.script.text,
    placementMode,
    mediaPool,
  ]);

  const previewProject = useMemo(
    () =>
      buildBulkProjectFromItem(baseProject, sampleQueueItem, {
        autoHighlightNumbers,
        autoHighlightKeywords,
        useStudioBgFallback,
        sequencePresetOverride: sequencePreset,
      }),
    [
      baseProject,
      sampleQueueItem,
      autoHighlightNumbers,
      autoHighlightKeywords,
      useStudioBgFallback,
      sequencePreset,
    ]
  );

  const previewDurationSec = previewProject.durationSeconds || 8;
  const currentTimeSec = previewTimeNorm * previewDurationSec;

  // Load preview background media element
  const targetBgUrl = previewProject.mediaUrl;
  const targetBgType = previewProject.mediaType;

  useEffect(() => {
    if (!targetBgUrl) {
      setPreviewBgEl(null);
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
        if (!cancelled) setPreviewBgEl(v);
      };
      v.onerror = () => {
        if (!cancelled) setPreviewBgEl(null);
      };
      v.src = targetBgUrl;
      v.load();
    } else {
      const img = new Image();
      img.onload = () => {
        if (!cancelled) setPreviewBgEl(img);
      };
      img.onerror = () => {
        if (!cancelled) setPreviewBgEl(null);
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
  }, [targetBgUrl, targetBgType]);

  // Load all populated sequence slot elements
  const overlaySig = previewProject.imageSequence
    .map((s) => `${s.id}:${s.url}:${s.type}`)
    .join('|');

  useEffect(() => {
    let cancelled = false;
    const createdVideos: HTMLVideoElement[] = [];
    const nextMap: Record<string, HTMLImageElement | HTMLVideoElement> = {};
    const populated = previewProject.imageSequence.filter((s) => !!s.url);

    if (populated.length === 0) {
      setPreviewOverlayMap({});
      return;
    }

    const commit = () => {
      if (!cancelled) setPreviewOverlayMap({ ...nextMap });
    };

    for (const slot of populated) {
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
  }, [overlaySig]);

  // Play/Pause animation loop for preview
  useEffect(() => {
    if (!isOpen || !isPlayingPreview) {
      lastFrameTimeRef.current = null;
      return;
    }
    playNormRef.current = previewTimeNorm;
    let rafId = 0;

    const step = (now: number) => {
      if (lastFrameTimeRef.current !== null) {
        const dt = (now - lastFrameTimeRef.current) / 1000;
        const nextNorm =
          (playNormRef.current + dt / Math.max(1, previewDurationSec)) % 1;
        playNormRef.current = nextNorm;
        setPreviewTimeNorm(nextNorm);
      }
      lastFrameTimeRef.current = now;
      rafId = requestAnimationFrame(step);
    };

    rafId = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(rafId);
      lastFrameTimeRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, isPlayingPreview, previewDurationSec]);

  // Sync HTMLVideoElement play/pause & scrub seeking
  useEffect(() => {
    if (!isOpen) return;
    const syncVideo = (v: HTMLVideoElement) => {
      if (isPlayingPreview) {
        v.play().catch(() => {});
      } else {
        v.pause();
        if (Number.isFinite(v.duration) && v.duration > 0 && !v.seeking) {
          const target = Math.max(
            0,
            Math.min(v.duration - 0.02, currentTimeSec % v.duration)
          );
          if (Math.abs(v.currentTime - target) > 0.05) {
            try {
              v.currentTime = target;
            } catch {
              // ignore
            }
          }
        }
      }
    };
    if (previewBgEl instanceof HTMLVideoElement) syncVideo(previewBgEl);
    for (const el of Object.values(previewOverlayMap)) {
      if (el instanceof HTMLVideoElement) syncVideo(el);
    }
  }, [isOpen, isPlayingPreview, currentTimeSec, previewBgEl, previewOverlayMap]);

  // Compute natural dimensions for accurate overlay bounds
  const bgNatW =
    previewBgEl instanceof HTMLVideoElement
      ? previewBgEl.videoWidth || 1080
      : previewBgEl instanceof HTMLImageElement
      ? previewBgEl.naturalWidth || 1080
      : 1080;
  const bgNatH =
    previewBgEl instanceof HTMLVideoElement
      ? previewBgEl.videoHeight || 1920
      : previewBgEl instanceof HTMLImageElement
      ? previewBgEl.naturalHeight || 1920
      : 1920;

  const overlayNatSizes = useMemo(() => {
    const map: Record<string, { width: number; height: number }> = {};
    for (const slot of previewProject.imageSequence) {
      const el = previewOverlayMap[slot.id];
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
  }, [previewProject.imageSequence, previewOverlayMap]);

  const interactiveEdit = !isPlayingPreview;

  // Render Live 9:16 Template Preview
  useEffect(() => {
    if (!isOpen || isBatchRendering) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    const info = renderCanvasFrame(
      canvas,
      previewProject,
      previewBgEl,
      previewTimeNorm,
      activeLogo,
      previewOverlayMap,
      interactiveEdit
    );
    liveLayoutRef.current = info;

    // Draw crisp guide placeholder rectangle if no slot media is uploaded yet
    const hasAnyOverlay = Object.keys(previewOverlayMap).length > 0;
    if (!hasAnyOverlay && placementMode !== 'background') {
      const ctx = canvas.getContext('2d');
      if (ctx) {
        let guideRect = computeFullCanvasImageRect(
          CANVAS_W,
          CANVAS_H,
          activeSlot,
          1080,
          720
        );
        if (isT2) {
          const t2B = computeTemplate2LayoutBounds(
            CANVAS_W,
            CANVAS_H,
            previewProject,
            currentTimeSec,
            interactiveEdit
          );
          guideRect = computeTemplate2SlotRect(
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
        }
        ctx.save();
        ctx.strokeStyle = 'rgba(250, 204, 21, 0.85)';
        ctx.fillStyle = 'rgba(250, 204, 21, 0.08)';
        ctx.lineWidth = 2;
        ctx.setLineDash([7, 5]);
        ctx.fillRect(guideRect.x, guideRect.y, guideRect.width, guideRect.height);
        ctx.strokeRect(guideRect.x, guideRect.y, guideRect.width, guideRect.height);
        ctx.setLineDash([]);
        ctx.fillStyle = 'rgba(250, 204, 21, 0.95)';
        ctx.font = 'bold 16px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(
          'Drag / Resize Media Slot Here',
          guideRect.x + guideRect.width / 2,
          guideRect.y + guideRect.height / 2
        );
        ctx.restore();
      }
    }
  }, [
    isOpen,
    isBatchRendering,
    previewProject,
    previewBgEl,
    previewOverlayMap,
    activeLogo,
    previewTimeNorm,
    interactiveEdit,
    isT2,
    activeSlot,
    placementMode,
    currentTimeSec,
  ]);

  // Compute current interactive layer bounding boxes (in CANVAS_W x CANVAS_H coordinates)
  const layerBoxes = useMemo(() => {
    const bounds = getCanvasLayerBounds(
      CANVAS_W,
      CANVAS_H,
      previewProject,
      bgNatW,
      bgNatH,
      overlayNatSizes,
      currentTimeSec,
      interactiveEdit
    );

    // Slot box: prefer active populated slot from bounds, fallback to activeSlot geometry
    const populatedSlot =
      previewProject.imageSequence.find((s) => !!s.url && !!bounds.overlayMap[s.id]) ||
      null;
    let slotBox: RectBox | null = populatedSlot
      ? bounds.overlayMap[populatedSlot.id]
      : null;

    if (!slotBox && placementMode !== 'background') {
      if (isT2) {
        const t2B = computeTemplate2LayoutBounds(
          CANVAS_W,
          CANVAS_H,
          previewProject,
          currentTimeSec,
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
      ? baseProject.template2.branding.showBranding
      : baseProject.branding.showBranding;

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
    currentTimeSec,
    interactiveEdit,
    placementMode,
    isT2,
    activeSlot,
    baseProject.template2.branding.showBranding,
    baseProject.branding.showBranding,
  ]);

  const updateSlotFields = useCallback(
    (patch: Partial<ImageSequenceSlot>) => {
      onUpdateProject((prev) => ({
        ...prev,
        imageSequence: prev.imageSequence.map((slot, idx) => {
          if (!syncAllSlots && idx !== editingSlotIdx) return slot;
          return { ...slot, ...patch };
        }),
      }));
    },
    [onUpdateProject, syncAllSlots, editingSlotIdx]
  );

  const updatePanelFields = useCallback(
    (patch: {
      posX?: number;
      posY?: number;
      widthPercent?: number;
      heightPercent?: number;
      panelScale?: number;
      borderRadius?: number;
      opacity?: number;
    }) => {
      onUpdateProject((prev) =>
        isT2
          ? {
              ...prev,
              template2: {
                ...prev.template2,
                panel: { ...prev.template2.panel, ...patch },
                panelTransform: prev.template2.panelTransform
                  ? {
                      ...prev.template2.panelTransform,
                      ...(patch.panelScale !== undefined
                        ? { scale: patch.panelScale }
                        : {}),
                      ...(patch.posX !== undefined ? { posX: patch.posX } : {}),
                      ...(patch.posY !== undefined ? { posY: patch.posY } : {}),
                    }
                  : undefined,
              },
            }
          : {
              ...prev,
              panel: { ...prev.panel, ...patch },
              panelTransform: prev.panelTransform
                ? {
                    ...prev.panelTransform,
                    ...(patch.panelScale !== undefined
                      ? { scale: patch.panelScale }
                      : {}),
                    ...(patch.posX !== undefined ? { posX: patch.posX } : {}),
                    ...(patch.posY !== undefined ? { posY: patch.posY } : {}),
                  }
                : undefined,
            }
      );
    },
    [onUpdateProject, isT2]
  );

  const hitTestCanvas = (cx: number, cy: number): InteractiveLayer => {
    if (
      placementMode !== 'background' &&
      activeSlot.zOrder === 'above-panel' &&
      isPointInBox(cx, cy, layerBoxes.slot)
    ) {
      return 'slot';
    }
    if (
      selectedLayer === 'branding' &&
      isPointInBox(cx, cy, layerBoxes.branding)
    ) {
      return 'branding';
    }
    if (isPointInBox(cx, cy, layerBoxes.branding) && subTab === 'branding') {
      return 'branding';
    }
    if (isPointInBox(cx, cy, layerBoxes.panel)) {
      return 'panel';
    }
    if (
      placementMode !== 'background' &&
      isPointInBox(cx, cy, layerBoxes.slot)
    ) {
      return 'slot';
    }
    return placementMode === 'background' || previewBgEl ? 'bg' : 'slot';
  };

  const beginDrag = (
    e: React.PointerEvent,
    layer: InteractiveLayer,
    mode: 'move' | 'resize',
    handle?: HandleId
  ) => {
    e.preventDefault();
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return;

    if (isPlayingPreview) setIsPlayingPreview(false);
    setSelectedLayer(layer);
    setActiveDrag({ layer, mode, handle });

    // Switch relevant left sub-tab automatically so sliders stay visible!
    if (layer === 'slot' || layer === 'bg') setSubTab('media');
    else if (layer === 'panel') setSubTab('panel');
    else if (layer === 'branding') setSubTab('branding');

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

    const pObj = isT2 ? baseProject.template2.panel : baseProject.panel;
    const bObj = isT2 ? baseProject.template2.branding : baseProject.branding;

    const initPosX =
      layer === 'slot'
        ? activeSlot.posX
        : layer === 'panel'
        ? pObj.posX
        : layer === 'branding'
        ? bObj.logoOffsetX
        : isT2
        ? baseProject.template2.lowerMedia.bgMoveX
        : baseProject.adjust.moveX;

    const initPosY =
      layer === 'slot'
        ? activeSlot.posY
        : layer === 'panel'
        ? pObj.posY
        : layer === 'branding'
        ? bObj.logoOffsetY
        : isT2
        ? baseProject.template2.lowerMedia.bgMoveY
        : baseProject.adjust.moveY;

    const initZoom =
      layer === 'slot'
        ? activeSlot.zoom
        : layer === 'panel'
        ? pObj.panelScale ?? 1
        : layer === 'bg'
        ? isT2
          ? baseProject.template2.lowerMedia.bgScale
          : baseProject.adjust.scale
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
          nextW = Math.max(45, Math.min(100, Math.round(start.initWidthPct + (dx / rect.width) * 200)));
        } else if (h.includes('w')) {
          nextW = Math.max(45, Math.min(100, Math.round(start.initWidthPct - (dx / rect.width) * 200)));
        }

        if (h.includes('s')) {
          nextH = Math.max(20, Math.min(75, Math.round(start.initHeightPct + (dy / rect.height) * 200)));
        } else if (h.includes('n')) {
          nextH = Math.max(20, Math.min(75, Math.round(start.initHeightPct - (dy / rect.height) * 200)));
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
        updateSlotFields({ zoom: nextZoom });
      } else if (activeDrag.layer === 'branding') {
        const nextLogo = Math.max(
          28,
          Math.min(140, Math.round(start.initLogoSize * ratio))
        );
        onUpdateProject((prev) =>
          isT2
            ? {
                ...prev,
                template2: {
                  ...prev.template2,
                  branding: { ...prev.template2.branding, logoSize: nextLogo },
                },
              }
            : {
                ...prev,
                branding: { ...prev.branding, logoSize: nextLogo },
              }
        );
      } else if (activeDrag.layer === 'bg') {
        const nextScale = clampTrackScale(
          Number((start.initZoom * ratio).toFixed(2)),
          0.35,
          3.5
        );
        onUpdateProject((prev) =>
          isT2
            ? {
                ...prev,
                template2: {
                  ...prev.template2,
                  lowerMedia: {
                    ...prev.template2.lowerMedia,
                    bgScale: nextScale,
                    bgTrack: prev.template2.lowerMedia.bgTrack
                      ? { ...prev.template2.lowerMedia.bgTrack, scale: nextScale }
                      : undefined,
                  },
                },
              }
            : {
                ...prev,
                adjust: {
                  ...prev.adjust,
                  scale: nextScale,
                  bgTrack: prev.adjust.bgTrack
                    ? { ...prev.adjust.bgTrack, scale: nextScale }
                    : undefined,
                },
              }
        );
      }
      return;
    }

    // MOVE mode
    if (activeDrag.layer === 'slot') {
      const nextX = Math.round(start.initPosX + (dx / rect.width) * 1080);
      const nextY = Math.round(start.initPosY + (dy / rect.height) * 1920);
      updateSlotFields({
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
      onUpdateProject((prev) =>
        isT2
          ? {
              ...prev,
              template2: {
                ...prev.template2,
                branding: {
                  ...prev.template2.branding,
                  logoOffsetX: nextX,
                  logoOffsetY: nextY,
                },
              },
            }
          : {
              ...prev,
              branding: {
                ...prev.branding,
                logoOffsetX: nextX,
                logoOffsetY: nextY,
              },
            }
      );
    } else if (activeDrag.layer === 'bg') {
      const pctX = (dx / rect.width) * 150;
      const pctY = (dy / rect.height) * 150;
      const nextX = Math.max(-80, Math.min(80, Math.round(start.initPosX + pctX)));
      const nextY = Math.max(-80, Math.min(80, Math.round(start.initPosY + pctY)));
      onUpdateProject((prev) =>
        isT2
          ? {
              ...prev,
              template2: {
                ...prev.template2,
                lowerMedia: {
                  ...prev.template2.lowerMedia,
                  bgMoveX: nextX,
                  bgMoveY: nextY,
                  bgTrack: prev.template2.lowerMedia.bgTrack
                    ? { ...prev.template2.lowerMedia.bgTrack, posX: nextX, posY: nextY }
                    : undefined,
                },
              },
            }
          : {
              ...prev,
              adjust: {
                ...prev.adjust,
                moveX: nextX,
                moveY: nextY,
                bgTrack: prev.adjust.bgTrack
                  ? { ...prev.adjust.bgTrack, posX: nextX, posY: nextY }
                  : undefined,
              },
            }
      );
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

  // Smooth wheel resize on the interactive preview canvas
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const factor = e.deltaY < 0 ? 1.07 : 1 / 1.07;

      if (selectedLayer === 'slot') {
        const nextZoom = clampZoom(
          Number((activeSlot.zoom * factor).toFixed(2)),
          0.15,
          4.5
        );
        updateSlotFields({ zoom: nextZoom });
      } else if (selectedLayer === 'panel') {
        const p = isT2 ? baseProject.template2.panel : baseProject.panel;
        const delta = e.deltaY < 0 ? 2 : -2;
        updatePanelFields({
          widthPercent: Math.max(45, Math.min(100, p.widthPercent + delta)),
          heightPercent: Math.max(20, Math.min(75, p.heightPercent + delta)),
        });
      } else if (selectedLayer === 'branding') {
        const curSize = isT2
          ? baseProject.template2.branding.logoSize
          : baseProject.branding.logoSize;
        const nextSize = Math.max(
          28,
          Math.min(140, Math.round(curSize * factor))
        );
        onUpdateProject((prev) =>
          isT2
            ? {
                ...prev,
                template2: {
                  ...prev.template2,
                  branding: { ...prev.template2.branding, logoSize: nextSize },
                },
              }
            : {
                ...prev,
                branding: { ...prev.branding, logoSize: nextSize },
              }
        );
      } else if (selectedLayer === 'bg') {
        const curScale = isT2
          ? baseProject.template2.lowerMedia.bgScale
          : baseProject.adjust.scale;
        const nextScale = clampTrackScale(
          Number((curScale * factor).toFixed(2)),
          0.35,
          3.5
        );
        onUpdateProject((prev) =>
          isT2
            ? {
                ...prev,
                template2: {
                  ...prev.template2,
                  lowerMedia: {
                    ...prev.template2.lowerMedia,
                    bgScale: nextScale,
                  },
                },
              }
            : {
                ...prev,
                adjust: { ...prev.adjust, scale: nextScale },
              }
        );
      }
    };

    vp.addEventListener('wheel', onWheel, { passive: false });
    return () => vp.removeEventListener('wheel', onWheel);
  }, [
    selectedLayer,
    activeSlot.zoom,
    isT2,
    baseProject.template2.panel,
    baseProject.panel,
    baseProject.template2.branding.logoSize,
    baseProject.branding.logoSize,
    baseProject.template2.lowerMedia.bgScale,
    baseProject.adjust.scale,
    updateSlotFields,
    updatePanelFields,
    onUpdateProject,
  ]);

  const applyPanelPreset = (preset: 'top' | 'upper' | 'center' | 'lower' | 'bottom') => {
    if (isT2) {
      const map: Record<typeof preset, { posY: number; heightPercent: number }> = {
        top: { posY: -4, heightPercent: 44 },
        upper: { posY: 0, heightPercent: 48 },
        center: { posY: 22, heightPercent: 44 },
        lower: { posY: 42, heightPercent: 42 },
        bottom: { posY: 50, heightPercent: 40 },
      };
      const cfg = map[preset];
      updatePanelFields({ posX: 0, posY: cfg.posY, heightPercent: cfg.heightPercent });
    } else {
      const map: Record<typeof preset, { posY: number; heightPercent: number }> = {
        top: { posY: -46, heightPercent: 42 },
        upper: { posY: -22, heightPercent: 48 },
        center: { posY: 0, heightPercent: 46 },
        lower: { posY: 22, heightPercent: 46 },
        bottom: { posY: 44, heightPercent: 42 },
      };
      const cfg = map[preset];
      updatePanelFields({ posX: 0, posY: cfg.posY, heightPercent: cfg.heightPercent });
    }
  };

  const applySlotPositionPreset = (
    preset: 'bottom-center' | 'center' | 'top-center' | 'full-cover' | 'reset'
  ) => {
    if (preset === 'bottom-center') {
      updateSlotFields({ posX: 0, posY: 0, baseScalePercent: 88, zoom: 1.0 });
    } else if (preset === 'center') {
      updateSlotFields({ posX: 0, posY: -480, baseScalePercent: 95, zoom: 1.05 });
    } else if (preset === 'top-center') {
      updateSlotFields({ posX: 0, posY: -940, baseScalePercent: 90, zoom: 1.0 });
    } else if (preset === 'full-cover') {
      updateSlotFields({ posX: 0, posY: -480, baseScalePercent: 185, zoom: 1.4 });
    } else {
      updateSlotFields({
        posX: 0,
        posY: 0,
        baseScalePercent: 88,
        zoom: 1.0,
        borderRadius: 20,
      });
    }
  };

  const handleLogoFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !file.type.startsWith('image/')) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') return;
      const dataUrl = reader.result;
      onUpdateProject((prev) =>
        isT2
          ? {
              ...prev,
              template2: {
                ...prev.template2,
                branding: {
                  ...prev.template2.branding,
                  logoDataUrl: dataUrl,
                  logoName: file.name,
                  showBranding: true,
                },
              },
            }
          : {
              ...prev,
              branding: {
                ...prev.branding,
                logoDataUrl: dataUrl,
                logoName: file.name,
                showBranding: true,
              },
            }
      );
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const currentBrandingLogo = isT2
    ? baseProject.template2.branding.logoDataUrl
    : baseProject.branding.logoDataUrl;

  const activeSelectionBox = layerBoxes[selectedLayer];

  const layerColorClass =
    selectedLayer === 'slot'
      ? { border: 'border-amber-400', bg: 'bg-amber-400', label: 'Media Slot' }
      : selectedLayer === 'panel'
      ? { border: 'border-rose-500', bg: 'bg-rose-500', label: 'Text Panel' }
      : selectedLayer === 'branding'
      ? { border: 'border-sky-400', bg: 'bg-sky-400', label: 'Logo Header' }
      : { border: 'border-emerald-400', bg: 'bg-emerald-400', label: 'Background' };

  const activeReadout =
    selectedLayer === 'slot'
      ? `${Math.round(activeSlot.zoom * 100)}% (${Math.round(activeSlot.posX)}, ${Math.round(activeSlot.posY)})`
      : selectedLayer === 'panel'
      ? `${(isT2 ? baseProject.template2.panel : baseProject.panel).widthPercent}% × ${(isT2 ? baseProject.template2.panel : baseProject.panel).heightPercent}%`
      : selectedLayer === 'branding'
      ? `Logo ${isT2 ? baseProject.template2.branding.logoSize : baseProject.branding.logoSize}px`
      : `Bg ${Math.round((isT2 ? baseProject.template2.lowerMedia.bgScale : baseProject.adjust.scale) * 100)}%`;

  return (
    <div className="bg-neutral-900 border border-neutral-800 rounded-xl overflow-hidden">
      {/* Collapsible Header */}
      <div className="px-5 py-3.5 border-b border-neutral-800 flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={() => setIsOpen((v) => !v)}
          className="flex items-center gap-2.5 text-left cursor-pointer"
        >
          <LayoutTemplate className="w-4 h-4 text-amber-400 shrink-0" />
          <div>
            <h2 className="text-sm font-bold text-neutral-100">
              Template & Media Layout Setup (Drag & Resize with Mouse)
            </h2>
            <p className="text-xs text-neutral-400">
              Drag & resize image, black panel, and logo directly with your mouse on the 9:16 preview — applies to all videos.
            </p>
          </div>
          {isOpen ? (
            <ChevronUp className="w-4 h-4 text-neutral-400 ml-1" />
          ) : (
            <ChevronDown className="w-4 h-4 text-neutral-400 ml-1" />
          )}
        </button>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onRestoreDefaults}
            className="px-2.5 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-xs text-neutral-200 flex items-center gap-1.5 cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5 text-amber-400" />
            <span>Reset Template</span>
          </button>
          <button
            type="button"
            onClick={() => setIsOpen((v) => !v)}
            className="px-3 py-1.5 rounded-lg bg-neutral-950 border border-neutral-800 hover:border-neutral-700 text-xs font-medium text-neutral-200 cursor-pointer"
          >
            {isOpen ? 'Collapse' : 'Configure Layout'}
          </button>
        </div>
      </div>

      {isOpen && (
        <div className="p-5 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left 7 cols: Controls */}
          <div className="lg:col-span-7 space-y-4">
            {/* Sub-Tabs */}
            <div className="flex items-center gap-1 bg-neutral-950 p-1 rounded-lg border border-neutral-800 overflow-x-auto">
              <button
                type="button"
                onClick={() => setSubTab('media')}
                className={`flex-1 py-1.5 px-3 rounded-md text-xs font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors ${
                  subTab === 'media'
                    ? 'bg-amber-400 text-black'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                <ImageIcon className="w-3.5 h-3.5" />
                <span>Media Position & Size</span>
              </button>
              <button
                type="button"
                onClick={() => setSubTab('panel')}
                className={`flex-1 py-1.5 px-3 rounded-md text-xs font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors ${
                  subTab === 'panel'
                    ? 'bg-rose-600 text-white'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                <Square className="w-3.5 h-3.5" />
                <span>Panel & Text Position</span>
              </button>
              <button
                type="button"
                onClick={() => setSubTab('branding')}
                className={`flex-1 py-1.5 px-3 rounded-md text-xs font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors ${
                  subTab === 'branding'
                    ? 'bg-rose-600 text-white'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                <ShieldAlert className="w-3.5 h-3.5" />
                <span>Branding & Heading</span>
              </button>
            </div>

            {/* TAB 1: MEDIA POSITION & SIZE */}
            {subTab === 'media' && (
              <div className="space-y-4">
                <div className="bg-neutral-950/70 border border-neutral-800 rounded-xl p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-xs font-bold text-amber-400">
                      Sequence Image Position & Size
                    </div>
                    <div className="flex items-center gap-3">
                      <label className="flex items-center gap-1.5 text-[11px] text-neutral-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={syncAllSlots}
                          onChange={(e) => setSyncAllSlots(e.target.checked)}
                          className="accent-amber-400 rounded"
                        />
                        <span>Apply to all slots</span>
                      </label>
                      {!syncAllSlots && (
                        <div className="flex items-center gap-1">
                          {([0, 1, 2] as const).map((i) => (
                            <button
                              key={i}
                              type="button"
                              onClick={() => setEditingSlotIdx(i)}
                              className={`px-2 py-0.5 rounded text-[10px] font-semibold cursor-pointer ${
                                editingSlotIdx === i
                                  ? 'bg-amber-400 text-black'
                                  : 'bg-neutral-800 text-neutral-300'
                              }`}
                            >
                              S{i + 1}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  {!isT2 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] text-neutral-400 mr-1">
                        Quick Position:
                      </span>
                      {(
                        [
                          { id: 'bottom-center', label: 'Bottom Area' },
                          { id: 'center', label: 'Center' },
                          { id: 'top-center', label: 'Top Area' },
                          { id: 'full-cover', label: 'Full Screen' },
                          { id: 'reset', label: 'Reset' },
                        ] as const
                      ).map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => applySlotPositionPreset(p.id)}
                          className="px-2.5 py-1 rounded bg-neutral-900 hover:bg-neutral-800 border border-neutral-800 text-[11px] text-neutral-200 cursor-pointer"
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <div className="flex justify-between text-[11px] mb-1">
                        <span className="text-neutral-400">
                          Media Horizontal (Pos X)
                        </span>
                        <span className="text-neutral-200 font-mono tabular-nums">
                          {Math.round(activeSlot.posX)}px
                        </span>
                      </div>
                      <input
                        type="range"
                        min={-500}
                        max={500}
                        step={5}
                        value={activeSlot.posX}
                        onChange={(e) =>
                          updateSlotFields({ posX: Number(e.target.value) })
                        }
                        className="w-full accent-amber-400 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                      />
                    </div>

                    <div>
                      <div className="flex justify-between text-[11px] mb-1">
                        <span className="text-neutral-400">
                          Media Vertical (Pos Y)
                        </span>
                        <span className="text-neutral-200 font-mono tabular-nums">
                          {Math.round(activeSlot.posY)}px
                        </span>
                      </div>
                      <input
                        type="range"
                        min={-1100}
                        max={700}
                        step={5}
                        value={activeSlot.posY}
                        onChange={(e) =>
                          updateSlotFields({ posY: Number(e.target.value) })
                        }
                        className="w-full accent-amber-400 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                      />
                    </div>

                    <div>
                      <div className="flex justify-between text-[11px] mb-1">
                        <span className="text-neutral-400">Media Base Size</span>
                        <span className="text-neutral-200 font-mono tabular-nums">
                          {activeSlot.baseScalePercent}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min={20}
                        max={200}
                        step={2}
                        value={activeSlot.baseScalePercent}
                        onChange={(e) =>
                          updateSlotFields({
                            baseScalePercent: Number(e.target.value),
                          })
                        }
                        className="w-full accent-amber-400 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                      />
                    </div>

                    <div>
                      <div className="flex justify-between text-[11px] mb-1">
                        <span className="text-neutral-400">Zoom Scale</span>
                        <span className="text-neutral-200 font-mono tabular-nums">
                          {Math.round(activeSlot.zoom * 100)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0.15}
                        max={4.5}
                        step={0.05}
                        value={activeSlot.zoom}
                        onChange={(e) =>
                          updateSlotFields({ zoom: Number(e.target.value) })
                        }
                        className="w-full accent-amber-400 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                    <div>
                      <label className="text-[11px] text-neutral-400 block mb-1">
                        Layer Order (vs Black Panel)
                      </label>
                      <div className="grid grid-cols-2 gap-1 bg-neutral-900 p-1 rounded-lg border border-neutral-800">
                        <button
                          type="button"
                          onClick={() =>
                            updateSlotFields({ zOrder: 'below-panel' })
                          }
                          className={`py-1 rounded text-[11px] font-medium cursor-pointer ${
                            activeSlot.zOrder === 'below-panel'
                              ? 'bg-amber-400 text-black font-semibold'
                              : 'text-neutral-400 hover:text-white'
                          }`}
                        >
                          Behind Panel
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            updateSlotFields({ zOrder: 'above-panel' })
                          }
                          className={`py-1 rounded text-[11px] font-medium cursor-pointer ${
                            activeSlot.zOrder === 'above-panel'
                              ? 'bg-amber-400 text-black font-semibold'
                              : 'text-neutral-400 hover:text-white'
                          }`}
                        >
                          Above Panel
                        </button>
                      </div>
                    </div>

                    <div>
                      <div className="flex justify-between text-[11px] mb-1">
                        <span className="text-neutral-400">
                          Image Corner Radius
                        </span>
                        <span className="text-neutral-200 font-mono tabular-nums">
                          {activeSlot.borderRadius}px
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={80}
                        step={2}
                        value={activeSlot.borderRadius}
                        onChange={(e) =>
                          updateSlotFields({
                            borderRadius: Number(e.target.value),
                          })
                        }
                        className="w-full accent-amber-400 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-4 pt-1">
                    <label className="flex items-center gap-1.5 text-xs text-neutral-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={activeSlot.shadow}
                        onChange={(e) =>
                          updateSlotFields({ shadow: e.target.checked })
                        }
                        className="accent-amber-400 rounded"
                      />
                      <span>Drop Shadow</span>
                    </label>
                    <label className="flex items-center gap-1.5 text-xs text-neutral-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={activeSlot.borderEnabled}
                        onChange={(e) =>
                          updateSlotFields({ borderEnabled: e.target.checked })
                        }
                        className="accent-amber-400 rounded"
                      />
                      <span>Subtle Frame Border</span>
                    </label>
                  </div>
                </div>

                {/* Background Media / Template 2 Lower Zone Controls */}
                <div className="bg-neutral-950/70 border border-neutral-800 rounded-xl p-4 space-y-3">
                  <div className="text-xs font-bold text-rose-400">
                    {isT2
                      ? 'Template 2 · Lower Split Media Zone & Blue Dividers'
                      : 'Background Footage Fit & Position'}
                  </div>

                  {isT2 ? (
                    <>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <div className="flex justify-between text-[11px] mb-1">
                            <span className="text-neutral-400">
                              Lower Media Height
                            </span>
                            <span className="text-neutral-200 font-mono tabular-nums">
                              {baseProject.template2.lowerMedia.heightPercent}%
                            </span>
                          </div>
                          <input
                            type="range"
                            min={35}
                            max={70}
                            value={baseProject.template2.lowerMedia.heightPercent}
                            onChange={(e) =>
                              onUpdateProject((prev) => ({
                                ...prev,
                                template2: {
                                  ...prev.template2,
                                  lowerMedia: {
                                    ...prev.template2.lowerMedia,
                                    heightPercent: Number(e.target.value),
                                  },
                                },
                              }))
                            }
                            className="w-full accent-sky-400 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                          />
                        </div>

                        <div>
                          <label className="text-[11px] text-neutral-400 block mb-1">
                            Slot Fit in Lower Half
                          </label>
                          <div className="grid grid-cols-2 gap-1 bg-neutral-900 p-1 rounded-lg border border-neutral-800">
                            {(['cover', 'contain'] as const).map((m) => (
                              <button
                                key={m}
                                type="button"
                                onClick={() =>
                                  onUpdateProject((prev) => ({
                                    ...prev,
                                    template2: {
                                      ...prev.template2,
                                      lowerMedia: {
                                        ...prev.template2.lowerMedia,
                                        slotBaseFill: m,
                                      },
                                    },
                                  }))
                                }
                                className={`py-1 rounded text-[11px] font-medium capitalize cursor-pointer ${
                                  baseProject.template2.lowerMedia.slotBaseFill ===
                                  m
                                    ? 'bg-sky-500 text-black font-semibold'
                                    : 'text-neutral-400 hover:text-white'
                                }`}
                              >
                                {m === 'cover' ? 'Fill (Cover)' : 'Fit Whole'}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-3 pt-1">
                        <label className="flex items-center gap-2 text-xs text-neutral-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={baseProject.template2.accents.dividerEnabled}
                            onChange={(e) =>
                              onUpdateProject((prev) => ({
                                ...prev,
                                template2: {
                                  ...prev.template2,
                                  accents: {
                                    ...prev.template2.accents,
                                    dividerEnabled: e.target.checked,
                                  },
                                },
                              }))
                            }
                            className="accent-sky-400 rounded"
                          />
                          <span>Center Blue Divider</span>
                        </label>
                        <label className="flex items-center gap-2 text-xs text-neutral-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={
                              baseProject.template2.accents.bottomAccentEnabled
                            }
                            onChange={(e) =>
                              onUpdateProject((prev) => ({
                                ...prev,
                                template2: {
                                  ...prev.template2,
                                  accents: {
                                    ...prev.template2.accents,
                                    bottomAccentEnabled: e.target.checked,
                                  },
                                },
                              }))
                            }
                            className="accent-sky-400 rounded"
                          />
                          <span>Bottom Accent Bar</span>
                        </label>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] text-neutral-400">
                          Background Fit Mode:
                        </span>
                        <div className="flex items-center gap-1 bg-neutral-900 p-1 rounded-lg border border-neutral-800">
                          {(
                            [
                              { id: 'fill', label: 'Fill' },
                              { id: 'fit', label: 'Fit Whole' },
                              { id: 'custom', label: 'Custom' },
                            ] as { id: BackgroundFitMode; label: string }[]
                          ).map((m) => (
                            <button
                              key={m.id}
                              type="button"
                              onClick={() =>
                                onUpdateProject((prev) => ({
                                  ...prev,
                                  adjust: { ...prev.adjust, fitMode: m.id },
                                }))
                              }
                              className={`px-2.5 py-1 rounded text-[11px] font-medium cursor-pointer ${
                                (baseProject.adjust.fitMode || 'fill') === m.id
                                  ? 'bg-rose-600 text-white'
                                  : 'text-neutral-400 hover:text-white'
                              }`}
                            >
                              {m.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div>
                          <div className="flex justify-between text-[11px] mb-1">
                            <span className="text-neutral-400">Bg Zoom</span>
                            <span className="text-neutral-200 font-mono tabular-nums">
                              {Math.round(baseProject.adjust.scale * 100)}%
                            </span>
                          </div>
                          <input
                            type="range"
                            min={0.4}
                            max={2.5}
                            step={0.05}
                            value={baseProject.adjust.scale}
                            onChange={(e) => {
                              const val = Number(e.target.value);
                              onUpdateProject((prev) => ({
                                ...prev,
                                adjust: {
                                  ...prev.adjust,
                                  scale: val,
                                  bgTrack: prev.adjust.bgTrack
                                    ? { ...prev.adjust.bgTrack, scale: val }
                                    : undefined,
                                },
                              }));
                            }}
                            className="w-full accent-rose-600 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                          />
                        </div>

                        <div>
                          <div className="flex justify-between text-[11px] mb-1">
                            <span className="text-neutral-400">Bg Pos X</span>
                            <span className="text-neutral-200 font-mono tabular-nums">
                              {baseProject.adjust.moveX}%
                            </span>
                          </div>
                          <input
                            type="range"
                            min={-60}
                            max={60}
                            value={baseProject.adjust.moveX}
                            onChange={(e) => {
                              const val = Number(e.target.value);
                              onUpdateProject((prev) => ({
                                ...prev,
                                adjust: {
                                  ...prev.adjust,
                                  moveX: val,
                                  bgTrack: prev.adjust.bgTrack
                                    ? { ...prev.adjust.bgTrack, posX: val }
                                    : undefined,
                                },
                              }));
                            }}
                            className="w-full accent-rose-600 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                          />
                        </div>

                        <div>
                          <div className="flex justify-between text-[11px] mb-1">
                            <span className="text-neutral-400">Bg Pos Y</span>
                            <span className="text-neutral-200 font-mono tabular-nums">
                              {baseProject.adjust.moveY}%
                            </span>
                          </div>
                          <input
                            type="range"
                            min={-60}
                            max={60}
                            value={baseProject.adjust.moveY}
                            onChange={(e) => {
                              const val = Number(e.target.value);
                              onUpdateProject((prev) => ({
                                ...prev,
                                adjust: {
                                  ...prev.adjust,
                                  moveY: val,
                                  bgTrack: prev.adjust.bgTrack
                                    ? { ...prev.adjust.bgTrack, posY: val }
                                    : undefined,
                                },
                              }));
                            }}
                            className="w-full accent-rose-600 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                          />
                        </div>
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}

            {/* TAB 2: PANEL & TEXT POSITION */}
            {subTab === 'panel' && (
              <div className="space-y-4">
                <div className="bg-neutral-950/70 border border-neutral-800 rounded-xl p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-bold text-rose-400">
                      Black Text Panel Placement & Size
                    </span>
                    <div className="flex flex-wrap gap-1">
                      {(
                        [
                          { id: 'top', label: 'Top' },
                          { id: 'upper', label: 'Upper' },
                          { id: 'center', label: 'Center' },
                          { id: 'lower', label: 'Lower' },
                          { id: 'bottom', label: 'Bottom' },
                        ] as const
                      ).map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => applyPanelPreset(p.id)}
                          className="px-2 py-1 rounded bg-neutral-900 hover:bg-neutral-800 border border-neutral-800 text-[10px] text-neutral-200 cursor-pointer"
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {(() => {
                    const p = isT2
                      ? baseProject.template2.panel
                      : baseProject.panel;
                    return (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <div className="flex justify-between text-[11px] mb-1">
                            <span className="text-neutral-400">
                              Panel Vertical (Pos Y)
                            </span>
                            <span className="text-neutral-200 font-mono tabular-nums">
                              {p.posY}%
                            </span>
                          </div>
                          <input
                            type="range"
                            min={-50}
                            max={50}
                            value={p.posY}
                            onChange={(e) =>
                              updatePanelFields({ posY: Number(e.target.value) })
                            }
                            className="w-full accent-rose-600 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                          />
                        </div>

                        <div>
                          <div className="flex justify-between text-[11px] mb-1">
                            <span className="text-neutral-400">
                              Panel Horizontal (Pos X)
                            </span>
                            <span className="text-neutral-200 font-mono tabular-nums">
                              {p.posX}%
                            </span>
                          </div>
                          <input
                            type="range"
                            min={-50}
                            max={50}
                            value={p.posX}
                            onChange={(e) =>
                              updatePanelFields({ posX: Number(e.target.value) })
                            }
                            className="w-full accent-rose-600 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                          />
                        </div>

                        <div>
                          <div className="flex justify-between text-[11px] mb-1">
                            <span className="text-neutral-400">Panel Width</span>
                            <span className="text-neutral-200 font-mono tabular-nums">
                              {p.widthPercent}%
                            </span>
                          </div>
                          <input
                            type="range"
                            min={45}
                            max={100}
                            value={p.widthPercent}
                            onChange={(e) =>
                              updatePanelFields({
                                widthPercent: Number(e.target.value),
                              })
                            }
                            className="w-full accent-rose-600 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                          />
                        </div>

                        <div>
                          <div className="flex justify-between text-[11px] mb-1">
                            <span className="text-neutral-400">Panel Height</span>
                            <span className="text-neutral-200 font-mono tabular-nums">
                              {p.heightPercent}%
                            </span>
                          </div>
                          <input
                            type="range"
                            min={20}
                            max={75}
                            value={p.heightPercent}
                            onChange={(e) =>
                              updatePanelFields({
                                heightPercent: Number(e.target.value),
                              })
                            }
                            className="w-full accent-rose-600 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                          />
                        </div>

                        <div>
                          <div className="flex justify-between text-[11px] mb-1">
                            <span className="text-neutral-400">
                              Panel Opacity
                            </span>
                            <span className="text-neutral-200 font-mono tabular-nums">
                              {Math.round(p.opacity * 100)}%
                            </span>
                          </div>
                          <input
                            type="range"
                            min={0.3}
                            max={1}
                            step={0.02}
                            value={p.opacity}
                            onChange={(e) =>
                              updatePanelFields({
                                opacity: Number(e.target.value),
                              })
                            }
                            className="w-full accent-rose-600 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                          />
                        </div>

                        <div>
                          <div className="flex justify-between text-[11px] mb-1">
                            <span className="text-neutral-400">
                              Corner Radius
                            </span>
                            <span className="text-neutral-200 font-mono tabular-nums">
                              {p.borderRadius}px
                            </span>
                          </div>
                          <input
                            type="range"
                            min={0}
                            max={60}
                            value={p.borderRadius}
                            onChange={(e) =>
                              updatePanelFields({
                                borderRadius: Number(e.target.value),
                              })
                            }
                            className="w-full accent-rose-600 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                          />
                        </div>
                      </div>
                    );
                  })()}
                </div>

                {/* Script Typography & Text Offsets */}
                <div className="bg-neutral-950/70 border border-neutral-800 rounded-xl p-4 space-y-3">
                  <div className="text-xs font-bold text-neutral-200">
                    Script Text Font, Size & Alignment
                  </div>

                  {(() => {
                    const fontFamily = isT2
                      ? baseProject.template2.text.fontFamily
                      : baseProject.script.fontFamily;
                    const fontSize = isT2
                      ? baseProject.template2.text.fontSize
                      : baseProject.script.fontSize;
                    const textAlign = isT2
                      ? baseProject.template2.text.textAlign
                      : baseProject.script.textAlign;
                    const autoFitText = isT2
                      ? baseProject.template2.text.autoFitText
                      : baseProject.script.autoFitText;

                    const updateTextStyle = (patch: {
                      fontFamily?: string;
                      fontSize?: number;
                      textAlign?: 'left' | 'center' | 'right';
                      autoFitText?: boolean;
                    }) => {
                      onUpdateProject((prev) =>
                        isT2
                          ? {
                              ...prev,
                              template2: {
                                ...prev.template2,
                                text: { ...prev.template2.text, ...patch },
                              },
                            }
                          : {
                              ...prev,
                              script: { ...prev.script, ...patch },
                            }
                      );
                    };

                    return (
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                        <div>
                          <label className="text-[11px] text-neutral-400 block mb-1">
                            Font Family
                          </label>
                          <select
                            value={fontFamily}
                            onChange={(e) =>
                              updateTextStyle({ fontFamily: e.target.value })
                            }
                            className="w-full bg-neutral-900 border border-neutral-800 rounded-lg px-2.5 py-1.5 text-xs text-neutral-200"
                          >
                            {PANEL_FONT_OPTIONS.map((f) => (
                              <option key={f.value} value={f.value}>
                                {f.label}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div>
                          <div className="flex justify-between text-[11px] mb-1">
                            <span className="text-neutral-400">Text Size</span>
                            <span className="text-neutral-200 font-mono tabular-nums">
                              {fontSize}px
                            </span>
                          </div>
                          <input
                            type="range"
                            min={20}
                            max={56}
                            value={fontSize}
                            onChange={(e) =>
                              updateTextStyle({
                                fontSize: Number(e.target.value),
                              })
                            }
                            className="w-full accent-rose-600 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                          />
                        </div>

                        <div>
                          <label className="text-[11px] text-neutral-400 block mb-1">
                            Text Alignment
                          </label>
                          <div className="flex items-center gap-1 bg-neutral-900 p-1 rounded-lg border border-neutral-800">
                            {(['left', 'center', 'right'] as const).map((al) => (
                              <button
                                key={al}
                                type="button"
                                onClick={() => updateTextStyle({ textAlign: al })}
                                className={`flex-1 py-1 rounded flex items-center justify-center cursor-pointer ${
                                  textAlign === al
                                    ? 'bg-rose-600 text-white'
                                    : 'text-neutral-400 hover:text-white'
                                }`}
                              >
                                {al === 'left' && (
                                  <AlignLeft className="w-3.5 h-3.5" />
                                )}
                                {al === 'center' && (
                                  <AlignCenter className="w-3.5 h-3.5" />
                                )}
                                {al === 'right' && (
                                  <AlignRight className="w-3.5 h-3.5" />
                                )}
                              </button>
                            ))}
                          </div>
                        </div>

                        <label className="sm:col-span-3 flex items-center gap-2 text-xs text-neutral-300 cursor-pointer pt-1">
                          <input
                            type="checkbox"
                            checked={autoFitText}
                            onChange={(e) =>
                              updateTextStyle({
                                autoFitText: e.target.checked,
                              })
                            }
                            className="accent-rose-600 rounded"
                          />
                          <span>
                            Auto-fit long scripts inside the black panel automatically
                          </span>
                        </label>
                      </div>
                    );
                  })()}
                </div>
              </div>
            )}

            {/* TAB 3: BRANDING & HEADING */}
            {subTab === 'branding' && (
              <div className="space-y-4">
                <input
                  ref={logoInputRef}
                  type="file"
                  accept="image/*"
                  onChange={handleLogoFileChange}
                  className="hidden"
                />

                <div className="bg-neutral-950/70 border border-neutral-800 rounded-xl p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-amber-400">
                      Channel Logo & Name Header
                    </span>
                    <label className="flex items-center gap-1.5 text-xs text-neutral-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={
                          isT2
                            ? baseProject.template2.branding.showBranding
                            : baseProject.branding.showBranding
                        }
                        onChange={(e) => {
                          const checked = e.target.checked;
                          onUpdateProject((prev) =>
                            isT2
                              ? {
                                  ...prev,
                                  template2: {
                                    ...prev.template2,
                                    branding: {
                                      ...prev.template2.branding,
                                      showBranding: checked,
                                    },
                                  },
                                }
                              : {
                                  ...prev,
                                  branding: {
                                    ...prev.branding,
                                    showBranding: checked,
                                  },
                                }
                          );
                        }}
                        className="accent-rose-600 rounded"
                      />
                      <span>Show Branding</span>
                    </label>
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    {currentBrandingLogo ? (
                      <div className="flex items-center gap-2 bg-neutral-900 border border-neutral-800 rounded-lg p-2">
                        <img
                          src={currentBrandingLogo}
                          alt="Channel logo"
                          className="w-10 h-10 object-contain rounded bg-black"
                        />
                        <button
                          type="button"
                          onClick={() => logoInputRef.current?.click()}
                          className="px-2 py-1 rounded bg-neutral-800 hover:bg-neutral-700 text-[11px] text-neutral-200 cursor-pointer"
                        >
                          Replace
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            onUpdateProject((prev) =>
                              isT2
                                ? {
                                    ...prev,
                                    template2: {
                                      ...prev.template2,
                                      branding: {
                                        ...prev.template2.branding,
                                        logoDataUrl: null,
                                        logoName: '',
                                      },
                                    },
                                  }
                                : {
                                    ...prev,
                                    branding: {
                                      ...prev.branding,
                                      logoDataUrl: null,
                                      logoName: '',
                                    },
                                  }
                            )
                          }
                          className="p-1 text-neutral-400 hover:text-rose-400 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => logoInputRef.current?.click()}
                        className="px-3 py-2 rounded-lg border border-dashed border-neutral-700 hover:border-amber-400 text-xs text-neutral-200 flex items-center gap-1.5 cursor-pointer"
                      >
                        <Upload className="w-3.5 h-3.5 text-amber-400" />
                        <span>Upload Channel Logo</span>
                      </button>
                    )}

                    <div className="flex-1 min-w-[160px]">
                      <label className="text-[11px] text-neutral-400 block mb-1">
                        Channel Name
                      </label>
                      <input
                        type="text"
                        value={
                          isT2
                            ? baseProject.template2.branding.channelName
                            : baseProject.branding.channelName
                        }
                        onChange={(e) => {
                          const val = e.target.value;
                          onUpdateProject((prev) =>
                            isT2
                              ? {
                                  ...prev,
                                  template2: {
                                    ...prev.template2,
                                    branding: {
                                      ...prev.template2.branding,
                                      channelName: val,
                                    },
                                  },
                                }
                              : {
                                  ...prev,
                                  branding: { ...prev.branding, channelName: val },
                                }
                          );
                        }}
                        className="w-full bg-neutral-900 border border-neutral-800 rounded-lg px-2.5 py-1.5 text-xs font-bold text-white"
                      />
                    </div>

                    {isT2 && (
                      <div className="flex-1 min-w-[140px]">
                        <label className="text-[11px] text-neutral-400 block mb-1">
                          Handle / Subtitle
                        </label>
                        <input
                          type="text"
                          value={baseProject.template2.branding.subtitle}
                          onChange={(e) => {
                            const val = e.target.value;
                            onUpdateProject((prev) => ({
                              ...prev,
                              template2: {
                                ...prev.template2,
                                branding: {
                                  ...prev.template2.branding,
                                  subtitle: val,
                                },
                              },
                            }));
                          }}
                          className="w-full bg-neutral-900 border border-neutral-800 rounded-lg px-2.5 py-1.5 text-xs text-neutral-200"
                        />
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
                    <div>
                      <div className="flex justify-between text-[11px] mb-1">
                        <span className="text-neutral-400">Logo Size</span>
                        <span className="text-neutral-200 font-mono tabular-nums">
                          {isT2
                            ? baseProject.template2.branding.logoSize
                            : baseProject.branding.logoSize}
                          px
                        </span>
                      </div>
                      <input
                        type="range"
                        min={28}
                        max={140}
                        value={
                          isT2
                            ? baseProject.template2.branding.logoSize
                            : baseProject.branding.logoSize
                        }
                        onChange={(e) => {
                          const val = Number(e.target.value);
                          onUpdateProject((prev) =>
                            isT2
                              ? {
                                  ...prev,
                                  template2: {
                                    ...prev.template2,
                                    branding: {
                                      ...prev.template2.branding,
                                      logoSize: val,
                                    },
                                  },
                                }
                              : {
                                  ...prev,
                                  branding: { ...prev.branding, logoSize: val },
                                }
                          );
                        }}
                        className="w-full accent-amber-400 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                      />
                    </div>

                    <div>
                      <div className="flex justify-between text-[11px] mb-1">
                        <span className="text-neutral-400">Header Offset X</span>
                        <span className="text-neutral-200 font-mono tabular-nums">
                          {isT2
                            ? baseProject.template2.branding.logoOffsetX
                            : baseProject.branding.logoOffsetX}
                          px
                        </span>
                      </div>
                      <input
                        type="range"
                        min={-250}
                        max={250}
                        value={
                          isT2
                            ? baseProject.template2.branding.logoOffsetX
                            : baseProject.branding.logoOffsetX
                        }
                        onChange={(e) => {
                          const val = Number(e.target.value);
                          onUpdateProject((prev) =>
                            isT2
                              ? {
                                  ...prev,
                                  template2: {
                                    ...prev.template2,
                                    branding: {
                                      ...prev.template2.branding,
                                      logoOffsetX: val,
                                    },
                                  },
                                }
                              : {
                                  ...prev,
                                  branding: {
                                    ...prev.branding,
                                    logoOffsetX: val,
                                  },
                                }
                          );
                        }}
                        className="w-full accent-amber-400 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                      />
                    </div>

                    <div>
                      <div className="flex justify-between text-[11px] mb-1">
                        <span className="text-neutral-400">Header Offset Y</span>
                        <span className="text-neutral-200 font-mono tabular-nums">
                          {isT2
                            ? baseProject.template2.branding.logoOffsetY
                            : baseProject.branding.logoOffsetY}
                          px
                        </span>
                      </div>
                      <input
                        type="range"
                        min={-150}
                        max={150}
                        value={
                          isT2
                            ? baseProject.template2.branding.logoOffsetY
                            : baseProject.branding.logoOffsetY
                        }
                        onChange={(e) => {
                          const val = Number(e.target.value);
                          onUpdateProject((prev) =>
                            isT2
                              ? {
                                  ...prev,
                                  template2: {
                                    ...prev.template2,
                                    branding: {
                                      ...prev.template2.branding,
                                      logoOffsetY: val,
                                    },
                                  },
                                }
                              : {
                                  ...prev,
                                  branding: {
                                    ...prev.branding,
                                    logoOffsetY: val,
                                  },
                                }
                          );
                        }}
                        className="w-full accent-amber-400 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                      />
                    </div>
                  </div>
                </div>

                {!isT2 && (
                  <div className="bg-neutral-950/70 border border-neutral-800 rounded-xl p-4 space-y-3">
                    <div className="text-xs font-bold text-neutral-200">
                      Panel Heading (e.g. DID YOU KNOW?)
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <div className="sm:col-span-2">
                        <label className="text-[11px] text-neutral-400 block mb-1">
                          Heading Text
                        </label>
                        <input
                          type="text"
                          value={baseProject.heading.text}
                          onChange={(e) => {
                            const val = e.target.value;
                            onUpdateProject((prev) => ({
                              ...prev,
                              heading: { ...prev.heading, text: val },
                            }));
                          }}
                          className="w-full bg-neutral-900 border border-neutral-800 rounded-lg px-2.5 py-1.5 text-xs font-bold text-white"
                        />
                      </div>

                      <div>
                        <label className="text-[11px] text-neutral-400 block mb-1">
                          Heading Font
                        </label>
                        <select
                          value={baseProject.heading.fontFamily}
                          onChange={(e) => {
                            const val = e.target.value;
                            onUpdateProject((prev) => ({
                              ...prev,
                              heading: { ...prev.heading, fontFamily: val },
                            }));
                          }}
                          className="w-full bg-neutral-900 border border-neutral-800 rounded-lg px-2.5 py-1.5 text-xs text-neutral-200"
                        >
                          {HEADING_FONT_OPTIONS.map((f) => (
                            <option key={f.value} value={f.value}>
                              {f.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <div className="flex justify-between text-[11px] mb-1">
                          <span className="text-neutral-400">Heading Size</span>
                          <span className="text-neutral-200 font-mono tabular-nums">
                            {baseProject.heading.fontSize}px
                          </span>
                        </div>
                        <input
                          type="range"
                          min={36}
                          max={130}
                          value={baseProject.heading.fontSize}
                          onChange={(e) => {
                            const val = Number(e.target.value);
                            onUpdateProject((prev) => ({
                              ...prev,
                              heading: { ...prev.heading, fontSize: val },
                            }));
                          }}
                          className="w-full accent-amber-400 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                        />
                      </div>

                      <div>
                        <div className="flex justify-between text-[11px] mb-1">
                          <span className="text-neutral-400">
                            Heading Offset Y
                          </span>
                          <span className="text-neutral-200 font-mono tabular-nums">
                            {baseProject.heading.offsetY}px
                          </span>
                        </div>
                        <input
                          type="range"
                          min={-120}
                          max={120}
                          value={baseProject.heading.offsetY}
                          onChange={(e) => {
                            const val = Number(e.target.value);
                            onUpdateProject((prev) => ({
                              ...prev,
                              heading: { ...prev.heading, offsetY: val },
                            }));
                          }}
                          className="w-full accent-amber-400 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
                        />
                      </div>

                      <div>
                        <label className="text-[11px] text-neutral-400 block mb-1">
                          Heading Align
                        </label>
                        <div className="flex items-center gap-1 bg-neutral-900 p-1 rounded-lg border border-neutral-800">
                          {(['left', 'center', 'right'] as const).map((al) => (
                            <button
                              key={al}
                              type="button"
                              onClick={() =>
                                onUpdateProject((prev) => ({
                                  ...prev,
                                  heading: { ...prev.heading, align: al },
                                }))
                              }
                              className={`flex-1 py-1 rounded flex items-center justify-center cursor-pointer ${
                                baseProject.heading.align === al
                                  ? 'bg-amber-400 text-black'
                                  : 'text-neutral-400 hover:text-white'
                              }`}
                            >
                              {al === 'left' && (
                                <AlignLeft className="w-3.5 h-3.5" />
                              )}
                              {al === 'center' && (
                                <AlignCenter className="w-3.5 h-3.5" />
                              )}
                              {al === 'right' && (
                                <AlignRight className="w-3.5 h-3.5" />
                              )}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Right 5 cols: Interactive Mouse-Draggable & Resizable 9:16 Preview */}
          <div className="lg:col-span-5 flex flex-col items-center space-y-2.5">
            {/* Layer Selection Bar for Mouse Editing */}
            <div className="w-full max-w-[300px] flex items-center justify-between gap-1 bg-neutral-950 p-1 rounded-lg border border-neutral-800 text-[11px]">
              {placementMode !== 'background' && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedLayer('slot');
                    setSubTab('media');
                  }}
                  className={`flex-1 py-1 rounded font-semibold cursor-pointer transition-colors ${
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
                onClick={() => {
                  setSelectedLayer('panel');
                  setSubTab('panel');
                }}
                className={`flex-1 py-1 rounded font-semibold cursor-pointer transition-colors ${
                  selectedLayer === 'panel'
                    ? 'bg-rose-600 text-white'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                Panel
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedLayer('branding');
                  setSubTab('branding');
                }}
                className={`flex-1 py-1 rounded font-semibold cursor-pointer transition-colors ${
                  selectedLayer === 'branding'
                    ? 'bg-sky-500 text-black'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                Logo
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedLayer('bg');
                  setSubTab('media');
                }}
                className={`flex-1 py-1 rounded font-semibold cursor-pointer transition-colors ${
                  selectedLayer === 'bg'
                    ? 'bg-emerald-500 text-black'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                Bg
              </button>
            </div>

            {/* Interactive 9:16 Viewport */}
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
              className="relative w-full max-w-[300px] aspect-9/16 rounded-xl overflow-hidden border-2 border-neutral-700 bg-black shadow-xl select-none"
            >
              <canvas
                ref={canvasRef}
                width={CANVAS_W}
                height={CANVAS_H}
                className="w-full h-full block pointer-events-none"
              />

              {/* Interactive Selection Box + Corner & Edge Handles */}
              {activeSelectionBox && (
                <div
                  style={{
                    left: `${(activeSelectionBox.x / CANVAS_W) * 100}%`,
                    top: `${(activeSelectionBox.y / CANVAS_H) * 100}%`,
                    width: `${(activeSelectionBox.width / CANVAS_W) * 100}%`,
                    height: `${(activeSelectionBox.height / CANVAS_H) * 100}%`,
                  }}
                  className={`absolute pointer-events-none border-2 ${layerColorClass.border} z-20`}
                >
                  {/* Readout pill while dragging/resizing */}
                  {activeDrag && (
                    <div className="absolute -top-6 left-1/2 -translate-x-1/2 bg-neutral-950/95 border border-neutral-700 text-white text-[10px] font-mono font-semibold px-2 py-0.5 rounded shadow-lg flex items-center gap-1 whitespace-nowrap">
                      <Move className="w-2.5 h-2.5 text-amber-400" />
                      <span>{activeReadout}</span>
                    </div>
                  )}

                  {/* 4 Corner Handles */}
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
                      title={`Drag corner to resize ${layerColorClass.label}`}
                      className={`absolute ${c.cls} w-3.5 h-3.5 rounded-sm ${layerColorClass.bg} border-2 border-neutral-950 shadow pointer-events-auto hover:scale-125 transition-transform z-30`}
                    />
                  ))}

                  {/* 4 Edge Handles on Panel for direct width / height mouse sizing */}
                  {selectedLayer === 'panel' && (
                    <>
                      <div
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          beginDrag(e, 'panel', 'resize', 'n');
                        }}
                        style={{ cursor: 'ns-resize', touchAction: 'none' }}
                        title="Drag top edge to resize panel height"
                        className="absolute -top-1 left-1/2 -translate-x-1/2 w-7 h-2 rounded-sm bg-rose-500 border border-neutral-950 pointer-events-auto z-30"
                      />
                      <div
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          beginDrag(e, 'panel', 'resize', 's');
                        }}
                        style={{ cursor: 'ns-resize', touchAction: 'none' }}
                        title="Drag bottom edge to resize panel height"
                        className="absolute -bottom-1 left-1/2 -translate-x-1/2 w-7 h-2 rounded-sm bg-rose-500 border border-neutral-950 pointer-events-auto z-30"
                      />
                      <div
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          beginDrag(e, 'panel', 'resize', 'w');
                        }}
                        style={{ cursor: 'ew-resize', touchAction: 'none' }}
                        title="Drag left edge to resize panel width"
                        className="absolute top-1/2 -left-1 -translate-y-1/2 w-2 h-7 rounded-sm bg-rose-500 border border-neutral-950 pointer-events-auto z-30"
                      />
                      <div
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          beginDrag(e, 'panel', 'resize', 'e');
                        }}
                        style={{ cursor: 'ew-resize', touchAction: 'none' }}
                        title="Drag right edge to resize panel width"
                        className="absolute top-1/2 -right-1 -translate-y-1/2 w-2 h-7 rounded-sm bg-rose-500 border border-neutral-950 pointer-events-auto z-30"
                      />
                    </>
                  )}
                </div>
              )}

              {/* Subtle status badge */}
              <div className="absolute top-2.5 left-2.5 bg-black/75 border border-white/10 rounded px-2 py-0.5 text-[10px] font-mono text-neutral-200 pointer-events-none">
                {layerColorClass.label}: {activeReadout}
              </div>
            </div>

            <p className="text-[11px] text-neutral-400 text-center max-w-[300px]">
              Click to select · Drag to move · Drag corners/edges or scroll wheel to resize
            </p>

            {/* Playback & Sample Row Switcher */}
            <div className="w-full max-w-[300px] bg-neutral-950 border border-neutral-800 rounded-lg p-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setIsPlayingPreview((p) => !p)}
                  className="px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
                >
                  {isPlayingPreview ? (
                    <>
                      <Pause className="w-3 h-3 fill-current" />
                      <span>Pause</span>
                    </>
                  ) : (
                    <>
                      <Play className="w-3 h-3 fill-current" />
                      <span>Play</span>
                    </>
                  )}
                </button>

                <span className="text-[11px] font-mono tabular-nums text-neutral-300">
                  {currentTimeSec.toFixed(1)}s / {previewDurationSec}s
                </span>

                {queue.length > 1 && (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={safeSampleIdx <= 0}
                      onClick={() => setSampleIndex((i) => Math.max(0, i - 1))}
                      className="p-1 rounded bg-neutral-800 hover:bg-neutral-700 disabled:opacity-35 text-neutral-200 cursor-pointer"
                      title="Preview previous queue item"
                    >
                      <ChevronLeft className="w-3 h-3" />
                    </button>
                    <span className="text-[10px] font-mono tabular-nums text-amber-300 px-1">
                      #{safeSampleIdx + 1}/{queue.length}
                    </span>
                    <button
                      type="button"
                      disabled={safeSampleIdx >= queue.length - 1}
                      onClick={() =>
                        setSampleIndex((i) => Math.min(queue.length - 1, i + 1))
                      }
                      className="p-1 rounded bg-neutral-800 hover:bg-neutral-700 disabled:opacity-35 text-neutral-200 cursor-pointer"
                      title="Preview next queue item"
                    >
                      <ChevronRight className="w-3 h-3" />
                    </button>
                  </div>
                )}
              </div>

              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={previewTimeNorm}
                onChange={(e) => {
                  setIsPlayingPreview(false);
                  setPreviewTimeNorm(Number(e.target.value));
                }}
                className="w-full accent-amber-400 h-1.5 bg-neutral-800 rounded-lg cursor-pointer"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
