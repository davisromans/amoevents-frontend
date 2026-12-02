// Batch 2 — the Fabric.js rendering engine core. Reads/writes the
// canonical template-document schema (see amoevents-backend's
// docs/template-document-schema.md) as Fabric.js objects. This is the ONE
// place that schema-to-Fabric mapping lives — every later batch (masks,
// blend modes, layer styles, filters...) extends `layerToFabric` /
// `fabricToLayer` rather than duplicating the mapping elsewhere, which is
// what keeps the editor and the eventual server-side renderer able to
// share the exact same document shape.
import * as fabric from 'fabric';
import { rebuildFilterStack } from './filtersGallery';
import { applyLayerEffectStack, normalizeLayerEffects } from './layerEffects';
import { DEFAULT_QR_LAYER_STYLE } from './qrLayerRenderer';

const BLEND_MODE_TO_COMPOSITE = {
  normal: 'source-over', multiply: 'multiply', screen: 'screen',
  overlay: 'overlay', darken: 'darken', lighten: 'lighten',
  'color-dodge': 'color-dodge', 'color-burn': 'color-burn',
  'hard-light': 'hard-light', 'soft-light': 'soft-light',
  difference: 'difference', exclusion: 'exclusion',
  hue: 'hue', saturation: 'saturation', color: 'color', luminosity: 'luminosity',
};

// Fabric's own findTarget() has a built-in bypass that lets a click stay on
// the currently-active object instead of re-resolving through the full
// canvas (which is exactly what you want while editing text nested inside
// a group — a drag inside the text should extend the selection, not grab
// the group). But that bypass is gated on `!preserveObjectStacking` (or
// the Alt key), and preserveObjectStacking is deliberately ON here so
// clicking a layer never jumps its z-order. The result: every mousedown
// while editing a nested text layer re-resolves through the OUTER GROUP
// (subTargetCheck can't rescue this — Fabric's own bypass runs first and
// loses), Fabric reassigns the active object to that group mid-edit, and
// what should have been a text-selection drag becomes a layer-move drag
// instead. Patching findTarget to keep hit-testing on the actively-editing
// object — but ONLY while it's genuinely being edited, and ONLY within its
// own bounds — fixes the drag without touching preserveObjectStacking's
// real job everywhere else.
function patchTextEditingHitTest(canvas) {
  const original = canvas.findTarget.bind(canvas);
  canvas.findTarget = function findTargetKeepEditingTextOnTop(e) {
    const active = this._activeObject;
    if (active?.isEditing) {
      const pointer = this.getScenePoint(e);
      if (this._pointIsInObjectSelectionArea(active, pointer)) {
        return { target: active, subTargets: [] };
      }
    }
    return original(e);
  };
}

/** Creates a Fabric canvas bound to a <canvas> element, sized to the document. */
export function createEngineCanvas(canvasEl, { width, height, background }) {
  const canvas = new fabric.Canvas(canvasEl, {
    width, height,
    backgroundColor: background || '#FFFFFF',
    preserveObjectStacking: true, // z-order stays as authored — clicking a layer shouldn't jump it to front
    selection: true,
    // Fabric's own default is backwards from every design-tool convention
    // (Photoshop/Figma/Illustrator): out of the box, uniformScaling=true
    // means corner-drag is ALREADY proportional and Shift actually breaks
    // it. Flip it so free-drag is the default and Shift constrains to
    // proportional, matching what every user expects.
    uniformScaling: false,
    // Every object's own `hoverCursor` defaults to null in Fabric v6 (it's
    // baked into Object.ownDefaults, not the prototype, so patching
    // fabric.Object.prototype has no effect) — Fabric then falls back to
    // THIS canvas-level value. Left at Fabric's own default ('move') it
    // shows a 4-way drag icon just from hovering, before any drag starts,
    // which reads as "stuck" rather than "clickable". A plain pointer here
    // matches every other design tool; the real move cursor still appears
    // once a drag actually begins.
    hoverCursor: 'pointer',
  });
  patchTextEditingHitTest(canvas);
  return canvas;
}

// Per-character overrides (highlight some text, pick a different font/
// size/color for just that range) live in Fabric's own sparse `styles`
// map, addressed via setSelectionStyles(props, start, end)/getSelectionStyles
// — this pair is the schema-side round-trip for that data. Without it,
// every such override rendered correctly live in the editor but was
// silently dropped on save (fabricToLayer used to hardcode `charStyles: []`
// unconditionally), so a highlighted-text font change would "work," then
// vanish the moment the document was saved and reloaded — including in the
// server-rendered thumbnail, which reads from the very same saved document.
const CHAR_STYLE_KEYS = ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fill', 'stroke', 'strokeWidth', 'underline', 'linethrough', 'deltaY'];

function charStylesEqual(a, b) {
  return CHAR_STYLE_KEYS.every((k) => a[k] === b[k]);
}

/** Reads Fabric's per-character style overrides into compressed runs: [{start, end, ...props}]. */
function extractCharStyles(obj) {
  const len = (obj.text || '').length;
  if (!len || typeof obj.getSelectionStyles !== 'function') return [];
  const runs = [];
  let runStart = 0;
  let prev = obj.getSelectionStyles(0, 1)[0] || {};
  for (let i = 1; i <= len; i++) {
    const cur = i < len ? (obj.getSelectionStyles(i, i + 1)[0] || {}) : null;
    if (i === len || !charStylesEqual(prev, cur)) {
      if (Object.keys(prev).length) runs.push({ start: runStart, end: i, ...prev });
      runStart = i;
      prev = cur || {};
    }
  }
  return runs;
}

/** Re-applies saved per-character runs onto a freshly-created Textbox. */
function applyCharStyles(textbox, charStyles) {
  if (!charStyles?.length || typeof textbox.setSelectionStyles !== 'function') return;
  for (const run of charStyles) {
    const { start, end, ...props } = run;
    if (typeof start !== 'number' || typeof end !== 'number' || end <= start) continue;
    textbox.setSelectionStyles(props, start, end);
  }
}

