/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * QQ 官方机器人适配（零依赖，使用 Node 24 内置 WebSocket / fetch，参考 AstrBot 的 qqofficial 适配器与 botpy 协议）：
 *   - OpenAPI：getAppAccessToken 获取 App Access Token（自动缓存/提前刷新），Authorization: QQBot <token>；
 *   - Gateway：GET /gateway/bot → WebSocket Hello(10) → Identify(2)/Resume(6) → 心跳(1)，
 *     处理 READY / RESUMED 与群聊、单聊、频道、频道私信消息事件；
 *   - REST：群聊 /v2/groups/{group_openid}/messages、单聊 /v2/users/{openid}/messages、
 *     频道 /channels/{channel_id}/messages、频道私信 /dms/{guild_id}/messages，媒体经 /files 上传后以 msg_type=7 发送；
 *   - 入站归一化后交给父插件过闸，放行后才下载附件；过滤、白名单、限频、历史与权限全部由父插件处理。
 */
import type { ChannelChild } from "../../../shared/child-runtime.ts";
import type { HostOutgoingMessage } from "../../../shared/context.ts";
import type { HubAttachment, HubMediaLimits, HubOutboundImage, HubOutboundPlan, HubQuote } from "../../../shared/contract.ts";
import { fetchBinary, guessMime, type FetchLike } from "../../../shared/media.ts";
import { isBotCalled, parsePeer, splitText, stripSourceLabels, truncateText } from "../../../shared/text.ts";
import { apiBaseFor, configured, type Settings } from "./config.ts";

const MESSAGE_MAX_CHARS = 1700;
const MEDIA_LIMIT_COUNT = 32;
const HEARTBEAT_DEFAULT_MS = 41250;
const INTENT_GUILDS = 1 << 0;
const INTENT_GUILD_DIRECT = 1 << 12;
const INTENT_PUBLIC_MESSAGES = 1 << 25;
const INTENT_INTERACTION = 1 << 26;
const INTENT_PUBLIC_GUILD_MESSAGES = 1 << 30;

type Logger = { info(message: string, detail?: unknown): void; warn(message: string, detail?: unknown): void; error(message: string, detail?: unknown): void };

export type GatewaySocket = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
};

export type GatewaySocketFactory = (url: string) => GatewaySocket;

export type QQOfficialTimers = {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

const DEFAULT_TIMERS: QQOfficialTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type QQOfficialClientOptions = {
  settings: Settings;
  child: ChannelChild;
  logger: Logger;
  signal: AbortSignal;
  fetch?: FetchLike;
  makeSocket?: GatewaySocketFactory;
  timers?: QQOfficialTimers;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  random?: () => number;
};

type QQScene = "group" | "c2c" | "guild" | "guild_dm";
type QQMedia = {
  kind: "image" | "audio" | "video" | "file";
  url: string;
  filename?: string;
  mime?: string;
  size?: number;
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

/** 任何错误文本都不能带出 appSecret 或 access token。 */
export function safeError(error: unknown, ...secrets: Array<string | undefined | null>): string {
  let message = String((error as any)?.message ?? error ?? "未知错误");
  for (const secret of secrets) {
    if (secret && secret.length >= 3) message = message.split(secret).join("***");
  }
  return message.slice(0, 300);
}

function normalizeAttachmentUrl(url: unknown): string {
  const value = typeof url === "string" ? url.trim() : "";
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith("//")) return "https:" + value;
  return "https://" + value;
}

function parseFaceTags(content: string): string {
  return content.replace(/<faceType=\d+[^>]*>/g, (whole) => {
    const ext = /\bext="([^"]*)"/.exec(whole)?.[1] ?? "";
    if (ext) {
      try {
        const data = JSON.parse(Buffer.from(ext, "base64").toString("utf8"));
        const text = typeof data?.text === "string" ? data.text.trim() : "";
        if (text) return "[表情:" + text + "]";
      } catch { /* 回退 */ }
    }
    return "";
  });
}

