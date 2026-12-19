/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 钉钉机器人 Stream 模式 + 机器人 OpenAPI 适配（零依赖，参考 AstrBot 的 dingtalk 适配器与 dingtalk-stream SDK 协议）：
 *   - Stream：POST /v1.0/gateway/connections/open 换取 endpoint + ticket → WebSocket 连接；
 *     接收 CALLBACK `/v1.0/im/bot/messages/get` 机器人消息帧，逐帧回 ACK（headers.messageId），SYSTEM disconnect 时重连；
 *   - 入站消息归一化：text / richText / picture / audio|voice / file，附件只在父插件放行后下载；
 *   - 出站：POST /v1.0/oauth2/accessToken 获取并缓存企业 accessToken；群聊走 /v1.0/robot/groupMessages/send，
 *     单聊走 /v1.0/robot/oToMessages/batchSend；图片/语音先经 oapi /media/upload 上传后按 sampleImageMsg / sampleAudio 发送；
 *   - 过滤、白名单、群聊 @ 规则、限频、历史与权限全部由父插件处理。
 */
import type { ChannelChild } from "../../../shared/child-runtime.ts";
import type { HostOutgoingMessage } from "../../../shared/context.ts";
import type { HubAttachment, HubMediaLimits, HubOutboundPlan } from "../../../shared/contract.ts";
import { fetchBinary, guessMime, type FetchLike } from "../../../shared/media.ts";
import { parsePeer, splitText, stripSourceLabels, truncateText } from "../../../shared/text.ts";
import { configured, type Settings } from "./config.ts";

const MESSAGE_MAX_CHARS = 3500;
const MEDIA_LIMIT_COUNT = 32;
export const CALLBACK_TOPIC = "/v1.0/im/bot/messages/get";
const LWCP_PREFIX = "$:LWCP_v1:$";

type Logger = { info(message: string, detail?: unknown): void; warn(message: string, detail?: unknown): void; error(message: string, detail?: unknown): void };

export type GatewaySocket = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
};

export type GatewaySocketFactory = (url: string) => GatewaySocket;

export type DingTalkClientOptions = {
  settings: Settings;
  child: ChannelChild;
  logger: Logger;
  signal: AbortSignal;
  fetch?: FetchLike;
  makeSocket?: GatewaySocketFactory;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
};

type DingMedia = {
  kind: "image" | "audio" | "video" | "file";
  downloadCode: string;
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

/** 任何错误文本都不能带出 clientSecret 或 accessToken。 */
export function safeError(error: unknown, ...secrets: Array<string | undefined | null>): string {
  let message = String((error as any)?.message ?? error ?? "未知错误");
  for (const secret of secrets) {
    if (secret && secret.length >= 3) message = message.split(secret).join("***");
  }
  return message.slice(0, 300);
}

/** 去掉钉钉回调里的 `$:LWCP_v1:$` 加密前缀，得到稳定用户/机器人 ID。 */
export function dingTalkUserId(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : value !== undefined && value !== null ? String(value).trim() : "";
  if (!raw) return "";
  return raw.startsWith(LWCP_PREFIX) ? raw.slice(LWCP_PREFIX.length) : raw;
}

function safeJson(value: unknown): any {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return null; }
}

/** 估算 WAV 时长（毫秒）；非 WAV 回退 1000ms，仅用于钉钉 sampleAudio 的 duration 字段。 */
export function audioDurationMs(bytes: Uint8Array, mime: string): number {
  if (bytes.length >= 44 && /wav|wave/i.test(mime)) {
    const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.toString("ascii", 0, 4) === "RIFF" && view.toString("ascii", 8, 12) === "WAVE") {
      const channels = view.readUInt16LE(22) || 1;
      const sampleRate = view.readUInt32LE(24) || 16000;
      const bits = view.readUInt16LE(34) || 16;
      const seconds = Math.max(0, view.length - 44) / (sampleRate * channels * Math.max(8, bits) / 8);
      if (Number.isFinite(seconds) && seconds > 0) return Math.max(100, Math.min(600000, Math.round(seconds * 1000)));
    }
  }
  return 1000;
}