function isFabricText(obj) {
  return ['textbox', 'text', 'i-text'].includes(obj?.type);
}

// A real guest/event variable must keep one authored rectangle regardless of
// how long a particular person's value is.  PSD imports often mark the
// original sample label as point text; treating that as point text after it
// becomes {{guest.fullName}} makes Fabric stretch each guest name to the old
// sample's dimensions.  Bound text is therefore always a paragraph frame.
function layerUsesVariable(layer) {
  return !!layer?.binding || /\{\{[\w.]+\}\}/.test(String(layer?.text || ''));
}

/**
 * Recalculate glyph metrics while keeping the authored layer rectangle.
 * Browsers and Photoshop do not always report identical ascent/descent and
 * kerning. Fabric therefore changes an object's width/height when a missing
 * font arrives, which used to move the following lines into each other. The
 * exact PSD/saved rectangle is the layout contract; fit the recalculated
 * glyphs back into it instead of allowing font activation to reflow design.
 */
export function refreshTextMetricsPreservingLayout(objectsOrCanvas, predicate = () => true) {
  const roots = typeof objectsOrCanvas?.getObjects === 'function'
    ? objectsOrCanvas.getObjects()
    : (objectsOrCanvas || []);
  const visit = (objects) => {
    for (const obj of objects || []) {
      if (obj.type === 'group') {
        visit(obj.getObjects());
        obj.setCoords();
        obj.dirty = true;
        continue;
      }
      if (!isFabricText(obj) || !predicate(obj)) continue;
      mutateTextPreservingLayout(obj, () => {});
    }
  };
  visit(roots);
  objectsOrCanvas?.requestRenderAll?.();
}

export function mutateTextPreservingLayout(obj, mutation) {
  if (!isFabricText(obj)) {
    mutation?.();
    return;
  }
  const data = obj.get('data') || {};
  if (data.legacyPsdTextNaturalLayout) {
    mutation?.();
    reflowLegacyPsdSingleLineText(obj);
    return;
  }
  const targetWidth = Math.max(0.01, obj.getScaledWidth?.() || (obj.width || 0) * (obj.scaleX || 1));
  const targetHeight = Math.max(0.01, obj.getScaledHeight?.() || (obj.height || 0) * (obj.scaleY || 1));
  const left = obj.left;
  const top = obj.top;
  mutation?.();
  // A mutation can create a new data.binding. Read it again so the first
  // variable insertion already preserves the authored paragraph frame.
  const nextData = obj.get('data') || data;
  obj.initDimensions?.();
  if (obj.type === 'textbox' && (nextData.textResizeMode === 'frame' || nextData.binding || nextData.sourceLayer?.textLayoutVersion >= 2)) {
    // Photoshop paragraph text owns a frame width, not a glyph rectangle
    // that should be stretched in both directions when its font loads.
    obj.set({ left, top, width: targetWidth, scaleX: 1, scaleY: 1 });
    obj.initDimensions?.();
    obj.setCoords();
    obj.dirty = true;
    return;
  }
  obj.set({
    left,
    top,
    scaleX: targetWidth / Math.max(0.01, obj.width || 0.01),
    scaleY: targetHeight / Math.max(0.01, obj.height || 0.01),
  });
  obj.setCoords();
  obj.dirty = true;
}

function isLegacyPsdSingleLineText(layer) {
  return layer?.textMode !== 'point'
    && layer?.source?.format === 'psd'
    && !layer?.textLayoutVersion
    && !String(layer?.text || '').includes('\n');
}

function reflowLegacyPsdSingleLineText(textbox) {
  const oldWidth = Math.max(0.01, textbox.getScaledWidth?.() || textbox.width || 0.01);
  const left = Number(textbox.left) || 0;
  const top = Number(textbox.top) || 0;
  const probe = new fabric.IText(textbox.text || '', {
    fontFamily: textbox.fontFamily,
    fontSize: textbox.fontSize,
    fontWeight: textbox.fontWeight,
    fontStyle: textbox.fontStyle,
    fill: textbox.fill,
    stroke: textbox.stroke,
    strokeWidth: textbox.strokeWidth,
    underline: textbox.underline,
    linethrough: textbox.linethrough,
    charSpacing: textbox.charSpacing,
  });
  applyCharStyles(probe, extractCharStyles(textbox));
  probe.initDimensions?.();
  const naturalWidth = Math.max(oldWidth, Math.ceil((probe.width || oldWidth) + 2));
  const delta = naturalWidth - oldWidth;
  const align = textbox.textAlign || 'left';
  textbox.set({
    left: left - (align === 'right' ? delta : align === 'center' ? delta / 2 : 0),
    top,
    width: naturalWidth,
    scaleX: 1,
    scaleY: 1,
  });
  textbox.initDimensions?.();
  textbox.set('data', { ...(textbox.get('data') || {}), legacyPsdTextNaturalLayout: true });
  textbox.setCoords();
  textbox.dirty = true;
}

function fitNewTextToLayerBounds(textbox, layer) {
  const targetWidth = Number(layer.width);
  const targetHeight = Number(layer.height);
  if (!(targetWidth > 0) || !(targetHeight > 0)) return;
  if (layerUsesVariable(layer)) {
    textbox.set({ width: targetWidth, scaleX: 1, scaleY: 1 });
    textbox.initDimensions?.();
    textbox.setCoords();
    return;
  }
  if (isLegacyPsdSingleLineText(layer)) {
    reflowLegacyPsdSingleLineText(textbox);
    return;
  }
  if (layer.textLayoutVersion >= 2 && layer.textMode !== 'point') {
    textbox.set({ width: targetWidth, scaleX: 1, scaleY: 1 });
    textbox.initDimensions?.();
    textbox.setCoords();
    return;
  }
  textbox.initDimensions?.();
  textbox.set({
    scaleX: targetWidth / Math.max(0.01, textbox.width || 0.01),
    scaleY: targetHeight / Math.max(0.01, textbox.height || 0.01),
  });
  textbox.setCoords();
}

