/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 父插件统一媒体处理：
 *   - 图片：校验 PNG/JPEG/WebP、单张 ≤ 4 MiB、单轮 ≤ 16 张，交给宿主多模态并缓存原图路径（受 7 天 TTL / cacheMaxFileBytes 限制）；无效/不支持的图片也缓存为本地路径；
 *   - 音频：交给「听说读写」omni 的 ASR 转成文字；omni 缺失或失败时缓存音频文件并把路径与说明交给模型；
 *   - 文件与视频：交给 omni.read 处理；omni 缺失或失败时缓存原文件并把路径与说明交给模型；
 *   - 视频：子插件按 maxVideoBytes 下载字节后交给 omni.read（抽帧/音频转写）；未装或失败时缓存视频并把路径与说明交给模型。
 * 子插件不解释媒体，只把平台原始附件交给这里。
 */
import type { HubMediaSettings, HubAttachment, HubImage } from "../shared/contract.ts";
import { AUDIO_LIMIT_BYTES, ATTACHMENT_LIMIT_COUNT, IMAGE_LIMIT_BYTES, IMAGE_LIMIT_COUNT, IMAGE_TOTAL_LIMIT_BYTES, guessMime, toHubImage } from "../shared/media.ts";
import { truncateText } from "../shared/text.ts";

export type TranscribeFn = (input: { base64: string; mime?: string; filename?: string }) => Promise<string | null>;

/** 「听说读写」（omni）读能力：返回抽取/理解后的文本；视频可带原生抽帧图片（主模型直接看）。 */
export type ReadMediaResult = {
  text?: string;
  kind?: string;
  notes?: string[];
  audioError?: string;
  truncated?: boolean;
  /** 原生多模态抽帧（已校验为 PNG/JPEG/WebP）；存在时正文随消息附图进入主模型。 */
  images?: HubImage[];
  transcript?: string;
  durationSeconds?: number;
  frames?: number;
};
export type ReadMediaFn = (input: { base64: string; mime?: string; filename?: string; kind?: "video"; native?: boolean }) => Promise<ReadMediaResult | null>;

/** 缓存原始媒体文件：返回可交给模型的本地绝对路径。 */
export type CacheMediaFn = (input: { bytes: Uint8Array; filename?: string; mime?: string }) => Promise<{ path: string }>;

export type MediaLogger = { info(message: string, detail?: unknown): void; warn(message: string, detail?: unknown): void };

