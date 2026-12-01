import { VideoProject, BulletItem, ImageSequenceSlot } from '../types';
import { parseParagraphTokens, parseScriptToBullets } from './scriptParser';
import {
  clampZoom,
  evaluateImageTransformAtTime,
  evaluateTrackTransformAtTime,
  getActiveSequenceSlotsAtTime,
} from './keyframeAnimation';

export interface ColoredToken {
  text: string;
  color: string;
}

export interface RectBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RenderLayoutInfo {
  panelBounds: RectBox;
  mediaBounds: RectBox;
  headerBounds?: RectBox;
  bodyBounds?: RectBox;
  usedBulletFontSize1080: number;
  requestedBulletFontSize1080: number;
  wasAutoFitted: boolean;
  overflowWarning: boolean;
}

export type RenderCanvasTarget = HTMLCanvasElement | OffscreenCanvas;
export type RenderContext2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export const ephemeralVideoFrameSet = new WeakSet<object>();

function isVideoEl(el: unknown): el is HTMLVideoElement {
  return typeof HTMLVideoElement !== 'undefined' && el instanceof HTMLVideoElement;
}

function isDynamicMediaEl(el: unknown): boolean {
  return isVideoEl(el) || (typeof el === 'object' && el !== null && ephemeralVideoFrameSet.has(el));
}

function isDomCanvasEl(el: unknown): el is HTMLCanvasElement {
  return typeof HTMLCanvasElement !== 'undefined' && el instanceof HTMLCanvasElement;
}

function isOffscreenCanvasEl(el: unknown): el is OffscreenCanvas {
  return typeof OffscreenCanvas !== 'undefined' && el instanceof OffscreenCanvas;
}

function createScratchCanvas(w: number, h: number, alpha: boolean = true): RenderCanvasTarget {
  if (typeof OffscreenCanvas !== 'undefined') {
    const c = new OffscreenCanvas(w, h);
    c.getContext('2d', { alpha });
    return c;
  }
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  c.getContext('2d', { alpha });
  return c;
}

function get2DContext(canvas: RenderCanvasTarget, alpha: boolean = true): RenderContext2D | null {
  return canvas.getContext('2d', { alpha }) as RenderContext2D | null;
}

/**
 * Fast multi-ring soft shadow without expensive per-frame 2D Gaussian shadowBlur.
 */
function drawFastDropShadow(
  ctx: RenderContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
  scaleRatio: number
) {
  const layers = [
    { spread: 14 * scaleRatio, offsetY: 12 * scaleRatio, alpha: 0.14 },
    { spread: 5 * scaleRatio, offsetY: 7 * scaleRatio, alpha: 0.24 },
  ];
  ctx.save();
  for (let i = 0; i < layers.length; i++) {
    const l = layers[i];
    ctx.fillStyle = `rgba(0, 0, 0, ${l.alpha})`;
    roundRect(
      ctx,
      x - l.spread,
      y + l.offsetY - l.spread * 0.45,
      width + l.spread * 2,
      height + l.spread * 1.4,
      radius > 0 ? radius + l.spread * 0.5 : 0
    );
    ctx.fill();
  }
  ctx.restore();
}

/**
 * Draws a rounded rectangle path on a 2D canvas context.
 */
function roundRect(
  ctx: RenderContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
) {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function resolveFontDeclaration(
  fontFamily: string,
  fontSizePx: number,
  isHeading: boolean,
  customWeight?: number
): string {
  const weight = customWeight || (isHeading ? 800 : 500);
  switch (fontFamily) {
    case 'Anton':
      return `400 ${fontSizePx}px "Anton", Impact, sans-serif`;
    case 'Bebas Neue':
      return `400 ${fontSizePx}px "Bebas Neue", Impact, sans-serif`;
    case 'Oswald':
      return `${customWeight || (isHeading ? 700 : 600)} ${fontSizePx}px "Oswald", sans-serif`;
    case 'Montserrat':
      return `${customWeight || (isHeading ? 800 : 600)} ${fontSizePx}px "Montserrat", sans-serif`;
    case 'Roboto':
      return `${customWeight || (isHeading ? 700 : 500)} ${fontSizePx}px "Roboto", sans-serif`;
    case 'Inter':
      return `${weight} ${fontSizePx}px "Inter", system-ui, sans-serif`;
    case 'Georgia':
    case 'serif':
      return `${customWeight || (isHeading ? 700 : 500)} ${fontSizePx}px Georgia, serif`;
    case 'monospace':
      return `${customWeight || (isHeading ? 700 : 500)} ${fontSizePx}px "JetBrains Mono", monospace`;
    default:
      return `${weight} ${fontSizePx}px "Inter", system-ui, -apple-system, sans-serif`;
  }
}

/**
 * Wraps colored word tokens into lines that fit within maxWidth.
 */
function wrapColoredTokens(
  ctx: RenderContext2D,
  tokens: ColoredToken[],
  maxWidth: number
): ColoredToken[][] {
  if (tokens.length === 0) return [];
  const lines: ColoredToken[][] = [];
  let currentLine: ColoredToken[] = [];
  let currentLineWidth = 0;
  const spaceW = ctx.measureText(' ').width;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const tokenW = ctx.measureText(token.text).width;
    const neededW = currentLine.length === 0 ? tokenW : currentLineWidth + spaceW + tokenW;

    if (neededW > maxWidth && currentLine.length > 0) {
      lines.push(currentLine);
      currentLine = [token];
      currentLineWidth = tokenW;
    } else {
      currentLine.push(token);
      currentLineWidth = neededW;
    }
  }

  if (currentLine.length > 0) {
    lines.push(currentLine);
  }

  return lines;
}

export type RenderableMedia =
  | HTMLImageElement
  | HTMLVideoElement
  | HTMLCanvasElement
  | OffscreenCanvas
  | ImageBitmap;

function isImageBitmapEl(el: RenderableMedia): el is ImageBitmap {
  return typeof ImageBitmap !== 'undefined' && el instanceof ImageBitmap;
}

function isRenderableReady(el: RenderableMedia | null | undefined): el is RenderableMedia {
  if (!el) return false;
  if (isVideoEl(el)) {
    return el.readyState >= 2 && el.videoWidth > 0;
  }
  if (isDomCanvasEl(el) || isOffscreenCanvasEl(el) || isImageBitmapEl(el)) {
    return el.width > 0 && el.height > 0;
  }
  return el.complete && el.naturalWidth > 0;
}

function getRenderableSize(el: RenderableMedia): { width: number; height: number } {
  if (isVideoEl(el)) {
    return { width: el.videoWidth || 1080, height: el.videoHeight || 720 };
  }
  if (isDomCanvasEl(el) || isOffscreenCanvasEl(el) || isImageBitmapEl(el)) {
    return { width: el.width || 1080, height: el.height || 720 };
  }
  return { width: el.naturalWidth || 1080, height: el.naturalHeight || 720 };
}

interface MeasuredColoredToken {
  text: string;
  color: string;
  width: number;
}

interface MeasuredColoredLine {
  tokens: MeasuredColoredToken[];
  lineWidth: number;
  spaceWidth: number;
}

function measureColoredLineTokens(
  ctx: RenderContext2D,
  line: ColoredToken[],
  spaceWidth: number
): MeasuredColoredLine {
  let lineWidth = 0;
  const tokens: MeasuredColoredToken[] = new Array(line.length);
  for (let i = 0; i < line.length; i++) {
    const t = line[i];
    const w = ctx.measureText(t.text).width;
    tokens[i] = { text: t.text, color: t.color, width: w };
    lineWidth += w;
    if (i < line.length - 1) lineWidth += spaceWidth;
  }
  return { tokens, lineWidth, spaceWidth };
}

function drawMeasuredColoredLine(
  ctx: RenderContext2D,
  line: MeasuredColoredLine,
  x: number,
  y: number,
  maxWidth: number,
  align: 'left' | 'center' | 'right'
) {
  if (line.tokens.length === 0) return;
  let cursorX = x;
  if (align === 'center') {
    cursorX = x + (maxWidth - line.lineWidth) / 2;
  } else if (align === 'right') {
    cursorX = x + maxWidth - line.lineWidth;
  }

  ctx.textAlign = 'left';
  const stepSpace = line.spaceWidth;
  for (let i = 0; i < line.tokens.length; i++) {
    const token = line.tokens[i];
    ctx.fillStyle = token.color;
    ctx.fillText(token.text, cursorX, y);
    cursorX += token.width + stepSpace;
  }
}

function drawColoredLine(
  ctx: RenderContext2D,
  line: ColoredToken[],
  x: number,
  y: number,
  maxWidth: number,
  align: 'left' | 'center' | 'right'
) {
  if (line.length === 0) return;
  const spaceW = ctx.measureText(' ').width;
  const measured = measureColoredLineTokens(ctx, line, spaceW);
  drawMeasuredColoredLine(ctx, measured, x, y, maxWidth, align);
}

function setCanvasLru<T extends { canvas?: RenderCanvasTarget } | RenderCanvasTarget>(
  map: Map<string, T>,
  key: string,
  val: T,
  max: number
) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  if (map.size > max) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      const evicted = map.get(oldestKey);
      map.delete(oldestKey);
      if (isDomCanvasEl(evicted) || isOffscreenCanvasEl(evicted)) {
        evicted.width = 0;
        evicted.height = 0;
      } else if (evicted && 'canvas' in evicted && evicted.canvas) {
        evicted.canvas.width = 0;
        evicted.canvas.height = 0;
      }
    }
  }
}

const bgCanvasCache = new Map<string, RenderCanvasTarget>();
const imageCacheIds = new WeakMap<object, number>();
let nextImageCacheId = 1;

function getImageCacheId(img: object): number {
  let id = imageCacheIds.get(img);
  if (!id) {
    id = nextImageCacheId++;
    imageCacheIds.set(img, id);
  }
  return id;
}

// Multi-entry LRU offscreen caches so concurrent & sequential renders achieve maximum cache hits
const staticPanelCache = new Map<
  string,
  { canvas: RenderCanvasTarget; info: Omit<RenderLayoutInfo, 'mediaBounds'> }
>();
const fullBgCache = new Map<string, RenderCanvasTarget>();
const roundedImageCache = new Map<string, RenderCanvasTarget>();
const t1PanelSigCache = new WeakMap<object, string>();
const t2PanelSigCache = new WeakMap<object, string>();

function getPreRoundedOverlayCanvas(
  el: RenderableMedia,
  natW: number,
  natH: number,
  targetDrawW: number,
  radiusPx: number
): RenderCanvasTarget | null {
  const imgId = getImageCacheId(el);
  const ratioRadius = (radiusPx / Math.max(1, targetDrawW)) * natW;
  const bucketedNatRadius = Math.max(2, Math.round(ratioRadius / 4) * 4);
  const key = `${imgId}_${natW}x${natH}_${bucketedNatRadius}`;
  const hit = roundedImageCache.get(key);
  if (hit && hit.width > 0) {
    roundedImageCache.delete(key);
    roundedImageCache.set(key, hit);
    return hit;
  }
  const c = createScratchCanvas(natW, natH, true);
  const rCtx = get2DContext(c, true);
  if (!rCtx) return null;
  roundRect(rCtx, 0, 0, natW, natH, bucketedNatRadius);
  rCtx.clip();
  rCtx.drawImage(el, 0, 0, natW, natH);
  setCanvasLru(roundedImageCache, key, c, 12);
  return c;
}

let cachedT2LayoutKey = '';
let cachedT2LayoutVal: {
  wrappedLines: (MeasuredColoredLine | null)[];
  totalHeight: number;
  activeFontSize: number;
  wasAutoFitted: boolean;
} | null = null;

interface CachedPreparedBullet {
  baseColor: string;
  lines: MeasuredColoredLine[];
  symbolWidth: number;
}
let cachedT1LayoutKey = '';
let cachedT1LayoutVal: {
  prepared: CachedPreparedBullet[];
  totalHeight: number;
  activeFontSize: number;
  activeLineHeight: number;
  activeBulletSpacing: number;
  wasAutoFitted: boolean;
} | null = null;

function getBlurredImageBackgroundCanvas(
  img: RenderableMedia,
  width: number,
  height: number,
  naturalWidth: number,
  naturalHeight: number,
  bgBlur: number,
  bgDarkness: number,
  bgScale: number,
  fitMode: 'fill' | 'fit' = 'fill',
  customBox?: { x: number; y: number; w: number; h: number }
): RenderCanvasTarget {
  const imgId = getImageCacheId(img);
  const boxSig = customBox
    ? `${Math.round(customBox.x)}_${Math.round(customBox.y)}_${Math.round(customBox.w)}_${Math.round(customBox.h)}`
    : '';
  const key = `${imgId}_${width}x${height}_${naturalWidth}x${naturalHeight}_${bgBlur}_${bgDarkness}_${bgScale}_${fitMode}_${boxSig}`;

  const hit = bgCanvasCache.get(key);
  if (hit && hit.width === width && hit.height === height) {
    bgCanvasCache.delete(key);
    bgCanvasCache.set(key, hit);
    return hit;
  }

  const c = createScratchCanvas(width, height, false);
  const bgCtx = get2DContext(c, false);
  if (!bgCtx) return c;

  let bgX: number;
  let bgY: number;
  let bgW: number;
  let bgH: number;
  if (customBox) {
    bgX = customBox.x;
    bgY = customBox.y;
    bgW = customBox.w;
    bgH = customBox.h;
  } else {
    const bgBaseScale =
      fitMode === 'fit'
        ? Math.min(width / naturalWidth, height / naturalHeight) * bgScale
        : Math.max(width / naturalWidth, height / naturalHeight) * bgScale;
    bgW = naturalWidth * bgBaseScale;
    bgH = naturalHeight * bgBaseScale;
    bgX = (width - bgW) / 2;
    bgY = (height - bgH) / 2;
  }

  const blurAmount = Math.max(0, bgBlur);
  bgCtx.save();
  if (blurAmount > 0) {
    bgCtx.filter = `blur(${blurAmount}px)`;
  }
  bgCtx.drawImage(img, bgX, bgY, bgW, bgH);
  bgCtx.filter = 'none';

  if (bgDarkness > 0) {
    bgCtx.fillStyle = `rgba(0, 0, 0, ${bgDarkness})`;
    bgCtx.fillRect(0, 0, width, height);
  }
  bgCtx.restore();

  setCanvasLru(bgCanvasCache, key, c, 8);
  return c;
}

