/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 纯 Node 标准库的「长文本转图片」渲染器：零运行时依赖，不调用外部服务。
 *   - 自带 Noto Sans SC（GB2312 常用字子集，SIL OFL 1.1）TrueType 字体；
 *   - 解析 cmap / glyf / hmtx / loca，把二次贝塞尔轮廓展开成折线；
 *   - 扫描线抗锯齿光栅化 + 手写 PNG 编码（node:zlib 压缩）；
 *   - 自动换行（中文按字断行、英文按词断行），超高文本自动分页。
 * 只用于服务端出站回复渲染，不处理入站图片。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

export type TextImageOptions = {
  width?: number;
  padding?: number;
  fontSize?: number;
  lineHeight?: number;
  maxPageHeight?: number;
};

type RawPoint = { x: number; y: number; on: boolean };
type TableEntry = { offset: number; length: number };
type GlyphMetrics = { advance: number; contours: RawPoint[][] };

const DEFAULT_FONT_FILE = fileURLToPath(new URL("../assets/NotoSansSC-Medium-gb2312.ttf", import.meta.url));

function u16(b: Buffer, o: number): number { return b.readUInt16BE(o); }
function i16(b: Buffer, o: number): number { return b.readInt16BE(o); }
function u32(b: Buffer, o: number): number { return b.readUInt32BE(o); }
function i32(b: Buffer, o: number): number { return b.readInt32BE(o); }

function tagAt(b: Buffer, o: number): string {
  return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i];
    for (let j = 0; j < 8; j += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** RGB 像素数组（3 字节/像素，行序自上而下）编码为 PNG。 */
export function encodePngRgb(width: number, height: number, rgb: Uint8Array): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) throw Error("PNG 尺寸无效");
  if (rgb.length !== width * height * 3) throw Error("PNG 像素缓冲区长度不匹配");
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;
    raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * stride + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 6 })),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

class TrueTypeFont {
  readonly unitsPerEm: number;
  readonly ascender: number;
  readonly descender: number;
  readonly lineGap: number;
  readonly numGlyphs: number;
  readonly bytes: Buffer;
  readonly tables: Record<string, TableEntry>;
  readonly cmap: Map<number, number>;
  readonly #glyphCache = new Map<number, GlyphMetrics>();
  readonly #flatCache = new Map<number, number[][][]>();

  constructor(bytes: Buffer) {
    this.bytes = bytes;
    const sfnt = u32(bytes, 0);
    if (sfnt !== 0x00010000 && sfnt !== 0x74727565) throw Error("字体不是 TrueType 格式");
    const numTables = u16(bytes, 4);
    const tables: Record<string, TableEntry> = {};
    for (let i = 0; i < numTables; i += 1) {
      const at = 12 + i * 16;
      tables[tagAt(bytes, at)] = { offset: u32(bytes, at + 8), length: u32(bytes, at + 12) };
    }
    this.tables = tables;
    for (const needed of ["head", "hhea", "maxp", "hmtx", "cmap", "loca", "glyf"]) {
      if (!tables[needed]) throw Error("字体缺少表：" + needed);
    }
    const head = tables.head.offset;
    const hhea = tables.hhea.offset;
    const maxp = tables.maxp.offset;
    this.unitsPerEm = u16(bytes, head + 18) || 1000;
    this.ascender = i16(bytes, hhea + 4);
    this.descender = i16(bytes, hhea + 6);
    this.lineGap = i16(bytes, hhea + 8);
    this.#numberOfHMetrics = u16(bytes, hhea + 34);
    this.#indexToLocFormat = i16(bytes, head + 50);
    this.numGlyphs = u16(bytes, maxp + 4);
    this.cmap = this.#parseCmap();
  }

  #numberOfHMetrics = 0;
  #indexToLocFormat = 0;

