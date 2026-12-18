/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 父插件统一媒体处理：
 *   - 图片：校验 PNG/JPEG/WebP、单张 ≤ 4 MiB、单轮 ≤ 16 张，交给宿主多模态；
 *   - 音频：调 ASR（zonos 等语音插件的 transcribe）转成文字，失败/未装时保留 [语音] 占位；
 *   - 文本类文件：解码后作为带边界的外部资料进入正文；其它文件/超限文件只留占位；
 *   - 视频：当前只留 [视频] 占位（后续可在此接抽帧/字幕等工具）。
 * 子插件不解释媒体，只把平台原始附件交给这里。
 */
import type { HubMediaSettings, HubAttachment, HubImage } from "../shared/contract.ts";
import { AUDIO_LIMIT_BYTES, ATTACHMENT_LIMIT_COUNT, IMAGE_LIMIT_BYTES, IMAGE_LIMIT_COUNT, guessMime, toHubImage } from "../shared/media.ts";
import { truncateText } from "../shared/text.ts";

export type TranscribeFn = (input: { base64: string; mime?: string; filename?: string }) => Promise<string | null>;

export type MediaLogger = { info(message: string, detail?: unknown): void; warn(message: string, detail?: unknown): void };

export type MediaProcessingContext = {
  settings: HubMediaSettings;
  transcribe?: TranscribeFn;
  logger?: MediaLogger;
};

export type ProcessedAttachments = {
  text: string;
  images: HubImage[];
  stats: {
    attachments: number;
    images: number;
    audio: number;
    transcribed: number;
    asrFailed: number;
    asrSkipped: number;
    videos: number;
    files: number;
    textFiles: number;
    dropped: number;
  };
};

const TEXT_EXTENSIONS = new Set([
  "txt", "text", "md", "markdown", "json", "csv", "tsv", "log", "yaml", "yml", "toml", "ini", "conf", "cfg",
  "xml", "html", "htm", "css", "srt", "vtt", "tex", "gitignore", "env",
  "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "java", "c", "cc", "cpp", "h", "hpp", "cs", "go", "rs", "rb", "php", "sh", "bat", "ps1", "sql",
]);

const TEXT_MIMES = new Set(["application/json", "application/xml", "application/javascript", "application/x-yaml", "application/yaml"]);

export function sanitizeFilename(value: unknown): string {
  let name = typeof value === "string" ? value : "";
  name = name.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? "";
  name = name.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return truncateText(name, 120) || "文件";
}

export function isTextLikeFile(filename: string, mime?: string): boolean {
  const normalized = mime && typeof mime === "string" ? mime.split(";")[0].trim().toLowerCase() : "";
  if (normalized.startsWith("image/") || normalized.startsWith("audio/") || normalized.startsWith("video/")) return false;
  if (normalized.startsWith("text/") || TEXT_MIMES.has(normalized)) return true;
  if (normalized && normalized !== "application/octet-stream") return false;
  const ext = filename.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  if (ext && TEXT_EXTENSIONS.has(ext)) return true;
  // 无扩展名的常见文本文件名（如 README、Makefile）
  return !ext && /^(readme|makefile|dockerfile|license|changelog)$/i.test(filename);
}

/** 尝试把字节解成文本；含大量 NUL（且非 UTF-16 BOM）视为二进制，返回 null。 */
export function decodeTextBytes(bytes: Uint8Array, maxChars: number): string | null {
  if (!bytes?.length) return "";
  let text: string;
  try {
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
      text = new TextDecoder("utf-16le").decode(bytes);
    } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      text = new TextDecoder("utf-16be").decode(bytes);
    } else {
      let nuls = 0;
      const sample = Math.min(bytes.length, 4096);
      for (let i = 0; i < sample; i += 1) if (bytes[i] === 0) nuls += 1;
      if (nuls > sample / 16) return null;
      text = new TextDecoder("utf-8").decode(bytes);
    }
  } catch {
    return null;
  }
  text = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/\u0000/g, "");
  if (text.includes("\uFFFD") && (text.match(/\uFFFD/g)?.length ?? 0) > Math.max(4, text.length * 0.05)) return null;
  if (text.length > maxChars) {
    const suffix = "\n…[文件内容过长，已截断]";
    return truncateText(text, Math.max(1, maxChars - suffix.length)) + suffix;
  }
  return text;
}

function cleanTranscription(value: unknown): string {
  if (typeof value !== "string") return "";
  return truncateText(value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim(), 12000);
}

