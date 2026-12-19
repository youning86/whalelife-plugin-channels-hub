/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 飞书开放平台适配（零依赖，Node 24 内置 WebSocket + fetch）：
 *   - 长连接（事件订阅「使用长连接接收事件」）：POST /callback/ws/endpoint 取地址，
 *     按 lark-oapi 的 pbbp2.Frame protobuf 协议收事件、回 ACK、定时发 ping；
 *   - REST：tenant_access_token 缓存、发文本消息、下载图片资源、读取机器人信息。
 * 入站归一化后交给父插件过闸，放行后才下载图片；过滤、白名单、@ 规则、限频、群历史与权限均由父插件处理。
 */
import type { ChannelChild } from "../../../shared/child-runtime.ts";
import type { HostOutgoingMessage } from "../../../shared/context.ts";
import type { HubAttachment, HubMediaLimits, HubOutboundPlan, HubQuote } from "../../../shared/contract.ts";
import { guessMime, type FetchLike } from "../../../shared/media.ts";
import { isBotCalled, parsePeer, splitText, stripSourceLabels, truncateText } from "../../../shared/text.ts";
import { configured, type Settings } from "./config.ts";
import { decodeFrame, encodeFrame, headerValue, type Frame, type FrameHeader } from "./proto.ts";

const MESSAGE_MAX_CHARS = 3000;
const IMAGE_LIMIT_COUNT = 16;
const TOKEN_INVALID_CODES = new Set([99991661, 99991663, 99991668]);

type Logger = { info(message: string, detail?: unknown): void; warn(message: string, detail?: unknown): void; error(message: string, detail?: unknown): void };

export type FeishuSocket = {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
  binaryType?: string;
};

export type FeishuSocketFactory = (url: string) => FeishuSocket;