  #parseCmap(): Map<number, number> {
    const b = this.bytes;
    const cmapBase = this.tables.cmap.offset;
    const count = u16(b, cmapBase + 2);
    const candidates: Array<{ offset: number; score: number }> = [];
    for (let i = 0; i < count; i += 1) {
      const at = cmapBase + 4 + i * 8;
      const platform = u16(b, at);
      const encoding = u16(b, at + 2);
      const offset = cmapBase + u32(b, at + 4);
      const format = u16(b, offset);
      let score = 0;
      if (format === 12 && platform === 3 && encoding === 10) score = 100;
      else if (format === 12) score = 80;
      else if (format === 4 && platform === 3 && encoding === 1) score = 70;
      else if (format === 4 && platform === 3 && encoding === 0) score = 60;
      else if (format === 4 && platform === 0) score = 50;
      if (score) candidates.push({ offset, score });
    }
    candidates.sort((a, c) => c.score - a.score);
    const map = new Map<number, number>();
    for (const candidate of candidates) {
      const { offset } = candidate;
      const format = u16(b, offset);
      if (format === 12) {
        const groups = u32(b, offset + 12);
        for (let g = 0; g < groups; g += 1) {
          const at = offset + 16 + g * 12;
          const start = u32(b, at);
          const end = u32(b, at + 4);
          const startGid = u32(b, at + 8);
          if (end < start || end - start > 0x20000) continue;
          for (let cp = start; cp <= end; cp += 1) map.set(cp, startGid + (cp - start));
        }
        return map;
      }
      if (format === 4) {
        const segCount = u16(b, offset + 6) / 2;
        const endCodes = offset + 14;
        const startCodes = endCodes + segCount * 2 + 2;
        const idDeltas = startCodes + segCount * 2;
        const idRangeOffsets = idDeltas + segCount * 2;
        for (let i = 0; i < segCount; i += 1) {
          const end = u16(b, endCodes + i * 2);
          const start = u16(b, startCodes + i * 2);
          const delta = i16(b, idDeltas + i * 2);
          const rangeOffsetPos = idRangeOffsets + i * 2;
          const rangeOffset = u16(b, rangeOffsetPos);
          if (start > end || start === 0xffff) continue;
          for (let cp = start; cp <= end && cp !== 0x10000; cp += 1) {
            let gid: number;
            if (rangeOffset === 0) {
              gid = (cp + delta) & 0xffff;
            } else {
              const gidPos = rangeOffsetPos + rangeOffset + (cp - start) * 2;
              if (gidPos + 2 > b.length) continue;
              gid = u16(b, gidPos);
              if (gid !== 0) gid = (gid + delta) & 0xffff;
            }
            if (gid) map.set(cp, gid);
          }
        }
        return map;
      }
    }
    throw Error("字体缺少可用的 Unicode cmap 子表");
  }

  advanceOf(gid: number): number {
    const b = this.bytes;
    const hmtx = this.tables.hmtx.offset;
    const index = Math.min(Math.max(0, gid), this.numGlyphs - 1);
    if (index < this.#numberOfHMetrics) return u16(b, hmtx + index * 4);
    return u16(b, hmtx + Math.max(0, this.#numberOfHMetrics - 1) * 4);
  }

  #glyphOffset(gid: number): { start: number; end: number } {
    const b = this.bytes;
    const loca = this.tables.loca.offset;
    const index = Math.min(Math.max(0, gid), this.numGlyphs);
    if (this.#indexToLocFormat === 0) {
      return { start: u16(b, loca + index * 2) * 2, end: u16(b, loca + index * 2 + 2) * 2 };
    }
    return { start: u32(b, loca + index * 4), end: u32(b, loca + index * 4 + 4) };
  }

  glyph(gid: number): GlyphMetrics {
    const cached = this.#glyphCache.get(gid);
    if (cached) return cached;
    const glyph = this.#readGlyph(gid, 0);
    this.#glyphCache.set(gid, glyph);
    return glyph;
  }

  #readGlyph(gid: number, depth: number): GlyphMetrics {
    const b = this.bytes;
    const advance = this.advanceOf(gid);
    if (depth > 8 || gid < 0 || gid >= this.numGlyphs) return { advance, contours: [] };
    const loc = this.#glyphOffset(gid);
    if (loc.end <= loc.start) return { advance, contours: [] };
    const base = this.tables.glyf.offset + loc.start;
    const contourCount = i16(b, base);
    if (contourCount >= 0) {
      const endPts: number[] = [];
      for (let i = 0; i < contourCount; i += 1) endPts.push(u16(b, base + 10 + i * 2));
      let pos = base + 10 + contourCount * 2;
      const instructionLength = u16(b, pos);
      pos += 2 + instructionLength;
      const numPoints = contourCount ? endPts[contourCount - 1] + 1 : 0;
      const flags: number[] = [];
      while (flags.length < numPoints) {
        if (pos >= b.length) break;
        const flag = b[pos++];
        flags.push(flag);
        if (flag & 0x08) {
          const repeat = b[pos++] ?? 0;
          for (let r = 0; r < repeat && flags.length < numPoints; r += 1) flags.push(flag);
        }
      }
      const xs = new Array<number>(numPoints);
      const ys = new Array<number>(numPoints);
      let x = 0;
      for (let i = 0; i < numPoints; i += 1) {
        const flag = flags[i] ?? 0;
        if (flag & 0x02) {
          const delta = b[pos++] ?? 0;
          x += (flag & 0x10) ? delta : -delta;
        } else if (!(flag & 0x10)) {
          x += i16(b, pos); pos += 2;
        }
        xs[i] = x;
      }
      let y = 0;
      for (let i = 0; i < numPoints; i += 1) {
        const flag = flags[i] ?? 0;
        if (flag & 0x04) {
          const delta = b[pos++] ?? 0;
          y += (flag & 0x20) ? delta : -delta;
        } else if (!(flag & 0x20)) {
          y += i16(b, pos); pos += 2;
        }
        ys[i] = y;
      }
      const contours: RawPoint[][] = [];
      let start = 0;
      for (const end of endPts) {
        const contour: RawPoint[] = [];
        for (let i = start; i <= end && i < numPoints; i += 1) {
          contour.push({ x: xs[i], y: ys[i], on: Boolean((flags[i] ?? 0) & 1) });
        }
        if (contour.length) contours.push(contour);
        start = end + 1;
      }
      return { advance, contours };
    }
    // 复合字形：拼接组件轮廓（支持平移、缩放、2x2 变换）。
    const contours: RawPoint[][] = [];
    let pos = base + 10;
    let lastAdvance = advance;
    let sawMetrics = false;
    for (let guard = 0; guard < 32; guard += 1) {
      if (pos + 4 > b.length) break;
      const flags = u16(b, pos); pos += 2;
      const componentGid = u16(b, pos); pos += 2;
      let arg1: number;
      let arg2: number;
      if (flags & 0x0001) { arg1 = i16(b, pos); arg2 = i16(b, pos + 2); pos += 4; }
      else { arg1 = b.readInt8(pos); arg2 = b.readInt8(pos + 1); pos += 2; }
      let a = 1, bb = 0, c = 0, d = 1;
      const f2dot14 = (at: number) => i16(b, at) / 16384;
      if (flags & 0x0008) { a = d = f2dot14(pos); pos += 2; }
      else if (flags & 0x0040) { a = f2dot14(pos); d = f2dot14(pos + 2); pos += 4; }
      else if (flags & 0x0080) { a = f2dot14(pos); bb = f2dot14(pos + 2); c = f2dot14(pos + 4); d = f2dot14(pos + 6); pos += 8; }
      const dx = (flags & 0x0002) ? arg1 : 0;
      const dy = (flags & 0x0002) ? arg2 : 0;
      const component = this.#readGlyph(componentGid, depth + 1);
      if ((flags & 0x0200) && !sawMetrics) { lastAdvance = component.advance; sawMetrics = true; }
      for (const contour of component.contours) {
        contours.push(contour.map((point) => ({
          x: Math.round(a * point.x + c * point.y + dx),
          y: Math.round(bb * point.x + d * point.y + dy),
          on: point.on,
        })));
      }
      if (!(flags & 0x0020)) break;
    }
    return { advance: lastAdvance, contours };
  }

  /** 字形轮廓 → 扁平折线（字体单位，y 向上）。 */
  flatContours(gid: number): number[][][] {
    const cached = this.#flatCache.get(gid);
    if (cached) return cached;
    const glyph = this.glyph(gid);
    const result: number[][][] = [];
    const steps = 8;
    for (const source of glyph.contours) {
      let points = source.slice();
      if (points.length < 2) continue;
      if (!points[0].on) {
        const last = points[points.length - 1];
        if (last.on) {
          points = [last, ...points.slice(0, -1)];
        } else {
          points = [{ x: (last.x + points[0].x) / 2, y: (last.y + points[0].y) / 2, on: true }, ...points];
        }
      }
      const poly: number[] = [];
      const push = (x: number, y: number) => {
        const count = poly.length;
        if (count >= 2 && Math.abs(poly[count - 2] - x) < 1e-6 && Math.abs(poly[count - 1] - y) < 1e-6) return;
        poly.push(x, y);
      };
      let current = points[0];
      push(current.x, current.y);
      const n = points.length;
      let index = 1;
      let guard = 0;
      while (index <= n && guard < n * 2 + 4) {
        guard += 1;
        const next = points[index % n];
        if (next.on) {
          push(next.x, next.y);
          current = next;
          index += 1;
        } else {
          const control = next;
          const after = points[(index + 1) % n];
          let endX: number;
          let endY: number;
          let advanceIndex: number;
          if (after.on) {
            endX = after.x; endY = after.y; advanceIndex = 2;
          } else {
            endX = (control.x + after.x) / 2; endY = (control.y + after.y) / 2; advanceIndex = 1;
          }
          for (let step = 1; step <= steps; step += 1) {
            const t = step / steps;
            const mt = 1 - t;
            push(mt * mt * current.x + 2 * mt * t * control.x + t * t * endX, mt * mt * current.y + 2 * mt * t * control.y + t * t * endY);
          }
          current = { x: endX, y: endY, on: true };
          index += advanceIndex;
        }
      }
      if (poly.length >= 6) result.push(splitPoly(poly));
    }
    this.#flatCache.set(gid, result);
    return result;
  }
}

