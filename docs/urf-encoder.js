/**
 * Apple URF ("UNIRAST") Raster Encoder & Multi-Source Band Renderer (GPL v3.0).
 * Compatible byte-for-byte with ESP32s3_N16R8-AirPrint (components/airprint/raster.c).
 *
 * Supports:
 *  - PDF documents via locally vendored pdfjs-dist
 *  - Raster images (JPEG, PNG, WebP, BMP, GIF)
 *  - Plain text notes (auto word-wrapped multi-page layout)
 */

const PT_PER_MM = 72 / 25.4;

export const PAPERS = {
  A4: { label: 'A4 (210 × 297 mm)', wMm: 210, hMm: 297 },
  A5: { label: 'A5 (148 × 210 mm)', wMm: 148, hMm: 210 },
  A6: { label: 'A6 (105 × 148 mm)', wMm: 105, hMm: 148 },
  Letter: { label: 'Letter (216 × 279 mm)', wMm: 215.9, hMm: 279.4 },
  Legal: { label: 'Legal (216 × 356 mm)', wMm: 215.9, hMm: 355.6 },
  B5: { label: 'B5 JIS (182 × 257 mm)', wMm: 182, hMm: 257 },
};

export function paperPoints(paperId) {
  const p = PAPERS[paperId] || PAPERS.A4;
  return { w: p.wMm * PT_PER_MM, h: p.hMm * PT_PER_MM };
}

export function paperPixels(paperId, dpi) {
  const pt = paperPoints(paperId);
  return {
    w: Math.round((pt.w * dpi) / 72),
    h: Math.round((pt.h * dpi) / 72),
  };
}

export function urfFileHeader(pageCount) {
  const h = new Uint8Array(12);
  h.set([0x55, 0x4e, 0x49, 0x52, 0x41, 0x53, 0x54, 0x00]); // "UNIRAST\0"
  new DataView(h.buffer).setUint32(8, pageCount, false);
  return h;
}

export function urfPageHeader({ width, height, dpi, gray = true }) {
  const h = new Uint8Array(32);
  const v = new DataView(h.buffer);
  h[0] = gray ? 8 : 24; // bits per pixel
  h[1] = gray ? 0 : 1;  // 0 = sGray, 1 = sRGB
  h[2] = 1;             // simplex
  h[3] = 4;             // normal print quality
  v.setUint32(12, width, false);
  v.setUint32(16, height, false);
  v.setUint32(20, dpi, false);
  return h;
}

const CHUNK_BYTES = 1 << 20;

export class UrfLineEncoder {
  constructor(width, gray = true) {
    this.width = width;
    this.gray = gray;
    this.cur = new Uint32Array(width);
    this.next = new Uint32Array(width);
    this.have = false;
    this.repeat = 0;
    this.buf = new Uint8Array(CHUNK_BYTES + 2048);
    this.pos = 0;
    this.chunks = [];
    this.white = gray ? 0xff : 0xffffff;
    this.lines = 0;
    this.bytes = 0;
  }

  addRows(rgba, rows) {
    const w = this.width;
    // Fast 32-bit view: checks pure-white rows (0xFFFFFFFF on little-endian) in nanoseconds
    const px32 = new Uint32Array(rgba.buffer, rgba.byteOffset, rows * w);
    const white = this.white;
    for (let y = 0; y < rows; y++) {
      const row = this.next;
      const base = y * w;
      if (this.gray) {
        let allWhite = true;
        for (let x = 0; x < w; x++) {
          const v = px32[base + x];
          if (v === 0xffffffff) {
            row[x] = 0xff;
          } else {
            allWhite = false;
            row[x] = (77 * (v & 0xff) + 150 * ((v >>> 8) & 0xff) + 29 * ((v >>> 16) & 0xff)) >>> 8;
          }
        }
        if (allWhite && this.have && this.repeat < 255 && this._curAllWhite) {
          this.lines++;
          this.repeat++;
          continue;
        }
        this._nextAllWhite = allWhite;
      } else {
        this._nextAllWhite = false;
        for (let x = 0; x < w; x++) {
          row[x] = px32[base + x] & 0xffffff;
        }
      }
      this._pushLine();
    }
  }