function drawBlurredBackdrop(
  ctx: RenderContext2D,
  media: RenderableMedia,
  width: number,
  height: number,
  naturalWidth: number,
  naturalHeight: number,
  bgBlur: number,
  bgDarkness: number,
  bgScale: number
) {
  if (!isVideoEl(media)) {
    const bgCanvas = getBlurredImageBackgroundCanvas(
      media,
      width,
      height,
      naturalWidth,
      naturalHeight,
      bgBlur,
      bgDarkness,
      bgScale
    );
    ctx.drawImage(bgCanvas, 0, 0);
    return;
  }

  // Video element: draw live frame so background video animates smoothly
  const bgBaseScale = Math.max(width / naturalWidth, height / naturalHeight) * bgScale;
  const bgW = naturalWidth * bgBaseScale;
  const bgH = naturalHeight * bgBaseScale;
  const bgX = (width - bgW) / 2;
  const bgY = (height - bgH) / 2;

  ctx.save();
  if (bgBlur > 0) {
    ctx.filter = `blur(${bgBlur}px)`;
  }
  ctx.drawImage(media, bgX, bgY, bgW, bgH);
  ctx.filter = 'none';

  if (bgDarkness > 0) {
    ctx.fillStyle = `rgba(0, 0, 0, ${bgDarkness})`;
    ctx.fillRect(0, 0, width, height);
  }
  ctx.restore();
}

function resolveBulletBaseColor(
  bullet: BulletItem,
  index: number,
  project: VideoProject
): string {
  const white = project.script.textColor || '#ffffff';
  const yellow = project.script.yellowColor || '#facc15';
  const red = project.script.emergencyColor || '#ef4444';

  if (bullet.colorMode === 'white') return white;
  if (bullet.colorMode === 'yellow') return yellow;
  if (bullet.colorMode === 'red') return red;

  if (project.script.bulletColorMode === 'white-with-highlights') {
    return white;
  }

  // Alternating white and yellow
  const startYellow = project.script.alternateStartColor === 'yellow';
  const isEven = index % 2 === 0;
  if (startYellow) {
    return isEven ? yellow : white;
  }
  return isEven ? white : yellow;
}

function getBulletTokens(
  bullet: BulletItem,
  index: number,
  project: VideoProject
): ColoredToken[] {
  const baseColor = resolveBulletBaseColor(bullet, index, project);
  const yellow = project.script.yellowColor || '#facc15';
  const red = project.script.emergencyColor || '#ef4444';
  const words = bullet.text.split(/\s+/).filter(Boolean);
  const highlighted = new Set(bullet.highlightedWords || []);
  const emergency = new Set(bullet.emergencyWords || []);

  return words.map((word, wi) => {
    let color = baseColor;
    if (emergency.has(wi)) {
      color = red;
    } else if (highlighted.has(wi)) {
      color = yellow;
    }
    return { text: word, color };
  });
}

function getHeadingTokens(project: VideoProject): ColoredToken[] {
  const raw = project.heading.uppercase
    ? project.heading.text.toUpperCase()
    : project.heading.text;
  const words = raw.split(/\s+/).filter(Boolean);
  const highlighted = new Set(project.heading.highlightedWordIndices || []);
  const baseColor = project.heading.color || '#ffffff';
  const hlColor = project.heading.highlightColor || '#facc15';

  return words.map((word, idx) => ({
    text: word,
    color: highlighted.has(idx) ? hlColor : baseColor,
  }));
}

/**
 * Computes full-canvas unrestricted image destination rectangle preserving aspect ratio.
 * No small fixed zoom zone: zooming expands freely across the entire 9:16 canvas.
 */
export function computeFullCanvasImageRect(
  width: number,
  height: number,
  slot: ImageSequenceSlot,
  natW: number = 1080,
  natH: number = 720,
  zoomOverride?: number,
  posXOverride?: number,
  posYOverride?: number
): { x: number; y: number; width: number; height: number } {
  const safeNatW = Math.max(1, natW);
  const safeNatH = Math.max(1, natH);
  const basePct = Math.max(20, Math.min(200, slot.baseScalePercent || 88)) / 100;
  const scaleRatio = width / 1080;

  // Base fit preserves natural aspect ratio without locking into a cropped container
  const maxBaseW = width * basePct;
  const maxBaseH = height * (basePct * 0.45);
  const baseScale = Math.min(maxBaseW / safeNatW, maxBaseH / safeNatH);
  const baseW = safeNatW * baseScale;
  const baseH = safeNatH * baseScale;

  const minZ = slot.minZoom ?? 0.1;
  const maxZ = slot.maxZoom ?? 10.0;
  const zoom = clampZoom(
    zoomOverride !== undefined ? zoomOverride : slot.zoom ?? 1.0,
    minZ,
    maxZ
  );
  const effectivePosX = posXOverride !== undefined ? posXOverride : slot.posX ?? 0;
  const effectivePosY = posYOverride !== undefined ? posYOverride : slot.posY ?? 0;

  const anchorX = width / 2;
  const anchorY = height * 0.75;
  const centerX = anchorX + effectivePosX * scaleRatio;
  const centerY = anchorY + effectivePosY * scaleRatio;

  const drawW = baseW * zoom;
  const drawH = baseH * zoom;

  return {
    x: centerX - drawW / 2,
    y: centerY - drawH / 2,
    width: drawW,
    height: drawH,
  };
}

/**
 * Draws a sequential image layer unrestricted across the entire 9:16 video canvas.
 * Only the 9:16 canvas edges clip the output (plus optional corner radius on the image's own expanded bounds).
 */
function drawSequenceImageLayer(
  ctx: RenderContext2D,
  width: number,
  height: number,
  scaleRatio: number,
  slot: ImageSequenceSlot,
  el: RenderableMedia | null,
  currentTimeSec: number,
  transitionAlpha: number,
  interactiveEdit: boolean
): { x: number; y: number; width: number; height: number } | null {
  if (!slot || !slot.visible || !slot.url || !isRenderableReady(el)) return null;

  const { width: natW, height: natH } = getRenderableSize(el);

  const transform = evaluateImageTransformAtTime(slot, currentTimeSec, interactiveEdit);
  const rect = computeFullCanvasImageRect(
    width,
    height,
    slot,
    natW,
    natH,
    transform.zoom,
    transform.posX,
    transform.posY
  );

  const effOpacity = transform.opacity ?? slot.opacity ?? 1.0;
  const alpha = Math.max(0, Math.min(1, effOpacity * transitionAlpha));
  if (alpha <= 0.001) return rect;

  const radius = Math.round((slot.borderRadius ?? 20) * scaleRatio);
  const rotDeg = transform.rotation ?? slot.rotation ?? 0;
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;

  ctx.save();
  ctx.globalAlpha = alpha;
  if (Math.abs(rotDeg) > 0.01) {
    ctx.translate(cx, cy);
    ctx.rotate((rotDeg * Math.PI) / 180);
    ctx.translate(-cx, -cy);
  }

  if (slot.shadow) {
    drawFastDropShadow(ctx, rect.x, rect.y, rect.width, rect.height, radius, scaleRatio);
  }

  // Draw expanded image across full canvas without expensive per-frame clip() on static images
  if (radius > 0 && !isDynamicMediaEl(el) && !interactiveEdit) {
    const preRounded = getPreRoundedOverlayCanvas(el, natW, natH, rect.width, radius);
    if (preRounded) {
      ctx.drawImage(preRounded, rect.x, rect.y, rect.width, rect.height);
    } else {
      ctx.save();
      roundRect(ctx, rect.x, rect.y, rect.width, rect.height, radius);
      ctx.clip();
      ctx.drawImage(el, rect.x, rect.y, rect.width, rect.height);
      ctx.restore();
    }
  } else if (radius > 0) {
    ctx.save();
    roundRect(ctx, rect.x, rect.y, rect.width, rect.height, radius);
    ctx.clip();
    ctx.drawImage(el, rect.x, rect.y, rect.width, rect.height);
    ctx.restore();
  } else {
    ctx.drawImage(el, rect.x, rect.y, rect.width, rect.height);
  }

  if (slot.borderEnabled) {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = Math.max(1, 2 * scaleRatio);
    roundRect(ctx, rect.x, rect.y, rect.width, rect.height, radius);
    ctx.stroke();
  }

  ctx.restore();
  return rect;
}

/**
 * Computes panel and media layout geometry (shared between renderer and interactive canvas bounds).
 */
export function computeLayoutBounds(
  width: number,
  height: number,
  project: VideoProject,
  naturalWidth: number = 1080,
  naturalHeight: number = 1920,
  currentTimeSec: number = 0,
  interactiveEdit: boolean = false
): {
  panelBounds: RectBox;
  mediaBounds: RectBox;
  panelScale: number;
} {
  const panelTrackEffective =
    project.panelTransform && (project.panelTransform.keyframes?.length || 0) > 0
      ? project.panelTransform
      : undefined;
  const panelEval = evaluateTrackTransformAtTime(
    panelTrackEffective,
    currentTimeSec,
    interactiveEdit,
    {
      zoom: project.panel.panelScale ?? 1.0,
      posX: project.panel.posX || 0,
      posY: project.panel.posY ?? -22,
    },
    0.35,
    2.2
  );

  const panelW = width * ((project.panel.widthPercent || 88) / 100) * panelEval.zoom;
  const panelH = height * ((project.panel.heightPercent || 48) / 100) * panelEval.zoom;
  const panelX = (width - panelW) / 2 + (panelEval.posX / 100) * (width * 0.5);
  const panelY = (height - panelH) / 2 + (panelEval.posY / 100) * (height * 0.5);

  const bgTrackEffective =
    project.adjust.bgTrack && (project.adjust.bgTrack.keyframes?.length || 0) > 0
      ? project.adjust.bgTrack
      : undefined;
  const bgEval = evaluateTrackTransformAtTime(
    bgTrackEffective,
    currentTimeSec,
    interactiveEdit,
    {
      zoom: project.adjust.scale || 1.0,
      posX: project.adjust.moveX || 0,
      posY: project.adjust.moveY || 0,
    },
    0.25,
    4.0
  );

  const manualZoomScale = bgEval.zoom;
  const imgAspect = naturalWidth / Math.max(1, naturalHeight);
  const fitMode = project.adjust.fitMode || 'fill';

  let mediaW: number;
  let mediaH: number;
  let baseMediaX: number;
  let baseMediaY: number;

  if (project.adjust.backgroundFitMode === 'framed') {
    const contentWidth = panelW;
    mediaW = contentWidth * manualZoomScale;
    mediaH = (contentWidth / imgAspect) * manualZoomScale;
    const maxImgH = height * 0.42;
    if (mediaH > maxImgH && manualZoomScale <= 1.0) {
      mediaH = maxImgH;
      mediaW = mediaH * imgAspect;
    }
    baseMediaX = (width - mediaW) / 2;
    baseMediaY = height * 0.08;
  } else if (fitMode === 'fit') {
    const containScale = Math.min(width / naturalWidth, height / naturalHeight) * manualZoomScale;
    mediaW = naturalWidth * containScale;
    mediaH = naturalHeight * containScale;
    baseMediaX = (width - mediaW) / 2;
    baseMediaY = (height - mediaH) / 2;
  } else {
    // 'fill' or 'custom': Full-screen cover mode behind the black panel preserving aspect ratio
    const coverScale = Math.max(width / naturalWidth, height / naturalHeight) * manualZoomScale;
    mediaW = naturalWidth * coverScale;
    mediaH = naturalHeight * coverScale;
    baseMediaX = (width - mediaW) / 2;
    baseMediaY = (height - mediaH) / 2;
  }

  const moveScaleX = width * 0.65;
  const moveScaleY = height * 0.65;
  const mediaX = baseMediaX + (bgEval.posX / 100) * moveScaleX;
  const mediaY = baseMediaY + (bgEval.posY / 100) * moveScaleY;

  return {
    panelBounds: { x: panelX, y: panelY, width: panelW, height: panelH },
    mediaBounds: { x: mediaX, y: mediaY, width: mediaW, height: mediaH },
    panelScale: panelEval.zoom,
  };
}

export interface Template2LayoutBounds {
  panelBounds: RectBox;
  dividerRect: RectBox;
  lowerBounds: RectBox;
  bottomAccentRect: RectBox;
  panelScale: number;
}

/**
 * Computes geometry for Template 2 (2-Split Documentary layout) with proportional group scaling.
 */
