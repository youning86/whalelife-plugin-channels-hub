/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * QQ 子插件的 OneBot 连接与协议适配：
 *   入站：OneBot 事件 → 归一化成文本 + 原始媒体引用 → 父插件过闸 → 按 limits 收集文本/图片/音频/文件/视频
 *         交给父插件统一处理（ASR、文件解码、视频占位等）→ 父插件最终 dispatch 交给宿主；
 *   出站：出站文本先经父插件 prepareOutbound 得到文本/语音计划 → 按 peer 调 OneBot 动作，长文本自动切分。
 * 这里不做白名单、@ 规则、限频、历史、ASR/TTS 或文件解析。
 */
import type { ChannelChild, DeliverResult } from "../../../shared/child-runtime.ts";
import type { HostOutgoingMessage } from "../../../shared/context.ts";
import type { HubAttachment, HubMediaLimits, HubOutboundPlan, HubQuote } from "../../../shared/contract.ts";
import { decodeBase64Image, fetchBinary, fetchImage, guessMime, type FetchLike } from "../../../shared/media.ts";
import { isBotCalled, parsePeer, splitText, stripSourceLabels, truncateText } from "../../../shared/text.ts";
import { configured, type Settings } from "./config.ts";
import { OneBotConnection, type LinkStatus, type SocketFactory, type Timers } from "./connection.ts";
import { describeSegments, normalizeEvent, recordSegment, segmentsOf, textSegment, type FileRef, type Incoming, type MediaRef, type Segment } from "./onebot.ts";

const MESSAGE_MAX_CHARS = 3000;
const IMAGE_LIMIT_COUNT = 16;

type Logger = { info(message: string, detail?: unknown): void; warn(message: string, detail?: unknown): void; error(message: string, detail?: unknown): void };

export type Login = { userId: string; nickname: string };

export type QQClientOptions = {
  settings: Settings;
  child: ChannelChild;
  logger: Logger;
  signal: AbortSignal;
  makeSocket?: SocketFactory;
  timers?: Timers;
  fetch?: FetchLike;
  now?: () => number;
};

function decodeBase64Bytes(file: string, limit: number): Uint8Array | null {
  if (typeof file !== "string" || !file.startsWith("base64://")) return null;
  const raw = file.slice("base64://".length);
  if (raw.length > Math.ceil(Math.max(0, limit) / 3) * 4 + 8) return null;
  try {
    const buffer = Buffer.from(raw, "base64");
    return buffer.length && buffer.length <= limit ? new Uint8Array(buffer) : null;
  } catch { return null; }
}

