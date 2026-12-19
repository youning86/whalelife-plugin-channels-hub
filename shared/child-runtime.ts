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
  state = "idle";
  detail = "";
  identity = "";
  lastError = "";
  counts = { received: 0, dispatched: 0, dropped: 0, failed: 0 };
  events: ChildEvent[] = [];
  #closed = false;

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
    if (wanted !== this.permission || wantedPersona !== this.personaBinding || !this.handle) await this.registerAdapter();
  }

  /** 释放旧适配器并按父插件当前账号策略重新注册；账号、适配器 ID 保持稳定，人格路由可随策略切换。 */
  async registerAdapter(): Promise<void> {
    this.disposeHandle();
    if (this.#closed) return;
    this.personaBinding = null;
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
      this.handle = this.ctx.channels.register(adapter);
      this.permission = permission;
      this.personaBinding = persona;
      this.lastError = "";
    } catch (error: any) {
      this.lastError = "注册渠道失败：" + String(error?.message ?? error);
      this.ctx.logger.error(this.lastError, { channel: this.channel, account: this.account });
    }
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
    try {
      const message = {
        ...gate.message,
        ...(images.length ? { images } : {}),
      };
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
      counts: { ...this.counts },
      events: this.events.map((event) => ({ ...event })),
      lastError: this.lastError,
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.disposeHandle();
  }
}