function splitPoly(poly: number[]): number[][] {
  const points: number[][] = [];
  for (let i = 0; i + 1 < poly.length; i += 2) points.push([poly[i], poly[i + 1]]);
  return points;
}

type GlyphMask = { width: number; height: number; offsetX: number; offsetY: number; alpha: Uint8Array };

const fontCache = new Map<string, TrueTypeFont>();
const maskCache = new Map<string, GlyphMask>();

export function loadTextFont(fontFile = DEFAULT_FONT_FILE): TrueTypeFont {
  const cached = fontCache.get(fontFile);
  if (cached) return cached;
  const font = new TrueTypeFont(readFileSync(fontFile));
  fontCache.set(fontFile, font);
  return font;
}

function rasterizeGlyph(font: TrueTypeFont, gid: number, fontSize: number): GlyphMask {
  const key = gid + ":" + fontSize;
  const cached = maskCache.get(key);
  if (cached) return cached;
  const scale = fontSize / font.unitsPerEm;
  const flat = font.flatContours(gid);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const contours: number[][][] = [];
  for (const poly of flat) {
    const scaled: number[][] = [];
    for (const [x0, y0] of poly) {
      const x = x0 * scale;
      const y = -y0 * scale;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      scaled.push([x, y]);
    }
    if (scaled.length >= 3) contours.push(scaled);
  }
  if (!contours.length) {
    const empty: GlyphMask = { width: 0, height: 0, offsetX: 0, offsetY: 0, alpha: new Uint8Array(0) };
    maskCache.set(key, empty);
    return empty;
  }
  const left = Math.floor(minX) - 1;
  const top = Math.floor(minY) - 1;
  const right = Math.ceil(maxX) + 1;
  const bottom = Math.ceil(maxY) + 1;
  const width = Math.max(1, right - left);
  const height = Math.max(1, bottom - top);
  const alpha = new Float32Array(width * height);
  type Edge = { x1: number; y1: number; x2: number; y2: number };
  const edges: Edge[] = [];
  for (const poly of contours) {
    for (let i = 0; i < poly.length; i += 1) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      if (Math.abs(a[1] - b[1]) < 1e-9) continue;
      edges.push({ x1: a[0] - left, y1: a[1] - top, x2: b[0] - left, y2: b[1] - top });
    }
  }
  const S = 4;
  const crossings: Array<{ x: number; dir: number }> = [];
  for (let py = 0; py < height; py += 1) {
    for (let sy = 0; sy < S; sy += 1) {
      const y = py + (sy + 0.5) / S;
      crossings.length = 0;
      for (const edge of edges) {
        const { x1, y1, x2, y2 } = edge;
        if ((y1 <= y && y2 > y) || (y2 <= y && y1 > y)) {
          const x = x1 + (y - y1) * (x2 - x1) / (y2 - y1);
          crossings.push({ x, dir: y2 > y1 ? 1 : -1 });
        }
      }
      if (!crossings.length) continue;
      crossings.sort((a, b) => a.x - b.x);
      let winding = 0;
      let start = 0;
      for (const crossing of crossings) {
        const prev = winding;
        winding += crossing.dir;
        if (prev === 0 && winding !== 0) start = crossing.x;
        else if (prev !== 0 && winding === 0) {
          const xL = Math.max(0, start);
          const xR = Math.min(width, crossing.x);
          if (xR <= xL) continue;
          const firstPx = Math.floor(xL);
          const lastPx = Math.ceil(xR) - 1;
          for (let px = firstPx; px <= lastPx; px += 1) {
            if (px < 0 || px >= width) continue;
            const overlap = Math.min(xR, px + 1) - Math.max(xL, px);
            if (overlap > 0) alpha[py * width + px] += overlap / S;
          }
        }
      }
    }
  }
  const mask = new Uint8Array(width * height);
  for (let i = 0; i < mask.length; i += 1) {
    const value = alpha[i];
    mask[i] = value <= 0 ? 0 : value >= 1 ? 255 : Math.round(value * 255);
  }
  const result: GlyphMask = { width, height, offsetX: left, offsetY: top, alpha: mask };
  maskCache.set(key, result);
  return result;
}