  addWhite(rows) {
    for (let y = 0; y < rows; y++) {
      if (this.have && this.repeat < 255 && this._curAllWhite) {
        this.lines++;
        this.repeat++;
        continue;
      }
      this.next.fill(this.white);
      this._nextAllWhite = true;
      this._pushLine();
    }
  }

  _pushLine() {
    this.lines++;
    if (this.have && this.repeat < 255 && ((this._curAllWhite && this._nextAllWhite) || linesEqual(this.cur, this.next))) {
      this.repeat++;
      return;
    }
    if (this.have) this._emit();
    const tmp = this.cur;
    this.cur = this.next;
    this.next = tmp;
    this._curAllWhite = Boolean(this._nextAllWhite);
    this.have = true;
    this.repeat = 0;
  }

  take() {
    const out = this.chunks;
    this.chunks = [];
    return out;
  }

  finish() {
    if (this.have) this._emit();
    this.have = false;
    this._flush();
    const out = this.chunks;
    this.chunks = [];
    return out;
  }

  _flush() {
    if (this.pos > 0) {
      this.chunks.push(this.buf.slice(0, this.pos));
      this.bytes += this.pos;
      this.pos = 0;
    }
  }

  _emit() {
    const line = this.cur;
    const w = this.width;
    const white = this.white;
    const gray = this.gray;
    const worst = 2 + Math.ceil(w / 128) + w * (gray ? 1 : 3);
    if (this.pos + worst > this.buf.length) {
      this._flush();
      if (worst > this.buf.length) this.buf = new Uint8Array(worst + 1024);
    }
    const b = this.buf;
    let p = this.pos;
    b[p++] = this.repeat;

    let last = w - 1;
    while (last >= 0 && line[last] === white) last--;

    let i = 0;
    while (i <= last) {
      const v = line[i];
      let j = i + 1;
      while (j <= last && j - i < 128 && line[j] === v) j++;
      if (j - i >= 2) {
        b[p++] = j - i - 1;
        if (gray) {
          b[p++] = v;
        } else {
          b[p++] = v & 0xff;
          b[p++] = (v >>> 8) & 0xff;
          b[p++] = (v >>> 16) & 0xff;
        }
        i = j;
        continue;
      }
      j = i + 1;
      while (j <= last && j - i < 128 && !(j < last && line[j] === line[j + 1])) j++;
      const n = j - i;
      b[p++] = n === 1 ? 0 : 257 - n;
      for (let k = i; k < j; k++) {
        const u = line[k];
        if (gray) {
          b[p++] = u;
        } else {
          b[p++] = u & 0xff;
          b[p++] = (u >>> 8) & 0xff;
          b[p++] = (u >>> 16) & 0xff;
        }
      }
      i = j;
    }
    if (last < w - 1) b[p++] = 128; // rest of line is white
    this.pos = p;
    if (this.pos >= CHUNK_BYTES) this._flush();
  }
}

function linesEqual(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function buildToneLut(darkness = 0, contrast = 0) {
  if (!darkness && !contrast) return null;
  const lut = new Uint8Array(256);
  const cFactor = contrast >= 0 ? 1 + contrast / 50 : 1 / (1 - contrast / 50);
  const shift = -darkness * 1.4;
  for (let i = 0; i < 256; i++) {
    let v = (i - 128) * cFactor + 128 + shift;
    if (v < 0) v = 0;
    else if (v > 255) v = 255;
    lut[i] = Math.round(v);
  }
  return lut;
}

function applyTone(rgba, lut) {
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = lut[rgba[i]];
    rgba[i + 1] = lut[rgba[i + 1]];
    rgba[i + 2] = lut[rgba[i + 2]];
  }
}

export function parsePageSelection(spec, totalPages, mode = 'all') {
  const all = Array.from({ length: totalPages }, (_, i) => i);
  if (mode === 'odd') return all.filter((i) => i % 2 === 0);
  if (mode === 'even') return all.filter((i) => i % 2 === 1);
  if (mode !== 'custom' || !spec || !spec.trim()) return all;

  const out = [];
  const seen = new Set();
  for (const part of spec.split(',')) {
    const t = part.trim();
    if (!t) continue;
    const m = t.match(/^(\d+)\s*-\s*(\d+)$/);
    if (m) {
      let a = Math.max(1, parseInt(m[1], 10));
      let b = Math.min(totalPages, parseInt(m[2], 10));
      const step = a <= b ? 1 : -1;
      for (let p = a; step > 0 ? p <= b : p >= b; p += step) {
        if (!seen.has(p - 1)) {
          seen.add(p - 1);
          out.push(p - 1);
        }
      }
    } else if (/^\d+$/.test(t)) {
      const p = parseInt(t, 10);
      if (p >= 1 && p <= totalPages && !seen.has(p - 1)) {
        seen.add(p - 1);
        out.push(p - 1);
      }
    }
  }
  return out.length ? out : all;
}