function clonePlain(value) {
  if (value == null) return value;
  try { return JSON.parse(JSON.stringify(value)); } catch { return value; }
}

function reviveFill(fill) {
  if (fill?.kind === 'fabricGradient') { const { kind, ...options } = fill; return new fabric.Gradient(options); }
  return fill;
}
function serializeFill(fill) {
  if (fill?.kind === 'fabricGradient') return clonePlain(fill);
  if (fill && typeof fill.toObject === 'function' && fill.type && fill.colorStops) return { kind: 'fabricGradient', ...fill.toObject() };
  return fill;
}

function sourceLayerMetadata(layer) {
  const source = clonePlain(layer) || {};
  delete source.children;
  return source;
}

// Older Studio builds added uploaded/shared artwork with Fabric's default
// centre origin, then persisted `left`/`top` without recording that origin.
// PSD-imported layers have `source`, and newer Studio layers carry the
// explicit `positionOrigin` marker, so this only repairs those historical
// free-positioned image layers.  Without it, reopening a poster shifts the
// full background, portraits and decorations by half their own dimensions.
function layerPosition(layer) {
  const legacyCenteredImage = layer?.type === 'image'
    && !layer?.positionOrigin
    && !layer?.source
    && !layer?.convertedFromText;
  return {
    left: legacyCenteredImage ? Number(layer.x || 0) - Number(layer.width || 0) / 2 : layer.x,
    top: legacyCenteredImage ? Number(layer.y || 0) - Number(layer.height || 0) / 2 : layer.y,
  };
}

function applyLayerEffects(fabricObj, layer) {
  applyLayerEffectStack(fabricObj, layer.effects || []);
}

function applyCommon(fabricObj, layer, { skipPosition } = {}) {
  const position = layerPosition(layer);
  fabricObj.set({
    ...(skipPosition ? {} : position),
    // Fabric v6's default originX/originY is 'center', but every PSD
    // coordinate (and our own schema — see docs/template-document-schema.md)
    // is TOP-LEFT. Without this, every layer renders shifted by (half its
    // width, half its height) — the "disorganized" pattern PSD imports
    // showed on canvas even though the layer positions were mathematically
    // correct on paper. This is the entire reason nested-group flowers,
    // absolute-positioned text, and shapes all looked misaligned.
    originX: 'left',
    originY: 'top',
    angle: layer.rotation || 0,
    skewX: layer.skewX || 0,
    skewY: layer.skewY || 0,
    opacity: layer.opacity ?? 1,
    visible: layer.visible !== false,
    selectable: !layer.locked,
    evented: !layer.locked,
    globalCompositeOperation: BLEND_MODE_TO_COMPOSITE[layer.blendMode] || 'source-over',
  });
  fabricObj.set('data', {
    layerId: layer.id,
    // Every object loaded from a historical centre-origin document has now
    // been normalized to top-left coordinates. Persist that fact on its next
    // local/cloud save so the correction is applied exactly once.
    positionOrigin: 'top-left',
    binding: layer.binding || null,
    locked: !!layer.locked,
    name: layer.name,
    sourceLayer: sourceLayerMetadata(layer),
    adjustments: clonePlain(layer.adjustments || {}),
    galleryFilters: clonePlain(layer.galleryFilters || {}),
    clipMaskSourceLayerId: layer.clipMaskSourceLayerId || null,
    smartObject: !!layer.smartObject,
    smartObjectSource: clonePlain(layer.smartObjectSource || null),
    textWarp: clonePlain(layer.textWarp || null),
    textResizeMode: layer.textResizeMode || ((layer.textMode === 'box' || layerUsesVariable(layer)) ? 'frame' : 'content'),
    textFitMode: layer.textFitMode || 'wrap',
    outerGlow: (layer.effects || []).some((effect) => effect?.type === 'outerGlow'),
    layerEffects: normalizeLayerEffects(layer.effects || []),
  });
  applyLayerEffects(fabricObj, layer);
}

function loadFabricImage(url, timeoutMs = 15000) {
  let timer;
  return Promise.race([
    fabric.FabricImage.fromURL(url, { crossOrigin: 'anonymous' }),
    new Promise((_, reject) => {
      timer = window.setTimeout(() => reject(new Error(`Image timed out after ${timeoutMs}ms`)), timeoutMs);
    }),
  ]).finally(() => window.clearTimeout(timer));
}