/**
 * 解析钉钉机器人回调消息（ChatbotMessage）为统一入站字段：纯函数，便于单测。
 * 群聊 conversationType === "2"，单聊为 "1"；单聊会话 ID 使用 senderStaffId（发送目标 userId）。
 */
export function parseDingTalkMessage(data: any): {
  messageId: string;
  kind: "direct" | "group";
  conversationId: string;
  senderId: string;
  senderName: string;
  robotCode: string;
  text: string;
  mentioned: boolean;
  hasMedia: boolean;
  media: DingMedia[];
  timestamp: number;
} | null {
  if (!data || typeof data !== "object") return null;
  const messageId = String(data.msgId ?? data.messageId ?? "");
  if (!messageId) return null;
  const isGroup = String(data.conversationType ?? "1") === "2";
  const senderId = dingTalkUserId(data.senderStaffId) || dingTalkUserId(data.senderId);
  if (!senderId) return null;
  const conversationId = isGroup ? String(data.conversationId ?? "") : senderId;
  if (!conversationId) return null;
  const robotCode = String(data.robotCode ?? data.chatbotCorpId ?? "");
  const atUsers = Array.isArray(data.atUsers) ? data.atUsers : [];
  const botDingId = dingTalkUserId(data.chatbotUserId);
  const atSelf = data.isInAtList === true || (botDingId !== "" && atUsers.some((user: any) => dingTalkUserId(user?.dingtalkId) === botDingId));
  const leadingAtSelf = atUsers.length > 0 && botDingId !== "" && dingTalkUserId(atUsers[0]?.dingtalkId) === botDingId;
  const mentioned = isGroup ? atSelf : false;
  const media: DingMedia[] = [];
  const addMedia = (item: DingMedia) => { if (item.downloadCode && media.length < MEDIA_LIMIT_COUNT) media.push(item); };
  const msgtype = typeof data.msgtype === "string" ? data.msgtype : "";
  const content = data.content && typeof data.content === "object" ? data.content : {};
  let text = "";

  if (msgtype === "text") {
    text = String(data.text?.content ?? "").trim();
    if (mentioned && leadingAtSelf && text.startsWith("@")) text = text.replace(/^@\S+\s*/, "").trim();
  } else if (msgtype === "richText") {
    const list = Array.isArray(content.richText) ? content.richText : [];
    const parts: string[] = [];
    list.forEach((item: any, index: number) => {
      if (!item || typeof item !== "object") return;
      if (typeof item.text === "string") {
        // 鸿蒙端会在 atUsers 已包含机器人时把首个 @机器人 重复放进 richText 文本段，跳过它。
        if (index === 0 && mentioned && leadingAtSelf && item.text.trimStart().startsWith("@")) return;
        parts.push(item.text);
      } else if (item.type === "picture" || item.downloadCode) {
        const code = typeof item.downloadCode === "string" ? item.downloadCode : "";
        if (code) addMedia({ kind: "image", downloadCode: code, filename: "image.jpg", mime: "image/jpeg", ...(Number.isFinite(Number(item.size)) ? { size: Number(item.size) } : {}) });
      }
    });
    text = parts.join("").trim();
  } else if (msgtype === "picture") {
    const code = typeof content.downloadCode === "string" ? content.downloadCode : "";
    if (code) addMedia({ kind: "image", downloadCode: code, filename: "image.jpg", mime: "image/jpeg", ...(Number.isFinite(Number(content.size)) ? { size: Number(content.size) } : {}) });
  } else if (msgtype === "audio" || msgtype === "voice") {
    const code = typeof content.downloadCode === "string" ? content.downloadCode : "";
    if (code) {
      const ext = String(content.fileExtension ?? "amr").replace(/^\./, "") || "amr";
      const mime = guessMime("voice." + ext);
      addMedia({ kind: "audio", downloadCode: code, filename: "voice." + ext, mime, ...(Number.isFinite(Number(content.size)) ? { size: Number(content.size) } : {}) });
    }
  } else if (msgtype === "file") {
    const code = typeof content.downloadCode === "string" ? content.downloadCode : "";
    if (code) {
      let filename = typeof content.fileName === "string" && content.fileName.trim() ? content.fileName.trim() : "file";
      const ext = String(content.fileExtension ?? "").replace(/^\./, "");
      if (!/\.[a-z0-9]{1,8}$/i.test(filename) && ext) filename += "." + ext;
      addMedia({ kind: "file", downloadCode: code, filename, mime: guessMime(filename), ...(Number.isFinite(Number(content.size)) ? { size: Number(content.size) } : {}) });
    }
  } else {
    return null;
  }
  const timestamp = Number(data.createAt);
  return {
    messageId,
    kind: isGroup ? "group" : "direct",
    conversationId,
    senderId,
    senderName: String(data.senderNick ?? senderId).slice(0, 80),
    robotCode,
    text: truncateText(text, 12000),
    mentioned,
    hasMedia: media.length > 0,
    media,
    timestamp: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0,
  };
}