export function computeTemplate2LayoutBounds(
  width: number,
  height: number,
  project: VideoProject,
  currentTimeSec: number = 0,
  interactiveEdit: boolean = false
): Template2LayoutBounds {
  const scaleRatio = width / 1080;
  const t2 = project.template2;

  const panelTrackEffective =
    t2.panelTransform && (t2.panelTransform.keyframes?.length || 0) > 0
      ? t2.panelTransform
      : undefined;
  const panelEval = evaluateTrackTransformAtTime(
    panelTrackEffective,
    currentTimeSec,
    interactiveEdit,
    {
      zoom: t2.panel.panelScale ?? 1.0,
      posX: t2.panel.posX || 0,
      posY: t2.panel.posY || 0,
    },
    0.35,
    2.2
  );

  const panelScale = panelEval.zoom;
  const basePanelW = width * (Math.max(50, Math.min(100, t2.panel.widthPercent || 98)) / 100);
  const basePanelH = height * (Math.max(24, Math.min(72, t2.panel.heightPercent || 48)) / 100);
  const panelW = basePanelW * panelScale;
  const panelH = basePanelH * panelScale;

  const topInset =
    (t2.panel.borderRadius || 0) > 0 && (t2.panel.widthPercent || 98) < 100
      ? 10 * scaleRatio
      : 0;

  const baseCenterY = topInset + basePanelH / 2 + (panelEval.posY / 100) * (height * 0.5);
  const panelX = (width - panelW) / 2 + (panelEval.posX / 100) * (width * 0.5);
  const panelY = baseCenterY - panelH / 2;

  const bottomAccentH = t2.accents.bottomAccentEnabled
    ? Math.max(1, (t2.accents.bottomAccentHeight || 10) * scaleRatio)
    : 0;
  const bottomAccentY = height - bottomAccentH;

  const dividerH = t2.accents.dividerEnabled
    ? Math.max(1, (t2.accents.dividerHeight || 6) * scaleRatio * Math.min(1.5, panelScale))
    : 0;
  const dividerY = panelY + panelH;
  const isDefaultSpan = Math.abs(panelScale - 1) < 0.01 && Math.abs(panelEval.posX) < 0.5;

  const lowerNaturalTop = Math.max(0, dividerY + dividerH);
  const lowerNaturalH = Math.max(80 * scaleRatio, bottomAccentY - lowerNaturalTop);
  const heightMult = (t2.lowerMedia.heightPercent || 50) / 50;
  const lowerH = Math.max(80 * scaleRatio, lowerNaturalH * heightMult);
  const lowerY = lowerNaturalTop + ((t2.lowerMedia.offsetY || 0) / 100) * (height * 0.5);

  return {
    panelBounds: { x: panelX, y: panelY, width: panelW, height: panelH },
    dividerRect: {
      x: isDefaultSpan ? 0 : panelX,
      y: dividerY,
      width: isDefaultSpan ? width : panelW,
      height: dividerH,
    },
    lowerBounds: { x: 0, y: lowerY, width, height: lowerH },
    bottomAccentRect: { x: 0, y: bottomAccentY, width, height: bottomAccentH },
    panelScale,
  };
}

/**
 * Computes destination rectangle for Template 2 background media respecting Fill / Fit / Custom modes.
 */
export function computeTemplate2BgRect(
  width: number,
  height: number,
  lowerBounds: RectBox,
  project: VideoProject,
  natW: number = 1080,
  natH: number = 1920,
  currentTimeSec: number = 0,
  interactiveEdit: boolean = false,
  motionScale: number = 1.0,
  motionOffsetX: number = 0,
  motionOffsetY: number = 0
): RectBox {
  const safeNatW = Math.max(1, natW);
  const safeNatH = Math.max(1, natH);
  const t2 = project.template2;

  const bgTrackEffective =
    t2.lowerMedia.bgTrack && (t2.lowerMedia.bgTrack.keyframes?.length || 0) > 0
      ? t2.lowerMedia.bgTrack
      : undefined;
  const bgEval = evaluateTrackTransformAtTime(
    bgTrackEffective,
    currentTimeSec,
    interactiveEdit,
    {
      zoom: t2.lowerMedia.bgScale || 1.0,
      posX: t2.lowerMedia.bgMoveX || 0,
      posY: t2.lowerMedia.bgMoveY || 0,
    },
    0.25,
    4.0
  );

  const fitMode = t2.lowerMedia.bgFitMode || 'fill';
  const baseScale =
    fitMode === 'fit'
      ? Math.min(lowerBounds.width / safeNatW, lowerBounds.height / safeNatH)
      : Math.max(lowerBounds.width / safeNatW, lowerBounds.height / safeNatH);

  const effectiveScale = baseScale * bgEval.zoom * motionScale;
  const drawW = safeNatW * effectiveScale;
  const drawH = safeNatH * effectiveScale;
  const drawX =
    lowerBounds.x +
    (lowerBounds.width - drawW) / 2 +
    (bgEval.posX / 100) * (width * 0.5) +
    motionOffsetX;
  const drawY =
    lowerBounds.y +
    (lowerBounds.height - drawH) / 2 +
    (bgEval.posY / 100) * (height * 0.5) +
    motionOffsetY;

  return { x: drawX, y: drawY, width: drawW, height: drawH };
}

/**
 * Computes the anchor point and canonical 1080p scale ratio for image slots.
 */
export function getSlotAnchorPoint(
  width: number,
  height: number,
  project: VideoProject,
  currentTimeSec: number = 0,
  interactiveEdit: boolean = false
): { anchorX: number; anchorY: number; scaleRatio: number } {
  const scaleRatio = width / 1080;
  if (project.activeTemplate === 'template-2') {
    const t2Bounds = computeTemplate2LayoutBounds(
      width,
      height,
      project,
      currentTimeSec,
      interactiveEdit
    );
    return {
      anchorX: t2Bounds.lowerBounds.x + t2Bounds.lowerBounds.width / 2,
      anchorY: t2Bounds.lowerBounds.y + t2Bounds.lowerBounds.height / 2,
      scaleRatio,
    };
  }
  return {
    anchorX: width / 2,
    anchorY: height * 0.75,
    scaleRatio,
  };
}

/**
 * Computes destination rectangle for a lower-zone media element inside Template 2's lowerBounds
 * using unrestricted canonical 1080p pixel offsets.
 */
export function computeTemplate2SlotRect(
  lowerBounds: RectBox,
  slot: ImageSequenceSlot,
  natW: number = 1080,
  natH: number = 720,
  zoomOverride?: number,
  posXOverride?: number,
  posYOverride?: number,
  fillMode: 'cover' | 'contain' = 'cover',
  canvasWidth?: number
): RectBox {
  const safeNatW = Math.max(1, natW);
  const safeNatH = Math.max(1, natH);
  const scaleRatio = (canvasWidth || lowerBounds.width || 1080) / 1080;

  const fitScale =
    fillMode === 'contain'
      ? Math.min(lowerBounds.width / safeNatW, lowerBounds.height / safeNatH)
      : Math.max(lowerBounds.width / safeNatW, lowerBounds.height / safeNatH);

  const minZ = slot.minZoom ?? 0.1;
  const maxZ = slot.maxZoom ?? 10.0;
  const zoom = clampZoom(
    zoomOverride !== undefined ? zoomOverride : slot.zoom ?? 1.0,
    minZ,
    maxZ
  );
  const effectivePosX = posXOverride !== undefined ? posXOverride : slot.posX ?? 0;
  const effectivePosY = posYOverride !== undefined ? posYOverride : slot.posY ?? 0;

  const drawW = safeNatW * fitScale * zoom;
  const drawH = safeNatH * fitScale * zoom;

  const anchorX = lowerBounds.x + lowerBounds.width / 2;
  const anchorY = lowerBounds.y + lowerBounds.height / 2;
  const centerX = anchorX + effectivePosX * scaleRatio;
  const centerY = anchorY + effectivePosY * scaleRatio;

  return {
    x: centerX - drawW / 2,
    y: centerY - drawH / 2,
    width: drawW,
    height: drawH,
  };
}

