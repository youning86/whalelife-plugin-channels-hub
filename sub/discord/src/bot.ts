/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * Discord Gateway + REST 适配（零依赖，使用 Node 24 内置 WebSocket 与 fetch）：
 *   - Gateway：Hello → Identify / Resume，心跳，READY / RESUMED / MESSAGE_CREATE，断线退避重连；
 *   - REST：GET /gateway/bot、GET /users/@me、POST /channels/{id}/messages；
 *   - 入站归一化后交给父插件过闸，放行后才下载图片附件。
 * 不在这里做白名单、@ 规则、限频、历史或权限策略。
 */
import type { ChannelChild } from "../../../shared/child-runtime.ts";
import type { HostOutgoingMessage } from "../../../shared/context.ts";
import type { HubAttachment, HubMediaLimits, HubOutboundPlan, HubQuote } from "../../../shared/contract.ts";
import { fetchBinary, guessMime, type FetchLike } from "../../../shared/media.ts";
import { cleanInboundText, isBotCalled, parsePeer, splitText, stripSourceLabels, truncateText } from "../../../shared/text.ts";
import { configured, DEFAULT_INTENTS, type Settings } from "./config.ts";

const MESSAGE_MAX_CHARS = 1900;
const MEDIA_LIMIT_COUNT = 32;

type Logger = { info(message: string, detail?: unknown): void; warn(message: string, detail?: unknown): void; error(message: string, detail?: unknown): void };

export type GatewaySocket = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
};

export type GatewaySocketFactory = (url: string) => GatewaySocket;

export type DiscordTimers = {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

const DEFAULT_TIMERS: DiscordTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type DiscordClientOptions = {
  settings: Settings;
  child: ChannelChild;
  logger: Logger;
  signal: AbortSignal;
  fetch?: FetchLike;
  makeSocket?: GatewaySocketFactory;
  timers?: DiscordTimers;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
};

function abortError(): Error {
  const error = new Error("已取消");
  error.name = "AbortError";
  return error;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(abortError()); return; }
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = () => { cleanup(); reject(abortError()); };
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** 任何错误文本都不能带出 botToken。 */
export function safeError(error: unknown, token: string): string {
  let message = String((error as any)?.message ?? error ?? "未知错误");
  if (token) message = message.split(token).join("***");
  return message.slice(0, 300);
}

export function displayName(author: any): string {
  if (!author || typeof author !== "object") return "";
  return String(author.global_name || author.username || author.id || "").slice(0, 80);
}

/** 清理 <@botId> / <@!botId>，返回正文与是否 @ 了自己。 */
export function extractDiscordText(content: string, botId: string, mentions?: any[]): { text: string; mentioned: boolean } {
  let text = typeof content === "string" ? content : "";
  let mentioned = false;
  if (botId) {
    const token = new RegExp("<@!?" + botId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ">", "g");
    if (token.test(text)) { mentioned = true; text = text.replace(token, " "); }
  }
  if (Array.isArray(mentions) && botId && mentions.some((user) => user && String(user.id ?? "") === botId)) mentioned = true;
  text = text.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+\n/g, "\n").trim();
  return { text, mentioned };
}

export type DiscordMedia = {
  kind: "image" | "audio" | "video" | "file";
  url: string;
  filename?: string;
  mime?: string;
  size?: number;
};