/** 去掉机器人自己的 @ 标记（<@id> / <@!id> / <qqbot-at-user id="id" />），并解析表情标签。 */
export function extractQQOfficialText(content: unknown, botId: string, mentions?: any[]): { text: string; mentioned: boolean } {
  let text = typeof content === "string" ? content : "";
  let mentioned = Array.isArray(mentions) && mentions.some((item) => item && (item.is_you === true || (botId && String(item.id ?? "") === botId)));
  const id = String(botId ?? "").trim();
  if (id) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const atUser = new RegExp("<qqbot-at-user\\s+id=\"" + escaped + "\"\\s*/?>", "gi");
    const legacy = new RegExp("<@!?" + escaped + ">", "g");
    const atUserProbe = new RegExp(atUser.source, "i");
    const legacyProbe = new RegExp(legacy.source);
    if (atUserProbe.test(text) || legacyProbe.test(text)) mentioned = true;
    text = text.replace(atUser, " ").replace(legacy, " ");
  }
  text = parseFaceTags(text).replace(/[ \t]{2,}/g, " ").replace(/[ \t]+\n/g, "\n").trim();
  return { text, mentioned };
}

/** 把附件数组按 content_type / 扩展名归一成图片/音频/视频/文件描述符；下载由父插件放行后的 collect 阶段执行。 */
export function qqOfficialMedia(attachments: unknown): QQMedia[] {
  if (!Array.isArray(attachments)) return [];
  const out: QQMedia[] = [];
  for (const item of attachments) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, any>;
    const url = normalizeAttachmentUrl(raw.url);
    if (!url) continue;
    const contentType = typeof raw.content_type === "string" ? raw.content_type.toLowerCase()
      : typeof raw.contentType === "string" ? raw.contentType.toLowerCase() : "";
    const filename = typeof raw.filename === "string" ? raw.filename : typeof raw.name === "string" ? raw.name : "";
    const guess = guessMime(filename);
    const lower = filename.toLowerCase();
    const kind: QQMedia["kind"] = contentType.startsWith("image/") || guess.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/.test(lower) ? "image"
      : contentType.startsWith("audio/") || contentType.startsWith("voice/") || guess.startsWith("audio/") || /\.(mp3|wav|ogg|opus|m4a|aac|flac|amr|silk)$/.test(lower) ? "audio"
      : contentType.startsWith("video/") || guess.startsWith("video/") || /\.(mp4|mov|webm|mkv)$/.test(lower) ? "video"
      : "file";
    const mime = contentType || guess;
    const size = Number(raw.size);
    out.push({
      kind, url,
      ...(filename ? { filename } : {}),
      ...(mime && mime !== "application/octet-stream" ? { mime } : {}),
      ...(Number.isFinite(size) && size > 0 ? { size } : {}),
    });
    if (out.length >= MEDIA_LIMIT_COUNT) break;
  }
  return out;
}