async function layerToFabric(layer, { resolveAssetUrl }) {
  if (layer.type === 'adjustment') {
    const controller = new fabric.Rect({ width: Math.max(1, layer.width || 1), height: Math.max(1, layer.height || 1), fill: 'transparent', stroke: null });
    applyCommon(controller, layer);
    controller.set({ evented: false, opacity: 0 });
    controller.set('data', { ...controller.get('data'), isAdjustmentLayer: true, adjustmentKind: layer.adjustmentKind || 'custom', adjustmentValues: clonePlain(layer.adjustments || {}) });
    return controller;
  }
  if (layer.type === 'group') {
    // Version 2 documents store every child relative to its group's top
    // left, matching PSD folders and avoiding the old absolute-coordinate
    // drift on each load/save. Version 1 documents retain the legacy
    // no-position constructor so existing templates keep their placement.
    const children = (await Promise.all((layer.children || []).map((c) => layerToFabric(c, { resolveAssetUrl }))))
      .flatMap((c) => Array.isArray(c) ? c : [c])
      .filter(Boolean);
    const group = new fabric.Group(children, {
      ...(layer.coordinateSpace === 'local' ? { left: layer.x, top: layer.y } : {}),
      originX: 'left', originY: 'top',
      opacity: layer.opacity ?? 1,
      visible: layer.visible !== false,
      angle: layer.rotation || 0,
      // Lets findTarget() report which child was actually under the
      // cursor (via the mouse event's `subTargets`) without changing what
      // gets selected by default — that's still the whole group, exactly
      // like before. TemplateStudioView's onCanvasMouseDown reads
      // subTargets to drill straight to the clicked leaf layer instead.
      subTargetCheck: true,
      // Fabric 7 otherwise treats the folder as one opaque target. Interactive
      // groups preserve the PSD folder while allowing its text children to
      // receive the double-click needed for in-place editing.
      interactive: true,
    });
    applyCommon(group, layer, { skipPosition: layer.coordinateSpace !== 'local' });
    group.set({ scaleX: layer.scaleX ?? 1, scaleY: layer.scaleY ?? 1 });
    return group;
  }

  if (layer.type === 'text') {
    // IText keeps point text directly editable on-canvas. FabricText is a
    // display-only class, which made imported Photoshop point text look
    // selectable but impossible to type into.
    const isVariableFrame = layerUsesVariable(layer);
    const TextClass = layer.textMode === 'point' && !isVariableFrame ? fabric.IText : fabric.Textbox;
    const textbox = new TextClass(layer.text || '', {
      ...(layer.textMode === 'point' && !isVariableFrame ? {} : { width: layer.width }),
      fontFamily: layer.fontFamily || 'Arial',
      fontSize: layer.fontSize || 24,
      fontWeight: layer.fontWeight || 400,
      fontStyle: layer.fontStyle || 'normal',
      fill: reviveFill(layer.fill) || '#000000',
      textAlign: layer.align || 'left',
      lineHeight: layer.lineHeight || 1.16,
      charSpacing: (layer.letterSpacing || 0) * 10, // Fabric's charSpacing is in 1/1000 em units
      stroke: layer.stroke || null,
      strokeWidth: layer.strokeWidth || 0,
      underline: !!layer.underline,
      linethrough: !!layer.linethrough,
    });
    if (layer.textWarp?.bend) {
      const width = Math.max(40, Number(layer.textWarp.width || layer.width || textbox.width || 200));
      const bend = Math.max(-100, Math.min(100, Number(layer.textWarp.bend))) / 100;
      textbox.set({
        path: new fabric.Path(`M 0 ${Math.abs(bend) * width * 0.25} Q ${width / 2} ${bend < 0 ? width * 0.5 : 0} ${width} ${Math.abs(bend) * width * 0.25}`, { visible: false }),
        pathAlign: 'center', pathSide: bend < 0 ? 'right' : 'left',
      });
    }
    applyCommon(textbox, layer);
    applyCharStyles(textbox, layer.charStyles);
    // Keep the saved/PSD layer rectangle stable even when the browser's text
    // engine measures this font differently from Photoshop or node-canvas.
    fitNewTextToLayerBounds(textbox, layer);
    return textbox;
  }

  if (layer.type === 'image') {
    const resolvedAssetId = layer.localAssetId || layer.assetId;
    if (!resolvedAssetId) return null;
    const url = await resolveAssetUrl(resolvedAssetId);
    if (!url) return null;
    const img = await loadFabricImage(url);
    const sourceWidth = img.width || 1;
    const sourceHeight = img.height || 1;
    const crop = layer.cropRect || { x: 0, y: 0, w: 1, h: 1 };
    const cropX = Math.max(0, Math.min(sourceWidth - 1, (crop.x || 0) * sourceWidth));
    const cropY = Math.max(0, Math.min(sourceHeight - 1, (crop.y || 0) * sourceHeight));
    const cropWidth = Math.max(1, Math.min(sourceWidth - cropX, (crop.w || 1) * sourceWidth));
    const cropHeight = Math.max(1, Math.min(sourceHeight - cropY, (crop.h || 1) * sourceHeight));
    img.set({
      cropX, cropY, width: cropWidth, height: cropHeight,
      scaleX: layer.width / cropWidth,
      scaleY: layer.height / cropHeight,
    });
    applyCommon(img, layer);
    // CRITICAL: applyCommon's data object doesn't include assetId — it was
    // only ever used above to resolve the load URL, never written back
    // onto the object. That meant fabricToLayer() (used by every save)
    // always found data.assetId undefined and wrote the layer back with
    // assetId: null — silently detaching EVERY image layer from its real
    // asset the moment the document was saved even once, regardless of
    // whether that layer was touched. On the next load, loadDocument's
    // `if (!layer.assetId) return null` then dropped it entirely. This is
    // almost certainly the actual cause behind most of the "content
    // disappeared after I edited something else" reports.
    img.set('data', {
      ...img.get('data'),
      assetId: layer.assetId,
      localAssetId: layer.localAssetId || null,
      originalAssetId: layer.originalAssetId || null,
      originalLocalAssetId: layer.originalLocalAssetId || null,
      liveCanvasCloudAssetId: layer.liveCanvasCloudAssetId || null,
      maskAssetId: layer.mask?.assetId || null,
      localMaskAssetId: layer.mask?.localAssetId || null,
      sourceWidth,
      sourceHeight,
    });
    const maskAssetId = layer.mask?.localAssetId || layer.mask?.assetId;
    if (maskAssetId) {
      const maskUrl = await resolveAssetUrl(maskAssetId);
      if (maskUrl) {
        const maskImg = await loadFabricImage(maskUrl);
        maskImg.set({
          left: 0,
          top: 0,
          scaleX: (img.width || 1) / (maskImg.width || 1),
          scaleY: (img.height || 1) / (maskImg.height || 1),
          originX: 'center',
          originY: 'center',
          absolutePositioned: false,
          selectable: false,
          evented: false,
        });
        img.set('clipPath', maskImg);
      }
    }
    rebuildFilterStack(img);
    return img;
  }

  if (layer.type === 'rect') {
    const rect = new fabric.Rect({
      width: layer.width, height: layer.height,
      rx: layer.rx || 0, ry: layer.ry || 0,
      fill: reviveFill(layer.fill) || 'transparent',
      stroke: layer.stroke || null,
      strokeWidth: layer.strokeWidth || 0,
      strokeDashArray: layer.strokeDashArray || null,
    });
    applyCommon(rect, layer);
    return rect;
  }

  if (layer.type === 'ellipse') {
    const ellipse = new fabric.Ellipse({
      rx: layer.width / 2, ry: layer.height / 2,
      fill: reviveFill(layer.fill) || 'transparent',
      stroke: layer.stroke || null,
      strokeWidth: layer.strokeWidth || 0,
    });
    applyCommon(ellipse, layer);
    return ellipse;
  }

  if (layer.type === 'path') {
    const path = new fabric.Path(layer.pathData || 'M 0 0', {
      fill: reviveFill(layer.fill) || 'transparent',
      stroke: layer.stroke || null,
      strokeWidth: layer.strokeWidth || 0,
    });
    applyCommon(path, layer);
    return path;
  }

  if (layer.type === 'qr') {
    // A real rendered QR code (Batch 22, via qrLayerRenderer.js) —
    // sample text only. The real per-guest signed payload is generated
    // server-side at export (Batch 28), never in the editor.
    const { renderQrImage } = await import('./qrLayerRenderer');
    // Render at the layer's final panel dimensions. A QR is inherently square:
    // scaling a 512px square independently to a tall panel turns its modules
    // into rectangles. The renderer reserves the extra height for labels.
    const qrImg = await renderQrImage({ ...layer, panelWidth: layer.width, panelHeight: layer.height });
    qrImg.set({ scaleX: 1, scaleY: 1 });
    applyCommon(qrImg, layer);
    qrImg.set('data', { ...qrImg.get('data'), ...clonePlain(layer), isQr: true });
    return qrImg;
  }

  return null;
}

