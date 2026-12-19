/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 子插件共用的图片校验与下载安全边界：只接受 PNG/JPEG/WebP，单张 ≤ 4 MiB。 */
import type { HubImage } from "./contract.ts";

export const IMAGE_LIMIT_BYTES = 4 * 1024 * 1024;
export const IMAGE_LIMIT_COUNT = 16;
/** 宿主单条消息图片总字节上限（与 channel-images/tool-content 的 16 MiB 保持一致）。 */
export const IMAGE_TOTAL_LIMIT_BYTES = 16 * 1024 * 1024;
export const AUDIO_LIMIT_BYTES = 16 * 1024 * 1024;
export const ATTACHMENT_LIMIT_COUNT = 32;

export function sniffImage(bytes: Uint8Array): HubImage["mimeType"] | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return null;
}

/** 校验字节真的是一张受支持的图片；不合法、为空或超限返回 null。 */
export function toHubImage(bytes: Uint8Array, maxBytes = IMAGE_LIMIT_BYTES): HubImage | null {
  if (!bytes?.length || bytes.length > maxBytes) return null;
  const mimeType = sniffImage(bytes);
  if (!mimeType) return null;
  return { type: "image", mimeType, data: bytes };
}

export function decodeBase64Image(value: string, maxBytes = IMAGE_LIMIT_BYTES): HubImage | null {
  if (typeof value !== "string" || !value) return null;
  const raw = value.startsWith("base64://") ? value.slice("base64://".length) : value;
  if (raw.length > Math.ceil(maxBytes / 3) * 4 + 8) return null;
  try {
    const buffer = Buffer.from(raw, "base64");
    return buffer.length ? toHubImage(new Uint8Array(buffer), maxBytes) : null;
  } catch {
    return null;
  }
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type BinaryFetchOptions = { signal?: AbortSignal; headers?: Record<string, string>; fetch?: FetchLike; timeoutMs?: number; maxBytes?: number };

/**
 * 下载任意二进制：只允许 http(s)，禁止重定向、带超时和 maxBytes 上限。
 * 供子插件在父插件放行后下载音频/文件等原始字节；失败返回 null。
 */
export async function fetchBinary(url: string, options: BinaryFetchOptions = {}): Promise<Uint8Array | null> {
  const value = String(url ?? "").trim();
  let parsed: URL;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  const maxBytes = Math.max(0, options.maxBytes ?? AUDIO_LIMIT_BYTES);
  if (maxBytes <= 0) return null;
  const timeout = AbortSignal.timeout(Math.max(1000, options.timeoutMs ?? 20000));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    const doFetch = options.fetch ?? fetch;
    const response = await doFetch(parsed.toString(), {
      method: "GET",
      redirect: "error",
      signal,
      ...(options.headers ? { headers: options.headers } : {}),
    });
    if (!response.ok) return null;
    const length = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(length) && length > maxBytes) return null;
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (!buffer.length || buffer.length > maxBytes) return null;
    return buffer;
  } catch {
    return null;
  }
}

/**
 * 下载一张图片：只允许 http(s)，禁止重定向、带超时和 4 MiB 上限，按实际字节嗅探类型。
 * 失败时返回 null，由调用方决定是否继续无图本轮。
 */
export async function fetchImage(url: string, options: BinaryFetchOptions = {}): Promise<HubImage | null> {
  const maxBytes = options.maxBytes ?? IMAGE_LIMIT_BYTES;
  const buffer = await fetchBinary(url, { ...options, maxBytes });
  return buffer ? toHubImage(buffer, maxBytes) : null;
}

/** 按常见扩展名推断音频/文件 MIME（仅作提示；ASR 仍会自行检测）。 */
export function guessMime(filename: string): string {
  const ext = String(filename ?? "").toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  const map: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif",
    wav: "audio/wav", mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", opus: "audio/opus", amr: "audio/amr", aac: "audio/aac", flac: "audio/flac", silk: "audio/silk",
    txt: "text/plain", md: "text/markdown", markdown: "text/markdown", json: "application/json", csv: "text/csv", log: "text/plain", yaml: "text/yaml", yml: "text/yaml", xml: "text/xml", html: "text/html", htm: "text/html", ts: "text/plain", js: "text/plain", py: "text/plain",
    mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska",
  };
  return map[ext] ?? "application/octet-stream";
}

/** 把多张图片收敛到 16 张以内并过滤非法项。 */
export function collectImages(input: unknown, max = IMAGE_LIMIT_COUNT): HubImage[] {
  if (!Array.isArray(input)) return [];
  const out: HubImage[] = [];
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const image = item as Partial<HubImage>;
    if (!image.data || !(image.data instanceof Uint8Array)) continue;
    if (image.data.length === 0 || image.data.length > IMAGE_LIMIT_BYTES) continue;
    if (image.mimeType !== "image/png" && image.mimeType !== "image/jpeg" && image.mimeType !== "image/webp") continue;
    out.push({ type: "image", mimeType: image.mimeType, data: image.data });
    if (out.length >= max) break;
  }
  return out;
}