function renderTemplate2Frame(
  canvas: RenderCanvasTarget,
  project: VideoProject,
  media: RenderableMedia | null,
  normalizedTime: number,
  logoImg: RenderableMedia | null = null,
  overlayElements: Record<string, RenderableMedia> = {},
  interactiveEdit: boolean = false,
  preRenderedPanel?: RenderableMedia | null
): RenderLayoutInfo {
  const ctx = get2DContext(canvas);
  const width = canvas.width;
  const height = canvas.height;
  const scaleRatio = width / 1080;
  const t2 = project.template2;
  const currentTimeSec = normalizedTime * (project.durationSeconds || 8.0);

  if (!ctx) {
    return {
      panelBounds: { x: 0, y: 0, width, height: height * 0.5 },
      mediaBounds: { x: 0, y: height * 0.5, width, height: height * 0.5 },
      usedBulletFontSize1080: t2.text.fontSize,
      requestedBulletFontSize1080: t2.text.fontSize,
      wasAutoFitted: false,
      overflowWarning: false,
    };
  }

  const layoutBounds = computeTemplate2LayoutBounds(
    width,
    height,
    project,
    currentTimeSec,
    interactiveEdit
  );
  const { panelBounds, dividerRect, lowerBounds, bottomAccentRect, panelScale } = layoutBounds;

  // Seamless loop motion for background media
  let motionScale = 1.0;
  let motionOffsetX = 0;
  let motionOffsetY = 0;
  if (t2.lowerMedia.bgMotionType === 'ken-burns') {
    const cycle = (Math.sin(normalizedTime * Math.PI * 2 - Math.PI / 2) + 1) / 2;
    motionScale = 1.0 + cycle * 0.04;
  } else if (t2.lowerMedia.bgMotionType === 'subtle-drift') {
    motionOffsetX = Math.sin(normalizedTime * Math.PI * 2) * 8 * scaleRatio;
    motionOffsetY = Math.cos(normalizedTime * Math.PI * 2) * 8 * scaleRatio;
  }

  let computedBgMediaRect: RectBox = { ...lowerBounds };
  const mediaReady = isRenderableReady(media);
  const hasSeqImages = (project.imageSequence || []).some((s) => s.visible && !!s.url);
  if (mediaReady && media) {
    const { width: natW, height: natH } = getRenderableSize(media);
    computedBgMediaRect = computeTemplate2BgRect(
      width,
      height,
      lowerBounds,
      project,
      natW,
      natH,
      currentTimeSec,
      interactiveEdit,
      motionScale,
      motionOffsetX,
      motionOffsetY
    );
  }

  const isT2BgStatic =
    !isDynamicMediaEl(media) &&
    (!t2.lowerMedia.bgMotionType || t2.lowerMedia.bgMotionType === 'static') &&
    !(t2.lowerMedia.bgTrack?.keyframes?.length);
  const t2BgMediaId = mediaReady && media ? getImageCacheId(media) : 0;
  const t2FullBgKey = isT2BgStatic
    ? `t2bg_${width}x${height}_${t2BgMediaId}_${hasSeqImages ? 1 : 0}_${Math.round(
        computedBgMediaRect.x
      )}_${Math.round(computedBgMediaRect.y)}_${Math.round(
        computedBgMediaRect.width
      )}_${Math.round(computedBgMediaRect.height)}_${t2.lowerMedia.bgDimness || 0}_${Math.round(
        lowerBounds.y
      )}`
    : '';

  // LAYER 1: BACKGROUND MEDIA (Cached in LRU Map when static so concurrent renders & animated overlays blit 1x)
  const cachedT2Bg = isT2BgStatic ? fullBgCache.get(t2FullBgKey) : undefined;
  if (cachedT2Bg && cachedT2Bg.width === width && cachedT2Bg.height === height) {
    fullBgCache.delete(t2FullBgKey);
    fullBgCache.set(t2FullBgKey, cachedT2Bg);
    ctx.drawImage(cachedT2Bg, 0, 0);
  } else {
    let newBgCanvas: RenderCanvasTarget | null = null;
    let bgTargetCtx: RenderContext2D = ctx;
    if (isT2BgStatic) {
      newBgCanvas = createScratchCanvas(width, height, false);
      const bCtx = get2DContext(newBgCanvas, false);
      if (bCtx) bgTargetCtx = bCtx;
    }

    bgTargetCtx.fillStyle = '#0b0c10';
    bgTargetCtx.fillRect(0, 0, width, height);

    if (mediaReady && media) {
      bgTargetCtx.save();
      bgTargetCtx.drawImage(
        media,
        computedBgMediaRect.x,
        computedBgMediaRect.y,
        computedBgMediaRect.width,
        computedBgMediaRect.height
      );

      if ((t2.lowerMedia.bgDimness || 0) > 0) {
        bgTargetCtx.fillStyle = `rgba(0, 0, 0, ${t2.lowerMedia.bgDimness})`;
        bgTargetCtx.fillRect(0, 0, width, height);
      }
      bgTargetCtx.restore();
    } else if (!media && !hasSeqImages) {
      bgTargetCtx.save();
      bgTargetCtx.fillStyle = 'rgba(255, 255, 255, 0.35)';
      bgTargetCtx.font = `600 ${Math.round(24 * scaleRatio)}px Inter, sans-serif`;
      bgTargetCtx.textAlign = 'center';
      bgTargetCtx.textBaseline = 'middle';
      bgTargetCtx.fillText(
        'Upload background video/image or 3-image sequence in "Add Media"',
        lowerBounds.x + lowerBounds.width / 2,
        lowerBounds.y + lowerBounds.height / 2
      );
      bgTargetCtx.restore();
    }

    if (isT2BgStatic && newBgCanvas && bgTargetCtx !== ctx) {
      setCanvasLru(fullBgCache, t2FullBgKey, newBgCanvas, 8);
      ctx.drawImage(newBgCanvas, 0, 0);
    }
  }

  // LAYER 2: SEQUENTIAL IMAGES BEHIND PANEL (full-canvas unrestricted transform, never clipped to a tiny zone)
  const activeSequenceSlots = getActiveSequenceSlotsAtTime(
    project.imageSequence || [],
    project.sequenceTransition || { enabled: true, type: 'crossfade', duration: 0.35 },
    currentTimeSec
  );

  for (const entry of activeSequenceSlots) {
    if (entry.slot.zOrder === 'above-panel') continue;
    const el = overlayElements[entry.slot.id];
    if (!entry.slot.visible || !entry.slot.url || !isRenderableReady(el)) continue;

    const { width: natW, height: natH } = getRenderableSize(el);

    const transform = evaluateImageTransformAtTime(entry.slot, currentTimeSec, interactiveEdit);
    const rect = computeTemplate2SlotRect(
      lowerBounds,
      entry.slot,
      natW,
      natH,
      transform.zoom,
      transform.posX,
      transform.posY,
      t2.lowerMedia.slotBaseFill || 'cover',
      width
    );

    const effOpacity = transform.opacity ?? entry.slot.opacity ?? 1.0;
    const alpha = Math.max(0, Math.min(1, effOpacity * entry.alpha));
    if (alpha <= 0.001) continue;

    const rotDeg = transform.rotation ?? entry.slot.rotation ?? 0;
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    const radius = Math.round((entry.slot.borderRadius ?? 0) * scaleRatio);

    ctx.save();
    ctx.globalAlpha = alpha;
    if (Math.abs(rotDeg) > 0.01) {
      ctx.translate(cx, cy);
      ctx.rotate((rotDeg * Math.PI) / 180);
      ctx.translate(-cx, -cy);
    }
    if (radius > 0 && !isDynamicMediaEl(el) && !interactiveEdit) {
      const preRounded = getPreRoundedOverlayCanvas(el, natW, natH, rect.width, radius);
      if (preRounded) {
        ctx.drawImage(preRounded, rect.x, rect.y, rect.width, rect.height);
      } else {
        ctx.save();
        roundRect(ctx, rect.x, rect.y, rect.width, rect.height, radius);
        ctx.clip();
        ctx.drawImage(el, rect.x, rect.y, rect.width, rect.height);
        ctx.restore();
      }
    } else if (radius > 0) {
      ctx.save();
      roundRect(ctx, rect.x, rect.y, rect.width, rect.height, radius);
      ctx.clip();
      ctx.drawImage(el, rect.x, rect.y, rect.width, rect.height);
      ctx.restore();
    } else {
      ctx.drawImage(el, rect.x, rect.y, rect.width, rect.height);
    }
    ctx.restore();
  }

  // LAYER 3 & 4: UPPER PANEL + BRANDING + PARAGRAPH + ACCENTS (Cached to offscreen canvas when static!)
  const isT2PanelStatic =
    !(t2.panelTransform?.keyframes?.length) &&
    !(t2.brandingTransform?.keyframes?.length) &&
    !(t2.textTransform?.keyframes?.length);
  const logoT2Size = logoImg ? getRenderableSize(logoImg).width : 0;
  const logoReadyId =
    t2.branding.showBranding && isRenderableReady(logoImg)
      ? `${getImageCacheId(logoImg)}_${logoT2Size}`
      : '0';
  let staticT2PanelKey = '';
  if (isT2PanelStatic && !preRenderedPanel) {
    let baseSig = t2PanelSigCache.get(project);
    if (!baseSig) {
      baseSig = JSON.stringify([
        t2.panel,
        t2.branding,
        t2.text,
        t2.accents,
        t2.lowerMedia.heightPercent,
        t2.lowerMedia.offsetY,
      ]);
      t2PanelSigCache.set(project, baseSig);
    }
    staticT2PanelKey = `t2_${width}x${height}_${logoReadyId}_${baseSig}`;
  }

  const cachedT2Panel =
    isT2PanelStatic && !preRenderedPanel ? staticPanelCache.get(staticT2PanelKey) : undefined;
  const panelSourceToBlit =
    isT2PanelStatic && isRenderableReady(preRenderedPanel)
      ? preRenderedPanel
      : cachedT2Panel && cachedT2Panel.canvas.width === width && cachedT2Panel.canvas.height === height
      ? cachedT2Panel.canvas
      : null;

  if (panelSourceToBlit) {
    if (cachedT2Panel) {
      staticPanelCache.delete(staticT2PanelKey);
      staticPanelCache.set(staticT2PanelKey, cachedT2Panel);
    }
    const topDirtyY = Math.max(0, Math.floor(Math.min(panelBounds.y, dividerRect.y) - 4));
    const topDirtyBottom = Math.min(
      height,
      Math.ceil(Math.max(panelBounds.y + panelBounds.height, dividerRect.y + dividerRect.height) + 4)
    );
    const topDirtyH = Math.max(0, topDirtyBottom - topDirtyY);
    if (topDirtyH > 0) {
      ctx.drawImage(
        panelSourceToBlit,
        0,
        topDirtyY,
        width,
        topDirtyH,
        0,
        topDirtyY,
        width,
        topDirtyH
      );
    }
    if (t2.accents.bottomAccentEnabled && bottomAccentRect.height > 0) {
      const ay = Math.max(0, Math.floor(bottomAccentRect.y));
      const ah = Math.min(height - ay, Math.ceil(bottomAccentRect.height + 2));
      if (ah > 0) {
        ctx.drawImage(panelSourceToBlit, 0, ay, width, ah, 0, ay, width, ah);
      }
    }

    for (const entry of activeSequenceSlots) {
      if (entry.slot.zOrder !== 'above-panel') continue;
      const el = overlayElements[entry.slot.id];
      if (!entry.slot.visible || !entry.slot.url || !isRenderableReady(el)) continue;

      const { width: natW, height: natH } = getRenderableSize(el);
      const transform = evaluateImageTransformAtTime(entry.slot, currentTimeSec, interactiveEdit);
      const rect = computeTemplate2SlotRect(
        lowerBounds,
        entry.slot,
        natW,
        natH,
        transform.zoom,
        transform.posX,
        transform.posY,
        t2.lowerMedia.slotBaseFill || 'cover',
        width
      );
      const effOpacity = transform.opacity ?? entry.slot.opacity ?? 1.0;
      const alpha = Math.max(0, Math.min(1, effOpacity * entry.alpha));
      if (alpha <= 0.001) continue;

      const rotDeg = transform.rotation ?? entry.slot.rotation ?? 0;
      const cx = rect.x + rect.width / 2;
      const cy = rect.y + rect.height / 2;
      const radius = Math.round((entry.slot.borderRadius ?? 0) * scaleRatio);

      ctx.save();
      ctx.globalAlpha = alpha;
      if (Math.abs(rotDeg) > 0.01) {
        ctx.translate(cx, cy);
        ctx.rotate((rotDeg * Math.PI) / 180);
        ctx.translate(-cx, -cy);
      }
      if (radius > 0 && !isDynamicMediaEl(el) && !interactiveEdit) {
        const preRounded = getPreRoundedOverlayCanvas(el, natW, natH, rect.width, radius);
        if (preRounded) {
          ctx.drawImage(preRounded, rect.x, rect.y, rect.width, rect.height);
        } else {
          ctx.save();
          roundRect(ctx, rect.x, rect.y, rect.width, rect.height, radius);
          ctx.clip();
          ctx.drawImage(el, rect.x, rect.y, rect.width, rect.height);
          ctx.restore();
        }
      } else if (radius > 0) {
        ctx.save();
        roundRect(ctx, rect.x, rect.y, rect.width, rect.height, radius);
        ctx.clip();
        ctx.drawImage(el, rect.x, rect.y, rect.width, rect.height);
        ctx.restore();
      } else {
        ctx.drawImage(el, rect.x, rect.y, rect.width, rect.height);
      }
      ctx.restore();
    }

    const fallbackInfo = cachedT2Panel?.info ?? {
      panelBounds,
      usedBulletFontSize1080: t2.text.fontSize,
      requestedBulletFontSize1080: t2.text.fontSize,
      wasAutoFitted: false,
      overflowWarning: false,
    };
    return {
      ...fallbackInfo,
      mediaBounds: computedBgMediaRect,
    };
  }

  let newT2PanelCanvas: RenderCanvasTarget | null = null;
  let panelDrawCtx: RenderContext2D = ctx;
  if (isT2PanelStatic) {
    newT2PanelCanvas = createScratchCanvas(width, height, true);
    const pCtx = get2DContext(newT2PanelCanvas, true);
    if (pCtx) {
      panelDrawCtx = pCtx;
    }
  }

  // LAYER 3: UPPER BLACK PANEL WITH ROUNDED CORNERS & PROPORTIONAL GROUP SCALING
  const panelScaleRatio = scaleRatio * panelScale;
  const panelRadius = Math.round((t2.panel.borderRadius ?? 28) * panelScaleRatio);
  const hex = (t2.panel.backgroundColor || '#000000').replace('#', '');
  const r = parseInt(hex.substring(0, 2) || '00', 16);
  const g = parseInt(hex.substring(2, 4) || '00', 16);
  const b = parseInt(hex.substring(4, 6) || '00', 16);

  panelDrawCtx.save();
  panelDrawCtx.fillStyle = `rgba(${r}, ${g}, ${b}, ${t2.panel.opacity ?? 1.0})`;
  roundRect(panelDrawCtx, panelBounds.x, panelBounds.y, panelBounds.width, panelBounds.height, panelRadius);
  panelDrawCtx.fill();

  if (t2.panel.borderEnabled) {
    panelDrawCtx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    panelDrawCtx.lineWidth = Math.max(1, 2 * panelScaleRatio);
    panelDrawCtx.stroke();
  }
  panelDrawCtx.restore();

  // Clip branding + paragraph inside upper panel
  panelDrawCtx.save();
  roundRect(panelDrawCtx, panelBounds.x, panelBounds.y, panelBounds.width, panelBounds.height, panelRadius);
  panelDrawCtx.clip();

  const padX = (t2.panel.paddingX ?? 44) * panelScaleRatio;
  const padY = (t2.panel.paddingY ?? 28) * panelScaleRatio;
  const innerX = panelBounds.x + padX;
  const innerW = Math.max(60 * panelScaleRatio, panelBounds.width - padX * 2);
  let cursorY = panelBounds.y + padY;
  const innerBottomY = panelBounds.y + panelBounds.height - padY;

  const headerEval = evaluateTrackTransformAtTime(
    t2.brandingTransform,
    currentTimeSec,
    interactiveEdit,
    { zoom: 1.0, posX: 0, posY: 0 },
    0.35,
    2.5
  );
  const bodyEval = evaluateTrackTransformAtTime(
    t2.textTransform,
    currentTimeSec,
    interactiveEdit,
    { zoom: 1.0, posX: 0, posY: 0 },
    0.35,
    2.5
  );

  // LAYER 4A: TOP-CENTER CHANNEL BRANDING (proportional to panelScale + headerEval)
  const hasLogo = t2.branding.showBranding && isRenderableReady(logoImg);
  const channelName = t2.branding.showBranding ? (t2.branding.channelName || '').trim() : '';
  const subtitle = t2.branding.showBranding ? (t2.branding.subtitle || '').trim() : '';
  const hasText = channelName.length > 0 || subtitle.length > 0;

  let headerBounds: RectBox = {
    x: innerX,
    y: cursorY,
    width: innerW,
    height: 60 * panelScaleRatio,
  };

  if (hasLogo || hasText) {
    const hScale = panelScaleRatio * headerEval.zoom;
    const logoSize = (t2.branding.logoSize || 78) * hScale;
    const nameSize = (t2.branding.channelNameSize || 34) * hScale;
    const subSize = (t2.branding.subtitleSize || 22) * hScale;
    const gapX = hasLogo && hasText ? 18 * hScale : 0;

    panelDrawCtx.font = `800 ${nameSize}px "Montserrat", "Inter", sans-serif`;
    const nameW = channelName ? panelDrawCtx.measureText(channelName).width : 0;
    panelDrawCtx.font = `500 ${subSize}px "Inter", sans-serif`;
    const subW = subtitle ? panelDrawCtx.measureText(subtitle).width : 0;
    const textColW = Math.max(nameW, subW);

    const logoDrawSize = hasLogo ? logoSize : 0;
    const totalGroupW = logoDrawSize + gapX + textColW;
    const groupStartX =
      innerX +
      (innerW - totalGroupW) / 2 +
      (t2.branding.logoOffsetX || 0) * panelScaleRatio +
      (headerEval.posX / 100) * panelBounds.width;

    const textStackH =
      (channelName ? nameSize * 1.15 : 0) + (subtitle ? subSize * 1.25 : 0);
    const headerH = Math.max(logoDrawSize, textStackH);
    const headerTopY =
      cursorY +
      (t2.branding.logoOffsetY || 0) * panelScaleRatio +
      (headerEval.posY / 100) * panelBounds.height;

    headerBounds = {
      x: groupStartX - 12 * panelScaleRatio,
      y: headerTopY - 8 * panelScaleRatio,
      width: totalGroupW + 24 * panelScaleRatio,
      height: headerH + 16 * panelScaleRatio,
    };

    if (hasLogo && logoImg) {
      const lx = groupStartX;
      const ly = headerTopY + (headerH - logoDrawSize) / 2;
      panelDrawCtx.save();
      if (t2.branding.logoShape === 'circle') {
        panelDrawCtx.beginPath();
        panelDrawCtx.arc(lx + logoDrawSize / 2, ly + logoDrawSize / 2, logoDrawSize / 2, 0, Math.PI * 2);
        panelDrawCtx.closePath();
        panelDrawCtx.clip();
      } else if (t2.branding.logoShape === 'rounded') {
        roundRect(panelDrawCtx, lx, ly, logoDrawSize, logoDrawSize, 14 * hScale);
        panelDrawCtx.clip();
      }

      const logoSizePx = getRenderableSize(logoImg);
      const aspect = logoSizePx.width / Math.max(1, logoSizePx.height);
      let dw = logoDrawSize;
      let dh = logoDrawSize;
      if (aspect > 1) {
        dw = logoDrawSize * aspect;
      } else {
        dh = logoDrawSize / aspect;
      }
      panelDrawCtx.drawImage(
        logoImg,
        lx + (logoDrawSize - dw) / 2,
        ly + (logoDrawSize - dh) / 2,
        dw,
        dh
      );
      panelDrawCtx.restore();
    }

    if (hasText) {
      const tx = groupStartX + logoDrawSize + gapX;
      let ty = headerTopY + (headerH - textStackH) / 2;
      panelDrawCtx.save();
      panelDrawCtx.textAlign = 'left';
      panelDrawCtx.textBaseline = 'top';
      if (channelName) {
        panelDrawCtx.font = `800 ${nameSize}px "Montserrat", "Inter", sans-serif`;
        panelDrawCtx.fillStyle = t2.branding.channelNameColor || '#ffffff';
        panelDrawCtx.fillText(channelName, tx, ty);
        ty += nameSize * 1.15;
      }
      if (subtitle) {
        panelDrawCtx.font = `500 ${subSize}px "Inter", sans-serif`;
        panelDrawCtx.fillStyle = t2.branding.subtitleColor || '#9ca3af';
        panelDrawCtx.fillText(subtitle, tx, ty);
      }
      panelDrawCtx.restore();
    }

    cursorY = headerTopY + headerH + (t2.branding.headerMarginBottom ?? 24) * panelScaleRatio;
  }

  // LAYER 4B: PARAGRAPH-STYLE TEXT WITH PROPORTIONAL PANEL SCALING + INDIVIDUAL BODY TRACK
  const availTextH = Math.max(36 * panelScaleRatio, innerBottomY - cursorY);
  const requestedFontSize1080 = t2.text.fontSize || 38;
  let activeFontSize = requestedFontSize1080 * panelScaleRatio * bodyEval.zoom;
  let activeLineHeight = t2.text.lineHeight || 1.28;

  const orangeArr = t2.text.orangeWords || [];
  const blueArr = t2.text.blueWords || [];
  const t2CacheKey = [
    t2.text.content || '',
    orangeArr.join(','),
    blueArr.join(','),
    t2.text.fontFamily,
    t2.text.fontSize,
    t2.text.fontWeight || 700,
    t2.text.lineHeight || 1.28,
    t2.text.autoFitText !== false ? 1 : 0,
    t2.text.textColor || '#ffffff',
    t2.text.orangeColor || '#f59e0b',
    t2.text.blueColor || '#38bdf8',
    Math.round(innerW * 10),
    Math.round(availTextH * 10),
    Math.round(panelScaleRatio * 1000),
    Math.round(bodyEval.zoom * 1000),
  ].join('|');

  let pLayout: {
    wrappedLines: (MeasuredColoredLine | null)[];
    totalHeight: number;
  };
  let wasAutoFitted = false;

  if (cachedT2LayoutVal && cachedT2LayoutKey === t2CacheKey) {
    pLayout = {
      wrappedLines: cachedT2LayoutVal.wrappedLines,
      totalHeight: cachedT2LayoutVal.totalHeight,
    };
    activeFontSize = cachedT2LayoutVal.activeFontSize;
    wasAutoFitted = cachedT2LayoutVal.wasAutoFitted;
  } else {
    const orangeSet = new Set(orangeArr);
    const blueSet = new Set(blueArr);
    const mainColor = t2.text.textColor || '#ffffff';
    const orangeColor = t2.text.orangeColor || '#f59e0b';
    const blueColor = t2.text.blueColor || '#38bdf8';

    const { lines: rawParagraphs } = parseParagraphTokens(t2.text.content || '');

    const measureParagraphLayout = (
      fontSizePx: number,
      lineHeightMult: number
    ): {
      wrappedLines: (MeasuredColoredLine | null)[];
      totalHeight: number;
      singleWordOverflows: boolean;
    } => {
      panelDrawCtx.font = resolveFontDeclaration(
        t2.text.fontFamily,
        fontSizePx,
        false,
        t2.text.fontWeight || 700
      );
      const spaceWidth = panelDrawCtx.measureText(' ').width;
      const wrappedLines: (MeasuredColoredLine | null)[] = [];
      let totalHeight = 0;
      let singleWordOverflows = false;
      const step = fontSizePx * lineHeightMult;

      for (const paraWords of rawParagraphs) {
        if (paraWords.length === 0) {
          wrappedLines.push(null);
          totalHeight += step * 0.45;
          continue;
        }

        const coloredTokens: ColoredToken[] = paraWords.map((w) => {
          let color = mainColor;
          if (blueSet.has(w.index)) {
            color = blueColor;
          } else if (orangeSet.has(w.index)) {
            color = orangeColor;
          }
          if (panelDrawCtx.measureText(w.text).width > innerW) {
            singleWordOverflows = true;
          }
          return { text: w.text, color };
        });

        const paraWrapped = wrapColoredTokens(panelDrawCtx, coloredTokens, innerW);
        for (const wl of paraWrapped) {
          wrappedLines.push(measureColoredLineTokens(panelDrawCtx, wl, spaceWidth));
          totalHeight += step;
        }
      }

      return { wrappedLines, totalHeight, singleWordOverflows };
    };

    let measured = measureParagraphLayout(activeFontSize, activeLineHeight);

    if (t2.text.autoFitText !== false && Math.abs(bodyEval.zoom - 1.0) < 0.02) {
      const minFontSize = 14 * panelScaleRatio;
      let guard = 0;
      while (
        (measured.totalHeight > availTextH || measured.singleWordOverflows) &&
        activeFontSize > minFontSize &&
        guard < 60
      ) {
        wasAutoFitted = true;
        activeFontSize = Math.max(minFontSize, activeFontSize - 1.2 * panelScaleRatio);
        if (activeLineHeight > 1.12 && measured.totalHeight > availTextH) {
          activeLineHeight = Math.max(1.12, activeLineHeight - 0.015);
        }
        measured = measureParagraphLayout(activeFontSize, activeLineHeight);
        guard++;
      }
    }

    pLayout = {
      wrappedLines: measured.wrappedLines,
      totalHeight: measured.totalHeight,
    };
    cachedT2LayoutKey = t2CacheKey;
    cachedT2LayoutVal = {
      wrappedLines: measured.wrappedLines,
      totalHeight: measured.totalHeight,
      activeFontSize,
      wasAutoFitted,
    };
  }

  const overflowWarning = pLayout.totalHeight > availTextH;
  const bodyStartY =
    cursorY +
    (t2.text.textOffsetY || 0) * panelScaleRatio +
    (bodyEval.posY / 100) * availTextH;
  const bodyStartX =
    innerX +
    (t2.text.textOffsetX || 0) * panelScaleRatio +
    (bodyEval.posX / 100) * innerW;

  const bodyBounds: RectBox = {
    x: bodyStartX,
    y: bodyStartY,
    width: innerW,
    height: Math.max(40 * panelScaleRatio, pLayout.totalHeight),
  };

  if (pLayout.wrappedLines.length > 0) {
    panelDrawCtx.save();
    panelDrawCtx.font = resolveFontDeclaration(
      t2.text.fontFamily,
      activeFontSize,
      false,
      t2.text.fontWeight || 700
    );
    panelDrawCtx.textBaseline = 'top';
    const step = activeFontSize * activeLineHeight;
    let py = bodyStartY;

    for (const line of pLayout.wrappedLines) {
      if (line === null) {
        py += step * 0.45;
      } else {
        drawMeasuredColoredLine(panelDrawCtx, line, bodyStartX, py, innerW, t2.text.textAlign || 'left');
        py += step;
      }
    }
    panelDrawCtx.restore();
  }

  panelDrawCtx.restore(); // End upper panel clip

  // LAYER 5A & 5B: DIVIDER + ACCENT STRIP (also baked into static panel cache when static)
  if (t2.accents.dividerEnabled && dividerRect.height > 0) {
    panelDrawCtx.save();
    panelDrawCtx.fillStyle = t2.accents.dividerColor || '#1d9bf0';
    panelDrawCtx.fillRect(dividerRect.x, dividerRect.y, dividerRect.width, dividerRect.height);
    panelDrawCtx.restore();
  }

  if (t2.accents.bottomAccentEnabled && bottomAccentRect.height > 0) {
    panelDrawCtx.save();
    panelDrawCtx.fillStyle = t2.accents.bottomAccentColor || '#1d9bf0';
    panelDrawCtx.fillRect(
      bottomAccentRect.x,
      bottomAccentRect.y,
      bottomAccentRect.width,
      bottomAccentRect.height
    );
    panelDrawCtx.restore();
  }

  const t2InfoBase: Omit<RenderLayoutInfo, 'mediaBounds'> = {
    panelBounds,
    headerBounds,
    bodyBounds,
    usedBulletFontSize1080: Math.round(activeFontSize / panelScaleRatio),
    requestedBulletFontSize1080: requestedFontSize1080,
    wasAutoFitted,
    overflowWarning,
  };

  if (isT2PanelStatic && newT2PanelCanvas && panelDrawCtx !== ctx) {
    setCanvasLru(staticPanelCache, staticT2PanelKey, {
      canvas: newT2PanelCanvas,
      info: t2InfoBase,
    }, 8);
    const topDirtyY = Math.max(0, Math.floor(Math.min(panelBounds.y, dividerRect.y) - 4));
    const topDirtyBottom = Math.min(
      height,
      Math.ceil(Math.max(panelBounds.y + panelBounds.height, dividerRect.y + dividerRect.height) + 4)
    );
    const topDirtyH = Math.max(0, topDirtyBottom - topDirtyY);
    if (topDirtyH > 0) {
      ctx.drawImage(newT2PanelCanvas, 0, topDirtyY, width, topDirtyH, 0, topDirtyY, width, topDirtyH);
    }
    if (t2.accents.bottomAccentEnabled && bottomAccentRect.height > 0) {
      const ay = Math.max(0, Math.floor(bottomAccentRect.y));
      const ah = Math.min(height - ay, Math.ceil(bottomAccentRect.height + 2));
      if (ah > 0) {
        ctx.drawImage(newT2PanelCanvas, 0, ay, width, ah, 0, ay, width, ah);
      }
    }
  }

  // Optional sequence slots marked 'above-panel'
  for (const entry of activeSequenceSlots) {
    if (entry.slot.zOrder !== 'above-panel') continue;
    const el = overlayElements[entry.slot.id];
    if (!entry.slot.visible || !entry.slot.url || !isRenderableReady(el)) continue;

    const { width: natW, height: natH } = getRenderableSize(el);
    const transform = evaluateImageTransformAtTime(entry.slot, currentTimeSec, interactiveEdit);
    const rect = computeTemplate2SlotRect(
      lowerBounds,
      entry.slot,
      natW,
      natH,
      transform.zoom,
      transform.posX,
      transform.posY,
      t2.lowerMedia.slotBaseFill || 'cover',
      width
    );
    const effOpacity = transform.opacity ?? entry.slot.opacity ?? 1.0;
    const alpha = Math.max(0, Math.min(1, effOpacity * entry.alpha));
    if (alpha <= 0.001) continue;

    const rotDeg = transform.rotation ?? entry.slot.rotation ?? 0;
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    const radius = Math.round((entry.slot.borderRadius ?? 0) * scaleRatio);

    ctx.save();
    ctx.globalAlpha = alpha;
    if (Math.abs(rotDeg) > 0.01) {
      ctx.translate(cx, cy);
      ctx.rotate((rotDeg * Math.PI) / 180);
      ctx.translate(-cx, -cy);
    }
    if (radius > 0 && !isDynamicMediaEl(el) && !interactiveEdit) {
      const preRounded = getPreRoundedOverlayCanvas(el, natW, natH, rect.width, radius);
      if (preRounded) {
        ctx.drawImage(preRounded, rect.x, rect.y, rect.width, rect.height);
      } else {
        ctx.save();
        roundRect(ctx, rect.x, rect.y, rect.width, rect.height, radius);
        ctx.clip();
        ctx.drawImage(el, rect.x, rect.y, rect.width, rect.height);
        ctx.restore();
      }
    } else if (radius > 0) {
      ctx.save();
      roundRect(ctx, rect.x, rect.y, rect.width, rect.height, radius);
      ctx.clip();
      ctx.drawImage(el, rect.x, rect.y, rect.width, rect.height);
      ctx.restore();
    } else {
      ctx.drawImage(el, rect.x, rect.y, rect.width, rect.height);
    }
    ctx.restore();
  }

  return {
    ...t2InfoBase,
    mediaBounds: computedBgMediaRect,
  };
}