/**
 * Loads a template document into a live Fabric canvas. One bad layer (a
 * missing/404 asset, a transient network error) must not take down the
 * whole document — previously a single failed layerToFabric() call threw
 * and aborted the entire for-loop, so the canvas ended up with ZERO layers
 * even when the other 10 were perfectly fine, and looked identical to
 * "this template is empty." Each layer now fails in isolation.
 */
export async function loadDocument(canvas, document, { resolveAssetUrl }) {
  canvas.clear();
  canvas.setDimensions({ width: document.width, height: document.height });
  canvas.backgroundColor = document.background || '#FFFFFF';
  const failures = [];
  // Resolve top-level layers concurrently, then add them in original order.
  // This preserves Photoshop stacking while preventing a 30-layer PSD from
  // waiting for 30 network/image decodes one after another.
  const converted = await Promise.all((document.layers || []).map(async (layer) => {
    try {
      const obj = await layerToFabric(layer, { resolveAssetUrl });
      return { layer, obj };
    } catch (err) {
      failures.push({ layer, err });
      console.error(`Layer "${layer.name || layer.id}" failed to load, skipping:`, err);
      return { layer, obj: null };
    }
  }));
  for (const { obj } of converted) {
    // Keep PSD folders as real Fabric groups. The Array branch remains for
    // compatibility with older custom layer adapters, but PSD groups use a
    // single nested object and therefore remain visible in Layers.
    if (Array.isArray(obj)) canvas.add(...obj);
    else if (obj) canvas.add(obj);
  }
  applyAdjustmentLayers(canvas);
  canvas.renderAll();
  return { failures };
}