/** 把 Discord 附件按 content_type / 扩展名打上图片/音频/视频/文件标签，原始字节交给父插件处理。 */
export function messageAttachments(message: any): DiscordMedia[] {
  if (!Array.isArray(message?.attachments)) return [];
  const out: DiscordMedia[] = [];
  for (const item of message.attachments) {
    if (!item || typeof item !== "object") continue;
    const contentType = typeof item.content_type === "string" ? item.content_type.toLowerCase() : "";
    const filename = typeof item.filename === "string" ? item.filename : "";
    const name = filename.toLowerCase();
    const guess = guessMime(filename);
    const kind: DiscordMedia["kind"] = contentType.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/.test(name) ? "image"
      : contentType.startsWith("audio/") || guess.startsWith("audio/") || /\.(ogg|opus|mp3|wav|m4a|aac|flac|amr|silk)$/.test(name) ? "audio"
      : contentType.startsWith("video/") || guess.startsWith("video/") || /\.(mp4|mov|webm|mkv)$/.test(name) ? "video"
      : "file";
    const url = typeof item.url === "string" && /^https?:\/\//i.test(item.url) ? item.url
      : typeof item.proxy_url === "string" && /^https?:\/\//i.test(item.proxy_url) ? item.proxy_url : "";
    if (!url) continue;
    const mime = contentType || guess;
    out.push({
      kind, url,
      ...(filename ? { filename } : {}),
      ...(mime && mime !== "application/octet-stream" ? { mime } : {}),
      ...(Number.isFinite(Number(item.size)) ? { size: Number(item.size) } : {}),
    });
    if (out.length >= MEDIA_LIMIT_COUNT) break;
  }
  return out;
}

/** 向后兼容的图片附件视图（测试/调用方只关心图片时使用）。 */
export function imageAttachments(message: any): Array<{ url: string; size?: number }> {
  return messageAttachments(message).filter((item) => item.kind === "image").slice(0, 16)
    .map((item) => ({ url: item.url, ...(item.size !== undefined ? { size: item.size } : {}) }));
}

export class DiscordClient {
  settings: Settings;
  #child: ChannelChild;
  #logger: Logger;
  #outerSignal: AbortSignal;
  #controller = new AbortController();
  #signal: AbortSignal;
  #fetch: FetchLike;
  #makeSocket: GatewaySocketFactory;
  #timers: DiscordTimers;
  #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  #now: () => number;
  #stopped = false;
  #socket: GatewaySocket | null = null;
  #sessionId = "";
  #resumeUrl = "";
  #seq: number | null = null;
  botId = "";
  botUsername = "";

  constructor(options: DiscordClientOptions) {
    this.settings = options.settings;
    this.#child = options.child;
    this.#logger = options.logger;
    this.#outerSignal = options.signal;
    this.#signal = AbortSignal.any([options.signal, this.#controller.signal]);
    this.#fetch = options.fetch ?? fetch;
    this.#makeSocket = options.makeSocket ?? ((url: string) => new WebSocket(url) as unknown as GatewaySocket);
    this.#timers = options.timers ?? DEFAULT_TIMERS;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#now = options.now ?? Date.now;
  }

  get stopped(): boolean { return this.#stopped; }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    try { this.#socket?.close(1000, "plugin stopped"); } catch { /* 已断开 */ }
    this.#socket = null;
    try { this.#controller.abort(abortError()); } catch { /* 已取消 */ }
  }

  async start(): Promise<void> {
    if (!this.settings.enabled) { await this.#child.report("disabled", "插件已停用"); return; }
    const check = configured(this.settings);
    if (!check.ok) { await this.#child.report("error", check.reason ?? "连接配置无效"); return; }
    await this.#child.report("connecting", "正在连接 Discord Gateway");
    void this.#run().catch((error: any) => {
      if (this.#stopped || this.#outerSignal.aborted) return;
      this.#logger.warn("Discord 连接循环异常退出：" + safeError(error, this.settings.botToken));
    });
  }

  async #api(method: string, path: string, body?: unknown, requestSignal?: AbortSignal): Promise<any> {
    const signal = AbortSignal.any([
      this.#signal,
      ...(requestSignal ? [requestSignal] : []),
      AbortSignal.timeout(Math.max(1000, this.settings.requestTimeoutMs)),
    ]);
    const response = await this.#fetch(this.settings.apiBase + path, {
      method,
      headers: {
        Authorization: "Bot " + this.settings.botToken,
        "Content-Type": "application/json",
        "User-Agent": "DiscordBot (https://github.com/iinukami/whalelife, 0.1.0)",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal,
    });
    if (response.status === 204) return null;
    const payload: any = await response.json().catch(() => null);
    if (!response.ok) {
      const detail = payload && typeof payload.message === "string" ? payload.message : "HTTP " + response.status;
      throw new Error("Discord " + method + " " + path.split("?")[0] + " 失败：" + detail);
    }
    return payload;
  }

