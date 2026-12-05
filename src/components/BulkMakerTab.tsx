import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AudioSettings,
  AutoAnimationPreset,
  BulkMediaAsset,
  BulkMediaPlacement,
  BulkQueueItem,
  BulkScriptDelimiter,
  BulkTextExportFormat,
  TemplateId,
  VideoProject,
  ExportedVideo,
} from '../types';
import {
  detectMediaFileType,
  prepareCompatibleImageUrl,
  prepareCompatibleVideoUrl,
} from '../utils/mediaLoader';
import {
  buildBulkProjectFromItem,
  deriveDefaultTitleFromScript,
  downloadTextFile,
  formatBulkTitlesText,
  getSafeVideoFilename,
  naturalSortFiles,
  ParsedBulkEntry,
  parseSmartBulkBlocks,
  splitBulkScripts,
  splitBulkTitles,
  triggerVideoDownload,
} from '../utils/bulkHelpers';
import { VideoRendererEngine } from '../utils/videoExporter';
import { BulkTemplateSetup } from './BulkTemplateSetup';
import { BulkMusicSection } from './BulkMusicSection';
import { BulkPreviewModal } from './BulkPreviewModal';
import { DurationNumberInput } from './DurationNumberInput';
import {
  Upload,
  Play,
  Square,
  Download,
  FileText,
  Trash2,
  Plus,
  Image as ImageIcon,
  CheckCircle2,
  AlertCircle,
  Eye,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  Layers,
  X,
  Music,
  Clock,
  Clipboard,
  Copy,
} from 'lucide-react';

interface BulkMakerTabProps {
  baseProject: VideoProject;
  activeLogo: HTMLImageElement | null;
  queue: BulkQueueItem[];
  onQueueChange: React.Dispatch<React.SetStateAction<BulkQueueItem[]>>;
  mediaPool: BulkMediaAsset[];
  onMediaPoolChange: React.Dispatch<React.SetStateAction<BulkMediaAsset[]>>;
  smartInput: string;
  onSmartInputChange: (val: string) => void;
  titlesInput: string;
  onTitlesInputChange: (val: string) => void;
  scriptsInput: string;
  onScriptsInputChange: (val: string) => void;
  onSelectTemplate: (templateId: TemplateId) => void;
  onUpdateDuration: (seconds: number) => void;
  onUpdateResolution: (res: '1080p' | '720p') => void;
  onUpdateFps: (fps: number) => void;
  onToggleAudio: () => void;
  onSaveExport: (video: ExportedVideo) => void;
  onLoadProjectInStudio: (proj: VideoProject) => void;
  onUpdateProject: React.Dispatch<React.SetStateAction<VideoProject>>;
  onRestoreDefaults: () => void;
}

const SAMPLE_SMART_BULK = `TITLE: The Forgotten Automatics You Could Push Start #shorts #v8 #engines
SCRIPT (64 words): Today you cannot push start an automatic. But some early automatics could do it. Transmissions like early Powerglides and TorqueFlites had a second oil pump at the rear, spun by the output shaft. Get the car rolling fast enough, and that rear pump built pressure, engaging the gears so the wheels turned the engine. Later automatics dropped the rear pump, and the trick disappeared.

TITLE: Why Early Muscle Cars Relied on Four-Wheel Drum Brakes #shorts #cars
SCRIPT (52 words): Before disc brakes became standard, high-horsepower muscle cars used heavy cast-iron drum brakes on all four corners. Under repeated hard stops, trapped heat caused brake fade, drastically increasing stopping distances until ventilated front discs changed performance driving forever.

TITLE: How Twin-Spark Ignition Saved High-Compression Engines #shorts #mechanics
SCRIPT (48 words): Early hemispherical combustion chambers were so wide that a single spark plug left unburned fuel pockets at the edges. Firing two plugs simultaneously from opposite sides shortened flame travel, boosted efficiency, and prevented destructive engine knock.`;

const SAMPLE_BULK_TITLES = `The Forgotten Automatics You Could Push Start #shorts #v8 #engines
Why Early Muscle Cars Relied on Four-Wheel Drum Brakes #shorts #cars
How Twin-Spark Ignition Saved High-Compression Engines #shorts #mechanics`;

const SAMPLE_BULK_SCRIPTS = `Today you cannot push start an automatic. But some early automatics could do it. Transmissions like early Powerglides and TorqueFlites had a second oil pump at the rear, spun by the output shaft. Get the car rolling fast enough, and that rear pump built pressure, engaging the gears so the wheels turned the engine. Later automatics dropped the rear pump, and the trick disappeared.
---
Before disc brakes became standard, high-horsepower muscle cars used heavy cast-iron drum brakes on all four corners. Under repeated hard stops, trapped heat caused brake fade, drastically increasing stopping distances until ventilated front discs changed performance driving forever.
---
Early hemispherical combustion chambers were so wide that a single spark plug left unburned fuel pockets at the edges. Firing two plugs simultaneously from opposite sides shortened flame travel, boosted efficiency, and prevented destructive engine knock.`;