function fileNameOf(value: string): string {
  const clean = String(value ?? "").split(/[?#]/)[0];
  if (clean.startsWith("base64://") || clean.length > 400) return "";
  const base = clean.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? "";
  return base.length > 120 ? "" : base;
}

export class QQClient {
  settings: Settings;
  #child: ChannelChild;
  #logger: Logger;
  #signal: AbortSignal;
  #makeSocket: SocketFactory | undefined;
  #timers: Timers | undefined;
  #fetch: FetchLike | undefined;
  #now: () => number;
  #connection: OneBotConnection | null = null;
  #login: Login | null = null;
  #stopped = false;
  /** 最近由本账号发出的消息 ID（有界），用于回复自己的消息时即使 get_msg 不可用也能识别为 @。 */
  #sentIds = new Set<string>();

  constructor(options: QQClientOptions) {
    this.settings = options.settings;
    this.#child = options.child;
    this.#logger = options.logger;
    this.#signal = options.signal;
    this.#makeSocket = options.makeSocket;
    this.#timers = options.timers;
    this.#fetch = options.fetch;
    this.#now = options.now ?? Date.now;
  }

  get connection(): OneBotConnection | null { return this.#connection; }
  get login(): Login | null { return this.#login; }

  async start(): Promise<void> {
    if (this.#stopped) return;
    if (!this.settings.enabled) {
      await this.#child.report("disabled", "插件已停用");
      return;
    }
    const check = configured(this.settings);
    if (!check.ok) {
      await this.#child.report("error", check.reason ?? "连接配置无效");
      return;
    }
    const connection = new OneBotConnection({
      url: () => this.settings.wsUrl,
      token: () => this.settings.accessToken,
      reconnectMaxMs: this.settings.reconnectMaxMs,
      requestTimeoutMs: this.settings.requestTimeoutMs,
      heartbeatMs: this.settings.heartbeatMs,
      ...(this.#makeSocket ? { makeSocket: this.#makeSocket } : {}),
      ...(this.#timers ? { timers: this.#timers } : {}),
      now: this.#now,
      logger: this.#logger,
      onEvent: (raw) => { void this.#onEvent(raw).catch((error: any) => this.#logger.warn("处理 OneBot 事件失败：" + String(error?.message ?? error))); },
      onRecall: (recall) => {
        const child = this.#child as any;
        if (typeof child.revoke === "function") {
          void Promise.resolve(child.revoke(recall.messageId, recall.groupId || undefined)).catch((error: any) => {
            this.#logger.warn("QQ 撤回清理失败：" + String(error?.message ?? error));
          });
        }
      },
      onStatus: (status, detail) => { void this.#onStatus(status, detail ?? ""); },
      onOnline: () => { void this.#fetchLogin(); },
    });
    this.#connection = connection;
    connection.start();
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    const connection = this.#connection;
    this.#connection = null;
    try { connection?.stop(); } catch { /* 已停止 */ }
    this.#login = null;
  }

  #ownId(): string {
    return this.settings.selfId || this.#login?.userId || "";
  }

  #rememberSent(value: unknown): void {
    if (typeof value !== "string" && typeof value !== "number") return;
    const id = String(value).trim().slice(0, 64);
    if (!id) return;
    this.#sentIds.delete(id);
    this.#sentIds.add(id);
    if (this.#sentIds.size > 500) {
      const oldest = this.#sentIds.values().next().value;
      if (oldest !== undefined) this.#sentIds.delete(oldest);
    }
  }

  /** 回复/引用 Bot 的消息时读取被引用消息（OneBot get_msg，尽力而为；失败不影响入站）。 */
  #fetchQuotedMessage(messageId: string): Promise<{ senderId: string; senderName: string; text: string; hasMedia: boolean } | null> {
    const connection = this.#connection;
    if (!connection) return Promise.resolve(null);
    const params = { message_id: /^\d{1,16}$/.test(messageId) ? Number(messageId) : messageId };
    const timeoutMs = Math.max(500, Math.min(3000, this.settings.requestTimeoutMs || 3000));
    return connection.request("get_msg", params, timeoutMs).then((data: any) => {
      if (!data || typeof data !== "object") return null;
      const sender = data.sender && typeof data.sender === "object" ? data.sender : {};
      const senderId = sender.user_id !== undefined ? String(sender.user_id)
        : data.user_id !== undefined ? String(data.user_id) : "";
      const senderName = String(sender.card || sender.nickname || "").slice(0, 80);
      const base = data.message ?? data.raw_message ?? "";
      const described = describeSegments(segmentsOf(base));
      let text = described.text;
      if (!text && typeof data.raw_message === "string") text = describeSegments(segmentsOf(data.raw_message)).text;
      const hasMedia = described.images.length + described.voices.length + described.videos.length + described.files.length > 0;
      return { senderId, senderName, text, hasMedia };
    }).catch((error: any) => {
      this.#logger.warn("读取被引用 QQ 消息失败（按普通引用继续）：" + String(error?.message ?? error));
      return null;
    });
  }

  async #onStatus(status: LinkStatus, detail: string): Promise<void> {
    if (this.#stopped) return;
    const identity = this.#login ? this.#login.nickname + "（" + this.#login.userId + "）" : "";
    try { await this.#child.report(status, detail, identity); }
    catch { /* report 自己会记录日志 */ }
  }

  async #fetchLogin(): Promise<void> {
    const connection = this.#connection;
    if (!connection || this.#stopped) return;
    try {
      const info = await connection.request("get_login_info", {});
      const userId = info && typeof info === "object" && info.user_id !== undefined ? String(info.user_id) : "";
      const nickname = info && typeof info === "object" && typeof info.nickname === "string" ? info.nickname : "";
      if (userId) {
        this.#login = { userId, nickname };
        const identity = (nickname || "QQ") + "（" + userId + "）";
        await this.#onStatus("online", "已连接到 OneBot");
        if (!this.#stopped) await this.#child.report("online", "已连接到 OneBot", identity);
      }
    } catch (error: any) {
      this.#logger.warn("读取 OneBot 登录信息失败（不影响收发）：" + String(error?.message ?? error));
    }
  }

  /** 按类型走 URL / base64 / OneBot 动作兜底，取一段受大小上限约束的原始字节。 */
  async #refBytes(ref: { url: string; file: string }, kind: "image" | "record" | "file", limit: number): Promise<Uint8Array | null> {
    if (limit <= 0) return null;
    const fetcher = this.#fetch;
    if (ref.url && /^https?:\/\//i.test(ref.url)) {
      const bytes = await fetchBinary(ref.url, { signal: this.#signal, maxBytes: limit, ...(fetcher ? { fetch: fetcher } : {}) });
      if (bytes) return bytes;
    }
    if (ref.file) {
      if (ref.file.startsWith("base64://")) {
        const bytes = decodeBase64Bytes(ref.file, limit);
        if (bytes) return bytes;
      } else if (/^https?:\/\//i.test(ref.file)) {
        const bytes = await fetchBinary(ref.file, { signal: this.#signal, maxBytes: limit, ...(fetcher ? { fetch: fetcher } : {}) });
        if (bytes) return bytes;
      }
    }
    if (!ref.file) return null;
    try {
      const connection = this.#connection;
      if (!connection) return null;
      let data: any = null;
      if (kind === "image") data = await connection.request("get_image", { file: ref.file, file_id: ref.file });
      else if (kind === "record") data = await connection.request("get_record", { file: ref.file, file_id: ref.file, out_format: "wav" });
      else data = await connection.request("get_file", { file: ref.file, file_id: ref.file });
      if (!data || typeof data !== "object") return null;
      const url = typeof data.url === "string" ? data.url : "";
      const base64 = typeof data.base64 === "string" ? data.base64 : "";
      if (url && /^https?:\/\//i.test(url)) {
        const bytes = await fetchBinary(url, { signal: this.#signal, maxBytes: limit, ...(fetcher ? { fetch: fetcher } : {}) });
        if (bytes) return bytes;
      }
      if (base64) {
        const bytes = decodeBase64Bytes("base64://" + base64, limit);
        if (bytes) return bytes;
      }
      if (typeof data.file === "string" && data.file.startsWith("base64://")) return decodeBase64Bytes(data.file, limit);
    } catch (error: any) {
      this.#logger.warn("OneBot 媒体兜底动作失败：" + String(error?.message ?? error));
    }
    return null;
  }

  async #imageBytes(ref: MediaRef, limit: number): Promise<Uint8Array | null> {
    const fetcher = this.#fetch;
    if (limit <= 0) return null;
    if (ref.url && /^https?:\/\//i.test(ref.url)) {
      const image = await fetchImage(ref.url, { signal: this.#signal, fetch: fetcher });
      if (image) return image.data;
    }
    if (ref.file) {
      if (ref.file.startsWith("base64://")) {
        const image = decodeBase64Image(ref.file);
        if (image) return image.data;
      } else if (/^https?:\/\//i.test(ref.file)) {
        const image = await fetchImage(ref.file, { signal: this.#signal, fetch: fetcher });
        if (image) return image.data;
      }
    }
    const bytes = await this.#refBytes({ url: "", file: ref.file }, "image", Math.min(limit, 4 * 1024 * 1024));
    return bytes;
  }

  async #collectAttachments(incoming: Incoming, limits: HubMediaLimits): Promise<HubAttachment[]> {
    const attachments: HubAttachment[] = [];
    const max = Math.max(0, limits.maxAttachments ?? 32);
    const push = (item: HubAttachment): boolean => {
      if (attachments.length >= max) return false;
      attachments.push(item);
      return true;
    };

    // 音频：原始字节 + 元数据一起交给父插件；失败/超限时只带元数据，父插件会保留 [语音] 占位。
    for (const ref of incoming.voices) {
      if (this.#signal.aborted || attachments.length >= max) break;
      const filename = fileNameOf(ref.file) || fileNameOf(ref.url);
      const mime = guessMime(filename || ref.file || ref.url);
      const data = await this.#refBytes(ref, "record", limits.audio);
      push({ kind: "audio", ...(mime !== "application/octet-stream" ? { mime } : {}), ...(filename ? { filename } : {}), ...(data ? { data } : {}) });
    }
    // 文件：按父插件给的上限下载；超限/失败只传元数据，父插件根据上限决定占位或读取文本。
    for (const ref of incoming.files) {
      if (this.#signal.aborted || attachments.length >= max) break;
      const filename = ref.name || fileNameOf(ref.file) || fileNameOf(ref.url) || "文件";
      const mime = guessMime(filename);
      const declared = typeof ref.size === "number" && ref.size > 0 ? ref.size : undefined;
      let data: Uint8Array | null = null;
      if (!declared || declared <= limits.file) data = await this.#refBytes(ref, "file", limits.file);
      push({
        kind: "file",
        filename,
        ...(mime !== "application/octet-stream" ? { mime } : {}),
        ...(declared ? { size: declared } : {}),
        ...(data ? { data } : {}),
      });
    }
    // 视频：在 maxVideoBytes 内下载原始字节，交给父插件尝试用「听说读写」处理或缓存路径。
    for (const ref of incoming.videos) {
      if (this.#signal.aborted || attachments.length >= max) break;
      const filename = fileNameOf(ref.file) || fileNameOf(ref.url);
      const mime = guessMime(filename);
      let data: Uint8Array | null = null;
      if (limits.video > 0) data = await this.#refBytes(ref, "file", limits.video);
      push({ kind: "video", ...(mime.startsWith("video/") ? { mime } : {}), ...(filename ? { filename } : {}), ...(data ? { data } : {}) });
    }
    // 图片：只有真正通过魔数校验的才作为附件；最多 16 张。
    let imageCount = 0;
    for (const ref of incoming.images) {
      if (this.#signal.aborted || attachments.length >= max || imageCount >= IMAGE_LIMIT_COUNT) break;
      const bytes = await this.#imageBytes(ref, limits.image);
      if (!bytes) continue;
      const mime = guessMime(fileNameOf(ref.file) || fileNameOf(ref.url));
      if (push({ kind: "image", ...(mime.startsWith("image/") ? { mime } : {}), data: bytes })) imageCount += 1;
    }
    return attachments;
  }

  async #onEvent(raw: any): Promise<void> {
    if (this.#stopped) return;
    const ownId = this.#ownId();
    const incoming = normalizeEvent(raw, { selfId: ownId || undefined, reportSelf: false, now: this.#now });
    if (!incoming) return;
    if (incoming.eventId === undefined || incoming.eventId === "") return;
    const atMentioned = incoming.kind === "group" && Boolean(ownId) && incoming.atQq.includes(ownId);
    let mentioned = atMentioned;
    const conversationId = incoming.kind === "group" ? incoming.groupId : incoming.userId;
    let replyTo = incoming.replyId;
    let quote: HubQuote | undefined;
    if (incoming.kind === "group" && replyTo) {
      if (ownId && incoming.replyQq && incoming.replyQq === ownId) mentioned = true;
      if (this.#sentIds.has(replyTo)) mentioned = true;
      const quoted = await this.#fetchQuotedMessage(replyTo);
      if (quoted) {
        if (!mentioned && ownId && quoted.senderId === ownId) mentioned = true;
        const text = truncateText(quoted.text, 500);
        if (text || quoted.hasMedia || quoted.senderId) {
          quote = {
            messageId: replyTo,
            ...(quoted.senderId ? { senderId: quoted.senderId } : {}),
            ...(quoted.senderName ? { senderName: quoted.senderName } : {}),
            ...(text ? { text } : {}),
            ...(quoted.hasMedia ? { hasMedia: true } : {}),
          };
        }
      }
    }
    if (!mentioned && incoming.kind === "group") {
      const names = [this.#login?.nickname ?? ""];
      if (isBotCalled(incoming.text, names)) mentioned = true;
    }
    if (!replyTo && !incoming.replyId) replyTo = "";
    const hasMedia = incoming.images.length + incoming.voices.length + incoming.videos.length + incoming.files.length > 0;
    const event = {
      kind: incoming.kind,
      conversationId,
      senderId: incoming.userId,
      senderName: incoming.nickname || incoming.card || "",
      messageId: incoming.eventId,
      text: incoming.text,
      mentioned,
      atMentioned,
      fromSelf: Boolean(ownId) && incoming.userId === ownId,
      hasMedia,
      ...(quote ? { quote } : {}),
      ...(replyTo ? { replyTo } : {}),
      timestamp: incoming.timestamp > 0 ? incoming.timestamp * 1000 : this.#now(),
    };
    const result: DeliverResult = await this.#child.deliver(event, {
      collectAttachments: hasMedia ? (limits) => this.#collectAttachments(incoming, limits) : undefined,
    });
    if (result.action === "drop" && result.reason === "failed") {
      this.#logger.warn("QQ 入站消息未能交给宿主", { reason: result.reason });
    }
  }

  /** 宿主 adapter.send：按父插件准备计划发送语音/文本（direct:<id> / group:<id>[:<member>]）。 */
  async send(message: HostOutgoingMessage, options: { signal: AbortSignal }, plan?: HubOutboundPlan): Promise<void> {
    if (this.#stopped) throw new Error("QQ 子插件已停止");
    const text = stripSourceLabels(typeof plan?.text === "string" ? plan.text : String(message?.text ?? ""));
    const voice = plan?.voice && typeof plan.voice.base64 === "string" && plan.voice.base64 ? plan.voice : undefined;
    const images = Array.isArray(plan?.images)
      ? plan.images.filter((item) => item && typeof item.base64 === "string" && item.base64)
      : [];
    if (!text.trim() && !voice && !images.length) return;
    const target = parsePeer(message.peer);
    if (!target) throw new Error("peer 格式无效：" + message.peer + "（应为 direct:<QQ号> 或 group:<群号>[:<QQ号>]）");
    const replyTo = !voice && typeof message.replyTo === "string" && message.replyTo && message.replyTo.length <= 64 ? message.replyTo : "";
    let replyUsed = Boolean(voice);
    if (voice) {
      options.signal.throwIfAborted();
      await this.#call(target, [recordSegment("base64://" + voice.base64)]);
    }
    for (const image of images) {
      options.signal.throwIfAborted();
      const segments: Segment[] = [];
      if (!replyUsed && replyTo) { segments.push({ type: "reply", data: { id: replyTo } }); replyUsed = true; }
      segments.push({ type: "image", data: { file: "base64://" + image.base64 } });
      await this.#call(target, segments);
    }
    if (!text.trim()) return;
    const chunks = splitText(text, MESSAGE_MAX_CHARS);
    for (let index = 0; index < chunks.length; index += 1) {
      options.signal.throwIfAborted();
      const segments: Segment[] = [];
      if (!replyUsed && index === 0 && replyTo) {
        segments.push({ type: "reply", data: { id: replyTo } });
        replyUsed = true;
      }
      segments.push(textSegment(chunks[index]));
      await this.#call(target, segments);
    }
  }

  async #call(target: NonNullable<ReturnType<typeof parsePeer>>, segments: Segment[]): Promise<void> {
    const connection = this.#connection;
    if (!connection) throw new Error("OneBot 尚未连接");
    let response: any;
    if (target.kind === "direct") {
      if (!/^\d{1,20}$/.test(target.conversationId)) throw new Error("QQ 单聊目标无效：" + target.conversationId);
      response = await connection.request("send_private_msg", { user_id: Number(target.conversationId), message: segments, auto_escape: false });
    } else {
      if (!/^\d{1,20}$/.test(target.conversationId)) throw new Error("QQ 群聊目标无效：" + target.conversationId);
      response = await connection.request("send_group_msg", { group_id: Number(target.conversationId), message: segments, auto_escape: false });
    }
    if (response && typeof response === "object" && response.message_id !== undefined) this.#rememberSent(response.message_id);
  }
}

/** 一次性验证地址与令牌：连上并拿到 get_login_info 即通过。 */
export async function testConnection(settings: Settings): Promise<{ ok: boolean; detail: string }> {
  return await new Promise((resolve) => {
    let settled = false;
    let connection: OneBotConnection | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (ok: boolean, detail: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { connection?.stop(); } catch { /* 已停止 */ }
      resolve({ ok, detail });
    };
    connection = new OneBotConnection({
      url: () => settings.wsUrl,
      token: () => settings.accessToken,
      reconnectMaxMs: 2000,
      requestTimeoutMs: settings.requestTimeoutMs,
      heartbeatMs: 60000,
      onEvent: () => undefined,
      onStatus: (status, detail) => {
        if (status === "error") { finish(false, detail || "连接失败"); return; }
        if (status !== "online") return;
        void (async () => {
          try {
            const info = await connection!.request("get_login_info", {});
            const userId = info && typeof info === "object" && info.user_id !== undefined ? String(info.user_id) : "";
            const nickname = info && typeof info === "object" && typeof info.nickname === "string" ? info.nickname : "";
            finish(true, userId ? "连接成功：" + nickname + "（" + userId + "）" : "连接成功：已收到动作响应");
          } catch (error: any) {
            finish(false, "已连上但动作链路不通：" + String(error?.message ?? error));
          }
        })();
      },
    });
    timer = setTimeout(() => finish(false, "连接超时：10 秒内没有连上 WebSocket"), 10000);
    connection.start();
  });
}