export type FeishuTimers = {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

const DEFAULT_TIMERS: FeishuTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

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

export function safeError(error: unknown, secret: string): string {
  let message = String((error as any)?.message ?? error ?? "未知错误");
  if (secret) message = message.split(secret).join("***");
  return message.slice(0, 300);
}

export type FeishuMedia = {
  kind: "image" | "audio" | "video" | "file";
  key?: string;
  filename?: string;
};

export type ParsedFeishu = {
  text: string;
  mentioned: boolean;
  imageKeys: string[];
  hasMedia: boolean;
  media: FeishuMedia[];
};

function mentionInfo(mention: any, botOpenId: string, botName: string): { name: string; self: boolean } {
  const id = mention?.id && typeof mention.id === "object" ? mention.id : {};
  const openId = String(id.open_id ?? "");
  const name = String(mention?.name ?? openId ?? "");
  const self = Boolean((botOpenId && openId === botOpenId) || (botName && mention?.name === botName));
  return { name: name || openId, self };
}

function pickPost(content: any): { title: string; rows: any[][] } {
  if (!content || typeof content !== "object") return { title: "", rows: [] };
  let body = content;
  if (!Array.isArray(content.content)) {
    const preferred = ["zh_cn", "en_us", "ja_jp"];
    const keys = [...preferred.filter((key) => content[key] && typeof content[key] === "object"),
      ...Object.keys(content).filter((key) => !preferred.includes(key) && content[key] && typeof content[key] === "object")];
    const found = keys.map((key) => content[key]).find((item) => item && Array.isArray(item.content));
    if (found) body = found;
  }
  const title = typeof body.title === "string" ? body.title : "";
  const rows = Array.isArray(body.content)
    ? body.content.map((row: any) => Array.isArray(row) ? row : row && typeof row === "object" ? [row] : [])
    : [];
  return { title, rows };
}

/** 解析飞书消息内容（text / post / image / 占位类型），产出正文、是否 @ 机器人、图片 key。 */
export function parseFeishuMessage(message: { message_type?: unknown; content?: unknown; mentions?: unknown }, botOpenId: string, botName: string): ParsedFeishu {
  const messageType = typeof message.message_type === "string" ? message.message_type : "";
  let content: any = {};
  if (typeof message.content === "string") {
    try { content = JSON.parse(message.content); } catch { content = {}; }
  } else if (message.content && typeof message.content === "object") {
    content = message.content;
  }
  if (!content || typeof content !== "object") content = {};
  const mentions: any[] = Array.isArray(message.mentions) ? message.mentions : [];
  const mentionMap = new Map<string, { name: string; self: boolean }>();
  let mentioned = false;
  for (const mention of mentions) {
    const key = typeof mention?.key === "string" ? mention.key : "";
    const info = mentionInfo(mention, botOpenId, botName);
    if (key) mentionMap.set(key, info);
  }
  const substitute = (value: string): string => value.replace(/@_user_\d+/g, (token) => {
    const hit = mentionMap.get(token);
    if (!hit) return token;
    if (hit.self) mentioned = true;
    return hit.self ? " " : "@" + hit.name;
  });

  const imageKeys: string[] = [];
  const media: FeishuMedia[] = [];
  let text = "";
  const pushImage = (value: unknown) => {
    if (typeof value !== "string" || !value) return;
    if (imageKeys.length < IMAGE_LIMIT_COUNT) imageKeys.push(value);
    if (media.length < 32) media.push({ kind: "image", key: value, filename: "image" });
  };
  const pushMedia = (item: FeishuMedia) => { if (media.length < 32) media.push(item); };

  if (messageType === "text") {
    text = substitute(String(content.text ?? ""));
  } else if (messageType === "post") {
    const { title, rows } = pickPost(content);
    const lines: string[] = [];
    if (title) lines.push(substitute(title));
    for (const row of rows) {
      const parts: string[] = [];
      for (const element of row) {
        if (!element || typeof element !== "object") continue;
        const tag = String(element.tag ?? "");
        if (tag === "text") parts.push(substitute(String(element.text ?? "")));
        else if (tag === "a") {
          const label = String(element.text ?? "");
          const href = String(element.href ?? "");
          parts.push(label && href ? label + "(" + href + ")" : label || href);
        } else if (tag === "at") {
          const userId = String(element.user_id ?? element.open_id ?? element.id?.open_id ?? "");
          const userName = String(element.user_name ?? element.name ?? "");
          const self = Boolean((botOpenId && userId === botOpenId) || (botName && userName === botName));
          if (self) mentioned = true;
          else if (userName || userId) parts.push("@" + (userName || userId));
        } else if (tag === "img") {
          pushImage(element.image_key);
        } else if (tag === "media") {
          pushMedia({ kind: "video", ...(typeof element.file_key === "string" ? { key: element.file_key } : {}), filename: typeof element.file_name === "string" && element.file_name ? element.file_name : "video" });
        } else if (tag === "emotion") {
          parts.push("[表情]");
        } else if (typeof element.text === "string") parts.push(element.text);
      }
      const line = parts.join("").trim();
      if (line) lines.push(line);
    }
    text = lines.join("\n");
  } else if (messageType === "image") {
    pushImage(content.image_key);
  } else if (messageType === "file") {
    pushMedia({
      kind: "file",
      ...(typeof content.file_key === "string" ? { key: content.file_key } : {}),
      filename: typeof content.file_name === "string" && content.file_name ? content.file_name : "文件",
    });
  } else if (messageType === "audio") {
    pushMedia({
      kind: "audio",
      ...(typeof content.file_key === "string" ? { key: content.file_key } : {}),
      filename: typeof content.file_name === "string" && content.file_name ? content.file_name : "audio.opus",
    });
  } else if (messageType === "media") {
    pushMedia({
      kind: "video",
      ...(typeof content.file_key === "string" ? { key: content.file_key } : {}),
      filename: typeof content.file_name === "string" && content.file_name ? content.file_name : "video.mp4",
    });
  } else if (messageType === "sticker") {
    text = "[表情]";
  } else if (messageType === "interactive") {
    text = "[卡片]";
  } else if (messageType === "share_chat" || messageType === "share_user") {
    text = "[卡片]";
  } else if (messageType === "system") {
    text = "[系统消息]";
  } else if (messageType) {
    text = typeof content.text === "string" ? substitute(content.text) : "[消息]";
  }

  text = text.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { text, mentioned, imageKeys, hasMedia: media.length > 0, media };
}

export type FeishuClientOptions = {
  settings: Settings;
  child: ChannelChild;
  logger: Logger;
  signal: AbortSignal;
  fetch?: FetchLike;
  makeSocket?: FeishuSocketFactory;
  timers?: FeishuTimers;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
};

export class FeishuClient {
  settings: Settings;
  #child: ChannelChild;
  #logger: Logger;
  #outerSignal: AbortSignal;
  #controller = new AbortController();
  #signal: AbortSignal;
  #fetch: FetchLike;
  #makeSocket: FeishuSocketFactory;
  #timers: FeishuTimers;
  #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  #now: () => number;
  #stopped = false;
  #socket: FeishuSocket | null = null;
  #token: { value: string; expiresAt: number } | null = null;
  #frames: Promise<void> = Promise.resolve();
  #fragments = new Map<string, { pieces: Array<Uint8Array | null>; at: number }>();
  botOpenId = "";
  botName = "";

  constructor(options: FeishuClientOptions) {
    this.settings = options.settings;
    this.#child = options.child;
    this.#logger = options.logger;
    this.#outerSignal = options.signal;
    this.#signal = AbortSignal.any([options.signal, this.#controller.signal]);
    this.#fetch = options.fetch ?? fetch;
    this.#makeSocket = options.makeSocket ?? ((url: string) => {
      const socket = new WebSocket(url);
      try { socket.binaryType = "arraybuffer"; } catch { /* 某些实现只读 */ }
      return socket as unknown as FeishuSocket;
    });
    this.#timers = options.timers ?? DEFAULT_TIMERS;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#now = options.now ?? Date.now;
  }

  get stopped(): boolean { return this.#stopped; }
  get socketOpen(): boolean { return this.#socket !== null; }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    const socket = this.#socket;
    this.#socket = null;
    try { socket?.close(1000, "plugin stopped"); } catch { /* 已断开 */ }
    try { this.#controller.abort(abortError()); } catch { /* 已取消 */ }
  }

  async start(): Promise<void> {
    if (!this.settings.enabled) { await this.#child.report("disabled", "插件已停用"); return; }
    const check = configured(this.settings);
    if (!check.ok) { await this.#child.report("error", check.reason ?? "连接配置无效"); return; }
    await this.#child.report("connecting", "正在连接飞书开放平台");
    void this.#run().catch((error: any) => {
      if (this.#stopped || this.#outerSignal.aborted) return;
      this.#logger.warn("飞书长连接循环异常退出：" + safeError(error, this.settings.appSecret));
    });
  }

  #identity(): string {
    return (this.botName || "飞书机器人") + (this.botOpenId ? " · " + this.botOpenId : this.settings.appId ? " · " + this.settings.appId : "");
  }

  async #run(): Promise<void> {
    let backoff = 1000;
    while (!this.#stopped) {
      try {
        await this.#tenantToken();
        try { await this.#loadBotIdentity(); }
        catch (error: any) { this.#logger.warn("读取飞书机器人信息失败（不影响长连接）：" + safeError(error, this.settings.appSecret)); }
        const endpoint = await this.#getEndpoint();
        if (this.#stopped) return;
        await this.#child.report("connecting", "已获取长连接地址，正在建立 WebSocket");
        await this.#connect(endpoint.url, endpoint.serviceId, endpoint.pingIntervalMs);
        backoff = 1000;
      } catch (error: any) {
        if (this.#stopped || this.#outerSignal.aborted) return;
        const detail = safeError(error, this.settings.appSecret);
        await this.#child.report("error", detail).catch(() => undefined);
        this.#logger.warn("飞书连接失败：" + detail);
      }
      if (this.#stopped) return;
      await this.#child.report("reconnecting", "将在 " + Math.round(backoff / 1000) + " 秒后重连").catch(() => undefined);
      try { await this.#sleep(backoff, this.#signal); }
      catch { return; }
      backoff = Math.min(60000, backoff * 2);
    }
  }

  async #getEndpoint(): Promise<{ url: string; serviceId: number; pingIntervalMs: number }> {
    const signal = AbortSignal.any([this.#signal, AbortSignal.timeout(Math.max(1000, this.settings.requestTimeoutMs))]);
    const response = await this.#fetch(this.settings.apiBase + "/callback/ws/endpoint", {
      method: "POST",
      headers: { "Content-Type": "application/json", locale: "zh" },
      body: JSON.stringify({ AppID: this.settings.appId, AppSecret: this.settings.appSecret }),
      signal,
    });
    const payload: any = await response.json().catch(() => null);
    if (!response.ok || !payload || payload.code !== 0) {
      const detail = payload && typeof payload.msg === "string" ? payload.msg : "HTTP " + response.status;
      throw new Error("飞书获取长连接地址失败：" + detail);
    }
    const url = String(payload.data?.URL ?? "");
    if (!/^wss?:\/\//i.test(url)) throw new Error("飞书长连接地址无效");
    let serviceId = 0;
    try { serviceId = Number(new URL(url).searchParams.get("service_id")) || 0; } catch { serviceId = 0; }
    const conf = payload.data?.ClientConfig;
    const pingSec = Number(conf && typeof conf === "object" ? conf.PingInterval : NaN);
    const pingIntervalMs = Math.max(250, Number.isFinite(pingSec) && pingSec > 0 ? pingSec * 1000 : 120000);
    return { url, serviceId, pingIntervalMs };
  }

  async #loadBotIdentity(): Promise<void> {
    const payload = await this.#openApi("GET", "/open-apis/bot/v3/info");
    const bot = payload?.bot ?? payload?.data?.bot ?? payload?.data;
    if (bot && typeof bot === "object") {
      if (typeof bot.open_id === "string") this.botOpenId = bot.open_id;
      if (typeof bot.app_name === "string") this.botName = bot.app_name;
    }
  }

  async #tenantToken(force = false): Promise<string> {
    if (!force && this.#token && this.#token.expiresAt > this.#now()) return this.#token.value;
    const signal = AbortSignal.any([this.#signal, AbortSignal.timeout(Math.max(1000, this.settings.requestTimeoutMs))]);
    const response = await this.#fetch(this.settings.apiBase + "/open-apis/auth/v3/tenant_access_token/internal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: this.settings.appId, app_secret: this.settings.appSecret }),
      signal,
    });
    const payload: any = await response.json().catch(() => null);
    if (!response.ok || !payload || payload.code !== 0 || typeof payload.tenant_access_token !== "string") {
      const detail = payload && typeof payload.msg === "string" ? payload.msg : "HTTP " + response.status;
      throw new Error("飞书获取 tenant_access_token 失败：" + detail);
    }
    const expire = Number(payload.expire);
    const ttl = Number.isFinite(expire) && expire > 0 ? Math.max(30, expire - 60) : 7140;
    this.#token = { value: payload.tenant_access_token, expiresAt: this.#now() + ttl * 1000 };
    return this.#token.value;
  }

  async #openApi(method: string, path: string, body?: unknown, requestSignal?: AbortSignal): Promise<any> {
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.#tenantToken(attempt > 0);
      const signal = AbortSignal.any([
        this.#signal,
        ...(requestSignal ? [requestSignal] : []),
        AbortSignal.timeout(Math.max(1000, this.settings.requestTimeoutMs)),
      ]);
      const response = await this.#fetch(this.settings.apiBase + path, {
        method,
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal,
      });
      const payload: any = await response.json().catch(() => null);
      const code = Number(payload?.code);
      if (response.status === 401 || TOKEN_INVALID_CODES.has(code)) {
        this.#token = null;
        lastError = new Error("飞书 API " + method + " " + path.split("?")[0] + " 失败：" + (payload?.msg ?? "HTTP " + response.status));
        if (attempt === 0) continue;
        throw lastError;
      }
      if (!response.ok || (payload && typeof payload.code === "number" && payload.code !== 0)) {
        const detail = payload && typeof payload.msg === "string" ? payload.msg : "HTTP " + response.status;
        throw new Error("飞书 API " + method + " " + path.split("?")[0] + " 失败：" + detail);
      }
      return payload;
    }
    throw lastError ?? new Error("飞书 API 请求失败");
  }

  async #connect(url: string, serviceId: number, pingIntervalMs: number): Promise<void> {
    if (this.#stopped) return;
    let socket: FeishuSocket;
    try { socket = this.#makeSocket(url); }
    catch (error: any) { throw new Error("建立飞书长连接 WebSocket 失败：" + safeError(error, "")); }
    this.#socket = socket;
    await new Promise<void>((resolve) => {
      let settled = false;
      let ping: unknown = null;
      let currentPingMs = pingIntervalMs;
      const clearPing = () => { if (ping !== null) { this.#timers.clear(ping); ping = null; } };
      const finish = () => {
        if (settled) return;
        settled = true;
        clearPing();
        if (this.#socket === socket) this.#socket = null;
        resolve();
      };
      const startPing = () => {
        clearPing();
        ping = this.#timers.set(() => {
          ping = null;
          if (settled || this.#stopped || this.#socket !== socket) return;
          try {
            socket.send(encodeFrame({ seqId: 0, logId: 0, service: serviceId, method: 0, headers: [{ key: "type", value: "ping" }] }));
          } catch { /* 连接已断开，close 事件会处理 */ }
          startPing();
        }, currentPingMs);
      };
      const sendFrame = (frame: FrameInputLike) => {
        try { socket.send(encodeFrame(frame)); }
        catch (error: any) { this.#logger.warn("发送飞书帧失败：" + safeError(error, this.settings.appSecret)); }
      };
      socket.addEventListener("open", () => {
        if (this.#socket !== socket) return;
        void this.#child.report("online", "长连接已建立", this.#identity()).catch(() => undefined);
        startPing();
      });
      socket.addEventListener("message", (event: any) => {
        if (this.#socket !== socket) return;
        const data = event?.data;
        this.#frames = this.#frames.then(async () => {
          const bytes = await this.#toBytes(data);
          if (!bytes || this.#stopped || this.#socket !== socket) return;
          await this.#onFrame(bytes, socket, serviceId, (ms) => { currentPingMs = Math.max(250, ms); });
        }).catch((error: any) => {
          this.#logger.warn("处理飞书长连接帧失败：" + safeError(error, this.settings.appSecret));
        });
      });
      socket.addEventListener("error", () => { /* 通常随后触发 close */ });
      socket.addEventListener("close", (event: any) => {
        if (!this.#stopped && !settled && this.#socket === socket) {
          const code = Number(event?.code) || 0;
          void this.#child.report("reconnecting", "长连接已断开（代码 " + code + "）").catch(() => undefined);
        }
        finish();
      });
    });
  }

  async #toBytes(data: unknown): Promise<Uint8Array | null> {
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (data && typeof (data as any).arrayBuffer === "function") {
      try { return new Uint8Array(await (data as any).arrayBuffer()); } catch { return null; }
    }
    if (typeof data === "string") {
      // 非标准实现可能以字符串传二进制；仅在看起来像 base64 时尝试解码。
      if (/^[A-Za-z0-9+/]+={0,2}$/.test(data) && data.length >= 8 && data.length % 4 === 0) {
        try { return new Uint8Array(Buffer.from(data, "base64")); } catch { return null; }
      }
    }
    return null;
  }

  #combine(msgId: string, sum: number, seq: number, payload: Uint8Array): Uint8Array | null {
    let entry = this.#fragments.get(msgId);
    if (!entry) {
      entry = { pieces: new Array(sum).fill(null), at: this.#now() };
      this.#fragments.set(msgId, entry);
      if (this.#fragments.size > 100) {
        const oldest = this.#fragments.keys().next().value;
        if (oldest !== undefined) this.#fragments.delete(oldest);
      }
    }
    if (seq < 0 || seq >= entry.pieces.length) return null;
    entry.pieces[seq] = payload;
    if (entry.pieces.some((piece) => !piece)) return null;
    this.#fragments.delete(msgId);
    const total = entry.pieces.reduce((length, piece) => length + (piece ? piece.length : 0), 0);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const piece of entry.pieces) { if (piece) { merged.set(piece, offset); offset += piece.length; } }
    return merged;
  }

  async #onFrame(bytes: Uint8Array, socket: FeishuSocket, serviceId: number, setPing: (ms: number) => void): Promise<void> {
    let frame: Frame;
    try { frame = decodeFrame(bytes); }
    catch (error: any) { this.#logger.warn("无法解析飞书长连接帧：" + safeError(error, this.settings.appSecret)); return; }
    if (frame.method === 0) {
      const type = headerValue(frame, "type");
      if (type === "pong" && frame.payload.length) {
        try {
          const conf = JSON.parse(textDecoder.decode(frame.payload));
          const pingSec = Number(conf?.PingInterval);
          if (Number.isFinite(pingSec) && pingSec > 0) setPing(Math.max(250, pingSec * 1000));
        } catch { /* 忽略非 JSON pong 配置 */ }
      }
      return;
    }
    if (frame.method !== 1) return;
    const type = headerValue(frame, "type");
    if (type !== "event") return; // card 回调暂不处理

    const msgId = headerValue(frame, "message_id");
    const sum = Math.max(1, Math.trunc(Number(headerValue(frame, "sum")) || 1));
    const seq = Math.max(0, Math.trunc(Number(headerValue(frame, "seq")) || 0));
    const payload = sum > 1 ? this.#combine(msgId || ("frame:" + frame.seqId + ":" + frame.logId), sum, seq, frame.payload) : frame.payload;
    if (!payload) return;

    const started = this.#now();
    let event: any = null;
    let valid = true;
    try { event = JSON.parse(textDecoder.decode(payload)); }
    catch { valid = false; }

    // 先把事件处理挂到后台，再立刻回 ACK：模型生成可能几十秒，不能让飞书等待超时重投。
    if (valid) {
      void this.handleEvent(event).catch((error: any) => {
        this.#logger.warn("处理飞书事件失败：" + safeError(error, this.settings.appSecret));
      });
    }
    const headers: FrameHeader[] = frame.headers.filter((header) => header.key !== "biz_rt");
    headers.push({ key: "biz_rt", value: String(Math.max(0, Math.round(this.#now() - started))) });
    const response = encodeFrame({
      seqId: frame.seqId, logId: frame.logId, service: frame.service || serviceId, method: frame.method,
      headers, payloadEncoding: frame.payloadEncoding, payloadType: frame.payloadType,
      payload: textEncoder.encode(JSON.stringify({ code: valid ? 200 : 500 })),
      logIdNew: frame.logIdNew,
    });
    try { socket.send(response); }
    catch (error: any) { this.#logger.warn("发送飞书事件 ACK 失败：" + safeError(error, this.settings.appSecret)); }
  }

  async handleEvent(event: any): Promise<void> {
    if (!event || typeof event !== "object") return;
    const header = event.header;
    if (!header || typeof header !== "object") return;
    if (header.event_type === "im.message.recalled_v1") {
      const payload = event.event;
      const messageId = typeof payload?.message_id === "string" ? payload.message_id : "";
      const chatId = typeof payload?.chat_id === "string" ? payload.chat_id : "";
      if (messageId && typeof this.#child.revoke === "function") {
        try { await this.#child.revoke(messageId, chatId || undefined); }
        catch (error: any) { this.#logger.warn("飞书撤回清理失败：" + safeError(error, this.settings.appSecret)); }
      }
      return;
    }
    if (header.event_type !== "im.message.receive_v1") return;
    const payload = event.event;
    if (!payload || typeof payload !== "object") return;
    const sender = payload.sender;
    if (sender && typeof sender.sender_type === "string" && sender.sender_type !== "user") return;
    const ids = sender && sender.sender_id && typeof sender.sender_id === "object" ? sender.sender_id : {};
    const senderId = String(ids.open_id ?? ids.user_id ?? ids.union_id ?? "");
    if (!senderId) return;
    if (this.botOpenId && senderId === this.botOpenId) return;
    const message = payload.message;
    if (!message || typeof message !== "object") return;
    const chatId = String(message.chat_id ?? "");
    const messageId = String(message.message_id ?? "");
    if (!chatId || !messageId) return;
    const parsed = parseFeishuMessage(message, this.botOpenId, this.botName);
    const kind: "direct" | "group" = message.chat_type === "p2p" ? "direct" : "group";
    const hasMedia = parsed.media.length > 0;
    let text = parsed.text;
    if (!text && !hasMedia && message.message_type === "image") text = "[图片]";
    const atMentioned = kind === "group" ? parsed.mentioned : false;
    let mentioned = atMentioned;
    if (kind === "group" && !mentioned && isBotCalled(parsed.text, [this.botName])) mentioned = true;
    const rootId = typeof message.root_id === "string" && message.root_id && message.root_id !== messageId ? message.root_id : "";
    const replyToRaw = typeof message.parent_id === "string" && message.parent_id ? message.parent_id : rootId;
    const replyTo = replyToRaw.slice(0, 200);
    let quote: HubQuote | undefined;
    if (replyTo) {
      const quoted = await this.#fetchQuoted(replyTo);
      if (quoted) {
        if (kind === "group" && quoted.self) mentioned = true;
        quote = {
          messageId: replyTo,
          ...(quoted.senderId ? { senderId: quoted.senderId } : {}),
          ...(quoted.text ? { text: truncateText(quoted.text, 500) } : {}),
          ...(quoted.hasMedia ? { hasMedia: true } : {}),
        };
      } else {
        quote = { messageId: replyTo };
      }
    }
    const created = Number(message.create_time);
    const timestamp = Number.isFinite(created) && created > 0 ? (created < 1e12 ? created * 1000 : created) : this.#now();
    await this.#child.deliver({
      kind,
      conversationId: chatId,
      senderId,
      senderName: "",
      messageId,
      text,
      mentioned,
      atMentioned,
      hasMedia,
      ...(quote ? { quote } : {}),
      ...(replyTo ? { replyTo } : {}),
      timestamp,
    }, {
      collectAttachments: hasMedia ? (limits) => this.#collectAttachments(messageId, parsed.media, limits) : undefined,
    });
  }

  /** 回复/引用 Bot 消息时读取被引用消息（GET /im/v1/messages/:message_id）；缺权限或失败按普通引用继续。 */
  async #fetchQuoted(messageId: string): Promise<{ self: boolean; senderId: string; text: string; hasMedia: boolean } | null> {
    try {
      const payload = await this.#openApi("GET", "/open-apis/im/v1/messages/" + encodeURIComponent(messageId));
      const item = Array.isArray(payload?.data?.items) ? payload.data.items[0] : payload?.data;
      if (!item || typeof item !== "object") return null;
      const sender = item.sender && typeof item.sender === "object" ? item.sender : {};
      const senderId = String(sender.id ?? "");
      const self = Boolean((this.botOpenId && senderId === this.botOpenId) || sender.sender_type === "app");
      const msgType = String(item.msg_type ?? "");
      const content = typeof item.body?.content === "string" ? item.body.content : "";
      const parsed = parseFeishuMessage({ message_type: msgType, content, mentions: [] }, this.botOpenId, this.botName);
      const hasMedia = parsed.hasMedia || msgType === "image" || msgType === "file" || msgType === "audio" || msgType === "media";
      return { self, senderId, text: parsed.text, hasMedia };
    } catch (error: any) {
      this.#logger.warn("读取飞书被引用消息失败（按普通引用继续）：" + safeError(error, this.settings.appSecret));
      return null;
    }
  }

  /** 下载飞书消息资源原始字节（图片/音频/文件共用）；401 或 token 失效时刷新并重试一次。 */
  async #downloadBytes(messageId: string, key: string, resourceType: "image" | "file", limit: number): Promise<Uint8Array | null> {
    if (limit <= 0) return null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.#tenantToken(attempt > 0);
      const signal = AbortSignal.any([this.#signal, AbortSignal.timeout(Math.max(1000, this.settings.requestTimeoutMs))]);
      const response = await this.#fetch(
        this.settings.apiBase + "/open-apis/im/v1/messages/" + encodeURIComponent(messageId) + "/resources/" + encodeURIComponent(key) + "?type=" + resourceType,
        { method: "GET", headers: { Authorization: "Bearer " + token }, signal },
      );
      if (response.status === 401) { this.#token = null; if (attempt === 0) continue; return null; }
      if (!response.ok) return null;
      const length = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(length) && length > limit) return null;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!bytes.length || bytes.length > limit) return null;
      return bytes;
    }
    return null;
  }

  async #collectAttachments(messageId: string, media: FeishuMedia[], limits: HubMediaLimits): Promise<HubAttachment[]> {
    const attachments: HubAttachment[] = [];
    const max = Math.max(0, limits.maxAttachments ?? 32);
    for (const item of media) {
      if (this.#signal.aborted || attachments.length >= max) break;
      const filename = item.filename;
      if (item.kind === "video") {
        let data: Uint8Array | null = null;
        if (limits.video > 0 && item.key) {
          try { data = await this.#downloadBytes(messageId, item.key, "file", limits.video); }
          catch (error: any) { this.#logger.warn("下载飞书视频失败：" + safeError(error, this.settings.appSecret)); }
        }
        attachments.push({ kind: "video", ...(filename ? { filename } : {}), ...(data ? { data } : {}) });
        continue;
      }
      const limit = item.kind === "image" ? limits.image : item.kind === "audio" ? limits.audio : limits.file;
      if (!item.key) {
        if (item.kind !== "image") attachments.push({ kind: item.kind, ...(filename ? { filename } : {}) });
        continue;
      }
      let data: Uint8Array | null = null;
      try {
        data = await this.#downloadBytes(messageId, item.key, item.kind === "image" ? "image" : "file", limit);
      } catch (error: any) {
        this.#logger.warn("下载飞书媒体失败：" + safeError(error, this.settings.appSecret));
      }
      if (!data) {
        if (item.kind !== "image") attachments.push({ kind: item.kind, ...(filename ? { filename } : {}) });
        continue;
      }
      const mime = filename ? guessMime(filename) : "application/octet-stream";
      attachments.push({
        kind: item.kind, data,
        ...(filename ? { filename } : {}),
        ...(mime !== "application/octet-stream" ? { mime } : {}),
      });
    }
    return attachments;
  }

  /** 飞书发送语音：当前 TTS 输出 WAV，飞书原生语音要求 opus，故先作为音频文件上传并以文件消息发送。 */
  async #uploadAudio(bytes: Uint8Array, mime: string): Promise<string> {
    const ext = /ogg|opus/i.test(mime) ? "ogg" : /mpeg|mp3/i.test(mime) ? "mp3" : /mp4|m4a/i.test(mime) ? "m4a" : "wav";
    const fileType = /ogg|opus/i.test(mime) ? "opus" : "stream";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.#tenantToken(attempt > 0);
      const form = new FormData();
      form.append("file_type", fileType);
      form.append("file_name", "reply." + ext);
      form.append("file", new Blob([new Uint8Array(bytes)], { type: mime }), "reply." + ext);
      const signal = AbortSignal.any([this.#signal, AbortSignal.timeout(Math.max(1000, this.settings.requestTimeoutMs))]);
      const response = await this.#fetch(this.settings.apiBase + "/open-apis/im/v1/files", {
        method: "POST",
        headers: { Authorization: "Bearer " + token },
        body: form,
        signal,
      });
      const payload: any = await response.json().catch(() => null);
      const code = Number(payload?.code);
      if (response.status === 401 || TOKEN_INVALID_CODES.has(code)) {
        this.#token = null;
        if (attempt === 0) continue;
      }
      if (!response.ok || !payload || payload.code !== 0 || typeof payload?.data?.file_key !== "string") {
        const detail = payload && typeof payload.msg === "string" ? payload.msg : "HTTP " + response.status;
        throw new Error("飞书上传语音文件失败：" + detail);
      }
      return payload.data.file_key;
    }
    throw new Error("飞书上传语音文件失败");
  }

  /** 飞书上传消息图片：POST /open-apis/im/v1/images（multipart，image_type=message）→ image_key。 */
  async #uploadImage(bytes: Uint8Array, mime: string, filename?: string): Promise<string> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.#tenantToken(attempt > 0);
      const form = new FormData();
      form.append("image_type", "message");
      form.append("image", new Blob([new Uint8Array(bytes)], { type: mime || "image/png" }), filename || "reply.png");
      const signal = AbortSignal.any([this.#signal, AbortSignal.timeout(Math.max(1000, this.settings.requestTimeoutMs))]);
      const response = await this.#fetch(this.settings.apiBase + "/open-apis/im/v1/images", {
        method: "POST",
        headers: { Authorization: "Bearer " + token },
        body: form,
        signal,
      });
      const payload: any = await response.json().catch(() => null);
      const code = Number(payload?.code);
      if (response.status === 401 || TOKEN_INVALID_CODES.has(code)) {
        this.#token = null;
        if (attempt === 0) continue;
      }
      if (!response.ok || !payload || payload.code !== 0 || typeof payload?.data?.image_key !== "string") {
        const detail = payload && typeof payload.msg === "string" ? payload.msg : "HTTP " + response.status;
        throw new Error("飞书上传图片失败：" + detail);
      }
      return payload.data.image_key;
    }
    throw new Error("飞书上传图片失败");
  }

  async send(message: HostOutgoingMessage, options: { signal: AbortSignal }, plan?: HubOutboundPlan): Promise<void> {
    if (this.#stopped) throw new Error("飞书子插件已停止");
    const text = stripSourceLabels(typeof plan?.text === "string" ? plan.text : String(message?.text ?? ""));
    const voice = plan?.voice && typeof plan.voice.base64 === "string" && plan.voice.base64 ? plan.voice : undefined;
    const images = Array.isArray(plan?.images)
      ? plan.images.filter((item) => item && typeof item.base64 === "string" && item.base64)
      : [];
    if (!text.trim() && !voice && !images.length) return;
    const target = parsePeer(message.peer);
    if (!target) throw new Error("peer 格式无效：" + message.peer + "（应为 direct:<chat_id> 或 group:<chat_id>[:<member>]）");
    if (voice) {
      options.signal.throwIfAborted();
      const bytes = Buffer.from(voice.base64, "base64");
      if (bytes.length) {
        try {
          const fileKey = await this.#uploadAudio(new Uint8Array(bytes), voice.mime);
          await this.#openApi("POST", "/open-apis/im/v1/messages?receive_id_type=chat_id", {
            receive_id: target.conversationId,
            msg_type: "file",
            content: JSON.stringify({ file_key: fileKey }),
          }, options.signal);
        } catch (error: any) {
          throw new Error(safeError(error, this.settings.appSecret));
        }
      }
    }
    for (const image of images) {
      options.signal.throwIfAborted();
      const bytes = Buffer.from(image.base64, "base64");
      if (!bytes.length) continue;
      try {
        const imageKey = await this.#uploadImage(new Uint8Array(bytes), image.mime || "image/png", image.filename);
        await this.#openApi("POST", "/open-apis/im/v1/messages?receive_id_type=chat_id", {
          receive_id: target.conversationId,
          msg_type: "image",
          content: JSON.stringify({ image_key: imageKey }),
        }, options.signal);
      } catch (error: any) {
        throw new Error(safeError(error, this.settings.appSecret));
      }
    }
    if (!text.trim()) return;
    const chunks = splitText(text, MESSAGE_MAX_CHARS);
    for (const chunk of chunks) {
      options.signal.throwIfAborted();
      try {
        await this.#openApi("POST", "/open-apis/im/v1/messages?receive_id_type=chat_id", {
          receive_id: target.conversationId,
          msg_type: "text",
          content: JSON.stringify({ text: chunk }),
        }, options.signal);
      } catch (error: any) {
        throw new Error(safeError(error, this.settings.appSecret));
      }
    }
  }
}