function fabricToLayer(obj) {
  const data = obj.get('data') || {};
  const preserved = clonePlain(data.sourceLayer || {});
  const baseStyle = data.layerEffectBase || {};
  delete preserved.children;
  const explicitEffects = normalizeLayerEffects(data.layerEffects || []);
  const preservedEffects = explicitEffects.length ? explicitEffects : (preserved.effects || []).filter((effect) => !['dropShadow', 'outerGlow'].includes(effect?.type));
  if (!explicitEffects.length && obj.shadow) {
    preservedEffects.push({
      type: data.outerGlow ? 'outerGlow' : 'dropShadow',
      color: obj.shadow.color || 'rgba(0,0,0,0.5)',
      blur: obj.shadow.blur || 0,
      offsetX: obj.shadow.offsetX || 0,
      offsetY: obj.shadow.offsetY || 0,
      opacity: 1,
      blendMode: 'normal',
    });
  }
  const base = {
    ...preserved,
    id: data.layerId || `layer_${Math.random().toString(36).slice(2, 10)}`,
    name: data.name || obj.type,
    // QR layers are redrawn when their style changes. Use the explicit
    // authored position captured by the Studio redraw path when available;
    // otherwise use Fabric's current top-left coordinates. This prevents a
    // redraw-induced origin change from silently publishing the old QR
    // position.
    x: Math.round(data.isQr && Number.isFinite(Number(data.authoredLeft)) ? Number(data.authoredLeft) : Number(obj.left) || 0),
    y: Math.round(data.isQr && Number.isFinite(Number(data.authoredTop)) ? Number(data.authoredTop) : Number(obj.top) || 0),
    width: Math.round(obj.getScaledWidth()),
    height: Math.round(obj.getScaledHeight()),
    rotation: obj.angle || 0,
    skewX: obj.skewX || 0,
    skewY: obj.skewY || 0,
    opacity: obj.opacity ?? 1,
    visible: obj.visible !== false,
    locked: !!data.locked,
    blendMode: Object.keys(BLEND_MODE_TO_COMPOSITE).find((k) => BLEND_MODE_TO_COMPOSITE[k] === obj.globalCompositeOperation) || 'normal',
    binding: data.binding || null,
    clipMaskSourceLayerId: data.clipMaskSourceLayerId || null,
    smartObject: !!data.smartObject,
    smartObjectSource: clonePlain(data.smartObjectSource || preserved.smartObjectSource || null),
    smartObjectDocument: clonePlain(data.smartObjectDocument || preserved.smartObjectDocument || null),
    effects: preservedEffects,
    positionOrigin: data.positionOrigin || preserved.positionOrigin || 'top-left',
  };

  if (data.isAdjustmentLayer) {
    return { ...base, type: 'adjustment', adjustmentKind: data.adjustmentKind || 'custom', adjustments: clonePlain(data.adjustmentValues || {}) };
  }

  if (obj.type === 'textbox' || obj.type === 'text' || obj.type === 'i-text') {
    return {
      ...base, type: 'text', text: obj.text,
      textMode: obj.type === 'textbox' ? 'box' : 'point',
      fontFamily: obj.fontFamily, fontSize: obj.fontSize, fontWeight: obj.fontWeight,
      fontStyle: obj.fontStyle, fill: serializeFill(baseStyle.fill ?? obj.fill), align: obj.textAlign,
      stroke: baseStyle.stroke ?? obj.stroke ?? null, strokeWidth: baseStyle.strokeWidth ?? obj.strokeWidth ?? 0,
      underline: !!obj.underline, linethrough: !!obj.linethrough,
      lineHeight: obj.lineHeight, letterSpacing: (obj.charSpacing || 0) / 10, charStyles: extractCharStyles(obj),
      textWarp: clonePlain(data.textWarp || preserved.textWarp || null),
      textResizeMode: data.textResizeMode || preserved.textResizeMode || (obj.type === 'textbox' ? 'frame' : 'content'),
      textFitMode: data.textFitMode || preserved.textFitMode || 'wrap',
      textLayoutVersion: data.legacyPsdTextNaturalLayout ? 2 : preserved.textLayoutVersion,
    };
  }
  if (obj.type === 'image') {
    const imgData = obj.get('data') || {};
    if (imgData.isQr) {
      const { layerId, name, isQr, locked, binding, sourceLayer, ...qrStyle } = imgData;
      return {
        ...base,
        ...clonePlain(DEFAULT_QR_LAYER_STYLE),
        ...clonePlain(qrStyle),
        type: 'qr',
        bindingSource: 'guest_qr_payload',
        fg: imgData.fg ?? DEFAULT_QR_LAYER_STYLE.fg,
        bg: imgData.bg ?? DEFAULT_QR_LAYER_STYLE.bg,
        errorCorrection: imgData.errorCorrection ?? DEFAULT_QR_LAYER_STYLE.errorCorrection ?? 'M',
      };
    }
    const sourceWidth = imgData.sourceWidth || obj.getElement?.()?.naturalWidth || obj.width || 1;
    const sourceHeight = imgData.sourceHeight || obj.getElement?.()?.naturalHeight || obj.height || 1;
    return {
      ...base,
      type: 'image',
      assetId: imgData.assetId || null,
      localAssetId: imgData.localAssetId || null,
      originalAssetId: imgData.originalAssetId || preserved.originalAssetId || null,
      originalLocalAssetId: imgData.originalLocalAssetId || preserved.originalLocalAssetId || null,
      liveCanvasCloudAssetId: imgData.liveCanvasCloudAssetId || preserved.liveCanvasCloudAssetId || null,
      fit: preserved.fit || 'fill',
      cropRect: {
        x: (obj.cropX || 0) / sourceWidth,
        y: (obj.cropY || 0) / sourceHeight,
        w: (obj.width || sourceWidth) / sourceWidth,
        h: (obj.height || sourceHeight) / sourceHeight,
      },
      mask: (imgData.maskAssetId || imgData.localMaskAssetId)
        ? { assetId: imgData.maskAssetId || null, localAssetId: imgData.localMaskAssetId || null }
        : (preserved.mask || null),
      adjustments: clonePlain(imgData.adjustments || {}),
      galleryFilters: clonePlain(imgData.galleryFilters || {}),
    };
  }
  if (obj.type === 'rect') {
    return { ...base, type: 'rect', fill: serializeFill(baseStyle.fill ?? obj.fill), stroke: baseStyle.stroke ?? obj.stroke, strokeWidth: baseStyle.strokeWidth ?? obj.strokeWidth, strokeDashArray: obj.strokeDashArray, rx: obj.rx, ry: obj.ry };
  }
  if (obj.type === 'ellipse') {
    return { ...base, type: 'ellipse', fill: serializeFill(baseStyle.fill ?? obj.fill), stroke: baseStyle.stroke ?? obj.stroke, strokeWidth: baseStyle.strokeWidth ?? obj.strokeWidth };
  }
  if (obj.type === 'path') {
    return { ...base, type: 'path', fill: serializeFill(baseStyle.fill ?? obj.fill), stroke: baseStyle.stroke ?? obj.stroke, strokeWidth: baseStyle.strokeWidth ?? obj.strokeWidth, pathData: obj.path?.map((p) => p.join(' ')).join(' ') };
  }
  if (obj.type === 'group') {
    return {
      ...base,
      type: 'group',
      coordinateSpace: 'local',
      x: Math.round(obj.left),
      y: Math.round(obj.top),
      width: Math.round(obj.width || 0),
      height: Math.round(obj.height || 0),
      scaleX: obj.scaleX ?? 1,
      scaleY: obj.scaleY ?? 1,
      children: obj.getObjects().map((child) => {
        const childLayer = fabricToLayer(child);
        if (!childLayer) return null;
        // Fabric stores group children around the group's centre. Convert
        // that internal plane back to the schema's top-left-local plane.
        // Bounding rectangles are wrong for rotated children and caused
        // compounding drift on every save/reload cycle.
        childLayer.x = Math.round((child.left || 0) + (obj.width || 0) / 2);
        childLayer.y = Math.round((child.top || 0) + (obj.height || 0) / 2);
        return childLayer;
      }).filter(Boolean),
    };
  }
  return null;
}

/** Serializes the live canvas back into a template document. */
// Walks the just-serialized layer tree (including group children and
// per-character overrides) to find every font actually in use — replaces
// blindly carrying forward whatever fontFamilies happened to exist at
// import time, which never updated as fonts were added/changed and so
// under-reported what a reopened document needed preloaded.
function collectFontFamilies(layers, out = new Set()) {
  for (const l of layers || []) {
    if (l.type === 'text' && l.fontFamily) out.add(l.fontFamily);
    for (const run of l.charStyles || []) {
      if (run.fontFamily) out.add(run.fontFamily);
    }
    if (l.children) collectFontFamilies(l.children, out);
  }
  return out;
}

