/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * Telegram Bot API 适配：getUpdates 长轮询入站，sendMessage 出站。
 * 只做平台协议与消息归一化；过滤、白名单、@ 规则、限频、群历史与权限均由父插件处理。
 */
import type { ChannelChild } from "../../../shared/child-runtime.ts";
import type { HostOutgoingMessage } from "../../../shared/context.ts";
import type { HubAttachment, HubMediaLimits, HubOutboundPlan, HubQuote } from "../../../shared/contract.ts";
import { fetchBinary, guessMime, type FetchLike } from "../../../shared/media.ts";
import { isBotCalled, parsePeer, splitText, stripSourceLabels, truncateText } from "../../../shared/text.ts";
import { configured, type Settings } from "./config.ts";

const MESSAGE_MAX_CHARS = 4000;

type Logger = { info(message: string, detail?: unknown): void; warn(message: string, detail?: unknown): void; error(message: string, detail?: unknown): void };

export type TelegramClientOptions = {
  settings: Settings;
  child: ChannelChild;
  logger: Logger;
  signal: AbortSignal;
  fetch?: FetchLike;
  now?: () => number;
  /** 测试可注入轮询间隔等待，默认按 signal 可取消的 setTimeout。 */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

function abortError(): Error {
  const error = new Error("已取消");
  error.name = "AbortError";
  return error;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(abortError()); return; }
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = () => { cleanup(); reject(abortError()); };
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** 任何错误文本都不能带出 botToken（URL 里有 /bot<token>/）。 */
export function safeError(error: unknown, token: string): string {
  let message = String((error as any)?.message ?? error ?? "未知错误");
  if (token) message = message.split(token).join("***");
  return message.slice(0, 300);
}

export function displayName(from: any): string {
  if (!from || typeof from !== "object") return "";
  const full = [from.first_name, from.last_name].filter((part) => typeof part === "string" && part.trim()).join(" ").trim();
  return (full || (typeof from.username === "string" ? "@" + from.username : "") || String(from.id ?? "")).slice(0, 80);
}

/** 把 Telegram 消息里的 @机器人 与 text_mention 去掉，返回清理后的正文和是否 @ 了自己。 */
export function extractTelegramText(message: any, botId: string, botUsername: string): { text: string; mentioned: boolean } {
  let text = typeof message?.text === "string" ? message.text : typeof message?.caption === "string" ? message.caption : "";
  const entities: any[] = Array.isArray(message?.entities) ? message.entities
    : Array.isArray(message?.caption_entities) ? message.caption_entities : [];
  let mentioned = false;
  const ranges: Array<{ offset: number; length: number }> = [];
  for (const entity of entities) {
    if (!entity || typeof entity !== "object" || !Number.isInteger(entity.offset) || !Number.isInteger(entity.length)) continue;
    if (entity.type === "mention" && botUsername) {
      const token = text.slice(entity.offset, entity.offset + entity.length);
      if (token.toLowerCase() === ("@" + botUsername).toLowerCase()) {
        mentioned = true;
        ranges.push({ offset: entity.offset, length: entity.length });
      }
    } else if (entity.type === "text_mention" && botId && String(entity.user?.id ?? "") === botId) {
      mentioned = true;
      ranges.push({ offset: entity.offset, length: entity.length });
    }
  }
  // 正文里手打的 @username 也当 @（即使没有 entity），方便隐私模式关闭的群。
  if (botUsername && new RegExp("(^|\\s)@" + botUsername.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?=\\s|$|[，,。.!?])", "i").test(text)) {
    mentioned = true;
  }
  // 纯 @username 但无 entity 也要清理；有 entity 的按 range 删除。
  for (const range of ranges.sort((a, b) => b.offset - a.offset)) {
    text = text.slice(0, range.offset) + " " + text.slice(range.offset + range.length);
  }
  if (botUsername) {
    const pattern = new RegExp("@" + botUsername.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    text = text.replace(pattern, " ");
  }
  return { text: text.replace(/[ \t]+\n/g, "\n").replace(/[ \t]{2,}/g, " ").trim(), mentioned };
}

export type TelegramMedia = {
  kind: "image" | "audio" | "video" | "file";
  fileId: string;
  filename?: string;
  mime?: string;
  size?: number;
};

/** 把 Telegram 消息里的各类媒体归一成原始附件描述符；下载与语义处理交给父插件流程。 */
export function messageMedia(message: any): TelegramMedia[] {
  const media: TelegramMedia[] = [];
  const add = (item: TelegramMedia) => { if (item.fileId && media.length < 32) media.push(item); };
  if (Array.isArray(message?.photo) && message.photo.length) {
    const best = message.photo[message.photo.length - 1];
    if (best && typeof best.file_id === "string") add({ kind: "image", fileId: best.file_id, filename: "photo.jpg", mime: "image/jpeg", ...(best.file_size ? { size: Number(best.file_size) } : {}) });
  }
  const voice = message?.voice;
  if (voice && typeof voice.file_id === "string") {
    add({ kind: "audio", fileId: voice.file_id, filename: "voice.ogg", mime: typeof voice.mime_type === "string" ? voice.mime_type : "audio/ogg", ...(voice.file_size ? { size: Number(voice.file_size) } : {}) });
  }
  const audio = message?.audio;
  if (audio && typeof audio.file_id === "string") {
    const filename = typeof audio.file_name === "string" && audio.file_name ? audio.file_name : "audio.mp3";
    add({ kind: "audio", fileId: audio.file_id, filename, mime: typeof audio.mime_type === "string" ? audio.mime_type : guessMime(filename), ...(audio.file_size ? { size: Number(audio.file_size) } : {}) });
  }
  const video = message?.video;
  if (video && typeof video.file_id === "string") {
    const filename = typeof video.file_name === "string" && video.file_name ? video.file_name : "video.mp4";
    add({ kind: "video", fileId: video.file_id, filename, mime: typeof video.mime_type === "string" ? video.mime_type : "video/mp4", ...(video.file_size ? { size: Number(video.file_size) } : {}) });
  }
  const note = message?.video_note;
  if (note && typeof note.file_id === "string") {
    add({ kind: "video", fileId: note.file_id, filename: "video_note.mp4", mime: "video/mp4", ...(note.file_size ? { size: Number(note.file_size) } : {}) });
  }
  const doc = message?.document;
  if (doc && typeof doc.file_id === "string") {
    const filename = typeof doc.file_name === "string" && doc.file_name ? doc.file_name : "file";
    const mime = typeof doc.mime_type === "string" ? doc.mime_type : guessMime(filename);
    add({ kind: mime.startsWith("image/") ? "image" : "file", fileId: doc.file_id, filename, mime, ...(doc.file_size ? { size: Number(doc.file_size) } : {}) });
  }
  const sticker = message?.sticker;
  if (sticker && typeof sticker.file_id === "string" && sticker.is_animated !== true && sticker.is_video !== true) {
    add({ kind: "image", fileId: sticker.file_id, filename: "sticker.webp", mime: "image/webp", ...(sticker.file_size ? { size: Number(sticker.file_size) } : {}) });
  }
  return media;
}

export function imageFileIds(message: any): string[] {
  return messageMedia(message).filter((item) => item.kind === "image").map((item) => item.fileId);
}

export class TelegramClient {
  settings: Settings;
  #child: ChannelChild;
  #logger: Logger;
  #outerSignal: AbortSignal;
  #controller = new AbortController();
  #signal: AbortSignal;
  #fetch: FetchLike;
  #now: () => number;
  #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  #stopped = false;
  botId = "";
  botUsername = "";
  botName = "";
  #polling = false;

  constructor(options: TelegramClientOptions) {
    this.settings = options.settings;
    this.#child = options.child;
    this.#logger = options.logger;
    this.#outerSignal = options.signal;
    this.#signal = AbortSignal.any([options.signal, this.#controller.signal]);
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? abortableSleep;
  }

  get stopped(): boolean { return this.#stopped; }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    try { this.#controller.abort(abortError()); } catch { /* 已取消 */ }
  }

  async start(): Promise<void> {
    if (!this.settings.enabled) { await this.#child.report("disabled", "插件已停用"); return; }
    const check = configured(this.settings);
    if (!check.ok) { await this.#child.report("error", check.reason ?? "连接配置无效"); return; }
    await this.#child.report("connecting", "正在连接 Telegram Bot API");
    void this.#run().catch((error: any) => {
      if (this.#stopped || this.#outerSignal.aborted) return;
      this.#logger.warn("Telegram 轮询循环异常退出：" + safeError(error, this.settings.botToken));
    });
  }

  async #api(method: string, params: Record<string, unknown>, requestSignal?: AbortSignal, timeoutMs = this.settings.requestTimeoutMs): Promise<any> {
    const signal = AbortSignal.any([
      this.#signal,
      ...(requestSignal ? [requestSignal] : []),
      AbortSignal.timeout(Math.max(1000, timeoutMs)),
    ]);
    const response = await this.#fetch(this.settings.apiBase + "/bot" + this.settings.botToken + "/" + method, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params ?? {}),
      signal,
    });
    let payload: any = null;
    try { payload = await response.json(); } catch { /* 非 JSON 响应 */ }
    if (!response.ok) {
      const description = payload && typeof payload.description === "string" ? payload.description : "HTTP " + response.status;
      throw new Error("Telegram " + method + " 失败：" + description);
    }
    if (!payload || payload.ok !== true) {
      const description = payload && typeof payload.description === "string" ? payload.description : "未知错误";
      throw new Error("Telegram " + method + " 失败：" + description);
    }
    return payload.result;
  }

  async #run(): Promise<void> {
    let backoff = 1000;
    while (!this.#stopped) {
      try {
        const me = await this.#api("getMe", {});
        if (this.#stopped) return;
        this.botId = me && me.id !== undefined ? String(me.id) : "";
        this.botUsername = me && typeof me.username === "string" ? me.username : "";
        this.botName = me && typeof me.first_name === "string" ? me.first_name : "";
        const identity = (this.botName || "Telegram Bot") +
          (this.botUsername ? "（@" + this.botUsername + "）" : "") + (this.botId ? " · " + this.botId : "");
        await this.#child.report("online", "长轮询已连接", identity);
        backoff = 1000;
        await this.#pollLoop();
      } catch (error: any) {
        if (this.#stopped || this.#outerSignal.aborted) return;
        const detail = safeError(error, this.settings.botToken);
        await this.#child.report("error", detail);
        this.#logger.warn("Telegram 连接/轮询失败：" + detail);
      }
      if (this.#stopped) return;
      await this.#child.report("reconnecting", "将在 " + Math.round(backoff / 1000) + " 秒后重试").catch(() => undefined);
      try { await this.#sleep(backoff, this.#signal); }
      catch { return; }
      backoff = Math.min(60000, backoff * 2);
    }
  }

  async #pollLoop(): Promise<void> {
    if (this.#polling) return;
    this.#polling = true;
    let offset = 0;
    try {
      while (!this.#stopped) {
        const updates = await this.#api("getUpdates", {
          offset: offset > 0 ? offset : undefined,
          timeout: this.settings.pollTimeoutSec,
          allowed_updates: ["message"],
        }, undefined, this.settings.pollTimeoutSec * 1000 + this.settings.requestTimeoutMs);
        if (this.#stopped) return;
        if (!Array.isArray(updates)) continue;
        for (const update of updates) {
          if (update && Number.isInteger(update.update_id)) offset = Math.max(offset, update.update_id + 1);
          try { await this.handleUpdate(update); }
          catch (error: any) { this.#logger.warn("处理 Telegram 更新失败：" + safeError(error, this.settings.botToken)); }
        }
      }
    } finally {
      this.#polling = false;
    }
  }

  async handleUpdate(update: any): Promise<void> {
    const message = update?.message;
    if (!message || typeof message !== "object" || !message.chat || !message.from) return;
    const chat = message.chat;
    const from = message.from;
    if (from.is_bot === true) return;
    if (this.botId && String(from.id ?? "") === this.botId) return;
    const kind: "direct" | "group" = chat.type === "private" ? "direct" : "group";
    if (kind === "group" && chat.type !== "group" && chat.type !== "supergroup") return;
    const conversationId = String(chat.id ?? "");
    const senderId = String(from.id ?? "");
    if (!conversationId || !senderId || !message.message_id) return;
    const extracted = extractTelegramText(message, this.botId, this.botUsername);
    const media = messageMedia(message);
    const hasMedia = media.length > 0;
    const rawText = typeof message.text === "string" ? message.text : typeof message.caption === "string" ? message.caption : "";
    const atMentioned = kind === "group" ? extracted.mentioned : false;
    let mentioned = atMentioned;
    if (kind === "group" && !mentioned && isBotCalled(rawText, [this.botName, this.botUsername])) mentioned = true;
    let replyTo = "";
    let quote: HubQuote | undefined;
    const replied = message.reply_to_message && typeof message.reply_to_message === "object" ? message.reply_to_message : null;
    if (replied) {
      const repliedFrom = replied.from && typeof replied.from === "object" ? replied.from : null;
      const repliedSenderId = repliedFrom && repliedFrom.id !== undefined ? String(repliedFrom.id) : "";
      const repliedMessageId = replied.message_id !== undefined ? String(replied.message_id).slice(0, 64) : "";
      replyTo = repliedMessageId;
      const repliedSelf = Boolean((this.botId && repliedSenderId === this.botId) ||
        (this.botUsername && repliedFrom && typeof repliedFrom.username === "string" && repliedFrom.username.toLowerCase() === this.botUsername.toLowerCase()));
      if (kind === "group" && repliedSelf) mentioned = true;
      const repliedText = extractTelegramText(replied, this.botId, this.botUsername).text;
      const repliedMedia = messageMedia(replied).length > 0;
      const quoteText = truncateText(repliedText || (typeof replied.caption === "string" ? replied.caption : ""), 500);
      if (repliedMessageId && (quoteText || repliedMedia || repliedSenderId)) {
        quote = {
          ...(repliedMessageId ? { messageId: repliedMessageId } : {}),
          ...(repliedSenderId ? { senderId: repliedSenderId } : {}),
          ...(repliedFrom ? { senderName: displayName(repliedFrom) } : {}),
          ...(quoteText ? { text: quoteText } : {}),
          ...(repliedMedia ? { hasMedia: true } : {}),
        };
      }
    }
    await this.#child.deliver({
      kind,
      conversationId,
      senderId,
      senderName: displayName(from),
      messageId: String(message.message_id),
      text: extracted.text,
      mentioned,
      atMentioned,
      hasMedia,
      ...(quote ? { quote } : {}),
      ...(replyTo ? { replyTo } : {}),
      timestamp: Number.isFinite(Number(message.date)) && Number(message.date) > 0 ? Number(message.date) * 1000 : this.#now(),
    }, {
      collectAttachments: hasMedia ? (limits) => this.#collectAttachments(media, limits) : undefined,
    });
  }

  async #downloadFile(fileId: string, limit: number): Promise<Uint8Array | null> {
    if (limit <= 0) return null;
    try {
      const file = await this.#api("getFile", { file_id: fileId });
      const filePath = file && typeof file.file_path === "string" ? file.file_path : "";
      if (!filePath) return null;
      if (Number(file.file_size) > limit) return null;
      const url = this.settings.apiBase + "/file/bot" + this.settings.botToken + "/" + filePath;
      return await fetchBinary(url, { signal: this.#signal, maxBytes: limit, fetch: this.#fetch });
    } catch (error: any) {
      this.#logger.warn("下载 Telegram 媒体失败：" + safeError(error, this.settings.botToken));
      return null;
    }
  }

  async #collectAttachments(media: TelegramMedia[], limits: HubMediaLimits): Promise<HubAttachment[]> {
    const attachments: HubAttachment[] = [];
    const max = Math.max(0, limits.maxAttachments ?? 32);
    for (const item of media) {
      if (this.#signal.aborted || attachments.length >= max) break;
      if (item.kind === "video") {
        let data: Uint8Array | null = null;
        if (limits.video > 0 && !(item.size && item.size > limits.video)) data = await this.#downloadFile(item.fileId, limits.video);
        attachments.push({
          kind: "video",
          ...(item.filename ? { filename: item.filename } : {}),
          ...(item.mime ? { mime: item.mime } : {}),
          ...(item.size ? { size: item.size } : {}),
          ...(data ? { data } : {}),
        });
        continue;
      }
      const limit = item.kind === "image" ? limits.image : item.kind === "audio" ? limits.audio : limits.file;
      if (item.size && item.size > limit) {
        if (item.kind !== "image") attachments.push({ kind: item.kind, ...(item.filename ? { filename: item.filename } : {}), ...(item.mime ? { mime: item.mime } : {}), size: item.size });
        continue;
      }
      const data = await this.#downloadFile(item.fileId, limit);
      if (!data) {
        if (item.kind !== "image") attachments.push({ kind: item.kind, ...(item.filename ? { filename: item.filename } : {}), ...(item.mime ? { mime: item.mime } : {}), ...(item.size ? { size: item.size } : {}) });
        continue;
      }
      attachments.push({
        kind: item.kind, data,
        ...(item.filename ? { filename: item.filename } : {}),
        ...(item.mime ? { mime: item.mime } : {}),
        ...(item.size ? { size: item.size } : {}),
      });
    }
    return attachments;
  }

  async #sendPhoto(chatId: string, image: { mime?: string; base64: string; filename?: string }, replyTo: string | undefined, signal: AbortSignal): Promise<void> {
    const bytes = Buffer.from(image.base64, "base64");
    if (!bytes.length) return;
    const mime = image.mime || "image/png";
    const ext = /jpeg|jpg/i.test(mime) ? "jpg" : /webp/i.test(mime) ? "webp" : "png";
    const form = new FormData();
    form.append("chat_id", chatId);
    form.append("photo", new Blob([new Uint8Array(bytes)], { type: mime }), image.filename || "reply." + ext);
    if (typeof replyTo === "string" && /^\d{1,20}$/.test(replyTo)) {
      form.append("reply_to_message_id", replyTo);
      form.append("allow_sending_without_reply", "true");
    }
    const requestSignal = AbortSignal.any([
      this.#signal, signal, AbortSignal.timeout(Math.max(1000, this.settings.requestTimeoutMs)),
    ]);
    try {
      const response = await this.#fetch(this.settings.apiBase + "/bot" + this.settings.botToken + "/sendPhoto", {
        method: "POST",
        body: form,
        signal: requestSignal,
      });
      const payload: any = await response.json().catch(() => null);
      if (!response.ok || !payload || payload.ok !== true) {
        const description = payload && typeof payload.description === "string" ? payload.description : "HTTP " + response.status;
        throw new Error("Telegram sendPhoto 失败：" + description);
      }
    } catch (error: any) {
      throw new Error(safeError(error, this.settings.botToken));
    }
  }

  async #sendAudio(chatId: string, voice: { mime: string; base64: string }, replyTo: string | undefined, signal: AbortSignal): Promise<void> {
    const bytes = Buffer.from(voice.base64, "base64");
    if (!bytes.length) return;
    const ext = /mpeg|mp3/i.test(voice.mime) ? "mp3" : /ogg|opus/i.test(voice.mime) ? "ogg" : /mp4|m4a/i.test(voice.mime) ? "m4a" : "wav";
    const form = new FormData();
    form.append("chat_id", chatId);
    form.append("audio", new Blob([new Uint8Array(bytes)], { type: voice.mime }), "reply." + ext);
    if (typeof replyTo === "string" && /^\d{1,20}$/.test(replyTo)) {
      form.append("reply_to_message_id", replyTo);
      form.append("allow_sending_without_reply", "true");
    }
    const requestSignal = AbortSignal.any([
      this.#signal, signal, AbortSignal.timeout(Math.max(1000, this.settings.requestTimeoutMs)),
    ]);
    try {
      const response = await this.#fetch(this.settings.apiBase + "/bot" + this.settings.botToken + "/sendAudio", {
        method: "POST",
        body: form,
        signal: requestSignal,
      });
      const payload: any = await response.json().catch(() => null);
      if (!response.ok || !payload || payload.ok !== true) {
        const description = payload && typeof payload.description === "string" ? payload.description : "HTTP " + response.status;
        throw new Error("Telegram sendAudio 失败：" + description);
      }
    } catch (error: any) {
      throw new Error(safeError(error, this.settings.botToken));
    }
  }

  async send(message: HostOutgoingMessage, options: { signal: AbortSignal }, plan?: HubOutboundPlan): Promise<void> {
    if (this.#stopped) throw new Error("Telegram 子插件已停止");
    const text = stripSourceLabels(typeof plan?.text === "string" ? plan.text : String(message?.text ?? ""));
    const voice = plan?.voice && typeof plan.voice.base64 === "string" && plan.voice.base64 ? plan.voice : undefined;
    const images = Array.isArray(plan?.images)
      ? plan.images.filter((item) => item && typeof item.base64 === "string" && item.base64)
      : [];
    if (!text.trim() && !voice && !images.length) return;
    const target = parsePeer(message.peer);
    if (!target) throw new Error("peer 格式无效：" + message.peer + "（应为 direct:<chat_id> 或 group:<chat_id>[:<member>]）");
    if (!/^-?\d{1,20}$/.test(target.conversationId)) throw new Error("Telegram 会话 ID 无效：" + target.conversationId);
    const replyTo = typeof message.replyTo === "string" && /^\d{1,20}$/.test(message.replyTo) ? message.replyTo : undefined;
    let replyUsed = false;
    let voiceSent = false;
    if (voice) {
      options.signal.throwIfAborted();
      await this.#sendAudio(target.conversationId, voice, replyTo, options.signal);
      voiceSent = true;
      replyUsed = Boolean(replyTo);
    }
    for (const image of images) {
      options.signal.throwIfAborted();
      await this.#sendPhoto(target.conversationId, image, replyUsed ? undefined : replyTo, options.signal);
      if (replyTo) replyUsed = true;
    }
    if (!text.trim()) return;
    const chunks = splitText(text, MESSAGE_MAX_CHARS);
    for (let index = 0; index < chunks.length; index += 1) {
      options.signal.throwIfAborted();
      const payload: Record<string, unknown> = { chat_id: target.conversationId, text: chunks[index] };
      if (!voiceSent && index === 0 && replyTo && !replyUsed) {
        payload.reply_to_message_id = Number(replyTo);
        payload.allow_sending_without_reply = true;
        replyUsed = true;
      }
      try {
        await this.#api("sendMessage", payload, options.signal);
      } catch (error: any) {
        throw new Error(safeError(error, this.settings.botToken));
      }
    }
  }
}

/** 一次性验证令牌：调用 getMe 即可。 */
export async function testTelegram(settings: Settings, fetchLike?: FetchLike): Promise<{ ok: boolean; detail: string }> {
  const check = configured(settings);
  if (!check.ok) return { ok: false, detail: check.reason ?? "配置无效" };
  try {
    const doFetch = fetchLike ?? fetch;
    const response = await doFetch(settings.apiBase + "/bot" + settings.botToken + "/getMe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(Math.max(2000, settings.requestTimeoutMs)),
    });
    const payload: any = await response.json().catch(() => null);
    if (!response.ok || !payload?.ok) {
      const description = payload && typeof payload.description === "string" ? payload.description : "HTTP " + response.status;
      return { ok: false, detail: safeError("Telegram getMe 失败：" + description, settings.botToken) };
    }
    const me = payload.result ?? {};
    const name = (typeof me.first_name === "string" ? me.first_name : "Telegram Bot") + (me.username ? "（@" + me.username + "）" : "");
    return { ok: true, detail: "连接成功：" + name + (me.id !== undefined ? " · " + me.id : "") };
  } catch (error: any) {
    return { ok: false, detail: safeError(error, settings.botToken) };
  }
}