/**
 * Main render function that draws a single frame onto the canvas.
 * Routes between Template 1 (original) and Template 2 (documentary 2-split).
 */
export function renderCanvasFrame(
  canvas: RenderCanvasTarget,
  project: VideoProject,
  media: RenderableMedia | null,
  normalizedTime: number,
  logoImg: RenderableMedia | null = null,
  overlayElements: Record<string, RenderableMedia> = {},
  interactiveEdit: boolean = false,
  preRenderedPanel?: RenderableMedia | null
): RenderLayoutInfo {
  if (project.activeTemplate === 'template-2') {
    return renderTemplate2Frame(
      canvas,
      project,
      media,
      normalizedTime,
      logoImg,
      overlayElements,
      interactiveEdit,
      preRenderedPanel
    );
  }

  const ctx = get2DContext(canvas);
  const width = canvas.width;
  const height = canvas.height;
  const scaleRatio = width / 1080;
  const currentTimeSec = normalizedTime * (project.durationSeconds || 8.0);

  if (!ctx) {
    return {
      panelBounds: { x: 0, y: 0, width, height },
      mediaBounds: { x: 0, y: 0, width, height },
      usedBulletFontSize1080: project.script.fontSize,
      requestedBulletFontSize1080: project.script.fontSize,
      wasAutoFitted: false,
      overflowWarning: false,
    };
  }

  const mediaReady = isRenderableReady(media);
  const mediaSize = mediaReady
    ? getRenderableSize(media)
    : { width: 1080, height: 1920 };
  const naturalWidth = mediaSize.width;
  const naturalHeight = mediaSize.height;

  // 1. CALCULATE SEAMLESS LOOP MOTION
  let motionScale = 1.0;
  let motionOffsetY = 0;
  let motionOffsetX = 0;

  if (project.adjust.motionType === 'ken-burns') {
    const cycle = (Math.sin(normalizedTime * Math.PI * 2 - Math.PI / 2) + 1) / 2;
    motionScale = 1.0 + cycle * (project.adjust.motionIntensity || 0.03);
    motionOffsetY = Math.sin(normalizedTime * Math.PI * 2) * 5 * scaleRatio;
  } else if (project.adjust.motionType === 'subtle-drift') {
    motionOffsetX = Math.sin(normalizedTime * Math.PI * 2) * 6 * scaleRatio;
    motionOffsetY = Math.cos(normalizedTime * Math.PI * 2) * 6 * scaleRatio;
  }

  const baseBounds = computeLayoutBounds(
    width,
    height,
    project,
    naturalWidth,
    naturalHeight,
    currentTimeSec,
    interactiveEdit
  );
  const t1PanelScale = baseBounds.panelScale || 1.0;
  const panelScaleRatio = scaleRatio * t1PanelScale;

  // 2. DRAW USER-SUPPLIED WEATHER BACKGROUND MEDIA (Cached across frames when static)
  const isT1BgStatic =
    !isDynamicMediaEl(media) &&
    (!project.adjust.motionType || project.adjust.motionType === 'static') &&
    !(project.adjust.bgTrack?.keyframes?.length);
  const t1BgMediaId = mediaReady && media ? getImageCacheId(media) : 0;
  const t1FullBgKey = isT1BgStatic
    ? `t1bg_${width}x${height}_${t1BgMediaId}_${naturalWidth}x${naturalHeight}_${
        project.adjust.backgroundFitMode
      }_${project.adjust.fitMode}_${project.adjust.bgBlur}_${project.adjust.bgDarkness}_${
        project.adjust.bgScale
      }_${project.adjust.imageBorderRadius}_${project.adjust.imageShadow ? 1 : 0}_${Math.round(
        baseBounds.mediaBounds.x
      )}_${Math.round(baseBounds.mediaBounds.y)}_${Math.round(
        baseBounds.mediaBounds.width
      )}_${Math.round(baseBounds.mediaBounds.height)}`
    : '';

  const cachedT1Bg = isT1BgStatic ? fullBgCache.get(t1FullBgKey) : undefined;
  if (cachedT1Bg && cachedT1Bg.width === width && cachedT1Bg.height === height) {
    fullBgCache.delete(t1FullBgKey);
    fullBgCache.set(t1FullBgKey, cachedT1Bg);
    ctx.drawImage(cachedT1Bg, 0, 0);
  } else {
    let newT1BgCanvas: RenderCanvasTarget | null = null;
    let bgTargetCtx: RenderContext2D = ctx;
    if (isT1BgStatic) {
      newT1BgCanvas = createScratchCanvas(width, height, false);
      const bCtx = get2DContext(newT1BgCanvas, false);
      if (bCtx) bgTargetCtx = bCtx;
    }

    // Fill canvas with neutral dark charcoal (never blue)
    bgTargetCtx.fillStyle = '#111216';
    bgTargetCtx.fillRect(0, 0, width, height);

    if (mediaReady && media) {
      if (project.adjust.backgroundFitMode === 'framed') {
        drawBlurredBackdrop(
          bgTargetCtx,
          media,
          width,
          height,
          naturalWidth,
          naturalHeight,
          Math.max(12, project.adjust.bgBlur),
          project.adjust.bgDarkness,
          project.adjust.bgScale
        );

        const mW = baseBounds.mediaBounds.width * motionScale;
        const mH = baseBounds.mediaBounds.height * motionScale;
        const mX = baseBounds.mediaBounds.x - (mW - baseBounds.mediaBounds.width) / 2 + motionOffsetX;
        const mY = baseBounds.mediaBounds.y - (mH - baseBounds.mediaBounds.height) / 2 + motionOffsetY;
        const imgRadius = Math.round(project.adjust.imageBorderRadius * scaleRatio);

        bgTargetCtx.save();
        if (project.adjust.imageShadow) {
          drawFastDropShadow(bgTargetCtx, mX, mY, mW, mH, imgRadius, scaleRatio);
        }
        roundRect(bgTargetCtx, mX, mY, mW, mH, imgRadius);
        bgTargetCtx.clip();
        bgTargetCtx.drawImage(media, mX, mY, mW, mH);
        bgTargetCtx.restore();
      } else {
        const mW = baseBounds.mediaBounds.width * motionScale;
        const mH = baseBounds.mediaBounds.height * motionScale;
        const mX = baseBounds.mediaBounds.x - (mW - baseBounds.mediaBounds.width) / 2 + motionOffsetX;
        const mY = baseBounds.mediaBounds.y - (mH - baseBounds.mediaBounds.height) / 2 + motionOffsetY;

        const exposesEdges = mX > 0 || mY > 0 || mX + mW < width || mY + mH < height;
        if (exposesEdges && project.adjust.fitMode !== 'fit') {
          drawBlurredBackdrop(
            bgTargetCtx,
            media,
            width,
            height,
            naturalWidth,
            naturalHeight,
            Math.max(24, project.adjust.bgBlur),
            Math.max(0.35, project.adjust.bgDarkness),
            project.adjust.bgScale
          );
        }

        if (!isVideoEl(media) && project.adjust.bgBlur > 0 && !exposesEdges) {
          const blurredFrame = getBlurredImageBackgroundCanvas(
            media,
            width,
            height,
            naturalWidth,
            naturalHeight,
            project.adjust.bgBlur * scaleRatio,
            project.adjust.bgDarkness,
            project.adjust.scale || 1.0,
            project.adjust.fitMode === 'fit' ? 'fit' : 'fill',
            { x: mX, y: mY, w: mW, h: mH }
          );
          bgTargetCtx.drawImage(blurredFrame, 0, 0);
        } else {
          bgTargetCtx.save();
          if (project.adjust.bgBlur > 0) {
            bgTargetCtx.filter = `blur(${project.adjust.bgBlur * scaleRatio}px)`;
          }
          bgTargetCtx.drawImage(media, mX, mY, mW, mH);
          bgTargetCtx.filter = 'none';

          if (project.adjust.bgDarkness > 0) {
            bgTargetCtx.fillStyle = `rgba(0, 0, 0, ${project.adjust.bgDarkness})`;
            bgTargetCtx.fillRect(0, 0, width, height);
          }
          bgTargetCtx.restore();
        }
      }
    } else if (!media) {
      const grad = bgTargetCtx.createLinearGradient(0, 0, 0, height);
      grad.addColorStop(0, '#18181b');
      grad.addColorStop(0.5, '#121215');
      grad.addColorStop(1, '#09090b');
      bgTargetCtx.fillStyle = grad;
      bgTargetCtx.fillRect(0, 0, width, height);

      bgTargetCtx.save();
      bgTargetCtx.fillStyle = 'rgba(255, 255, 255, 0.35)';
      bgTargetCtx.font = `600 ${Math.round(24 * scaleRatio)}px Inter, sans-serif`;
      bgTargetCtx.textAlign = 'center';
      bgTargetCtx.textBaseline = 'middle';
      const hintY = Math.max(80 * scaleRatio, baseBounds.panelBounds.y * 0.55);
      bgTargetCtx.fillText('Upload your weather footage in "Add Media"', width / 2, hintY);
      bgTargetCtx.restore();
    }

    if (isT1BgStatic && newT1BgCanvas && bgTargetCtx !== ctx) {
      setCanvasLru(fullBgCache, t1FullBgKey, newT1BgCanvas, 8);
      ctx.drawImage(newT1BgCanvas, 0, 0);
    }
  }

  // 2B. DRAW LAYER 2: SEQUENTIAL WEATHER IMAGE(S)
  const activeSequenceSlots = getActiveSequenceSlotsAtTime(
    project.imageSequence || [],
    project.sequenceTransition || { enabled: true, type: 'crossfade', duration: 0.35 },
    currentTimeSec
  );

  for (const entry of activeSequenceSlots) {
    if (entry.slot.zOrder !== 'above-panel') {
      drawSequenceImageLayer(
        ctx,
        width,
        height,
        scaleRatio,
        entry.slot,
        overlayElements[entry.slot.id] || null,
        currentTimeSec,
        entry.alpha,
        interactiveEdit
      );
    }
  }

  // 3. DRAW BLACK ROUNDED TEMPLATE PANEL (Cached to offscreen canvas when static!)
  const isT1PanelStatic =
    !(project.panelTransform?.keyframes?.length) &&
    !(project.brandingTransform?.keyframes?.length) &&
    !(project.textTransform?.keyframes?.length);
  const logoT1Size = logoImg ? getRenderableSize(logoImg).width : 0;
  const logoT1Id =
    project.branding.showBranding && isRenderableReady(logoImg)
      ? `${getImageCacheId(logoImg)}_${logoT1Size}`
      : '0';
  let staticT1PanelKey = '';
  if (isT1PanelStatic && !preRenderedPanel) {
    let baseSig = t1PanelSigCache.get(project);
    if (!baseSig) {
      baseSig = JSON.stringify([
        project.panel,
        project.branding,
        project.heading,
        project.script,
      ]);
      t1PanelSigCache.set(project, baseSig);
    }
    staticT1PanelKey = `t1_${width}x${height}_${logoT1Id}_${baseSig}`;
  }

  const cachedT1Panel =
    isT1PanelStatic && !preRenderedPanel ? staticPanelCache.get(staticT1PanelKey) : undefined;
  const panelSourceT1 =
    isT1PanelStatic && isRenderableReady(preRenderedPanel)
      ? preRenderedPanel
      : cachedT1Panel && cachedT1Panel.canvas.width === width && cachedT1Panel.canvas.height === height
      ? cachedT1Panel.canvas
      : null;

  if (panelSourceT1) {
    if (cachedT1Panel) {
      staticPanelCache.delete(staticT1PanelKey);
      staticPanelCache.set(staticT1PanelKey, cachedT1Panel);
    }
    const pad = Math.ceil(64 * panelScaleRatio);
    const sx = Math.max(0, Math.floor(baseBounds.panelBounds.x - pad));
    const sy = Math.max(0, Math.floor(baseBounds.panelBounds.y - pad));
    const sw = Math.min(width - sx, Math.ceil(baseBounds.panelBounds.width + pad * 2));
    const sh = Math.min(height - sy, Math.ceil(baseBounds.panelBounds.height + pad * 2));
    if (sw > 0 && sh > 0) {
      ctx.drawImage(panelSourceT1, sx, sy, sw, sh, sx, sy, sw, sh);
    }

    for (const entry of activeSequenceSlots) {
      if (entry.slot.zOrder === 'above-panel') {
        drawSequenceImageLayer(
          ctx,
          width,
          height,
          scaleRatio,
          entry.slot,
          overlayElements[entry.slot.id] || null,
          currentTimeSec,
          entry.alpha,
          interactiveEdit
        );
      }
    }

    const fallbackInfo = cachedT1Panel?.info ?? {
      panelBounds: baseBounds.panelBounds,
      usedBulletFontSize1080: project.script.fontSize,
      requestedBulletFontSize1080: project.script.fontSize,
      wasAutoFitted: false,
      overflowWarning: false,
    };
    return {
      ...fallbackInfo,
      panelBounds: baseBounds.panelBounds,
      mediaBounds: baseBounds.mediaBounds,
    };
  }

  let newT1PanelCanvas: RenderCanvasTarget | null = null;
  let t1PanelCtx: RenderContext2D = ctx;
  if (isT1PanelStatic) {
    newT1PanelCanvas = createScratchCanvas(width, height, true);
    const pCtx = get2DContext(newT1PanelCanvas, true);
    if (pCtx) {
      t1PanelCtx = pCtx;
    }
  }

  const { x: panelX, y: panelY, width: panelW, height: panelH } = baseBounds.panelBounds;
  const panelRadius = Math.round((project.panel.borderRadius ?? 32) * panelScaleRatio);

  t1PanelCtx.save();
  if (project.panel.shadowEnabled) {
    t1PanelCtx.shadowColor = 'rgba(0, 0, 0, 0.72)';
    t1PanelCtx.shadowBlur = 44 * panelScaleRatio;
    t1PanelCtx.shadowOffsetX = 0;
    t1PanelCtx.shadowOffsetY = 18 * panelScaleRatio;
  }

  const hex = (project.panel.backgroundColor || '#000000').replace('#', '');
  const r = parseInt(hex.substring(0, 2) || '00', 16);
  const g = parseInt(hex.substring(2, 4) || '00', 16);
  const b = parseInt(hex.substring(4, 6) || '00', 16);
  t1PanelCtx.fillStyle = `rgba(${r}, ${g}, ${b}, ${project.panel.opacity ?? 0.94})`;

  roundRect(t1PanelCtx, panelX, panelY, panelW, panelH, panelRadius);
  t1PanelCtx.fill();
  t1PanelCtx.restore();

  if (project.panel.borderEnabled) {
    t1PanelCtx.save();
    t1PanelCtx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    t1PanelCtx.lineWidth = Math.max(1, 2 * panelScaleRatio);
    roundRect(t1PanelCtx, panelX, panelY, panelW, panelH, panelRadius);
    t1PanelCtx.stroke();
    t1PanelCtx.restore();
  }

  // Clip all template text & branding cleanly inside the black rounded panel
  t1PanelCtx.save();
  roundRect(t1PanelCtx, panelX, panelY, panelW, panelH, panelRadius);
  t1PanelCtx.clip();

  const padX = (project.panel.paddingX ?? 42) * panelScaleRatio;
  const padY = (project.panel.paddingY ?? 38) * panelScaleRatio;
  const innerX = panelX + padX;
  const innerW = Math.max(60 * panelScaleRatio, panelW - padX * 2);
  let cursorY = panelY + padY;
  const innerBottomY = panelY + panelH - padY;

  const headerEval = evaluateTrackTransformAtTime(
    project.brandingTransform,
    currentTimeSec,
    interactiveEdit,
    { zoom: 1.0, posX: 0, posY: 0 },
    0.35,
    2.5
  );
  const bodyEval = evaluateTrackTransformAtTime(
    project.textTransform,
    currentTimeSec,
    interactiveEdit,
    { zoom: 1.0, posX: 0, posY: 0 },
    0.35,
    2.5
  );

  // 4. DRAW CHANNEL BRANDING AT TOP OF BLACK PANEL (Logo + "24 SKY ALERT")
  const hasLogo = project.branding.showBranding && isRenderableReady(logoImg);
  const channelNameText = project.branding.showBranding ? project.branding.channelName.trim() : '';
  const hasChannelName = channelNameText.length > 0;

  let headerBounds: RectBox = {
    x: innerX,
    y: cursorY,
    width: innerW,
    height: 60 * panelScaleRatio,
  };

  if (hasLogo || hasChannelName) {
    const hScale = panelScaleRatio * headerEval.zoom;
    const logoTargetSize = (project.branding.logoSize || 64) * hScale;
    const channelFontSize = (project.branding.channelNameSize || 32) * hScale;
    const gapBetweenLogoAndName = hasLogo && hasChannelName ? 16 * hScale : 0;

    let drawnLogoW = 0;
    let drawnLogoH = 0;
    if (hasLogo && logoImg) {
      const logoSizePx = getRenderableSize(logoImg);
      const logoAspect = logoSizePx.width / Math.max(1, logoSizePx.height);
      if (project.branding.logoShape === 'circle') {
        drawnLogoW = logoTargetSize;
        drawnLogoH = logoTargetSize;
      } else if (logoAspect >= 1) {
        drawnLogoW = logoTargetSize;
        drawnLogoH = logoTargetSize / logoAspect;
        if (drawnLogoH < logoTargetSize * 0.55) {
          drawnLogoH = logoTargetSize * 0.75;
          drawnLogoW = drawnLogoH * logoAspect;
        }
      } else {
        drawnLogoH = logoTargetSize;
        drawnLogoW = logoTargetSize * logoAspect;
      }
      const maxLogoW = innerW * 0.35;
      if (drawnLogoW > maxLogoW) {
        const s = maxLogoW / drawnLogoW;
        drawnLogoW *= s;
        drawnLogoH *= s;
      }
    }

    t1PanelCtx.font = `800 ${channelFontSize}px "Montserrat", "Inter", sans-serif`;
    const channelNameW = hasChannelName ? t1PanelCtx.measureText(channelNameText).width : 0;
    const totalBrandW = drawnLogoW + gapBetweenLogoAndName + channelNameW;

    let brandStartX = innerX;
    if (project.branding.headerAlign === 'center') {
      brandStartX = innerX + (innerW - totalBrandW) / 2;
    } else if (project.branding.headerAlign === 'right') {
      brandStartX = innerX + innerW - totalBrandW;
    }
    brandStartX += (headerEval.posX / 100) * panelW;

    const rowHeight = Math.max(drawnLogoH, hasChannelName ? channelFontSize * 1.15 : 0);
    const headerTopY = cursorY + (headerEval.posY / 100) * panelH;

    headerBounds = {
      x: brandStartX - 8 * panelScaleRatio,
      y: headerTopY - 4 * panelScaleRatio,
      width: totalBrandW + 16 * panelScaleRatio,
      height: rowHeight + 8 * panelScaleRatio,
    };

    if (hasLogo && logoImg) {
      const lx = brandStartX + (project.branding.logoOffsetX || 0) * hScale;
      const ly =
        headerTopY +
        (rowHeight - drawnLogoH) / 2 +
        (project.branding.logoOffsetY || 0) * hScale;

      t1PanelCtx.save();
      if (project.branding.logoShape === 'circle') {
        t1PanelCtx.beginPath();
        t1PanelCtx.arc(lx + drawnLogoW / 2, ly + drawnLogoH / 2, Math.min(drawnLogoW, drawnLogoH) / 2, 0, Math.PI * 2);
        t1PanelCtx.closePath();
        t1PanelCtx.clip();
      } else if (project.branding.logoShape === 'rounded') {
        roundRect(t1PanelCtx, lx, ly, drawnLogoW, drawnLogoH, 10 * hScale);
        t1PanelCtx.clip();
      }
      t1PanelCtx.drawImage(logoImg, lx, ly, drawnLogoW, drawnLogoH);
      t1PanelCtx.restore();
    }

    if (hasChannelName) {
      const nx =
        brandStartX +
        drawnLogoW +
        gapBetweenLogoAndName +
        (project.branding.channelNameOffsetX || 0) * hScale;
      const ny =
        headerTopY +
        rowHeight / 2 +
        (project.branding.channelNameOffsetY || 0) * hScale;

      t1PanelCtx.save();
      t1PanelCtx.font = `800 ${channelFontSize}px "Montserrat", "Inter", sans-serif`;
      t1PanelCtx.fillStyle = project.branding.channelNameColor || '#ffffff';
      t1PanelCtx.textAlign = 'left';
      t1PanelCtx.textBaseline = 'middle';
      t1PanelCtx.fillText(channelNameText, nx, ny);
      t1PanelCtx.restore();
    }

    cursorY = headerTopY + rowHeight + 18 * panelScaleRatio;
  }

  // 5. DRAW EDITABLE "DID YOU KNOW?" HEADING
  const headingTokens = getHeadingTokens(project);
  let headingFontSize = (project.heading.fontSize || 88) * panelScaleRatio;
  let headingLines: ColoredToken[][] = [];

  if (headingTokens.length > 0) {
    const maxHeadingHeight = Math.max(80 * panelScaleRatio, (innerBottomY - cursorY) * 0.42);
    for (let attempt = 0; attempt < 24; attempt++) {
      t1PanelCtx.font = resolveFontDeclaration(project.heading.fontFamily, headingFontSize, true);
      headingLines = wrapColoredTokens(t1PanelCtx, headingTokens, innerW);
      const hHeight = headingLines.length * (headingFontSize * 1.06);
      const widestWord = Math.max(
        0,
        ...headingTokens.map((t) => t1PanelCtx.measureText(t.text).width)
      );
      if (hHeight <= maxHeadingHeight && widestWord <= innerW) {
        break;
      }
      headingFontSize = Math.max(24 * panelScaleRatio, headingFontSize * 0.92);
    }

    const headingLineH = headingFontSize * 1.06;
    const hOffsetX = (project.heading.offsetX || 0) * panelScaleRatio;
    const hOffsetY = (project.heading.offsetY || 0) * panelScaleRatio;

    t1PanelCtx.save();
    t1PanelCtx.font = resolveFontDeclaration(project.heading.fontFamily, headingFontSize, true);
    t1PanelCtx.textBaseline = 'top';

    let hy = cursorY + hOffsetY;
    for (const line of headingLines) {
      drawColoredLine(
        t1PanelCtx,
        line,
        innerX + hOffsetX,
        hy,
        innerW,
        project.heading.align || 'center'
      );
      hy += headingLineH;
    }
    t1PanelCtx.restore();

    cursorY += headingLines.length * headingLineH + (project.heading.marginBottom ?? 28) * panelScaleRatio;
  }

  // 6. DRAW FORMATTED BULLET POINTS WITH DETERMINISTIC AUTO-FIT
  const bullets =
    project.script.bullets && project.script.bullets.length > 0
      ? project.script.bullets
      : parseScriptToBullets(project.script.text);

  const availBulletHeight = Math.max(40 * panelScaleRatio, innerBottomY - cursorY);
  const requestedFontSize1080 = project.script.fontSize || 34;
  let activeFontSize = requestedFontSize1080 * panelScaleRatio * bodyEval.zoom;
  let activeLineHeight = project.script.lineHeight || 1.36;
  let activeBulletSpacing = (project.script.bulletSpacing ?? 20) * panelScaleRatio;

  const t1BulletSig = bullets
    .map(
      (b) =>
        `${b.text}:${b.colorMode}:${(b.highlightedWords || []).join(',')}:${(
          b.emergencyWords || []
        ).join(',')}`
    )
    .join('||');
  const t1CacheKey = [
    t1BulletSig,
    project.script.fontFamily,
    requestedFontSize1080,
    project.script.lineHeight || 1.36,
    project.script.bulletSpacing ?? 20,
    project.script.bulletSymbol || '•',
    project.script.bulletColorMode,
    project.script.alternateStartColor,
    project.script.autoFitText !== false ? 1 : 0,
    project.script.textColor || '#ffffff',
    project.script.yellowColor || '#facc15',
    project.script.emergencyColor || '#ef4444',
    Math.round(innerW * 10),
    Math.round(availBulletHeight * 10),
    Math.round(panelScaleRatio * 1000),
    Math.round(bodyEval.zoom * 1000),
  ].join('|');

  let layout: { prepared: CachedPreparedBullet[]; totalHeight: number };
  let wasAutoFitted = false;

  if (cachedT1LayoutVal && cachedT1LayoutKey === t1CacheKey) {
    layout = {
      prepared: cachedT1LayoutVal.prepared,
      totalHeight: cachedT1LayoutVal.totalHeight,
    };
    activeFontSize = cachedT1LayoutVal.activeFontSize;
    activeLineHeight = cachedT1LayoutVal.activeLineHeight;
    activeBulletSpacing = cachedT1LayoutVal.activeBulletSpacing;
    wasAutoFitted = cachedT1LayoutVal.wasAutoFitted;
  } else {
    const measureBulletsLayout = (
      fontSizePx: number,
      lineHeightMult: number,
      bulletGapPx: number
    ): {
      prepared: CachedPreparedBullet[];
      totalHeight: number;
      singleWordOverflows: boolean;
    } => {
      t1PanelCtx.font = resolveFontDeclaration(project.script.fontFamily, fontSizePx, false);
      const spaceWidth = t1PanelCtx.measureText(' ').width;
      const symbolStr = `${project.script.bulletSymbol || '•'} `;
      const symbolWidth = t1PanelCtx.measureText(symbolStr).width + 4 * panelScaleRatio;
      const maxLineW = Math.max(40 * panelScaleRatio, innerW - symbolWidth);

      let totalHeight = 0;
      let singleWordOverflows = false;
      const prepared: CachedPreparedBullet[] = [];

      for (let i = 0; i < bullets.length; i++) {
        const b = bullets[i];
        const baseColor = resolveBulletBaseColor(b, i, project);
        const tokens = getBulletTokens(b, i, project);
        for (const tok of tokens) {
          if (t1PanelCtx.measureText(tok.text).width > maxLineW) {
            singleWordOverflows = true;
          }
        }
        const wrapped = wrapColoredTokens(t1PanelCtx, tokens, maxLineW);
        const measuredLines = wrapped.map((wl) =>
          measureColoredLineTokens(t1PanelCtx, wl, spaceWidth)
        );
        const lineCount = Math.max(1, measuredLines.length);
        totalHeight += lineCount * (fontSizePx * lineHeightMult);
        if (i < bullets.length - 1) {
          totalHeight += bulletGapPx;
        }
        prepared.push({ baseColor, lines: measuredLines, symbolWidth });
      }

      return { prepared, totalHeight, singleWordOverflows };
    };

    let measured = measureBulletsLayout(
      activeFontSize,
      activeLineHeight,
      activeBulletSpacing
    );

    if (project.script.autoFitText !== false && Math.abs(bodyEval.zoom - 1.0) < 0.02) {
      const minFontSize = 14 * panelScaleRatio;
      let safetyIter = 0;
      while (
        (measured.totalHeight > availBulletHeight || measured.singleWordOverflows) &&
        activeFontSize > minFontSize &&
        safetyIter < 60
      ) {
        wasAutoFitted = true;
        activeFontSize = Math.max(minFontSize, activeFontSize - 1.2 * panelScaleRatio);
        if (activeBulletSpacing > 6 * panelScaleRatio) {
          activeBulletSpacing = Math.max(6 * panelScaleRatio, activeBulletSpacing * 0.94);
        }
        if (activeLineHeight > 1.15 && measured.totalHeight > availBulletHeight) {
          activeLineHeight = Math.max(1.15, activeLineHeight - 0.015);
        }
        measured = measureBulletsLayout(
          activeFontSize,
          activeLineHeight,
          activeBulletSpacing
        );
        safetyIter++;
      }
    }

    layout = {
      prepared: measured.prepared,
      totalHeight: measured.totalHeight,
    };
    cachedT1LayoutKey = t1CacheKey;
    cachedT1LayoutVal = {
      prepared: measured.prepared,
      totalHeight: measured.totalHeight,
      activeFontSize,
      activeLineHeight,
      activeBulletSpacing,
      wasAutoFitted,
    };
  }

  const overflowWarning = layout.totalHeight > availBulletHeight;
  const tOffsetX = (project.script.textOffsetX || 0) * panelScaleRatio + (bodyEval.posX / 100) * innerW;
  const tOffsetY = (project.script.textOffsetY || 0) * panelScaleRatio + (bodyEval.posY / 100) * availBulletHeight;
  const bodyBounds: RectBox = {
    x: innerX + tOffsetX,
    y: cursorY + tOffsetY,
    width: innerW,
    height: Math.max(40 * panelScaleRatio, layout.totalHeight),
  };

  if (layout.prepared.length > 0) {
    t1PanelCtx.save();
    t1PanelCtx.font = resolveFontDeclaration(project.script.fontFamily, activeFontSize, false);
    t1PanelCtx.textBaseline = 'top';

    let by = cursorY + tOffsetY;
    const lineStep = activeFontSize * activeLineHeight;
    const bulletAlign = project.script.textAlign || 'left';
    const symbolStr = project.script.bulletSymbol || '•';

    for (let i = 0; i < layout.prepared.length; i++) {
      const item = layout.prepared[i];
      const maxTextW = Math.max(40 * panelScaleRatio, innerW - item.symbolWidth);

      if (bulletAlign === 'center') {
        for (let li = 0; li < item.lines.length; li++) {
          const line = item.lines[li];
          if (li === 0) {
            const symW = t1PanelCtx.measureText(symbolStr).width;
            const withBullet: MeasuredColoredLine = {
              tokens: [
                { text: symbolStr, color: item.baseColor, width: symW },
                ...line.tokens,
              ],
              lineWidth: symW + line.spaceWidth + line.lineWidth,
              spaceWidth: line.spaceWidth,
            };
            drawMeasuredColoredLine(t1PanelCtx, withBullet, innerX + tOffsetX, by, innerW, 'center');
          } else {
            drawMeasuredColoredLine(t1PanelCtx, line, innerX + tOffsetX, by, innerW, 'center');
          }
          by += lineStep;
        }
      } else {
        t1PanelCtx.fillStyle = item.baseColor;
        t1PanelCtx.textAlign = 'left';
        t1PanelCtx.fillText(symbolStr, innerX + tOffsetX, by);

        for (let li = 0; li < item.lines.length; li++) {
          drawMeasuredColoredLine(
            t1PanelCtx,
            item.lines[li],
            innerX + tOffsetX + item.symbolWidth,
            by,
            maxTextW,
            bulletAlign
          );
          by += lineStep;
        }
      }

      if (i < layout.prepared.length - 1) {
        by += activeBulletSpacing;
      }
    }

    t1PanelCtx.restore();
  }

  t1PanelCtx.restore();

  const t1InfoBase: Omit<RenderLayoutInfo, 'mediaBounds'> = {
    panelBounds: baseBounds.panelBounds,
    headerBounds,
    bodyBounds,
    usedBulletFontSize1080: Math.round(activeFontSize / panelScaleRatio),
    requestedBulletFontSize1080: requestedFontSize1080,
    wasAutoFitted,
    overflowWarning,
  };

  if (isT1PanelStatic && newT1PanelCanvas && t1PanelCtx !== ctx) {
    setCanvasLru(staticPanelCache, staticT1PanelKey, {
      canvas: newT1PanelCanvas,
      info: t1InfoBase,
    }, 8);
    const pad = Math.ceil(64 * panelScaleRatio);
    const sx = Math.max(0, Math.floor(panelX - pad));
    const sy = Math.max(0, Math.floor(panelY - pad));
    const sw = Math.min(width - sx, Math.ceil(panelW + pad * 2));
    const sh = Math.min(height - sy, Math.ceil(panelH + pad * 2));
    if (sw > 0 && sh > 0) {
      ctx.drawImage(newT1PanelCanvas, sx, sy, sw, sh, sx, sy, sw, sh);
    }
  }

  for (const entry of activeSequenceSlots) {
    if (entry.slot.zOrder === 'above-panel') {
      drawSequenceImageLayer(
        ctx,
        width,
        height,
        scaleRatio,
        entry.slot,
        overlayElements[entry.slot.id] || null,
        currentTimeSec,
        entry.alpha,
        interactiveEdit
      );
    }
  }

  return {
    ...t1InfoBase,
    mediaBounds: baseBounds.mediaBounds,
  };
}

