/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * OneBot 11 正向 WebSocket 连接：连到 OneBot 的 `wsServers`（Universal 角色），
 * 收事件、发动作；断线指数退避重连。
 *
 * 选正向而不是反向，是因为 OneBot 默认就带 `ws-default`（127.0.0.1:3001，
 * Universal），插件只要作为客户端连上去即可，不需要宿主再开一个 WS 服务端。
 *
 * OneBot 每 30 秒检查一次客户端是否「还在说话」，连续两次沉默会掐断连接
 * （见其 network/ws-server 的 startHeartbeat）。所以这里用 `get_status` 当心跳：
 * 既维持连接，也顺便刷新在线状态。
 */
import { OneBotActionError, OneBotLinkError, responseOk } from "./onebot.ts";

export type SocketLike = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
};

export type SocketFactory = (url: string) => SocketLike;

export type LinkStatus = "idle" | "connecting" | "online" | "reconnecting" | "stopped" | "error";

export type Timers = {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

export const DEFAULT_TIMERS: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

type Logger = { info(message: string, detail?: unknown): void; warn(message: string, detail?: unknown): void };

export type ConnectionOptions = {
  /** 每次连接时重新计算目标地址（设置改了不用重建对象）。 */
  url(): string;
  token(): string;
  reconnectMaxMs: number;
  requestTimeoutMs: number;
  /** 心跳间隔；OneBot 侧 30 秒一次、两次没动静就断，所以默认 20 秒。 */
  heartbeatMs: number;
  makeSocket?: SocketFactory;
  timers?: Timers;
  now?: () => number;
  random?: () => number;
  logger?: Logger;
  onEvent(raw: any): void;
  /** OneBot 撤回通知（notice: group_recall / friend_recall）。 */
  onRecall?(recall: { messageId: string; groupId: string; userId: string }): void;
  onStatus(status: LinkStatus, detail?: string): void;
  /** 连上以后拉一次登录信息，顺带验证动作链路。 */
  onOnline?(): void;
};

/** 把 access_token 拼到查询串里：浏览器/Node 的 WebSocket 构造器不支持自定义请求头。 */
export function withAccessToken(url: string, token: string): string {
  if (!token) return url;
  const target = new URL(url);
  if (!target.searchParams.has("access_token")) target.searchParams.set("access_token", token);
  return target.toString();
}

/** ws:// / wss:// 之外的一律不接受：只支持正向 WebSocket。 */
export function normalizeWsUrl(value: string): string {
  const raw = value.trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (url.protocol === "ws:" || url.protocol === "wss:") return url.toString();
    // 允许只填 http://host:3001：换成 ws://，端口与路径保持不变。
    if (url.protocol === "http:") { url.protocol = "ws:"; return url.toString(); }
    if (url.protocol === "https:") { url.protocol = "wss:"; return url.toString(); }
    return "";
  } catch {
    return "";
  }
}

export class OneBotConnection {
  #options: ConnectionOptions;
  #timers: Timers;
  #socket: SocketLike | null = null;
  #status: LinkStatus = "idle";
  #detail = "";
  #attempt = 0;
  #echo = 0;
  #stopped = false;
  #retry: unknown = null;
  #heartbeat: unknown = null;
  #pending = new Map<number, { action: string; resolve(value: any): void; reject(error: unknown): void; timer: unknown }>();

  constructor(options: ConnectionOptions) {
    this.#options = options;
    this.#timers = options.timers ?? DEFAULT_TIMERS;
  }

