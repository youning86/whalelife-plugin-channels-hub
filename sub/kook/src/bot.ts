/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * KOOK 开放平台适配（零依赖，使用 Node 24 内置 WebSocket / fetch，参考 AstrBot 的 kook 适配器与 kook_client 协议）：
 *   - REST：GET /user/me、GET /gateway/index（可 resume）、POST /message/create（频道）、/direct-message/create（私聊）、
 *     POST /asset/create 上传图片/语音资源；Authorization: Bot <token>，响应 code === 0 为成功；
 *   - Gateway：s=1 Hello（code=0 握手成功，记录 session_id）；s=0 事件（记录 sn，处理消息）；s=2 ping（携带最新 sn）/ s=3 pong；
 *     s=6 resume ack；s=5 要求重连时清空会话状态；压缩帧用 zlib 解压；
 *   - 入站归一化：文本 / KMarkdown / 卡片 / 图片 / 文件 / 语音 / 视频，媒体在父插件放行后下载；
 *   - 过滤、白名单、群聊 @ 规则、限频、历史与权限全部由父插件处理。
 */
import { inflateSync } from "node:zlib";
import type { ChannelChild } from "../../../shared/child-runtime.ts";
import type { HostOutgoingMessage } from "../../../shared/context.ts";
import type { HubAttachment, HubMediaLimits, HubOutboundPlan, HubQuote } from "../../../shared/contract.ts";
import { fetchBinary, guessMime, type FetchLike } from "../../../shared/media.ts";
import { isBotCalled, parsePeer, splitText, stripSourceLabels, truncateText } from "../../../shared/text.ts";
import { configured, type Settings } from "./config.ts";

const MESSAGE_MAX_CHARS = 4000;
const MEDIA_LIMIT_COUNT = 32;

type Logger = { info(message: string, detail?: unknown): void; warn(message: string, detail?: unknown): void; error(message: string, detail?: unknown): void };

export type GatewaySocket = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
};

export type GatewaySocketFactory = (url: string) => GatewaySocket;