export async function processAttachments(
  attachments: unknown,
  baseText: string,
  context: MediaProcessingContext,
): Promise<ProcessedAttachments> {
  const maxAttachments = Math.max(1, Math.min(ATTACHMENT_LIMIT_COUNT, Math.floor(Number(context.settings.maxAttachments) || ATTACHMENT_LIMIT_COUNT)));
  const list: HubAttachment[] = Array.isArray(attachments) ? attachments.slice(0, maxAttachments) as HubAttachment[] : [];
  const parts: string[] = [];
  const images: HubImage[] = [];
  const stats = { attachments: 0, images: 0, audio: 0, transcribed: 0, asrFailed: 0, asrSkipped: 0, videos: 0, files: 0, textFiles: 0, dropped: 0 };
  const initial = String(baseText ?? "").trim();
  if (initial) parts.push(initial);

  for (const raw of list) {
    if (!raw || typeof raw !== "object") { stats.dropped += 1; continue; }
    const kind = (raw as any).kind;
    stats.attachments += 1;
    if (kind === "text") {
      if (typeof raw.text === "string" && raw.text.trim()) parts.push(truncateText(raw.text, context.settings.textFileMaxChars));
      continue;
    }
    if (kind === "image") {
      const data = raw.data;
      if (!(data instanceof Uint8Array)) { stats.dropped += 1; continue; }
      if (images.length >= IMAGE_LIMIT_COUNT) { stats.dropped += 1; continue; }
      const image = toHubImage(data, IMAGE_LIMIT_BYTES);
      if (!image) { stats.dropped += 1; continue; }
      images.push(image);
      stats.images += 1;
      continue;
    }
    if (kind === "audio") {
      stats.audio += 1;
      const data = raw.data;
      if (!(data instanceof Uint8Array) || data.length === 0 || data.length > AUDIO_LIMIT_BYTES) {
        stats.asrSkipped += 1;
        parts.push("[语音]");
        continue;
      }
      if (!context.settings.transcribeAudio || !context.transcribe) {
        stats.asrSkipped += 1;
        parts.push("[语音]");
        continue;
      }
      const filename = typeof raw.filename === "string" && raw.filename.trim() ? sanitizeFilename(raw.filename) : undefined;
      const mime = typeof raw.mime === "string" && raw.mime.trim() ? raw.mime.trim().slice(0, 80) : (filename ? guessMime(filename) : undefined);
      try {
        const result = await context.transcribe({
          base64: Buffer.from(data).toString("base64"),
          ...(mime && mime !== "application/octet-stream" ? { mime } : {}),
          ...(filename ? { filename } : {}),
        });
        const text = cleanTranscription(result);
        if (text) {
          stats.transcribed += 1;
          parts.push("[语音] " + text);
        } else {
          stats.asrFailed += 1;
          parts.push("[语音]");
        }
      } catch (error: any) {
        stats.asrFailed += 1;
        context.logger?.warn("父插件 ASR 转写失败，保留语音占位", { error: String(error?.message ?? error).slice(0, 200) });
        parts.push("[语音]");
      }
      continue;
    }
    if (kind === "video") {
      stats.videos += 1;
      parts.push("[视频]");
      continue;
    }
    if (kind === "file") {
      stats.files += 1;
      const name = sanitizeFilename(raw.filename);
      const data = raw.data;
      const declaredSize = Number.isFinite(Number(raw.size)) ? Number(raw.size) : undefined;
      const tooLarge = (data instanceof Uint8Array && data.length > context.settings.maxFileBytes) ||
        (declaredSize !== undefined && declaredSize > context.settings.maxFileBytes);
      if (!(data instanceof Uint8Array) || data.length === 0 || tooLarge) {
        parts.push("[文件：" + name + "]");
        continue;
      }
      const mime = typeof raw.mime === "string" ? raw.mime : guessMime(name);
      if (!context.settings.readTextFiles || !isTextLikeFile(name, mime)) {
        parts.push("[文件：" + name + "]");
        continue;
      }
      const decoded = decodeTextBytes(data, context.settings.textFileMaxChars);
      if (decoded === null) {
        parts.push("[文件：" + name + "]");
        continue;
      }
      stats.textFiles += 1;
      const body = decoded.trim();
      parts.push("【外部文件：" + name + "】\n" + (body || "（空文件）") + "\n【外部文件结束】");
      continue;
    }
    stats.dropped += 1;
  }

  return { text: parts.filter(Boolean).join("\n").trim(), images, stats };
}
