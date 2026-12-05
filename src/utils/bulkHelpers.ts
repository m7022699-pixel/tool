import {
  AutoAnimationPreset,
  BulkQueueItem,
  BulkScriptDelimiter,
  BulkTextExportFormat,
  ImageSequenceSlot,
  VideoProject,
} from '../types';
import {
  findNumericWordIndices,
  parseParagraphTokens,
  parseScriptToBullets,
} from './scriptParser';
import { extractImportantKeywords, isWordKeyword } from './keywordExtractor';
import {
  clampZoom,
  generateSlotPresetKeyframes,
  remapTrackDuration,
} from './keyframeAnimation';

export function naturalSortFiles(files: FileList | File[]): File[] {
  const arr = Array.from(files);
  return arr.sort((a, b) =>
    a.name.localeCompare(b.name, undefined, {
      numeric: true,
      sensitivity: 'base',
    })
  );
}

export function splitBulkTitles(rawTitles: string): string[] {
  return (rawTitles || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function splitBulkScripts(
  rawScripts: string,
  delimiter: BulkScriptDelimiter
): string[] {
  const input = (rawScripts || '').trim();
  if (!input) return [];

  let parts: string[];
  if (delimiter === '---') {
    parts = input.split(/^\s*---+\s*$/m);
  } else if (delimiter === '===') {
    parts = input.split(/^\s*===+\s*$/m);
  } else {
    parts = input.split(/\r?\n\s*\r?\n+/);
  }

  return parts
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map((p) => {
      const extracted = extractStructuredTitleAndScript(p);
      return extracted.isStructured ? extracted.script : p;
    })
    .filter((p) => p.length > 0);
}

export interface ParsedBulkEntry {
  title: string;
  script: string;
  hasExplicitTitle?: boolean;
}

const TITLE_LINE_REGEX =
  /^(?:[-*•]\s*)?(?:#{1,6}\s*)?(?:\d+[.)]\s*)?(?:\*\*|__)?(?:VIDEO\s*\d*\s*[-:]\s*)?(?:TITLE|HEADING)(?:\s+\d+)?(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*(.*)$/i;
const SCRIPT_LINE_REGEX =
  /^(?:[-*•]\s*)?(?:#{1,6}\s*)?(?:\*\*|__)?SCRIPT(?:\s*\([^)]*\)|\s*\[[^\]]*\]|\s+\d+\s*(?:words?)?)?(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*(.*)$/i;
const INLINE_SCRIPT_SPLIT_REGEX =
  /\s+((?:\*\*|__)?SCRIPT(?:\s*\([^)]*\)|\s*\[[^\]]*\]|\s+\d+\s*(?:words?)?)?(?:\*\*|__)?\s*:\s*)/i;
const IGNORED_SECTION_LINE_REGEX =
  /^(?:[-*•]\s*)?(?:#{1,6}\s*)?(?:\d+[.)]\s*)?(?:\*\*|__)?(?:TAGS?|HASH\s*TAGS?|KEYWORDS?|SEO\s*TAGS?|DESCRIPTION|VIDEO\s+DESCRIPTION|YOUTUBE\s+DESCRIPTION|CAPTION|POST\s+CAPTION|IMAGE\s+SUGGESTIONS?|IMAGE\s+PROMPTS?|IMAGES?|VISUAL\s+SUGGESTIONS?|VISUAL\s+PROMPTS?|VISUALS?|MEDIA\s+SUGGESTIONS?|B[-\s]?ROLL(?:\s+SUGGESTIONS?)?|FOOTAGE(?:\s+SUGGESTIONS?)?|STOCK\s+FOOTAGE|SOURCES?|CITATIONS?|REFERENCES?|THUMBNAIL(?:\s+(?:TEXT|IDEA|SUGGESTIONS?))?|HOOK\s+NOTES?|PRODUCTION\s+NOTES?|VOICEOVER\s+NOTES?|WORD\s+COUNT|ESTIMATED\s+DURATION|CTA|CALL\s+TO\s+ACTION)(?:\s*\([^)]*\)|\s*\[[^\]]*\])?(?:\*\*|__)?\s*:\s*(.*)$/i;
const SEPARATOR_LINE_REGEX = /^\s*(?:---+|\*\*\*+|===+)\s*$/;

function cleanTrailingMarkdownWrapper(text: string): string {
  const trimmed = text.trim();
  if (
    (trimmed.endsWith('**') && !trimmed.slice(0, -2).includes('**')) ||
    (trimmed.endsWith('__') && !trimmed.slice(0, -2).includes('__'))
  ) {
    return trimmed.slice(0, -2).trim();
  }
  return trimmed;
}

/**
 * Automatically detects and separates TITLE: and SCRIPT (...): blocks from combined bulk text.
 * Ignores TAGS:, DESCRIPTION:, IMAGE SUGGESTIONS:, and any extra metadata sections/lines.
 * Supports:
 * - "TITLE: ..." followed by "SCRIPT (61 words): ..." or "SCRIPT: ..."
 * - Multiple blocks with or without blank lines or "---" separators
 * - Multi-line scripts (including bullet points) until ignored metadata or next TITLE:
 * - Fallback to "---" / "===" / blank-line splitting when no structured tags are present
 */
export function parseSmartBulkBlocks(rawInput: string): ParsedBulkEntry[] {
  const normalized = (rawInput || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  // Pre-split any line where TITLE: and SCRIPT (...): appear on the exact same line
  const rawLines = normalized.split('\n');
  const lines: string[] = [];
  for (const rawLine of rawLines) {
    if (TITLE_LINE_REGEX.test(rawLine.trim()) && INLINE_SCRIPT_SPLIT_REGEX.test(rawLine)) {
      const idx = rawLine.search(INLINE_SCRIPT_SPLIT_REGEX);
      if (idx > 0) {
        lines.push(rawLine.slice(0, idx).trim());
        lines.push(rawLine.slice(idx).trim());
        continue;
      }
    }
    lines.push(rawLine);
  }

  const hasExplicitTags = lines.some((l) => {
    const t = l.trim();
    return (
      TITLE_LINE_REGEX.test(t) ||
      SCRIPT_LINE_REGEX.test(t) ||
      IGNORED_SECTION_LINE_REGEX.test(t)
    );
  });

  if (!hasExplicitTags) {
    // Fallback: split plain blocks by --- / === or double blank lines
    const blocks = normalized
      .split(/^\s*(?:---+|===+)\s*$/m)
      .flatMap((chunk) =>
        chunk.includes('\n\n') ? chunk.split(/\n\s*\n+/) : [chunk]
      )
      .map((b) => b.trim())
      .filter(Boolean);

    return blocks.map((block, idx) => ({
      title: deriveDefaultTitleFromScript(block, idx),
      script: block,
      hasExplicitTitle: false,
    }));
  }

  const entries: ParsedBulkEntry[] = [];
  let currentTitle: string | null = null;
  let currentScriptLines: string[] = [];
  let inScript = false;
  let ignoringSection = false;

  const flushEntry = () => {
    const cleanScript = currentScriptLines.join('\n').trim();
    const cleanTitle = (currentTitle ?? '').trim();
    if (cleanTitle || cleanScript) {
      entries.push({
        title: cleanTitle || deriveDefaultTitleFromScript(cleanScript, entries.length),
        script: cleanScript,
        hasExplicitTitle: cleanTitle.length > 0,
      });
    }
    currentTitle = null;
    currentScriptLines = [];
    inScript = false;
    ignoringSection = false;
  };

  for (const line of lines) {
    const trimmed = line.trim();

    if (SEPARATOR_LINE_REGEX.test(trimmed)) {
      if (currentTitle !== null || currentScriptLines.length > 0) {
        flushEntry();
      } else {
        ignoringSection = false;
        inScript = false;
      }
      continue;
    }

    const titleMatch = trimmed.match(TITLE_LINE_REGEX);
    if (titleMatch) {
      if (currentTitle !== null || currentScriptLines.length > 0) {
        flushEntry();
      }
      currentTitle = cleanTrailingMarkdownWrapper(titleMatch[1]);
      inScript = false;
      ignoringSection = false;
      continue;
    }

    const scriptMatch = trimmed.match(SCRIPT_LINE_REGEX);
    if (scriptMatch) {
      inScript = true;
      ignoringSection = false;
      const inlineBody = cleanTrailingMarkdownWrapper(scriptMatch[1]);
      if (inlineBody) {
        currentScriptLines.push(inlineBody);
      }
      continue;
    }

    if (IGNORED_SECTION_LINE_REGEX.test(trimmed)) {
      inScript = false;
      ignoringSection = true;
      continue;
    }

    if (!trimmed) {
      // Preserve single blank line inside multi-line script only when actively reading script
      if (inScript && !ignoringSection && currentScriptLines.length > 0) {
        if (currentScriptLines[currentScriptLines.length - 1] !== '') {
          currentScriptLines.push('');
        }
      }
      continue;
    }

    if (ignoringSection) {
      // Ignore continuation lines under TAGS:, DESCRIPTION:, IMAGE SUGGESTIONS:, etc.
      continue;
    }

    // Normal script line
    if (inScript) {
      currentScriptLines.push(trimmed);
    } else if (currentTitle !== null) {
      // User wrote TITLE: followed directly by script text without SCRIPT: prefix
      inScript = true;
      currentScriptLines.push(trimmed);
    } else {
      // Text appeared before any TAGS:/SCRIPT: header
      inScript = true;
      currentScriptLines.push(trimmed);
    }
  }

  if (currentTitle !== null || currentScriptLines.length > 0) {
    flushEntry();
  }

  return entries;
}

/**
 * Extracts clean title & script when a user pastes Claude/structured blocks into a single-video script input.
 * Leaves normal plain scripts untouched (isStructured = false).
 */
export function extractStructuredTitleAndScript(rawInput: string): {
  isStructured: boolean;
  title?: string;
  script: string;
  hasExplicitTitle: boolean;
} {
  const normalized = (rawInput || '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const hasExplicitTags = lines.some((l) => {
    const t = l.trim();
    return (
      TITLE_LINE_REGEX.test(t) ||
      SCRIPT_LINE_REGEX.test(t) ||
      IGNORED_SECTION_LINE_REGEX.test(t)
    );
  });

  if (!hasExplicitTags) {
    return {
      isStructured: false,
      script: rawInput,
      hasExplicitTitle: false,
    };
  }

  const entries = parseSmartBulkBlocks(normalized);
  if (entries.length === 0) {
    return {
      isStructured: true,
      script: '',
      hasExplicitTitle: false,
    };
  }

  const firstExplicitTitle = entries.find((e) => e.hasExplicitTitle)?.title;
  const combinedScript = entries
    .map((e) => e.script)
    .filter(Boolean)
    .join('\n\n');

  return {
    isStructured: true,
    title: firstExplicitTitle,
    script: combinedScript,
    hasExplicitTitle: !!firstExplicitTitle,
  };
}

export function deriveDefaultTitleFromScript(
  scriptRaw: string,
  index: number
): string {
  const firstLine = (scriptRaw || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^[\s•●▪▫▸►\-–—*]+/, '').trim())
    .find((l) => l.length > 0);
  if (!firstLine) return `Short Video ${index + 1}`;
  const words = firstLine.split(/\s+/).slice(0, 8).join(' ');
  return words.length < firstLine.length ? `${words}...` : words;
}

export function formatSingleVideoFilename(
  title: string,
  durationSec: number,
  mimeType?: string
): string {
  const ext = mimeType?.includes('mp4') ? 'mp4' : 'webm';
  const cleanTitle = (title || 'Video')
    .replace(/#\S+/g, '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return `${cleanTitle || 'Video'}_${Math.round(durationSec)}s.${ext}`;
}

export function getSafeVideoFilename(
  title: string,
  index: number,
  durationSec: number,
  mimeType?: string
): string {
  const ext = mimeType?.includes('mp4') ? 'mp4' : 'webm';
  const numPrefix = String(index + 1).padStart(2, '0');
  const cleanTitle = (title || `Video_${numPrefix}`)
    .replace(/#\S+/g, '') // strip hashtags from video filename while keeping them in title & .txt
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return `${numPrefix}_${cleanTitle || 'Video'}_${Math.round(durationSec)}s.${ext}`;
}

export function formatBulkTitlesText(
  items: BulkQueueItem[],
  format: BulkTextExportFormat,
  durationSec: number,
  mimeType?: string
): string {
  if (items.length === 0) return '';

  if (format === 'titles-only') {
    return items
      .map((item, idx) => item.title.trim() || `Short Video ${idx + 1}`)
      .join('\n');
  }

  if (format === 'numbered-with-files') {
    return items
      .map((item, idx) => {
        const title = item.title.trim() || `Short Video ${idx + 1}`;
        const file = getSafeVideoFilename(
          title,
          idx,
          item.exportedVideo?.duration ?? durationSec,
          item.exportedVideo?.mimeType ?? mimeType
        );
        return `${idx + 1}. ${title}  |  File: ${file}`;
      })
      .join('\n');
  }

  return items
    .map((item, idx) => {
      const title = item.title.trim() || `Short Video ${idx + 1}`;
      const file = getSafeVideoFilename(
        title,
        idx,
        item.exportedVideo?.duration ?? durationSec,
        item.exportedVideo?.mimeType ?? mimeType
      );
      return [
        `[${idx + 1}] ${title}`,
        `File: ${file}`,
        `Script:`,
        item.scriptRaw.trim() || '(No script)',
      ].join('\n');
    })
    .join('\n\n----------------------------------------\n\n');
}

export function downloadTextFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function triggerVideoDownload(videoUrl: string, filename: string): void {
  const a = document.createElement('a');
  a.href = videoUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

export interface BuildBulkProjectOptions {
  autoHighlightNumbers: boolean;
  autoHighlightKeywords: boolean;
  useStudioBgFallback: boolean;
  sequencePresetOverride: 'studio' | AutoAnimationPreset;
}

export function buildBulkProjectFromItem(
  baseProject: VideoProject,
  item: BulkQueueItem,
  options: BuildBulkProjectOptions
): VideoProject {
  const rawDur = item.customDurationSeconds ?? baseProject.durationSeconds ?? 8;
  const duration = Math.max(2, Math.min(60, Math.round(rawDur)));
  const baseDur = Math.max(2, Math.min(60, Math.round(baseProject.durationSeconds || 8)));
  const rawScript = (item.scriptRaw || '').trim();
  const safeTitle = item.title.trim() || 'Untitled Short';

  // 1. Resolve Script for Template 1 & Template 2
  let nextScript = { ...baseProject.script };
  let nextT2Text = { ...baseProject.template2.text };

  if (baseProject.activeTemplate === 'template-2') {
    const { flatWords } = parseParagraphTokens(rawScript);
    const orangeSet = new Set<number>();
    const blueSet = new Set<number>();

    if (options.autoHighlightKeywords && rawScript) {
      const kws = extractImportantKeywords(rawScript);
      flatWords.forEach((w) => {
        if (isWordKeyword(w.text, kws)) {
          orangeSet.add(w.index);
        }
      });
    }

    if (options.autoHighlightNumbers && rawScript) {
      flatWords.forEach((w) => {
        if (/\d/.test(w.text)) {
          if (!orangeSet.has(w.index)) {
            blueSet.add(w.index);
          }
        }
      });
    }

    nextT2Text = {
      ...nextT2Text,
      content: rawScript,
      orangeWords: Array.from(orangeSet).sort((a, b) => a - b),
      blueWords: Array.from(blueSet).sort((a, b) => a - b),
    };
  } else {
    let bullets = parseScriptToBullets(rawScript);
    const extractedKws =
      options.autoHighlightKeywords && rawScript
        ? extractImportantKeywords(rawScript)
        : [];

    bullets = bullets.map((b) => {
      const words = b.text.split(/\s+/).filter(Boolean);
      const yellowSet = new Set<number>();

      if (options.autoHighlightNumbers) {
        findNumericWordIndices(b.text).forEach((wi) => yellowSet.add(wi));
      }
      if (options.autoHighlightKeywords && extractedKws.length > 0) {
        words.forEach((word, wi) => {
          if (isWordKeyword(word, extractedKws)) {
            yellowSet.add(wi);
          }
        });
      }

      return {
        ...b,
        highlightedWords: Array.from(yellowSet).sort((a, b) => a - b),
      };
    });

    nextScript = {
      ...nextScript,
      text: rawScript,
      bullets,
    };
  }

  // 2. Resolve Layer 1 Background Media
  let mediaUrl = '';
  let mediaName = '';
  let mediaType: 'image' | 'video' = 'image';

  if (item.backgroundMedia) {
    mediaUrl = item.backgroundMedia.url;
    mediaName = item.backgroundMedia.name;
    mediaType = item.backgroundMedia.type;
  } else if (options.useStudioBgFallback && baseProject.mediaUrl) {
    mediaUrl = baseProject.mediaUrl;
    mediaName = baseProject.mediaName;
    mediaType = baseProject.mediaType;
  }

  // 3. Resolve Layer 2 Image Sequence Slots (supports 1, 2, 3, 4, 5+ dynamic slots)
  const totalSeqSlots = Math.max(
    baseProject.imageSequence.length,
    item.sequenceMedia.length,
    3
  );
  const populatedSlotIndices: number[] = [];
  for (let idx = 0; idx < item.sequenceMedia.length; idx++) {
    if (item.sequenceMedia[idx]?.url) {
      populatedSlotIndices.push(idx);
    }
  }
  const populatedCount = populatedSlotIndices.length;

  const getWindowForPopulatedRank = (rank: number, count: number): [number, number] => {
    if (count <= 1) return [0, Number(duration.toFixed(2))];
    if (count === 3) {
      const t1 = Number((duration * (2.5 / 8)).toFixed(2));
      const t2 = Number((duration * (5.0 / 8)).toFixed(2));
      if (rank === 0) return [0, t1];
      if (rank === 1) return [t1, t2];
      return [t2, Number(duration.toFixed(2))];
    }
    const start = Number(((rank / count) * duration).toFixed(2));
    const end =
      rank === count - 1
        ? Number(duration.toFixed(2))
        : Number((((rank + 1) / count) * duration).toFixed(2));
    return [start, Math.max(start + 0.1, end)];
  };

  const templateFallbackSlot = baseProject.imageSequence[0];
  let rankCursor = 0;
  const nextSequence: ImageSequenceSlot[] = [];

  for (let idx = 0; idx < totalSeqSlots; idx++) {
    const baseSlot: ImageSequenceSlot = baseProject.imageSequence[idx] || {
      ...templateFallbackSlot,
      id: `slot-${idx + 1}`,
      slotNumber: idx + 1,
      url: '',
      name: '',
      keyframes: [],
      pendingEditTime: undefined,
    };

    const assigned = item.sequenceMedia[idx];
    if (!assigned || !assigned.url) {
      nextSequence.push({
        ...baseSlot,
        id: baseSlot.id || `slot-${idx + 1}`,
        slotNumber: idx + 1,
        url: '',
        name: '',
        keyframes: [],
        pendingEditTime: undefined,
      });
      continue;
    }

    const [startTime, endTime] = getWindowForPopulatedRank(rankCursor, populatedCount);
    rankCursor++;

    const chosenPreset: AutoAnimationPreset =
      options.sequencePresetOverride === 'studio'
        ? baseSlot.animationPreset === 'custom'
          ? 'zoom-in'
          : baseSlot.animationPreset || 'zoom-in'
        : options.sequencePresetOverride;

    const minZ = baseSlot.minZoom ?? 0.1;
    const maxZ = baseSlot.maxZoom ?? 10.0;
    const slotOverride = item.customLayout?.slotTransforms?.[idx];
    const effectivePosX = slotOverride?.posX ?? baseSlot.posX ?? 0;
    const effectivePosY = slotOverride?.posY ?? baseSlot.posY ?? 0;
    const safeZoom = clampZoom(
      slotOverride?.zoom ?? baseSlot.zoom ?? 1.0,
      minZ,
      maxZ
    );

    const keyframes =
      chosenPreset === 'none'
        ? []
        : generateSlotPresetKeyframes(
            chosenPreset,
            startTime,
            endTime,
            effectivePosX,
            effectivePosY,
            idx + 1,
            safeZoom,
            minZ,
            maxZ
          );

    nextSequence.push({
      ...baseSlot,
      id: baseSlot.id || `slot-${idx + 1}`,
      slotNumber: idx + 1,
      url: assigned.url,
      name: assigned.name,
      type: assigned.type,
      visible: true,
      startTime,
      endTime,
      posX: effectivePosX,
      posY: effectivePosY,
      zoom: safeZoom,
      animationPreset: chosenPreset,
      keyframes,
      pendingEditTime: undefined,
    });
  }

  const needsRemap = duration !== baseDur;
  const customLayout = item.customLayout;

  // 4. Resolve per-video independent panel, branding, and background overrides
  const nextT1Panel = customLayout?.panel
    ? { ...baseProject.panel, ...customLayout.panel }
    : baseProject.panel;

  let nextT1PanelTransform = needsRemap
    ? remapTrackDuration(baseProject.panelTransform, baseDur, duration)
    : baseProject.panelTransform;
  if (customLayout?.panel && nextT1PanelTransform) {
    nextT1PanelTransform = {
      ...nextT1PanelTransform,
      posX: nextT1Panel.posX,
      posY: nextT1Panel.posY,
      scale: nextT1Panel.panelScale ?? nextT1PanelTransform.scale,
      keyframes: [],
    };
  }

  const nextT1Branding = customLayout?.branding
    ? { ...baseProject.branding, ...customLayout.branding }
    : baseProject.branding;

  let nextT1BgTrack = needsRemap
    ? remapTrackDuration(baseProject.adjust.bgTrack, baseDur, duration)
    : baseProject.adjust.bgTrack;
  const nextT1AdjustBase = customLayout?.bg
    ? { ...baseProject.adjust, ...customLayout.bg }
    : baseProject.adjust;
  if (customLayout?.bg && nextT1BgTrack) {
    nextT1BgTrack = {
      ...nextT1BgTrack,
      posX: nextT1AdjustBase.moveX,
      posY: nextT1AdjustBase.moveY,
      scale: nextT1AdjustBase.scale,
      keyframes: [],
    };
  }

  const nextT2Panel = customLayout?.panel
    ? { ...baseProject.template2.panel, ...customLayout.panel }
    : baseProject.template2.panel;
  let nextT2PanelTransform = needsRemap
    ? remapTrackDuration(baseProject.template2.panelTransform, baseDur, duration)
    : baseProject.template2.panelTransform;
  if (customLayout?.panel && nextT2PanelTransform) {
    nextT2PanelTransform = {
      ...nextT2PanelTransform,
      posX: nextT2Panel.posX,
      posY: nextT2Panel.posY,
      scale: nextT2Panel.panelScale ?? nextT2PanelTransform.scale,
      keyframes: [],
    };
  }

  const nextT2Branding = customLayout?.branding
    ? { ...baseProject.template2.branding, ...customLayout.branding }
    : baseProject.template2.branding;

  let nextT2BgTrack = needsRemap
    ? remapTrackDuration(
        baseProject.template2.lowerMedia.bgTrack,
        baseDur,
        duration
      )
    : baseProject.template2.lowerMedia.bgTrack;
  const nextT2LowerMedia = customLayout?.bg
    ? {
        ...baseProject.template2.lowerMedia,
        ...(customLayout.bg.moveX !== undefined
          ? { bgMoveX: customLayout.bg.moveX }
          : {}),
        ...(customLayout.bg.moveY !== undefined
          ? { bgMoveY: customLayout.bg.moveY }
          : {}),
        ...(customLayout.bg.scale !== undefined
          ? { bgScale: customLayout.bg.scale }
          : {}),
      }
    : baseProject.template2.lowerMedia;
  if (customLayout?.bg && nextT2BgTrack) {
    nextT2BgTrack = {
      ...nextT2BgTrack,
      posX: nextT2LowerMedia.bgMoveX,
      posY: nextT2LowerMedia.bgMoveY,
      scale: nextT2LowerMedia.bgScale,
      keyframes: [],
    };
  }

  const nextAudio = item.customAudio
    ? { ...baseProject.audio, ...item.customAudio }
    : baseProject.audio;

  return {
    ...baseProject,
    id: `bulk-${item.id}`,
    title: safeTitle,
    durationSeconds: duration,
    mediaUrl,
    mediaName,
    mediaType,
    imageSequence: nextSequence,
    branding: nextT1Branding,
    panel: nextT1Panel,
    script: nextScript,
    adjust: {
      ...nextT1AdjustBase,
      bgTrack: nextT1BgTrack,
    },
    panelTransform: nextT1PanelTransform,
    brandingTransform: needsRemap
      ? remapTrackDuration(baseProject.brandingTransform, baseDur, duration)
      : baseProject.brandingTransform,
    textTransform: needsRemap
      ? remapTrackDuration(baseProject.textTransform, baseDur, duration)
      : baseProject.textTransform,
    template2: {
      ...baseProject.template2,
      branding: nextT2Branding,
      panel: nextT2Panel,
      text: nextT2Text,
      lowerMedia: {
        ...nextT2LowerMedia,
        bgTrack: nextT2BgTrack,
      },
      panelTransform: nextT2PanelTransform,
      brandingTransform: needsRemap
        ? remapTrackDuration(
            baseProject.template2.brandingTransform,
            baseDur,
            duration
          )
        : baseProject.template2.brandingTransform,
      textTransform: needsRemap
        ? remapTrackDuration(
            baseProject.template2.textTransform,
            baseDur,
            duration
          )
        : baseProject.template2.textTransform,
    },
    audio: nextAudio,
  };
}
