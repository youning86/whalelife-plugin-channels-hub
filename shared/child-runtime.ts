/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 子插件共用运行时：把「注册宿主渠道适配器 → 向父插件过闸 → 物化附件 → 父插件统一处理
 * → 调宿主 receive」以及「出站先请父插件套用 TTS 策略」两条固定流程收在一处。
 * 过滤、白名单、群历史、限频、permission、ASR/TTS、文件/视频处理都在父插件；
 * 子插件只按平台协议收集原始媒体与发送文本/语音。
 */
import { createHash } from "node:crypto";
import {
  HUB_EVENT_POLICY_CHANGED,
  adapterIdFor,
  type ChannelId,
  type HubApi,
  type HubAttachment,
  type HubMediaLimits,
  type HubOutboundImage,
  type HubOutboundPlan,
  type HubImage,
  type HubInboundEvent,
  type HubIngestResult,
  type Permission,
} from "./contract.ts";
import type {
  ChannelChildContext,
  HostChannelHandle,
  HostOutgoingMessage,
} from "./context.ts";
import { collectImages } from "./media.ts";
import { safePreview, truncateText } from "./text.ts";

export type ChildEvent = { at: string; kind: string; who: string; text: string; ok: boolean; detail?: string };

export type ChildSend = (message: HostOutgoingMessage, options: { signal: AbortSignal }) => Promise<void>;

export type ChannelChildOptions = {
  channel: ChannelId;
  name: string;
  account: string;
  enabled?: boolean;
  send: ChildSend;
};

export type DeliverOptions = {
  /** 父插件返回 collect 后调用：按平台下载/收集原始附件，交给父插件统一处理。 */
  collectAttachments?: (limits: HubMediaLimits) => Promise<HubAttachment[]>;
};

export type DeliverResult =
  | HubIngestResult
  | { action: "dispatch"; result?: any; error?: string; reason?: undefined }
  | { action: "drop"; reason: string; error?: string; reasonDetail?: string };

/**
 * 引用回复过滤：
 *   - plan.quote=false（群聊非 @ 触发/主动插话）= 明确不引用，私聊/群聊都去掉 replyTo 直发；
 *   - plan.quote=true（Agent 显式调用 channels_hub_quote_reply）= 保留引用；
 *   - 默认：私聊直接发送去掉 replyTo；群聊保留 replyTo（父插件只对群聊 @ 触发且 quoteOnMention=true 时不标记 quote=false）。
 */
export function outgoingMessageFor(message: HostOutgoingMessage, plan?: HubOutboundPlan): HostOutgoingMessage {
  if (!message.replyTo) return message;
  if (plan?.quote === true) return message;
  if (plan?.quote === false) {
    const { replyTo: _dropped, ...rest } = message;
    return rest as HostOutgoingMessage;
  }
  const peer = typeof message?.peer === "string" ? message.peer : "";
  if (!peer.startsWith("direct:")) return message;
  const { replyTo: _dropped, ...rest } = message;
  return rest as HostOutgoingMessage;
}

const EVENTS_LIMIT = 30;
const CONTROL = /[\u0000-\u001f\u007f]/;

function safeAccount(value: unknown): string {
  const account = String(value ?? "").trim().slice(0, 200).replace(CONTROL, " ");
  return account || "default";
}

export type BindingState = {
  state: "off" | "waiting" | "ready" | "unsupported" | "error";
  sessionId?: string;
  error?: string;
};

type FollowReservation = { sessionId: string; release: () => void };

const BIND_MIGRATION_ERROR = /bind 不支持迁移已绑定路由|渠道绑定的会话已删除/;