export type KookTimers = {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

const DEFAULT_TIMERS: KookTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type KookClientOptions = {
  settings: Settings;
  child: ChannelChild;
  logger: Logger;
  signal: AbortSignal;
  fetch?: FetchLike;
  makeSocket?: GatewaySocketFactory;
  timers?: KookTimers;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
};

type KookMedia = {
  kind: "image" | "audio" | "video" | "file";
  url: string;
  filename?: string;
  mime?: string;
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

/** 任何错误文本都不能带出机器人 token。 */
export function safeError(error: unknown, token: string): string {
  let message = String((error as any)?.message ?? error ?? "未知错误");
  if (token) message = message.split(token).join("***");
  return message.slice(0, 300);
}

/** 把连接帧解码为字符串：文本帧原样返回；二进制帧尝试 zlib 解压，解压失败按 UTF-8 明文处理。 */
export function decodeGatewayFrame(data: unknown): string | null {
  if (typeof data === "string") return data;
  let bytes: Uint8Array | null = null;
  if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
  else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  else if (typeof Buffer !== "undefined" && Buffer.isBuffer(data)) bytes = new Uint8Array(data);
  if (!bytes) return null;
  try {
    try { bytes = new Uint8Array(inflateSync(bytes)); } catch { /* 非 zlib 压缩帧，按明文解析 */ }
    return Buffer.from(bytes).toString("utf8");
  } catch {
    return null;
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch { return false; }
}

function cardTextOf(node: any): string {
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return "";
  if (node.type === "plain-text" || node.type === "kmarkdown") return typeof node.content === "string" ? node.content : "";
  if (node.type === "paragraph") return Array.isArray(node.fields) ? node.fields.map(cardTextOf).filter(Boolean).join(" ") : "";
  if (node.type === "button") return typeof node.text === "string" ? node.text : "";
  if (Array.isArray(node.elements)) return node.elements.map(cardTextOf).filter(Boolean).join("");
  return typeof node.content === "string" ? node.content : "";
}

/** 解析 KOOK 卡片消息（type=10）：提取文本与图片/音视频/文件资源 URL；语音卡片需要 token 接口，暂不下载语音。 */
export function parseKookCard(content: unknown, extra?: any): { text: string; media: KookMedia[] } {
  let raw: any = content;
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) return { text: "", media: [] };
    if (text.startsWith("[") || text.startsWith("{")) {
      try { raw = JSON.parse(text); } catch { return { text, media: [] }; }
    } else {
      return { text, media: [] };
    }
  }
  const cards = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : [];
  const parts: string[] = [];
  const media: KookMedia[] = [];
  const addMedia = (item: KookMedia) => {
    if (isHttpUrl(item.url) && media.length < MEDIA_LIMIT_COUNT) media.push(item);
  };
  for (const card of cards) {
    if (!card || typeof card !== "object") continue;
    const modules = Array.isArray(card.modules) ? card.modules : [];
    for (const module of modules) {
      if (!module || typeof module !== "object") continue;
      const type = String(module.type ?? "");
      if (type === "header" || type === "section" || type === "context" || type === "countdown" || type === "invite") {
        const value = cardTextOf(module.text ?? module.elements ?? module);
        if (value.trim()) parts.push(value.trim());
      } else if (type === "image-group" || type === "container") {
        const elements = Array.isArray(module.elements) ? module.elements : [];
        for (const element of elements) {
          if (element && typeof element === "object" && typeof element.src === "string" && element.src) addMedia({ kind: "image", url: element.src, filename: "image", mime: guessMime(".png") });
        }
      } else if (type === "file" || type === "audio" || type === "video") {
        const src = typeof module.src === "string" ? module.src : "";
        if (!src) continue;
        const kind = type === "file" ? "file" : type === "audio" ? "audio" : "video";
        const filename = kind === "file" && typeof module.title === "string" && module.title ? module.title : undefined;
        addMedia({ kind, url: src, ...(filename ? { filename, mime: guessMime(filename) } : {}) });
      } else if (type === "paragraph" || type === "action-group") {
        const value = cardTextOf(module);
        if (value.trim()) parts.push(value.trim());
      }
    }
  }
  const text = parts.join("\n").replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  return { text: text || (media.length ? "" : "[卡片消息]"), media };
}

export class KookClient {
  settings: Settings;
  #child: ChannelChild;
  #logger: Logger;
  #outerSignal: AbortSignal;
  #controller = new AbortController();
  #signal: AbortSignal;
  #fetch: FetchLike;
  #makeSocket: GatewaySocketFactory;
  #timers: KookTimers;
  #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  #now: () => number;
  #stopped = false;
  #socket: GatewaySocket | null = null;
  #lastSn = 0;
  #sessionId = "";
  #resuming = false;
  botId = "";
  botUsername = "";
  botNickname = "";
  identifyNum = "";

  constructor(options: KookClientOptions) {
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
    try { this.#socket?.close(1002, "plugin stopped"); } catch { /* 已断开 */ }
    this.#socket = null;
    try { this.#controller.abort(abortError()); } catch { /* 已取消 */ }
  }

  async start(): Promise<void> {
    if (!this.settings.enabled) { await this.#child.report("disabled", "插件已停用"); return; }
    const check = configured(this.settings);
    if (!check.ok) { await this.#child.report("error", check.reason ?? "连接配置无效"); return; }
    await this.#child.report("connecting", "正在连接 KOOK 网关");
    void this.#run().catch((error: any) => {
      if (this.#stopped || this.#outerSignal.aborted) return;
      this.#logger.warn("KOOK 连接循环异常退出：" + this.#safe(error));
    });
  }

  #safe(error: unknown): string {
    return safeError(error, this.settings.token);
  }

  #identity(): string {
    const user = this.botUsername ? this.botUsername + (this.identifyNum ? "#" + this.identifyNum : "") : "KOOK Bot";
    return user + (this.botId ? " · " + this.botId : "");
  }

  /** 调用 KOOK v3 REST API：Authorization: Bot <token>；HTTP 非 2xx 或响应 code !== 0 都抛错。 */
  async #api(method: string, path: string, body?: unknown, options: { query?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<any> {
    let url = this.settings.apiBase + path;
    if (options.query && Object.keys(options.query).length) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(options.query)) params.set(key, value);
      url += (url.includes("?") ? "&" : "?") + params.toString();
    }
    const isForm = typeof FormData !== "undefined" && body instanceof FormData;
    const signal = AbortSignal.any([
      this.#signal,
      ...(options.signal ? [options.signal] : []),
      AbortSignal.timeout(Math.max(1000, options.timeoutMs ?? this.settings.requestTimeoutMs)),
    ]);
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method,
        headers: {
          Authorization: "Bot " + this.settings.token,
          Accept: "application/json",
          ...(body !== undefined && !isForm ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: isForm ? body as any : JSON.stringify(body) } : {}),
        signal,
      });
    } catch (error: any) {
      throw new Error(this.#safe(error));
    }
    if (response.status === 204) return null;
    const payload: any = await response.json().catch(() => null);
    if (!response.ok) {
      const detail = payload && (payload.message || payload.msg) ? String(payload.message || payload.msg) : "HTTP " + response.status;
      throw new Error(this.#safe("KOOK API " + method + " " + path + " 失败：" + detail));
    }
    if (payload && typeof payload === "object" && typeof payload.code === "number" && payload.code !== 0) {
      throw new Error(this.#safe("KOOK API " + method + " " + path + " 失败（code " + payload.code + "）：" + String(payload.message ?? "未知错误")));
    }
    return payload && typeof payload === "object" && Object.hasOwn(payload, "data") ? payload.data : payload;
  }

  async #ensureBotInfo(): Promise<void> {
    if (this.botId) return;
    const me = await this.#api("GET", "/user/me");
    if (!me || typeof me !== "object") throw new Error("KOOK /user/me 未返回机器人信息");
    this.botId = String(me.id ?? "");
    this.botUsername = typeof me.username === "string" ? me.username : "";
    this.botNickname = typeof me.nickname === "string" ? me.nickname : "";
    this.identifyNum = me.identify_num !== undefined && me.identify_num !== null ? String(me.identify_num) : "";
  }

  async #gatewayUrl(resume: boolean): Promise<string> {
    const query: Record<string, string> = resume
      ? { resume: "1", sn: String(this.#lastSn), ...(this.#sessionId ? { session_id: this.#sessionId } : {}) }
      : { compress: "0" };
    const data = await this.#api("GET", "/gateway/index", undefined, { query });
    const url = data && typeof data.url === "string" ? data.url : "";
    if (!/^wss?:\/\//i.test(url)) throw new Error("KOOK /gateway/index 未返回有效 WebSocket 地址");
    return url;
  }

  async #run(): Promise<void> {
    let backoff = 1000;
    while (!this.#stopped) {
      let wasResuming = false;
      try {
        await this.#ensureBotInfo();
        const resume = Boolean(this.#lastSn > 0 && this.#sessionId);
        wasResuming = resume;
        const url = await this.#gatewayUrl(resume);
        this.#resuming = resume;
        await this.#connect(url);
        backoff = 1000;
      } catch (error: any) {
        if (this.#stopped || this.#outerSignal.aborted) return;
        if (wasResuming) {
          // resume 失败（sn/session 已失效）：清空状态后立即尝试一次全新连接，不把旧会话错误暴露给用户。
          this.#lastSn = 0;
          this.#sessionId = "";
          this.#resuming = false;
          continue;
        }
        const detail = this.#safe(error);
        await this.#child.report("error", detail).catch(() => undefined);
        this.#logger.warn("KOOK 连接失败：" + detail);
      }
      if (this.#stopped) return;
      await this.#child.report("reconnecting", "将在 " + Math.round(backoff / 1000) + " 秒后重连").catch(() => undefined);
      try { await this.#sleep(backoff, this.#signal); }
      catch { return; }
      backoff = Math.min(60000, backoff * 2);
    }
  }

  async #connect(url: string): Promise<void> {
    if (this.#stopped) return;
    let socket: GatewaySocket;
    try { socket = this.#makeSocket(url); }
    catch (error: any) { throw new Error("建立 KOOK WebSocket 失败：" + this.#safe(error)); }
    this.#socket = socket;

    let failure = "";
    let helloOk = false;
    await new Promise<void>((resolve) => {
      let settled = false;
      let heartbeat: unknown = null;
      let awaitingPong = false;
      let misses = 0;
      const clearHeartbeat = () => {
        if (heartbeat !== null) { this.#timers.clear(heartbeat); heartbeat = null; }
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        clearHeartbeat();
        if (this.#socket === socket) this.#socket = null;
        resolve();
      };
      const closeWith = () => {
        try { socket.close(4000, "client closing"); } catch { /* 已断开 */ }
        finish();
      };
      const send = (payload: unknown): boolean => {
        if (this.#stopped || settled || this.#socket !== socket) return false;
        try { socket.send(JSON.stringify(payload)); return true; }
        catch { return false; }
      };
      const intervalMs = Math.max(5, Math.round(Number(this.settings.heartbeatIntervalSec) || 30)) * 1000;
      const scheduleHeartbeat = () => {
        if (settled || this.#stopped) return;
        heartbeat = this.#timers.set(() => {
          heartbeat = null;
          if (settled || this.#stopped) return;
          if (awaitingPong) misses += 1;
          if (misses >= 3) {
            failure = "KOOK WebSocket 心跳超时";
            closeWith();
            return;
          }
          awaitingPong = true;
          send({ s: 2, sn: this.#lastSn || 0 });
          scheduleHeartbeat();
        }, intervalMs);
      };
      scheduleHeartbeat();

      socket.addEventListener("open", () => { /* 等待服务端 Hello(s=1) 握手帧 */ });
      socket.addEventListener("message", (event: any) => {
        if (this.#socket !== socket) return;
        const text = decodeGatewayFrame(event?.data);
        if (!text) return;
        let frame: any;
        try { frame = JSON.parse(text); } catch { return; }
        if (!frame || typeof frame !== "object") return;
        const signalType = Number(frame.s);
        const data = frame.d;
        if (signalType === 0) {
          if (typeof frame.sn === "number" && Number.isFinite(frame.sn)) this.#lastSn = frame.sn;
          void this.handleMessage(data).catch((error: any) => this.#logger.warn("处理 KOOK 消息失败：" + this.#safe(error)));
          return;
        }
        if (signalType === 1) {
          const code = Number(data?.code);
          if (code === 0) {
            helloOk = true;
            this.#sessionId = String(data?.session_id ?? data?.sessionId ?? this.#sessionId ?? "");
            if (!this.#resuming) {
              awaitingPong = false;
              misses = 0;
              void this.#child.report("online", "WebSocket 已连接", this.#identity()).catch(() => undefined);
            }
          } else {
            failure = code === 40103 ? "KOOK 握手失败：Token 已过期或无效（code 40103）" : "KOOK 握手失败（code " + String(data?.code ?? "unknown") + "）";
            try { socket.close(4001, "hello failed"); } catch { /* 已断开 */ }
            finish();
          }
          return;
        }
        if (signalType === 2) { send({ s: 3 }); return; } // 服务端 ping → 立即 pong（非标准兜底）
        if (signalType === 3) { awaitingPong = false; misses = 0; return; }
        if (signalType === 5) {
          // 服务端要求重连：清空会话状态，下次全新握手。
          this.#lastSn = 0;
          this.#sessionId = "";
          this.#resuming = false;
          try { socket.close(4000, "reconnect requested"); } catch { /* 已断开 */ }
          finish();
          return;
        }
        if (signalType === 6) {
          this.#sessionId = String(data?.session_id ?? this.#sessionId);
          this.#resuming = false;
          awaitingPong = false;
          misses = 0;
          void this.#child.report("online", "WebSocket 已恢复", this.#identity()).catch(() => undefined);
          return;
        }
      });
      socket.addEventListener("error", () => { /* 随后必然触发 close */ });
      socket.addEventListener("close", () => {
        if (!helloOk && !failure) failure = "KOOK WebSocket 未完成握手即断开";
        if (this.#socket !== socket) { finish(); return; }
        finish();
      });
    });
    if (failure) throw new Error(failure);
  }

  /**
   * 归一化并派发一条 KOOK s=0 事件；只处理消息事件（type 1/2/3/4/8/9/10），其余忽略。
   * 供网关回调与单元测试直接调用；过滤/白名单/限频由父插件完成。
   */
  async handleMessage(data: any): Promise<void> {
    if (!data || typeof data !== "object") return;
    const extra = data.extra && typeof data.extra === "object" ? data.extra : {};
    const rawType = Number(data.type);
    if (rawType === 255) {
      const extraType = String(extra.type ?? "");
      const body = extra.body && typeof extra.body === "object" ? extra.body : {};
      if (/delet|recall|remov/i.test(extraType)) {
        const messageId = String(body.msg_id ?? body.msgId ?? "");
        const channelType = String(data.channel_type ?? "").toUpperCase();
        if (messageId) await this.#child.revoke(messageId, channelType === "GROUP" || channelType === "BROADCAST" ? String(data.target_id ?? "") || undefined : undefined);
      }
      return;
    }
    if (![1, 2, 3, 4, 8, 9, 10].includes(rawType)) return;
    const channelType = String(data.channel_type ?? "").toUpperCase();
    const authorId = String(data.author_id ?? "");
    const targetId = String(data.target_id ?? "");
    if (!authorId || (this.botId && authorId === this.botId)) return;
    let kind: "direct" | "group";
    let conversationId: string;
    if (channelType === "PERSON") { kind = "direct"; conversationId = authorId; }
    else if (channelType === "GROUP" || channelType === "BROADCAST") { kind = "group"; conversationId = targetId; }
    else return;
    const messageId = String(data.msg_id ?? "");
    if (!conversationId || !messageId) return;
    const author = extra.author && typeof extra.author === "object" ? extra.author : null;
    if (author && author.bot === true) return;
    const senderName = String(author?.nickname ?? author?.username ?? authorId).slice(0, 80);
    const mentionIds = Array.isArray(extra.mention) ? extra.mention.map((id: unknown) => String(id)) : [];
    const rawContent = data.content;
    const contentText = typeof rawContent === "string" ? rawContent : rawContent && typeof rawContent === "object" ? "" : String(rawContent ?? "");
    const media: KookMedia[] = [];
    const addMedia = (item: KookMedia) => {
      if (isHttpUrl(item.url) && media.length < MEDIA_LIMIT_COUNT) media.push(item);
    };
    let text = "";
    let mentioned = false;
    let atMentioned = false;

    const isExplicitAt = (markup: string): boolean => {
      if (kind !== "group") return false;
      if (this.botId && mentionIds.includes(this.botId)) return true;
      if (markup && this.botId && markup.includes("(met)" + this.botId + "(met)")) return true;
      return false;
    };
    const assessMention = (markup: string, plain: string): boolean => {
      if (kind !== "group") return false;
      return isExplicitAt(markup) || isBotCalled(plain || markup, [this.botUsername, this.botNickname]);
    };
    const stripLeadingMention = (value: string): string => {
      let out = value.trim();
      if (!mentioned) return out;
      const names = [this.botNickname, this.botUsername].filter((name) => name && name.length > 0).sort((a, b) => b.length - a.length);
      for (const name of names) {
        const token = "@" + name;
        if (out.startsWith(token) && (out.length === token.length || /\s/.test(out[token.length] ?? ""))) {
          out = out.slice(token.length).trim();
          return out;
        }
      }
      return out.replace(/^@[^\s]+(\s*-\s*[^\s]+)?\s*/, "").trim();
    };

    switch (rawType) {
      case 1:
        text = contentText.trim();
        atMentioned = isExplicitAt("");
        mentioned = assessMention("", text);
        text = stripLeadingMention(text);
        break;
      case 9: {
        const km = extra.kmarkdown && typeof extra.kmarkdown === "object" ? extra.kmarkdown : null;
        const rendered = km && typeof km.raw_content === "string" && km.raw_content ? km.raw_content : contentText;
        atMentioned = isExplicitAt(contentText);
        mentioned = assessMention(contentText, rendered);
        text = stripLeadingMention(rendered);
        break;
      }
      case 10: {
        const parsed = parseKookCard(rawContent, extra);
        for (const item of parsed.media) addMedia(item);
        text = parsed.text.trim();
        atMentioned = isExplicitAt("");
        mentioned = assessMention("", text);
        break;
      }
      case 2:
        if (contentText.trim()) addMedia({ kind: "image", url: contentText.trim(), filename: "image.png", mime: "image/png" });
        break;
      case 3:
        if (contentText.trim()) addMedia({ kind: "video", url: contentText.trim(), filename: "video.mp4", mime: "video/mp4" });
        break;
      case 8:
        if (contentText.trim()) addMedia({ kind: "audio", url: contentText.trim(), filename: "audio.wav", mime: "audio/wav" });
        break;
      case 4: {
        const filename = typeof extra.attachments?.name === "string" && extra.attachments.name ? extra.attachments.name
          : typeof extra.attachments?.filename === "string" && extra.attachments.filename ? extra.attachments.filename : "file";
        if (contentText.trim()) addMedia({ kind: "file", url: contentText.trim(), filename, mime: guessMime(filename) });
        break;
      }
      default:
        return;
    }

    let replyTo = "";
    let quote: HubQuote | undefined;
    const quoteRaw = extra.quote && typeof extra.quote === "object" ? extra.quote : null;
    if (quoteRaw) {
      const quoteId = String(quoteRaw.id ?? "");
      const quoteType = Number(quoteRaw.type ?? 0);
      const quoteAuthor = quoteRaw.author && typeof quoteRaw.author === "object" ? quoteRaw.author : null;
      let quoteText = typeof quoteRaw.content === "string" ? quoteRaw.content.trim() : "";
      const quoteHasMedia = quoteType !== 0 && quoteType !== 1 && quoteType !== 9 && isHttpUrl(quoteText);
      if (quoteHasMedia) quoteText = "";
      else quoteText = truncateText(quoteText, 500);
      if (quoteId) replyTo = quoteId;
      if (quoteId || quoteText || quoteHasMedia) {
        quote = {
          ...(quoteId ? { messageId: quoteId } : {}),
          ...(quoteAuthor?.id !== undefined ? { senderId: String(quoteAuthor.id) } : {}),
          ...(quoteAuthor ? { senderName: String(quoteAuthor.nickname ?? quoteAuthor.username ?? "") } : {}),
          ...(quoteText ? { text: quoteText } : {}),
          ...(quoteHasMedia ? { hasMedia: true } : {}),
        };
      }
    }
    const timestamp = Number(data.msg_timestamp);
    await this.#child.deliver({
      kind,
      conversationId,
      senderId: authorId,
      senderName,
      messageId,
      text,
      mentioned,
      atMentioned,
      hasMedia: media.length > 0,
      ...(quote ? { quote } : {}),
      ...(replyTo ? { replyTo } : {}),
      timestamp: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : this.#now(),
    }, {
      collectAttachments: media.length ? (limits) => this.#collectAttachments(media, limits) : undefined,
    });
  }

  async #collectAttachments(media: KookMedia[], limits: HubMediaLimits): Promise<HubAttachment[]> {
    const attachments: HubAttachment[] = [];
    const max = Math.max(0, limits.maxAttachments ?? 32);
    for (const item of media) {
      if (this.#signal.aborted || attachments.length >= max) break;
      if (item.kind === "video") {
        const data = limits.video > 0
          ? await fetchBinary(item.url, { signal: this.#signal, fetch: this.#fetch, maxBytes: limits.video, timeoutMs: 30000 })
          : null;
        attachments.push({
          kind: "video",
          ...(item.filename ? { filename: item.filename } : {}),
          ...(item.mime ? { mime: item.mime } : {}),
          ...(data ? { data } : {}),
        });
        continue;
      }
      const limit = item.kind === "image" ? limits.image : item.kind === "audio" ? limits.audio : limits.file;
      const data = await fetchBinary(item.url, { signal: this.#signal, fetch: this.#fetch, maxBytes: limit, timeoutMs: 15000 });
      if (!data) {
        if (item.kind !== "image") attachments.push({ kind: item.kind, ...(item.filename ? { filename: item.filename } : {}), ...(item.mime ? { mime: item.mime } : {}) });
        continue;
      }
      attachments.push({
        kind: item.kind, data,
        ...(item.filename ? { filename: item.filename } : {}),
        ...(item.mime ? { mime: item.mime } : {}),
      });
    }
    return attachments;
  }

  /** 上传本地资源到 KOOK /asset/create，返回可用于消息 content 的远端 URL。 */
  async #uploadAsset(bytes: Uint8Array, filename: string, mime: string, signal: AbortSignal): Promise<string> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(bytes)], { type: mime || "application/octet-stream" }), filename);
    const data = await this.#api("POST", "/asset/create", form, { signal, timeoutMs: Math.max(this.settings.requestTimeoutMs, 30000) });
    const url = data && typeof data.url === "string" ? data.url : "";
    if (!url) throw new Error("KOOK 上传资源失败：未返回 url");
    return url;
  }

  async #sendMessage(target: { kind: "direct" | "group"; id: string }, type: number, content: string, quote: string | undefined, signal: AbortSignal): Promise<void> {
    const path = target.kind === "direct" ? "/direct-message/create" : "/message/create";
    const payload: Record<string, unknown> = { target_id: target.id, content, type };
    if (quote) {
      payload.quote = quote;
      payload.reply_msg_id = quote;
    }
    await this.#api("POST", path, payload, { signal });
  }

  async send(message: HostOutgoingMessage, options: { signal: AbortSignal }, plan?: HubOutboundPlan): Promise<void> {
    if (this.#stopped) throw new Error("KOOK 子插件已停止");
    const plannedText = stripSourceLabels(typeof plan?.text === "string" ? plan.text : String(message?.text ?? ""));
    const originalText = stripSourceLabels(typeof message?.text === "string" ? message.text : plannedText);
    let text = plannedText;
    const voice = plan?.voice && typeof plan.voice.base64 === "string" && plan.voice.base64 ? plan.voice : undefined;
    const images = Array.isArray(plan?.images)
      ? plan.images.filter((item) => item && typeof item.base64 === "string" && item.base64)
      : [];
    if (!text.trim() && !voice && !images.length) return;
    const target = parsePeer(message.peer);
    if (!target) throw new Error("peer 格式无效：" + message.peer + "（应为 direct:<user_id> 或 group:<channel_id>[:<member>]）");
    const destination: { kind: "direct" | "group"; id: string } = { kind: target.kind === "direct" ? "direct" : "group", id: target.conversationId };
    if (!destination.id || /[\u0000-\u001f\u007f]/.test(destination.id)) throw new Error("KOOK 会话 ID 无效");
    const replyTo = typeof message.replyTo === "string" && message.replyTo.trim() ? message.replyTo.trim().slice(0, 200) : undefined;
    let replyUsed = false;
    const quoteFor = (): string | undefined => (replyTo && !replyUsed ? replyTo : undefined);

    // 1) 语音：上传资源后发 type=8 音频消息；失败时回退文本（保留交付）。
    if (voice) {
      options.signal.throwIfAborted();
      try {
        const bytes = Buffer.from(voice.base64, "base64");
        if (!bytes.length) throw new Error("TTS 未返回音频");
        const ext = /ogg|opus/i.test(voice.mime) ? "ogg" : /mp3|mpeg/i.test(voice.mime) ? "mp3" : "wav";
        const url = await this.#uploadAsset(new Uint8Array(bytes), "reply." + ext, voice.mime || "audio/wav", options.signal);
        await this.#sendMessage(destination, 8, url, quoteFor(), options.signal);
        if (replyTo) replyUsed = true;
      } catch (error: any) {
        if (options.signal.aborted || this.#stopped) throw error;
        this.#logger.warn("KOOK 语音发送失败，回退文本：" + this.#safe(error));
        if (!text.trim() && originalText.trim()) text = originalText;
      }
    }

    // 2) 图片：逐张上传为资源后发 type=2 图片消息。
    for (const image of images) {
      options.signal.throwIfAborted();
      const bytes = Buffer.from(image.base64, "base64");
      if (!bytes.length) continue;
      const mime = image.mime || "image/png";
      const ext = /jpeg|jpg/i.test(mime) ? "jpg" : /webp/i.test(mime) ? "webp" : "png";
      const url = await this.#uploadAsset(new Uint8Array(bytes), image.filename || "reply." + ext, mime, options.signal);
      await this.#sendMessage(destination, 2, url, quoteFor(), options.signal);
      if (replyTo) replyUsed = true;
    }

    // 3) 文本：按 4000 字符切分，以 KMarkdown（type=9）发送；仅首条携带引用。
    if (!text.trim()) return;
    const chunks = splitText(text, MESSAGE_MAX_CHARS);
    for (const chunk of chunks) {
      options.signal.throwIfAborted();
      await this.#sendMessage(destination, 9, chunk, quoteFor(), options.signal);
      if (replyTo) replyUsed = true;
    }
  }
}

/** 一次性验证令牌：调用 GET /user/me。 */
export async function testKook(settings: Settings, fetchLike?: FetchLike): Promise<{ ok: boolean; detail: string }> {
  const check = configured(settings);
  if (!check.ok) return { ok: false, detail: check.reason ?? "配置无效" };
  try {
    const doFetch = fetchLike ?? fetch;
    const response = await doFetch(settings.apiBase + "/user/me", {
      method: "GET",
      headers: { Authorization: "Bot " + settings.token, Accept: "application/json" },
      signal: AbortSignal.timeout(Math.max(2000, settings.requestTimeoutMs)),
    });
    const payload: any = await response.json().catch(() => null);
    if (!response.ok || !payload || (typeof payload.code === "number" && payload.code !== 0)) {
      const detail = payload && (payload.message || payload.msg) ? String(payload.message || payload.msg) : "HTTP " + response.status;
      return { ok: false, detail: safeError("KOOK 认证失败：" + detail, settings.token) };
    }
    const me = payload.data && typeof payload.data === "object" ? payload.data : payload;
    const name = (typeof me.username === "string" && me.username ? me.username : "KOOK Bot") +
      (me.identify_num ? "#" + me.identify_num : "");
    return { ok: true, detail: "连接成功：" + name + (me.id ? " · " + me.id : "") };
  } catch (error: any) {
    return { ok: false, detail: safeError(error, settings.token) };
  }
}