export interface LayerBounds {
  image: RectBox;
  text: RectBox;
  headerBounds?: RectBox;
  bodyBounds?: RectBox;
  overlayMap: Record<string, RectBox>;
}

/**
 * Calculates exact pixel bounds for Background Media layer, Black Template Panel layer,
 * individual text elements, and active sequential Weather Image(s) at the given timestamp.
 */
export function getCanvasLayerBounds(
  width: number,
  height: number,
  project: VideoProject,
  naturalWidth: number = 1080,
  naturalHeight: number = 1920,
  overlayNaturalSizes: Record<string, { width: number; height: number }> = {},
  currentTimeSec: number = 0,
  interactiveEdit: boolean = false
): LayerBounds {
  const activeSlots = getActiveSequenceSlotsAtTime(
    project.imageSequence || [],
    project.sequenceTransition || { enabled: true, type: 'crossfade', duration: 0.35 },
    currentTimeSec
  );

  if (project.activeTemplate === 'template-2') {
    const t2Bounds = computeTemplate2LayoutBounds(
      width,
      height,
      project,
      currentTimeSec,
      interactiveEdit
    );
    const bgRect = computeTemplate2BgRect(
      width,
      height,
      t2Bounds.lowerBounds,
      project,
      naturalWidth,
      naturalHeight,
      currentTimeSec,
      interactiveEdit
    );
    const overlayMap: Record<string, RectBox> = {};

    for (const { slot } of activeSlots) {
      const nat = overlayNaturalSizes[slot.id] || { width: 1080, height: 720 };
      const transform = evaluateImageTransformAtTime(
        slot,
        currentTimeSec,
        interactiveEdit
      );
      overlayMap[slot.id] = computeTemplate2SlotRect(
        t2Bounds.lowerBounds,
        slot,
        nat.width,
        nat.height,
        transform.zoom,
        transform.posX,
        transform.posY,
        project.template2.lowerMedia.slotBaseFill || 'cover',
        width
      );
    }

    return {
      image: bgRect,
      text: t2Bounds.panelBounds,
      overlayMap,
    };
  }

  const { panelBounds, mediaBounds } = computeLayoutBounds(
    width,
    height,
    project,
    naturalWidth,
    naturalHeight,
    currentTimeSec,
    interactiveEdit
  );

  const overlayMap: Record<string, RectBox> = {};

  for (const { slot } of activeSlots) {
    const nat = overlayNaturalSizes[slot.id] || { width: 1080, height: 720 };
    const transform = evaluateImageTransformAtTime(
      slot,
      currentTimeSec,
      interactiveEdit
    );
    overlayMap[slot.id] = computeFullCanvasImageRect(
      width,
      height,
      slot,
      nat.width,
      nat.height,
      transform.zoom,
      transform.posX,
      transform.posY
    );
  }

  return {
    image: mediaBounds,
    text: panelBounds,
    overlayMap,
  };
}