function parseTimestamp(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value < 10_000_000_000 ? value * 1000 : value;
  if (typeof value === "string" && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric < 10_000_000_000 ? numeric * 1000 : numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

export class QQOfficialClient {
  settings: Settings;
  #child: ChannelChild;
  #logger: Logger;
  #outerSignal: AbortSignal;
  #controller = new AbortController();
  #signal: AbortSignal;
  #fetch: FetchLike;
  #makeSocket: GatewaySocketFactory;
  #timers: QQOfficialTimers;
  #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  #now: () => number;
  #random: () => number;
  #stopped = false;
  #socket: GatewaySocket | null = null;
  #token = "";
  #tokenExpiresAt = 0;
  #tokenPromise: Promise<string> | null = null;
  #sessionId = "";
  #seq = 0;
  /** 会话场景记忆：key = `${peer.kind}:${conversationId}`，用于把出站 peer 映射到群聊/单聊/频道/频道私信发送接口。 */
  #scenes = new Map<string, { scene: QQScene; at: number }>();
  botId = "";
  botUsername = "";

  constructor(options: QQOfficialClientOptions) {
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
    this.#random = options.random ?? Math.random;
  }

  get stopped(): boolean { return this.#stopped; }
  get token(): string { return this.#token; }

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
    await this.#child.report("connecting", "正在连接 QQ 官方机器人网关");
    void this.#run().catch((error: any) => {
      if (this.#stopped || this.#outerSignal.aborted) return;
      this.#logger.warn("QQ 官方机器人连接循环异常退出：" + this.#safe(error));
    });
  }

  #safe(error: unknown): string {
    return safeError(error, this.settings.appSecret, this.#token);
  }

  #intents(): number {
    let intents = INTENT_GUILDS | INTENT_PUBLIC_GUILD_MESSAGES | INTENT_INTERACTION;
    if (this.settings.groupC2C) intents |= INTENT_PUBLIC_MESSAGES;
    if (this.settings.guildDirect) intents |= INTENT_GUILD_DIRECT;
    return intents;
  }

  async #ensureToken(force = false): Promise<string> {
    if (!force && this.#token && this.#tokenExpiresAt > this.#now() + 60_000) return this.#token;
    if (this.#tokenPromise && !force) return this.#tokenPromise;
    const load = (async () => {
      const signal = AbortSignal.any([this.#signal, AbortSignal.timeout(Math.max(1000, this.settings.requestTimeoutMs))]);
      let response: Response;
      try {
        response = await this.#fetch(this.settings.tokenUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ appId: this.settings.appId, clientSecret: this.settings.appSecret }),
          signal,
        });
      } catch (error: any) {
        throw new Error(this.#safe(error));
      }
      const payload: any = await response.json().catch(() => null);
      if (!response.ok || !payload || typeof payload.access_token !== "string" || !payload.access_token) {
        const detail = payload && (payload.message || payload.msg || payload.error_description) ? String(payload.message || payload.msg || payload.error_description) : "HTTP " + response.status;
        throw new Error("获取 QQ 官方 access_token 失败：" + this.#safe(detail));
      }
      const expiresIn = Number(payload.expires_in);
      this.#token = payload.access_token;
      this.#tokenExpiresAt = this.#now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 7200) * 1000;
      return this.#token;
    })();
    this.#tokenPromise = load;
    try { return await load; }
    finally { if (this.#tokenPromise === load) this.#tokenPromise = null; }
  }

  /** 调用 QQ 开放平台 REST API：自动带 QQBot token / X-Union-Appid；401 时强制刷新 token 重试一次；FormData 原样上传。 */
  async #api(method: string, path: string, body?: unknown, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<any> {
    const base = apiBaseFor(this.settings);
    const timeoutMs = Math.max(1000, options.timeoutMs ?? this.settings.requestTimeoutMs);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.#ensureToken(attempt > 0);
      const signal = AbortSignal.any([
        this.#signal,
        ...(options.signal ? [options.signal] : []),
        AbortSignal.timeout(timeoutMs),
      ]);
      const isForm = typeof FormData !== "undefined" && body instanceof FormData;
      let response: Response;
      try {
        response = await this.#fetch(base + path, {
          method,
          headers: {
            Authorization: "QQBot " + token,
            "X-Union-Appid": this.settings.appId,
            ...(body !== undefined && !isForm ? { "Content-Type": "application/json" } : {}),
            ...(isForm ? {} : { Accept: "application/json" }),
          },
          ...(body !== undefined ? { body: isForm ? body as any : JSON.stringify(body) } : {}),
          signal,
        });
      } catch (error: any) {
        throw new Error(this.#safe(error));
      }
      if (response.status === 401 && attempt === 0) {
        // 消费响应体，刷新 token 后重试一次。
        await response.arrayBuffer().catch(() => undefined);
        continue;
      }
      if (response.status === 204) return null;
      const payload: any = await response.json().catch(() => null);
      if (!response.ok) {
        const detail = payload && typeof payload === "object"
          ? String(payload.message ?? payload.msg ?? payload.error ?? "HTTP " + response.status)
          : "HTTP " + response.status;
        throw new Error(this.#safe("QQ 官方 API " + method + " " + path.split("?")[0] + " 失败：" + detail));
      }
      return payload;
    }
    throw new Error("QQ 官方 API 请求失败：鉴权未通过");
  }

  async #run(): Promise<void> {
    let backoff = 1000;
    while (!this.#stopped) {
      try {
        await this.#ensureToken();
        const gateway = await this.#api("GET", "/gateway/bot");
        const url = gateway && typeof gateway.url === "string" ? gateway.url : "";
        if (!/^wss?:\/\//i.test(url)) throw new Error("QQ 官方 /gateway/bot 未返回有效 WebSocket 地址");
        await this.#connect(url);
        backoff = 1000;
      } catch (error: any) {
        if (this.#stopped || this.#outerSignal.aborted) return;
        const detail = this.#safe(error);
        await this.#child.report("error", detail).catch(() => undefined);
        this.#logger.warn("QQ 官方机器人连接失败：" + detail);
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
    catch (error: any) { throw new Error("建立 QQ 官方 Gateway WebSocket 失败：" + this.#safe(error)); }
    this.#socket = socket;

    await new Promise<void>((resolve) => {
      let settled = false;
      let heartbeat: unknown = null;
      let heartbeatInterval = HEARTBEAT_DEFAULT_MS;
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
      const startHeartbeat = () => {
        if (heartbeat !== null) this.#timers.clear(heartbeat);
        heartbeat = this.#timers.set(() => {
          heartbeat = null;
          if (settled || this.#stopped) return;
          send({ op: 1, d: this.#seq || null });
          startHeartbeat();
        }, heartbeatInterval);
      };
      const identifyOrResume = () => {
        if (this.#sessionId) {
          send({ op: 6, d: { token: "QQBot " + this.#token, session_id: this.#sessionId, seq: this.#seq } });
        } else {
          send({
            op: 2,
            d: {
              shard: [0, 1],
              token: "QQBot " + this.#token,
              intents: this.#intents(),
              properties: { os: process.platform, browser: "whalelife-channels-hub", device: "whalelife-channels-hub" },
            },
          });
        }
      };

      socket.addEventListener("open", () => { /* 等待服务端 Hello(10) 后再鉴权 */ });
      socket.addEventListener("message", (event: any) => {
        if (this.#socket !== socket) return;
        let payload: any;
        try {
          const raw = typeof event?.data === "string" ? event.data : String(event?.data ?? "");
          payload = JSON.parse(raw);
        } catch { return; }
        if (!payload || typeof payload !== "object") return;
        const op = Number(payload.op);
        const data = payload.d;
        if (op === 10) {
          heartbeatInterval = Math.max(250, Number(data?.heartbeat_interval) || HEARTBEAT_DEFAULT_MS);
          startHeartbeat();
          identifyOrResume();
          return;
        }
        if (op === 11) return;
        if (op === 1) { send({ op: 1, d: this.#seq || null }); return; }
        if (op === 7) {
          try { socket.close(4000, "reconnect requested"); } catch { /* 已断开 */ }
          finish();
          return;
        }
        if (op === 9) {
          // Invalid Session：清空会话状态后重新 Identify（token 可能也已失效，下次连接会刷新）。
          this.#sessionId = "";
          this.#seq = 0;
          try { socket.close(4000, "invalid session"); } catch { /* 已断开 */ }
          finish();
          return;
        }
        if (op !== 0) return;
        if (typeof payload.s === "number" && payload.s > 0) this.#seq = payload.s;
        const type = typeof payload.t === "string" ? payload.t.toUpperCase() : "";
        if (type === "READY") {
          this.#sessionId = String(data?.session_id ?? "");
          this.botId = data?.user?.id !== undefined ? String(data.user.id) : "";
          this.botUsername = typeof data?.user?.username === "string" ? data.user.username : "";
          const identity = (this.botUsername ? this.botUsername : "QQ 机器人") + (this.botId ? " · " + this.botId : "");
          void this.#child.report("online", "Gateway 已连接", identity).catch(() => undefined);
        } else if (type === "RESUMED") {
          const identity = (this.botUsername ? this.botUsername : "QQ 机器人") + (this.botId ? " · " + this.botId : "");
          void this.#child.report("online", "Gateway 已恢复", identity).catch(() => undefined);
        } else if (type.endsWith("_MESSAGE_CREATE") || type === "AT_MESSAGE_CREATE" || type === "DIRECT_MESSAGE_CREATE" || type === "GROUP_AT_MESSAGE_CREATE" || type === "GROUP_MESSAGE_CREATE" || type === "C2C_MESSAGE_CREATE") {
          void this.handleEvent(type, data).catch((error: any) => this.#logger.warn("处理 QQ 官方机器人消息失败：" + this.#safe(error)));
        }
      });
      socket.addEventListener("error", () => { /* 随后必然触发 close */ });
      socket.addEventListener("close", (event: any) => {
        if (this.#socket !== socket) { finish(); return; }
        const code = Number(event?.code) || 0;
        if (code === 4004) {
          // 鉴权失败（appSecret 或 token 失效）：清空会话与 token 缓存，下轮重连会重新换取 App Access Token。
          this.#sessionId = "";
          this.#seq = 0;
          this.#token = "";
          this.#tokenExpiresAt = 0;
        }
        finish();
      });
    });
  }

  #rememberScene(kind: "direct" | "group", conversationId: string, scene: QQScene): void {
    const key = kind + ":" + conversationId;
    this.#scenes.delete(key);
    this.#scenes.set(key, { scene, at: this.#now() });
    if (this.#scenes.size > 2000) {
      const oldest = this.#scenes.keys().next().value;
      if (oldest !== undefined) this.#scenes.delete(oldest);
    }
  }

  #sceneFor(kind: "direct" | "group", conversationId: string): QQScene {
    const entry = this.#scenes.get(kind + ":" + conversationId);
    if (entry) return entry.scene;
    return kind === "group" ? "group" : "c2c";
  }

  /**
   * 归一化并派发一条 QQ 官方网关事件（*_MESSAGE_CREATE）。
   * 供网关回调与单元测试直接调用；只做平台字段归一化，过滤/放行由父插件完成。
   */
  async handleEvent(eventType: string, data: any): Promise<void> {
    if (!data || typeof data !== "object") return;
    const type = String(eventType ?? "").toUpperCase();
    const author = data.author && typeof data.author === "object" ? data.author : {};
    const media = qqOfficialMedia(data.attachments);
    const hasMedia = media.length > 0;
    let kind: "direct" | "group";
    let conversationId = "";
    let senderId = "";
    let senderName = "";
    let scene: QQScene;
    let mentioned = false;
    let atMentioned = false;
    let text = "";
    let isGroupAtEvent = false;

    if (type === "GROUP_AT_MESSAGE_CREATE" || type === "GROUP_MESSAGE_CREATE") {
      conversationId = String(data.group_openid ?? data.groupOpenid ?? "");
      senderId = String(author.member_openid ?? author.memberOpenid ?? author.id ?? "");
      senderName = String(author.member_nickname ?? author.memberNickname ?? author.username ?? author.nickname ?? senderId).slice(0, 80);
      kind = "group";
      scene = "group";
      isGroupAtEvent = type === "GROUP_AT_MESSAGE_CREATE";
    } else if (type === "C2C_MESSAGE_CREATE") {
      conversationId = String(author.user_openid ?? author.userOpenid ?? data.user_openid ?? "");
      senderId = conversationId;
      senderName = String(author.username ?? author.nickname ?? senderId).slice(0, 80);
      kind = "direct";
      scene = "c2c";
    } else if (type === "AT_MESSAGE_CREATE") {
      conversationId = String(data.channel_id ?? data.channelId ?? "");
      senderId = String(author.id ?? author.user_openid ?? "");
      senderName = String(author.username ?? author.nickname ?? senderId).slice(0, 80);
      kind = "group";
      scene = "guild";
      mentioned = true;
      atMentioned = true;
    } else if (type === "DIRECT_MESSAGE_CREATE") {
      conversationId = String(data.guild_id ?? data.guildId ?? data.channel_id ?? "");
      senderId = String(author.id ?? "");
      senderName = String(author.username ?? author.nickname ?? senderId).slice(0, 80);
      kind = "direct";
      scene = "guild_dm";
    } else {
      return;
    }
    const messageId = String(data.id ?? "");
    if (!conversationId || !senderId || !messageId) return;
    if (this.botId && senderId === this.botId) return;

    const extracted = extractQQOfficialText(data.content, this.botId, data.mentions);
    text = extracted.text;
    if (kind === "group") {
      // 只有明确的 @ 事件/@ 标记才算 atMentioned；开头称呼机器人只算触发，不固定引用。
      if (isGroupAtEvent || extracted.mentioned) atMentioned = true;
      mentioned = atMentioned || isBotCalled(text, [this.botUsername]);
    } else {
      mentioned = false;
      atMentioned = false;
    }

    let replyTo = "";
    let quote: HubQuote | undefined;
    const referenceId = data.message_reference && typeof data.message_reference === "object" ? String(data.message_reference.message_id ?? data.message_reference.messageId ?? "") : "";
    let quotedText = "";
    let quotedHasMedia = false;
    let quotedElementId = "";
    const elements = Array.isArray(data.msg_elements) ? data.msg_elements : Array.isArray(data.msgElements) ? data.msgElements : [];
    if (elements.length && elements[0] && typeof elements[0] === "object") {
      const first = elements[0];
      quotedText = truncateText(parseFaceTags(String(first.content ?? "")).trim(), 500);
      quotedHasMedia = Array.isArray(first.attachments) && first.attachments.length > 0;
      quotedElementId = String(first.id ?? first.message_id ?? first.messageId ?? "");
    }
    if (referenceId) replyTo = referenceId;
    if (referenceId || quotedText || quotedHasMedia || quotedElementId) {
      quote = {
        ...(referenceId || quotedElementId ? { messageId: referenceId || quotedElementId } : {}),
        ...(quotedText ? { text: quotedText } : {}),
        ...(quotedHasMedia ? { hasMedia: true } : {}),
      };
    }

    this.#rememberScene(kind, conversationId, scene);
    await this.#child.deliver({
      kind,
      conversationId,
      senderId,
      senderName,
      messageId,
      text,
      mentioned,
      atMentioned,
      hasMedia,
      ...(quote ? { quote } : {}),
      ...(replyTo ? { replyTo } : {}),
      timestamp: parseTimestamp(data.timestamp, this.#now()),
    }, {
      collectAttachments: hasMedia ? (limits) => this.#collectAttachments(media, limits) : undefined,
    });
  }

  async #collectAttachments(media: QQMedia[], limits: HubMediaLimits): Promise<HubAttachment[]> {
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

  #pathFor(scene: QQScene, conversationId: string): string {
    const encoded = encodeURIComponent(conversationId);
    if (scene === "group") return "/v2/groups/" + encoded + "/messages";
    if (scene === "c2c") return "/v2/users/" + encoded + "/messages";
    if (scene === "guild") return "/channels/" + encoded + "/messages";
    return "/dms/" + encoded + "/messages";
  }

  /** 群聊/单聊文本发送：优先被动回复（msg_id）；若平台判定被动回复不可用（过期/越权/序号错误），自动去掉 msg_id 改走主动发送重试。 */
  async #sendTextPiece(scene: QQScene, conversationId: string, chunk: string, replyTo: string | undefined, used: boolean, seqRef: { value: number }, signal: AbortSignal): Promise<void> {
    const path = this.#pathFor(scene, conversationId);
    if (scene === "group" || scene === "c2c") {
      const payload: Record<string, unknown> = { content: chunk, msg_type: 0, msg_seq: seqRef.value++ };
      if (replyTo && !used) {
        payload.msg_id = replyTo;
        if (replyTo.startsWith("REFIDX_")) payload.message_reference = { message_id: replyTo };
      }
      try {
        await this.#api("POST", path, payload, { signal });
      } catch (error: any) {
        if (!("msg_id" in payload)) throw error;
        const fallback = { ...payload };
        delete fallback.msg_id;
        delete fallback.message_reference;
        fallback.msg_seq = seqRef.value++;
        await this.#api("POST", path, fallback, { signal });
      }
      return;
    }
    const payload: Record<string, unknown> = { content: chunk };
    if (replyTo && !used) {
      payload.msg_id = replyTo;
      if (replyTo.startsWith("REFIDX_")) payload.message_reference = { message_id: replyTo };
    }
    try {
      await this.#api("POST", path, payload, { signal });
    } catch (error: any) {
      if (!("msg_id" in payload)) throw error;
      const fallback = { ...payload };
      delete fallback.msg_id;
      delete fallback.message_reference;
      await this.#api("POST", path, fallback, { signal });
    }
  }

  async #uploadMedia(scene: "group" | "c2c", conversationId: string, bytes: Uint8Array, fileType: number, filename: string | undefined, signal: AbortSignal): Promise<{ file_uuid: string; file_info: string; ttl: number }> {
    const encoded = encodeURIComponent(conversationId);
    const path = scene === "group" ? "/v2/groups/" + encoded + "/files" : "/v2/users/" + encoded + "/files";
    const payload: Record<string, unknown> = {
      file_data: Buffer.from(bytes).toString("base64"),
      file_type: fileType,
      srv_send_msg: false,
      ...(filename ? { file_name: filename } : {}),
      ...(scene === "group" ? { group_openid: conversationId } : { openid: conversationId }),
    };
    const result = await this.#api("POST", path, payload, { signal });
    if (!result || typeof result !== "object" || typeof result.file_info !== "string" || !result.file_info) {
      throw new Error("QQ 官方上传媒体失败：未返回 file_info");
    }
    return {
      file_uuid: typeof result.file_uuid === "string" ? result.file_uuid : "",
      file_info: result.file_info,
      ttl: Number.isFinite(Number(result.ttl)) ? Number(result.ttl) : 0,
    };
  }

  async #sendGroupOrC2CMedia(scene: "group" | "c2c", conversationId: string, bytes: Uint8Array, fileType: number, filename: string | undefined, replyTo: string | undefined, used: boolean, seqRef: { value: number }, signal: AbortSignal): Promise<void> {
    const media = await this.#uploadMedia(scene, conversationId, bytes, fileType, filename, signal);
    const payload: Record<string, unknown> = { msg_type: 7, media, msg_seq: seqRef.value++ };
    if (replyTo && !used) {
      payload.msg_id = replyTo;
      if (replyTo.startsWith("REFIDX_")) payload.message_reference = { message_id: replyTo };
    }
    try {
      await this.#api("POST", this.#pathFor(scene, conversationId), payload, { signal });
    } catch (error: any) {
      if (!("msg_id" in payload)) throw error;
      const fallback = { ...payload };
      delete fallback.msg_id;
      delete fallback.message_reference;
      fallback.msg_seq = seqRef.value++;
      await this.#api("POST", this.#pathFor(scene, conversationId), fallback, { signal });
    }
  }

  /** 频道 / 频道私信发送图片：multipart 的 file_image 字段上传本地图片（botpy 同款接口）。 */
  async #sendGuildImage(scene: "guild" | "guild_dm", conversationId: string, image: HubOutboundImage, replyTo: string | undefined, used: boolean, signal: AbortSignal): Promise<void> {
    const bytes = Buffer.from(image.base64, "base64");
    if (!bytes.length) return;
    const mime = image.mime || "image/png";
    const ext = /jpeg|jpg/i.test(mime) ? "jpg" : /webp/i.test(mime) ? "webp" : "png";
    const form = new FormData();
    form.append("file_image", new Blob([new Uint8Array(bytes)], { type: mime }), image.filename || "reply." + ext);
    if (replyTo && !used) form.append("msg_id", replyTo);
    const path = this.#pathFor(scene, conversationId);
    try {
      await this.#api("POST", path, form, { signal });
    } catch (error: any) {
      if (!(replyTo && !used)) throw error;
      const retry = new FormData();
      retry.append("file_image", new Blob([new Uint8Array(bytes)], { type: mime }), image.filename || "reply." + ext);
      await this.#api("POST", path, retry, { signal });
    }
  }

  async send(message: HostOutgoingMessage, options: { signal: AbortSignal }, plan?: HubOutboundPlan): Promise<void> {
    if (this.#stopped) throw new Error("QQ 官方机器人子插件已停止");
    const plannedText = stripSourceLabels(typeof plan?.text === "string" ? plan.text : String(message?.text ?? ""));
    const originalText = stripSourceLabels(typeof message?.text === "string" ? message.text : plannedText);
    let text = plannedText;
    const voice = plan?.voice && typeof plan.voice.base64 === "string" && plan.voice.base64 ? plan.voice : undefined;
    const images = Array.isArray(plan?.images)
      ? plan.images.filter((item) => item && typeof item.base64 === "string" && item.base64)
      : [];
    if (!text.trim() && !voice && !images.length) return;
    const target = parsePeer(message.peer);
    if (!target) throw new Error("peer 格式无效：" + message.peer + "（应为 direct:<id> 或 group:<group_openid>[:<member>]）");
    const conversationId = target.conversationId;
    if (!conversationId) throw new Error("QQ 官方会话 ID 无效");
    const scene = this.#sceneFor(target.kind === "direct" ? "direct" : "group", conversationId);
    const replyTo = typeof message.replyTo === "string" && message.replyTo.trim() ? message.replyTo.trim().slice(0, 200) : undefined;
    let replyUsed = false;
    const seqRef = { value: Math.max(1, Math.floor(this.#random() * 9000) + 1) };

    // 1) 语音：群聊/单聊尝试上传 file_type=3（QQ 语音需平台支持的 SILK 格式；失败时回退文本，保留交付）。
    if (voice) {
      options.signal.throwIfAborted();
      if (scene === "group" || scene === "c2c") {
        try {
          const bytes = Buffer.from(voice.base64, "base64");
          if (!bytes.length) throw new Error("TTS 未返回音频");
          const ext = /ogg|opus/i.test(voice.mime) ? "ogg" : /mp3|mpeg/i.test(voice.mime) ? "mp3" : "wav";
          await this.#sendGroupOrC2CMedia(scene, conversationId, new Uint8Array(bytes), 3, "reply." + ext, replyTo, replyUsed, seqRef, options.signal);
          if (replyTo) replyUsed = true;
        } catch (error: any) {
          if (options.signal.aborted || this.#stopped) throw error;
          this.#logger.warn("QQ 官方语音发送失败，回退文本：" + this.#safe(error));
          if (!text.trim() && originalText.trim()) text = originalText;
        }
      } else if (!text.trim() && originalText.trim()) {
        text = originalText;
      }
    }

    // 2) 图片：群聊/单聊逐张上传 file_type=1 后发 msg_type=7；频道/频道私信走 multipart file_image。
    for (const image of images) {
      options.signal.throwIfAborted();
      const bytes = Buffer.from(image.base64, "base64");
      if (!bytes.length) continue;
      const mime = image.mime || "image/png";
      const ext = /jpeg|jpg/i.test(mime) ? "jpg" : /webp/i.test(mime) ? "webp" : "png";
      const filename = image.filename || "reply." + ext;
      if (scene === "group" || scene === "c2c") {
        await this.#sendGroupOrC2CMedia(scene, conversationId, new Uint8Array(bytes), 1, filename, replyTo, replyUsed, seqRef, options.signal);
      } else {
        await this.#sendGuildImage(scene, conversationId, image, replyTo, replyUsed, options.signal);
      }
      if (replyTo) replyUsed = true;
    }

    // 3) 文本：按 1700 字符切分；仅首段携带被动回复 msg_id。
    if (!text.trim()) return;
    const chunks = splitText(text, MESSAGE_MAX_CHARS);
    for (const chunk of chunks) {
      options.signal.throwIfAborted();
      await this.#sendTextPiece(scene, conversationId, chunk, replyTo, replyUsed, seqRef, options.signal);
      if (replyTo) replyUsed = true;
    }
  }
}

/** 一次性验证令牌：先获取 App Access Token，再 GET /users/@me。 */
export async function testQQOfficial(settings: Settings, fetchLike?: FetchLike): Promise<{ ok: boolean; detail: string }> {
  const check = configured(settings);
  if (!check.ok) return { ok: false, detail: check.reason ?? "配置无效" };
  let token = "";
  try {
    const doFetch = fetchLike ?? fetch;
    const tokenResponse = await doFetch(settings.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ appId: settings.appId, clientSecret: settings.appSecret }),
      signal: AbortSignal.timeout(Math.max(2000, settings.requestTimeoutMs)),
    });
    const tokenPayload: any = await tokenResponse.json().catch(() => null);
    if (!tokenResponse.ok || !tokenPayload || typeof tokenPayload.access_token !== "string" || !tokenPayload.access_token) {
      const detail = tokenPayload && (tokenPayload.message || tokenPayload.msg) ? String(tokenPayload.message || tokenPayload.msg) : "HTTP " + tokenResponse.status;
      return { ok: false, detail: safeError("获取 QQ 官方 access_token 失败：" + detail, settings.appSecret) };
    }
    token = tokenPayload.access_token;
    const response = await doFetch(apiBaseFor(settings) + "/users/@me", {
      method: "GET",
      headers: { Authorization: "QQBot " + token, "X-Union-Appid": settings.appId, Accept: "application/json" },
      signal: AbortSignal.timeout(Math.max(2000, settings.requestTimeoutMs)),
    });
    const payload: any = await response.json().catch(() => null);
    if (!response.ok) {
      const detail = payload && (payload.message || payload.msg) ? String(payload.message || payload.msg) : "HTTP " + response.status;
      return { ok: false, detail: safeError("QQ 官方认证失败：" + detail, settings.appSecret, token) };
    }
    const name = typeof payload?.username === "string" && payload.username ? payload.username : "QQ 机器人";
    return { ok: true, detail: "连接成功：" + name + (payload?.id ? " · " + payload.id : "") };
  } catch (error: any) {
    return { ok: false, detail: safeError(error, settings.appSecret, token) };
  }
}