  get status(): LinkStatus { return this.#status; }
  get detail(): string { return this.#detail; }

  start(): void {
    if (this.#stopped) return;
    void this.#connect();
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#clearTimers();
    this.#rejectPending("插件已停止");
    const socket = this.#socket;
    this.#socket = null;
    try { socket?.close(1000, "plugin stopped"); } catch { /* 已断开 */ }
    this.#set("stopped", "插件已停止");
  }

  /** 发一个动作；拿不到响应时抛 OneBotLinkError（结果未知，不可盲目重发）。timeoutMs 可覆盖默认等待。 */
  request(action: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<any> {
    const socket = this.#socket;
    if (!socket || this.#status !== "online") return Promise.reject(new OneBotLinkError("尚未连接到 OneBot", true));
    const waitMs = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : this.#options.requestTimeoutMs;
    const echo = ++this.#echo;
    return new Promise((resolve, reject) => {
      const timer = this.#timers.set(() => {
        this.#pending.delete(echo);
        reject(new OneBotLinkError(action + " 等待响应超时（" + waitMs + " 毫秒）", false));
      }, waitMs);
      this.#pending.set(echo, { action, resolve, reject, timer });
      try {
        socket.send(JSON.stringify({ action, params, echo }));
      } catch (error: any) {
        this.#pending.delete(echo);
        this.#timers.clear(timer);
        reject(new OneBotLinkError("发送动作失败：" + String(error?.message ?? error), true));
      }
    });
  }

  #set(status: LinkStatus, detail = "") {
    if (this.#status === status && this.#detail === detail) return;
    this.#status = status;
    this.#detail = detail;
    this.#options.onStatus(status, detail);
  }

  #clearTimers() {
    if (this.#retry !== null) { this.#timers.clear(this.#retry); this.#retry = null; }
    if (this.#heartbeat !== null) { this.#timers.clear(this.#heartbeat); this.#heartbeat = null; }
  }

  #rejectPending(reason: string) {
    for (const [echo, pending] of this.#pending) {
      this.#timers.clear(pending.timer);
      pending.reject(new OneBotLinkError(pending.action + "：" + reason, false));
      this.#pending.delete(echo);
    }
  }

  async #connect(): Promise<void> {
    if (this.#stopped) return;
    this.#set(this.#attempt > 0 ? "reconnecting" : "connecting");
    const url = normalizeWsUrl(this.#options.url());
    if (!url) {
      this.#stopped = true;
      this.#set("error", "WebSocket 地址无效：请填写 ws://主机:端口/（OneBot 默认 ws://127.0.0.1:3001/）");
      return;
    }
    const target = withAccessToken(url, this.#options.token());
    const factory = this.#options.makeSocket ?? ((value: string) => new WebSocket(value) as unknown as SocketLike);
    let socket: SocketLike;
    try {
      socket = factory(target);
    } catch (error: any) {
      this.#options.logger?.warn("建立 WebSocket 失败：" + String(error?.message ?? error));
      this.#scheduleRetry();
      return;
    }
    this.#socket = socket;
    socket.addEventListener("open", () => {
      if (this.#socket !== socket) return;
      this.#attempt = 0;
      this.#set("online", "已连接到 OneBot");
      this.#startHeartbeat();
      this.#options.onOnline?.();
    });
    socket.addEventListener("message", (event: any) => {
      if (this.#socket !== socket) return;
      this.#handle(typeof event?.data === "string" ? event.data : String(event?.data ?? ""));
    });
    socket.addEventListener("error", () => { /* 随后必然触发 close */ });
    socket.addEventListener("close", (event: any) => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      this.#onClose(Number(event?.code) || 0);
    });
  }

  #handle(raw: string) {
    let payload: any;
    try { payload = JSON.parse(raw); }
    catch { this.#options.logger?.warn("OneBot 返回了无法解析的数据"); return; }
    if (payload && typeof payload === "object" && payload.echo !== undefined && payload.echo !== null) {
      const echo = Number(payload.echo);
      const pending = this.#pending.get(echo);
      if (!pending) return;
      this.#pending.delete(echo);
      this.#timers.clear(pending.timer);
      if (responseOk(payload)) pending.resolve(payload.data);
      else pending.reject(new OneBotActionError(pending.action, payload));
      return;
    }
    // 消息事件交给上层；撤回通知交给 onRecall；其余 meta_event / request / 心跳通知忽略。
    // 群文件/群空间上传通知（notice_type: group_upload）故意忽略：不自动下载、进入采集或写入缓存，
    // 只有 LLM 明确要求保存文件时，才由 LLM 侧工具显式读取/保存。
    if (payload && typeof payload === "object" && (payload.post_type === "message" || payload.post_type === "message_sent")) {
      try { this.#options.onEvent(payload); }
      catch (error: any) { this.#options.logger?.warn("事件处理失败：" + String(error?.message ?? error)); }
      return;
    }
    if (payload && typeof payload === "object" && payload.post_type === "notice" &&
        (payload.notice_type === "group_recall" || payload.notice_type === "friend_recall")) {
      const messageId = payload.message_id !== undefined && payload.message_id !== null ? String(payload.message_id).slice(0, 64) : "";
      if (!messageId) return;
      try {
        this.#options.onRecall?.({
          messageId,
          groupId: payload.notice_type === "group_recall" && payload.group_id !== undefined ? String(payload.group_id).slice(0, 64) : "",
          userId: payload.user_id !== undefined ? String(payload.user_id).slice(0, 64) : "",
        });
      } catch (error: any) { this.#options.logger?.warn("撤回通知处理失败：" + String(error?.message ?? error)); }
    }
  }

  #startHeartbeat() {
    if (this.#heartbeat !== null) this.#timers.clear(this.#heartbeat);
    const interval = Math.max(5000, this.#options.heartbeatMs);
    this.#heartbeat = this.#timers.set(() => {
      this.#heartbeat = null;
      if (this.#stopped) return;
      if (this.#status !== "online") return;
      // 心跳失败不重试：连接真断了会走 close → 重连；这里只是让对端看到我们在说话。
      void this.request("get_status", {}).catch(() => undefined);
      this.#startHeartbeat();
    }, interval);
  }

  #onClose(code: number) {
    this.#clearTimers();
    this.#rejectPending("连接已断开（代码 " + code + "）");
    if (this.#stopped) return;
    this.#scheduleRetry();
  }

  #scheduleRetry() {
    if (this.#stopped || this.#retry !== null) return;
    const max = this.#options.reconnectMaxMs;
    const random = this.#options.random ?? Math.random;
    const base = Math.min(max, 1000 * Math.pow(2, Math.min(this.#attempt, 10)));
    const delay = Math.max(300, Math.round(base * (0.8 + random() * 0.4)));
    this.#attempt += 1;
    this.#set("reconnecting", "将在 " + delay + " 毫秒后重连");
    this.#retry = this.#timers.set(() => {
      this.#retry = null;
      void this.#connect();
    }, delay);
  }
}