export function serializeDocument(canvas, { previousDocument }) {
  // IMPORTANT: width/height here MUST be the document's own logical design
  // resolution, never canvas.width/canvas.height — those are the Fabric
  // <canvas> element's current on-screen PIXEL size, which changes with
  // every zoom level via applyZoom()'s setDimensions() call. Reading them
  // here previously baked the current zoom into the saved document on
  // every autosave — each cycle shrunk (or otherwise corrupted) the
  // document further, since Fabric renders shapes using the ORIGINAL
  // (now-mismatched) coordinates against the new, wrong canvas size. That
  // compounding corruption is why previously-edited templates opened to a
  // blank canvas — their layers were still positioned for the true design
  // resolution but the canvas had shrunk to a fraction of it.
  const layers = canvas.getObjects()
    .filter((object) => !object.excludeFromExport && !object.get('data')?.selectionOverlay && !object.get('data')?.pathEditorControl)
    .map(fabricToLayer).filter(Boolean);
  return {
    ...(clonePlain(previousDocument) || {}),
    version: Math.max(2, previousDocument?.version || 1),
    coordinateSpace: 'local-groups',
    width: previousDocument?.width ?? canvas.width,
    height: previousDocument?.height ?? canvas.height,
    background: canvas.backgroundColor || '#FFFFFF',
    fontFamilies: [...collectFontFamilies(layers)],
    layers,
  };
}

function applyAdjustmentStack(objects) {
  for (let index = 0; index < objects.length; index += 1) {
    const obj = objects[index];
    if (obj.type === 'group') applyAdjustmentStack(obj.getObjects());
    if (obj.type !== 'image' || obj.get('data')?.isQr) continue;
    const inherited = {};
    for (let cursor = index + 1; cursor < objects.length; cursor += 1) {
      const candidate = objects[cursor];
      const data = candidate.get('data') || {};
      if (data.isAdjustmentLayer && candidate.visible !== false) Object.assign(inherited, data.adjustmentValues || {});
    }
    obj.set('data', { ...(obj.get('data') || {}), inheritedAdjustments: inherited });
    rebuildFilterStack(obj);
  }
}

export function applyAdjustmentLayers(canvas) {
  if (!canvas) return;
  applyAdjustmentStack(canvas.getObjects());
  canvas.requestRenderAll();
}

/**
 * Complex PSD text is imported as exact pixels when its font/effects cannot
 * be reproduced faithfully. This explicit conversion restores the preserved
 * text metadata only when the editor chooses editability over pixel fidelity.
 */
export async function restoreConvertedText(canvas, imageObject) {
  if (!canvas || imageObject?.type !== 'image') return null;
  const data = imageObject.get('data') || {};
  const converted = data.sourceLayer?.convertedFromText;
  if (!converted) return null;
  const restoredLayer = {
    ...clonePlain(converted),
    id: data.layerId,
    name: data.name || converted.name,
    x: imageObject.left,
    y: imageObject.top,
    width: imageObject.getScaledWidth(),
    height: imageObject.getScaledHeight(),
    rotation: imageObject.angle || 0,
    opacity: imageObject.opacity ?? 1,
    visible: imageObject.visible !== false,
    locked: !!data.locked,
  };
  const textObject = await layerToFabric(restoredLayer, { resolveAssetUrl: async () => null });
  if (!textObject) return null;
  const parent = imageObject.group;
  if (parent) {
    const index = parent.getObjects().indexOf(imageObject);
    parent.remove(imageObject);
    parent.insertAt(Math.max(0, index), textObject);
    parent.setCoords();
  } else {
    const index = canvas.getObjects().indexOf(imageObject);
    canvas.remove(imageObject);
    canvas.insertAt(Math.max(0, index), textObject);
  }
  canvas.setActiveObject(textObject);
  canvas.requestRenderAll();
  canvas.fire('object:modified', { target: textObject });
  return textObject;
}

export { BLEND_MODE_TO_COMPOSITE };

// ── Batch 7 — align & distribute ───────────────────────────────────────
// Aligns each of `objects` against `bounds` ({left, top, width, height}) —
// pass the canvas's own dimensions to align to the page, or a computed
// bounding box of the current multi-selection to align objects to each
// other. Every mode is a pure `set()`, so it composes with history
// (batch 8) for free — each call is one undoable step.
export function alignObjects(objects, bounds, mode) {
  for (const obj of objects) {
    const w = obj.getScaledWidth();
    const h = obj.getScaledHeight();
    switch (mode) {
      case 'left': obj.set('left', bounds.left); break;
      case 'center-h': obj.set('left', bounds.left + (bounds.width - w) / 2); break;
      case 'right': obj.set('left', bounds.left + bounds.width - w); break;
      case 'top': obj.set('top', bounds.top); break;
      case 'middle-v': obj.set('top', bounds.top + (bounds.height - h) / 2); break;
      case 'bottom': obj.set('top', bounds.top + bounds.height - h); break;
    }
    obj.setCoords();
  }
}

/** Evenly spaces 3+ objects along an axis, keeping the outermost two fixed. */
export function distributeObjects(objects, axis) {
  if (objects.length < 3) return;
  const sorted = [...objects].sort((a, b) => (axis === 'horizontal' ? a.left - b.left : a.top - b.top));
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const span = axis === 'horizontal'
    ? (last.left - (first.left + first.getScaledWidth()))
    : (last.top - (first.top + first.getScaledHeight()));
  const totalMiddleSize = sorted.slice(1, -1).reduce((sum, o) => sum + (axis === 'horizontal' ? o.getScaledWidth() : o.getScaledHeight()), 0);
  const gap = (span - totalMiddleSize) / (sorted.length - 1);

  let cursor = axis === 'horizontal' ? first.left + first.getScaledWidth() + gap : first.top + first.getScaledHeight() + gap;
  for (let i = 1; i < sorted.length - 1; i++) {
    const obj = sorted[i];
    obj.set(axis === 'horizontal' ? 'left' : 'top', cursor);
    obj.setCoords();
    cursor += (axis === 'horizontal' ? obj.getScaledWidth() : obj.getScaledHeight()) + gap;
  }
}