type FrameInputLike = Parameters<typeof encodeFrame>[0];

/** 一次性验证应用凭据：获取 tenant_access_token（并尝试读机器人信息）。 */
export async function testFeishu(settings: Settings, fetchLike?: FetchLike): Promise<{ ok: boolean; detail: string }> {
  const check = configured(settings);
  if (!check.ok) return { ok: false, detail: check.reason ?? "配置无效" };
  try {
    const doFetch = fetchLike ?? fetch;
    const response = await doFetch(settings.apiBase + "/open-apis/auth/v3/tenant_access_token/internal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: settings.appId, app_secret: settings.appSecret }),
      signal: AbortSignal.timeout(Math.max(2000, settings.requestTimeoutMs)),
    });
    const payload: any = await response.json().catch(() => null);
    if (!response.ok || !payload || payload.code !== 0) {
      const detail = payload && typeof payload.msg === "string" ? payload.msg : "HTTP " + response.status;
      return { ok: false, detail: safeError("飞书鉴权失败：" + detail, settings.appSecret) };
    }
    let botName = "";
    try {
      const botResponse = await doFetch(settings.apiBase + "/open-apis/bot/v3/info", {
        method: "GET",
        headers: { Authorization: "Bearer " + payload.tenant_access_token },
        signal: AbortSignal.timeout(Math.max(2000, settings.requestTimeoutMs)),
      });
      const botPayload: any = await botResponse.json().catch(() => null);
      const bot = botPayload?.bot ?? botPayload?.data?.bot;
      if (bot && typeof bot.app_name === "string") botName = bot.app_name;
    } catch { /* 机器人信息只作展示 */ }
    return { ok: true, detail: "鉴权成功：" + (botName || settings.appId) + (botName ? "（" + settings.appId + "）" : "") };
  } catch (error: any) {
    return { ok: false, detail: safeError(error, settings.appSecret) };
  }
}