export const BulkMakerTab: React.FC<BulkMakerTabProps> = ({
  baseProject,
  activeLogo,
  queue,
  onQueueChange,
  mediaPool,
  onMediaPoolChange,
  smartInput,
  onSmartInputChange,
  titlesInput,
  onTitlesInputChange,
  scriptsInput,
  onScriptsInputChange,
  onSelectTemplate,
  onUpdateDuration,
  onUpdateResolution,
  onUpdateFps,
  onToggleAudio: _onToggleAudio,
  onSaveExport,
  onLoadProjectInStudio,
  onUpdateProject,
  onRestoreDefaults,
}) => {
  void _onToggleAudio;
  const bulkUploadRef = useRef<HTMLInputElement>(null);
  const rowMediaInputRef = useRef<HTMLInputElement>(null);
  const activeRenderersRef = useRef<Set<VideoRendererEngine>>(new Set());
  const stopRequestedRef = useRef<boolean>(false);

  const [inputMode, setInputMode] = useState<'smart' | 'separate'>('smart');
  const [placementMode, setPlacementMode] = useState<BulkMediaPlacement>('slot-1');
  const [delimiter, setDelimiter] = useState<BulkScriptDelimiter>('---');
  const [sequencePreset, setSequencePreset] = useState<'studio' | AutoAnimationPreset>('zoom-in');
  const [autoHighlightNumbers, setAutoHighlightNumbers] = useState<boolean>(true);
  const [autoHighlightKeywords, setAutoHighlightKeywords] = useState<boolean>(true);
  const [useStudioBgFallback, setUseStudioBgFallback] = useState<boolean>(true);
  const [autoDownloadVideos, setAutoDownloadVideos] = useState<boolean>(false);
  const [autoDownloadTitlesTxt, setAutoDownloadTitlesTxt] = useState<boolean>(true);
  const [txtFormat, setTxtFormat] = useState<BulkTextExportFormat>('titles-only');

  const [isProcessingMedia, setIsProcessingMedia] = useState<boolean>(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [isDraggingPool, setIsDraggingPool] = useState<boolean>(false);
  const [expandedRowId, setExpandedRowId] = useState<string | null>(null);
  const [previewModalIndex, setPreviewModalIndex] = useState<number | null>(null);
  const [isMusicExpanded, setIsMusicExpanded] = useState<boolean>(true);
  const [customGroupSize, setCustomGroupSize] = useState<number>(4);
  const [activePasteRowId, setActivePasteRowId] = useState<string | null>(null);
  const [dragOverRowId, setDragOverRowId] = useState<string | null>(null);
  const [copiedRowMedia, setCopiedRowMedia] = useState<{
    sourceTitle: string;
    backgroundMedia: BulkMediaAsset | null;
    sequenceMedia: (BulkMediaAsset | null)[];
    hasFreshInAppCopy: boolean;
  } | null>(null);
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const pasteNoticeTimerRef = useRef<number | null>(null);

  const showPasteNotice = useCallback((msg: string) => {
    setPasteNotice(msg);
    if (pasteNoticeTimerRef.current !== null) {
      window.clearTimeout(pasteNoticeTimerRef.current);
    }
    pasteNoticeTimerRef.current = window.setTimeout(() => {
      setPasteNotice(null);
      pasteNoticeTimerRef.current = null;
    }, 3500);
  }, []);

  const handleChangeBulkAudio = useCallback(
    (patch: Partial<AudioSettings>) => {
      onUpdateProject((prev) => ({
        ...prev,
        audio: { ...prev.audio, ...patch },
      }));
    },
    [onUpdateProject]
  );

  const handleUpdateQueueItem = useCallback(
    (itemId: string, patch: Partial<BulkQueueItem>) => {
      onQueueChange((prev) =>
        prev.map((r) => (r.id === itemId ? { ...r, ...patch } : r))
      );
    },
    [onQueueChange]
  );

  const [rowUploadTarget, setRowUploadTarget] = useState<{
    itemId: string;
    target: 'bg' | 'append-seq' | number;
  } | null>(null);

  const [isBatchRendering, setIsBatchRendering] = useState<boolean>(false);
  const [batchStatus, setBatchStatus] = useState<{
    currentIndex: number;
    totalCount: number;
    activeCount: number;
    completedCount: number;
    currentTitle: string;
    currentPercent: number;
  } | null>(null);

  const parsedSmartEntries = parseSmartBulkBlocks(smartInput);
  const parsedTitles = splitBulkTitles(titlesInput);
  const parsedScripts = splitBulkScripts(scriptsInput, delimiter);

  const getSlotGroupSize = (
    mode: BulkMediaPlacement,
    customSize: number = customGroupSize
  ): number => {
    if (mode === 'sequence-2') return 2;
    if (mode === 'sequence-3') return 3;
    if (mode === 'sequence-4') return 4;
    if (mode === 'sequence-5') return 5;
    if (mode === 'sequence-custom') return Math.max(1, Math.min(12, Math.round(customSize) || 1));
    return 1;
  };

  const syncEntriesAndMediaToQueue = (
    entries: ParsedBulkEntry[],
    assets: BulkMediaAsset[],
    mode: BulkMediaPlacement,
    existingQueue: BulkQueueItem[],
    customSizeOverride: number = customGroupSize
  ): BulkQueueItem[] => {
    const groupSize = getSlotGroupSize(mode, customSizeOverride);
    const mediaGroups = assets.length > 0 ? Math.ceil(assets.length / groupSize) : 0;
    const totalCount = Math.max(entries.length, mediaGroups);

    if (totalCount === 0) return [];

    const nextQueue: BulkQueueItem[] = [];
    for (let i = 0; i < totalCount; i++) {
      const existing = existingQueue[i];
      const entry = entries[i];

      const resolvedTitle = entry
        ? entry.title
        : existing?.title || `Short Video ${i + 1}`;
      const resolvedScript = entry
        ? entry.script
        : existing?.scriptRaw || '';

      const slice = assets.slice(i * groupSize, i * groupSize + groupSize);
      let bgMedia = existing?.backgroundMedia ?? null;
      let seqMedia: (BulkMediaAsset | null)[] = existing?.sequenceMedia
        ? [...existing.sequenceMedia]
        : [null, null, null];

      if (slice.length > 0) {
        if (mode === 'background') {
          bgMedia = slice[0] || null;
        } else if (mode === 'slot-1') {
          seqMedia = [slice[0] || null, null, null];
        } else {
          const slotCount = Math.max(3, groupSize);
          seqMedia = Array.from(
            { length: slotCount },
            (_, slotIdx) => slice[slotIdx] || null
          );
        }
      }

      const bgChanged =
        (existing?.backgroundMedia?.id || '') !== (bgMedia?.id || '') ||
        (existing?.backgroundMedia?.url || '') !== (bgMedia?.url || '');
      const maxSeqLen = Math.max(existing?.sequenceMedia?.length ?? 0, seqMedia.length);
      const seqChanged = Array.from({ length: maxSeqLen }).some(
        (_, slotIdx) =>
          (existing?.sequenceMedia?.[slotIdx]?.id || '') !== (seqMedia[slotIdx]?.id || '') ||
          (existing?.sequenceMedia?.[slotIdx]?.url || '') !== (seqMedia[slotIdx]?.url || '')
      );
      const contentChanged =
        existing &&
        (existing.scriptRaw !== resolvedScript ||
          existing.title !== resolvedTitle ||
          bgChanged ||
          seqChanged);

      nextQueue.push({
        id: existing?.id || `bulk-row-${Date.now()}-${i}`,
        title: resolvedTitle,
        scriptRaw: resolvedScript,
        backgroundMedia: bgMedia,
        sequenceMedia: seqMedia,
        status: contentChanged
          ? 'pending'
          : existing?.status === 'completed'
          ? 'completed'
          : 'pending',
        progressPercent: contentChanged
          ? 0
          : existing?.status === 'completed'
          ? 100
          : 0,
        exportedVideo: contentChanged ? undefined : existing?.exportedVideo,
        customDurationSeconds: existing?.customDurationSeconds,
        customLayout: existing?.customLayout,
        customAudio: existing?.customAudio,
        reviewed: contentChanged ? false : existing?.reviewed,
      });
    }

    return nextQueue;
  };

  const getActiveEntriesFromInputs = (
    modeOverride?: 'smart' | 'separate',
    smartVal: string = smartInput,
    titlesVal: string = titlesInput,
    scriptsVal: string = scriptsInput,
    delimVal: BulkScriptDelimiter = delimiter
  ): ParsedBulkEntry[] => {
    const activeMode = modeOverride ?? inputMode;
    if (activeMode === 'smart') {
      return parseSmartBulkBlocks(smartVal);
    }
    const tList = splitBulkTitles(titlesVal);
    const sList = splitBulkScripts(scriptsVal, delimVal);
    const count = Math.max(tList.length, sList.length);
    const entries: ParsedBulkEntry[] = [];
    for (let i = 0; i < count; i++) {
      const sc = sList[i] || '';
      const ti =
        tList[i] && tList[i].trim()
          ? tList[i].trim()
          : deriveDefaultTitleFromScript(sc, i);
      entries.push({ title: ti, script: sc });
    }
    return entries;
  };

  const handleSmartInputChange = (val: string) => {
    onSmartInputChange(val);
    const entries = parseSmartBulkBlocks(val);
    onQueueChange((prev) =>
      syncEntriesAndMediaToQueue(entries, mediaPool, placementMode, prev)
    );
  };

  const handleSeparateTitlesChange = (val: string) => {
    onTitlesInputChange(val);
    const entries = getActiveEntriesFromInputs('separate', smartInput, val, scriptsInput, delimiter);
    onQueueChange((prev) =>
      syncEntriesAndMediaToQueue(entries, mediaPool, placementMode, prev)
    );
  };

  const handleSeparateScriptsChange = (val: string) => {
    onScriptsInputChange(val);
    const entries = getActiveEntriesFromInputs('separate', smartInput, titlesInput, val, delimiter);
    onQueueChange((prev) =>
      syncEntriesAndMediaToQueue(entries, mediaPool, placementMode, prev)
    );
  };

  const handleDelimiterChange = (nextDelim: BulkScriptDelimiter) => {
    setDelimiter(nextDelim);
    if (inputMode === 'separate') {
      const entries = getActiveEntriesFromInputs('separate', smartInput, titlesInput, scriptsInput, nextDelim);
      onQueueChange((prev) =>
        syncEntriesAndMediaToQueue(entries, mediaPool, placementMode, prev)
      );
    }
  };

  const decodeFilesToAssets = async (files: FileList | File[]): Promise<BulkMediaAsset[]> => {
    const sorted = naturalSortFiles(files);
    const added: BulkMediaAsset[] = [];
    const errors: string[] = [];

    for (let i = 0; i < sorted.length; i++) {
      const file = sorted[i];
      const detected = detectMediaFileType(file);
      if (!detected) {
        errors.push(`Unsupported file "${file.name}".`);
        continue;
      }
      try {
        const url =
          detected === 'image'
            ? await prepareCompatibleImageUrl(file)
            : await prepareCompatibleVideoUrl(file);
        added.push({
          id: `bmedia-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
          url,
          name: file.name,
          type: detected,
        });
      } catch (err) {
        errors.push(
          err instanceof Error ? err.message : `Failed to load "${file.name}".`
        );
      }
    }

    if (errors.length > 0) {
      setMediaError(errors.join(' '));
    } else {
      setMediaError(null);
    }
    return added;
  };

  const addDecodedAssetsToPool = (added: BulkMediaAsset[]) => {
    if (added.length === 0) return;
    const nextPool = [...mediaPool, ...added];
    onMediaPoolChange(nextPool);
    const entries = getActiveEntriesFromInputs();
    onQueueChange((prev) =>
      syncEntriesAndMediaToQueue(entries, nextPool, placementMode, prev)
    );
  };

  const handleBulkMediaUpload = async (files: FileList | File[] | null) => {
    if (!files || files.length === 0) return;
    setIsProcessingMedia(true);
    setMediaError(null);
    try {
      const added = await decodeFilesToAssets(files);
      if (added.length > 0) {
        addDecodedAssetsToPool(added);
      }
    } finally {
      setIsProcessingMedia(false);
    }
  };

  const handleRemovePoolAsset = (assetId: string) => {
    const nextPool = mediaPool.filter((m) => m.id !== assetId);
    onMediaPoolChange(nextPool);
    onQueueChange((prev) =>
      prev.map((row) => {
        const bgRemoved = row.backgroundMedia?.id === assetId;
        const seqRemoved = row.sequenceMedia.some((s) => s?.id === assetId);
        if (!bgRemoved && !seqRemoved) return row;
        return {
          ...row,
          backgroundMedia: bgRemoved ? null : row.backgroundMedia,
          sequenceMedia: row.sequenceMedia.map((s) =>
            s?.id === assetId ? null : s
          ),
          ...(row.status === 'completed'
            ? {
                status: 'pending' as const,
                progressPercent: 0,
                exportedVideo: undefined,
                reviewed: false,
              }
            : {}),
        };
      })
    );
  };

  const handleRedistributeMedia = (
    mode: BulkMediaPlacement = placementMode,
    customSizeOverride: number = customGroupSize
  ) => {
    const entries = getActiveEntriesFromInputs();
    const emptySlotCount = Math.max(3, getSlotGroupSize(mode, customSizeOverride));
    onQueueChange((prev) => {
      const cleared = prev.map((row) => ({
        ...row,
        backgroundMedia: mode === 'background' ? null : row.backgroundMedia,
        sequenceMedia:
          mode !== 'background'
            ? Array.from({ length: emptySlotCount }, () => null)
            : row.sequenceMedia,
      }));
      return syncEntriesAndMediaToQueue(
        entries,
        mediaPool,
        mode,
        cleared,
        customSizeOverride
      );
    });
  };

  const handleLoadSampleBatch = () => {
    if (inputMode === 'smart') {
      handleSmartInputChange(SAMPLE_SMART_BULK);
    } else {
      onTitlesInputChange(SAMPLE_BULK_TITLES);
      onScriptsInputChange(SAMPLE_BULK_SCRIPTS);
      const entries = getActiveEntriesFromInputs(
        'separate',
        smartInput,
        SAMPLE_BULK_TITLES,
        SAMPLE_BULK_SCRIPTS,
        '---'
      );
      setDelimiter('---');
      onQueueChange((prev) =>
        syncEntriesAndMediaToQueue(entries, mediaPool, placementMode, prev)
      );
    }
  };

  const assignAssetsToRow = (
    itemId: string,
    assets: BulkMediaAsset[],
    target: 'bg' | 'append-seq' | number
  ) => {
    if (assets.length === 0) return;
    onQueueChange((prev) =>
      prev.map((row) => {
        if (row.id !== itemId) return row;

        if (target === 'bg') {
          const nextSeq = [...row.sequenceMedia];
          while (nextSeq.length < 3) nextSeq.push(null);
          if (assets.length > 1) {
            assets.slice(1).forEach((extra, idx) => {
              nextSeq[idx] = extra;
            });
          }
          return {
            ...row,
            backgroundMedia: assets[0],
            sequenceMedia: nextSeq,
            status: 'pending',
            progressPercent: 0,
            exportedVideo: undefined,
            reviewed: false,
          };
        }

        const nextSeq = [...row.sequenceMedia];
        while (nextSeq.length < 3) nextSeq.push(null);

        if (target === 'append-seq') {
          let assetCursor = 0;
          for (let i = 0; i < nextSeq.length && assetCursor < assets.length; i++) {
            if (!nextSeq[i]?.url) {
              nextSeq[i] = assets[assetCursor++];
            }
          }
          while (assetCursor < assets.length) {
            nextSeq.push(assets[assetCursor++]);
          }
        } else {
          assets.forEach((asset, offset) => {
            const slotIndex = target + offset;
            while (nextSeq.length <= slotIndex) {
              nextSeq.push(null);
            }
            nextSeq[slotIndex] = asset;
          });
        }

        return {
          ...row,
          sequenceMedia: nextSeq,
          status: 'pending',
          progressPercent: 0,
          exportedVideo: undefined,
          reviewed: false,
        };
      })
    );
  };

  const handleRowFilesUpload = async (
    itemId: string,
    files: FileList | File[],
    target: 'bg' | 'append-seq' | number
  ) => {
    if (!files || files.length === 0) return;
    setIsProcessingMedia(true);
    try {
      const added = await decodeFilesToAssets(files);
      if (added.length > 0) {
        assignAssetsToRow(itemId, added, target);
        showPasteNotice(
          `Added ${added.length} image${added.length > 1 ? 's' : ''} to row`
        );
      }
    } finally {
      setIsProcessingMedia(false);
    }
  };

  const handleRowFilePicked = async (files: FileList | null) => {
    if (!files || files.length === 0 || !rowUploadTarget) return;
    try {
      await handleRowFilesUpload(rowUploadTarget.itemId, files, rowUploadTarget.target);
    } finally {
      setRowUploadTarget(null);
    }
  };

  const extractClipboardMediaFiles = async (
    dataTransfer: DataTransfer | null
  ): Promise<File[]> => {
    if (!dataTransfer) return [];
    const directFiles = Array.from(dataTransfer.files || []).filter(
      (f) => detectMediaFileType(f) !== null
    );
    if (directFiles.length > 0) return directFiles;

    const itemFiles: File[] = [];
    const items = Array.from(dataTransfer.items || []);
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f && detectMediaFileType(f) !== null) {
          itemFiles.push(f);
        }
      }
    }
    if (itemFiles.length > 0) return itemFiles;

    const html = dataTransfer.getData('text/html');
    if (html) {
      const dataUriMatches = Array.from(
        html.matchAll(/src=["'](data:image\/[a-zA-Z0-9+.-]+;base64,[^"']+)["']/gi)
      );
      const converted: File[] = [];
      for (let i = 0; i < dataUriMatches.length; i++) {
        try {
          const resp = await fetch(dataUriMatches[i][1]);
          const blob = await resp.blob();
          const ext = blob.type.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
          converted.push(
            new File([blob], `pasted_${Date.now()}_${i + 1}.${ext}`, {
              type: blob.type || 'image/png',
            })
          );
        } catch {
          // ignore malformed data URI
        }
      }
      if (converted.length > 0) return converted;
    }

    return [];
  };

  const readNavigatorClipboardFiles = async (): Promise<{
    files: File[];
    hasInAppMarker: boolean;
    permissionDenied: boolean;
  }> => {
    if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
      return { files: [], hasInAppMarker: false, permissionDenied: true };
    }
    try {
      const clipItems = await navigator.clipboard.read();
      const files: File[] = [];
      let hasInAppMarker = false;
      for (let i = 0; i < clipItems.length; i++) {
        const ci = clipItems[i];
        const mediaType = ci.types.find((t) => t.startsWith('image/') || t.startsWith('video/'));
        if (mediaType) {
          const blob = await ci.getType(mediaType);
          const ext = mediaType.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
          files.push(
            new File([blob], `clipboard_${Date.now()}_${i + 1}.${ext}`, {
              type: mediaType,
            })
          );
        } else if (ci.types.includes('text/plain')) {
          try {
            const textBlob = await ci.getType('text/plain');
            const text = await textBlob.text();
            if (text === '__24SKY_ROW_MEDIA_COPY__') {
              hasInAppMarker = true;
            }
          } catch {
            // ignore
          }
        }
      }
      return { files, hasInAppMarker, permissionDenied: false };
    } catch {
      return { files: [], hasInAppMarker: false, permissionDenied: true };
    }
  };

  const handleCopyRowMedia = async (item: BulkQueueItem, idx: number) => {
    const seqClone = item.sequenceMedia.map((s) =>
      s ? { ...s, id: `bmedia-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` } : null
    );
    const bgClone = item.backgroundMedia
      ? {
          ...item.backgroundMedia,
          id: `bmedia-${Date.now()}-bg-${Math.random().toString(36).slice(2, 6)}`,
        }
      : null;
    setCopiedRowMedia({
      sourceTitle: item.title || `Video #${idx + 1}`,
      backgroundMedia: bgClone,
      sequenceMedia: seqClone,
      hasFreshInAppCopy: true,
    });
    try {
      await navigator.clipboard?.writeText('__24SKY_ROW_MEDIA_COPY__');
    } catch {
      // Clipboard write optional when not focused/allowed
    }
    const count =
      (bgClone ? 1 : 0) + seqClone.filter((s) => !!s?.url).length;
    showPasteNotice(
      `Copied ${count} media item${count !== 1 ? 's' : ''} from #${String(idx + 1).padStart(2, '0')}`
    );
  };

  const applyCopiedMediaToRow = (targetItemId: string, targetIdx: number) => {
    if (!copiedRowMedia) return;
    onQueueChange((prev) =>
      prev.map((row) => {
        if (row.id !== targetItemId) return row;
        const clonedSeq = copiedRowMedia.sequenceMedia.map((s, si) =>
          s
            ? {
                ...s,
                id: `bmedia-${Date.now()}-${si}-${Math.random().toString(36).slice(2, 6)}`,
              }
            : null
        );
        while (clonedSeq.length < 3) clonedSeq.push(null);
        const clonedBg = copiedRowMedia.backgroundMedia
          ? {
              ...copiedRowMedia.backgroundMedia,
              id: `bmedia-${Date.now()}-bg-${Math.random().toString(36).slice(2, 6)}`,
            }
          : row.backgroundMedia;
        return {
          ...row,
          backgroundMedia: clonedBg,
          sequenceMedia: clonedSeq,
          status: 'pending',
          progressPercent: 0,
          exportedVideo: undefined,
          reviewed: false,
        };
      })
    );
    showPasteNotice(`Pasted copied media into #${String(targetIdx + 1).padStart(2, '0')}`);
  };

  const handlePasteButtonForRow = async (itemId: string, idx: number) => {
    if (isBatchRendering) return;
    setActivePasteRowId(itemId);
    const { files, hasInAppMarker, permissionDenied } =
      await readNavigatorClipboardFiles();

    if (files.length > 0) {
      setCopiedRowMedia((prev) =>
        prev ? { ...prev, hasFreshInAppCopy: false } : prev
      );
      await handleRowFilesUpload(itemId, files, 'append-seq');
      return;
    }

    if (
      copiedRowMedia &&
      (hasInAppMarker || copiedRowMedia.hasFreshInAppCopy || permissionDenied)
    ) {
      applyCopiedMediaToRow(itemId, idx);
      return;
    }

    showPasteNotice(
      `Row #${String(idx + 1).padStart(2, '0')} selected — press Ctrl+V to paste images`
    );
  };

  const handlePasteButtonForPool = async () => {
    if (isBatchRendering) return;
    setActivePasteRowId(null);
    const { files } = await readNavigatorClipboardFiles();
    if (files.length > 0) {
      setIsProcessingMedia(true);
      try {
        const added = await decodeFilesToAssets(files);
        if (added.length > 0) {
          addDecodedAssetsToPool(added);
          showPasteNotice(
            `Pasted ${added.length} image${added.length > 1 ? 's' : ''} into Media Pool`
          );
        }
      } finally {
        setIsProcessingMedia(false);
      }
      return;
    }
    showPasteNotice('Press Ctrl+V anywhere to paste images into Media Pool');
  };

  const pasteEventHandlerRef = useRef<(e: ClipboardEvent) => void>(() => {});
  pasteEventHandlerRef.current = async (e: ClipboardEvent) => {
    if (isBatchRendering || previewModalIndex !== null) return;
    const targetEl = e.target as HTMLElement | null;
    const tag = targetEl?.tagName?.toLowerCase();
    const isTextInput =
      tag === 'textarea' ||
      tag === 'select' ||
      targetEl?.isContentEditable ||
      (tag === 'input' &&
        !['file', 'button', 'checkbox', 'radio', 'submit'].includes(
          (targetEl as HTMLInputElement).type
        ));
    if (isTextInput) return;

    const files = await extractClipboardMediaFiles(e.clipboardData);
    if (files.length === 0) {
      if (
        copiedRowMedia?.hasFreshInAppCopy &&
        activePasteRowId &&
        !e.clipboardData?.getData('text/plain')?.trim()
      ) {
        e.preventDefault();
        const rowIdx = queue.findIndex((r) => r.id === activePasteRowId);
        if (rowIdx >= 0) {
          applyCopiedMediaToRow(activePasteRowId, rowIdx);
        }
      }
      return;
    }

    e.preventDefault();
    setCopiedRowMedia((prev) =>
      prev ? { ...prev, hasFreshInAppCopy: false } : prev
    );
    setIsProcessingMedia(true);
    try {
      const added = await decodeFilesToAssets(files);
      if (added.length === 0) return;
      if (activePasteRowId && queue.some((r) => r.id === activePasteRowId)) {
        const rowIdx = queue.findIndex((r) => r.id === activePasteRowId);
        assignAssetsToRow(activePasteRowId, added, 'append-seq');
        showPasteNotice(
          `Pasted ${added.length} image${added.length > 1 ? 's' : ''} into #${String(
            rowIdx + 1
          ).padStart(2, '0')}`
        );
      } else {
        addDecodedAssetsToPool(added);
        showPasteNotice(
          `Pasted ${added.length} image${added.length > 1 ? 's' : ''} into Media Pool`
        );
      }
    } finally {
      setIsProcessingMedia(false);
    }
  };

  useEffect(() => {
    const listener = (e: ClipboardEvent) => {
      pasteEventHandlerRef.current(e);
    };
    window.addEventListener('paste', listener);
    return () => {
      window.removeEventListener('paste', listener);
      if (pasteNoticeTimerRef.current !== null) {
        window.clearTimeout(pasteNoticeTimerRef.current);
      }
    };
  }, []);

  const isRowMediaReady = (item: BulkQueueItem): boolean => {
    const hasRowBg = !!item.backgroundMedia?.url;
    const hasStudioBg = useStudioBgFallback && !!baseProject.mediaUrl;
    const hasSeq = item.sequenceMedia.some((s) => !!s?.url);
    return hasRowBg || hasStudioBg || hasSeq;
  };

  const isRowScriptReady = (item: BulkQueueItem): boolean => {
    return item.scriptRaw.trim().length > 0;
  };

  const buildOptions = {
    autoHighlightNumbers,
    autoHighlightKeywords,
    useStudioBgFallback,
    sequencePresetOverride: sequencePreset,
  };

  const renderSingleItem = async (
    item: BulkQueueItem,
    indexInQueue: number,
    onProgressPct?: (pct: number) => void,
    options?: {
      skipInitialStatusUpdate?: boolean;
      allocateDownloadDelayMs?: () => number;
    }
  ): Promise<ExportedVideo | null> => {
    const builtProject = buildBulkProjectFromItem(baseProject, item, buildOptions);
    const engine = new VideoRendererEngine();
    activeRenderersRef.current.add(engine);

    if (!options?.skipInitialStatusUpdate) {
      onQueueChange((prev) =>
        prev.map((r) =>
          r.id === item.id
            ? { ...r, status: 'rendering', progressPercent: 1, errorMessage: undefined }
            : r
        )
      );
    }

    try {
      let lastReportedPct = -1;
      let lastQueuePctBucket = -1;
      let lastQueueUpdateMs = 0;

      const result = await engine.renderVideo(
        builtProject,
        null,
        (prog) => {
          const pct = prog.progressPercent;
          if (pct !== lastReportedPct) {
            lastReportedPct = pct;
            onProgressPct?.(pct);
          }
          const now = performance.now();
          const bucket = Math.floor(pct / 5);
          if (
            pct >= 100 ||
            (bucket !== lastQueuePctBucket && now - lastQueueUpdateMs >= 160)
          ) {
            lastQueuePctBucket = bucket;
            lastQueueUpdateMs = now;
            onQueueChange((prev) =>
              prev.map((r) =>
                r.id === item.id ? { ...r, progressPercent: pct } : r
              )
            );
          }
        },
        activeLogo,
        {}
      );

      const exported: ExportedVideo = {
        id: `bulk-export-${Date.now()}-${indexInQueue}`,
        title: builtProject.title,
        videoUrl: result.videoUrl,
        posterUrl: result.posterUrl,
        duration: result.durationSec,
        resolution: builtProject.resolution === '1080p' ? '1080x1920' : '720x1280',
        sizeBytes: result.videoBlob.size,
        createdAt: new Date().toLocaleTimeString(),
        mimeType: result.mimeType,
      };

      onSaveExport(exported);
      onQueueChange((prev) =>
        prev.map((r) =>
          r.id === item.id
            ? {
                ...r,
                status: 'completed',
                progressPercent: 100,
                exportedVideo: exported,
              }
            : r
        )
      );

      if (autoDownloadVideos) {
        const filename = getSafeVideoFilename(
          item.title,
          indexInQueue,
          exported.duration,
          exported.mimeType
        );
        const delayMs = options?.allocateDownloadDelayMs?.() ?? 0;
        if (delayMs > 0) {
          window.setTimeout(() => {
            triggerVideoDownload(exported.videoUrl, filename);
          }, delayMs);
        } else {
          triggerVideoDownload(exported.videoUrl, filename);
        }
      }

      return exported;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Render failed';
      const isCancelled = msg.toLowerCase().includes('cancelled');
      onQueueChange((prev) =>
        prev.map((r) =>
          r.id === item.id
            ? {
                ...r,
                status: isCancelled ? 'cancelled' : 'error',
                progressPercent: 0,
                errorMessage: isCancelled ? 'Stopped by user' : msg,
              }
            : r
        )
      );
      return null;
    } finally {
      activeRenderersRef.current.delete(engine);
    }
  };

  const handleRenderAll = async (onlyPending: boolean = true) => {
    if (isBatchRendering) return;
    const targetItems = queue
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => {
        if (!isRowMediaReady(item) || !isRowScriptReady(item)) return false;
        return onlyPending ? item.status !== 'completed' : true;
      });

    if (targetItems.length === 0) return;

    stopRequestedRef.current = false;
    setIsBatchRendering(true);

    // Mark all targeted videos as rendering in a single state update so they visibly start together
    const targetIds = new Set(targetItems.map(({ item }) => item.id));
    onQueueChange((prev) =>
      prev.map((r) =>
        targetIds.has(r.id)
          ? { ...r, status: 'rendering', progressPercent: 1, errorMessage: undefined }
          : r
      )
    );

    const updatedRowsSnapshot = [...queue];
    const progressByTarget = new Array<number>(targetItems.length).fill(0);
    let completedInBatch = 0;
    let activeNow = 0;
    let nextCursor = 0;
    let autoDownloadOrder = 0;

    let lastBannerKey = '';
    let lastBannerUpdateMs = 0;
    const refreshBanner = (activeTitle: string, force: boolean = false) => {
      const now = performance.now();
      if (!force && now - lastBannerUpdateMs < 90) return;
      const totalPctSum = progressByTarget.reduce((sum, p) => sum + p, 0);
      const overallPct = Math.min(
        100,
        Math.round(totalPctSum / Math.max(1, targetItems.length))
      );
      const currentIdx = Math.min(targetItems.length, completedInBatch + 1);
      const bannerKey = `${currentIdx}|${activeNow}|${completedInBatch}|${overallPct}|${activeTitle}`;
      if (bannerKey === lastBannerKey) return;
      lastBannerKey = bannerKey;
      lastBannerUpdateMs = now;
      setBatchStatus({
        currentIndex: currentIdx,
        totalCount: targetItems.length,
        activeCount: Math.max(1, activeNow),
        completedCount: completedInBatch,
        currentTitle: activeTitle,
        currentPercent: overallPct,
      });
    };

    // Render all ready videos simultaneously in parallel (capped at 16 concurrent workers for memory safety)
    const MAX_PARALLEL_BATCH = 16;
    const concurrency = Math.min(targetItems.length, MAX_PARALLEL_BATCH);
    activeNow = concurrency;
    refreshBanner(targetItems[0].item.title, true);

    const workerLoop = async () => {
      while (!stopRequestedRef.current) {
        const myPos = nextCursor++;
        if (myPos >= targetItems.length) break;

        const { item, idx } = targetItems[myPos];
        refreshBanner(item.title, true);

        const exported = await renderSingleItem(
          item,
          idx,
          (pct) => {
            progressByTarget[myPos] = pct;
            refreshBanner(item.title);
          },
          {
            skipInitialStatusUpdate: true,
            allocateDownloadDelayMs: () => autoDownloadOrder++ * 350,
          }
        );

        if (exported) {
          progressByTarget[myPos] = 100;
          updatedRowsSnapshot[idx] = {
            ...updatedRowsSnapshot[idx],
            status: 'completed',
            progressPercent: 100,
            exportedVideo: exported,
          };
        }
        completedInBatch++;
        activeNow = Math.max(0, Math.min(concurrency, targetItems.length - completedInBatch));
        refreshBanner(item.title, true);
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => workerLoop()));

    setIsBatchRendering(false);
    setBatchStatus(null);

    if (!stopRequestedRef.current && autoDownloadTitlesTxt && updatedRowsSnapshot.length > 0) {
      const content = formatBulkTitlesText(
        updatedRowsSnapshot,
        txtFormat,
        baseProject.durationSeconds
      );
      const stamp = new Date().toISOString().slice(0, 10);
      downloadTextFile(`bulk_video_titles_${stamp}.txt`, content);
    }
  };

  const handleStopBatch = () => {
    stopRequestedRef.current = true;
    activeRenderersRef.current.forEach((engine) => {
      engine.cancel();
    });
  };

  const handleDownloadTitlesTxt = () => {
    if (queue.length === 0) return;
    const content = formatBulkTitlesText(queue, txtFormat, baseProject.durationSeconds);
    const stamp = new Date().toISOString().slice(0, 10);
    downloadTextFile(`bulk_video_titles_${stamp}.txt`, content);
  };

  const handleDownloadAllVideos = () => {
    const completed = queue
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => !!item.exportedVideo);

    completed.forEach(({ item, idx }, order) => {
      if (!item.exportedVideo) return;
      const filename = getSafeVideoFilename(
        item.title,
        idx,
        item.exportedVideo.duration,
        item.exportedVideo.mimeType
      );
      window.setTimeout(() => {
        if (item.exportedVideo) {
          triggerVideoDownload(item.exportedVideo.videoUrl, filename);
        }
      }, order * 350);
    });
  };

  const readyCount = queue.filter(
    (item) => isRowMediaReady(item) && isRowScriptReady(item)
  ).length;
  const pendingReadyCount = queue.filter(
    (item) =>
      item.status !== 'completed' && isRowMediaReady(item) && isRowScriptReady(item)
  ).length;
  const completedCount = queue.filter((item) => item.status === 'completed').length;

  return (
    <div className="space-y-6">
      <input
        ref={rowMediaInputRef}
        type="file"
        multiple
        accept=".mp4,.webm,.mov,.jpg,.jpeg,.png,.webp,.gif,image/*,video/*"
        onChange={(e) => {
          handleRowFilePicked(e.target.files);
          e.target.value = '';
        }}
        className="hidden"
      />

      {/* Top Batch Toolbar with ONE Single Render Button */}
      <div className="bg-neutral-900 border border-neutral-800 rounded-xl p-4 md:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="text-xs font-semibold text-amber-400">
            Bulk Video Creation Studio ·{' '}
            {baseProject.activeTemplate === 'template-2'
              ? 'Template 2 (Documentary Split)'
              : 'Template 1 (Weather Bullets)'}
          </div>
          <h1 className="text-lg font-bold text-neutral-100">
            Upload Media, Paste Scripts & Render All Videos Together
          </h1>
          <div className="flex flex-wrap items-center gap-3 pt-1 text-xs text-neutral-400">
            <div className="flex items-center gap-1 bg-neutral-950 p-0.5 rounded-lg border border-neutral-800">
              <button
                type="button"
                disabled={isBatchRendering}
                onClick={() => onSelectTemplate('template-1')}
                className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer transition-colors ${
                  baseProject.activeTemplate === 'template-1'
                    ? 'bg-rose-600 text-white'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                Template 1
              </button>
              <button
                type="button"
                disabled={isBatchRendering}
                onClick={() => onSelectTemplate('template-2')}
                className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer transition-colors ${
                  baseProject.activeTemplate === 'template-2'
                    ? 'bg-sky-600 text-white'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                Template 2
              </button>
            </div>

            <div className="flex items-center gap-1.5 bg-neutral-950 border border-neutral-800 rounded-md px-2 py-0.5">
              <Clock className="w-3 h-3 text-rose-400 shrink-0" />
              <span className="text-neutral-400">Length:</span>
              <DurationNumberInput
                disabled={isBatchRendering}
                min={2}
                max={60}
                value={baseProject.durationSeconds}
                onCommit={onUpdateDuration}
                ariaLabel="Custom batch video length in seconds"
                className="w-10 bg-neutral-900 border border-neutral-800 rounded px-1 py-0.5 text-xs text-rose-400 font-bold font-mono text-center tabular-nums focus:outline-none focus:border-amber-400"
              />
              <span className="text-neutral-400 font-mono">s</span>
              <input
                type="range"
                disabled={isBatchRendering}
                min={2}
                max={60}
                step={1}
                value={baseProject.durationSeconds}
                onChange={(e) => onUpdateDuration(Number(e.target.value))}
                className="w-20 accent-rose-600 h-1 bg-neutral-800 rounded cursor-pointer hidden sm:block"
                title="Adjust video duration from 2s to 60s (1 min max)"
              />
              <span className="text-[10px] text-neutral-500 hidden md:inline">
                (2–60s)
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <span>Quality:</span>
              <select
                disabled={isBatchRendering}
                value={baseProject.resolution}
                onChange={(e) =>
                  onUpdateResolution(e.target.value as '1080p' | '720p')
                }
                className="bg-neutral-950 border border-neutral-800 rounded-md px-2 py-1 text-xs text-neutral-200"
              >
                <option value="1080p">1080p (Full HD)</option>
                <option value="720p">720p (Fast)</option>
              </select>
            </div>

            <div className="flex items-center gap-1.5">
              <span>Speed:</span>
              <select
                disabled={isBatchRendering}
                value={baseProject.fps || 24}
                onChange={(e) => onUpdateFps(Number(e.target.value))}
                className="bg-neutral-950 border border-neutral-800 rounded-md px-2 py-1 text-xs text-neutral-200"
                title="Lower FPS renders significantly faster"
              >
                <option value={15}>15 fps (Ultra Fast)</option>
                <option value={18}>18 fps (Turbo)</option>
                <option value={24}>24 fps (Fast)</option>
                <option value={30}>30 fps (Smooth)</option>
              </select>
            </div>

            <button
              type="button"
              disabled={isBatchRendering}
              onClick={() => {
                if (!baseProject.audio.enabled) {
                  const needsTrack =
                    !baseProject.audio.customAudioUrl &&
                    (!baseProject.audio.ambientTrack ||
                      baseProject.audio.ambientTrack === 'none');
                  handleChangeBulkAudio({
                    enabled: true,
                    ...(needsTrack ? { ambientTrack: 'cinematic-pulse' } : {}),
                  });
                  setIsMusicExpanded(true);
                } else {
                  setIsMusicExpanded((prev) => !prev);
                }
              }}
              className={`px-2.5 py-1 rounded-md border text-xs flex items-center gap-1.5 cursor-pointer transition-colors ${
                baseProject.audio.enabled
                  ? 'bg-rose-950/40 border-rose-700/60 text-rose-300'
                  : 'bg-neutral-950 border-neutral-800 text-neutral-400 hover:text-neutral-200'
              }`}
            >
              <Music className="w-3.5 h-3.5" />
              <span className="max-w-[140px] truncate">
                {!baseProject.audio.enabled
                  ? 'Music Off'
                  : baseProject.audio.customAudioName
                  ? baseProject.audio.customAudioName
                  : baseProject.audio.ambientTrack &&
                    baseProject.audio.ambientTrack !== 'none'
                  ? 'Music On'
                  : 'Pick Music'}
              </span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={queue.length === 0}
            onClick={handleDownloadTitlesTxt}
            className="px-3.5 py-2 rounded-lg bg-neutral-800 hover:bg-neutral-700 disabled:opacity-40 disabled:cursor-not-allowed text-neutral-100 text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap"
          >
            <FileText className="w-3.5 h-3.5 text-amber-400" />
            <span>Download Titles (.txt)</span>
          </button>

          {completedCount > 0 && (
            <button
              type="button"
              onClick={handleDownloadAllVideos}
              className="px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download All ({completedCount})</span>
            </button>
          )}

          {isBatchRendering ? (
            <button
              type="button"
              onClick={handleStopBatch}
              className="px-4 py-2 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              <span>Stop Batch</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={pendingReadyCount === 0 && readyCount === 0}
              onClick={() => handleRenderAll(pendingReadyCount > 0)}
              className="px-5 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap shadow-sm shadow-rose-950"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>
                {pendingReadyCount > 0
                  ? `Render All Videos (${pendingReadyCount})`
                  : `Re-Render All (${readyCount})`}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* Live Batch Progress Banner */}
      {isBatchRendering && batchStatus && (
        <div className="bg-neutral-900 border border-rose-800/50 rounded-xl p-4 space-y-2.5">
          <div className="flex items-center justify-between text-xs gap-3">
            <span className="font-semibold text-rose-400 truncate">
              {batchStatus.activeCount > 1
                ? `Rendering ${batchStatus.activeCount} Videos Together · ${batchStatus.completedCount}/${batchStatus.totalCount} Completed`
                : `Rendering Video ${batchStatus.currentIndex} of ${batchStatus.totalCount} — ${batchStatus.currentTitle}`}
            </span>
            <span className="font-mono tabular-nums text-neutral-200">
              {batchStatus.currentPercent}%
            </span>
          </div>
          <div className="w-full h-2.5 bg-neutral-800 rounded-full overflow-hidden">
            <div
              className="h-full bg-linear-to-r from-rose-600 to-amber-400 transition-all duration-150"
              style={{
                width: `${Math.min(100, batchStatus.currentPercent)}%`,
              }}
            />
          </div>
          <p className="text-[11px] text-neutral-400">
            All videos are encoding in parallel. Keep this tab open until completed — finished videos are automatically added to Saved Videos.
          </p>
        </div>
      )}

      {/* Step 0: Template & Media Layout Setup (Set Once for All Videos) */}
      <BulkTemplateSetup
        baseProject={baseProject}
        activeLogo={activeLogo}
        placementMode={placementMode}
        sequencePreset={sequencePreset}
        useStudioBgFallback={useStudioBgFallback}
        autoHighlightNumbers={autoHighlightNumbers}
        autoHighlightKeywords={autoHighlightKeywords}
        mediaPool={mediaPool}
        queue={queue}
        isBatchRendering={isBatchRendering}
        onUpdateProject={onUpdateProject}
        onRestoreDefaults={onRestoreDefaults}
      />

      {/* Step 0B: Background Music for All Bulk Videos */}
      <BulkMusicSection
        audio={baseProject.audio}
        disabled={isBatchRendering}
        isExpanded={isMusicExpanded}
        onToggleExpand={() => setIsMusicExpanded((prev) => !prev)}
        onChangeAudio={handleChangeBulkAudio}
      />

      {/* Step 1 & 2: Bulk Media Upload + Smart Auto-Detect Titles & Scripts */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left: Bulk Images / Media Pool */}
        <div className="lg:col-span-5 bg-neutral-900 border border-neutral-800 rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-neutral-100 flex items-center gap-1.5">
                <ImageIcon className="w-4 h-4 text-amber-400" />
                <span>1. Upload All Images / Videos</span>
              </h2>
              <p className="text-xs text-neutral-400 mt-0.5">
                Auto-sorted by filename and paired in order with your scripts.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={isBatchRendering}
                onClick={handlePasteButtonForPool}
                title="Paste copied images from clipboard into Media Pool (or press Ctrl+V)"
                className="px-2 py-1 rounded-md bg-neutral-800 hover:bg-neutral-700 text-[11px] font-medium text-amber-300 flex items-center gap-1 cursor-pointer"
              >
                <Clipboard className="w-3 h-3" />
                <span>Paste</span>
              </button>
              {mediaPool.length > 0 && (
                <button
                  type="button"
                  disabled={isBatchRendering}
                  onClick={() => {
                    onMediaPoolChange([]);
                    onQueueChange((prev) =>
                      prev.map((r) => ({
                        ...r,
                        backgroundMedia: null,
                        sequenceMedia: [null, null, null],
                      }))
                    );
                  }}
                  className="text-xs text-neutral-400 hover:text-rose-400 cursor-pointer"
                >
                  Clear Pool
                </button>
              )}
            </div>
          </div>

          <input
            ref={bulkUploadRef}
            type="file"
            multiple
            accept=".mp4,.webm,.mov,.jpg,.jpeg,.png,.webp,.gif,image/*,video/*"
            onChange={(e) => {
              handleBulkMediaUpload(e.target.files);
              e.target.value = '';
            }}
            className="hidden"
          />

          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDraggingPool(true);
            }}
            onDragLeave={() => setIsDraggingPool(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDraggingPool(false);
              handleBulkMediaUpload(e.dataTransfer.files);
            }}
            onClick={() => {
              setActivePasteRowId(null);
              bulkUploadRef.current?.click();
            }}
            className={`border-2 border-dashed rounded-xl p-5 text-center cursor-pointer transition-colors ${
              isDraggingPool
                ? 'border-amber-400 bg-amber-950/20'
                : 'border-neutral-800 bg-neutral-950/60 hover:border-amber-400/60'
            }`}
          >
            <Upload className="w-6 h-6 text-amber-400 mx-auto mb-2" />
            <div className="text-xs font-semibold text-neutral-200">
              {isProcessingMedia
                ? 'Decoding uploaded files...'
                : 'Drop All Images / Videos Here, Click to Select, or Press Ctrl+V'}
            </div>
            <div className="text-[11px] text-neutral-400 mt-1">
              Select or paste 3, 4, 5, 10, 20+ JPG, PNG, WebP, or MP4 files at once
            </div>
          </div>

          {pasteNotice && (
            <div className="p-2 rounded-lg bg-emerald-950/50 border border-emerald-700/60 text-xs text-emerald-200 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <span>{pasteNotice}</span>
              </div>
              <button
                type="button"
                onClick={() => setPasteNotice(null)}
                className="text-emerald-300/80 hover:text-white cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          )}

          {mediaError && (
            <div className="p-2.5 rounded-lg bg-rose-950/50 border border-rose-800/60 text-xs text-rose-200 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span>{mediaError}</span>
            </div>
          )}

          {/* Media Distribution Settings */}
          <div className="space-y-3 pt-2 border-t border-neutral-800">
            <div>
              <label className="text-xs font-semibold text-neutral-300 block mb-1.5">
                How to Assign Uploaded Images per Video
              </label>
              <div className="grid grid-cols-2 gap-1.5">
                {(
                  [
                    { id: 'slot-1', label: '1 Image → Slot 1' },
                    { id: 'background', label: '1 Image → Background' },
                    { id: 'sequence-2', label: '2 Images → Slots 1–2' },
                    { id: 'sequence-3', label: '3 Images → Slots 1–3' },
                    { id: 'sequence-4', label: '4 Images → Slots 1–4' },
                    { id: 'sequence-5', label: '5 Images → Slots 1–5' },
                  ] as { id: BulkMediaPlacement; label: string }[]
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    disabled={isBatchRendering}
                    onClick={() => {
                      setPlacementMode(m.id);
                      if (mediaPool.length > 0) {
                        handleRedistributeMedia(m.id);
                      }
                    }}
                    className={`py-1.5 px-2.5 rounded-lg text-xs font-medium border text-left cursor-pointer transition-colors ${
                      placementMode === m.id
                        ? 'bg-amber-400 text-black border-amber-300 font-semibold'
                        : 'bg-neutral-950 text-neutral-300 border-neutral-800 hover:border-neutral-700'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}

                <div
                  className={`col-span-2 flex items-center justify-between gap-2 py-1 px-2.5 rounded-lg border transition-colors ${
                    placementMode === 'sequence-custom'
                      ? 'bg-amber-400/15 border-amber-400 text-amber-200'
                      : 'bg-neutral-950 border-neutral-800 text-neutral-300'
                  }`}
                >
                  <button
                    type="button"
                    disabled={isBatchRendering}
                    onClick={() => {
                      setPlacementMode('sequence-custom');
                      if (mediaPool.length > 0) {
                        handleRedistributeMedia('sequence-custom', customGroupSize);
                      }
                    }}
                    className="text-xs font-medium text-left flex-1 cursor-pointer"
                  >
                    Custom Count → Slots 1–{customGroupSize} per video
                  </button>
                  <input
                    type="number"
                    min={1}
                    max={12}
                    disabled={isBatchRendering}
                    value={customGroupSize}
                    onChange={(e) => {
                      const nextVal = Math.max(
                        1,
                        Math.min(12, Math.round(Number(e.target.value) || 1))
                      );
                      setCustomGroupSize(nextVal);
                      setPlacementMode('sequence-custom');
                      if (mediaPool.length > 0) {
                        handleRedistributeMedia('sequence-custom', nextVal);
                      }
                    }}
                    aria-label="Custom number of images per video"
                    className="w-12 bg-neutral-900 border border-neutral-700 rounded px-1.5 py-0.5 text-xs font-mono text-center text-amber-300 focus:outline-none focus:border-amber-400"
                  />
                </div>
              </div>
            </div>

            {placementMode !== 'background' && (
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs text-neutral-400">
                  Sequence Motion:
                </label>
                <select
                  value={sequencePreset}
                  onChange={(e) =>
                    setSequencePreset(
                      e.target.value as 'studio' | AutoAnimationPreset
                    )
                  }
                  className="bg-neutral-950 border border-neutral-800 rounded-lg px-2.5 py-1.5 text-xs text-neutral-200"
                >
                  <option value="zoom-in">Zoom In (Smooth)</option>
                  <option value="zoom-out">Zoom Out</option>
                  <option value="zoom-in-out">Zoom In & Out</option>
                  <option value="slide-left-right">Slide Left → Right</option>
                  <option value="slide-right-left">Slide Right → Left</option>
                  <option value="pan-left">Pan Left</option>
                  <option value="pan-right">Pan Right</option>
                  <option value="studio">Keep Studio Slot Preset</option>
                  <option value="none">None (Static)</option>
                </select>
              </div>
            )}

            <label className="flex items-center gap-2 text-xs text-neutral-300 cursor-pointer">
              <input
                type="checkbox"
                checked={useStudioBgFallback}
                onChange={(e) => setUseStudioBgFallback(e.target.checked)}
                className="accent-rose-600 rounded"
              />
              <span>
                Use Studio Background ({baseProject.mediaName || 'None active'}) when row has no Background
              </span>
            </label>
          </div>

          {/* Media Pool Thumbnails */}
          {mediaPool.length > 0 && (
            <div className="space-y-2 pt-2 border-t border-neutral-800">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-neutral-300 flex items-center gap-1.5">
                  <Layers className="w-3.5 h-3.5 text-amber-400" />
                  <span>Media Pool ({mediaPool.length} files)</span>
                </span>
                <button
                  type="button"
                  disabled={isBatchRendering}
                  onClick={() => handleRedistributeMedia(placementMode)}
                  className="text-xs text-amber-400 hover:text-amber-300 font-medium flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>Re-apply Order</span>
                </button>
              </div>

              <div className="grid grid-cols-4 gap-2 max-h-52 overflow-y-auto pr-1">
                {mediaPool.map((asset, i) => (
                  <div
                    key={asset.id}
                    className="relative aspect-square rounded-lg overflow-hidden bg-black border border-neutral-800 group"
                  >
                    {asset.type === 'video' ? (
                      <video
                        src={asset.url}
                        preload="metadata"
                        className="w-full h-full object-cover"
                        muted
                        playsInline
                      />
                    ) : (
                      <img
                        src={asset.url}
                        alt={asset.name}
                        className="w-full h-full object-cover"
                      />
                    )}
                    <span className="absolute top-1 left-1 px-1 py-0.5 rounded bg-black/80 text-[10px] font-mono text-amber-300">
                      {i + 1}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleRemovePoolAsset(asset.id)}
                      className="absolute top-1 right-1 w-4 h-4 rounded-full bg-black/80 hover:bg-rose-600 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Right: Smart Auto-Detect Titles & Scripts Paste */}
        <div className="lg:col-span-7 bg-neutral-900 border border-neutral-800 rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-neutral-100 flex items-center gap-1.5">
                <FileText className="w-4 h-4 text-rose-400" />
                <span>2. Paste Titles & Scripts</span>
              </h2>
              <p className="text-xs text-neutral-400 mt-0.5">
                Paste all <span className="text-neutral-200 font-medium">TITLE:</span> and{' '}
                <span className="text-neutral-200 font-medium">SCRIPT (...):</span> blocks together — separated automatically.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <div className="flex items-center gap-1 bg-neutral-950 p-0.5 rounded-lg border border-neutral-800">
                <button
                  type="button"
                  onClick={() => setInputMode('smart')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-medium cursor-pointer transition-colors ${
                    inputMode === 'smart'
                      ? 'bg-rose-600 text-white'
                      : 'text-neutral-400 hover:text-white'
                  }`}
                >
                  Smart Paste (TITLE + SCRIPT)
                </button>
                <button
                  type="button"
                  onClick={() => setInputMode('separate')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-medium cursor-pointer transition-colors ${
                    inputMode === 'separate'
                      ? 'bg-rose-600 text-white'
                      : 'text-neutral-400 hover:text-white'
                  }`}
                >
                  Separate Boxes
                </button>
              </div>

              <button
                type="button"
                disabled={isBatchRendering}
                onClick={handleLoadSampleBatch}
                className="px-2.5 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-xs font-medium text-neutral-200 cursor-pointer transition-colors"
              >
                Load Sample
              </button>
            </div>
          </div>

          {inputMode === 'smart' ? (
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-xs font-semibold text-neutral-300">
                  Paste All Video Blocks Here (Auto-Detects TITLE & SCRIPT)
                </label>
                <span className="text-xs font-mono tabular-nums text-amber-400">
                  Detected: {parsedSmartEntries.length} Title{parsedSmartEntries.length !== 1 ? 's' : ''} · {parsedSmartEntries.length} Script{parsedSmartEntries.length !== 1 ? 's' : ''}
                </span>
              </div>
              <textarea
                rows={11}
                disabled={isBatchRendering}
                value={smartInput}
                onChange={(e) => handleSmartInputChange(e.target.value)}
                placeholder={`TITLE: The Forgotten Automatics You Could Push Start #shorts #v8 #engines\nSCRIPT (64 words): Today you cannot push start an automatic. But some early automatics could do it. Transmissions like early Powerglides and TorqueFlites had a second oil pump at the rear...\n\nTITLE: Second Video Title #shorts\nSCRIPT (52 words): Second video script text here...`}
                className="w-full bg-neutral-950 border border-neutral-800 rounded-lg p-3 text-xs text-neutral-100 placeholder-neutral-500 focus:outline-none focus:border-amber-400 resize-y leading-relaxed"
              />
              <p className="text-[11px] text-neutral-400 mt-1.5">
                Supports <span className="font-mono text-neutral-300">TITLE:</span> and{' '}
                <span className="font-mono text-neutral-300">SCRIPT (61 words):</span> or{' '}
                <span className="font-mono text-neutral-300">SCRIPT:</span> — automatically ignores{' '}
                <span className="font-mono text-neutral-300">TAGS:</span>,{' '}
                <span className="font-mono text-neutral-300">DESCRIPTION:</span>, and{' '}
                <span className="font-mono text-neutral-300">IMAGE SUGGESTIONS:</span> so only Title & Script are used.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-semibold text-neutral-300">
                    Video Titles (1 title per line)
                  </label>
                  <span className="text-xs font-mono tabular-nums text-neutral-400">
                    {parsedTitles.length} titles
                  </span>
                </div>
                <textarea
                  rows={4}
                  disabled={isBatchRendering}
                  value={titlesInput}
                  onChange={(e) => handleSeparateTitlesChange(e.target.value)}
                  placeholder={`Title for Video 1\nTitle for Video 2\nTitle for Video 3`}
                  className="w-full bg-neutral-950 border border-neutral-800 rounded-lg p-3 text-xs text-neutral-100 placeholder-neutral-500 focus:outline-none focus:border-amber-400 resize-y leading-relaxed"
                />
              </div>

              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                  <label className="text-xs font-semibold text-neutral-300">
                    All Scripts (separated by delimiter)
                  </label>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-neutral-400">Split by:</span>
                    <div className="flex items-center gap-1 bg-neutral-950 p-0.5 rounded-md border border-neutral-800">
                      {(
                        [
                          { id: '---', label: '---' },
                          { id: '===', label: '===' },
                          { id: 'blank-line', label: 'Blank Line' },
                        ] as { id: BulkScriptDelimiter; label: string }[]
                      ).map((d) => (
                        <button
                          key={d.id}
                          type="button"
                          onClick={() => handleDelimiterChange(d.id)}
                          className={`px-2 py-0.5 rounded text-[11px] font-mono cursor-pointer transition-colors ${
                            delimiter === d.id
                              ? 'bg-rose-600 text-white font-semibold'
                              : 'text-neutral-400 hover:text-white'
                          }`}
                        >
                          {d.label}
                        </button>
                      ))}
                    </div>
                    <span className="text-xs font-mono tabular-nums text-amber-400">
                      {parsedScripts.length} scripts
                    </span>
                  </div>
                </div>

                <textarea
                  rows={5}
                  disabled={isBatchRendering}
                  value={scriptsInput}
                  onChange={(e) => handleSeparateScriptsChange(e.target.value)}
                  placeholder={
                    delimiter === 'blank-line'
                      ? `Script 1 text here...\n\nScript 2 text here...\n\nScript 3 text here...`
                      : `Script 1 text here...\n${delimiter}\nScript 2 text here...`
                  }
                  className="w-full bg-neutral-950 border border-neutral-800 rounded-lg p-3 text-xs text-neutral-100 placeholder-neutral-500 focus:outline-none focus:border-rose-500 resize-y leading-relaxed"
                />
              </div>
            </div>
          )}

          {/* Highlight & Export Options */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
            <div className="bg-neutral-950/70 border border-neutral-800 rounded-lg p-3 space-y-2">
              <div className="text-xs font-semibold text-neutral-300">
                Script Auto-Formatting
              </div>
              <label className="flex items-center gap-2 text-xs text-neutral-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoHighlightNumbers}
                  onChange={(e) => setAutoHighlightNumbers(e.target.checked)}
                  className="accent-amber-400 rounded"
                />
                <span>Highlight numbers & measurements</span>
              </label>
              <label className="flex items-center gap-2 text-xs text-neutral-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoHighlightKeywords}
                  onChange={(e) => setAutoHighlightKeywords(e.target.checked)}
                  className="accent-amber-400 rounded"
                />
                <span>Highlight key words & locations</span>
              </label>
            </div>

            <div className="bg-neutral-950/70 border border-neutral-800 rounded-lg p-3 space-y-2">
              <div className="text-xs font-semibold text-neutral-300">
                Bulk Export & Titles (.txt) Options
              </div>
              <label className="flex items-center gap-2 text-xs text-neutral-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoDownloadTitlesTxt}
                  onChange={(e) => setAutoDownloadTitlesTxt(e.target.checked)}
                  className="accent-rose-600 rounded"
                />
                <span>Auto-download Titles .txt after render</span>
              </label>
              <label className="flex items-center gap-2 text-xs text-neutral-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoDownloadVideos}
                  onChange={(e) => setAutoDownloadVideos(e.target.checked)}
                  className="accent-rose-600 rounded"
                />
                <span>Auto-download each video when ready</span>
              </label>
              <div className="flex items-center justify-between gap-2 pt-0.5">
                <span className="text-[11px] text-neutral-400">.txt Format:</span>
                <select
                  value={txtFormat}
                  onChange={(e) =>
                    setTxtFormat(e.target.value as BulkTextExportFormat)
                  }
                  className="bg-neutral-900 border border-neutral-800 rounded px-2 py-1 text-[11px] text-neutral-200"
                >
                  <option value="titles-only">Titles Only (1 per line)</option>
                  <option value="numbered-with-files">Numbered + Video Filenames</option>
                  <option value="full-metadata">Full (Title + File + Script)</option>
                </select>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Step 3: Batch Queue (No per-row Render clutter — single Render All button above!) */}
      <div className="bg-neutral-900 border border-neutral-800 rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-neutral-800 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <h3 className="text-sm font-bold text-neutral-100">
              Batch Video Queue ({queue.length})
            </h3>
            <span className="text-xs text-neutral-400 font-mono tabular-nums">
              {readyCount} Ready · {queue.filter((q) => q.reviewed).length}/{queue.length} Checked · {completedCount} Rendered
            </span>
            {pasteNotice && (
              <span className="text-xs text-emerald-300 bg-emerald-950/60 border border-emerald-700/60 rounded-md px-2 py-0.5 flex items-center gap-1">
                <CheckCircle2 className="w-3 h-3 shrink-0" />
                <span>{pasteNotice}</span>
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {queue.length > 0 && (
              <button
                type="button"
                disabled={isBatchRendering}
                onClick={() => setPreviewModalIndex(0)}
                className="px-3 py-1 rounded-md bg-amber-400 hover:bg-amber-300 text-black text-xs font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <Eye className="w-3.5 h-3.5" />
                <span>Preview All Videos</span>
              </button>
            )}
            <button
              type="button"
              disabled={isBatchRendering}
              onClick={() =>
                onQueueChange((prev) => [
                  ...prev,
                  {
                    id: `bulk-row-${Date.now()}`,
                    title: `Short Video ${prev.length + 1}`,
                    scriptRaw: '',
                    backgroundMedia: null,
                    sequenceMedia: [null, null, null],
                    status: 'pending',
                    progressPercent: 0,
                  },
                ])
              }
              className="px-2.5 py-1 rounded-md bg-neutral-800 hover:bg-neutral-700 text-xs text-neutral-200 font-medium flex items-center gap-1 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Row</span>
            </button>
            {queue.length > 0 && (
              <>
                <button
                  type="button"
                  disabled={isBatchRendering}
                  onClick={handleDownloadTitlesTxt}
                  className="px-2.5 py-1 rounded-md bg-neutral-800 hover:bg-neutral-700 text-xs text-amber-300 font-medium flex items-center gap-1 cursor-pointer"
                >
                  <FileText className="w-3.5 h-3.5" />
                  <span>Save Titles .txt</span>
                </button>
                <button
                  type="button"
                  disabled={isBatchRendering}
                  onClick={() => onQueueChange([])}
                  className="px-2.5 py-1 rounded-md bg-neutral-950 hover:bg-rose-950 text-xs text-neutral-400 hover:text-rose-400 border border-neutral-800 cursor-pointer"
                >
                  Clear Queue
                </button>
              </>
            )}
          </div>
        </div>

        {queue.length === 0 ? (
          <div className="py-12 px-4 text-center space-y-2">
            <p className="text-sm font-semibold text-neutral-300">
              Ready for Your Batch
            </p>
            <p className="text-xs text-neutral-400 max-w-md mx-auto">
              Upload your images on the left and paste your <span className="text-neutral-200">TITLE:</span> + <span className="text-neutral-200">SCRIPT:</span> blocks on the right — your queue will build automatically so you can render all videos with one click.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-neutral-800">
            {queue.map((item, idx) => {
              const mediaReady = isRowMediaReady(item);
              const scriptReady = isRowScriptReady(item);
              const isExpanded = expandedRowId === item.id;
              const isActivePasteTarget = activePasteRowId === item.id;
              const isDragTarget = dragOverRowId === item.id;
              const rowHasAnyMedia =
                !!item.backgroundMedia?.url ||
                item.sequenceMedia.some((s) => !!s?.url);
              const visibleSlotCount = Math.max(3, item.sequenceMedia.length);

              return (
                <div
                  key={item.id}
                  onClick={() => setActivePasteRowId(item.id)}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (dragOverRowId !== item.id) {
                      setDragOverRowId(item.id);
                    }
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                      setDragOverRowId(null);
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOverRowId(null);
                    if (isBatchRendering) return;
                    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                      setActivePasteRowId(item.id);
                      handleRowFilesUpload(item.id, e.dataTransfer.files, 'append-seq');
                    }
                  }}
                  className={`p-4 space-y-3 transition-colors ${
                    isDragTarget
                      ? 'bg-amber-950/30 ring-1 ring-inset ring-amber-400'
                      : isActivePasteTarget
                      ? 'bg-neutral-950/70 ring-1 ring-inset ring-amber-400/40'
                      : 'hover:bg-neutral-950/40'
                  }`}
                >
                  <div className="flex flex-col lg:flex-row lg:items-center gap-4">
                    {/* Index + Title + Script Summary */}
                    <div className="flex-1 min-w-0 space-y-1.5">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-mono font-bold text-neutral-400 w-7 shrink-0 tabular-nums">
                          #{String(idx + 1).padStart(2, '0')}
                        </span>
                        <input
                          type="text"
                          disabled={isBatchRendering}
                          value={item.title}
                          onChange={(e) => {
                            const val = e.target.value;
                            onQueueChange((prev) =>
                              prev.map((r) =>
                                r.id === item.id ? { ...r, title: val } : r
                              )
                            );
                          }}
                          placeholder="Video title..."
                          className="flex-1 bg-neutral-950 border border-neutral-800 rounded-lg px-2.5 py-1.5 text-xs font-semibold text-neutral-100 focus:outline-none focus:border-amber-400"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedRowId(isExpanded ? null : item.id)
                          }
                          className="px-2.5 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-[11px] font-medium text-neutral-200 flex items-center gap-1 cursor-pointer shrink-0"
                        >
                          <span>{isExpanded ? 'Hide Script' : 'Edit Script'}</span>
                          {isExpanded ? (
                            <ChevronUp className="w-3 h-3" />
                          ) : (
                            <ChevronDown className="w-3 h-3" />
                          )}
                        </button>
                      </div>

                      <div className="pl-9 text-xs text-neutral-400 truncate">
                        {item.scriptRaw.trim()
                          ? item.scriptRaw.replace(/\s+/g, ' ').slice(0, 120)
                          : 'No script detected yet for this row.'}
                      </div>
                    </div>

                    {/* Assigned Media Thumbnails (Bg + Unlimited Sequence Slots + Multi-Add + Copy/Paste) */}
                    <div className="flex flex-wrap items-center gap-1.5 pl-9 lg:pl-0 shrink-0 max-w-full lg:max-w-[360px]">
                      <div className="relative group">
                        <button
                          type="button"
                          disabled={isBatchRendering}
                          onClick={(e) => {
                            e.stopPropagation();
                            setActivePasteRowId(item.id);
                            setRowUploadTarget({ itemId: item.id, target: 'bg' });
                            rowMediaInputRef.current?.click();
                          }}
                          title={
                            item.backgroundMedia
                              ? `Background: ${item.backgroundMedia.name} (Click to replace)`
                              : 'Click to assign Background media'
                          }
                          className="w-11 h-14 rounded-lg border border-neutral-800 bg-neutral-950 overflow-hidden flex flex-col items-center justify-center relative cursor-pointer hover:border-rose-500"
                        >
                          {item.backgroundMedia ? (
                            item.backgroundMedia.type === 'video' ? (
                              <video
                                src={item.backgroundMedia.url}
                                preload="metadata"
                                className="w-full h-full object-cover"
                                muted
                              />
                            ) : (
                              <img
                                src={item.backgroundMedia.url}
                                alt={item.backgroundMedia.name}
                                className="w-full h-full object-cover"
                              />
                            )
                          ) : (
                            <span className="text-[9px] text-neutral-500 font-medium text-center px-0.5">
                              Bg
                            </span>
                          )}
                        </button>
                        {item.backgroundMedia && !isBatchRendering && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onQueueChange((prev) =>
                                prev.map((r) =>
                                  r.id === item.id
                                    ? {
                                        ...r,
                                        backgroundMedia: null,
                                        status: 'pending',
                                        progressPercent: 0,
                                        exportedVideo: undefined,
                                      }
                                    : r
                                )
                              );
                            }}
                            title="Clear Background"
                            className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-black/90 hover:bg-rose-600 border border-neutral-700 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
                          >
                            <X className="w-2.5 h-2.5" />
                          </button>
                        )}
                      </div>

                      {Array.from({ length: visibleSlotCount }, (_, slotIdx) => {
                        const slotAsset = item.sequenceMedia[slotIdx];
                        return (
                          <div key={slotIdx} className="relative group">
                            <button
                              type="button"
                              disabled={isBatchRendering}
                              onClick={(e) => {
                                e.stopPropagation();
                                setActivePasteRowId(item.id);
                                setRowUploadTarget({ itemId: item.id, target: slotIdx });
                                rowMediaInputRef.current?.click();
                              }}
                              title={
                                slotAsset
                                  ? `Slot ${slotIdx + 1}: ${slotAsset.name} (Click to replace or select multiple images)`
                                  : `Click to add 1 or multiple images starting at Slot ${slotIdx + 1}`
                              }
                              className="w-11 h-14 rounded-lg border border-neutral-800 bg-neutral-950 overflow-hidden flex flex-col items-center justify-center relative cursor-pointer hover:border-amber-400"
                            >
                              {slotAsset ? (
                                slotAsset.type === 'video' ? (
                                  <video
                                    src={slotAsset.url}
                                    preload="metadata"
                                    className="w-full h-full object-cover"
                                    muted
                                  />
                                ) : (
                                  <img
                                    src={slotAsset.url}
                                    alt={slotAsset.name}
                                    className="w-full h-full object-cover"
                                  />
                                )
                              ) : (
                                <span className="text-[9px] text-neutral-500 font-medium">
                                  S{slotIdx + 1}
                                </span>
                              )}
                            </button>
                            {slotAsset && !isBatchRendering && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onQueueChange((prev) =>
                                    prev.map((r) => {
                                      if (r.id !== item.id) return r;
                                      const nextSeq = [...r.sequenceMedia];
                                      nextSeq[slotIdx] = null;
                                      while (
                                        nextSeq.length > 3 &&
                                        !nextSeq[nextSeq.length - 1]?.url
                                      ) {
                                        nextSeq.pop();
                                      }
                                      return {
                                        ...r,
                                        sequenceMedia: nextSeq,
                                        status: 'pending',
                                        progressPercent: 0,
                                        exportedVideo: undefined,
                                      };
                                    })
                                  );
                                }}
                                title={`Remove Slot ${slotIdx + 1}`}
                                className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-black/90 hover:bg-rose-600 border border-neutral-700 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
                              >
                                <X className="w-2.5 h-2.5" />
                              </button>
                            )}
                          </div>
                        );
                      })}

                      <div className="flex flex-col gap-1 pl-0.5">
                        <button
                          type="button"
                          disabled={isBatchRendering}
                          onClick={(e) => {
                            e.stopPropagation();
                            setActivePasteRowId(item.id);
                            setRowUploadTarget({
                              itemId: item.id,
                              target: 'append-seq',
                            });
                            rowMediaInputRef.current?.click();
                          }}
                          title="Select multiple images (3, 4, 5+) at once for this video"
                          className="h-6 px-1.5 rounded border border-neutral-700 bg-neutral-900 hover:border-amber-400 hover:text-amber-300 text-[10px] font-medium text-neutral-300 flex items-center justify-center gap-0.5 cursor-pointer"
                        >
                          <Plus className="w-3 h-3" />
                          <span>Multi</span>
                        </button>

                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            disabled={isBatchRendering}
                            onClick={(e) => {
                              e.stopPropagation();
                              handlePasteButtonForRow(item.id, idx);
                            }}
                            title="Paste copied images into this video (or select row & press Ctrl+V)"
                            className={`h-6 px-1.5 rounded border text-[10px] font-medium flex items-center justify-center gap-0.5 cursor-pointer ${
                              isActivePasteTarget
                                ? 'border-amber-400 bg-amber-400/20 text-amber-300'
                                : 'border-neutral-700 bg-neutral-900 hover:border-amber-400 text-neutral-300 hover:text-amber-300'
                            }`}
                          >
                            <Clipboard className="w-2.5 h-2.5" />
                            <span>Paste</span>
                          </button>

                          {rowHasAnyMedia && (
                            <button
                              type="button"
                              disabled={isBatchRendering}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleCopyRowMedia(item, idx);
                              }}
                              title="Copy all images from this video row"
                              className="h-6 px-1.5 rounded border border-neutral-700 bg-neutral-900 hover:border-sky-400 hover:text-sky-300 text-[10px] font-medium text-neutral-300 flex items-center justify-center cursor-pointer"
                            >
                              <Copy className="w-2.5 h-2.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Status & Actions (Preview, Save if rendered, Delete) */}
                    <div className="flex flex-wrap items-center justify-between lg:justify-end gap-2 pl-9 lg:pl-0 shrink-0 min-w-[240px]">
                      <div className="text-xs font-mono tabular-nums flex items-center gap-1.5">
                        {item.customLayout && (
                          <span
                            className="text-[10px] px-1.5 py-0.5 rounded bg-amber-400/15 border border-amber-400/40 text-amber-300"
                            title="This video has its own independent layout settings"
                          >
                            Custom
                          </span>
                        )}
                        {item.customAudio && (
                          <span
                            className="text-[10px] px-1.5 py-0.5 rounded bg-rose-500/15 border border-rose-500/40 text-rose-300"
                            title="This video has its own independent music setting"
                          >
                            {item.customAudio.enabled === false ? 'Muted' : 'Music'}
                          </span>
                        )}
                        <span
                          className="text-[10px] px-1.5 py-0.5 rounded bg-neutral-950 border border-neutral-800 text-neutral-300"
                          title="Video length (customizable in Preview)"
                        >
                          {item.customDurationSeconds ?? baseProject.durationSeconds}s
                        </span>
                        {item.status === 'rendering' ? (
                          <span className="text-rose-400 font-semibold">
                            Rendering {item.progressPercent}%
                          </span>
                        ) : item.status === 'completed' && item.exportedVideo ? (
                          <span className="text-emerald-400 flex items-center gap-1">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>
                              {(item.exportedVideo.sizeBytes / (1024 * 1024)).toFixed(1)} MB
                            </span>
                          </span>
                        ) : item.status === 'error' ? (
                          <span className="text-rose-400" title={item.errorMessage}>
                            Failed
                          </span>
                        ) : !mediaReady || !scriptReady ? (
                          <span className="text-amber-400">
                            {!mediaReady ? 'Needs Media' : 'Needs Script'}
                          </span>
                        ) : item.reviewed ? (
                          <span className="text-emerald-400">Checked</span>
                        ) : (
                          <span className="text-neutral-400">Ready</span>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isBatchRendering}
                          onClick={() => setPreviewModalIndex(idx)}
                          title="Play & inspect video before rendering"
                          className="px-2.5 py-1.5 rounded-lg bg-neutral-800 hover:bg-amber-400 hover:text-black text-neutral-100 text-xs font-semibold flex items-center gap-1 cursor-pointer transition-colors"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>Preview</span>
                        </button>

                        {item.exportedVideo && (
                          <button
                            type="button"
                            onClick={() =>
                              triggerVideoDownload(
                                item.exportedVideo!.videoUrl,
                                getSafeVideoFilename(
                                  item.title,
                                  idx,
                                  item.exportedVideo!.duration,
                                  item.exportedVideo!.mimeType
                                )
                              )
                            }
                            className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold flex items-center gap-1 cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>Save</span>
                          </button>
                        )}

                        <button
                          type="button"
                          disabled={isBatchRendering}
                          onClick={() =>
                            onQueueChange((prev) =>
                              prev.filter((r) => r.id !== item.id)
                            )
                          }
                          title="Remove row"
                          className="p-1.5 rounded-lg text-neutral-400 hover:text-rose-400 hover:bg-neutral-800 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Expanded inline script & media clear controls */}
                  {isExpanded && (
                    <div className="pl-9 pt-2 space-y-2">
                      <textarea
                        rows={4}
                        disabled={isBatchRendering}
                        value={item.scriptRaw}
                        onChange={(e) => {
                          const val = e.target.value;
                          onQueueChange((prev) =>
                            prev.map((r) =>
                              r.id === item.id
                                ? { ...r, scriptRaw: val, status: 'pending', progressPercent: 0 }
                                : r
                            )
                          );
                        }}
                        placeholder="Edit script for this video..."
                        className="w-full bg-neutral-950 border border-neutral-800 rounded-lg p-2.5 text-xs text-neutral-100 focus:outline-none focus:border-amber-400 resize-y"
                      />
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-neutral-400">
                        {item.backgroundMedia && (
                          <button
                            type="button"
                            onClick={() =>
                              onQueueChange((prev) =>
                                prev.map((r) =>
                                  r.id === item.id ? { ...r, backgroundMedia: null } : r
                                )
                              )
                            }
                            className="px-2 py-0.5 rounded bg-neutral-800 hover:text-rose-400 cursor-pointer"
                          >
                            Clear Bg ({item.backgroundMedia.name}) ×
                          </button>
                        )}
                        {item.sequenceMedia.map((sm, si) =>
                          sm ? (
                            <button
                              key={si}
                              type="button"
                              onClick={() =>
                                onQueueChange((prev) =>
                                  prev.map((r) => {
                                    if (r.id !== item.id) return r;
                                    const nextSeq = [...r.sequenceMedia];
                                    nextSeq[si] = null;
                                    return { ...r, sequenceMedia: nextSeq };
                                  })
                                )
                              }
                              className="px-2 py-0.5 rounded bg-neutral-800 hover:text-rose-400 cursor-pointer"
                            >
                              Clear Slot {si + 1} ({sm.name}) ×
                            </button>
                          ) : null
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Pre-Render Live Video Preview & Mistake-Check Modal */}
      <BulkPreviewModal
        isOpen={previewModalIndex !== null && queue.length > 0}
        queue={queue}
        initialIndex={previewModalIndex ?? 0}
        baseProject={baseProject}
        activeLogo={activeLogo}
        placementMode={placementMode}
        buildOptions={buildOptions}
        useStudioBgFallback={useStudioBgFallback}
        onClose={() => setPreviewModalIndex(null)}
        onUpdateItem={handleUpdateQueueItem}
        onUpdateProject={onUpdateProject}
        onRestoreDefaults={onRestoreDefaults}
        onLoadInStudio={onLoadProjectInStudio}
      />
    </div>
  );
};