// ---------------------------------------------------------------------------
// Document Sources (PDF, Image, Text)

let pdfjsLibPromise = null;
async function getPdfJs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import('./vendor/pdf.min.mjs').then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.mjs', import.meta.url).href;
      return lib;
    });
  }
  return pdfjsLibPromise;
}

export async function loadFileSource(file) {
  const name = file.name || 'document';
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(name);
  if (isPdf) {
    const pdfjs = await getPdfJs();
    const buf = await file.arrayBuffer();
    const doc = await pdfjs.getDocument({ data: new Uint8Array(buf) }).promise;
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const vp = page.getViewport({ scale: 1 });
      pages.push({ w: vp.width, h: vp.height });
      page.cleanup();
    }
    return {
      kind: 'pdf',
      name,
      pages,
      async draw(ctx, pageIdx, rotDeg, scale, x, y) {
        const page = await doc.getPage(pageIdx + 1);
        const vp = page.getViewport({ scale, rotation: rotDeg });
        ctx.save();
        ctx.translate(x, y);
        await page.render({ canvasContext: ctx, viewport: vp, intent: 'print' }).promise;
        ctx.restore();
        page.cleanup();
      },
      destroy() {
        doc.destroy();
      },
    };
  }

  // Raster image (JPG, PNG, WebP, BMP, GIF)
  const url = URL.createObjectURL(file);
  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Không đọc được file ảnh: ' + name));
    el.src = url;
  });
  // Treat natural pixel size at 150 DPI equivalent for "actual" sizing
  const wPt = (img.naturalWidth * 72) / 150;
  const hPt = (img.naturalHeight * 72) / 150;
  return {
    kind: 'image',
    name,
    pages: [{ w: wPt, h: hPt }],
    async draw(ctx, _pageIdx, rotDeg, scale, x, y) {
      ctx.save();
      const dw = wPt * scale;
      const dh = hPt * scale;
      if (rotDeg === 90) {
        ctx.translate(x + dh, y);
        ctx.rotate(Math.PI / 2);
      } else {
        ctx.translate(x, y);
      }
      ctx.drawImage(img, 0, 0, dw, dh);
      ctx.restore();
    },
    destroy() {
      URL.revokeObjectURL(url);
    },
  };
}