/**
 * Renders ONLY the static template panel (branding + heading + bullets/paragraph + accents)
 * into a transferable ImageBitmap using main-thread loaded Google Fonts, so off-main-thread
 * Web Workers can composite frames identically without font loading issues.
 */
export async function renderStaticPanelBitmapForExport(
  project: VideoProject,
  logoImg: RenderableMedia | null,
  width: number,
  height: number
): Promise<ImageBitmap | null> {
  if (typeof createImageBitmap !== 'function') return null;

  const isT2 = project.activeTemplate === 'template-2';
  const isPanelStatic = isT2
    ? !(project.template2.panelTransform?.keyframes?.length) &&
      !(project.template2.brandingTransform?.keyframes?.length) &&
      !(project.template2.textTransform?.keyframes?.length)
    : !(project.panelTransform?.keyframes?.length) &&
      !(project.brandingTransform?.keyframes?.length) &&
      !(project.textTransform?.keyframes?.length);

  if (!isPanelStatic) return null;

  const scratch = createScratchCanvas(width, height, true);
  // Render frame 0 with no media/slots so staticPanelCache captures the clean static panel layer
  const prevSeq = project.imageSequence;
  const strippedProject: VideoProject = {
    ...project,
    mediaUrl: '',
    imageSequence: [],
  };
  renderCanvasFrame(scratch, strippedProject, null, 0, logoImg, {}, false);
  strippedProject.imageSequence = prevSeq;

  // Retrieve the cached transparent panel layer (which excludes the opaque background fill)
  const logoReady = isRenderableReady(logoImg);
  if (isT2) {
    const t2 = project.template2;
    const logoSize = logoImg ? getRenderableSize(logoImg).width : 0;
    const logoId = t2.branding.showBranding && logoReady ? `${getImageCacheId(logoImg!)}_${logoSize}` : '0';
    const baseSig = t2PanelSigCache.get(strippedProject) || '';
    const hit = staticPanelCache.get(`t2_${width}x${height}_${logoId}_${baseSig}`);
    scratch.width = 0;
    scratch.height = 0;
    if (hit && hit.canvas.width > 0) {
      return createImageBitmap(hit.canvas);
    }
    return null;
  } else {
    const logoSize = logoImg ? getRenderableSize(logoImg).width : 0;
    const logoId = project.branding.showBranding && logoReady ? `${getImageCacheId(logoImg!)}_${logoSize}` : '0';
    const baseSig = t1PanelSigCache.get(strippedProject) || '';
    const hit = staticPanelCache.get(`t1_${width}x${height}_${logoId}_${baseSig}`);
    scratch.width = 0;
    scratch.height = 0;
    if (hit && hit.canvas.width > 0) {
      return createImageBitmap(hit.canvas);
    }
    return null;
  }
}