// ── Batch 6 — layer-order & lock/visibility helpers ────────────────────
// Thin wrappers around Fabric's own stacking API, named to match the
// layers-panel actions rather than Fabric's internal vocabulary, and
// paired with setCoords()/requestRenderAll() so callers don't have to
// remember to do it themselves.
// Photoshop's "Rasterize Layer" — flattens any object (shape, text, group)
// into a plain pixel image at its current appearance, in place, same
// z-order. Necessary before the eraser can touch it: a Rect or Textbox has
// no pixels to punch holes in, only an image layer's backing <canvas> does
// (see retouchTools.js's eraseAt / ensureLiveCanvas).
export async function rasterizeObject(canvas, obj) {
  const parent = obj.group?.type === 'group' ? obj.group : null;
  const angle = obj.angle || 0;
  const left = obj.left;
  const top = obj.top;
  const opacity = obj.opacity ?? 1;
  const visible = obj.visible !== false;
  const data = obj.get('data') || {};

  // Rasterize un-rotated so the resulting PNG is a plain axis-aligned
  // rectangle — the angle is re-applied to the new image object after,
  // which looks identical since rotating a bitmap after the fact is
  // visually the same as rendering it pre-rotated.
  obj.set('angle', 0);
  obj.setCoords();
  const dataUrl = obj.toDataURL({ format: 'png' });
  const w = obj.getScaledWidth();
  const h = obj.getScaledHeight();
  obj.set('angle', angle); // restore in case rasterize is ever cancelled before the swap below

  const img = await fabric.FabricImage.fromURL(dataUrl);
  img.set({
    left, top, angle, opacity, visible,
    originX: 'left', originY: 'top',
    scaleX: w / img.width, scaleY: h / img.height,
  });
  img.set('data', { ...data, name: data.name ? `${data.name} (rasterized)` : 'Rasterized layer', liveCanvas: true, liveCanvasDirty: true });

  if (parent) {
    const index = parent.getObjects().indexOf(obj);
    // The replacement starts in the source's local group plane. Send it
    // to canvas space before the group's remove/add layout cycle; Fabric
    // then converts it back without changing its visible position.
    fabric.util.sendObjectToPlane(img, parent.calcTransformMatrix(), undefined);
    parent.remove(obj);
    parent.insertAt(Math.max(0, index), img);
    parent.dirty = true;
    parent.setCoords();
    canvas.discardActiveObject();
  } else {
    const index = canvas.getObjects().indexOf(obj);
    canvas.remove(obj);
    canvas.insertAt(Math.max(0, index), img);
    canvas.setActiveObject(img);
  }
  canvas.requestRenderAll();
  return img;
}

export function bringForward(canvas, obj) { canvas.bringObjectForward(obj); canvas.requestRenderAll(); }
export function sendBackward(canvas, obj) { canvas.sendObjectBackwards(obj); canvas.requestRenderAll(); }
export function bringToFront(canvas, obj) { canvas.bringObjectToFront(obj); canvas.requestRenderAll(); }
export function sendToBack(canvas, obj) { canvas.sendObjectToBack(obj); canvas.requestRenderAll(); }

export function setLayerLocked(obj, locked) {
  obj.set({ selectable: !locked, evented: !locked, lockMovementX: locked, lockMovementY: locked, lockScalingX: locked, lockScalingY: locked, lockRotation: locked });
  obj.set('data', { ...(obj.get('data') || {}), locked });
}

export function setLayerVisible(canvas, obj, visible) {
  obj.set('visible', visible);
  canvas.requestRenderAll();
}

// ── Batch 14 — layer styles (drop shadow) ──────────────────────────────
// Fabric objects carry exactly ONE native `shadow` property — real
// multi-effect stacking (a drop shadow AND a glow on the same layer
// simultaneously) needs custom compositing (rendering N tinted duplicates
// behind the object) that isn't built yet. Documented limitation, not a
// silent gap: this batch delivers a fully working single drop-shadow
// effect per layer, which covers the large majority of card-design needs
// (text shadows, card-edge shadows) on its own.
export function setDropShadow(canvas, obj, { color = '#000000', blur = 10, offsetX = 4, offsetY = 4, opacity = 0.6 } = {}) {
  const rgba = hexToRgba(color, opacity);
  obj.set('shadow', new fabric.Shadow({ color: rgba, blur, offsetX, offsetY }));
  canvas.requestRenderAll();
  canvas.fire('object:modified', { target: obj });
}
export function clearDropShadow(canvas, obj) {
  obj.set('shadow', null);
  canvas.requestRenderAll();
  canvas.fire('object:modified', { target: obj });
}
function hexToRgba(hex, alpha) {
  const h = hex.replace('#', '');
  const r = parseInt(h.substring(0, 2), 16);
  const g = parseInt(h.substring(2, 4), 16);
  const b = parseInt(h.substring(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

// ── Batch 15 — non-destructive adjustment filters (image layers) ──────
// Fabric ships a solid native filter set already — this wraps the four
// most commonly needed adjustments (brightness/contrast/saturation/hue)
// behind one function that rebuilds the object's whole filter stack from
// a plain values object every call, so the UI can just bind sliders
// directly without hand-managing filter array indices itself. Re-calling
// with updated values replaces rather than stacks — genuinely
// non-destructive since the original image pixels are never touched,
// only re-filtered from source on each call.
export function applyAdjustments(obj, { brightness = 0, contrast = 0, saturation = 0, hue = 0 } = {}) {
  if (obj.type !== 'image') return;
  const filters = [];
  if (brightness !== 0) filters.push(new fabric.filters.Brightness({ brightness }));
  if (contrast !== 0) filters.push(new fabric.filters.Contrast({ contrast }));
  if (saturation !== 0) filters.push(new fabric.filters.Saturation({ saturation }));
  if (hue !== 0) filters.push(new fabric.filters.HueRotation({ rotation: hue }));
  obj.filters = filters;
  obj.applyFilters();
  obj.set('data', { ...(obj.get('data') || {}), adjustments: { brightness, contrast, saturation, hue } });
}