/** 渲染中常用的 Markdown 轻量降噪：保留正文与换行，去掉常见标记符号。 */
export function markdownToDisplayText(input: string): string {
  let text = String(input ?? "").replace(/\r\n?/g, "\n").replace(/\t/g, "  ");
  text = text.replace(/^```[^\n]*\n?/gm, "").replace(/^```\s*$/gm, "");
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  text = text.replace(/^\s{0,3}>\s?/gm, "");
  text = text.replace(/^\s*([-*_])(?:\s*\1){2,}\s*$/gm, "");
  text = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, "[图片：$1]");
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1（$2）");
  text = text.replace(/`([^`\n]+)`/g, "$1");
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "$1").replace(/__([^_\n]+)__/g, "$1");
  text = text.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1$2");
  text = text.replace(/(^|[^_])_([^_\n]+)_(?!_)/g, "$1$2");
  text = text.replace(/~~([^~\n]+)~~/g, "$1");
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

function charWidth(font: TrueTypeFont, cp: number, scale: number, fallbackGid: number): number {
  const gid = font.cmap.get(cp);
  return font.advanceOf(gid ?? fallbackGid) * scale;
}

function isBreakable(cp: number): boolean {
  if (cp >= 0x2e80 && cp <= 0x9fff) return true;
  if (cp >= 0xf900 && cp <= 0xfaff) return true;
  if (cp >= 0xff00 && cp <= 0xffef) return true;
  if (cp >= 0x3000 && cp <= 0x303f) return true;
  if (cp >= 0x2000 && cp <= 0x206f) return true;
  return false;
}

type WrappedLine = { text: string; width: number };

function wrapText(text: string, font: TrueTypeFont, fontSize: number, maxWidth: number): WrappedLine[] {
  const scale = fontSize / font.unitsPerEm;
  const fallbackGid = font.cmap.get(0xfffd) ?? font.cmap.get(0x3f) ?? 0;
  const widthOf = (s: string) => {
    let width = 0;
    for (const ch of s) width += charWidth(font, ch.codePointAt(0)!, scale, fallbackGid);
    return width;
  };
  const lines: WrappedLine[] = [];
  const paragraphs = text.split("\n");
  for (let p = 0; p < paragraphs.length; p += 1) {
    const paragraph = paragraphs[p];
    if (paragraph === "") { lines.push({ text: "", width: 0 }); continue; }
    const tokens: string[] = [];
    let word = "";
    const flush = () => { if (word) { tokens.push(word); word = ""; } };
    for (const ch of paragraph) {
      const cp = ch.codePointAt(0)!;
      if (ch === " " || ch === "\u3000") { flush(); tokens.push(" "); }
      else if (isBreakable(cp)) { flush(); tokens.push(ch); }
      else { word += ch; }
    }
    flush();
    let current = "";
    let currentWidth = 0;
    const closingPunct = "，。！？：；、）》」』】…,.!?;:)]}";
    for (const token of tokens) {
      if (token === " " && current === "") continue;
      const tokenWidth = widthOf(token);
      const keepClosing = token.length === 1 && closingPunct.includes(token);
      if (current !== "" && currentWidth + tokenWidth > maxWidth && !keepClosing) {
        lines.push({ text: current.replace(/\s+$/, ""), width: currentWidth });
        current = "";
        currentWidth = 0;
        if (token === " ") continue;
      }
      if (tokenWidth > maxWidth) {
        for (const ch of token) {
          const cw = widthOf(ch);
          if (current !== "" && currentWidth + cw > maxWidth) {
            lines.push({ text: current, width: currentWidth });
            current = "";
            currentWidth = 0;
          }
          current += ch;
          currentWidth += cw;
        }
      } else {
        current += token;
        currentWidth += tokenWidth;
      }
    }
    lines.push({ text: current.replace(/\s+$/, ""), width: currentWidth });
  }
  // 去掉末尾空行（Python 风格空白尾行不增加版面）
  while (lines.length > 1 && lines[lines.length - 1].text === "") lines.pop();
  return lines;
}

function renderPage(font: TrueTypeFont, lines: WrappedLine[], layout: { width: number; padding: number; fontSize: number; lineHeight: number }): Buffer {
  const { width, padding, fontSize, lineHeight } = layout;
  const topBar = 8;
  const topPad = Math.max(24, padding - 6);
  const bottomPad = Math.max(22, padding - 10);
  const height = Math.max(120, topBar + topPad + Math.max(1, lines.length) * lineHeight + bottomPad);
  const rgb = new Uint8Array(width * height * 3);
  rgb.fill(255);
  // 顶部粉色细条（与常见长图样式一致）
  for (let y = 0; y < Math.min(topBar, height); y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 3;
      rgb[at] = 255; rgb[at + 1] = 125; rgb[at + 2] = 146;
    }
  }
  const scale = fontSize / font.unitsPerEm;
  const fallbackGid = font.cmap.get(0xfffd) ?? font.cmap.get(0x3f) ?? 0;
  const ascent = Math.max(fontSize, Math.round(font.ascender * scale));
  const textColor = [31, 35, 40] as const;
  const baselineStart = topBar + topPad + ascent;
  for (let li = 0; li < lines.length; li += 1) {
    let penX = padding;
    const baseline = baselineStart + li * lineHeight;
    for (const ch of lines[li].text) {
      const cp = ch.codePointAt(0)!;
      const gid = font.cmap.get(cp) ?? fallbackGid;
      if (!(ch === " " || ch === "\u3000")) {
        const mask = rasterizeGlyph(font, gid, fontSize);
        if (mask.width > 0 && mask.height > 0) {
          const originX = Math.round(penX) + mask.offsetX;
          const originY = Math.round(baseline) + mask.offsetY;
          for (let my = 0; my < mask.height; my += 1) {
            const py = originY + my;
            if (py < 0 || py >= height) continue;
            for (let mx = 0; mx < mask.width; mx += 1) {
              const a = mask.alpha[my * mask.width + mx];
              if (!a) continue;
              const px = originX + mx;
              if (px < 0 || px >= width) continue;
              const at = (py * width + px) * 3;
              const alpha = a / 255;
              rgb[at] = Math.round(rgb[at] * (1 - alpha) + textColor[0] * alpha);
              rgb[at + 1] = Math.round(rgb[at + 1] * (1 - alpha) + textColor[1] * alpha);
              rgb[at + 2] = Math.round(rgb[at + 2] * (1 - alpha) + textColor[2] * alpha);
            }
          }
        }
      }
      penX += font.advanceOf(gid) * scale;
    }
  }
  return encodePngRgb(width, height, rgb);
}

/**
 * 把一段文本渲染成 PNG 图片（超过单页最大高度时按行自动分页）。
 * 返回每页 PNG 字节；失败抛错，由调用方决定回退纯文本。
 */
export function renderTextImages(text: string, options: TextImageOptions = {}): Buffer[] {
  const display = markdownToDisplayText(text);
  const width = Math.max(320, Math.min(1200, Math.round(options.width ?? 640)));
  const padding = Math.max(16, Math.min(80, Math.round(options.padding ?? 36)));
  const fontSize = Math.max(14, Math.min(48, Math.round(options.fontSize ?? 22)));
  const lineHeight = Math.max(fontSize + 6, Math.round(options.lineHeight ?? Math.round(fontSize * 1.55)));
  const maxPageHeight = Math.max(600, Math.min(8000, Math.round(options.maxPageHeight ?? 3600)));
  const font = loadTextFont();
  const lines = wrapText(display || "（空回复）", font, fontSize, width - padding * 2);
  const topBar = 8;
  const topPad = Math.max(24, padding - 6);
  const bottomPad = Math.max(22, padding - 10);
  const usable = maxPageHeight - topBar - topPad - bottomPad;
  const perPage = Math.max(1, Math.floor(usable / lineHeight));
  const pages: Buffer[] = [];
  for (let start = 0; start < lines.length; start += perPage) {
    pages.push(renderPage(font, lines.slice(start, start + perPage), { width, padding, fontSize, lineHeight }));
  }
  return pages;
}