  async #run(): Promise<void> {
    let backoff = 1000;
    while (!this.#stopped) {
      try {
        const info = await this.#api("GET", "/gateway/bot");
        const freshUrl = info && typeof info.url === "string" && /^wss?:\/\//i.test(info.url) ? info.url : "";
        const gatewayUrl = this.#sessionId && /^wss?:\/\//i.test(this.#resumeUrl) ? this.#resumeUrl : freshUrl;
        if (!gatewayUrl) throw new Error("Discord /gateway/bot 未返回有效 WebSocket 地址");
        await this.#connect(gatewayUrl);
        backoff = 1000;
      } catch (error: any) {
        if (this.#stopped || this.#outerSignal.aborted) return;
        const detail = safeError(error, this.settings.botToken);
        await this.#child.report("error", detail);
        this.#logger.warn("Discord 连接失败：" + detail);
      }
      if (this.#stopped) return;
      await this.#child.report("reconnecting", "将在 " + Math.round(backoff / 1000) + " 秒后重连").catch(() => undefined);
      try { await this.#sleep(backoff, this.#signal); }
      catch { return; }
      backoff = Math.min(60000, backoff * 2);
    }
  }

  #gatewayUrl(base: string): string {
    const url = new URL(base);
    if (!url.searchParams.has("v")) url.searchParams.set("v", "10");
    if (!url.searchParams.has("encoding")) url.searchParams.set("encoding", "json");
    return url.toString();
  }

  async #connect(baseUrl: string): Promise<void> {
    if (this.#stopped) return;
    const url = this.#gatewayUrl(baseUrl);
    let socket: GatewaySocket;
    try { socket = this.#makeSocket(url); }
    catch (error: any) { throw new Error("建立 Discord Gateway WebSocket 失败：" + safeError(error, "")); }
    this.#socket = socket;

    await new Promise<void>((resolve) => {
      let settled = false;
      let heartbeat: unknown = null;
      let heartbeatInterval = 41250;
      let acked = true;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (heartbeat !== null) { this.#timers.clear(heartbeat); heartbeat = null; }
        if (this.#socket === socket) this.#socket = null;
        resolve();
      };
      const send = (payload: unknown): boolean => {
        if (this.#stopped || settled || this.#socket !== socket) return false;
        try { socket.send(JSON.stringify(payload)); return true; }
        catch { return false; }
      };
      const sendHeartbeat = () => {
        if (!acked) { try { socket.close(4000, "heartbeat timeout"); } catch { /* 已断开 */ } finish(); return; }
        acked = false;
        send({ op: 1, d: this.#seq });
      };
      const startHeartbeat = () => {
        if (heartbeat !== null) this.#timers.clear(heartbeat);
        heartbeat = this.#timers.set(() => {
          heartbeat = null;
          if (settled || this.#stopped) return;
          sendHeartbeat();
          startHeartbeat();
        }, heartbeatInterval);
      };
      const identify = () => {
        send({
          op: 2,
          d: {
            token: this.settings.botToken,
            intents: DEFAULT_INTENTS,
            properties: { os: process.platform, browser: "whalelife-channels-hub", device: "whalelife-channels-hub" },
          },
        });
      };

      socket.addEventListener("open", () => {
        if (this.#socket !== socket) return;
        if (this.#resumeUrl) { /* 连接 URL 已按当前网关决定；先等 Hello */ }
      });
      socket.addEventListener("message", (event: any) => {
        if (this.#socket !== socket) return;
        let payload: any;
        try { payload = JSON.parse(typeof event?.data === "string" ? event.data : String(event?.data ?? "")); }
        catch { return; }
        if (!payload || typeof payload !== "object") return;
        const op = payload.op;
        const data = payload.d;
        if (op === 10) {
          heartbeatInterval = Math.max(250, Number(data?.heartbeat_interval) || 41250);
          startHeartbeat();
          if (this.#sessionId) send({ op: 6, d: { token: this.settings.botToken, session_id: this.#sessionId, seq: this.#seq } });
          else identify();
          return;
        }
        if (op === 11) { acked = true; return; }
        if (op === 1) { acked = true; send({ op: 1, d: this.#seq }); acked = false; return; }
        if (op === 7) { try { socket.close(4000, "reconnect requested"); } catch { /* 已断开 */ } finish(); return; }
        if (op === 9) {
          if (data !== true) { this.#sessionId = ""; this.#resumeUrl = ""; this.#seq = null; }
          try { socket.close(4000, "invalid session"); } catch { /* 已断开 */ }
          finish();
          return;
        }
        if (op !== 0) return;
        if (typeof payload.s === "number") this.#seq = payload.s;
        const type = payload.t;
        if (type === "READY") {
          this.botId = String(data?.user?.id ?? "");
          this.botUsername = String(data?.user?.username ?? "");
          this.#sessionId = String(data?.session_id ?? "");
          this.#resumeUrl = String(data?.resume_gateway_url ?? "");
          const identity = (this.botUsername ? "@" + this.botUsername : "Discord Bot") + (this.botId ? " · " + this.botId : "");
          void this.#child.report("online", "Gateway 已连接", identity);
        } else if (type === "RESUMED") {
          const identity = (this.botUsername ? "@" + this.botUsername : "Discord Bot") + (this.botId ? " · " + this.botId : "");
          void this.#child.report("online", "Gateway 已恢复", identity);
        } else if (type === "MESSAGE_CREATE") {
          void this.handleMessage(data).catch((error: any) => this.#logger.warn("处理 Discord 消息失败：" + safeError(error, this.settings.botToken)));
        } else if (type === "MESSAGE_DELETE") {
          void this.handleMessageDelete(data).catch((error: any) => this.#logger.warn("处理 Discord 撤回失败：" + safeError(error, this.settings.botToken)));
        } else if (type === "MESSAGE_DELETE_BULK") {
          const ids = Array.isArray(data?.ids) ? data.ids : [];
          for (const id of ids) {
            void this.handleMessageDelete({ id, channel_id: data?.channel_id }).catch((error: any) => this.#logger.warn("处理 Discord 批量撤回失败：" + safeError(error, this.settings.botToken)));
          }
        }
      });
      socket.addEventListener("error", () => { /* 随后必然触发 close */ });
      socket.addEventListener("close", (event: any) => {
        if (this.#socket !== socket) { finish(); return; }
        const code = Number(event?.code) || 0;
        if (!this.#stopped && !settled) {
          const reason = code === 4004 ? "认证失败：botToken 无效"
            : code === 4013 ? "Gateway intents 无效（需要 37377）"
            : code === 4014 ? "Gateway intents 未被允许：请在 Discord Developer Portal 为 Bot 开启 Message Content Intent"
            : code === 4007 || code === 4009 ? "Gateway 会话失效（代码 " + code + "），将重新识别"
            : "连接已断开（代码 " + code + "）";
          if (code === 4004 || code === 4007 || code === 4009 || code === 4013 || code === 4014) {
            this.#sessionId = ""; this.#resumeUrl = ""; this.#seq = null;
          }
          void this.#child.report("reconnecting", reason).catch(() => undefined);
        }
        finish();
      });
    });
  }

  async handleMessage(message: any): Promise<void> {
    if (!message || typeof message !== "object") return;
    const author = message.author;
    if (!author || typeof author !== "object" || author.bot === true) return;
    if (this.botId && String(author.id ?? "") === this.botId) return;
    if (message.type !== undefined && message.type !== 0 && message.type !== 19) return;
    const channelId = String(message.channel_id ?? "");
    const senderId = String(author.id ?? "");
    const messageId = String(message.id ?? "");
    if (!channelId || !senderId || !messageId) return;
    const kind: "direct" | "group" = message.guild_id ? "group" : "direct";
    const extracted = extractDiscordText(typeof message.content === "string" ? message.content : "", this.botId, message.mentions);
    const media = messageAttachments(message);
    const hasMedia = media.length > 0;
    const atMentioned = kind === "group" ? extracted.mentioned : false;
    let mentioned = atMentioned;
    if (kind === "group" && !mentioned && isBotCalled(extracted.text, [this.botUsername])) mentioned = true;
    const reference = message.referenced_message && typeof message.referenced_message === "object" ? message.referenced_message : null;
    let replyTo = reference && reference.id !== undefined ? String(reference.id).slice(0, 64)
      : message.message_reference && message.message_reference.message_id !== undefined ? String(message.message_reference.message_id).slice(0, 64) : "";
    let quote: HubQuote | undefined;
    if (reference) {
      const refAuthor = reference.author && typeof reference.author === "object" ? reference.author : null;
      const refSenderId = refAuthor && refAuthor.id !== undefined ? String(refAuthor.id) : "";
      if (kind === "group" && refSenderId && this.botId && refSenderId === this.botId) mentioned = true;
      const quoted = typeof reference.content === "string" ? truncateText(cleanInboundText(reference.content).trim(), 500) : "";
      const quotedMedia = Array.isArray(reference.attachments) && reference.attachments.length > 0;
      if (replyTo || quoted || quotedMedia || refSenderId) {
        quote = {
          ...(replyTo ? { messageId: replyTo } : {}),
          ...(refSenderId ? { senderId: refSenderId } : {}),
          ...(refAuthor ? { senderName: displayName(refAuthor) } : {}),
          ...(quoted ? { text: quoted } : {}),
          ...(quotedMedia ? { hasMedia: true } : {}),
        };
      }
    }
    await this.#child.deliver({
      kind,
      conversationId: channelId,
      senderId,
      senderName: displayName(author),
      messageId,
      text: extracted.text,
      mentioned,
      atMentioned,
      hasMedia,
      ...(quote ? { quote } : {}),
      ...(replyTo ? { replyTo } : {}),
      timestamp: (() => {
        const parsed = Date.parse(typeof message.timestamp === "string" ? message.timestamp : "");
        return Number.isFinite(parsed) && parsed > 0 ? parsed : this.#now();
      })(),
    }, {
      collectAttachments: hasMedia ? (limits) => this.#collectAttachments(media, limits) : undefined,
    });
  }

  /** Gateway MESSAGE_DELETE / MESSAGE_DELETE_BULK：通知父插件清理待提交媒体票据与群历史。 */
  async handleMessageDelete(data: any): Promise<void> {
    if (!data || typeof data !== "object") return;
    const messageId = data.id !== undefined && data.id !== null ? String(data.id).slice(0, 64) : "";
    if (!messageId) return;
    const channelId = data.channel_id !== undefined && data.channel_id !== null ? String(data.channel_id).slice(0, 64) : "";
    if (typeof this.#child.revoke === "function") await this.#child.revoke(messageId, channelId || undefined);
  }

  async #collectAttachments(media: DiscordMedia[], limits: HubMediaLimits): Promise<HubAttachment[]> {
    const attachments: HubAttachment[] = [];
    const max = Math.max(0, limits.maxAttachments ?? 32);
    for (const item of media) {
      if (this.#signal.aborted || attachments.length >= max) break;
      if (item.kind === "video") {
        let data: Uint8Array | null = null;
        if (limits.video > 0 && (item.size === undefined || item.size <= limits.video)) {
          data = await fetchBinary(item.url, { signal: this.#signal, fetch: this.#fetch, maxBytes: limits.video, timeoutMs: 30000 });
        }
        attachments.push({
          kind: "video",
          ...(item.filename ? { filename: item.filename } : {}),
          ...(item.mime ? { mime: item.mime } : {}),
          ...(item.size !== undefined ? { size: item.size } : {}),
          ...(data ? { data } : {}),
        });
        continue;
      }
      const limit = item.kind === "image" ? limits.image : item.kind === "audio" ? limits.audio : limits.file;
      if (item.size !== undefined && item.size > limit) {
        if (item.kind !== "image") attachments.push({ kind: item.kind, ...(item.filename ? { filename: item.filename } : {}), ...(item.mime ? { mime: item.mime } : {}), size: item.size });
        continue;
      }
      const data = await fetchBinary(item.url, { signal: this.#signal, fetch: this.#fetch, maxBytes: limit, timeoutMs: 15000 });
      if (!data) {
        if (item.kind !== "image") attachments.push({ kind: item.kind, ...(item.filename ? { filename: item.filename } : {}), ...(item.mime ? { mime: item.mime } : {}), ...(item.size !== undefined ? { size: item.size } : {}) });
        continue;
      }
      attachments.push({
        kind: item.kind, data,
        ...(item.filename ? { filename: item.filename } : {}),
        ...(item.mime ? { mime: item.mime } : {}),
        ...(item.size !== undefined ? { size: item.size } : {}),
      });
    }
    return attachments;
  }

  async #sendImage(channelId: string, image: { mime?: string; base64: string; filename?: string }, replyTo: string | undefined, signal: AbortSignal): Promise<void> {
    const bytes = Buffer.from(image.base64, "base64");
    if (!bytes.length) return;
    const mime = image.mime || "image/png";
    const ext = /jpeg|jpg/i.test(mime) ? "jpg" : /webp/i.test(mime) ? "webp" : "png";
    const payload: Record<string, unknown> = { allowed_mentions: { parse: [] } };
    if (replyTo) payload.message_reference = { message_id: replyTo, fail_if_not_exists: false };
    const form = new FormData();
    form.append("payload_json", JSON.stringify(payload));
    form.append("files[0]", new Blob([new Uint8Array(bytes)], { type: mime }), image.filename || "reply." + ext);
    const requestSignal = AbortSignal.any([
      this.#signal, signal, AbortSignal.timeout(Math.max(1000, this.settings.requestTimeoutMs)),
    ]);
    let response: Response;
    try {
      response = await this.#fetch(this.settings.apiBase + "/channels/" + channelId + "/messages", {
        method: "POST",
        headers: {
          Authorization: "Bot " + this.settings.botToken,
          "User-Agent": "DiscordBot (https://github.com/iinukami/whalelife, 0.1.0)",
        },
        body: form,
        signal: requestSignal,
      });
    } catch (error: any) {
      throw new Error(safeError(error, this.settings.botToken));
    }
    if (!response.ok) {
      const errorBody: any = await response.json().catch(() => null);
      const detail = errorBody && typeof errorBody.message === "string" ? errorBody.message : "HTTP " + response.status;
      throw new Error(safeError("Discord 上传图片失败：" + detail, this.settings.botToken));
    }
  }

  async #sendVoice(channelId: string, voice: { mime: string; base64: string }, replyTo: string | undefined, signal: AbortSignal): Promise<void> {
    const bytes = Buffer.from(voice.base64, "base64");
    if (!bytes.length) return;
    const ext = /mpeg|mp3/i.test(voice.mime) ? "mp3" : /ogg|opus/i.test(voice.mime) ? "ogg" : /mp4|m4a/i.test(voice.mime) ? "m4a" : "wav";
    const payload: Record<string, unknown> = { allowed_mentions: { parse: [] } };
    if (replyTo) payload.message_reference = { message_id: replyTo, fail_if_not_exists: false };
    const form = new FormData();
    form.append("payload_json", JSON.stringify(payload));
    form.append("files[0]", new Blob([new Uint8Array(bytes)], { type: voice.mime }), "reply." + ext);
    const requestSignal = AbortSignal.any([
      this.#signal, signal, AbortSignal.timeout(Math.max(1000, this.settings.requestTimeoutMs)),
    ]);
    let response: Response;
    try {
      response = await this.#fetch(this.settings.apiBase + "/channels/" + channelId + "/messages", {
        method: "POST",
        headers: {
          Authorization: "Bot " + this.settings.botToken,
          "User-Agent": "DiscordBot (https://github.com/iinukami/whalelife, 0.1.0)",
        },
        body: form,
        signal: requestSignal,
      });
    } catch (error: any) {
      throw new Error(safeError(error, this.settings.botToken));
    }
    if (!response.ok) {
      const errorBody: any = await response.json().catch(() => null);
      const detail = errorBody && typeof errorBody.message === "string" ? errorBody.message : "HTTP " + response.status;
      throw new Error(safeError("Discord 上传语音失败：" + detail, this.settings.botToken));
    }
  }

  async send(message: HostOutgoingMessage, options: { signal: AbortSignal }, plan?: HubOutboundPlan): Promise<void> {
    if (this.#stopped) throw new Error("Discord 子插件已停止");
    const text = stripSourceLabels(typeof plan?.text === "string" ? plan.text : String(message?.text ?? ""));
    const voice = plan?.voice && typeof plan.voice.base64 === "string" && plan.voice.base64 ? plan.voice : undefined;
    const images = Array.isArray(plan?.images)
      ? plan.images.filter((item) => item && typeof item.base64 === "string" && item.base64)
      : [];
    if (!text.trim() && !voice && !images.length) return;
    const target = parsePeer(message.peer);
    if (!target) throw new Error("peer 格式无效：" + message.peer + "（应为 direct:<channel_id> 或 group:<channel_id>[:<member>]）");
    if (!/^\d{1,25}$/.test(target.conversationId)) throw new Error("Discord 频道 ID 无效：" + target.conversationId);
    const replyTo = typeof message.replyTo === "string" && /^\d{1,25}$/.test(message.replyTo) ? message.replyTo : undefined;
    let replyUsed = false;
    let voiceSent = false;
    if (voice) {
      options.signal.throwIfAborted();
      await this.#sendVoice(target.conversationId, voice, replyTo, options.signal);
      voiceSent = true;
      replyUsed = Boolean(replyTo);
    }
    for (const image of images) {
      options.signal.throwIfAborted();
      await this.#sendImage(target.conversationId, image, replyUsed ? undefined : replyTo, options.signal);
      if (replyTo) replyUsed = true;
    }
    if (!text.trim()) return;
    const chunks = splitText(text, MESSAGE_MAX_CHARS);
    for (let index = 0; index < chunks.length; index += 1) {
      options.signal.throwIfAborted();
      const payload: Record<string, unknown> = { content: chunks[index], allowed_mentions: { parse: [] } };
      if (!voiceSent && index === 0 && replyTo && !replyUsed) {
        payload.message_reference = { message_id: replyTo, fail_if_not_exists: false };
        replyUsed = true;
      }
      try {
        await this.#api("POST", "/channels/" + target.conversationId + "/messages", payload, options.signal);
      } catch (error: any) {
        throw new Error(safeError(error, this.settings.botToken));
      }
    }
  }
}

/** 一次性验证令牌：调用 GET /users/@me。 */
export async function testDiscord(settings: Settings, fetchLike?: FetchLike): Promise<{ ok: boolean; detail: string }> {
  const check = configured(settings);
  if (!check.ok) return { ok: false, detail: check.reason ?? "配置无效" };
  try {
    const doFetch = fetchLike ?? fetch;
    const response = await doFetch(settings.apiBase + "/users/@me", {
      method: "GET",
      headers: {
        Authorization: "Bot " + settings.botToken,
        "User-Agent": "DiscordBot (https://github.com/iinukami/whalelife, 0.1.0)",
      },
      signal: AbortSignal.timeout(Math.max(2000, settings.requestTimeoutMs)),
    });
    const payload: any = await response.json().catch(() => null);
    if (!response.ok) {
      const detail = payload && typeof payload.message === "string" ? payload.message : "HTTP " + response.status;
      return { ok: false, detail: safeError("Discord 认证失败：" + detail, settings.botToken) };
    }
    const name = (payload?.username ? "@" + payload.username : "Discord Bot") + (payload?.id ? " · " + payload.id : "");
    return { ok: true, detail: "连接成功：" + name };
  } catch (error: any) {
    return { ok: false, detail: safeError(error, settings.botToken) };
  }
}