export function createTextSource(title, text, paperId = 'A4', fontSizePt = 12) {
  const pt = paperPoints(paperId);
  const marginPt = 16 * PT_PER_MM;
  const maxW = pt.w - marginPt * 2;
  const maxH = pt.h - marginPt * 2;
  const lineH = fontSizePt * 1.48;

  // Measure lines using an offscreen canvas at 1pt = 1px
  const measureCanvas = document.createElement('canvas');
  const mctx = measureCanvas.getContext('2d');
  mctx.font = `${fontSizePt}px "DejaVu Sans", "Liberation Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;

  const lines = [];
  if (title && title.trim()) {
    lines.push({ text: title.trim(), bold: true });
    lines.push({ text: '', bold: false });
  }

  for (const rawPara of (text || '').replace(/\r\n/g, '\n').split('\n')) {
    if (!rawPara) {
      lines.push({ text: '', bold: false });
      continue;
    }
    const words = rawPara.split(/(\s+)/);
    let cur = '';
    for (const w of words) {
      const test = cur + w;
      if (mctx.measureText(test).width > maxW && cur.trim()) {
        lines.push({ text: cur.trimEnd(), bold: false });
        cur = w.trimStart();
      } else {
        cur = test;
      }
    }
    if (cur) lines.push({ text: cur, bold: false });
  }

  const linesPerPage = Math.max(1, Math.floor(maxH / lineH));
  const pagedLines = [];
  for (let i = 0; i < lines.length; i += linesPerPage) {
    pagedLines.push(lines.slice(i, i + linesPerPage));
  }
  if (!pagedLines.length) pagedLines.push([{ text: '(Trống)', bold: false }]);

  return {
    kind: 'text',
    name: (title && title.trim() ? title.trim() : 'Ghi chú in từ xa') + '.txt',
    pages: pagedLines.map(() => ({ w: pt.w, h: pt.h })),
    async draw(ctx, pageIdx, rotDeg, scale, x, y) {
      ctx.save();
      if (rotDeg === 90) {
        ctx.translate(x + pt.h * scale, y);
        ctx.rotate(Math.PI / 2);
      } else {
        ctx.translate(x, y);
      }
      ctx.scale(scale, scale);
      ctx.fillStyle = '#000000';
      ctx.textBaseline = 'top';
      let cy = marginPt;
      for (const ln of pagedLines[pageIdx]) {
        if (ln.bold) {
          ctx.font = `700 ${fontSizePt + 3}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
          ctx.fillText(ln.text, marginPt, cy);
          cy += lineH * 1.25;
        } else {
          ctx.font = `400 ${fontSizePt}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
          if (ln.text) ctx.fillText(ln.text, marginPt, cy);
          cy += lineH;
        }
      }
      ctx.restore();
    },
    destroy() {},
  };
}

function printableBox(paperId, marginMode) {
  const pt = paperPoints(paperId);
  const mm = marginMode === 'none' ? 0 : marginMode === 'narrow' ? 5 : 10;
  const m = mm * PT_PER_MM;
  return { x: m, y: m, w: pt.w - 2 * m, h: pt.h - 2 * m };
}

function computePlacement(srcW, srcH, box, fit, orientation) {
  let rot = 0;
  if (orientation === 'landscape') {
    rot = 90;
  } else if (orientation === 'auto') {
    const srcLand = srcW > srcH * 1.05;
    const boxLand = box.w > box.h * 1.05;
    if (srcLand !== boxLand) rot = 90;
  }
  const effW = rot === 90 ? srcH : srcW;
  const effH = rot === 90 ? srcW : srcH;
  let scale = 1;
  if (fit === 'fit') {
    scale = Math.min(box.w / effW, box.h / effH);
  } else if (fit === 'fill') {
    scale = Math.max(box.w / effW, box.h / effH);
  } else {
    scale = 1;
  }
  const dw = effW * scale;
  const dh = effH * scale;
  return {
    rot,
    scale,
    x: box.x + (box.w - dw) / 2,
    y: box.y + (box.h - dh) / 2,
    w: dw,
    h: dh,
  };
}

function nupSlot(slot, nup, area, gapPt) {
  if (nup === 2) {
    const h = (area.h - gapPt) / 2;
    return { x: area.x, y: area.y + slot * (h + gapPt), w: area.w, h };
  }
  if (nup === 4) {
    const w = (area.w - gapPt) / 2;
    const h = (area.h - gapPt) / 2;
    const col = slot % 2;
    const row = Math.floor(slot / 2);
    return { x: area.x + col * (w + gapPt), y: area.y + row * (h + gapPt), w, h };
  }
  return area;
}

export async function renderPreviewCanvas(source, pageIndex, canvas, opts) {
  const pt = paperPoints(opts.paper || 'A4');
  const previewW = 420;
  const previewH = Math.round((previewW * pt.h) / pt.w);
  canvas.width = previewW;
  canvas.height = previewH;
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, previewW, previewH);

  const k = previewW / pt.w;
  const area = printableBox(opts.paper || 'A4', opts.marginMode || 'normal');
  const ps = source.pages[pageIndex];
  if (!ps) return;
  const pl = computePlacement(ps.w, ps.h, area, opts.fit || 'fit', opts.orientation || 'auto');

  ctx.save();
  ctx.beginPath();
  ctx.rect(area.x * k, area.y * k, area.w * k, area.h * k);
  ctx.clip();
  await source.draw(ctx, pageIndex, pl.rot, pl.scale * k, pl.x * k, pl.y * k);
  ctx.restore();

  // Apply grayscale + tone preview so user sees exact Canon LBP 2900 laser output
  const img = ctx.getImageData(0, 0, previewW, previewH);
  const lut = buildToneLut(opts.darkness || 0, opts.contrast || 0);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    let r = d[i], g = d[i + 1], b = d[i + 2];
    if (lut) {
      r = lut[r]; g = lut[g]; b = lut[b];
    }
    const y = (77 * r + 150 * g + 29 * b) >>> 8;
    d[i] = d[i + 1] = d[i + 2] = y;
  }
  ctx.putImageData(img, 0, 0);
}

/**
 * Renders selected pages of a source into an Apple URF Blob ready for ESP32-S3 Canon LBP2900.
 */
export async function renderSourceToUrf(source, opts, onProgress) {
  const paper = opts.paper || 'A4';
  const dpi = Number(opts.dpi) === 300 ? 300 : 600;
  const copies = Math.max(1, Math.min(20, Number(opts.copies) || 1));
  const nup = [1, 2, 4].includes(Number(opts.nup)) ? Number(opts.nup) : 1;
  const marginMode = opts.marginMode || 'normal';
  const fit = opts.fit || 'fit';
  const orientation = opts.orientation || 'auto';
  const pages = opts.pages && opts.pages.length ? opts.pages : source.pages.map((_, i) => i);

  const { w: W, h: H } = paperPixels(paper, dpi);
  const k = dpi / 72;
  const BAND_PIXELS = 2_400_000;
  const bandH = Math.max(32, Math.floor(BAND_PIXELS / W));

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = bandH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true, alpha: false });

  const pageHdr = urfPageHeader({ width: W, height: H, dpi, gray: true });
  const lut = buildToneLut(Number(opts.darkness) || 0, Number(opts.contrast) || 0);
  const area = printableBox(paper, marginMode);
  const gapPt = 4 * PT_PER_MM;

  const sheets = [];
  for (let i = 0; i < pages.length; i += nup) {
    sheets.push(pages.slice(i, i + nup));
  }

  const sheetBlobs = [];
  for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
    const sheetPages = sheets[sIdx];
    const placements = sheetPages.map((pIdx, slot) => {
      const ps = source.pages[pIdx];
      const box = nup > 1 ? nupSlot(slot, nup, area, gapPt) : area;
      const effFit = nup > 1 && fit === 'actual' ? 'fit' : fit;
      const pl = computePlacement(ps.w, ps.h, box, effFit, orientation);
      return { pIdx, box, pl };
    });

    const enc = new UrfLineEncoder(W, true);
    const parts = [pageHdr];
    let lastYield = performance.now();

    for (let y0 = 0; y0 < H; y0 += bandH) {
      const rows = Math.min(bandH, H - y0);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, W, rows);

      let touched = false;
      for (const { pIdx, box, pl } of placements) {
        const topPx = Math.min(pl.y, box.y) * k;
        const botPx = Math.max(pl.y + pl.h, box.y + box.h) * k;
        if (y0 + rows < topPx - 2 || y0 > botPx + 2) continue;
        touched = true;
        ctx.save();
        ctx.beginPath();
        ctx.rect(box.x * k, box.y * k - y0, box.w * k, box.h * k);
        ctx.clip();
        await source.draw(ctx, pIdx, pl.rot, pl.scale * k, pl.x * k, pl.y * k - y0);
        ctx.restore();
      }

      if (!touched) {
        enc.addWhite(rows);
      } else {
        const img = ctx.getImageData(0, 0, W, rows);
        if (lut) applyTone(img.data, lut);
        enc.addRows(img.data, rows);
      }
      for (const c of enc.take()) parts.push(c);
      if (onProgress) onProgress((sIdx + (y0 + rows) / H) / sheets.length, sIdx + 1, sheets.length);
      if (performance.now() - lastYield > 45) {
        lastYield = performance.now();
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    for (const c of enc.finish()) parts.push(c);
    sheetBlobs.push(new Blob(parts));
  }

  canvas.width = 1;
  canvas.height = 1;

  const totalSheets = sheetBlobs.length * copies;
  const allParts = [urfFileHeader(totalSheets)];
  for (let c = 0; c < copies; c++) {
    allParts.push(...sheetBlobs);
  }
  return {
    blob: new Blob(allParts, { type: 'image/urf' }),
    sheets: sheetBlobs.length,
    totalSheets,
  };
}