/**
 * Computes a quantized visual signature for the current timestamp so identical or sub-0.3px
 * unchanged frames can zero-copy clone the previous VideoFrame without redrawing or GPU readback.
 */
export function computeFrameVisualSignature(
  project: VideoProject,
  currentTimeSec: number,
  normalizedTime: number,
  bgVideoTimeSig: string = '',
  slotVideoTimeSigs: string = ''
): string {
  const isT2 = project.activeTemplate === 'template-2';
  const activeSlots = getActiveSequenceSlotsAtTime(
    project.imageSequence || [],
    project.sequenceTransition || { enabled: true, type: 'crossfade', duration: 0.35 },
    currentTimeSec
  );

  let slotSig = '';
  for (let i = 0; i < activeSlots.length; i++) {
    const entry = activeSlots[i];
    const tr = evaluateImageTransformAtTime(entry.slot, currentTimeSec, false);
    const effOpacity = tr.opacity ?? entry.slot.opacity ?? 1.0;
    const alpha = Math.max(0, Math.min(1, effOpacity * entry.alpha));
    slotSig += `${entry.slot.id}:${Math.round(alpha * 255)}:${Math.round(tr.zoom * 1500)}:${Math.round(
      tr.posX * 2
    )}:${Math.round(tr.posY * 2)}:${Math.round((tr.rotation ?? 0) * 10)};`;
  }

  let bgSig = '';
  if (isT2) {
    const mType = project.template2.lowerMedia.bgMotionType || 'static';
    if (mType !== 'static' || (project.template2.lowerMedia.bgTrack?.keyframes?.length || 0) > 1) {
      const tr = evaluateTrackTransformAtTime(project.template2.lowerMedia.bgTrack, currentTimeSec, false);
      const qTime = mType !== 'static' ? Math.round(normalizedTime * 360) : 0;
      bgSig = `m${qTime}:${Math.round(tr.zoom * 1500)}:${Math.round(tr.posX * 2)}:${Math.round(
        tr.posY * 2
      )}`;
    }
  } else {
    const mType = project.adjust.motionType || 'static';
    if (mType !== 'static' || (project.adjust.bgTrack?.keyframes?.length || 0) > 1) {
      const tr = evaluateTrackTransformAtTime(project.adjust.bgTrack, currentTimeSec, false);
      const qTime = mType !== 'static' ? Math.round(normalizedTime * 360) : 0;
      bgSig = `m${qTime}:${Math.round(tr.zoom * 1500)}:${Math.round(tr.posX * 2)}:${Math.round(
        tr.posY * 2
      )}`;
    }
  }

  return `${slotSig}|${bgSig}|${bgVideoTimeSig}|${slotVideoTimeSigs}`;
}