export class DingTalkClient {
  settings: Settings;
  #child: ChannelChild;
  #logger: Logger;
  #outerSignal: AbortSignal;
  #controller = new AbortController();
  #signal: AbortSignal;
  #fetch: FetchLike;
  #makeSocket: GatewaySocketFactory;
  #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  #now: () => number;
  #stopped = false;
  #socket: GatewaySocket | null = null;
  #accessToken = "";
  #tokenExpiresAt = 0;
  #tokenPromise: Promise<string> | null = null;

  constructor(options: DingTalkClientOptions) {
    this.settings = options.settings;
    this.#child = options.child;
    this.#logger = options.logger;
    this.#outerSignal = options.signal;
    this.#signal = AbortSignal.any([options.signal, this.#controller.signal]);
    this.#fetch = options.fetch ?? fetch;
    this.#makeSocket = options.makeSocket ?? ((url: string) => new WebSocket(url) as unknown as GatewaySocket);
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
    await this.#child.report("connecting", "正在连接钉钉 Stream 网关");
    void this.#run().catch((error: any) => {
      if (this.#stopped || this.#outerSignal.aborted) return;
      this.#logger.warn("钉钉 Stream 连接循环异常退出：" + this.#safe(error));
    });
  }

  #safe(error: unknown): string {
    return safeError(error, this.settings.clientSecret, this.#accessToken);
  }

  async #ensureToken(force = false): Promise<string> {
    if (!force && this.#accessToken && this.#tokenExpiresAt > this.#now() + 60_000) return this.#accessToken;
    if (this.#tokenPromise && !force) return this.#tokenPromise;
    const load = (async () => {
      const signal = AbortSignal.any([this.#signal, AbortSignal.timeout(Math.max(1000, this.settings.requestTimeoutMs))]);
      let response: Response;
      try {
        response = await this.#fetch(this.settings.apiBase + "/v1.0/oauth2/accessToken", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ appKey: this.settings.clientId, appSecret: this.settings.clientSecret }),
          signal,
        });
      } catch (error: any) {
        throw new Error(this.#safe(error));
      }
      const payload: any = await response.json().catch(() => null);
      if (!response.ok || !payload || typeof payload.accessToken !== "string" || !payload.accessToken) {
        const detail = payload && (payload.message || payload.code) ? String(payload.message || payload.code) : "HTTP " + response.status;
        throw new Error("获取钉钉 accessToken 失败：" + this.#safe(detail));
      }
      const expireIn = Number(payload.expireIn);
      this.#accessToken = payload.accessToken;
      this.#tokenExpiresAt = this.#now() + (Number.isFinite(expireIn) && expireIn > 0 ? expireIn : 7200) * 1000;
      return this.#accessToken;
    })();
    this.#tokenPromise = load;
    try { return await load; }
    finally { if (this.#tokenPromise === load) this.#tokenPromise = null; }
  }

  /** 调用钉钉新版 OpenAPI：自动带 x-acs-dingtalk-access-token；401 时强制刷新 token 重试一次。 */
  async #openApi(path: string, body: unknown, signal: AbortSignal): Promise<any> {
    const requestSignal = AbortSignal.any([this.#signal, signal, AbortSignal.timeout(Math.max(1000, this.settings.requestTimeoutMs))]);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.#ensureToken(attempt > 0);
      let response: Response;
      try {
        response = await this.#fetch(this.settings.apiBase + path, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "x-acs-dingtalk-access-token": token,
          },
          body: JSON.stringify(body ?? {}),
          signal: requestSignal,
        });
      } catch (error: any) {
        throw new Error(this.#safe(error));
      }
      if (response.status === 401 && attempt === 0) {
        await response.arrayBuffer().catch(() => undefined);
        continue;
      }
      const payload: any = await response.json().catch(() => null);
      if (!response.ok) {
        const detail = payload && typeof payload === "object"
          ? String(payload.message ?? payload.code ?? payload.errmsg ?? "HTTP " + response.status)
          : "HTTP " + response.status;
        throw new Error(this.#safe("钉钉 OpenAPI " + path + " 失败：" + detail));
      }
      return payload;
    }
    throw new Error("钉钉 OpenAPI 请求失败：鉴权未通过");
  }

  async #openConnection(signal?: AbortSignal): Promise<{ endpoint: string; ticket: string }> {
    const requestSignal = AbortSignal.any([
      this.#signal,
      ...(signal ? [signal] : []),
      AbortSignal.timeout(Math.max(1000, this.settings.requestTimeoutMs)),
    ]);
    let response: Response;
    try {
      response = await this.#fetch(this.settings.apiBase + "/v1.0/gateway/connections/open", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          clientId: this.settings.clientId,
          clientSecret: this.settings.clientSecret,
          subscriptions: [
            { type: "EVENT", topic: "*" },
            { type: "CALLBACK", topic: CALLBACK_TOPIC },
          ],
          ua: "whalelife-channels-hub/0.1.0",
          localIp: "127.0.0.1",
        }),
        signal: requestSignal,
      });
    } catch (error: any) {
      throw new Error(this.#safe(error));
    }
    const payload: any = await response.json().catch(() => null);
    if (!response.ok || !payload || typeof payload.endpoint !== "string" || !payload.endpoint || payload.ticket === undefined || payload.ticket === null) {
      const detail = payload && (payload.message || payload.code) ? String(payload.message || payload.code) : "HTTP " + response.status;
      throw new Error("打开钉钉 Stream 连接失败：" + this.#safe(detail));
    }
    return { endpoint: payload.endpoint, ticket: String(payload.ticket) };
  }

  async #run(): Promise<void> {
    let backoff = 1000;
    while (!this.#stopped) {
      try {
        const connection = await this.#openConnection();
        const separator = connection.endpoint.includes("?") ? "&" : "?";
        const url = connection.endpoint + separator + "ticket=" + encodeURIComponent(connection.ticket);
        await this.#connect(url);
        backoff = 1000;
      } catch (error: any) {
        if (this.#stopped || this.#outerSignal.aborted) return;
        const detail = this.#safe(error);
        await this.#child.report("error", detail).catch(() => undefined);
        this.#logger.warn("钉钉 Stream 连接失败：" + detail);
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
    catch (error: any) { throw new Error("建立钉钉 Stream WebSocket 失败：" + this.#safe(error)); }
    this.#socket = socket;

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (this.#socket === socket) this.#socket = null;
        resolve();
      };
      const sendAck = (headers: any, code: number, message: string, data: unknown) => {
        if (this.#stopped || settled || this.#socket !== socket) return;
        try {
          socket.send(JSON.stringify({
            code,
            headers: { messageId: headers && headers.messageId !== undefined ? String(headers.messageId) : "", contentType: "application/json" },
            message,
            data: JSON.stringify(data ?? {}),
          }));
        } catch { /* 连接已断开 */ }
      };

      socket.addEventListener("open", () => {
        if (this.#socket !== socket) return;
        void this.#child.report("online", "Stream 已连接", this.settings.clientId).catch(() => undefined);
      });
      socket.addEventListener("message", (event: any) => {
        if (this.#socket !== socket) return;
        let frame: any;
        try {
          const raw = typeof event?.data === "string" ? event.data : String(event?.data ?? "");
          frame = JSON.parse(raw);
        } catch { return; }
        if (!frame || typeof frame !== "object") return;
        const headers = frame.headers && typeof frame.headers === "object" ? frame.headers : {};
        const type = String(frame.type ?? "").toUpperCase();
        const topic = String(headers.topic ?? "");
        if (type === "SYSTEM") {
          sendAck(headers, 200, "OK", {});
          if (topic === "disconnect") {
            try { socket.close(1000, "disconnect"); } catch { /* 已断开 */ }
          }
          return;
        }
        if (type === "CALLBACK") {
          // 先回 ACK 再异步处理消息，避免钉钉等待超时重推。
          sendAck(headers, 200, "OK", { response: "OK" });
          if (topic !== CALLBACK_TOPIC) return;
          const data = safeJson(frame.data);
          if (!data || typeof data !== "object") return;
          void this.handleChatbot(data, headers).catch((error: any) => this.#logger.warn("处理钉钉消息失败：" + this.#safe(error)));
          return;
        }
        if (type === "EVENT") {
          const eventData = safeJson(frame.data);
          sendAck(headers, 200, "OK", eventData && typeof eventData === "object" ? eventData : {});
          return;
        }
        sendAck(headers, 200, "OK", {});
      });
      socket.addEventListener("error", () => { /* 随后必然触发 close */ });
      socket.addEventListener("close", () => {
        if (this.#socket !== socket) { finish(); return; }
        finish();
      });
    });
  }

  /** 处理一条钉钉机器人回调消息：归一化后交给父插件过闸；媒体在放行后由 collectAttachments 下载。 */
  async handleChatbot(data: any, headers?: any): Promise<void> {
    const raw = data && typeof data === "object" ? { ...data } : null;
    if (!raw) return;
    if (!raw.msgId && headers?.messageId) raw.msgId = String(headers.messageId);
    if (!raw.robotCode) raw.robotCode = this.settings.clientId;
    const parsed = parseDingTalkMessage(raw);
    if (!parsed) return;
    const text = parsed.text;
    const atMentioned = parsed.kind === "group" ? parsed.mentioned : false;
    const mentioned = atMentioned;
    await this.#child.deliver({
      kind: parsed.kind,
      conversationId: parsed.conversationId,
      senderId: parsed.senderId,
      senderName: parsed.senderName,
      messageId: parsed.messageId,
      text,
      mentioned,
      atMentioned,
      hasMedia: parsed.hasMedia,
      timestamp: parsed.timestamp > 0 ? parsed.timestamp : this.#now(),
    }, {
      collectAttachments: parsed.hasMedia ? (limits) => this.#collectAttachments(parsed.media, parsed.robotCode, limits) : undefined,
    });
  }

  async #downloadMedia(downloadCode: string, robotCode: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array | null> {
    if (maxBytes <= 0) return null;
    try {
      const token = await this.#ensureToken();
      const requestSignal = AbortSignal.any([
        this.#signal,
        ...(signal ? [signal] : []),
        AbortSignal.timeout(Math.max(1000, this.settings.requestTimeoutMs)),
      ]);
      const response = await this.#fetch(this.settings.apiBase + "/v1.0/robot/messageFiles/download", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "x-acs-dingtalk-access-token": token,
        },
        body: JSON.stringify({ downloadCode, robotCode: robotCode || this.settings.clientId }),
        signal: requestSignal,
      });
      const payload: any = await response.json().catch(() => null);
      const downloadUrl = typeof payload?.downloadUrl === "string" ? payload.downloadUrl
        : typeof payload?.data?.downloadUrl === "string" ? payload.data.downloadUrl : "";
      if (!response.ok || !downloadUrl) return null;
      return await fetchBinary(downloadUrl, { signal: this.#signal, fetch: this.#fetch, maxBytes, timeoutMs: 30000 });
    } catch (error: any) {
      this.#logger.warn("下载钉钉媒体失败：" + this.#safe(error));
      return null;
    }
  }

  async #collectAttachments(media: DingMedia[], robotCode: string, limits: HubMediaLimits): Promise<HubAttachment[]> {
    const attachments: HubAttachment[] = [];
    const max = Math.max(0, limits.maxAttachments ?? 32);
    for (const item of media) {
      if (this.#signal.aborted || attachments.length >= max) break;
      if (item.kind === "video") {
        let data: Uint8Array | null = null;
        if (limits.video > 0 && (item.size === undefined || item.size <= limits.video)) {
          data = await this.#downloadMedia(item.downloadCode, robotCode, limits.video);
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
      const data = await this.#downloadMedia(item.downloadCode, robotCode, limit);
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

  /** 根据 peer 类型选择群聊群消息接口或单聊批量接口，并把 msgParam 序列化为 JSON 字符串。 */
  async #sendRobot(target: { kind: "group" | "user"; id: string }, msgKey: string, msgParam: Record<string, unknown>, signal: AbortSignal): Promise<void> {
    const msgParamText = JSON.stringify(msgParam);
    if (target.kind === "group") {
      await this.#openApi("/v1.0/robot/groupMessages/send", {
        msgKey,
        msgParam: msgParamText,
        openConversationId: target.id,
        robotCode: this.settings.clientId,
      }, signal);
      return;
    }
    await this.#openApi("/v1.0/robot/oToMessages/batchSend", {
      robotCode: this.settings.clientId,
      userIds: [target.id],
      msgKey,
      msgParam: msgParamText,
    }, signal);
  }

  /** 上传图片/语音到钉钉媒体库（oapi /media/upload），返回 media_id；token 失效（40014/40001）时刷新重试一次。 */
  async #uploadMedia(type: "image" | "voice" | "file", bytes: Uint8Array, filename: string, mime: string, signal: AbortSignal): Promise<string> {
    const requestSignal = AbortSignal.any([this.#signal, signal, AbortSignal.timeout(Math.max(1000, this.settings.requestTimeoutMs))]);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.#ensureToken(attempt > 0);
      const form = new FormData();
      form.append("media", new Blob([new Uint8Array(bytes)], { type: mime || "application/octet-stream" }), filename);
      let response: Response;
      try {
        response = await this.#fetch(this.settings.oapiBase + "/media/upload?access_token=" + encodeURIComponent(token) + "&type=" + encodeURIComponent(type), {
          method: "POST",
          body: form,
          signal: requestSignal,
        });
      } catch (error: any) {
        throw new Error(this.#safe(error));
      }
      const payload: any = await response.json().catch(() => null);
      if (response.ok && payload && Number(payload.errcode ?? 0) === 0 && typeof payload.media_id === "string" && payload.media_id) return payload.media_id;
      const errcode = Number(payload?.errcode ?? 0);
      if (attempt === 0 && (errcode === 40014 || errcode === 40001 || response.status === 401)) continue;
      const detail = payload && (payload.errmsg || payload.message) ? String(payload.errmsg || payload.message) : "HTTP " + response.status;
      throw new Error(this.#safe("钉钉上传媒体失败：" + detail));
    }
    throw new Error("钉钉上传媒体失败：鉴权未通过");
  }

  async send(message: HostOutgoingMessage, options: { signal: AbortSignal }, plan?: HubOutboundPlan): Promise<void> {
    if (this.#stopped) throw new Error("钉钉插件已停止");
    const plannedText = stripSourceLabels(typeof plan?.text === "string" ? plan.text : String(message?.text ?? ""));
    const originalText = stripSourceLabels(typeof message?.text === "string" ? message.text : plannedText);
    let text = plannedText;
    const voice = plan?.voice && typeof plan.voice.base64 === "string" && plan.voice.base64 ? plan.voice : undefined;
    const images = Array.isArray(plan?.images)
      ? plan.images.filter((item) => item && typeof item.base64 === "string" && item.base64)
      : [];
    if (!text.trim() && !voice && !images.length) return;
    const target = parsePeer(message.peer);
    if (!target) throw new Error("peer 格式无效：" + message.peer + "（应为 direct:<userId> 或 group:<openConversationId>[:<member>]）");
    const robotTarget: { kind: "group" | "user"; id: string } = target.kind === "group"
      ? { kind: "group", id: target.conversationId }
      : { kind: "user", id: target.conversationId };
    if (!robotTarget.id || /[\u0000-\u001f\u007f]/.test(robotTarget.id)) throw new Error("钉钉会话 ID 无效");

    // 1) 语音：上传 voice 媒体后发 sampleAudio；失败时回退文本（保留交付）。
    if (voice) {
      options.signal.throwIfAborted();
      try {
        const bytes = Buffer.from(voice.base64, "base64");
        if (!bytes.length) throw new Error("TTS 未返回音频");
        const ext = /ogg|opus/i.test(voice.mime) ? "ogg" : /amr/i.test(voice.mime) ? "amr" : /mp3|mpeg/i.test(voice.mime) ? "mp3" : "wav";
        const mediaId = await this.#uploadMedia("voice", new Uint8Array(bytes), "reply." + ext, voice.mime || "audio/wav", options.signal);
        await this.#sendRobot(robotTarget, "sampleAudio", { mediaId, duration: String(audioDurationMs(new Uint8Array(bytes), voice.mime || "audio/wav")) }, options.signal);
      } catch (error: any) {
        if (options.signal.aborted || this.#stopped) throw error;
        this.#logger.warn("钉钉语音发送失败，回退文本：" + this.#safe(error));
        if (!text.trim() && originalText.trim()) text = originalText;
      }
    }

    // 2) 图片：上传 image 媒体后发 sampleImageMsg（photoURL=mediaId）。
    for (const image of images) {
      options.signal.throwIfAborted();
      const bytes = Buffer.from(image.base64, "base64");
      if (!bytes.length) continue;
      const mime = image.mime || "image/png";
      const ext = /jpeg|jpg/i.test(mime) ? "jpg" : /webp/i.test(mime) ? "webp" : "png";
      const mediaId = await this.#uploadMedia("image", new Uint8Array(bytes), image.filename || "reply." + ext, mime, options.signal);
      await this.#sendRobot(robotTarget, "sampleImageMsg", { photoURL: mediaId }, options.signal);
    }

    // 3) 文本：按 3500 字符切分，逐段发送 sampleMarkdown。
    if (!text.trim()) return;
    const chunks = splitText(text, MESSAGE_MAX_CHARS);
    for (const chunk of chunks) {
      options.signal.throwIfAborted();
      await this.#sendRobot(robotTarget, "sampleMarkdown", { title: "WhaleLife", text: chunk }, options.signal);
    }
  }
}

/** 一次性验证凭据：调用 /v1.0/oauth2/accessToken 获取企业 accessToken。 */
export async function testDingTalk(settings: Settings, fetchLike?: FetchLike): Promise<{ ok: boolean; detail: string }> {
  const check = configured(settings);
  if (!check.ok) return { ok: false, detail: check.reason ?? "配置无效" };
  try {
    const doFetch = fetchLike ?? fetch;
    const response = await doFetch(settings.apiBase + "/v1.0/oauth2/accessToken", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ appKey: settings.clientId, appSecret: settings.clientSecret }),
      signal: AbortSignal.timeout(Math.max(2000, settings.requestTimeoutMs)),
    });
    const payload: any = await response.json().catch(() => null);
    if (!response.ok || !payload || typeof payload.accessToken !== "string" || !payload.accessToken) {
      const detail = payload && (payload.message || payload.code) ? String(payload.message || payload.code) : "HTTP " + response.status;
      return { ok: false, detail: safeError("获取钉钉 accessToken 失败：" + detail, settings.clientSecret) };
    }
    return { ok: true, detail: "连接成功：robotCode " + settings.clientId + "（已获取 accessToken）" };
  } catch (error: any) {
    return { ok: false, detail: safeError(error, settings.clientSecret) };
  }
}