export class ChannelChild {
  ctx: ChannelChildContext;
  hub: HubApi;
  readonly channel: ChannelId;
  readonly adapterId: string;
  name: string;
  account: string;
  enabled: boolean;
  sendImpl: ChildSend;
  handle: HostChannelHandle | null = null;
  permission: Permission | null = null;
  /** 当前注册到宿主的角色路由：'active' 跟随当前人格，或固定人格 ID。 */
  personaBinding: string | null = null;
  /** 是否跟随宿主当前会话（父插件策略 followCurrentSession）。 */
  followCurrentSession = false;
  /** 跟随当前会话的绑定状态，供子插件状态页展示。 */
  bindingState: BindingState = { state: "off" };
  state = "idle";
  detail = "";
  identity = "";
  lastError = "";
  counts = { received: 0, dispatched: 0, dropped: 0, failed: 0 };
  events: ChildEvent[] = [];
  #closed = false;
  /** 串行化绑定/重绑操作，避免同一账号下多条消息并发切换渠道路由。 */
  #bindingQueue: Promise<void> = Promise.resolve();
  /** 正在接收/生成回复的 peer；用于在切换当前会话时保护原会话中的在途消息（与官方 QQ 插件 incomingBindings 同义）。 */
  #incomingBindings = new Map<string, { sessionId: string; count: number }>();

  constructor(ctx: ChannelChildContext, hub: HubApi, options: ChannelChildOptions) {
    this.ctx = ctx;
    this.hub = hub;
    this.channel = options.channel;
    this.adapterId = adapterIdFor(options.channel);
    this.name = options.name;
    this.account = safeAccount(options.account);
    this.enabled = options.enabled !== false;
    this.sendImpl = options.send;
  }

  /** 在子插件 apply 中调用一次：订阅父插件策略变更并登记清理。 */
  async start(): Promise<void> {
    this.ctx.effect(() => () => { this.close(); });
    this.ctx.on(HUB_EVENT_POLICY_CHANGED, async (payload: any) => {
      try {
        const changed: unknown = payload?.channels;
        if (Array.isArray(changed) && !changed.includes(this.channel)) return;
        await this.refreshPolicy();
      } catch (error: any) {
        this.ctx.logger.warn("刷新渠道策略失败", { channel: this.channel, error: String(error?.message ?? error) });
      }
    });
    await this.registerAdapter();
  }

  /** 子插件自行改账号或启停时调用（例如保存设置页）。 */
  async reconfigure(next: { account?: string; enabled?: boolean }): Promise<void> {
    if (next.account !== undefined) this.account = safeAccount(next.account);
    if (next.enabled !== undefined) this.enabled = next.enabled;
    await this.registerAdapter();
  }