export type MediaProcessingContext = {
  settings: HubMediaSettings;
  transcribe?: TranscribeFn;
  readMedia?: ReadMediaFn;
  cacheMedia?: CacheMediaFn;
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
    cached: number;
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

function cleanReason(value: unknown): string {
  const text = String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return truncateText(text, 220) || "处理失败";
}

function mediaLabel(kind: "audio" | "file" | "video" | "image"): string {
  return kind === "audio" ? "音频" : kind === "file" ? "文件" : kind === "video" ? "视频" : "图片";
}

/**
 * omni 不可用/处理失败时的统一回退：把原始字节写入缓存目录，返回给模型的路径与说明块。
 * 缓存不可用或写入失败时返回空字符串，由调用方退化回原有占位词。
 */
async function cacheFallback(
  context: MediaProcessingContext,
  stats: ProcessedAttachments["stats"],
  kind: "audio" | "file" | "video" | "image",
  filename: string,
  mime: string | undefined,
  data: Uint8Array,
  reason: string,
  style: { heading?: string; hint?: string } = {},
): Promise<string> {
  if (!context.cacheMedia) return "";
  const limit = Number(context.settings.cacheMaxFileBytes);
  if (Number.isFinite(limit) && limit > 0 && data.length > limit) {
    context.logger?.info("媒体超过缓存大小上限，不保存到缓存", { kind, filename, bytes: data.length, limit });
    return "";
  }
  try {
    const saved = await context.cacheMedia({ bytes: data, filename, ...(mime ? { mime } : {}) });
    if (!saved || typeof saved.path !== "string" || !saved.path) return "";
    stats.cached += 1;
    const label = mediaLabel(kind);
    const type = [mime && mime !== "application/octet-stream" ? mime : "", data.length + " 字节"].filter(Boolean).join("，");
    const hint = style.hint ?? (kind === "video"
      ? "模型可按需告知用户该缓存路径，或在具备 omni_read 工具时直接用该绝对路径读取视频（抽帧与音频转写）。"
      : "模型可按需告知用户该缓存路径，或使用可访问该路径的文件工具查看。");
    return [
      "【" + (style.heading ?? ("未处理" + label + "已缓存")) + "：" + filename + "】",
      "类型：" + label + "（" + type + "）",
      "路径：" + saved.path,
      "说明：" + cleanReason(reason) + "。原始" + label + "已缓存到上述路径；" + hint,
      "【缓存媒体结束】",
    ].join("\n");
  } catch (error: any) {
    context.logger?.warn("缓存媒体文件失败，保留占位", { kind, filename, error: String(error?.message ?? error).slice(0, 200) });
    return "";
  }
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
  const stats = { attachments: 0, images: 0, audio: 0, transcribed: 0, asrFailed: 0, asrSkipped: 0, videos: 0, files: 0, textFiles: 0, dropped: 0, cached: 0 };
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
      if (!(data instanceof Uint8Array) || data.length === 0) { stats.dropped += 1; continue; }
      if (images.length >= IMAGE_LIMIT_COUNT) { stats.dropped += 1; continue; }
      const image = toHubImage(data, IMAGE_LIMIT_BYTES);
      if (!image) {
        stats.dropped += 1;
        const name = sanitizeFilename(raw.filename ?? "image.bin");
        const mime = typeof raw.mime === "string" && raw.mime.trim() ? raw.mime.trim().slice(0, 80) : guessMime(name);
        const block = await cacheFallback(context, stats, "image", name, mime, data, "图片格式不受支持（仅 PNG/JPEG/WebP 且单张 ≤ 4 MiB）或图片内容无效");
        if (block) parts.push(block);
        continue;
      }
      images.push(image);
      stats.images += 1;
      // 合法入站图片除了作为本条消息的图片附件交给宿主多模态，也把原图缓存到 data/media/（默认保留 7 天，
      // 受 cacheMaxFileBytes 限制），并在正文给出缓存路径，让模型/Agent 之后仍可按路径保存、转发或复用。
      const rawName = typeof raw.filename === "string" && raw.filename.trim() ? sanitizeFilename(raw.filename) : "";
      const ext = image.mimeType === "image/png" ? "png" : image.mimeType === "image/webp" ? "webp" : "jpg";
      const imageName = rawName || ("image." + ext);
      const block = await cacheFallback(
        context, stats, "image", imageName, image.mimeType, data,
        "图片已作为本条消息的图片附件提供给模型，并已缓存原图",
        { heading: "图片已缓存", hint: "模型可直接使用该绝对路径保存、转发或复用原图。" },
      );
      if (block) parts.push(block);
      continue;
    }
    if (kind === "audio") {
      stats.audio += 1;
      const data = raw.data;
      const filename = typeof raw.filename === "string" && raw.filename.trim() ? sanitizeFilename(raw.filename) : "voice.bin";
      const mime = typeof raw.mime === "string" && raw.mime.trim() ? raw.mime.trim().slice(0, 80) : (filename !== "voice.bin" ? guessMime(filename) : undefined);
      if (!(data instanceof Uint8Array) || data.length === 0 || data.length > AUDIO_LIMIT_BYTES) {
        stats.asrSkipped += 1;
        parts.push("[语音]");
        continue;
      }
      if (!context.settings.transcribeAudio) {
        stats.asrSkipped += 1;
        parts.push("[语音]");
        continue;
      }
      let failure = "";
      if (!context.transcribe) {
        stats.asrSkipped += 1;
        failure = "未安装或未启用「听说读写」（omni）插件的「听」或其它 ASR 服务";
      } else {
        try {
          const result = await context.transcribe({
            base64: Buffer.from(data).toString("base64"),
            ...(mime && mime !== "application/octet-stream" ? { mime } : {}),
            ...(filename !== "voice.bin" ? { filename } : {}),
          });
          const text = cleanTranscription(result);
          if (text) {
            stats.transcribed += 1;
            parts.push("【语音转写】" + text);
            continue;
          }
          stats.asrFailed += 1;
          failure = "语音转写未成功（未安装或未启用「听说读写」omni / ASR 服务，或转写返回为空）";
        } catch (error: any) {
          stats.asrFailed += 1;
          failure = "语音转写失败：" + String(error?.message ?? error).slice(0, 200);
          context.logger?.warn("父插件 ASR 转写失败，尝试缓存音频文件", { error: String(error?.message ?? error).slice(0, 200) });
        }
      }
      const block = await cacheFallback(context, stats, "audio", filename, mime, data, failure);
      parts.push(block || "[语音]");
      continue;
    }
    if (kind === "video") {
      stats.videos += 1;
      const name = sanitizeFilename(raw.filename ?? "video.mp4");
      const data = raw.data;
      const mime = typeof raw.mime === "string" && raw.mime.trim() ? raw.mime.trim().slice(0, 80) : guessMime(name);
      const placeholder = raw.filename && name !== "文件" ? "[视频：" + name + "]" : "[视频]";
      if (!(data instanceof Uint8Array) || data.length === 0 || data.length > context.settings.maxVideoBytes) {
        parts.push(placeholder);
        continue;
      }
      let failure = "";
      if (!context.readMedia) {
        failure = "未安装或未启用「听说读写」（omni）插件的「读」";
      } else {
        try {
          // 请求原生多模态资料：omni 开启「优先用主模型读图」时返回抽帧图片，由这里随消息附给主模型；
          // omni 关闭该开关或未返回原生资料时回退为文本摘要（远端读模型）。
          const result = await context.readMedia({
            base64: Buffer.from(data).toString("base64"),
            mime,
            filename: name,
            kind: "video",
            native: true,
          });
          const text = typeof result?.text === "string" ? result.text.trim() : "";
          const notes = Array.isArray(result?.notes)
            ? result.notes.map(cleanReason).filter(Boolean).slice(0, 10)
            : [];
          // 只附加校验通过且未超过本轮图片张数/总字节上限的抽帧；放不下时保留文本或回退缓存。
          const room = Math.max(0, IMAGE_LIMIT_COUNT - images.length);
          let budget = IMAGE_TOTAL_LIMIT_BYTES - images.reduce((sum, image) => sum + image.data.length, 0);
          const frames: HubImage[] = [];
          if (Array.isArray(result?.images)) {
            for (const candidate of result.images) {
              if (frames.length >= room || budget <= 0) break;
              const frame = candidate?.data instanceof Uint8Array && candidate.data.length > 0
                ? toHubImage(candidate.data, Math.min(IMAGE_LIMIT_BYTES, budget))
                : null;
              if (!frame) continue;
              if (candidate.detail === "low" || candidate.detail === "high" || candidate.detail === "auto") frame.detail = candidate.detail;
              frames.push(frame);
              budget -= frame.data.length;
            }
          }
          if (frames.length > 0) {
            images.push(...frames);
            const block: string[] = ["【视频：" + name + " · 听说读写处理】"];
            const meta: string[] = [];
            if (typeof result?.durationSeconds === "number" && Number.isFinite(result.durationSeconds) && result.durationSeconds >= 0) {
              meta.push("时长 " + result.durationSeconds + " 秒");
            }
            meta.push("抽帧 " + frames.length + " 张（随本条消息以图片附上）");
            block.push(meta.join("，"));
            const transcript = typeof result?.transcript === "string"
              ? cleanTranscription(result.transcript)
              : (typeof result?.text === "string" ? cleanTranscription(result.text) : "");
            if (transcript) block.push("音频转写：" + transcript);
            else if (result?.audioError) block.push("音频转写未完成：" + cleanReason(result.audioError));
            if (notes.length) block.push("说明：" + notes.join("；"));
            block.push("未采样或未转写的部分不要臆测。");
            block.push("【视频结束】");
            parts.push(block.join("\n"));
            continue;
          }
          if (text) {
            const extra: string[] = [];
            if (result?.audioError) extra.push("（音频转写未完成：" + cleanReason(result.audioError) + "）");
            if (notes.length) extra.push("说明：" + notes.join("；"));
            const suffix = extra.length ? "\n" + extra.join("\n") : "";
            parts.push("【视频：" + name + " · 听说读写处理】\n" + truncateText(text, 30000) + suffix + "\n【视频结束】");
            continue;
          }
          if (Array.isArray(result?.images) && result.images.length > 0 && room === 0) {
            failure = "本轮图片数量已达上限，无法附加视频抽帧";
          } else if (Array.isArray(result?.images) && result.images.length > 0) {
            failure = "「听说读写」插件返回的视频抽帧均无效或超过图片大小上限";
          } else {
            failure = "「听说读写」插件没有返回视频内容";
          }
        } catch (error: any) {
          failure = "调用「听说读写」插件处理视频失败：" + String(error?.message ?? error).slice(0, 200);
          context.logger?.warn("视频交给听说读写处理失败，尝试缓存视频文件", { error: String(error?.message ?? error).slice(0, 200) });
        }
      }
      const block = await cacheFallback(context, stats, "video", name, mime, data, failure);
      parts.push(block || placeholder);
      continue;
    }
    if (kind === "file") {
      stats.files += 1;
      const name = sanitizeFilename(raw.filename);
      const data = raw.data;
      const declaredSize = Number.isFinite(Number(raw.size)) ? Number(raw.size) : undefined;
      const tooLarge = (data instanceof Uint8Array && data.length > context.settings.maxFileBytes) ||
        (declaredSize !== undefined && declaredSize > context.settings.maxFileBytes);
      const mime = typeof raw.mime === "string" && raw.mime.trim() ? raw.mime.trim().slice(0, 80) : guessMime(name);
      if (!(data instanceof Uint8Array) || data.length === 0 || tooLarge) {
        parts.push("[文件：" + name + "]");
        continue;
      }
      // txt/md 等文本文件不把正文转述进上下文：直接缓存原始文件，只把缓存路径交给模型，由模型决定是否读取。
      if (isTextLikeFile(name, mime)) {
        if (!context.settings.readTextFiles) {
          parts.push("[文件：" + name + "]");
          continue;
        }
        const block = await cacheFallback(
          context, stats, "file", name, mime, data,
          "文本类文件不直接展开正文，仅缓存原始文件供模型按需读取",
          {
            heading: "文本文件已缓存",
            hint: "模型可按需告知用户该缓存路径，或在需要时使用 omni_read 等文件工具读取该路径内容。",
          },
        );
        if (block) stats.textFiles += 1;
        parts.push(block || "[文件：" + name + "]");
        continue;
      }
      let failure = "";
      if (!context.readMedia) {
        failure = "未安装或未启用「听说读写」（omni）插件的「读」";
      } else {
        try {
          const result = await context.readMedia({
            base64: Buffer.from(data).toString("base64"),
            ...(mime && mime !== "application/octet-stream" ? { mime } : {}),
            filename: name,
          });
          const text = typeof result?.text === "string" ? result.text.trim() : "";
          if (text) {
            stats.textFiles += 1;
            const suffix = result?.truncated ? "\n…[内容过长，已截断]" : "";
            parts.push("【文件：" + name + " · 听说读写处理】\n" + truncateText(text, 30000) + suffix + "\n【文件结束】");
            continue;
          }
          failure = "「听说读写」插件没有返回文件文本";
        } catch (error: any) {
          failure = "调用「听说读写」插件处理文件失败：" + String(error?.message ?? error).slice(0, 200);
          context.logger?.warn("文件交给听说读写处理失败，尝试缓存文件", { error: String(error?.message ?? error).slice(0, 200) });
        }
      }
      const block = await cacheFallback(context, stats, "file", name, mime, data, failure);
      parts.push(block || "[文件：" + name + "]");
      continue;
    }
    stats.dropped += 1;
  }

  return { text: parts.filter(Boolean).join("\n").trim(), images, stats };
}