  async refreshPolicy(): Promise<void> {
    if (!this.enabled || this.#closed) return;
    const policy = await this.hub.policy(this.channel, this.account);
    const wanted: Permission = policy.enabled ? policy.permission : "off";
    const wantedPersona = typeof policy.persona === "string" && policy.persona ? policy.persona : "active";
    const wantedFollow = policy.followCurrentSession === true;
    if (wanted !== this.permission || wantedPersona !== this.personaBinding || !this.handle) {
      await this.registerAdapter();
      return;
    }
    if (wantedFollow !== this.followCurrentSession) {
      this.followCurrentSession = wantedFollow;
      this.bindingState = wantedFollow ? this.#initialBindingState() : { state: "off" };
    }
  }

  /** 释放旧适配器并按父插件当前账号策略重新注册；账号、适配器 ID 保持稳定，人格路由可随策略切换。 */
  async registerAdapter(): Promise<void> {
    this.disposeHandle();
    if (this.#closed) return;
    this.personaBinding = null;
    this.followCurrentSession = false;
    this.bindingState = { state: "off" };
    if (!this.enabled) {
      this.permission = null;
      return;
    }
    try {
      const policy = await this.hub.policy(this.channel, this.account);
      if (this.#closed) return;
      const permission: Permission = policy.enabled ? policy.permission : "off";
      const persona = typeof policy.persona === "string" && policy.persona ? policy.persona : "active";
      if (persona === "active" && !this.ctx.channels.supportsActivePersona) {
        this.lastError = "当前宿主不支持渠道跟随当前人格（personaMode: active）";
        this.ctx.logger.error(this.lastError);
        return;
      }
      const adapter: any = {
        id: this.adapterId,
        name: this.name,
        account: safeAccount(this.account),
        permission,
        send: (message: HostOutgoingMessage, options: { signal: AbortSignal }) => this.sendImpl(message, options),
      };
      if (persona === "active") adapter.personaMode = "active";
      else adapter.persona = persona;
      const handle = this.ctx.channels.register(adapter);
      this.handle = handle;
      this.permission = permission;
      this.personaBinding = persona;
      this.lastError = "";
      this.followCurrentSession = policy.followCurrentSession === true;
      this.bindingState = this.followCurrentSession ? this.#initialBindingState() : { state: "off" };
      if (this.bindingState.state === "unsupported") this.ctx.logger.error(this.bindingState.error ?? "无法跟随当前会话", { channel: this.channel, account: this.account });
    } catch (error: any) {
      this.lastError = "注册渠道失败：" + String(error?.message ?? error);
      this.ctx.logger.error(this.lastError, { channel: this.channel, account: this.account });
    }
  }

  /** 跟随当前会话所需宿主能力是否齐全；不齐全返回可读原因。 */
  #followUnsupportedReason(): string {
    if (!this.ctx.sessions || typeof this.ctx.sessions.current !== "function") return "当前宿主不支持宿主会话接口 sessions.current()，无法跟随当前会话；请升级 WhaleLife 或关闭「跟随当前会话」";
    const handle = this.handle as HostChannelHandle | null;
    if (!handle || typeof handle.bind !== "function" || typeof handle.rebind !== "function" || typeof handle.context !== "function")
      return "当前宿主不支持渠道会话绑定接口 bind/rebind/context，无法跟随当前会话；请升级 WhaleLife 或关闭「跟随当前会话」";
    return "";
  }

  #initialBindingState(): BindingState {
    const reason = this.#followUnsupportedReason();
    return reason ? { state: "unsupported", error: reason } : { state: "waiting" };
  }

  #bindingFile(peer: string): string {
    const digest = createHash("sha256").update(JSON.stringify([this.account, peer])).digest("hex");
    return `session-binding-${digest}.json`;
  }

  /**
   * 跟随宿主当前会话（参照官方 QQ 插件）：在派发入站消息前，把该 peer 的渠道路由绑定或重绑到宿主当前会话。
   *   - 首次使用：handle.bind(peer, current)；
   *   - 已绑定到旧会话：handle.bind 会拒绝迁移，此时用已保存记录或 handle.context(peer) 取得旧会话 ID，再显式 handle.rebind；
   *   - 同一 peer 有在途消息（旧会话）且当前会话已切换：拒绝本条，不打断在途回复；等待其结束后下一条再切换；
   *   - 绑定成功后在 #incomingBindings 登记，直到 receive 完成才释放。
   */
  #followCurrentSession(peer: string): Promise<FollowReservation> {
    const job = this.#bindingQueue.then(async (): Promise<FollowReservation> => {
      let pendingSessionId: string | undefined;
      try {
        if (this.#closed) throw new Error("渠道插件已停止，无法跟随当前会话");
        const unsupported = this.#followUnsupportedReason();
        if (unsupported) {
          this.bindingState = { state: "unsupported", error: unsupported };
          throw new Error(unsupported);
        }
        const sessions = this.ctx.sessions as { current?: () => Promise<string> };
        const sessionId = await sessions.current!();
        if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("宿主当前会话 ID 无效，无法跟随当前会话");
        const incoming = this.#incomingBindings.get(peer);
        if (incoming && incoming.sessionId !== sessionId) {
          pendingSessionId = incoming.sessionId;
          throw new Error("该渠道会话正在处理当前消息，暂不能切换它的会话；本条未处理，请稍后重试。");
        }
        const handle = this.handle as HostChannelHandle;
        const file = this.#bindingFile(peer);
        let saved: { sessionId?: string } | null = null;
        try {
          const raw: any = await this.ctx.config.read(file);
          if (raw && typeof raw === "object") {
            if (raw.version === 1 && typeof raw.sessionId === "string" && raw.sessionId) saved = { sessionId: raw.sessionId };
            else if (Object.keys(raw).length) this.ctx.logger.warn("会话绑定记录格式无效，已忽略旧记录", { channel: this.channel, account: this.account });
          }
        } catch { saved = null; }
        try {
          await handle.bind!(peer, sessionId);
        } catch (error: any) {
          const message = String(error?.message ?? error);
          if (!BIND_MIGRATION_ERROR.test(message)) throw error;
          let previous: string | undefined = saved?.sessionId || undefined;
          try {
            const context = await handle.context!(peer);
            if (context && typeof context.id === "string" && context.id) previous = context.id;
          } catch { /* 使用已保存的绑定记录兜底 */ }
          if (!previous) throw new Error("无法确认渠道原会话，未切换当前会话：" + message);
          await handle.rebind!(peer, { expectedSessionId: previous, sessionId });
        }
        if (!saved || saved.sessionId !== sessionId) {
          try { await this.ctx.config.save(file, { version: 1, sessionId }); }
          catch (error: any) {
            this.ctx.logger.warn("保存会话绑定记录失败", { channel: this.channel, account: this.account, error: String(error?.message ?? error) });
          }
        }
        const current = this.#incomingBindings.get(peer);
        if (current && current.sessionId === sessionId) current.count += 1;
        else this.#incomingBindings.set(peer, { sessionId, count: 1 });
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          const entry = this.#incomingBindings.get(peer);
          if (!entry || entry.sessionId !== sessionId) return;
          entry.count -= 1;
          if (entry.count <= 0) this.#incomingBindings.delete(peer);
        };
        this.bindingState = { state: "ready", sessionId };
        return { sessionId, release };
      } catch (error: any) {
        if (this.bindingState.state !== "unsupported") {
          this.bindingState = { state: "error", ...(pendingSessionId ? { sessionId: pendingSessionId } : {}), error: String(error?.message ?? error) };
        }
        throw error;
      }
    });
    this.#bindingQueue = job.then(() => undefined, () => undefined);
    return job;
  }

  disposeHandle(): void {
    const handle = this.handle;
    this.handle = null;
    try { handle?.dispose(); } catch { /* 已释放 */ }
  }

  /**
   * 平台归一化后的消息入口：
   *   1. 父插件 ingest 统一判定；文本消息直接得到 dispatch/drop；
   *   2. 带媒体的消息返回 collect(ticket, limits)，此时才调用子插件的 collectAttachments 下载/收集附件；
   *   3. submit(ticket, attachments) 由父插件处理图片/音频(ASR)/文件/视频后得到最终 dispatch/drop；
   *   4. 子插件把父插件生成的正文与图片交给宿主 receive。
   */
  async deliver(event: Omit<HubInboundEvent, "channel" | "account">, options: DeliverOptions = {}): Promise<DeliverResult> {
    if (this.#closed) return { action: "drop", reason: "closed" };
    this.counts.received += 1;
    const full: HubInboundEvent = { ...event, channel: this.channel, account: this.account };
    let gate: HubIngestResult;
    try {
      gate = await this.hub.ingest(full);
    } catch (error: any) {
      this.counts.dropped += 1;
      this.lastError = "父插件判定失败：" + String(error?.message ?? error);
      this.#event("error", full.senderId, full.text, false, this.lastError);
      this.ctx.logger.warn("入站策略判定失败", { channel: this.channel, error: String(error?.message ?? error) });
      return { action: "drop", reason: "failed", error: this.lastError };
    }

    if (gate.action === "collect") {
      let attachments: HubAttachment[] = [];
      if (options.collectAttachments) {
        try {
          const collected = await options.collectAttachments(gate.limits);
          attachments = Array.isArray(collected) ? collected : [];
        } catch (error: any) {
          this.ctx.logger.warn("收集平台附件失败，按无附件继续", { channel: this.channel, error: String(error?.message ?? error) });
        }
      }
      try {
        gate = await this.hub.submit({ ticket: gate.ticket, attachments });
      } catch (error: any) {
        this.counts.dropped += 1;
        this.lastError = "父插件处理媒体失败：" + String(error?.message ?? error);
        this.#event("error", full.senderId, full.text, false, this.lastError);
        this.ctx.logger.warn("父插件处理媒体失败", { channel: this.channel, error: String(error?.message ?? error) });
        return { action: "drop", reason: "failed", error: this.lastError };
      }
    }

    if (gate.action === "collect") {
      this.counts.dropped += 1;
      return { action: "drop", reason: "failed", error: "父插件未完成媒体处理" };
    }
    if (gate.action !== "dispatch") {
      this.counts.dropped += 1;
      this.#event(gate.observed ? "observed" : "dropped", full.senderId, full.text, true, gate.reason);
      return gate;
    }

    const images: HubImage[] = collectImages(gate.images ?? []);
    if (!gate.message.text.trim() && images.length === 0) {
      this.counts.dropped += 1;
      this.#event("dropped", full.senderId, full.text, true, "empty_media");
      return { action: "drop", reason: "empty" };
    }
    const handle = this.handle;
    if (!handle) {
      this.counts.failed += 1;
      this.lastError = "渠道适配器尚未注册";
      this.#event("error", full.senderId, full.text, false, this.lastError);
      return { action: "drop", reason: "failed", error: this.lastError };
    }
    const message = {
      ...gate.message,
      ...(images.length ? { images } : {}),
    };
    // 跟随当前会话：派发前把该 peer 的渠道路由绑定/重绑到宿主当前会话；失败则本条不派发（不静默落到别的会话）。
    let reservation: FollowReservation | undefined;
    if (this.followCurrentSession) {
      try {
        reservation = await this.#followCurrentSession(message.peer);
      } catch (error: any) {
        this.counts.failed += 1;
        this.lastError = "跟随当前会话失败：" + String(error?.message ?? error);
        this.#event("error", full.senderId, full.text, false, this.lastError);
        this.ctx.logger.warn("跟随当前会话失败", { channel: this.channel, account: this.account, error: String(error?.message ?? error) });
        return { action: "drop", reason: "failed", error: this.lastError };
      }
    }
    try {
      const result = await handle.receive(message as any, { signal: this.ctx.signal });
      this.counts.dispatched += 1;
      const status = typeof result?.status === "string" ? result.status : "";
      const failed = status === "generation_failed" || status === "delivery_failed" || status === "uncertain";
      if (failed) this.counts.failed += 1;
      this.#event(status ? "reply" : "dispatch", full.senderId, full.text, !failed, status || undefined);
      return { action: "dispatch", result };
    } catch (error: any) {
      this.counts.failed += 1;
      this.lastError = "宿主处理入站消息失败：" + String(error?.message ?? error);
      this.#event("error", full.senderId, full.text, false, this.lastError);
      this.ctx.logger.warn("宿主处理入站消息失败", { channel: this.channel, error: String(error?.message ?? error) });
      return { action: "dispatch", error: this.lastError };
    } finally {
      reservation?.release();
    }
  }

  /** 出站先交给父插件套用 TTS 策略；父插件不可用或未开启时回退纯文本。 */
  async prepareOutbound(message: HostOutgoingMessage): Promise<HubOutboundPlan> {
    const original = typeof message?.text === "string" ? message.text : "";
    const fallback: HubOutboundPlan = { text: original };
    if (this.#closed) return fallback;
    try {
      if (typeof this.hub.prepareOutbound !== "function") return fallback;
      const sessionId = typeof (message as any).sessionId === "string" ? (message as any).sessionId : undefined;
      const plan = await this.hub.prepareOutbound({
        channel: this.channel,
        account: this.account,
        peer: message.peer,
        text: original,
        ...(sessionId ? { sessionId } : {}),
      });
      if (!plan || typeof plan !== "object") return fallback;
      const voice = plan.voice && typeof plan.voice.base64 === "string" && plan.voice.base64
        ? { mime: typeof plan.voice.mime === "string" && plan.voice.mime ? plan.voice.mime : "audio/wav", base64: plan.voice.base64 }
        : undefined;
      const images: HubOutboundImage[] = [];
      if (Array.isArray(plan.images)) {
        for (const item of plan.images) {
          if (!item || typeof item !== "object") continue;
          const mime = typeof item.mime === "string" && item.mime ? item.mime.slice(0, 80) : "image/png";
          const base64 = typeof item.base64 === "string" ? item.base64 : "";
          if (!base64 || base64.length > 8 * 1024 * 1024) continue;
          images.push({
            mime,
            base64,
            ...(typeof item.filename === "string" && item.filename.trim() ? { filename: item.filename.trim().slice(0, 120) } : {}),
          });
        }
      }
      return {
        text: typeof plan.text === "string" ? plan.text : original,
        ...(voice ? { voice } : {}),
        ...(images.length ? { images } : {}),
        ...(plan.ttsApplied ? { ttsApplied: true } : {}),
        ...(plan.ttsError ? { ttsError: String(plan.ttsError).slice(0, 200) } : {}),
        ...(plan.imageApplied ? { imageApplied: true } : {}),
        ...(plan.imageError ? { imageError: String(plan.imageError).slice(0, 200) } : {}),
        ...(plan.quote === true ? { quote: true } : {}),
      };
    } catch (error: any) {
      this.ctx.logger.warn("父插件出站处理失败，回退纯文本", { channel: this.channel, error: String(error?.message ?? error) });
      return fallback;
    }
  }

  #event(kind: string, who: string, text: string, ok: boolean, detail?: string): void {
    this.events.unshift({
      at: new Date().toISOString(),
      kind,
      who: truncateText(who, 24),
      text: safePreview(text, 80),
      ok,
      ...(detail ? { detail: String(detail).slice(0, 120) } : {}),
    });
    if (this.events.length > EVENTS_LIMIT) this.events.length = EVENTS_LIMIT;
  }

  /** 上报连接状态给父插件总览页；失败只记本地日志，不影响平台连接。 */
  async report(state: string, detail = "", identity = ""): Promise<void> {
    this.state = state;
    this.detail = detail;
    this.identity = identity;
    if (this.#closed) return;
    try {
      await this.hub.reportAdapter({
        channel: this.channel,
        account: this.account,
        adapterId: this.adapterId,
        name: this.name,
        state,
        detail,
        identity,
      });
    } catch (error: any) {
      this.ctx.logger.warn("上报渠道状态失败", { channel: this.channel, error: String(error?.message ?? error) });
    }
  }

  logEvent(kind: string, who: string, text: string, ok = true, detail?: string): void {
    this.#event(kind, who, text, ok, detail);
  }

  /** 平台撤回/删除事件：交给父插件清理待提交媒体票据与群历史；旧父插件没有 revoke 时静默跳过。 */
  async revoke(messageId: string, conversationId?: string): Promise<boolean> {
    if (this.#closed || !messageId) return false;
    const revoke = (this.hub as any)?.revoke;
    if (typeof revoke !== "function") return false;
    try {
      const result = await revoke.call(this.hub, {
        channel: this.channel,
        account: this.account,
        messageId,
        ...(conversationId ? { conversationId } : {}),
      });
      this.#event("recall", messageId, "", true, result?.clearedTickets ? "cleared_ticket" : "cleaned");
      return true;
    } catch (error: any) {
      this.ctx.logger.warn("上报撤回清理失败", { channel: this.channel, error: String(error?.message ?? error) });
      return false;
    }
  }

  status(): any {
    return {
      state: this.state,
      detail: this.detail,
      identity: this.identity,
      account: this.account,
      adapterId: this.adapterId,
      enabled: this.enabled,
      permission: this.permission,
      persona: this.handle ? this.personaBinding : null,
      registered: Boolean(this.handle),
      followCurrentSession: this.followCurrentSession,
      binding: { ...this.bindingState },
      counts: { ...this.counts },
      events: this.events.map((event) => ({ ...event })),
      lastError: this.lastError,
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#incomingBindings.clear();
    this.bindingState = { state: "off" };
    this.disposeHandle();
  }
}
